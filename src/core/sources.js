// Skill sources (sources.json) and the local git caches of remote sources.
// This is the only module that clones or updates source caches; the CLI menu,
// the registry generator and the installer all go through it.

const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');
const { USER_SOURCES_PATH, SHIPPED_SOURCES_PATH, getCacheDir } = require('./paths');
const { runGitAsync } = require('./git');

const DEFAULT_SOURCES = [
  { id: 'local', name: 'Local Core Plugins', url: 'local', enabled: true, builtin: true }
];

// Network operations (clone/fetch) on big upstream repos can be slow; local
// ones (reset, remote get-url) should be near-instant.
const GIT_NETWORK_TIMEOUT_MS = 10 * 60 * 1000;
const GIT_LOCAL_TIMEOUT_MS = 60 * 1000;
const DEFAULT_CONCURRENCY = 4;

function randomSuffix() {
  return crypto.randomBytes(4).toString('hex');
}

function isSourceObject(s) {
  return !!s && typeof s === 'object' && !Array.isArray(s);
}

async function readJsonOrNull(file) {
  try {
    return await fs.readJson(file);
  } catch (err) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Atomic file writes: a crash or Ctrl+C mid-write leaves either the old or the
// new file, never a truncated one.

async function writeFileAtomic(file, data) {
  const dir = path.dirname(file);
  await fs.ensureDir(dir);
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${randomSuffix()}`);
  let handle = null;
  try {
    handle = await fs.promises.open(tmp, 'w');
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tmp, file);
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await fs.remove(tmp).catch(() => {});
    throw err;
  }
}

// Same format as fs-extra's writeJson(file, value, { spaces: 2 }).
async function writeJsonAtomic(file, value, { spaces = 2 } = {}) {
  await writeFileAtomic(file, `${JSON.stringify(value, null, spaces)}\n`);
}

// ---------------------------------------------------------------------------
// sources.json

// Forward-fix for users whose sources.json predates the "builtin" flag: stamp
// builtin=true onto entries whose id matches a shipped default. Without this,
// the "Remove Source" flow would treat built-in registries as removable.
// A falsy builtin (including a hand-written `false`) is treated as unset.
function mergeBuiltinFlags(userSources, shippedSources) {
  if (!Array.isArray(userSources)) return userSources;
  const builtinIds = new Set(
    (shippedSources || [])
      .filter(s => s && s.builtin)
      .map(s => s.id)
  );
  return userSources.map(s => {
    if (s && !s.builtin && builtinIds.has(s.id)) {
      return { ...s, builtin: true };
    }
    return s;
  });
}

// Builtin sources can't be removed through the UI, so a shipped builtin id
// that is absent from the user's file is one added by a newer release:
// append it so upgrading users get new upstreams. Existing entries (and the
// user's enabled choice on them) are left untouched.
function appendMissingBuiltins(userSources, shippedSources) {
  if (!Array.isArray(shippedSources)) return userSources;
  const present = new Set(userSources.map(s => s.id));
  const missing = shippedSources
    .filter(s => isSourceObject(s) && s.builtin && !present.has(s.id))
    .map(s => ({ ...s }));
  return missing.length > 0 ? [...userSources, ...missing] : userSources;
}

// Resolve the effective source list:
//   1. the user's sources.json (if a valid non-empty array), with builtin
//      flags merged and new shipped builtins appended;
//   2. else the shipped sources.json (written to the user path when `seed`
//      is set and no user file exists yet);
//   3. else just the bundled local plugins.
async function loadSources({ seed = false } = {}) {
  const shippedRaw = await readJsonOrNull(SHIPPED_SOURCES_PATH);
  const shipped = Array.isArray(shippedRaw) ? shippedRaw.filter(isSourceObject) : [];

  const userRaw = await readJsonOrNull(USER_SOURCES_PATH);
  const user = Array.isArray(userRaw) ? userRaw.filter(isSourceObject) : [];
  if (user.length > 0) {
    return appendMissingBuiltins(mergeBuiltinFlags(user, shipped), shipped);
  }

  if (shipped.length > 0) {
    const list = shipped.map(s => ({ ...s }));
    if (seed && !(await fs.pathExists(USER_SOURCES_PATH))) {
      try {
        await saveSources(list);
      } catch (err) {
        // Read-only home: the shipped list is still usable for this run.
      }
    }
    return list;
  }

  return DEFAULT_SOURCES.map(s => ({ ...s }));
}

async function saveSources(sources) {
  if (!Array.isArray(sources)) throw new TypeError('saveSources expects an array of sources');
  await writeJsonAtomic(USER_SOURCES_PATH, sources);
}

// ---------------------------------------------------------------------------
// Source caches

// A bare-existing directory isn't enough: an interrupted clone from an older
// version can leave an empty folder that would silently produce zero entries.
async function isCachePopulated(cacheDir) {
  try {
    const stat = await fs.stat(cacheDir);
    if (!stat.isDirectory()) return false;
    return await fs.pathExists(path.join(cacheDir, '.git'));
  } catch (err) {
    return false;
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// Remove `<id>.tmp-<pid>-<rand>` leftovers of clones whose process died
// (SIGKILL, power loss). Temp dirs of live processes are left alone.
async function removeStaleTempDirs(cacheDir) {
  const parent = path.dirname(cacheDir);
  const prefix = `${path.basename(cacheDir)}.tmp-`;
  let entries;
  try {
    entries = await fs.readdir(parent);
  } catch (err) {
    return;
  }
  await Promise.all(entries
    .filter(name => name.startsWith(prefix))
    .map(async (name) => {
      const pid = Number(name.slice(prefix.length).split('-')[0]);
      if (Number.isInteger(pid) && pid > 0 && (pid === process.pid || isPidAlive(pid))) return;
      await fs.remove(path.join(parent, name)).catch(() => {});
    }));
}

async function renameWithRetry(from, to) {
  // Windows can briefly lock freshly written trees (indexers, antivirus).
  const attempts = process.platform === 'win32' ? 5 : 1;
  for (let i = 1; ; i++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (err) {
      if (i >= attempts || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
      await new Promise(resolve => setTimeout(resolve, 100 * i));
    }
  }
}

async function cloneAtomicUncached(url, cacheDir, timeoutMs) {
  if (typeof url !== 'string' || url.trim() === '' || url === 'local') {
    throw new Error('no git URL configured');
  }
  await fs.ensureDir(path.dirname(cacheDir));
  await removeStaleTempDirs(cacheDir);

  // Clone next to the final location (same filesystem, so rename is atomic),
  // then swap it in. An interrupted clone never looks like a populated cache.
  const tmp = `${cacheDir}.tmp-${process.pid}-${randomSuffix()}`;
  try {
    await runGitAsync(['clone', '--quiet', '--depth', '1', '--', url, tmp], { timeoutMs });
    await fs.remove(cacheDir);
    try {
      await renameWithRetry(tmp, cacheDir);
    } catch (err) {
      // Another ag-plugin process may have swapped in its clone first.
      if (await isCachePopulated(cacheDir)) {
        await fs.remove(tmp).catch(() => {});
        return cacheDir;
      }
      throw err;
    }
  } catch (err) {
    await fs.remove(tmp).catch(() => {});
    throw err;
  }
  return cacheDir;
}

// Concurrent clones of the same cache within this process share one attempt.
const inflightClones = new Map();

function cloneAtomic(url, cacheDir, timeoutMs) {
  const existing = inflightClones.get(cacheDir);
  if (existing) return existing;
  const attempt = cloneAtomicUncached(url, cacheDir, timeoutMs)
    .finally(() => inflightClones.delete(cacheDir));
  inflightClones.set(cacheDir, attempt);
  return attempt;
}

// Return the cache dir of a remote source, cloning it (atomically) first if it
// is missing or not a git checkout. Throws on invalid id or clone failure.
async function ensureSourceCache(source, { timeoutMs = GIT_NETWORK_TIMEOUT_MS } = {}) {
  const { id, url, name } = source || {};
  if (id === 'local') throw new Error("Source 'local' is bundled and has no git cache");
  const cacheDir = getCacheDir(id);
  if (await isCachePopulated(cacheDir)) return cacheDir;
  try {
    await cloneAtomic(url, cacheDir, timeoutMs);
  } catch (err) {
    throw new Error(`Failed to clone source '${name || id}' from ${url}: ${err.message}`);
  }
  return cacheDir;
}

async function updateCache(src, cacheDir, timeoutMs) {
  // If the user pointed an existing id at a different URL, the old checkout
  // is stale by definition; let the caller re-clone.
  const { stdout } = await runGitAsync(['remote', 'get-url', 'origin'], { cwd: cacheDir, timeoutMs: GIT_LOCAL_TIMEOUT_MS });
  if (stdout.trim() !== src.url) {
    throw new Error(`origin is ${stdout.trim()}, expected ${src.url}`);
  }
  // FETCH_HEAD rather than origin/HEAD: the latter is never updated by fetch
  // and is missing entirely in some clones.
  await runGitAsync(['fetch', '--quiet', '--depth', '1', 'origin'], { cwd: cacheDir, timeoutMs });
  await runGitAsync(['reset', '--quiet', '--hard', 'FETCH_HEAD'], { cwd: cacheDir, timeoutMs: GIT_LOCAL_TIMEOUT_MS });
}

async function syncOne(src, { update, timeoutMs }) {
  const cacheDir = getCacheDir(src.id);
  if (!(await isCachePopulated(cacheDir))) {
    await cloneAtomic(src.url, cacheDir, timeoutMs);
    return;
  }
  if (!update) return;
  try {
    await updateCache(src, cacheDir, timeoutMs);
  } catch (updateErr) {
    try {
      await cloneAtomic(src.url, cacheDir, timeoutMs);
    } catch (cloneErr) {
      const updateReason = updateErr.message.split('\n')[0];
      throw new Error(`${cloneErr.message} (update failed first: ${updateReason})`);
    }
  }
}

// Run `worker(item, index)` over `items` with at most `limit` in flight.
// Results keep input order. A rejecting worker rejects the whole call.
async function mapWithConcurrency(items, limit, worker) {
  const list = Array.from(items || []);
  let n = Number(limit);
  if (n === Infinity) n = list.length;
  n = Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
  n = Math.min(n, list.length);
  const results = new Array(list.length);
  let next = 0;
  const runner = async () => {
    while (next < list.length) {
      const i = next++;
      results[i] = await worker(list[i], i);
    }
  };
  await Promise.all(Array.from({ length: n }, runner));
  return results;
}

// Clone missing caches and (with `update`) refresh existing ones for every
// enabled remote source. Never throws for per-source failures.
//   onProgress({ id, name, status: 'start'|'done'|'fail', error?, completed, total })
// Resolves { synced: [ids], failed: [{ id, name, error }] }, both in input order.
async function syncSources(sources, {
  concurrency = DEFAULT_CONCURRENCY,
  update = true,
  onProgress,
  timeoutMs = GIT_NETWORK_TIMEOUT_MS
} = {}) {
  const seen = new Set();
  const targets = (Array.isArray(sources) ? sources : []).filter((s) => {
    if (!isSourceObject(s) || !s.enabled || s.id === 'local') return false;
    if (seen.has(s.id)) return false; // duplicate ids would race on one cache dir
    seen.add(s.id);
    return true;
  });

  const total = targets.length;
  let completed = 0;
  const emit = (event) => {
    if (typeof onProgress !== 'function') return;
    try {
      onProgress({ ...event, completed, total });
    } catch (err) {
      // A broken progress callback must not abort the sync.
    }
  };

  const outcomes = await mapWithConcurrency(targets, concurrency, async (src) => {
    const name = src.name || String(src.id);
    emit({ id: src.id, name, status: 'start' });
    try {
      await syncOne(src, { update, timeoutMs });
      completed++;
      emit({ id: src.id, name, status: 'done' });
      return { ok: true };
    } catch (err) {
      const error = (err && err.message) || String(err);
      completed++;
      emit({ id: src.id, name, status: 'fail', error });
      return { ok: false, error };
    }
  });

  const synced = [];
  const failed = [];
  targets.forEach((src, i) => {
    if (outcomes[i].ok) synced.push(src.id);
    else failed.push({ id: src.id, name: src.name || String(src.id), error: outcomes[i].error });
  });
  return { synced, failed };
}

module.exports = {
  DEFAULT_SOURCES,
  GIT_NETWORK_TIMEOUT_MS,
  loadSources,
  saveSources,
  mergeBuiltinFlags,
  isCachePopulated,
  ensureSourceCache,
  syncSources,
  mapWithConcurrency,
  writeFileAtomic,
  writeJsonAtomic
};
