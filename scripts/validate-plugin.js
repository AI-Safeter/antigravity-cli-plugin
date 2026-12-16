// Contributor-side consistency checks for the shipped catalog data:
// plugins/<id>/SKILL.md, registry.json, categories.json, sources.json and
// curated-skills.json. Run with `npm run validate`; exits 1 on errors.
//
// `validate()` is exported for tests and only reads files. Errors are things
// CI can check deterministically; warnings depend on local state (source
// caches) or are advisory.

const fs = require('fs');
const path = require('path');
const { CACHE_SOURCES_DIR, NEW_SOURCE_ID_RE } = require('../src/core/paths');
const { FRONTMATTER_RE, readSkillMeta, stringField } = require('../src/core/frontmatter');

const DEFAULT_ROOT = path.join(__dirname, '..');
const FOLDER_RE = /^[a-z0-9-]+$/;
const HANGUL_RE = /[가-힯ᄀ-ᇿ㄰-㆏ꥠ-꥿ힰ-퟿]/;
// http(s)://..., ssh://..., or scp-style user@host:path
const GIT_URL_RE = /^(?:https?:\/\/[^\s/]+\/\S+|ssh:\/\/\S+|[\w.-]+@[\w.-]+:\S+)$/;
const SOURCE_FORMATS = new Set(['mdc']);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim() !== '';
}

// Returns { exists, data, error }. Missing files are not an error here; the
// caller decides whether absence matters.
function readJson(file) {
  if (!fs.existsSync(file)) return { exists: false };
  try {
    return { exists: true, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (err) {
    return { exists: true, error: err.message };
  }
}

// --- skill id derivation (mirrors scripts/update-registry.js) ---------------

function walkSkillDirs(dir, results = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return results;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.gemini') continue;
    if (!entry.isDirectory()) continue; // symlinks are not followed
    const full = path.join(dir, entry.name);
    if (isRegularFile(path.join(full, 'SKILL.md'))) results.push(full);
    else walkSkillDirs(full, results);
  }
  return results;
}

function walkMdcFiles(dir, results = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return results;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name.endsWith('.mdc')) results.push(full);
    else if (entry.isDirectory() && !entry.name.startsWith('.')) walkMdcFiles(full, results);
  }
  return results;
}

function mdcStem(file) {
  return path.basename(file, '.mdc')
    .replace(/-cursorrules-prompt-file$/, '')
    .replace(/-cursorrules-pro$/, '')
    .replace(/-cursorrules$/, '');
}

// Every skill id the registry generator would derive from one cached source.
function collectSourceSkillIds(source, cacheDir) {
  const ids = new Set();
  if (source.format === 'mdc') {
    for (const file of walkMdcFiles(cacheDir)) {
      ids.add(`${source.id}--${mdcStem(file)}`.toLowerCase());
    }
  } else {
    for (const dir of walkSkillDirs(cacheDir)) {
      const rel = path.relative(cacheDir, dir).replace(/[\\/]/g, '--').toLowerCase();
      ids.add(`${source.id}--${rel}`);
    }
  }
  return ids;
}

function isRegularFile(file) {
  try {
    return fs.lstatSync(file).isFile();
  } catch (err) {
    return false;
  }
}

function isCachePopulated(cacheDir) {
  return fs.existsSync(path.join(cacheDir, '.git'));
}

// --- individual checks ------------------------------------------------------

function checkPlugins(pluginsDir, report, opts) {
  const diskSkills = new Map();
  const skillFolders = [];
  let checkedSkills = 0;

  if (!fs.existsSync(pluginsDir)) {
    report.error(`[plugins] Plugins directory not found at ${pluginsDir}.`);
    return { diskSkills, skillFolders, checkedSkills };
  }

  const seenNames = new Map();
  for (const folder of fs.readdirSync(pluginsDir).sort()) {
    const folderPath = path.join(pluginsDir, folder);
    if (!fs.statSync(folderPath).isDirectory()) continue;

    // 1. Folder name check (kebab-case)
    if (!FOLDER_RE.test(folder)) {
      report.error(`[${folder}] Invalid folder name. Must be lowercase kebab-case (e.g., my-new-skill).`);
      continue;
    }

    // 2. SKILL.md existence check
    const skillPath = path.join(folderPath, 'SKILL.md');
    if (!fs.existsSync(skillPath)) {
      report.error(`[${folder}] Missing SKILL.md inside folder.`);
      continue;
    }
    skillFolders.push(folder);

    let content;
    try {
      content = fs.readFileSync(skillPath, 'utf8');
    } catch (err) {
      report.error(`[${folder}] Error reading or parsing: ${err.message}`);
      continue;
    }

    // 3-4. Frontmatter presence + YAML parse. readSkillMeta() is the parser
    // the registry generator uses, so the name/description compared against
    // registry.json below are exactly the values `npm run registry` writes.
    const meta = readSkillMeta(content);
    if (!FRONTMATTER_RE.test(content)) {
      report.error(`[${folder}] Missing frontmatter block. SKILL.md must start with a line containing only ---, and the block must end with one.`);
      continue;
    }
    if (meta.error) {
      report.error(`[${folder}] YAML parsing error in frontmatter: ${meta.error.message}`);
      continue;
    }
    if (!meta.hasFrontmatter) {
      report.error(`[${folder}] Frontmatter is not a valid YAML object.`);
      continue;
    }

    // 5. Required fields (trimmed, non-empty scalars)
    if (!meta.name) {
      report.error(`[${folder}] Missing required 'name' field in frontmatter (must be a non-empty string).`);
    } else {
      const cleanName = meta.name.toLowerCase();
      if (seenNames.has(cleanName)) {
        report.error(`[${folder}] Duplicate human-readable name "${meta.name}" found (already used by plugins/${seenNames.get(cleanName)}).`);
      } else {
        seenNames.set(cleanName, folder);
      }
    }
    if (!meta.description) {
      report.error(`[${folder}] Missing required 'description' field in frontmatter (must be a non-empty string).`);
    }
    if (meta.name && meta.description) {
      diskSkills.set(folder, { name: meta.name, description: meta.description });
    }

    // 6. English-only enforcement (Hangul detection).
    if (HANGUL_RE.test(content)) {
      if (opts.allowNonAscii) {
        report.warn(`[${folder}] Contains Hangul characters (allowed via AG_ALLOW_NON_ASCII).`);
      } else {
        report.error(`[${folder}] Contains Hangul/Korean characters. Skill instructions must be in English. Set AG_ALLOW_NON_ASCII=1 to bypass.`);
      }
    }

    checkedSkills++;
  }

  return { diskSkills, skillFolders, checkedSkills };
}

function loadCategories(root, report) {
  const res = readJson(path.join(root, 'categories.json'));
  if (!res.exists) {
    report.error('[categories] categories.json not found.');
    return null;
  }
  if (res.error) {
    report.error(`[categories] Error reading categories.json: ${res.error}`);
    return null;
  }
  const data = res.data;
  if (!isPlainObject(data) || !Array.isArray(data.categories) || !isPlainObject(data.assignments)) {
    report.error('[categories] categories.json must be an object with a categories[] array and an assignments{} map.');
    return null;
  }

  const ids = new Set();
  const orders = new Map();
  data.categories.forEach((cat, i) => {
    if (!isPlainObject(cat) || !isNonEmptyString(cat.id)) {
      report.error(`[categories] categories[${i}] must have a non-empty string id.`);
      return;
    }
    if (ids.has(cat.id)) report.error(`[categories] Duplicate category id "${cat.id}".`);
    ids.add(cat.id);
    if (!isNonEmptyString(cat.label)) report.error(`[categories] Category "${cat.id}" must have a non-empty label.`);
    if (typeof cat.order !== 'number' || !Number.isFinite(cat.order)) {
      report.error(`[categories] Category "${cat.id}" must have a numeric order.`);
    } else if (orders.has(cat.order)) {
      report.error(`[categories] Duplicate category order ${cat.order} ("${orders.get(cat.order)}" and "${cat.id}").`);
    } else {
      orders.set(cat.order, cat.id);
    }
  });

  for (const [skillId, catId] of Object.entries(data.assignments)) {
    if (!ids.has(catId)) {
      report.error(`[categories] Assignment "${skillId}" points at unknown category "${catId}".`);
    }
  }

  return { categoryIds: ids, assignments: data.assignments };
}

function loadSources(root, report) {
  const res = readJson(path.join(root, 'sources.json'));
  if (!res.exists) {
    report.error('[sources] sources.json not found.');
    return null;
  }
  if (res.error) {
    report.error(`[sources] Error reading sources.json: ${res.error}`);
    return null;
  }
  if (!Array.isArray(res.data)) {
    report.error('[sources] sources.json must be an array.');
    return null;
  }

  const valid = [];
  const seen = new Set();
  res.data.forEach((src, i) => {
    if (!isPlainObject(src)) {
      report.error(`[sources] Entry ${i} is not an object.`);
      return;
    }
    const label = typeof src.id === 'string' ? src.id : `#${i}`;
    let ok = true;
    if (typeof src.id !== 'string' || !NEW_SOURCE_ID_RE.test(src.id)) {
      report.error(`[sources] Source ${label}: id must match ${NEW_SOURCE_ID_RE} (lowercase kebab-case).`);
      ok = false;
    } else if (seen.has(src.id)) {
      report.error(`[sources] Duplicate source id "${src.id}".`);
      ok = false;
    } else {
      seen.add(src.id);
    }
    if (!isNonEmptyString(src.name)) report.error(`[sources] Source ${label}: name must be a non-empty string.`);
    if (typeof src.url !== 'string' || (src.url !== 'local' && !GIT_URL_RE.test(src.url))) {
      report.error(`[sources] Source ${label}: url must be "local" or an http(s)/ssh git URL (got ${JSON.stringify(src.url)}).`);
      ok = false;
    }
    if (src.format !== undefined && !SOURCE_FORMATS.has(src.format)) {
      report.error(`[sources] Source ${label}: format must be absent or one of [${[...SOURCE_FORMATS].join(', ')}] (got ${JSON.stringify(src.format)}).`);
    }
    for (const key of ['enabled', 'builtin']) {
      if (typeof src[key] !== 'boolean') {
        report.error(`[sources] Source ${label}: ${key} must be a boolean.`);
      }
    }
    if (ok) valid.push(src);
  });
  return valid;
}

function loadRegistry(root, report) {
  const res = readJson(path.join(root, 'registry.json'));
  if (!res.exists) return [];
  if (res.error) {
    report.error(`Error reading registry.json: ${res.error}`);
    return null;
  }
  if (Array.isArray(res.data)) return res.data;
  if (res.data && Array.isArray(res.data.plugins)) return res.data.plugins;
  report.error('Error reading registry.json: Registry is not an array and has no plugins[] field.');
  return null;
}

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

// The source a categories.json assignment belongs to: "local" for a bundled
// plugins/<id> folder, otherwise the longest configured source id followed by
// "--". Returns { sourceId, source } (source undefined when not configured) or
// null for an id with neither a folder nor a source prefix.
function assignmentSource(skillId, folders, sourceById) {
  if (folders.has(skillId)) return { sourceId: 'local', source: sourceById.get('local') };
  let best = null;
  for (const id of sourceById.keys()) {
    if (id === 'local' || !skillId.startsWith(`${id}--`)) continue;
    if (!best || id.length > best.length) best = id;
  }
  if (best) return { sourceId: best, source: sourceById.get(best) };
  const sep = skillId.indexOf('--');
  return sep === -1 ? null : { sourceId: skillId.slice(0, sep), source: undefined };
}

function checkRegistry(registry, { diskSkills, skillFolders, categories, sources }, report) {
  if (registry.length === 0 && skillFolders.length > 0) {
    report.error('[registry] registry.json is empty or missing, but skills exist on disk.');
    return;
  }

  const regMap = new Map();
  for (const entry of registry) {
    if (!entry || typeof entry.id !== 'string') {
      report.error(`[registry] Entry without a string id: ${JSON.stringify(entry)}.`);
      continue;
    }
    if (regMap.has(entry.id)) {
      report.error(`[registry] Duplicate registry id "${entry.id}".`);
    } else {
      regMap.set(entry.id, entry);
    }
    if (categories && !categories.categoryIds.has(entry.category)) {
      report.error(`[registry] Entry "${entry.id}" has unknown category "${entry.category}".`);
    }
  }

  for (const [id, diskSkill] of diskSkills.entries()) {
    const regSkill = regMap.get(id);
    if (!regSkill) {
      report.error(`[registry] Missing registry entry for skill ID: "${id}". Please run "npm run registry".`);
      continue;
    }
    if (regSkill.name !== diskSkill.name) {
      report.error(`[registry] Name mismatch for ID "${id}". registry.json name: "${regSkill.name}", SKILL.md name: "${diskSkill.name}". Please run "npm run registry".`);
    }
    if (regSkill.description !== diskSkill.description) {
      report.error(`[registry] Description mismatch for ID "${id}". registry.json description: "${regSkill.description}", SKILL.md description: "${diskSkill.description}". Please run "npm run registry".`);
    }
  }

  const folders = new Set(skillFolders);
  const sourceById = new Map((sources || []).map(s => [s.id, s]));
  for (const regSkill of regMap.values()) {
    if (!regSkill.source || regSkill.source === 'local') {
      if (!folders.has(regSkill.id)) {
        report.error(`[registry] Orphaned registry entry found for skill ID: "${regSkill.id}" (no corresponding folder in plugins/). Please run "npm run registry".`);
      }
      continue;
    }
    // Remote skills are not on disk here, but the generator only emits skills
    // of enabled sources.
    if (!sources) continue;
    const source = sourceById.get(regSkill.source);
    if (!source || !source.enabled) {
      report.error(`[registry] Entry "${regSkill.id}" comes from source "${regSkill.source}", which is ${source ? 'disabled' : 'not configured'} in sources.json. Please run "npm run registry".`);
    }
  }

  // registry.json <-> categories.json. With assignments present they decide
  // which skills the generator keeps and their category, so both directions
  // can be checked offline, without the upstream caches.
  if (!categories || Object.keys(categories.assignments).length === 0) return;
  const { assignments } = categories;

  for (const regSkill of regMap.values()) {
    if (!hasOwn(assignments, regSkill.id)) {
      report.error(`[registry] Entry "${regSkill.id}" has no categories.json assignment, so the generator would drop it. Please run "npm run registry" (or add the assignment).`);
    } else if (regSkill.category !== assignments[regSkill.id]) {
      report.error(`[registry] Category mismatch for ID "${regSkill.id}". registry.json category: "${regSkill.category}", categories.json: "${assignments[regSkill.id]}". Please run "npm run registry".`);
    }
  }

  if (!sources) return; // enabled state unknown; sources.json errors are already reported
  for (const skillId of Object.keys(assignments)) {
    if (regMap.has(skillId) || folders.has(skillId)) continue; // bundled skills: checked above
    const owner = assignmentSource(skillId, folders, sourceById);
    if (!owner || !owner.source || !owner.source.enabled) continue; // warned in checkAssignments
    report.error(`[registry] Assignment "${skillId}" (enabled source "${owner.sourceId}") has no registry.json entry. Please run "npm run registry"; if the skill was moved or removed upstream, re-point or remove the assignment.`);
  }
}

function checkAssignments({ categories, sources, skillFolders, cacheRoot }, report) {
  const folders = new Set(skillFolders);

  // Every bundled skill needs an assignment, or the generator drops it.
  for (const folder of skillFolders) {
    if (!hasOwn(categories.assignments, folder)) {
      report.error(`[categories] Bundled skill plugins/${folder} has no category assignment, so it is left out of registry.json. Add "${folder}" to categories.json assignments.`);
    }
  }

  const sourceById = new Map((sources || []).map(s => [s.id, s]));
  const remoteBySource = new Map();
  for (const skillId of Object.keys(categories.assignments)) {
    if (folders.has(skillId)) continue;
    const owner = assignmentSource(skillId, folders, sourceById);
    if (!owner) {
      report.warn(`[categories] Assignment "${skillId}" has no plugins/${skillId} folder and no source prefix; it will never resolve.`);
      continue;
    }
    const { sourceId, source } = owner;
    if (!sources) continue;
    if (!source) {
      report.warn(`[categories] Assignment "${skillId}" refers to unknown source "${sourceId}".`);
      continue;
    }
    if (!source.enabled) {
      report.warn(`[categories] Assignment "${skillId}" belongs to disabled source "${sourceId}"; it stays out of registry.json until the source is enabled in sources.json.`);
      continue;
    }
    if (!remoteBySource.has(sourceId)) remoteBySource.set(sourceId, []);
    remoteBySource.get(sourceId).push(skillId);
  }

  // Stale-assignment detection only where a local clone is available.
  for (const [sourceId, skillIds] of remoteBySource) {
    const source = sourceById.get(sourceId);
    if (!source || source.url === 'local') continue;
    const cacheDir = path.join(cacheRoot, sourceId);
    if (!isCachePopulated(cacheDir)) continue;
    const available = collectSourceSkillIds(source, cacheDir);
    for (const skillId of skillIds) {
      if (!available.has(skillId)) {
        report.warn(`[cache] Assignment "${skillId}" does not resolve to a skill in the ${sourceId} cache (${cacheDir}); it was probably moved or removed upstream.`);
      }
    }
  }
}

// curated-skills.json overrides the name and description of SKILL.md folder
// skills from upstream sources when the registry is generated (bundled and
// single-file .mdc skills are never curated). So a curated id that is in
// registry.json must carry the curated values there, and one that is not is
// dead curation: nothing applies it.
function checkCurated(root, registry, report) {
  const res = readJson(path.join(root, 'curated-skills.json'));
  if (!res.exists) return;
  if (res.error || !isPlainObject(res.data)) {
    report.error(`[curated] curated-skills.json must be a JSON object${res.error ? ` (${res.error})` : ''}.`);
    return;
  }

  // An unreadable or empty registry is reported on its own; comparing every
  // curated id against it would only add noise.
  const regMap = new Map();
  for (const entry of registry || []) {
    if (entry && typeof entry.id === 'string' && !regMap.has(entry.id)) regMap.set(entry.id, entry);
  }
  const compare = regMap.size > 0;

  for (const [id, entry] of Object.entries(res.data)) {
    if (!isPlainObject(entry) || !isNonEmptyString(entry.name) || !isNonEmptyString(entry.description)) {
      report.warn(`[curated] Entry "${id}" should have a non-empty name and description.`);
    }
    if (!compare) continue;

    const regSkill = regMap.get(id);
    if (!regSkill) {
      report.warn(`[curated] Entry "${id}" matches no registry.json entry, so it has no effect. Remove it, or re-point it if the skill moved upstream.`);
      continue;
    }
    if (!regSkill.source || regSkill.source === 'local') {
      report.warn(`[curated] Entry "${id}" is a bundled skill, which curated-skills.json does not apply to. Edit plugins/${id}/SKILL.md instead.`);
      continue;
    }
    if (regSkill.relativeSkillFile) {
      report.warn(`[curated] Entry "${id}" is a single-file (.mdc) skill, which curated-skills.json does not apply to. Remove it.`);
      continue;
    }
    if (!isPlainObject(entry)) continue;

    for (const field of ['name', 'description']) {
      // The generator falls back to the SKILL.md frontmatter when the curated
      // value is missing or blank; that can only be checked with the cache.
      const curatedValue = stringField(entry[field]);
      if (curatedValue === null || regSkill[field] === curatedValue) continue;
      const label = field === 'name' ? 'Name' : 'Description';
      report.error(`[curated] ${label} mismatch for ID "${id}". registry.json ${field}: ${JSON.stringify(regSkill[field])}, curated-skills.json: ${JSON.stringify(curatedValue)}. Please run "npm run registry".`);
    }
  }
}

// --- entry point ------------------------------------------------------------

function validate({
  root = DEFAULT_ROOT,
  cacheRoot = CACHE_SOURCES_DIR,
  allowNonAscii = !!process.env.AG_ALLOW_NON_ASCII
} = {}) {
  const errors = [];
  const warnings = [];
  const report = {
    error: (msg) => errors.push(msg),
    warn: (msg) => warnings.push(msg)
  };

  const { diskSkills, skillFolders, checkedSkills } =
    checkPlugins(path.join(root, 'plugins'), report, { allowNonAscii });
  const categories = loadCategories(root, report);
  const sources = loadSources(root, report);
  const registry = loadRegistry(root, report);

  if (registry) checkRegistry(registry, { diskSkills, skillFolders, categories, sources }, report);
  if (categories) checkAssignments({ categories, sources, skillFolders, cacheRoot }, report);
  checkCurated(root, registry, report);

  return { errors, warnings, checkedSkills };
}

function main() {
  console.log('🔍 Starting validation of plugins...');
  const { errors, warnings, checkedSkills } = validate();

  for (const msg of warnings) console.warn(`⚠️  ${msg}`);
  for (const msg of errors) console.error(`❌ ${msg}`);

  console.log('\n📊 Validation Summary:');
  console.log(`✅ ${checkedSkills} skills validated successfully.`);
  if (warnings.length > 0) console.warn(`⚠️  ${warnings.length} warnings.`);
  if (errors.length > 0) {
    console.error(`❌ ${errors.length} errors found. Please fix them before committing.`);
    process.exit(1);
  } else {
    console.log('🎉 Everything looks perfect! Ready to submit a PR.');
  }
}

module.exports = { validate, collectSourceSkillIds };

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error('Critical validation error:', err.message);
    process.exit(1);
  }
}
