// Single source of truth for every filesystem location ag-plugin touches.
//
// Environment overrides (mainly for tests and sandboxed CI runs):
//   AG_PLUGIN_HOME        replaces ~/.antigravity (registry, sources, cache, global plugins)
//   AG_PLUGIN_SKILLS_DIR  replaces ~/.gemini/antigravity-cli/skills (global runtime skills mirror)
//
// Values are resolved once, at require time. Tests that need a sandbox must set
// the env vars before the first require of this module.

const fs = require('fs');
const os = require('os');
const path = require('path');

const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');

const AG_HOME = process.env.AG_PLUGIN_HOME
  ? path.resolve(process.env.AG_PLUGIN_HOME)
  : path.join(os.homedir(), '.antigravity');

const CACHE_SOURCES_DIR = path.join(AG_HOME, 'cache', 'sources');

// Ids accepted for existing sources (3.3.1 never validated hand-edited ids, so
// stay lenient: no path separators, no leading dot/dash). New sources created
// from the UI must use the stricter kebab-case NEW_SOURCE_ID_RE.
const SOURCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const NEW_SOURCE_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

// Resolve the cache directory of one source. Source ids come from a
// user-editable JSON file, so refuse anything that could escape the cache root.
function getCacheDir(sourceId) {
  if (typeof sourceId !== 'string' || !SOURCE_ID_RE.test(sourceId)) {
    throw new Error(`Invalid source id '${sourceId}': use letters, digits, '.', '_' or '-' (no path separators).`);
  }
  return path.join(CACHE_SOURCES_DIR, sourceId);
}

const GLOBAL_PLUGIN_DIR = path.join(AG_HOME, 'plugins');
const GLOBAL_SKILLS_DIR = process.env.AG_PLUGIN_SKILLS_DIR
  ? path.resolve(process.env.AG_PLUGIN_SKILLS_DIR)
  : path.join(os.homedir(), '.gemini', 'antigravity-cli', 'skills');
const LOCAL_PLUGIN_DIR = path.join(process.cwd(), '.antigravity', 'plugins');
const LOCAL_SKILLS_DIR = path.join(process.cwd(), '.agents', 'skills');

// Physical location of `dir`, which need not exist yet: the real path of its
// nearest existing ancestor with the missing tail appended. process.cwd() is
// always physical while os.homedir() and AG_PLUGIN_HOME are not (a symlinked
// /home on Fedora Atomic or FreeBSD, macOS's /var -> /private/var), so plain
// string comparison would miss that two paths are the same folder.
function physicalPath(dir) {
  let current = path.resolve(dir);
  const tail = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...tail.reverse());
    } catch (err) {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(dir);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

// True when `a` and `b` name the same folder (case-insensitively on Windows).
function samePath(a, b, platform = process.platform) {
  const fold = (p) => (platform === 'win32' ? p.toLowerCase() : p);
  return fold(physicalPath(a)) === fold(physicalPath(b));
}

// True when the project scope would write into the user scope's directories,
// e.g. when ag-plugin runs from the home directory (./.antigravity/plugins ==
// ~/.antigravity/plugins). Callers must not treat the two scopes as distinct then.
const SCOPES_COLLIDE =
  samePath(LOCAL_PLUGIN_DIR, GLOBAL_PLUGIN_DIR) ||
  samePath(LOCAL_SKILLS_DIR, GLOBAL_SKILLS_DIR);

module.exports = {
  PACKAGE_ROOT,
  AG_HOME,
  CACHE_SOURCES_DIR,
  SOURCE_ID_RE,
  NEW_SOURCE_ID_RE,
  getCacheDir,
  physicalPath,
  samePath,
  SCOPES_COLLIDE,

  // User-side state
  USER_REGISTRY_PATH: path.join(AG_HOME, 'registry.json'),
  USER_SOURCES_PATH: path.join(AG_HOME, 'sources.json'),
  LEGACY_MIGRATION_FLAG: path.join(AG_HOME, '.legacy-skills-migrated'),
  LEGACY_GLOBAL_SKILLS_DIR: path.join(os.homedir(), '.gemini', 'antigravity', 'skills'),

  // Files shipped inside the npm package
  SHIPPED_REGISTRY_PATH: path.join(PACKAGE_ROOT, 'registry.json'),
  SHIPPED_SOURCES_PATH: path.join(PACKAGE_ROOT, 'sources.json'),
  CATEGORIES_PATH: path.join(PACKAGE_ROOT, 'categories.json'),
  CURATED_PATH: path.join(PACKAGE_ROOT, 'curated-skills.json'),
  PACKAGE_JSON_PATH: path.join(PACKAGE_ROOT, 'package.json'),
  LOCAL_PLUGINS_SRC_DIR: path.join(PACKAGE_ROOT, 'plugins'),

  // Install targets. PLUGIN_DIR is the canonical "installed" marker; SKILLS_DIR
  // is the runtime mirror antigravity-cli reads.
  GLOBAL_PLUGIN_DIR,
  GLOBAL_SKILLS_DIR,
  LOCAL_PLUGIN_DIR,
  LOCAL_SKILLS_DIR
};
