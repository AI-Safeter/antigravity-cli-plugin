// Single source of truth for every filesystem location ag-plugin touches.
//
// Environment overrides (mainly for tests and sandboxed CI runs):
//   AG_PLUGIN_HOME        replaces ~/.antigravity (registry, sources, cache, global plugins)
//   AG_PLUGIN_SKILLS_DIR  replaces ~/.gemini/antigravity-cli/skills (global runtime skills mirror)
//
// Values are resolved once, at require time. Tests that need a sandbox must set
// the env vars before the first require of this module.

const os = require('os');
const path = require('path');

const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');

const AG_HOME = process.env.AG_PLUGIN_HOME
  ? path.resolve(process.env.AG_PLUGIN_HOME)
  : path.join(os.homedir(), '.antigravity');

const CACHE_SOURCES_DIR = path.join(AG_HOME, 'cache', 'sources');

const SOURCE_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

// Resolve the cache directory of one source. Source ids come from a
// user-editable JSON file, so refuse anything that could escape the cache root.
function getCacheDir(sourceId) {
  if (typeof sourceId !== 'string' || !SOURCE_ID_RE.test(sourceId)) {
    throw new Error(`Invalid source id '${sourceId}': must be lowercase kebab-case.`);
  }
  return path.join(CACHE_SOURCES_DIR, sourceId);
}

module.exports = {
  PACKAGE_ROOT,
  AG_HOME,
  CACHE_SOURCES_DIR,
  SOURCE_ID_RE,
  getCacheDir,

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
  GLOBAL_PLUGIN_DIR: path.join(AG_HOME, 'plugins'),
  GLOBAL_SKILLS_DIR: process.env.AG_PLUGIN_SKILLS_DIR
    ? path.resolve(process.env.AG_PLUGIN_SKILLS_DIR)
    : path.join(os.homedir(), '.gemini', 'antigravity-cli', 'skills'),
  LOCAL_PLUGIN_DIR: path.join(process.cwd(), '.antigravity', 'plugins'),
  LOCAL_SKILLS_DIR: path.join(process.cwd(), '.agents', 'skills')
};
