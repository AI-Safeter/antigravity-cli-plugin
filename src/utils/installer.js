const path = require('path');
const crypto = require('crypto');
const fs = require('fs-extra');
const yaml = require('js-yaml');
const chalk = require('chalk');
const {
  GLOBAL_PLUGIN_DIR,
  GLOBAL_SKILLS_DIR,
  LOCAL_PLUGIN_DIR,
  LOCAL_SKILLS_DIR,
  LOCAL_PLUGINS_SRC_DIR,
  SCOPES_COLLIDE,
  getCacheDir
} = require('../core/paths');
const { runGit, stripControlChars } = require('../core/git');
const {
  ensureSourceCache,
  updateSourceCache,
  isCachePopulated,
  mapWithConcurrency,
  renameWithRetry
} = require('../core/sources');
const { stripFrontmatter } = require('../core/skill-content');

// How many missing source caches to clone at once before installing.
const CLONE_CONCURRENCY = 4;

// Error code for "the registry points at a path the source cache lacks".
const SOURCE_MISSING = 'AG_SOURCE_MISSING';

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

// Installed plugins are single folders directly inside the plugin and skills
// dirs. Anything else (nested paths, '.', '..') could make uninstall delete
// folders ag-plugin never created.
function assertPluginId(id) {
  if (typeof id !== 'string' || id === '' || id === '.' || id === '..' || /[\\/]/.test(id)) {
    throw new Error(`Invalid plugin id '${stripControlChars(id)}': must be a single folder name (no '/', '\\', '.' or '..').`);
  }
}

// True when `target` is `base` or below it (both already resolved).
function isWithin(base, target) {
  const relative = path.relative(base, target);
  return relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function missingSourceError(message) {
  const err = new Error(message);
  err.code = SOURCE_MISSING;
  return err;
}

// Resolve `rel` inside `baseDir` so that symlinks can't escape it: the string
// check of safeResolve(), plus the real path of every component but the last
// must stay inside the real base. The last component is lstat'ed, never
// followed. Resolves { real, stat }; a missing path rejects with SOURCE_MISSING.
async function resolveInside(baseDir, rel, label) {
  const lexical = safeResolve(baseDir, rel);
  let realBase;
  let realParent;
  let stat;
  try {
    realBase = await fs.realpath(baseDir);
    realParent = await fs.realpath(path.dirname(lexical));
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') throw missingSourceError(`${label} does not exist at ${lexical}`);
    throw err;
  }
  if (!isWithin(realBase, realParent)) {
    throw new Error(`Security Exception: '${rel}' resolves outside ${baseDir} through a symlink`);
  }
  const real = path.join(realParent, path.basename(lexical));
  try {
    stat = await fs.lstat(real);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') throw missingSourceError(`${label} does not exist at ${lexical}`);
    throw err;
  }
  return { real, stat };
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

// Names of the temporary siblings installs create next to their targets:
// `.<id>.ag-staging-<pid>-<rand>` (copy in progress) and `.<id>.ag-old-<pid>-<rand>`
// (previous install set aside during the swap).
const TRANSIENT_RE = /^\..+\.ag-(?:staging|old)-(\d+)-[0-9a-f]+$/;

function transientPath(target, kind) {
  const rand = crypto.randomBytes(4).toString('hex');
  return path.join(path.dirname(target), `.${path.basename(target)}.ag-${kind}-${process.pid}-${rand}`);
}

async function getInstalledPlugins() {
  const readDirs = async (dir) => {
    if (!(await fs.pathExists(dir))) return [];
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter(e => e.isDirectory() && !TRANSIENT_RE.test(e.name)).map(e => e.name);
  };

  // PLUGIN_DIR is the canonical source of truth. SKILLS_DIR is a mirror
  // installPluginsCore writes for runtime path compatibility; reading it too
  // would cause stale entries to "linger" after a partial uninstall.
  const globalList = await readDirs(GLOBAL_PLUGIN_DIR);
  const localList = await readDirs(LOCAL_PLUGIN_DIR);

  // Run from the home directory, the project dirs are the user dirs: the
  // same folders must not be reported as installed in both scopes.
  if (SCOPES_COLLIDE) {
    const all = Array.from(new Set([...globalList, ...localList]));
    return { all, global: all, local: [] };
  }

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
      // `fresh`: cloned just now, so refreshing it can't help a missing path.
      const fresh = !(await isCachePopulated(getCacheDir(source)));
      const dir = await ensureSourceCache({ id: source, url, name: source });
      caches.set(source, { dir, url, fresh });
    } catch (err) {
      caches.set(source, { error: err });
    }
  });
  return caches;
}

// Locate the skill's files and check them: { sourceDir } (a real directory)
// or { sourceFile } (a regular file), both inside the real source base.
async function resolveSource(plugin, cache) {
  if (!isRemote(plugin)) {
    const { real, stat } = await resolveInside(LOCAL_PLUGINS_SRC_DIR, plugin.id, 'Source plugin directory');
    if (!stat.isDirectory()) throw new Error(`Refusing to install '${plugin.id}': bundled plugin is not a directory`);
    return { sourceDir: real, sourceFile: null };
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
    const { real, stat } = await resolveInside(cache.dir, plugin.relativeSkillFile, 'Source plugin file');
    if (!stat.isFile()) {
      throw new Error(`Refusing to install non-regular file from remote source: ${plugin.relativeSkillFile}`);
    }
    return { sourceDir: null, sourceFile: real };
  }
  if (plugin.relativeSkillDir) {
    const { real, stat } = await resolveInside(cache.dir, plugin.relativeSkillDir, 'Source plugin directory');
    if (!stat.isDirectory()) {
      throw new Error(`Refusing to install from remote source: ${plugin.relativeSkillDir} is not a directory`);
    }
    return { sourceDir: real, sourceFile: null };
  }
  throw new Error(`Registry entry '${plugin.id}' has neither relativeSkillDir nor relativeSkillFile`);
}

// resolveSource(), but a path missing from an existing cache gets one
// refresh of that source (fetch + reset, as `ag-plugin sync` does) and a
// retry: upstream may have moved the skill since the cache was cloned.
async function resolveSourceFresh(plugin, cache) {
  try {
    return await resolveSource(plugin, cache);
  } catch (err) {
    if (err.code !== SOURCE_MISSING) throw err;
    if (!isRemote(plugin)) throw new Error(`${err.message} for '${plugin.id}'`);
    const hint = "Your copy of the source or the registry is out of date: run 'ag-plugin sync' and try again.";
    if (cache.fresh) throw new Error(`${err.message} for '${plugin.id}'. ${hint}`);
    if (!cache.refresh) {
      cache.refresh = updateSourceCache({ id: plugin.source, url: cache.url, name: plugin.source })
        .then(() => null, refreshErr => refreshErr);
    }
    const refreshErr = await cache.refresh;
    try {
      return await resolveSource(plugin, cache);
    } catch (retryErr) {
      if (retryErr.code !== SOURCE_MISSING) throw retryErr;
      const why = refreshErr ? ` (updating source '${plugin.source}' failed: ${refreshErr.message.split('\n')[0]})` : '';
      throw new Error(`${retryErr.message} for '${plugin.id}'${why}. ${hint}`);
    }
  }
}

// Walk the whole tree with lstat (never following links) before anything is
// copied: a skill containing a symlink (`key -> ~/.ssh/id_rsa`) or a special
// file is refused as a whole.
async function assertPlainTree(root, remote) {
  const from = remote ? 'remote source' : 'source';
  const pending = [''];
  while (pending.length > 0) {
    const rel = pending.pop();
    const entries = await fs.readdir(path.join(root, rel));
    for (const name of entries) {
      const childRel = rel ? path.join(rel, name) : name;
      const stat = await fs.lstat(path.join(root, childRel));
      const shown = childRel.split(path.sep).join('/');
      if (stat.isSymbolicLink()) throw new Error(`Refusing to copy symlink from ${from}: ${shown}`);
      if (stat.isDirectory()) pending.push(childRel);
      else if (!stat.isFile()) throw new Error(`Refusing to copy special file from ${from}: ${shown}`);
    }
  }
}

// Install into every target or into none: each target is first written to a
// staging sibling, then swapped in (previous install renamed aside, staged
// copy renamed in, aside deleted). Any failure removes only the staging
// copies and puts previous installs back, so a failed reinstall never
// uninstalls anything. Targets are swapped in order; callers pass the
// canonical PLUGIN_DIR marker last.
async function installTransactional(targets, populate) {
  const staged = [];
  try {
    for (const target of targets) {
      await fs.ensureDir(path.dirname(target));
      const staging = transientPath(target, 'staging');
      staged.push({ target, staging, aside: null });
      await populate(staging);
    }
  } catch (err) {
    await Promise.all(staged.map(s => fs.remove(s.staging).catch(() => {})));
    throw err;
  }

  const swapped = [];
  try {
    for (const entry of staged) {
      if (await pathPresent(entry.target)) {
        const aside = transientPath(entry.target, 'old');
        await renameWithRetry(entry.target, aside);
        entry.aside = aside;
      }
      try {
        await renameWithRetry(entry.staging, entry.target);
      } catch (err) {
        if (entry.aside) await renameWithRetry(entry.aside, entry.target).catch(() => {});
        entry.aside = null;
        throw err;
      }
      swapped.push(entry);
    }
  } catch (err) {
    for (const entry of swapped.reverse()) {
      await fs.remove(entry.target).catch(() => {});
      if (entry.aside) await renameWithRetry(entry.aside, entry.target).catch(() => {});
    }
    await Promise.all(staged.map(s => fs.remove(s.staging).catch(() => {})));
    throw err;
  }
  await Promise.all(staged.map(s => (s.aside ? fs.remove(s.aside).catch(() => {}) : null)));
}

// Remove staging/aside siblings left behind by installs that died midway.
async function sweepTransient(dir) {
  let names;
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    return;
  }
  await Promise.all(names.map(async (name) => {
    const match = TRANSIENT_RE.exec(name);
    if (!match) return;
    const pid = Number(match[1]);
    if (pid === process.pid || isPidAlive(pid)) return;
    await fs.remove(path.join(dir, name)).catch(() => {});
  }));
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function installOne(plugin, { cache, basePluginDir, baseSkillDir }) {
  assertPluginId(plugin.id);
  const remote = isRemote(plugin);
  const skillTarget = path.join(path.resolve(baseSkillDir), plugin.id);
  const pluginTarget = path.join(path.resolve(basePluginDir), plugin.id);
  const { sourceDir, sourceFile } = await resolveSourceFresh(plugin, cache);

  let populate;
  if (sourceFile) {
    const content = await fs.readFile(sourceFile, 'utf8');
    const fileBasename = path.basename(sourceFile);
    const skillMd = buildSingleFileSkillMd(plugin, content);
    populate = async (dest) => {
      await fs.ensureDir(dest);
      await fs.writeFile(path.join(dest, fileBasename), content);
      await fs.writeFile(path.join(dest, 'SKILL.md'), skillMd);
    };
  } else {
    await assertPlainTree(sourceDir, remote);
    // The filter re-checks during the copy in case the tree changed since.
    const copyOpts = {
      filter: (src) => {
        if (fs.lstatSync(src).isSymbolicLink()) {
          throw new Error(`Refusing to copy symlink from ${remote ? 'remote ' : ''}source: ${path.relative(sourceDir, src) || src}`);
        }
        return true;
      }
    };
    populate = dest => fs.copy(sourceDir, dest, copyOpts);
  }

  // PLUGIN_DIR is the canonical "installed" marker (see getInstalledPlugins)
  // and is swapped in last.
  await installTransactional([skillTarget, pluginTarget], populate);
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
  await sweepTransient(baseSkillDir);
  await sweepTransient(basePluginDir);
  const caches = await prepareSourceCaches(ids.map(id => byId.get(id)).filter(Boolean));

  for (const id of ids) {
    const plugin = byId.get(id);
    if (!plugin) {
      results.fail.push(stripControlChars(`${id}: Unknown plugin id`));
      results.failedIds.push(id);
      continue;
    }
    const label = plugin.name || plugin.id;
    try {
      await installOne(plugin, { cache: caches.get(plugin.source), basePluginDir, baseSkillDir });
      results.success.push(label);
      results.installedIds.push(id);
    } catch (err) {
      // Messages can carry upstream-controlled paths: no terminal escapes.
      results.fail.push(stripControlChars(`${label}: ${err.message}`));
      results.failedIds.push(id);
    }
  }

  return results;
}

// Remove an installed plugin from the given scope. Resolves true if it was
// installed (canonical PLUGIN_DIR marker present) and has been removed.
// Folders that only exist in SKILLS_DIR were not installed by ag-plugin (the
// runtime dir is shared with other tools) and are left alone. SKILLS_DIR goes
// first and the marker last, so an interruption leaves it listed (and
// uninstallable). Throws on ids that are not a single folder name.
async function uninstallPlugin(id, scope) {
  assertPluginId(id);
  const basePluginDir = scope === 'user' ? GLOBAL_PLUGIN_DIR : LOCAL_PLUGIN_DIR;
  const baseSkillDir = scope === 'user' ? GLOBAL_SKILLS_DIR : LOCAL_SKILLS_DIR;

  const skillTarget = path.join(path.resolve(baseSkillDir), id);
  const pluginTarget = path.join(path.resolve(basePluginDir), id);

  if (!(await pathPresent(pluginTarget))) return false;
  if (await pathPresent(skillTarget)) await fs.remove(skillTarget);
  await fs.remove(pluginTarget);
  return true;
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
