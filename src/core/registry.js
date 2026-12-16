// Loading the plugin registry (the list of installable skills).
//
// Resolution order:
//   1. user registry (USER_REGISTRY_PATH, written by Sync) if its schemaVersion
//      matches; an outdated one is rebuilt;
//   2. otherwise the registry shipped in the npm package;
//   3. rebuild from the source cache when neither is usable (missing/corrupt).
// A rebuild first tries a best-effort sync of missing remote sources and falls
// back to the already-cached sources when the network is unavailable.

const fs = require('fs-extra');
const chalk = require('chalk');
const { USER_REGISTRY_PATH, SHIPPED_REGISTRY_PATH, CATEGORIES_PATH } = require('./paths');
const { sanitizeText } = require('../cli/sanitize');

function extractPlugins(data) {
  // Accept both the current schema { schemaVersion, plugins: [...] } and the
  // legacy bare array.
  if (Array.isArray(data)) return { plugins: data, schemaVersion: 0 };
  if (data && Array.isArray(data.plugins)) {
    return { plugins: data.plugins, schemaVersion: data.schemaVersion || 0 };
  }
  throw new Error('Registry format is invalid.');
}

async function readRegistryFile(p) {
  return extractPlugins(await fs.readJson(p));
}

// Default loggers. Messages carry skill ids, source names and git errors
// from upstream repositories, so they are sanitized before reaching the
// terminal (a custom `log` function sanitizes on its own, e.g. the CLI's
// out.warn).
function defaultWarn(msg) {
  console.warn(chalk.yellow(sanitizeText(msg)));
}

function defaultLog(msg) {
  console.log(sanitizeText(msg));
}

// options.log: undefined → warnings via console.warn and generateRegistry
// progress via console.log (both sanitized); null → silent; function(msg) →
// receives warnings and is passed through to generateRegistry.
// options.deps: { generateRegistry, REGISTRY_SCHEMA_VERSION } override (tests).
async function getRegistry({ log: logOption, deps } = {}) {
  const warn = logOption === undefined ? defaultWarn : (typeof logOption === 'function' ? logOption : () => {});
  const log = logOption === undefined ? defaultLog : logOption;
  const { generateRegistry, REGISTRY_SCHEMA_VERSION } = deps || require('../../scripts/update-registry');

  const rebuildAndRead = async () => {
    // Try a best-effort sync so users on a schema bump still get the full
    // remote catalog. If the network is unreachable, fall back to whatever is
    // already cached and warn - better than silently dropping remote entries.
    try {
      await generateRegistry({ registryPath: USER_REGISTRY_PATH, autoSync: true, allowEmptyCache: true, log });
    } catch (syncErr) {
      warn(`Could not refresh remote sources (${syncErr.message}). Continuing with locally-cached sources.`);
      await generateRegistry({ registryPath: USER_REGISTRY_PATH, allowEmptyCache: true, log });
    }
    return readRegistryFile(USER_REGISTRY_PATH);
  };

  try {
    if (await fs.pathExists(USER_REGISTRY_PATH)) {
      const { plugins, schemaVersion } = await readRegistryFile(USER_REGISTRY_PATH);
      if (schemaVersion !== REGISTRY_SCHEMA_VERSION) {
        warn(`Registry schema is outdated (${schemaVersion} -> ${REGISTRY_SCHEMA_VERSION}). Rebuilding...`);
        return (await rebuildAndRead()).plugins;
      }
      return plugins;
    }

    if (!(await fs.pathExists(SHIPPED_REGISTRY_PATH))) {
      return (await rebuildAndRead()).plugins;
    }
    return (await readRegistryFile(SHIPPED_REGISTRY_PATH)).plugins;
  } catch (err) {
    warn(`Registry is missing or corrupt: ${err.message}. Attempting to rebuild registry...`);
    try {
      return (await rebuildAndRead()).plugins;
    } catch (rebuildErr) {
      throw new Error(`Unable to load registry: ${rebuildErr.message}`);
    }
  }
}

// Category metadata ({ id, label, order }) from the shipped categories.json.
function loadCategoriesMeta() {
  try {
    const data = fs.readJsonSync(CATEGORIES_PATH);
    return data && Array.isArray(data.categories) ? data.categories : [];
  } catch (err) {
    return [];
  }
}

module.exports = {
  getRegistry,
  extractPlugins,
  readRegistryFile,
  loadCategoriesMeta
};
