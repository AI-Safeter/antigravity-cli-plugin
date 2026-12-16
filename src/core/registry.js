// Loading the plugin registry (the list of installable skills).
//
// Resolution order:
//   1. user registry (USER_REGISTRY_PATH, written by Sync) if its schemaVersion
//      matches; an outdated one is rebuilt. One written by another release
//      (packageVersion differs) is merged with this release's shipped catalog
//      first (see upgradeUserRegistry);
//   2. otherwise the registry shipped in the npm package;
//   3. rebuild from the source cache when neither is usable (missing/corrupt).
// A rebuild first tries a best-effort sync of missing remote sources and falls
// back to the already-cached sources when the network is unavailable.

const fs = require('fs-extra');
const chalk = require('chalk');
const {
  USER_REGISTRY_PATH,
  SHIPPED_REGISTRY_PATH,
  SHIPPED_SOURCES_PATH,
  CATEGORIES_PATH,
  PACKAGE_JSON_PATH
} = require('./paths');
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

function packageVersionOf(data) {
  return data && !Array.isArray(data) && typeof data.packageVersion === 'string' ? data.packageVersion : null;
}

async function readJsonOrNull(file) {
  try {
    return await fs.readJson(file);
  } catch (err) {
    return null;
  }
}

async function currentPackageVersion() {
  const pkg = await readJsonOrNull(PACKAGE_JSON_PATH);
  return pkg && typeof pkg.version === 'string' ? pkg.version : null;
}

function sourceIdOf(plugin) {
  return plugin && plugin.source ? plugin.source : 'local';
}

// A user registry written by another release (3.3.1 wrote none) still lists
// that release's catalog: skills re-pointed or added since would be
// "Unknown plugin id" until the user syncs. Rebuild it offline from this
// release's shipped catalog (entries of sources enabled in the user's
// sources.json) plus the old registry's entries of custom sources that are
// still enabled, which only a sync could index. Written back stamped with this version, so this
// runs once per upgrade. Resolves the merged plugin list.
async function upgradeUserRegistry(userPlugins, { schemaVersion, packageVersion }) {
  const sourcesStore = require('./sources');
  const [shippedData, shippedSourcesRaw, sources] = await Promise.all([
    fs.readJson(SHIPPED_REGISTRY_PATH),
    readJsonOrNull(SHIPPED_SOURCES_PATH),
    sourcesStore.loadSources()
  ]);
  const shipped = extractPlugins(shippedData).plugins;
  const sourceList = Array.isArray(sources) ? sources.filter(s => s && typeof s.id === 'string') : [];
  const enabled = new Set(sourceList.filter(s => s.enabled).map(s => s.id));
  const builtin = new Set(['local']);
  for (const s of Array.isArray(shippedSourcesRaw) ? shippedSourcesRaw : []) {
    if (s && s.builtin && typeof s.id === 'string') builtin.add(s.id);
  }
  for (const s of sourceList) if (s.builtin) builtin.add(s.id);

  const merged = [];
  const seen = new Set();
  const add = (plugin) => {
    if (!plugin || typeof plugin.id !== 'string' || seen.has(plugin.id)) return;
    seen.add(plugin.id);
    merged.push(plugin);
  };
  shipped.filter(p => enabled.has(sourceIdOf(p))).forEach(add);
  // Custom-source entries only while that source is still configured and
  // enabled (a sync would drop the others too).
  userPlugins.filter(p => !builtin.has(sourceIdOf(p)) && enabled.has(sourceIdOf(p))).forEach(add);

  const data = { schemaVersion };
  if (packageVersion) data.packageVersion = packageVersion;
  data.plugins = merged;
  try {
    await sourcesStore.writeJsonAtomic(USER_REGISTRY_PATH, data);
  } catch (err) {
    // Read-only home: use the merged list for this run, retry next time.
  }
  return merged;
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
      const data = await fs.readJson(USER_REGISTRY_PATH);
      const { plugins, schemaVersion } = extractPlugins(data);
      if (schemaVersion !== REGISTRY_SCHEMA_VERSION) {
        warn(`Registry schema is outdated (${schemaVersion} -> ${REGISTRY_SCHEMA_VERSION}). Rebuilding...`);
        return (await rebuildAndRead()).plugins;
      }
      const version = await currentPackageVersion();
      if (version && packageVersionOf(data) !== version) {
        try {
          return await upgradeUserRegistry(plugins, { schemaVersion, packageVersion: version });
        } catch (err) {
          return plugins; // shipped catalog unreadable: keep what we have
        }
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
