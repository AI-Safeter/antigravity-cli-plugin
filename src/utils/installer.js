const path = require('path');
const fs = require('fs-extra');
const yaml = require('js-yaml');
const chalk = require('chalk');
const {
  GLOBAL_PLUGIN_DIR,
  GLOBAL_SKILLS_DIR,
  LOCAL_PLUGIN_DIR,
  LOCAL_SKILLS_DIR,
  LOCAL_PLUGINS_SRC_DIR
} = require('../core/paths');
const { runGit } = require('../core/git');
const { ensureSourceCache, mapWithConcurrency } = require('../core/sources');
const { stripFrontmatter } = require('../core/skill-content');

// How many missing source caches to clone at once before installing.
const CLONE_CONCURRENCY = 4;

const CLACK_THEME = {
  prefix: {
    idle: chalk.hex('#8B5CF6')('◆ '),
    done: chalk.hex('#22D3EE')('▲ '),
  },
  icon: {
    cursor: chalk.hex('#8B5CF6')('❯ '),
    checked: chalk.hex('#22D3EE')('● '),
    unchecked: chalk.gray('○ '),
  },
  style: {
    message: (text) => chalk.white.bold(text),
    description: (text) => chalk.dim(text),
    keysHelpTip: (keys) => {
      return chalk.dim(
        keys.map(([key, action]) => `${chalk.bold(key)} ${action}`).join(' • ')
      );
    }
  }
};

function safeResolve(baseDir, targetName) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, targetName);
  const relative = path.relative(resolvedBase, resolvedTarget);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Security Exception: Path traversal attempt blocked for '${targetName}'`);
  }
  return resolvedTarget;
}

function isInquirerCancel(err) {
  return err && (
    err.name === 'ExitPromptError' ||
    err.name === 'AbortPromptError' ||
    (err.message && (err.message.includes('force closed') || err.message.includes('aborted')))
  );
}

async function runWithEscape(promptFn, config) {
  const controller = new AbortController();
  const handleKeypress = (_, key) => {
    if (key && key.name === 'escape') {
      controller.abort();
    }
  };
  
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
  }
  process.stdin.resume();
  process.stdin.on('keypress', handleKeypress);

  try {
    return await promptFn(config, { signal: controller.signal });
  } finally {
    process.stdin.off('keypress', handleKeypress);
  }
}

async function getInstalledPlugins() {
  const readDirs = async (dir) => {
    if (!(await fs.pathExists(dir))) return [];
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter(e => e.isDirectory()).map(e => e.name);
  };

  // PLUGIN_DIR is the canonical source of truth. SKILLS_DIR is a mirror
  // installPluginsCore writes for runtime path compatibility; reading it too
  // would cause stale entries to "linger" after a partial uninstall.
  const globalList = await readDirs(GLOBAL_PLUGIN_DIR);
  const localList = await readDirs(LOCAL_PLUGIN_DIR);

  const allInstalled = Array.from(new Set([...globalList, ...localList]));
  return {
    all: allInstalled,
    global: globalList,
    local: localList
  };
}

function isRemote(plugin) {
  return !!plugin.source && plugin.source !== 'local';
}

async function pathPresent(target) {
  // lstat, not pathExists: a dangling symlink must still count as present.
  try {
    await fs.lstat(target);
    return true;
  } catch (err) {
    return false;
  }
}

// SKILL.md for a single-file (.mdc) skill. yaml.dump quotes whatever needs
// quoting, so values containing ': ', '#', a leading '[', '*' or quote, etc.
// still yield valid frontmatter. The .mdc's own frontmatter (Cursor's
// description/globs/alwaysApply) is dropped from the body; the untouched .mdc
// is installed next to it.
function buildSingleFileSkillMd(plugin, content) {
  const meta = {
    name: String(plugin.name || plugin.id),
    description: String(plugin.description || '')
  };
  if (plugin.repository) meta.upstream = String(plugin.repository);
  const frontmatter = yaml.dump(meta, { lineWidth: -1, noRefs: true });
  return `---\n${frontmatter}---\n\n${stripFrontmatter(content).trim()}\n`;
}

// Make sure every remote source needed by `plugins` has a populated cache,
// cloning missing ones (atomically, a few at a time). Never throws: failures
// are recorded per source and reported on each affected plugin.
async function prepareSourceCaches(plugins) {
  const urls = new Map();
  for (const plugin of plugins) {
    if (isRemote(plugin) && !urls.has(plugin.source)) urls.set(plugin.source, plugin.repository);
  }
  const caches = new Map();
  await mapWithConcurrency([...urls], CLONE_CONCURRENCY, async ([source, url]) => {
    try {
      caches.set(source, { dir: await ensureSourceCache({ id: source, url, name: source }) });
    } catch (err) {
      caches.set(source, { error: err });
    }
  });
  return caches;
}

function resolveSource(plugin, cache) {
  if (!isRemote(plugin)) {
    return { sourceDir: safeResolve(LOCAL_PLUGINS_SRC_DIR, plugin.id), sourceFile: null };
  }
  if (!cache || cache.error) {
    throw (cache && cache.error) || new Error(`Source cache for '${plugin.source}' is unavailable`);
  }
  // Two source layouts are supported:
  //   - Folder skill: a directory containing SKILL.md (+ assets), at
  //     plugin.relativeSkillDir.
  //   - Single-file skill: a one-file rule like awesome-cursorrules' .mdc, at
  //     plugin.relativeSkillFile; installed inside a fresh skill folder.
  if (plugin.relativeSkillFile) {
    return { sourceDir: null, sourceFile: safeResolve(cache.dir, plugin.relativeSkillFile) };
  }
  if (plugin.relativeSkillDir) {
    return { sourceDir: safeResolve(cache.dir, plugin.relativeSkillDir), sourceFile: null };
  }
  throw new Error(`Registry entry '${plugin.id}' has neither relativeSkillDir nor relativeSkillFile`);
}

async function installOne(plugin, { cache, basePluginDir, baseSkillDir }) {
  const remote = isRemote(plugin);
  const { sourceDir, sourceFile } = resolveSource(plugin, cache);
  const skillTarget = safeResolve(baseSkillDir, plugin.id);
  const pluginTarget = safeResolve(basePluginDir, plugin.id);

  if (sourceDir && !(await fs.pathExists(sourceDir))) {
    throw new Error(`Source plugin directory does not exist at ${sourceDir} for '${plugin.id}'`);
  }
  if (sourceFile) {
    let stat = null;
    try {
      stat = await fs.lstat(sourceFile);
    } catch (err) {
      // reported below
    }
    if (!stat) throw new Error(`Source plugin file does not exist at ${sourceFile} for '${plugin.id}'`);
    if (!stat.isFile()) {
      throw new Error(`Refusing to install non-regular file from remote source: ${plugin.relativeSkillFile}`);
    }
  }

  // Remove pre-existing directories, files, or symlinks to ensure clean & safe copying
  for (const target of [skillTarget, pluginTarget]) {
    try {
      const exists = await fs.pathExists(target);
      let isSym = false;
      try {
        const stat = await fs.lstat(target);
        isSym = stat.isSymbolicLink();
      } catch (statErr) {
        // Target does not exist or cannot be stat'd
      }
      if (exists || isSym) {
        await fs.remove(target);
      }
    } catch (cleanupErr) {
      // Ignore cleanup failures; copying will attempt or fail safely
    }
  }

  await fs.ensureDir(path.dirname(skillTarget));
  await fs.ensureDir(path.dirname(pluginTarget));

  // PLUGIN_DIR is the canonical "installed" marker (see getInstalledPlugins).
  // Write SKILLS_DIR first so an interruption between the two leaves the user
  // with "not installed" rather than "half installed, can't uninstall".
  try {
    if (sourceFile) {
      const content = await fs.readFile(sourceFile, 'utf8');
      const fileBasename = path.basename(sourceFile);
      const skillMd = buildSingleFileSkillMd(plugin, content);
      for (const target of [skillTarget, pluginTarget]) {
        await fs.ensureDir(target);
        await fs.writeFile(path.join(target, fileBasename), content);
        await fs.writeFile(path.join(target, 'SKILL.md'), skillMd);
      }
      return;
    }

    // Untrusted remote sources: reject any symlinks before they hit the
    // user's filesystem. A skill repo with `link -> ~/.ssh/id_rsa` would
    // otherwise become a readable file in the plugins dir.
    const copyOpts = {};
    if (remote) {
      copyOpts.filter = (src) => {
        const stat = fs.lstatSync(src);
        if (stat.isSymbolicLink()) {
          throw new Error(`Refusing to copy symlink from remote source: ${path.relative(sourceDir, src) || src}`);
        }
        return true;
      };
    }
    await fs.copy(sourceDir, skillTarget, copyOpts);
    await fs.copy(sourceDir, pluginTarget, copyOpts);
  } catch (err) {
    // Don't leave a half-copied skill behind for the runtime to load.
    await fs.remove(skillTarget).catch(() => {});
    await fs.remove(pluginTarget).catch(() => {});
    throw err;
  }
}

// Install registry entries by id into the given scope ('user' = global,
// anything else = current project).
// Resolves {
//   success: plugin names, fail: "name: message" strings (unknown ids as
//   "<id>: Unknown plugin id"), installedIds, failedIds
// }. Per-plugin failures never reject.
async function installPluginsCore(selectedIds, registry, scope) {
  const results = { success: [], fail: [], installedIds: [], failedIds: [] };
  if (!Array.isArray(selectedIds) || selectedIds.length === 0) return results;

  const basePluginDir = scope === 'user' ? GLOBAL_PLUGIN_DIR : LOCAL_PLUGIN_DIR;
  const baseSkillDir = scope === 'user' ? GLOBAL_SKILLS_DIR : LOCAL_SKILLS_DIR;

  const byId = new Map();
  for (const plugin of Array.isArray(registry) ? registry : []) {
    if (plugin && typeof plugin.id === 'string' && !byId.has(plugin.id)) byId.set(plugin.id, plugin);
  }

  const ids = [...new Set(selectedIds)];
  const caches = await prepareSourceCaches(ids.map(id => byId.get(id)).filter(Boolean));

  for (const id of ids) {
    const plugin = byId.get(id);
    if (!plugin) {
      results.fail.push(`${id}: Unknown plugin id`);
      results.failedIds.push(id);
      continue;
    }
    const label = plugin.name || plugin.id;
    try {
      await installOne(plugin, { cache: caches.get(plugin.source), basePluginDir, baseSkillDir });
      results.success.push(label);
      results.installedIds.push(id);
    } catch (err) {
      results.fail.push(`${label}: ${err.message}`);
      results.failedIds.push(id);
    }
  }

  return results;
}

// Remove an installed plugin from the given scope. Resolves true if anything
// existed and was removed. SKILLS_DIR goes first and the canonical PLUGIN_DIR
// marker last, so an interruption leaves it listed (and uninstallable).
async function uninstallPlugin(id, scope) {
  const basePluginDir = scope === 'user' ? GLOBAL_PLUGIN_DIR : LOCAL_PLUGIN_DIR;
  const baseSkillDir = scope === 'user' ? GLOBAL_SKILLS_DIR : LOCAL_SKILLS_DIR;

  const skillTarget = safeResolve(baseSkillDir, id);
  const pluginTarget = safeResolve(basePluginDir, id);

  let removed = false;
  for (const target of [skillTarget, pluginTarget]) {
    if (await pathPresent(target)) {
      await fs.remove(target);
      removed = true;
    }
  }
  return removed;
}

module.exports = {
  GLOBAL_PLUGIN_DIR,
  GLOBAL_SKILLS_DIR,
  LOCAL_PLUGIN_DIR,
  LOCAL_SKILLS_DIR,
  getInstalledPlugins,
  installPluginsCore,
  isInquirerCancel,
  safeResolve,
  uninstallPlugin,
  runWithEscape,
  runGit,
  CLACK_THEME
};
