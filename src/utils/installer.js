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
  renameWithRetry,
  restoreNewestAside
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
const TRANSIENT_RE = /^\.(.+)\.ag-(staging|old)-(\d+)-[0-9a-f]+$/;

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

// A finished install of one target: a real directory (never a symlink).
// Installs only ever rename complete staging copies into place.
async function isCompleteInstall(target) {
  try {
    return (await fs.lstat(target)).isDirectory();
  } catch (err) {
    return false;
  }
}

// Rename `target` to a fresh aside name. Resolves the aside, or null when
// there is nothing to set aside: absent, or it vanished meanwhile (another
// process installing the same id set it aside first; if that one renames
// its copy in again, the rename in below notices).
async function moveAside(target) {
  if (!(await pathPresent(target))) return null;
  const aside = transientPath(target, 'old');
  try {
    await renameWithRetry(target, aside);
    return aside;
  } catch (err) {
    if (err.code === 'ENOENT' || !(await pathPresent(target))) return null;
    throw err;
  }
}

// rename() errors meaning "something is at the destination" (EPERM/EACCES:
// a directory onto an existing one on Windows).
const DEST_EXISTS_CODES = new Set(['ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES']);
const MAX_SWAP_ATTEMPTS = 3;

// After a failed swap, put a set-aside copy back at entry.target (the
// previous install first, then any copy another process had swapped in).
// Once the target exists the remaining asides are deleted; if nothing could
// be put back they stay, for the next sweep to restore.
async function restoreAsides(entry) {
  for (const aside of entry.asides) {
    if (await pathPresent(entry.target)) break;
    await renameWithRetry(aside, entry.target).catch(() => {});
  }
  if (!(await pathPresent(entry.target))) return;
  await Promise.all(entry.asides.map(dir => fs.remove(dir).catch(() => {})));
  entry.asides = [];
}

// Swap entry.staging in at entry.target. Another ag-plugin process may be
// installing the same id at the same time (there is no lock): the target
// can vanish between the presence check and the rename aside, or reappear
// between the rename aside and the rename in. A target that reappeared is
// set aside once more and the rename retried; if it reappears again, the
// other process's copy (complete by construction) is kept and counts as
// success.
async function swapInTarget(entry) {
  const previous = await moveAside(entry.target);
  if (previous) entry.asides.push(previous);
  for (let attempt = 1; ; attempt++) {
    try {
      await renameWithRetry(entry.staging, entry.target);
      return;
    } catch (err) {
      const raced = await pathPresent(entry.target);
      if (raced && attempt === 1) {
        try {
          const theirs = await moveAside(entry.target);
          if (theirs) entry.asides.push(theirs);
          continue;
        } catch (asideErr) {
          // judge the state as it is
        }
      }
      if (raced && await isCompleteInstall(entry.target)) {
        entry.superseded = true;
        return;
      }
      // Gone again by now (the other process is mid-swap): retry.
      if (!raced && DEST_EXISTS_CODES.has(err.code) && attempt < MAX_SWAP_ATTEMPTS) continue;
      await restoreAsides(entry);
      throw err;
    }
  }
}

// Install into every target or into none: each target is first written to a
// staging sibling, then swapped in (previous install renamed aside, staged
// copy renamed in, aside deleted). Any failure removes only the staging
// copies and puts previous installs back, so a failed reinstall never
// uninstalls anything. Targets are swapped in order; callers pass the
// canonical PLUGIN_DIR marker first, so a runtime folder without a marker
// is never left behind by ag-plugin (see installOne).
async function installTransactional(targets, populate) {
  const staged = [];
  try {
    for (const target of targets) {
      await fs.ensureDir(path.dirname(target));
      const staging = transientPath(target, 'staging');
      staged.push({ target, staging, asides: [], superseded: false });
      await populate(staging);
    }
  } catch (err) {
    await Promise.all(staged.map(s => fs.remove(s.staging).catch(() => {})));
    throw err;
  }

  const swapped = [];
  try {
    for (const entry of staged) {
      await swapInTarget(entry);
      swapped.push(entry);
    }
  } catch (err) {
    for (const entry of swapped.reverse()) {
      if (!entry.superseded) await fs.remove(entry.target).catch(() => {});
      await restoreAsides(entry);
    }
    await Promise.all(staged.map(s => fs.remove(s.staging).catch(() => {})));
    throw err;
  }
  await Promise.all(staged.flatMap(s => (s.superseded ? [...s.asides, s.staging] : s.asides))
    .map(dir => fs.remove(dir).catch(() => {})));
}

// Clean up after installs that died midway (dead pid in the name): staging
// copies are deleted; a previous install set aside is deleted too, unless
// its target is missing (crash between the two renames of a swap), in which
// case it is moved back so the installed plugin is not lost. `restorable(id)`
// can veto that (a runtime copy whose plugin was uninstalled since).
async function sweepTransient(dir, restorable = async () => true) {
  let names;
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    return;
  }
  const doomed = [];
  const asidesById = new Map();
  for (const name of names) {
    const match = TRANSIENT_RE.exec(name);
    if (!match) continue;
    const [, id, kind, pidText] = match;
    if (isPidAlive(Number(pidText))) continue;
    const full = path.join(dir, name);
    if (kind === 'old' && id !== '.' && id !== '..' && !/[\\/]/.test(id)) {
      if (!asidesById.has(id)) asidesById.set(id, []);
      asidesById.get(id).push(full);
    } else {
      doomed.push(full);
    }
  }
  for (const [id, asides] of asidesById) {
    if (await restorable(id)) doomed.push(...(await restoreNewestAside(path.join(dir, id), asides)));
    else doomed.push(...asides);
  }
  await Promise.all(doomed.map(p => fs.remove(p).catch(() => {})));
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// True when a live process has staging/aside siblings for `id` in `dir`,
// i.e. is installing it right now.
async function installInProgress(dir, id) {
  let names;
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    return false;
  }
  return names.some((name) => {
    const match = TRANSIENT_RE.exec(name);
    return Boolean(match) && match[1] === id && isPidAlive(Number(match[3]));
  });
}

// Whether ag-plugin's marker for `id` exists. Another process reinstalling
// the same id moves the marker aside for a moment: that counts as present.
// Checked again after the listing, in case that process finished meanwhile.
async function hasMarker(pluginTarget, id) {
  if (await pathPresent(pluginTarget)) return true;
  if (await installInProgress(path.dirname(pluginTarget), id)) return true;
  return pathPresent(pluginTarget);
}

async function installOne(plugin, { cache, basePluginDir, baseSkillDir }) {
  assertPluginId(plugin.id);
  const remote = isRemote(plugin);
  const skillTarget = path.join(path.resolve(baseSkillDir), plugin.id);
  const pluginTarget = path.join(path.resolve(basePluginDir), plugin.id);

  // The runtime dir is shared with the user and other tools. A folder there
  // without ag-plugin's marker is someone else's (e.g. a hand-written skill
  // of the same name): never replace it. Every ag-plugin install, 3.3.1's
  // included, has the marker, so reinstalls and updates are unaffected.
  if (await pathPresent(skillTarget) && !(await hasMarker(pluginTarget, plugin.id))) {
    throw new Error(`${skillTarget} exists but was not installed by ag-plugin; move or remove it first`);
  }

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

  // PLUGIN_DIR is the canonical "installed" marker (see getInstalledPlugins).
  // It is swapped in first: an interrupted install then shows up as installed
  // (and can be reinstalled or uninstalled) instead of leaving a runtime
  // folder that the check above would treat as someone else's.
  await installTransactional([pluginTarget, skillTarget], populate);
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
  // Markers first: a runtime copy is only restored for a plugin that is
  // (still) installed.
  await sweepTransient(basePluginDir);
  await sweepTransient(baseSkillDir, id => pathPresent(path.join(path.resolve(basePluginDir), id)));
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

async function isRealDirectory(target) {
  try {
    return (await fs.lstat(target)).isDirectory();
  } catch (err) {
    return false;
  }
}

// True when `dir` is a real folder whose SKILL.md is byte-identical to the
// one in `markerDir`: a copy ag-plugin wrote together with that marker, not a
// hand-made skill that happens to share the id.
async function isMirrorOf(dir, markerDir) {
  if (!(await isRealDirectory(dir))) return false;
  try {
    const [mirror, marker] = await Promise.all([
      fs.readFile(path.join(dir, 'SKILL.md')),
      fs.readFile(path.join(markerDir, 'SKILL.md'))
    ]);
    return mirror.equals(marker);
  } catch (err) {
    return false;
  }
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
  if (SCOPES_COLLIDE) {
    // Run from the home directory, both scopes share this marker. 3.3.1 let
    // a "project" install from $HOME write ~/.agents/skills/<id> next to
    // ~/.antigravity/plugins/<id>: remove that mirror with the marker, or it
    // stays behind forever. Only a real folder with the marker's SKILL.md; a
    // symlink or a different skill of the same name is the user's.
    const otherSkillDir = scope === 'user' ? LOCAL_SKILLS_DIR : GLOBAL_SKILLS_DIR;
    const otherSkillTarget = path.join(path.resolve(otherSkillDir), id);
    if (otherSkillTarget !== skillTarget && await isMirrorOf(otherSkillTarget, pluginTarget)) {
      await fs.remove(otherSkillTarget);
    }
  }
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
