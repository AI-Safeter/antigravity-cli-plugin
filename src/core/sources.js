// Skill sources (sources.json) and the local git caches of remote sources.
// This is the only module that clones or updates source caches; the CLI menu,
// the registry generator and the installer all go through it.

const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');
const { AG_HOME, USER_SOURCES_PATH, SHIPPED_SOURCES_PATH, getCacheDir } = require('./paths');
// Called through the module object (not destructured) so tests can spy on it.
const git = require('./git');
const { stripControlChars } = git;
const { validateSourceUrl } = require('./source-url');

const DEFAULT_SOURCES = [
  { id: 'local', name: 'Local Core Plugins', url: 'local', enabled: true, builtin: true }
];

// Overall cap for one network operation (clone/fetch). Hung transfers are
// caught much earlier by git's low-speed abort (see core/git.js), so this
// only has to stop the pathological case and can be generous: a shallow
// clone of a big source is hundreds of MB on a possibly slow link.
//   AG_PLUGIN_GIT_TIMEOUT_MS=<ms> overrides it; 0, or anything above
//   git.MAX_TIMEOUT_MS (~24.8 days), disables the cap. Values that are not
//   numbers >= 0 are ignored.
const GIT_NETWORK_TIMEOUT_MS = 60 * 60 * 1000;
// Repo-local metadata commands (config --get) should be near-instant.
const GIT_LOCAL_TIMEOUT_MS = 60 * 1000;
const DEFAULT_CONCURRENCY = 4;

// Applied-once migrations of the user's state live in <AG_HOME>/state.json.
const STATE_PATH = path.join(AG_HOME, 'state.json');
const DISABLE_AWESOME_MIGRATION = '3.4.0-disable-antigravity-awesome-skills';
const AWESOME_SOURCE_ID = 'antigravity-awesome-skills';

function networkTimeoutMs(env = process.env) {
  const raw = env.AG_PLUGIN_GIT_TIMEOUT_MS;
  if (raw === undefined || String(raw).trim() === '') return GIT_NETWORK_TIMEOUT_MS;
  const n = Number(raw);
  if (Number.isNaN(n) || n < 0) return GIT_NETWORK_TIMEOUT_MS;
  // setTimeout can't wait longer (it would fire after 1 ms instead).
  if (n > git.MAX_TIMEOUT_MS) return 0;
  return n;
}

function firstLine(text) {
  return String(text).split('\n')[0];
}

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

// A symlinked file (dotfiles setups link ~/.antigravity/sources.json into a
// repo) is written through: the new content replaces the link's final
// target, and the link itself stays.
async function resolveWriteTarget(file) {
  let target = path.resolve(file);
  for (let hops = 0; hops < 40; hops++) {
    let stat;
    try {
      stat = await fs.lstat(target);
    } catch (err) {
      return target; // does not exist (yet): write here
    }
    if (!stat.isSymbolicLink()) return target;
    try {
      return await fs.realpath(target);
    } catch (err) {
      // Dangling link: follow it by hand so we create the file it points to.
      target = path.resolve(path.dirname(target), await fs.readlink(target));
    }
  }
  throw new Error(`Too many levels of symbolic links: ${file}`);
}

async function writeFileAtomic(file, data) {
  const target = await resolveWriteTarget(file);
  const dir = path.dirname(target);
  await fs.ensureDir(dir);
  const tmp = path.join(dir, `.${path.basename(target)}.tmp-${process.pid}-${randomSuffix()}`);
  let handle = null;
  try {
    handle = await fs.promises.open(tmp, 'w');
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tmp, target);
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

// ---------------------------------------------------------------------------
// One-time migrations of the user's sources.json, recorded in state.json as
// { "migrations": [ids...] } so a choice the user makes afterwards (e.g.
// re-enabling a source) is never overridden again.

async function readState() {
  const raw = await readJsonOrNull(STATE_PATH);
  const state = isSourceObject(raw) ? { ...raw } : {};
  state.migrations = Array.isArray(state.migrations)
    ? state.migrations.filter(m => typeof m === 'string')
    : [];
  return state;
}

async function recordMigration(state, id) {
  if (state.migrations.includes(id)) return;
  try {
    await writeJsonAtomic(STATE_PATH, { ...state, migrations: [...state.migrations, id] });
  } catch (err) {
    // Read-only home: the migration simply runs again next time.
  }
}

// 3.3.1 seeded sources.json with antigravity-awesome-skills enabled; it is a
// ~715 MB clone that later releases ship disabled. Disable it once for
// upgrading users. Returns the (possibly updated) raw user list.
async function migrateUserSources(userRaw) {
  const state = await readState();
  if (state.migrations.includes(DISABLE_AWESOME_MIGRATION)) return userRaw;

  // No (readable) user file: nothing to migrate, and read-only commands must
  // not write anything. saveSources() records the migration whenever it
  // writes, since a file written by this version is already migrated.
  if (!Array.isArray(userRaw)) return userRaw;

  let changed = false;
  const migrated = userRaw.map((s) => {
    if (isSourceObject(s) && s.id === AWESOME_SOURCE_ID && s.enabled) {
      changed = true;
      return { ...s, enabled: false };
    }
    return s;
  });
  if (!changed) {
    await recordMigration(state, DISABLE_AWESOME_MIGRATION);
    return migrated;
  }
  try {
    await saveSources(migrated); // records the migration
  } catch (err) {
    // not persisted: apply for this run, retry next time
  }
  return migrated;
}

// Resolve the effective source list:
//   1. the user's sources.json (if a valid non-empty array), with one-time
//      migrations applied, builtin flags merged and new shipped builtins
//      appended;
//   2. else the shipped sources.json (written to the user path when `seed`
//      is set and no user file exists yet);
//   3. else just the bundled local plugins.
async function loadSources({ seed = false } = {}) {
  const shippedRaw = await readJsonOrNull(SHIPPED_SOURCES_PATH);
  const shipped = Array.isArray(shippedRaw) ? shippedRaw.filter(isSourceObject) : [];

  const userRaw = await migrateUserSources(await readJsonOrNull(USER_SOURCES_PATH));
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
  // Whatever this version writes needs no 3.3.1 migration, whether it created
  // the file or replaced a corrupt or shared (dotfiles) one: record it so a
  // source the user enables on purpose is never disabled again.
  await recordMigration(await readState(), DISABLE_AWESOME_MIGRATION);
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

async function pathPresent(target) {
  // lstat: a dangling symlink still occupies the name.
  try {
    await fs.lstat(target);
    return true;
  } catch (err) {
    return false;
  }
}

// Mtime of `dir` in ms, or 0.
async function mtimeOf(dir) {
  try {
    return (await fs.lstat(dir)).mtimeMs;
  } catch (err) {
    return 0;
  }
}

// Of the `stale` copies a dead process set aside, move the newest back to
// `target` if a crash inside a two-rename swap left `target` missing. Returns
// the entries still to delete. Shared by the cache and install sweepers.
async function restoreNewestAside(target, stale) {
  if (stale.length === 0 || await pathPresent(target)) return stale;
  const withTimes = await Promise.all(stale.map(async dir => ({ dir, mtime: await mtimeOf(dir) })));
  withTimes.sort((a, b) => b.mtime - a.mtime);
  const [newest, ...rest] = withTimes.map(entry => entry.dir);
  try {
    await renameWithRetry(newest, target);
  } catch (err) {
    // Another process restored or re-created the target first: ours is
    // redundant. If the target is still missing, keep ours for next time.
    if (await pathPresent(target)) return [newest, ...rest];
  }
  return rest;
}

// Leftovers of processes that died (SIGKILL, Ctrl+C, power loss) next to a
// cache: `<id>.tmp-<pid>-<rand>` (interrupted clones) are deleted;
// `<id>.old-<pid>-<rand>` (caches set aside during a swap) are deleted too,
// unless the cache itself is missing (crash between the two renames of a
// swap): then the newest one is moved back instead, so the offline copy is
// never lost. Those of live processes are left alone.
async function removeStaleTempDirs(cacheDir) {
  const parent = path.dirname(cacheDir);
  const base = path.basename(cacheDir);
  let entries;
  try {
    entries = await fs.readdir(parent);
  } catch (err) {
    return;
  }
  const tmps = [];
  const olds = [];
  for (const name of entries) {
    if (!name.startsWith(`${base}.`)) continue;
    const match = /^\.(tmp|old)-(\d+)-[A-Za-z0-9]+$/.exec(name.slice(base.length));
    if (!match) continue;
    const pid = Number(match[2]);
    if (pid > 0 && (pid === process.pid || isPidAlive(pid))) continue;
    (match[1] === 'old' ? olds : tmps).push(path.join(parent, name));
  }
  const doomed = [...tmps, ...(await restoreNewestAside(cacheDir, olds))];
  await Promise.all(doomed.map(dir => fs.remove(dir).catch(() => {})));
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

// Replace `cacheDir` with the finished clone in `fresh` without ever leaving
// a missing or half-deleted cache: set the old one aside, rename the new one
// in, and only then delete the old one. If the swap fails the old cache is
// put back.
async function swapInCache(fresh, cacheDir) {
  const aside = `${cacheDir}.old-${process.pid}-${randomSuffix()}`;
  let movedAside = false;
  try {
    await renameWithRetry(cacheDir, aside);
    movedAside = true;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  try {
    await renameWithRetry(fresh, cacheDir);
  } catch (err) {
    if (await isCachePopulated(cacheDir)) {
      // Another ag-plugin process swapped in its clone first: keep that one.
      if (movedAside) await fs.remove(aside).catch(() => {});
      return;
    }
    if (movedAside) await renameWithRetry(aside, cacheDir).catch(() => {});
    throw err;
  }
  if (movedAside) await fs.remove(aside).catch(() => {});
}

// Reason why `url` can't be cloned/fetched, or null.
function sourceUrlProblem(url) {
  if (typeof url !== 'string' || url.trim() === '' || url === 'local') return 'no git URL configured';
  return validateSourceUrl(url);
}

async function cloneAtomicUncached(url, cacheDir, timeoutMs) {
  const problem = sourceUrlProblem(url);
  if (problem) throw new Error(problem);
  await fs.ensureDir(path.dirname(cacheDir));
  await removeStaleTempDirs(cacheDir);

  // Clone next to the final location (same filesystem, so rename is atomic),
  // then swap it in. An interrupted clone never looks like a populated cache.
  const tmp = `${cacheDir}.tmp-${process.pid}-${randomSuffix()}`;
  try {
    await git.runGitAsync(['clone', '--quiet', '--depth', '1', '--', url, tmp], { timeoutMs });
    await swapInCache(tmp, cacheDir);
  } finally {
    // Gone after a successful swap; a failed or lost swap leaves it behind.
    await fs.remove(tmp).catch(() => {});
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

// Hint appended to errors caused by the overall network cap.
function withTimeoutHint(err) {
  if (!err || !err.timedOut) return err;
  const hinted = new Error(`${err.message} (set AG_PLUGIN_GIT_TIMEOUT_MS to raise the limit, 0 = no limit)`);
  hinted.timedOut = true;
  return hinted;
}

// Return the cache dir of a remote source, cloning it (atomically) first if it
// is missing or not a git checkout. Throws on invalid id/URL or clone failure.
async function ensureSourceCache(source, { timeoutMs = networkTimeoutMs() } = {}) {
  const { id, url, name } = source || {};
  if (id === 'local') throw new Error("Source 'local' is bundled and has no git cache");
  const cacheDir = getCacheDir(id);
  if (await isCachePopulated(cacheDir)) return cacheDir;
  const label = stripControlChars(name || id);
  const problem = sourceUrlProblem(url);
  if (problem) throw new Error(`Cannot clone source '${label}': ${problem}`);
  try {
    await cloneAtomic(url, cacheDir, timeoutMs);
  } catch (err) {
    throw new Error(stripControlChars(`Failed to clone source '${label}' from ${url}: ${withTimeoutHint(err).message}`));
  }
  return cacheDir;
}

// Options for git commands that run inside a cache: never let repository
// discovery climb above the cache dir. A cache with a corrupt .git would
// otherwise make `reset --hard` act on an enclosing repo (e.g. a dotfiles
// repo in the user's home).
function inCache(cacheDir, timeoutMs) {
  return { cwd: cacheDir, timeoutMs, env: { GIT_CEILING_DIRECTORIES: path.dirname(cacheDir) } };
}

// git aborted a transfer that stalled below GIT_HTTP_LOW_SPEED_LIMIT for
// GIT_HTTP_LOW_SPEED_TIME (curl error 28), or curl gave up waiting. Like a
// timeout, this is the network: a re-clone would just stall again.
const NETWORK_STALL_RE = /Operation too slow|Operation timed out|\bcurl 28\b|low[ -]speed/i;

function isNetworkStall(err) {
  return Boolean(err) && NETWORK_STALL_RE.test(String(err.message || ''));
}

// Errors that mean "the cache can't be updated in place, clone it again".
function recloneError(message) {
  const err = new Error(message);
  err.reclone = true;
  return err;
}

async function updateCache(src, cacheDir, timeoutMs) {
  // If the user pointed an existing id at a different URL, the old checkout
  // is stale by definition; let the caller re-clone. Read the configured URL:
  // `remote get-url` applies url.<base>.insteadOf rewrites and would never
  // match sources.json for users who have them.
  let configured;
  try {
    ({ stdout: configured } = await git.runGitAsync(
      ['config', '--local', '--get', 'remote.origin.url'],
      inCache(cacheDir, GIT_LOCAL_TIMEOUT_MS)
    ));
  } catch (err) {
    throw recloneError(`cannot read origin URL: ${firstLine(err.message)}`);
  }
  if (configured.trim() !== src.url) {
    throw recloneError(`origin is ${configured.trim()}, expected ${src.url}`);
  }
  // Fetch the remote's HEAD (its default branch, even if upstream switched it)
  // and check out exactly that. FETCH_HEAD rather than origin/HEAD: the
  // latter is never updated by fetch and is missing entirely in some clones.
  const steps = [
    ['fetch', '--quiet', '--depth', '1', 'origin', 'HEAD'],
    ['reset', '--quiet', '--hard', 'FETCH_HEAD']
  ];
  for (const args of steps) {
    try {
      await git.runGitAsync(args, inCache(cacheDir, timeoutMs));
    } catch (err) {
      // A timeout or stalled transfer means the network is the problem: a
      // re-clone would only spend the same time again. Anything else
      // (corrupt checkout...) gets one.
      if (err.timedOut) throw withTimeoutHint(err);
      if (isNetworkStall(err)) {
        throw new Error(`${err.message} (the transfer stalled: check your network and run sync again)`);
      }
      err.reclone = true;
      throw err;
    }
  }
}

async function syncOne(src, { update, timeoutMs }) {
  const cacheDir = getCacheDir(src.id);
  const problem = sourceUrlProblem(src.url);
  if (problem) throw new Error(`Invalid URL for source '${src.id}': ${problem}`);
  await removeStaleTempDirs(cacheDir);
  if (!(await isCachePopulated(cacheDir))) {
    try {
      await cloneAtomic(src.url, cacheDir, timeoutMs);
    } catch (err) {
      throw withTimeoutHint(err);
    }
    return;
  }
  if (!update) return;
  try {
    await updateCache(src, cacheDir, timeoutMs);
  } catch (updateErr) {
    if (!updateErr.reclone) throw updateErr;
    try {
      await cloneAtomic(src.url, cacheDir, timeoutMs);
    } catch (cloneErr) {
      throw new Error(`${withTimeoutHint(cloneErr).message} (update failed first: ${firstLine(updateErr.message)})`);
    }
  }
}

// Bring one remote source's cache up to date (clone if missing, else fetch +
// reset, falling back to a fresh clone), exactly like syncSources does.
// Resolves the cache dir; throws on failure.
async function updateSourceCache(source, { timeoutMs = networkTimeoutMs() } = {}) {
  const src = source || {};
  if (src.id === 'local') throw new Error("Source 'local' is bundled and has no git cache");
  try {
    await syncOne(src, { update: true, timeoutMs });
  } catch (err) {
    throw new Error(stripControlChars(err.message));
  }
  return getCacheDir(src.id);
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
  timeoutMs = networkTimeoutMs()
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
      // Messages can carry upstream-controlled text (git stderr, paths).
      const error = stripControlChars((err && err.message) || String(err));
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
  STATE_PATH,
  networkTimeoutMs,
  loadSources,
  saveSources,
  mergeBuiltinFlags,
  isCachePopulated,
  ensureSourceCache,
  updateSourceCache,
  renameWithRetry,
  syncSources,
  mapWithConcurrency,
  restoreNewestAside,
  isNetworkStall,
  writeFileAtomic,
  writeJsonAtomic
};
