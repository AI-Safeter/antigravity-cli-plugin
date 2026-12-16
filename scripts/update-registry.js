const fs = require('fs-extra');
const path = require('path');
const {
  CACHE_SOURCES_DIR,
  SOURCE_ID_RE,
  getCacheDir,
  SHIPPED_REGISTRY_PATH,
  SHIPPED_SOURCES_PATH,
  CATEGORIES_PATH,
  CURATED_PATH,
  LOCAL_PLUGINS_SRC_DIR,
  PACKAGE_JSON_PATH
} = require('../src/core/paths');
// loadSources and writeJsonAtomic are called through the module object (not
// destructured) so tests can spy on them.
const sourcesStore = require('../src/core/sources');
const {
  mergeBuiltinFlags,
  isCachePopulated,
  syncSources
} = sourcesStore;
const { parseFrontmatter, stringField } = require('../src/core/frontmatter');
const { stripControlChars } = require('../src/core/git');

// Bump this when changing the registry.json shape so old user-side registries
// get rebuilt automatically on next launch.
const REGISTRY_SCHEMA_VERSION = 1;

const DEFAULT_REPOSITORY = 'https://github.com/AI-Safeter/antigravity-cli-plugin';

// Sources whose every skill is indexed when categories.json has no assignments
// (legacy mode). With assignments present, categories.json is authoritative.
const INCLUDE_ALL_SOURCES = new Set([
  'claude-skills-official',
  'claude-scientific-skills',
  'claude-plugins-official'
]);

// Category of skills from custom (user-added) sources that categories.json
// does not assign.
const CUSTOM_CATEGORY = 'custom';

// awesome-cursorrules filename suffixes stripped to derive the skill id.
// Changing these changes published ids (categories.json, installed plugins).
const MDC_STEM_SUFFIXES = [/-cursorrules-prompt-file$/, /-cursorrules-pro$/, /-cursorrules$/];

// Log lines embed upstream-controlled text (file paths, YAML errors, git
// stderr), so control characters are stripped before anything is printed.
function resolveLogger(log) {
  if (log === null) return () => {};
  const sink = typeof log === 'function' ? log : (msg) => console.log(msg);
  return (msg) => sink(stripControlChars(msg));
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

// Code-unit comparison: deterministic regardless of the machine's locale.
function compareStrings(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function loadJsonSync(file, fallback, log, label) {
  try {
    return fs.readJsonSync(file);
  } catch (err) {
    if (log && err.code !== 'ENOENT') {
      log(`Warning: could not load ${label} (${err.message}). Continuing without it.`);
    }
    return fallback;
  }
}

function loadCuratedSkills(curatedPath, log) {
  const data = loadJsonSync(curatedPath, {}, log, path.basename(curatedPath));
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

// categories.json is the source of truth for what's KEPT in the registry and
// which category each kept skill belongs to. If it has assignments, only
// skills listed there are included in the registry output.
function loadCategoryAssignments(categoriesPath, log) {
  const data = loadJsonSync(categoriesPath, null, log, path.basename(categoriesPath));
  const assignments = data && data.assignments;
  return assignments && typeof assignments === 'object' && !Array.isArray(assignments) ? assignments : {};
}

async function isRegularFile(file) {
  try {
    return (await fs.lstat(file)).isFile();
  } catch (err) {
    return false;
  }
}

async function readSortedDir(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  return entries.sort((a, b) => compareStrings(a.name, b.name));
}

// Folder skills: any directory containing a SKILL.md. Symlinked directories
// and files are ignored (upstream repos are untrusted).
async function findSkills(dir) {
  const results = [];
  try {
    for (const entry of await readSortedDir(dir)) {
      if (entry.name.startsWith('.') && entry.name !== '.gemini') continue;
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(dir, entry.name);
      const skillFile = path.join(fullPath, 'SKILL.md');
      if (await isRegularFile(skillFile)) {
        results.push(skillFile);
      } else {
        results.push(...(await findSkills(fullPath)));
      }
    }
  } catch (err) {
    // Ignore traversal errors so a single bad dir can't sink the whole sync
  }
  return results;
}

// awesome-cursorrules ships each rule as a <name>.mdc file with YAML
// frontmatter (description, globs, alwaysApply) and a markdown body. Each .mdc
// is a single-file skill: the id derives from the filename stem, the
// description from frontmatter, and the installer wraps it in a skill folder.
async function findCursorRuleMdcs(dir) {
  const results = [];
  try {
    for (const entry of await readSortedDir(dir)) {
      if (entry.isFile() && entry.name.endsWith('.mdc')) {
        results.push(path.join(dir, entry.name));
      } else if (entry.isDirectory() && !entry.name.startsWith('.')) {
        results.push(...(await findCursorRuleMdcs(path.join(dir, entry.name))));
      }
    }
  } catch (err) {
    // ignore
  }
  return results;
}

function mdcStem(rawStem) {
  return MDC_STEM_SUFFIXES.reduce((stem, re) => stem.replace(re, ''), rawStem);
}

// Lower rank wins an id collision: the canonical `<name>.mdc` beats the older
// `<name>-cursorrules-prompt-file.mdc` style; ties go to the smallest path.
function compareMdcCandidates(a, b) {
  const rank = (c) => (/-cursorrules/i.test(c.rawStem) ? 1 : 0);
  return rank(a) - rank(b) || compareStrings(a.meta.relativeSkillFile, b.meta.relativeSkillFile);
}

function displayLabel(meta) {
  return `${meta.source}:${meta.relativeSkillFile || meta.relativeSkillDir || meta.id}`;
}

async function collectLocalPlugins({ localPluginsDir, assignments, hasCategoryFilter, pkgRepo, log }) {
  if (!(await fs.pathExists(localPluginsDir))) return [];
  const plugins = [];
  for (const entry of await readSortedDir(localPluginsDir)) {
    const folder = entry.name;
    if (!entry.isDirectory()) continue;
    const skillPath = path.join(localPluginsDir, folder, 'SKILL.md');
    if (!(await fs.pathExists(skillPath))) continue;
    if (hasCategoryFilter && !assignments[folder]) continue;

    let content;
    try {
      content = await fs.readFile(skillPath, 'utf8');
    } catch (err) {
      log(`Error reading ${skillPath}: ${err.message}`);
      continue;
    }

    const meta = {
      id: folder,
      name: folder,
      description: 'No description available',
      repository: pkgRepo,
      type: 'skill',
      source: 'local',
      category: assignments[folder] || 'uncategorized'
    };
    const { data, error } = parseFrontmatter(content);
    if (error) log(`Warning: invalid YAML frontmatter in local plugin ${folder} (${error.message.split('\n')[0]}); used lenient parsing.`);
    if (data) {
      meta.name = stringField(data.name) || meta.name;
      meta.description = stringField(data.description) || meta.description;
    }
    plugins.push(meta);
  }
  return plugins;
}

// Builtin sources are curated: categories.json decides which of their skills
// are kept. A custom source (added by the user) has no assignments at all,
// so every skill it contains is kept, in the 'custom' category unless
// categories.json says otherwise.
function categoryOf(skillId, { assignments, custom }) {
  return assignments[skillId] || (custom ? CUSTOM_CATEGORY : 'uncategorized');
}

async function collectMdcSkills(source, cacheDir, { assignments, hasCategoryFilter, custom, log }) {
  const candidates = [];
  for (const mdcFile of await findCursorRuleMdcs(cacheDir)) {
    const rawStem = path.basename(mdcFile, '.mdc');
    const stem = mdcStem(rawStem);
    const skillId = `${source.id}--${stem}`.toLowerCase();
    if (!custom && hasCategoryFilter && !assignments[skillId]) continue;

    let content;
    try {
      content = await fs.readFile(mdcFile, 'utf8');
    } catch (err) {
      continue;
    }

    const meta = {
      id: skillId,
      name: stem.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase()),
      description: 'Cursor rule from awesome-cursorrules.',
      repository: source.url,
      type: 'skill',
      source: source.id,
      relativeSkillFile: toPosix(path.relative(cacheDir, mdcFile)),
      category: categoryOf(skillId, { assignments, custom })
    };
    const { data } = parseFrontmatter(content);
    const description = data && stringField(data.description);
    if (description) meta.description = description;
    candidates.push({ rawStem, meta });
  }

  // Upstream sometimes keeps both `foo.mdc` and `foo-cursorrules-prompt-file.mdc`;
  // both derive the same id. Keep one, deterministically.
  const byId = new Map();
  for (const candidate of candidates) {
    const group = byId.get(candidate.meta.id);
    if (group) group.push(candidate);
    else byId.set(candidate.meta.id, [candidate]);
  }
  const winners = [];
  for (const [id, group] of byId) {
    group.sort(compareMdcCandidates);
    const [winner, ...losers] = group;
    for (const loser of losers) {
      log(`Warning: duplicate skill id '${id}': keeping ${displayLabel(winner.meta)}, skipping ${displayLabel(loser.meta)}.`);
    }
    winners.push(winner.meta);
  }
  return winners;
}

async function collectFolderSkills(source, cacheDir, { assignments, hasCategoryFilter, curated, custom }) {
  const plugins = [];
  for (const skillFile of await findSkills(cacheDir)) {
    const relativeSkillDir = toPosix(path.relative(cacheDir, path.dirname(skillFile)));
    const skillId = `${source.id}--${relativeSkillDir.replace(/\//g, '--').toLowerCase()}`;

    const isCurated = Object.prototype.hasOwnProperty.call(curated, skillId) && !!curated[skillId];
    if (custom) {
      // every skill of a custom source is kept
    } else if (hasCategoryFilter) {
      if (!assignments[skillId]) continue;
    } else if (!INCLUDE_ALL_SOURCES.has(source.id) && !isCurated) {
      continue;
    }

    let content;
    try {
      content = await fs.readFile(skillFile, 'utf8');
    } catch (err) {
      continue;
    }

    const meta = {
      id: skillId,
      name: path.basename(path.dirname(skillFile)),
      description: 'No description available',
      repository: source.url,
      type: 'skill',
      source: source.id,
      relativeSkillDir,
      category: categoryOf(skillId, { assignments, custom })
    };

    if (isCurated) {
      meta.name = stringField(curated[skillId].name) || meta.name;
      meta.description = stringField(curated[skillId].description) || meta.description;
    } else {
      const { data } = parseFrontmatter(content);
      if (data) {
        meta.name = stringField(data.name) || meta.name;
        meta.description = stringField(data.description) || meta.description;
      }
    }
    plugins.push(meta);
  }
  return plugins;
}

function sortSourcePlugins(plugins) {
  return plugins.sort((a, b) =>
    compareStrings(a.id, b.id) ||
    compareStrings(a.relativeSkillDir || a.relativeSkillFile || '', b.relativeSkillDir || b.relativeSkillFile || ''));
}

function remoteSourcesOf(sources) {
  return sources.filter(s => s && s.enabled && s.id !== 'local');
}

// Clone every enabled remote source whose cache is missing (no update of
// existing caches). Throws one Error naming every source that failed.
//   onProgress: syncSources progress events; log: string logger (null = silent)
async function syncMissingRemoteCaches(sources, { onProgress, log } = {}) {
  const say = resolveLogger(log);
  const missing = [];
  for (const src of remoteSourcesOf(Array.isArray(sources) ? sources : [])) {
    let populated = false;
    try {
      populated = await isCachePopulated(getCacheDir(src.id));
    } catch (err) {
      // invalid id: let syncSources report it as a failure
    }
    if (!populated) missing.push(src);
  }
  if (missing.length === 0) return { synced: [], failed: [] };

  const result = await syncSources(missing, {
    update: false,
    onProgress: (event) => {
      if (event.status === 'start') {
        const src = missing.find(s => s.id === event.id);
        say(`Cloning ${event.name} (${src ? src.url : '?'}) ...`);
      }
      if (typeof onProgress === 'function') onProgress(event);
    }
  });

  if (result.failed.length > 0) {
    const details = result.failed.map(f => `${f.id}: ${f.error}`).join('; ');
    const err = new Error(stripControlChars(
      `Failed to clone source(s) [${result.failed.map(f => f.id).join(', ')}]: ${details}. ` +
      `Check your network, or clone the source manually into ${CACHE_SOURCES_DIR}${path.sep}<id> and re-run.`
    ));
    err.failed = result.failed;
    throw err;
  }
  return result;
}

// { repository, version } of package.json (repository falls back to the
// upstream URL, version to null).
async function readPackageInfo(packageJsonPath) {
  let pkg = null;
  try {
    pkg = await fs.readJson(packageJsonPath);
  } catch (err) {
    // fall back
  }
  const repoUrl = pkg && pkg.repository && pkg.repository.url;
  return {
    repository: typeof repoUrl === 'string'
      ? repoUrl.replace(/^git\+/, '').replace(/\.git$/, '')
      : DEFAULT_REPOSITORY,
    version: pkg && typeof pkg.version === 'string' ? pkg.version : null
  };
}

// Ids of the builtin sources in the shipped sources.json.
async function readShippedBuiltinIds(shippedSourcesPath) {
  try {
    const list = await fs.readJson(shippedSourcesPath);
    if (Array.isArray(list)) {
      return new Set(list.filter(s => s && s.builtin && typeof s.id === 'string').map(s => s.id));
    }
  } catch (err) {
    // none known
  }
  return new Set();
}

// A source the user added: not marked builtin and not a builtin of the
// shipped sources.json (whose flags a hand-edited user file may lack).
function isCustomSource(source, shippedBuiltinIds) {
  return Boolean(source) && source.id !== 'local' && !source.builtin && !shippedBuiltinIds.has(source.id);
}

// Build registry.json from the enabled sources and write it atomically.
// Options:
//   registryPath      output file (default: the shipped registry.json)
//   sources           explicit source list (default: the shipped sources.json
//                     for the shipped registry, else loadSources())
//   sourcesPath       read the source list from this JSON file instead
//   autoSync          clone missing remote caches first
//   allowEmptyCache   skip the shipped-registry guard against missing caches
//   log               string logger, default console.log; null = silent
//   cacheRoot, categoriesPath, curatedPath, localPluginsDir, packageJsonPath,
//   shippedSourcesPath: path overrides (tests)
// Returns { schemaVersion, packageVersion?, plugins }. Registries other than
// the shipped one carry the packageVersion that wrote them (see
// core/registry.js); the shipped one does not, so its bytes only change
// with its content.
async function generateRegistry(options = {}) {
  const log = resolveLogger(options.log);
  const registryPath = options.registryPath || SHIPPED_REGISTRY_PATH;
  const isShippedRegistry = path.resolve(registryPath) === path.resolve(SHIPPED_REGISTRY_PATH);
  const cacheRoot = options.cacheRoot ? path.resolve(options.cacheRoot) : CACHE_SOURCES_DIR;
  const localPluginsDir = options.localPluginsDir || LOCAL_PLUGINS_SRC_DIR;
  const shippedSourcesPath = options.shippedSourcesPath || SHIPPED_SOURCES_PATH;

  const cacheDirFor = (id) => {
    if (cacheRoot === CACHE_SOURCES_DIR) return getCacheDir(id);
    if (typeof id !== 'string' || !SOURCE_ID_RE.test(id)) {
      throw new Error(`Invalid source id '${id}': use letters, digits, '.', '_' or '-' (no path separators).`);
    }
    return path.join(cacheRoot, id);
  };

  const pkg = await readPackageInfo(options.packageJsonPath || PACKAGE_JSON_PATH);
  const pkgRepo = pkg.repository;

  let sources;
  if (options.sources) {
    sources = options.sources;
  } else if (options.sourcesPath) {
    sources = await fs.readJson(options.sourcesPath);
  } else if (isShippedRegistry) {
    // The shipped catalog is built from the shipped sources only, never from
    // the maintainer's own ~/.antigravity/sources.json (custom sources,
    // local enable/disable choices).
    sources = await fs.readJson(shippedSourcesPath);
  } else {
    sources = await sourcesStore.loadSources();
  }
  if (!Array.isArray(sources)) throw new Error('Source list must be an array.');
  const shippedBuiltinIds = await readShippedBuiltinIds(shippedSourcesPath);

  const curated = loadCuratedSkills(options.curatedPath || CURATED_PATH, log);
  const assignments = loadCategoryAssignments(options.categoriesPath || CATEGORIES_PATH, log);
  const hasCategoryFilter = Object.keys(assignments).length > 0;

  // Clone missing remote caches up-front. `npm run registry` does this so a
  // first-time contributor doesn't need the in-CLI Sync flow first.
  if (options.autoSync) {
    await syncMissingRemoteCaches(sources, { log: options.log });
  }

  // Guard contributors from clobbering the shipped registry by running
  // `npm run registry` without populated caches. The CLI (which writes to the
  // user registry) passes allowEmptyCache on purpose.
  if (isShippedRegistry && !options.allowEmptyCache) {
    const missing = [];
    for (const src of remoteSourcesOf(sources)) {
      let populated = false;
      try {
        populated = await isCachePopulated(cacheDirFor(src.id));
      } catch (err) {
        // invalid id counts as missing
      }
      if (!populated) missing.push(src.id);
    }
    if (missing.length > 0) {
      throw new Error(
        `Refusing to write shipped registry.json: missing or empty remote source cache for [${missing.join(', ')}]. ` +
        `Re-run with autoSync (default for "npm run registry"), or remove the empty cache directories and retry.`
      );
    }
  }

  const ctx = { assignments, hasCategoryFilter, curated, pkgRepo, localPluginsDir, log };
  const plugins = [];
  const seenIds = new Map(); // id -> label of the entry that claimed it
  let localCount = 0;
  let remoteCount = 0;

  for (const source of sources) {
    if (!source || !source.enabled) continue;

    let found;
    if (source.id === 'local') {
      found = await collectLocalPlugins(ctx);
    } else {
      let cacheDir;
      try {
        cacheDir = cacheDirFor(source.id);
      } catch (err) {
        log(`Warning: skipping source: ${err.message}`);
        continue;
      }
      if (!(await fs.pathExists(cacheDir))) continue;
      const sourceCtx = { ...ctx, custom: isCustomSource(source, shippedBuiltinIds) };
      found = source.format === 'mdc'
        ? await collectMdcSkills(source, cacheDir, sourceCtx)
        : await collectFolderSkills(source, cacheDir, sourceCtx);
    }

    // Source order follows the sources list; within a source, sort by id so
    // the committed registry.json is stable across filesystems.
    for (const meta of sortSourcePlugins(found)) {
      if (seenIds.has(meta.id)) {
        log(`Warning: duplicate skill id '${meta.id}': keeping ${seenIds.get(meta.id)}, skipping ${displayLabel(meta)}.`);
        continue;
      }
      seenIds.set(meta.id, displayLabel(meta));
      plugins.push(meta);
      if (meta.source === 'local') localCount++;
      else remoteCount++;
    }
  }

  // generatedAt is intentionally omitted to keep the committed registry.json
  // diff-stable across regenerations. Schema mismatches drive rebuilds, not age.
  const registry = { schemaVersion: REGISTRY_SCHEMA_VERSION };
  if (!isShippedRegistry && pkg.version) registry.packageVersion = pkg.version;
  registry.plugins = plugins;

  try {
    await sourcesStore.writeJsonAtomic(registryPath, registry);
  } catch (err) {
    throw new Error(`Failed to write registry.json: ${err.message}`);
  }
  log(`Generated registry with ${plugins.length} skills (${localCount} local, ${remoteCount} remote).`);
  return registry;
}

module.exports = {
  generateRegistry,
  REGISTRY_SCHEMA_VERSION,
  CUSTOM_CATEGORY,
  mergeBuiltinFlags,
  syncMissingRemoteCaches
};

if (require.main === module) {
  generateRegistry({ autoSync: true }).catch(err => {
    console.error('Critical error generating registry:', err.message);
    process.exit(1);
  });
}
