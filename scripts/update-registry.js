const fs = require('fs-extra');
const path = require('path');
const yaml = require('js-yaml');
const {
  CACHE_SOURCES_DIR,
  SOURCE_ID_RE,
  getCacheDir,
  SHIPPED_REGISTRY_PATH,
  CATEGORIES_PATH,
  CURATED_PATH,
  LOCAL_PLUGINS_SRC_DIR,
  PACKAGE_JSON_PATH
} = require('../src/core/paths');
const {
  loadSources,
  mergeBuiltinFlags,
  isCachePopulated,
  syncSources,
  writeJsonAtomic
} = require('../src/core/sources');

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

// awesome-cursorrules filename suffixes stripped to derive the skill id.
// Changing these changes published ids (categories.json, installed plugins).
const MDC_STEM_SUFFIXES = [/-cursorrules-prompt-file$/, /-cursorrules-pro$/, /-cursorrules$/];

function resolveLogger(log) {
  if (log === null) return () => {};
  if (typeof log === 'function') return log;
  return (msg) => console.log(msg);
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

const FRONTMATTER_RE = /^﻿?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;
const TOP_LEVEL_KEY_RE = /^([A-Za-z_][\w.-]*)[ \t]*:(?=[ \t]|$)/;

function isPlainMapping(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Last resort for one `key: value` chunk that js-yaml rejects: the value text
// with continuation lines folded into one line and surrounding quotes removed.
function looseScalar(lines) {
  const first = lines[0].replace(TOP_LEVEL_KEY_RE, '').trim();
  const rest = lines.slice(1).map(l => l.trim()).filter(Boolean);
  let text = [first, ...rest].filter(Boolean).join(' ');
  const quote = text[0];
  if ((quote === '"' || quote === "'") && text.length >= 2 && text.endsWith(quote)) {
    text = text.slice(1, -1);
  }
  return text;
}

// Lenient parser for frontmatter that isn't valid YAML as a whole. Typical
// case: Cursor rules with unquoted `globs: **/*` (`*` starts a YAML alias),
// which would otherwise discard a perfectly good `description`. Splits the
// block into top-level `key:` chunks (each with its indented/continuation
// lines) and parses every chunk on its own, so quoting, escapes and block
// scalars still get real YAML semantics; only chunks that still fail fall
// back to looseScalar(). The first occurrence of a key wins.
function parseLooseFrontmatter(raw) {
  const data = {};
  let chunk = null;
  const flush = () => {
    if (!chunk) return;
    let value;
    try {
      const parsed = yaml.load(chunk.lines.join('\n'));
      value = isPlainMapping(parsed) ? parsed[chunk.key] : undefined;
    } catch (err) {
      value = looseScalar(chunk.lines);
    }
    if (value !== undefined && !Object.prototype.hasOwnProperty.call(data, chunk.key)) {
      data[chunk.key] = value;
    }
    chunk = null;
  };
  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(TOP_LEVEL_KEY_RE);
    if (match) {
      flush();
      chunk = { key: match[1], lines: [line] };
    } else if (chunk && !/^#/.test(line)) {
      chunk.lines.push(line);
    }
  }
  flush();
  return data;
}

// Parse a leading frontmatter block. Returns { data } where data is a plain
// object, or null when there is no frontmatter or it is not a mapping. When
// strict YAML parsing fails, data comes from parseLooseFrontmatter() and
// `error` carries the YAML error for callers that want to report it.
function parseFrontmatter(content) {
  const match = typeof content === 'string' ? content.match(FRONTMATTER_RE) : null;
  if (!match) return { data: null };
  const raw = match[1] || '';
  try {
    const parsed = yaml.load(raw);
    return { data: isPlainMapping(parsed) ? parsed : null };
  } catch (err) {
    return { data: parseLooseFrontmatter(raw), error: err };
  }
}

// Frontmatter values are untrusted: only accept scalars, as trimmed strings.
function stringField(value) {
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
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

async function collectMdcSkills(source, cacheDir, { assignments, hasCategoryFilter, log }) {
  const candidates = [];
  for (const mdcFile of await findCursorRuleMdcs(cacheDir)) {
    const rawStem = path.basename(mdcFile, '.mdc');
    const stem = mdcStem(rawStem);
    const skillId = `${source.id}--${stem}`.toLowerCase();
    if (hasCategoryFilter && !assignments[skillId]) continue;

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
      category: assignments[skillId] || 'uncategorized'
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

async function collectFolderSkills(source, cacheDir, { assignments, hasCategoryFilter, curated }) {
  const plugins = [];
  for (const skillFile of await findSkills(cacheDir)) {
    const relativeSkillDir = toPosix(path.relative(cacheDir, path.dirname(skillFile)));
    const skillId = `${source.id}--${relativeSkillDir.replace(/\//g, '--').toLowerCase()}`;

    const isCurated = Object.prototype.hasOwnProperty.call(curated, skillId) && !!curated[skillId];
    if (hasCategoryFilter) {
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
      category: assignments[skillId] || 'uncategorized'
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
    const err = new Error(
      `Failed to clone source(s) [${result.failed.map(f => f.id).join(', ')}]: ${details}. ` +
      `Check your network, or clone the source manually into ${CACHE_SOURCES_DIR}${path.sep}<id> and re-run.`
    );
    err.failed = result.failed;
    throw err;
  }
  return result;
}

async function readPackageRepository(packageJsonPath) {
  try {
    const pkg = await fs.readJson(packageJsonPath);
    if (pkg && pkg.repository && typeof pkg.repository.url === 'string') {
      return pkg.repository.url.replace(/^git\+/, '').replace(/\.git$/, '');
    }
  } catch (err) {
    // fall back
  }
  return DEFAULT_REPOSITORY;
}

// Build registry.json from the enabled sources and write it atomically.
// Options:
//   registryPath      output file (default: the shipped registry.json)
//   sources           explicit source list (default: loadSources())
//   sourcesPath       read the source list from this JSON file instead
//   autoSync          clone missing remote caches first
//   allowEmptyCache   skip the shipped-registry guard against missing caches
//   log               string logger, default console.log; null = silent
//   cacheRoot, categoriesPath, curatedPath, localPluginsDir, packageJsonPath:
//                     path overrides (tests)
// Returns { schemaVersion, plugins }.
async function generateRegistry(options = {}) {
  const log = resolveLogger(options.log);
  const registryPath = options.registryPath || SHIPPED_REGISTRY_PATH;
  const isShippedRegistry = path.resolve(registryPath) === path.resolve(SHIPPED_REGISTRY_PATH);
  const cacheRoot = options.cacheRoot ? path.resolve(options.cacheRoot) : CACHE_SOURCES_DIR;
  const localPluginsDir = options.localPluginsDir || LOCAL_PLUGINS_SRC_DIR;

  const cacheDirFor = (id) => {
    if (cacheRoot === CACHE_SOURCES_DIR) return getCacheDir(id);
    if (typeof id !== 'string' || !SOURCE_ID_RE.test(id)) {
      throw new Error(`Invalid source id '${id}': must be lowercase kebab-case.`);
    }
    return path.join(cacheRoot, id);
  };

  const pkgRepo = await readPackageRepository(options.packageJsonPath || PACKAGE_JSON_PATH);

  let sources;
  if (options.sources) {
    sources = options.sources;
  } else if (options.sourcesPath) {
    sources = await fs.readJson(options.sourcesPath);
  } else {
    sources = await loadSources();
  }
  if (!Array.isArray(sources)) throw new Error('Source list must be an array.');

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
      found = source.format === 'mdc'
        ? await collectMdcSkills(source, cacheDir, ctx)
        : await collectFolderSkills(source, cacheDir, ctx);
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
  const registry = {
    schemaVersion: REGISTRY_SCHEMA_VERSION,
    plugins
  };

  try {
    await writeJsonAtomic(registryPath, registry);
  } catch (err) {
    throw new Error(`Failed to write registry.json: ${err.message}`);
  }
  log(`Generated registry with ${plugins.length} skills (${localCount} local, ${remoteCount} remote).`);
  return registry;
}

module.exports = {
  generateRegistry,
  REGISTRY_SCHEMA_VERSION,
  mergeBuiltinFlags,
  syncMissingRemoteCaches
};

if (require.main === module) {
  generateRegistry({ autoSync: true }).catch(err => {
    console.error('Critical error generating registry:', err.message);
    process.exit(1);
  });
}
