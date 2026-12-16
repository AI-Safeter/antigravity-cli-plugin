import { describe, it, expect, vi, afterAll, afterEach, beforeEach } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { pathToFileURL } = require('url');

// Sandbox BEFORE requiring project modules: paths.js resolves at require time.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-sources-'));
process.env.AG_PLUGIN_HOME = path.join(TMP, 'home');
process.env.AG_PLUGIN_SKILLS_DIR = path.join(TMP, 'home', 'skills');

const fsExtra = require('fs-extra');
const paths = require('./paths');
const gitModule = require('./git');
const {
  loadSources,
  saveSources,
  isCachePopulated,
  ensureSourceCache,
  updateSourceCache,
  syncSources,
  mapWithConcurrency,
  writeJsonAtomic,
  networkTimeoutMs,
  GIT_NETWORK_TIMEOUT_MS,
  STATE_PATH
} = require('./sources');

const SHIPPED = JSON.parse(fs.readFileSync(paths.SHIPPED_SOURCES_PATH, 'utf8'));

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1'
};

function git(args, cwd) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
}

function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
}

// A bare "upstream" repo (cloned through file:// so --depth works) plus a
// working copy to push new commits from.
let upstreamCount = 0;
function makeUpstream(files = { 'README.md': 'v1\n' }) {
  const name = `up${++upstreamCount}`;
  const work = path.join(TMP, 'work', name);
  const bare = path.join(TMP, 'upstream', `${name}.git`);
  fs.mkdirSync(work, { recursive: true });
  git(['init', '-q', '-b', 'main'], work);
  writeFiles(work, files);
  git(['add', '-A'], work);
  git(['commit', '-q', '-m', 'initial'], work);
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  git(['clone', '-q', '--bare', work, bare]);
  git(['remote', 'add', 'origin', bare], work);
  return { work, bare, url: pathToFileURL(bare).href };
}

function pushCommit(up, files) {
  writeFiles(up.work, files);
  git(['add', '-A'], up.work);
  git(['commit', '-q', '-m', 'update'], up.work);
  git(['push', '-q', 'origin', 'main'], up.work);
}

function readCached(id, rel) {
  return fs.readFileSync(path.join(paths.getCacheDir(id), rel), 'utf8');
}

function tempLeftovers() {
  if (!fs.existsSync(paths.CACHE_SOURCES_DIR)) return [];
  return fs.readdirSync(paths.CACHE_SOURCES_DIR).filter(n => n.includes('.tmp-') || n.includes('.old-'));
}

// Count git subcommands run through core/git while `fn` runs.
async function countGit(fn) {
  const calls = [];
  const real = gitModule.runGitAsync;
  const spy = vi.spyOn(gitModule, 'runGitAsync').mockImplementation((args, opts) => {
    calls.push(args[0]);
    return real(args, opts);
  });
  try {
    const result = await fn();
    return { calls, result };
  } finally {
    spy.mockRestore();
  }
}

afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

describe('sandbox', () => {
  it('resolves every path inside the temp dir', () => {
    expect(paths.AG_HOME).toBe(path.join(TMP, 'home'));
    expect(paths.USER_SOURCES_PATH.startsWith(TMP)).toBe(true);
    expect(paths.CACHE_SOURCES_DIR.startsWith(TMP)).toBe(true);
  });
});

describe('loadSources / saveSources', () => {
  beforeEach(() => fs.rmSync(paths.USER_SOURCES_PATH, { force: true }));

  it('returns the shipped list without writing anything by default', async () => {
    const list = await loadSources();
    expect(list).toEqual(SHIPPED);
    expect(fs.existsSync(paths.USER_SOURCES_PATH)).toBe(false);
  });

  it('seeds the user file from the shipped list when asked', async () => {
    const list = await loadSources({ seed: true });
    expect(list).toEqual(SHIPPED);
    expect(JSON.parse(fs.readFileSync(paths.USER_SOURCES_PATH, 'utf8'))).toEqual(SHIPPED);
  });

  it('merges builtin flags, keeps user choices and appends new shipped builtins', async () => {
    const official = SHIPPED.find(s => s.id === 'claude-skills-official');
    const user = [
      { id: 'local', name: 'Local Core Plugins', url: 'local', enabled: true },
      { ...official, builtin: undefined, enabled: false },
      { id: 'my-fork', name: 'Mine', url: 'https://example.com/fork.git', enabled: true }
    ];
    fs.mkdirSync(path.dirname(paths.USER_SOURCES_PATH), { recursive: true });
    fs.writeFileSync(paths.USER_SOURCES_PATH, JSON.stringify(user));

    const list = await loadSources({ seed: true });
    expect(list.slice(0, 3).map(s => s.id)).toEqual(['local', 'claude-skills-official', 'my-fork']);
    expect(list[0].builtin).toBe(true);
    expect(list[1]).toMatchObject({ builtin: true, enabled: false });
    expect(list[2].builtin).toBeUndefined();

    const expectedAppended = SHIPPED.filter(s => s.builtin && !['local', 'claude-skills-official'].includes(s.id));
    expect(list.slice(3)).toEqual(expectedAppended);
    // seed never overwrites an existing user file
    expect(JSON.parse(fs.readFileSync(paths.USER_SOURCES_PATH, 'utf8'))).toEqual(user);
  });

  it('falls back to the shipped list for corrupt or empty user files', async () => {
    fs.mkdirSync(path.dirname(paths.USER_SOURCES_PATH), { recursive: true });
    fs.writeFileSync(paths.USER_SOURCES_PATH, '{ not json');
    expect(await loadSources()).toEqual(SHIPPED);
    fs.writeFileSync(paths.USER_SOURCES_PATH, '[]');
    expect(await loadSources()).toEqual(SHIPPED);
  });

  it('saveSources writes atomically and round-trips', async () => {
    const list = [{ id: 'local', name: 'L', url: 'local', enabled: true, builtin: true }];
    await saveSources(list);
    expect(JSON.parse(fs.readFileSync(paths.USER_SOURCES_PATH, 'utf8'))).toEqual(list);
    const siblings = fs.readdirSync(path.dirname(paths.USER_SOURCES_PATH));
    expect(siblings.filter(n => n.includes('.tmp-'))).toEqual([]);
    await expect(saveSources('nope')).rejects.toThrow(TypeError);
  });
});

describe('writeJsonAtomic', () => {
  it('writes pretty JSON with a trailing newline and replaces existing files', async () => {
    const file = path.join(TMP, 'atomic', 'state.json');
    await writeJsonAtomic(file, { a: 1 });
    await writeJsonAtomic(file, { b: [1, 2] });
    expect(fs.readFileSync(file, 'utf8')).toBe('{\n  "b": [\n    1,\n    2\n  ]\n}\n');
    expect(fs.readdirSync(path.dirname(file))).toEqual(['state.json']);
  });
});

describe('mapWithConcurrency', () => {
  it('keeps input order and bounds in-flight work', async () => {
    let active = 0;
    let peak = 0;
    const out = await mapWithConcurrency([30, 5, 20, 1, 10], 2, async (ms, i) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(r => setTimeout(r, ms));
      active--;
      return i * 10;
    });
    expect(out).toEqual([0, 10, 20, 30, 40]);
    expect(peak).toBe(2);
    expect(await mapWithConcurrency([], 4, async () => 1)).toEqual([]);
  });
});

describe('isCachePopulated', () => {
  it('requires a directory containing .git', async () => {
    const base = path.join(TMP, 'populated');
    fs.mkdirSync(path.join(base, 'empty'), { recursive: true });
    fs.mkdirSync(path.join(base, 'ok', '.git'), { recursive: true });
    fs.writeFileSync(path.join(base, 'file'), 'x');
    expect(await isCachePopulated(path.join(base, 'missing'))).toBe(false);
    expect(await isCachePopulated(path.join(base, 'empty'))).toBe(false);
    expect(await isCachePopulated(path.join(base, 'file'))).toBe(false);
    expect(await isCachePopulated(path.join(base, 'ok'))).toBe(true);
  });
});

describe('ensureSourceCache', () => {
  it('clones a missing cache atomically and leaves populated caches alone', async () => {
    const up = makeUpstream({ 'skills/a/SKILL.md': '# a\n' });
    const dir = await ensureSourceCache({ id: 'ensure-a', url: up.url, name: 'A' });
    expect(dir).toBe(paths.getCacheDir('ensure-a'));
    expect(readCached('ensure-a', 'skills/a/SKILL.md')).toBe('# a\n');

    fs.writeFileSync(path.join(dir, 'marker'), 'keep');
    await ensureSourceCache({ id: 'ensure-a', url: up.url });
    expect(fs.existsSync(path.join(dir, 'marker'))).toBe(true);
    expect(tempLeftovers()).toEqual([]);
  });

  it('replaces a broken (non-git) cache directory', async () => {
    const up = makeUpstream({ 'f.txt': 'fresh' });
    const dir = paths.getCacheDir('ensure-broken');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'junk'), 'partial clone');
    await ensureSourceCache({ id: 'ensure-broken', url: up.url });
    expect(fs.existsSync(path.join(dir, 'junk'))).toBe(false);
    expect(readCached('ensure-broken', 'f.txt')).toBe('fresh');
  });

  it('shares one clone between concurrent callers', async () => {
    const up = makeUpstream();
    const { calls, result: results } = await countGit(() => Promise.all([
      ensureSourceCache({ id: 'ensure-shared', url: up.url }),
      ensureSourceCache({ id: 'ensure-shared', url: up.url }),
      ensureSourceCache({ id: 'ensure-shared', url: up.url })
    ]));
    expect(calls.filter(c => c === 'clone')).toHaveLength(1);
    expect(results[0]).toBe(results[1]);
    expect(results[1]).toBe(results[2]);
    expect(readCached('ensure-shared', 'README.md')).toBe('v1\n');
    expect(tempLeftovers()).toEqual([]);
  });

  it('throws on clone failure without leaving a cache or temp dir behind', async () => {
    const badUrl = pathToFileURL(path.join(TMP, 'does-not-exist.git')).href;
    await expect(ensureSourceCache({ id: 'ensure-bad', url: badUrl, name: 'Bad' }))
      .rejects.toThrow(/^Failed to clone source 'Bad' from .*: git clone exited with code/);
    expect(fs.existsSync(paths.getCacheDir('ensure-bad'))).toBe(false);
    expect(tempLeftovers()).toEqual([]);
  });

  it('rejects invalid ids and sources without a URL', async () => {
    await expect(ensureSourceCache({ id: '../escape', url: 'x' })).rejects.toThrow(/Invalid source id/);
    await expect(ensureSourceCache({ id: 'local', url: 'local' })).rejects.toThrow(/no git cache/);
    await expect(ensureSourceCache({ id: 'no-url' })).rejects.toThrow(/no git URL configured/);
  });

  it('validates the URL before cloning', async () => {
    const { calls } = await countGit(async () => {
      await expect(ensureSourceCache({ id: 'ensure-ext', url: 'ext::sh%20-c%20id', name: 'Ext' }))
        .rejects.toThrow(/^Cannot clone source 'Ext': .*not allowed/);
      await expect(ensureSourceCache({ id: 'ensure-dash', url: '--upload-pack=evil' }))
        .rejects.toThrow(/must not start with "-"/);
    });
    expect(calls).toEqual([]);
    expect(fs.existsSync(paths.getCacheDir('ensure-ext'))).toBe(false);
  });

  it('accepts the lenient 3.3.1-style source ids', async () => {
    const up = makeUpstream({ 'f.txt': 'mixed' });
    await ensureSourceCache({ id: 'My.Source_1', url: up.url });
    expect(readCached('My.Source_1', 'f.txt')).toBe('mixed');
  });

  it('sweeps temp dirs left by dead processes', async () => {
    const up = makeUpstream();
    const stale = `${paths.getCacheDir('ensure-stale')}.tmp-2147483646-dead`;
    fs.mkdirSync(stale, { recursive: true });
    await ensureSourceCache({ id: 'ensure-stale', url: up.url });
    expect(fs.existsSync(stale)).toBe(false);
  });
});

describe('syncSources', () => {
  it('clones fresh caches, isolates failures and skips disabled/local sources', async () => {
    const a = makeUpstream({ 'a.txt': 'A' });
    const b = makeUpstream({ 'b.txt': 'B' });
    const badUrl = pathToFileURL(path.join(TMP, 'missing-upstream.git')).href;
    const sources = [
      { id: 'local', name: 'Local', url: 'local', enabled: true },
      { id: 'sync-a', name: 'Source A', url: a.url, enabled: true },
      { id: 'sync-bad', name: 'Broken', url: badUrl, enabled: true },
      { id: 'sync-off', name: 'Off', url: a.url, enabled: false },
      { id: 'Not Valid', name: 'Invalid', url: a.url, enabled: true },
      { id: 'sync-b', name: 'Source B', url: b.url, enabled: true },
      null
    ];
    const events = [];
    const result = await syncSources(sources, { onProgress: e => events.push(e) });

    expect(result.synced).toEqual(['sync-a', 'sync-b']);
    expect(result.failed.map(f => f.id)).toEqual(['sync-bad', 'Not Valid']);
    expect(result.failed[0]).toMatchObject({ name: 'Broken', error: expect.stringMatching(/git clone exited with code/) });
    expect(result.failed[1].error).toMatch(/Invalid source id/);
    expect(readCached('sync-a', 'a.txt')).toBe('A');
    expect(readCached('sync-b', 'b.txt')).toBe('B');
    expect(fs.existsSync(paths.getCacheDir('sync-off'))).toBe(false);
    expect(fs.existsSync(paths.getCacheDir('local'))).toBe(false);

    const ids = ['sync-a', 'sync-bad', 'Not Valid', 'sync-b'];
    expect(new Set(events.map(e => e.id))).toEqual(new Set(ids));
    for (const id of ids) {
      const mine = events.filter(e => e.id === id).map(e => e.status);
      expect(mine[0]).toBe('start');
      expect(mine.length).toBe(2);
    }
    expect(events.every(e => e.total === 4)).toBe(true);
    const finals = events.filter(e => e.status !== 'start');
    expect(finals.map(e => e.completed)).toEqual([1, 2, 3, 4]);
    expect(events.find(e => e.id === 'sync-bad' && e.status === 'fail').error).toMatch(/git clone/);
    expect(events.find(e => e.id === 'sync-a').name).toBe('Source A');
    expect(tempLeftovers()).toEqual([]);
  });

  it('pulls new upstream commits only when update is enabled', async () => {
    const up = makeUpstream({ 'skill.md': 'v1' });
    const src = { id: 'sync-update', name: 'U', url: up.url, enabled: true };
    await syncSources([src]);
    expect(readCached('sync-update', 'skill.md')).toBe('v1');

    pushCommit(up, { 'skill.md': 'v2', 'new.md': 'new' });
    expect(await syncSources([src], { update: false })).toEqual({ synced: ['sync-update'], failed: [] });
    expect(readCached('sync-update', 'skill.md')).toBe('v1');

    expect(await syncSources([src])).toEqual({ synced: ['sync-update'], failed: [] });
    expect(readCached('sync-update', 'skill.md')).toBe('v2');
    expect(readCached('sync-update', 'new.md')).toBe('new');
  });

  it('falls back to a fresh clone when the existing cache cannot be updated', async () => {
    const up = makeUpstream({ 'x.md': 'v1' });
    const src = { id: 'sync-reclone', name: 'R', url: up.url, enabled: true };
    await syncSources([src]);
    const cacheDir = paths.getCacheDir('sync-reclone');

    // Origin moved (user edited the URL): re-clone from the configured URL.
    git(['remote', 'set-url', 'origin', pathToFileURL(path.join(TMP, 'gone.git')).href], cacheDir);
    pushCommit(up, { 'x.md': 'v2' });
    expect((await syncSources([src])).failed).toEqual([]);
    expect(readCached('sync-reclone', 'x.md')).toBe('v2');
    expect(git(['remote', 'get-url', 'origin'], cacheDir).trim()).toBe(up.url);

    // Corrupted checkout: git itself fails, still recovered.
    fs.writeFileSync(path.join(cacheDir, '.git', 'HEAD'), 'garbage');
    pushCommit(up, { 'x.md': 'v3' });
    expect((await syncSources([src])).failed).toEqual([]);
    expect(readCached('sync-reclone', 'x.md')).toBe('v3');
    expect(tempLeftovers()).toEqual([]);
  });

  it('keeps the old cache when both update and re-clone fail', async () => {
    const up = makeUpstream({ 'k.md': 'kept' });
    const src = { id: 'sync-offline', name: 'O', url: up.url, enabled: true };
    await syncSources([src]);
    fs.renameSync(up.bare, `${up.bare}.moved`); // upstream unreachable

    const result = await syncSources([src]);
    expect(result.synced).toEqual([]);
    expect(result.failed[0].error).toMatch(/^git clone exited with code 128: fatal: [\s\S]*\(update failed first: git fetch exited with code 128: fatal: [^\n]*\)$/);
    expect(readCached('sync-offline', 'k.md')).toBe('kept');
    expect(tempLeftovers()).toEqual([]);
  });

  it('respects the concurrency bound', async () => {
    const up = makeUpstream();
    const sources = Array.from({ length: 6 }, (_, i) => ({ id: `sync-pool-${i}`, name: `P${i}`, url: up.url, enabled: true }));

    const measure = async (concurrency) => {
      let active = 0;
      let peak = 0;
      const order = [];
      const result = await syncSources(sources, {
        concurrency,
        onProgress: (e) => {
          order.push(e.status);
          if (e.status === 'start') active++;
          else active--;
          peak = Math.max(peak, active);
        }
      });
      expect(result.synced).toHaveLength(6);
      return { peak, order };
    };

    expect((await measure(2)).peak).toBe(2);
    const serial = await measure(1);
    expect(serial.peak).toBe(1);
    expect(serial.order).toEqual(Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? 'start' : 'done')));
  });

  it('survives a throwing progress callback and odd input', async () => {
    const up = makeUpstream();
    const result = await syncSources([{ id: 'sync-cb', url: up.url, enabled: true }], {
      onProgress: () => { throw new Error('boom'); }
    });
    expect(result).toEqual({ synced: ['sync-cb'], failed: [] });
    expect(await syncSources(undefined)).toEqual({ synced: [], failed: [] });
    expect(await syncSources([])).toEqual({ synced: [], failed: [] });
  });
});

describe('syncSources: cache swaps and updates', () => {
  it('fetches instead of re-cloning when url.<base>.insteadOf rewrites the URL', async () => {
    const up = makeUpstream({ 'i.md': 'v1' });
    const alias = 'https://git.example.invalid/mirror/';
    const gitconfig = path.join(TMP, 'insteadof.gitconfig');
    fs.writeFileSync(gitconfig, `[url "${pathToFileURL(path.dirname(up.bare)).href}/"]\n\tinsteadOf = ${alias}\n`);
    const saved = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = gitconfig;
    try {
      const src = { id: 'sync-insteadof', name: 'I', url: `${alias}${path.basename(up.bare)}`, enabled: true };
      expect((await syncSources([src])).failed).toEqual([]);
      const cacheDir = paths.getCacheDir('sync-insteadof');
      fs.writeFileSync(path.join(cacheDir, 'marker'), 'same checkout');
      const inode = fs.statSync(cacheDir).ino;

      pushCommit(up, { 'i.md': 'v2' });
      const { calls, result } = await countGit(() => syncSources([src]));
      expect(result.failed).toEqual([]);
      expect(calls).toEqual(['config', 'fetch', 'reset']);
      expect(fs.statSync(cacheDir).ino).toBe(inode);
      expect(fs.readFileSync(path.join(cacheDir, 'marker'), 'utf8')).toBe('same checkout');
      expect(readCached('sync-insteadof', 'i.md')).toBe('v2');
    } finally {
      if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = saved;
    }
  });

  it("follows a switch of the remote's default branch", async () => {
    const up = makeUpstream({ 'b.md': 'main' });
    const src = { id: 'sync-branch', name: 'B', url: up.url, enabled: true };
    await syncSources([src]);
    git(['checkout', '-q', '-b', 'next'], up.work);
    pushCommit(up, { 'b.md': 'next' });
    git(['push', '-q', 'origin', 'next'], up.work);
    git(['symbolic-ref', 'HEAD', 'refs/heads/next'], up.bare);
    expect((await syncSources([src])).failed).toEqual([]);
    expect(readCached('sync-branch', 'b.md')).toBe('next');
  });

  it('keeps the old cache when the new clone cannot be swapped in', async () => {
    const up = makeUpstream({ 'k.md': 'old' });
    const src = { id: 'sync-swap', name: 'S', url: up.url, enabled: true };
    await syncSources([src]);
    const cacheDir = paths.getCacheDir('sync-swap');
    git(['remote', 'set-url', 'origin', 'https://example.invalid/moved.git'], cacheDir); // forces a re-clone
    pushCommit(up, { 'k.md': 'new' });

    const realRename = fsExtra.rename;
    vi.spyOn(fsExtra, 'rename').mockImplementation(async (from, to) => {
      if (to === cacheDir && String(from).includes('.tmp-')) {
        throw Object.assign(new Error('EIO: simulated rename failure'), { code: 'EIO' });
      }
      return realRename(from, to);
    });
    const result = await syncSources([src]);
    vi.restoreAllMocks();

    expect(result.failed[0].error).toMatch(/simulated rename failure/);
    expect(readCached('sync-swap', 'k.md')).toBe('old');
    expect(await isCachePopulated(cacheDir)).toBe(true);
    expect(tempLeftovers()).toEqual([]);
  });

  it('removes stale .tmp-/.old- siblings at the start of a sync', async () => {
    const up = makeUpstream();
    const src = { id: 'sync-stale', name: 'St', url: up.url, enabled: true };
    await syncSources([src]);
    const cacheDir = paths.getCacheDir('sync-stale');
    const stale = [`${cacheDir}.old-2147483646-dead`, `${cacheDir}.tmp-2147483646-dead`];
    for (const dir of stale) fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    const unrelated = `${cacheDir}.old-notapid`;
    fs.mkdirSync(unrelated);
    await syncSources([src], { update: false });
    for (const dir of stale) expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(unrelated)).toBe(true);
    fs.rmSync(unrelated, { recursive: true });
  });

  it('puts a set-aside cache back when a crash left the cache missing', async () => {
    const up = makeUpstream({ 'o.md': 'offline copy' });
    const src = { id: 'sync-restore', name: 'Re', url: up.url, enabled: true };
    await syncSources([src]);
    const cacheDir = paths.getCacheDir('sync-restore');
    // Crash between the two renames of a swap: cache moved aside, new clone
    // not renamed in. Two such leftovers: the newest one wins.
    const older = `${cacheDir}.old-2147483645-aaaa`;
    const newer = `${cacheDir}.old-2147483646-bbbb`;
    fs.cpSync(cacheDir, older, { recursive: true });
    fs.writeFileSync(path.join(older, 'o.md'), 'older copy');
    fs.renameSync(cacheDir, newer);
    const past = new Date(Date.now() - 60000);
    fs.utimesSync(older, past, past);
    fs.mkdirSync(`${cacheDir}.tmp-2147483646-cccc`);

    const { calls, result } = await countGit(() => syncSources([src], { update: false }));
    expect(result).toEqual({ synced: ['sync-restore'], failed: [] });
    expect(calls).toEqual([]); // restored, not re-cloned
    expect(readCached('sync-restore', 'o.md')).toBe('offline copy');
    expect(tempLeftovers().filter(n => n.startsWith('sync-restore.'))).toEqual([]);
  });

  it('restores a set-aside cache even when offline', async () => {
    const up = makeUpstream({ 'k.md': 'kept offline' });
    const src = { id: 'sync-restore-offline', name: 'RO', url: up.url, enabled: true };
    await syncSources([src]);
    const cacheDir = paths.getCacheDir('sync-restore-offline');
    fs.renameSync(cacheDir, `${cacheDir}.old-2147483646-dead`);
    fs.renameSync(up.bare, `${up.bare}.moved`); // upstream unreachable
    const result = await syncSources([src]);
    expect(readCached('sync-restore-offline', 'k.md')).toBe('kept offline');
    expect(result.failed[0].error).toMatch(/git fetch exited with code/);
    expect(await isCachePopulated(cacheDir)).toBe(true);
  });

  it('does not re-clone after a fetch timeout', async () => {
    const up = makeUpstream();
    const src = { id: 'sync-timeout', name: 'T', url: up.url, enabled: true };
    await syncSources([src]);
    const real = gitModule.runGitAsync;
    const calls = [];
    vi.spyOn(gitModule, 'runGitAsync').mockImplementation((args, opts) => {
      calls.push(args[0]);
      if (args[0] === 'fetch') {
        return Promise.reject(Object.assign(new Error('git fetch timed out after 5ms'), { timedOut: true }));
      }
      return real(args, opts);
    });
    const result = await syncSources([src], { timeoutMs: 5 });
    expect(calls).toEqual(['config', 'fetch']);
    expect(result.failed[0].error).toMatch(/^git fetch timed out after 5ms \(set AG_PLUGIN_GIT_TIMEOUT_MS/);
  });

  it.each([
    'error: RPC failed; curl 28 Operation too slow. Less than 1000 bytes/sec transferred the last 60 seconds\nfatal: expected flush after ref listing',
    "fatal: unable to access 'https://example.com/x.git/': Operation too slow. Less than 1000 bytes/sec transferred the last 60 seconds",
    'error: RPC failed; curl 28 Operation timed out after 300000 milliseconds with 0 bytes received'
  ])('treats a stalled fetch like a timeout: no re-clone (%#)', async (stderr) => {
    const up = makeUpstream();
    const id = `sync-stall-${Math.random().toString(16).slice(2, 8)}`;
    const src = { id, name: 'Stall', url: up.url, enabled: true };
    await syncSources([src]);
    const real = gitModule.runGitAsync;
    const calls = [];
    vi.spyOn(gitModule, 'runGitAsync').mockImplementation((args, opts) => {
      calls.push(args[0]);
      if (args[0] === 'fetch') return Promise.reject(new Error(`git fetch exited with code 128: ${stderr}`));
      return real(args, opts);
    });
    const result = await syncSources([src]);
    expect(calls).toEqual(['config', 'fetch']);
    expect(result.failed[0].error).toContain(stderr.split('\n')[0]);
    expect(result.failed[0].error).toMatch(/the transfer stalled/);
    expect(await isCachePopulated(paths.getCacheDir(id))).toBe(true);
  });

  it('never runs git in an enclosing repository when a cache is corrupt', async () => {
    const up = makeUpstream({ 'payload.md': 'from upstream' });
    const src = { id: 'sync-enclosed', name: 'E', url: up.url, enabled: true };
    await syncSources([src]);
    const outer = paths.CACHE_SOURCES_DIR;
    git(['init', '-q'], outer);
    git(['remote', 'add', 'origin', up.url], outer);
    try {
      const cacheDir = paths.getCacheDir('sync-enclosed');
      fs.writeFileSync(path.join(cacheDir, '.git', 'HEAD'), 'garbage');
      expect((await syncSources([src])).failed).toEqual([]);
      expect(readCached('sync-enclosed', 'payload.md')).toBe('from upstream');
      expect(fs.existsSync(path.join(outer, '.git', 'FETCH_HEAD'))).toBe(false);
      expect(fs.existsSync(path.join(outer, 'payload.md'))).toBe(false);
    } finally {
      fs.rmSync(path.join(outer, '.git'), { recursive: true, force: true });
    }
  });

  it('reports invalid URLs per source without running git', async () => {
    const up = makeUpstream();
    const sources = [
      { id: 'sync-ext', name: 'Ext', url: 'ext::sh -c id', enabled: true },
      { id: 'sync-ok', name: 'Ok', url: up.url, enabled: true }
    ];
    const { calls, result } = await countGit(() => syncSources(sources));
    expect(result.synced).toEqual(['sync-ok']);
    expect(result.failed).toEqual([{ id: 'sync-ext', name: 'Ext', error: expect.stringMatching(/^Invalid URL for source 'sync-ext': /) }]);
    expect(calls).toEqual(['clone']);
  });

  it('strips terminal control characters from failure messages', async () => {
    vi.spyOn(gitModule, 'runGitAsync').mockRejectedValue(new Error('git clone exited with code 128: \u001b]0;pwned\u0007fatal: \u001b[31mnope\u009b'));
    const events = [];
    const result = await syncSources([{ id: 'sync-esc', name: 'Esc', url: 'https://example.invalid/x.git', enabled: true }], {
      onProgress: e => events.push(e)
    });
    expect(result.failed[0].error).toBe('git clone exited with code 128: ]0;pwnedfatal: [31mnope');
    expect(events.find(e => e.status === 'fail').error).toBe(result.failed[0].error);
  });

  it('updateSourceCache fetches one source, cloning it if needed', async () => {
    const up = makeUpstream({ 'u.md': 'v1' });
    const src = { id: 'update-one', name: 'U1', url: up.url };
    expect(await updateSourceCache(src)).toBe(paths.getCacheDir('update-one'));
    pushCommit(up, { 'u.md': 'v2' });
    await updateSourceCache(src);
    expect(readCached('update-one', 'u.md')).toBe('v2');
    await expect(updateSourceCache({ id: 'update-bad', url: 'ext::x' })).rejects.toThrow(/Invalid URL/);
  });
});

describe('network timeout', () => {
  it('defaults to a generous cap and honours AG_PLUGIN_GIT_TIMEOUT_MS', () => {
    expect(GIT_NETWORK_TIMEOUT_MS).toBe(60 * 60 * 1000);
    expect(networkTimeoutMs({})).toBe(GIT_NETWORK_TIMEOUT_MS);
    expect(networkTimeoutMs({ AG_PLUGIN_GIT_TIMEOUT_MS: '90000' })).toBe(90000);
    expect(networkTimeoutMs({ AG_PLUGIN_GIT_TIMEOUT_MS: '0' })).toBe(0);
    expect(networkTimeoutMs({ AG_PLUGIN_GIT_TIMEOUT_MS: 'soon' })).toBe(GIT_NETWORK_TIMEOUT_MS);
    expect(networkTimeoutMs({ AG_PLUGIN_GIT_TIMEOUT_MS: '-1' })).toBe(GIT_NETWORK_TIMEOUT_MS);
    expect(networkTimeoutMs({ AG_PLUGIN_GIT_TIMEOUT_MS: '10m' })).toBe(GIT_NETWORK_TIMEOUT_MS);
  });

  it('treats values setTimeout cannot represent as "no limit"', () => {
    expect(networkTimeoutMs({ AG_PLUGIN_GIT_TIMEOUT_MS: String(2 ** 31 - 1) })).toBe(2 ** 31 - 1);
    for (const raw of [String(2 ** 31), '3000000000', '1e12', 'Infinity']) {
      expect(networkTimeoutMs({ AG_PLUGIN_GIT_TIMEOUT_MS: raw })).toBe(0);
    }
  });

  it('clones normally with a huge AG_PLUGIN_GIT_TIMEOUT_MS, without a TimeoutOverflowWarning', async () => {
    const up = makeUpstream({ 'h.md': 'huge' });
    const warnings = [];
    const onWarning = w => warnings.push(w.name);
    process.on('warning', onWarning);
    const saved = process.env.AG_PLUGIN_GIT_TIMEOUT_MS;
    process.env.AG_PLUGIN_GIT_TIMEOUT_MS = '99999999999';
    try {
      const result = await syncSources([{ id: 'timeout-huge', name: 'H', url: up.url, enabled: true }]);
      expect(result).toEqual({ synced: ['timeout-huge'], failed: [] });
      await new Promise(r => setTimeout(r, 20));
    } finally {
      process.off('warning', onWarning);
      if (saved === undefined) delete process.env.AG_PLUGIN_GIT_TIMEOUT_MS;
      else process.env.AG_PLUGIN_GIT_TIMEOUT_MS = saved;
    }
    expect(readCached('timeout-huge', 'h.md')).toBe('huge');
    expect(warnings).not.toContain('TimeoutOverflowWarning');
  });

  it('passes the cap (0 = none) to git', async () => {
    const seen = [];
    vi.spyOn(gitModule, 'runGitAsync').mockImplementation(async (args, opts) => {
      seen.push(opts.timeoutMs);
      throw new Error('stop');
    });
    const saved = process.env.AG_PLUGIN_GIT_TIMEOUT_MS;
    process.env.AG_PLUGIN_GIT_TIMEOUT_MS = '0';
    try {
      await syncSources([{ id: 'timeout-env', url: 'https://example.invalid/x.git', enabled: true }]);
    } finally {
      if (saved === undefined) delete process.env.AG_PLUGIN_GIT_TIMEOUT_MS;
      else process.env.AG_PLUGIN_GIT_TIMEOUT_MS = saved;
    }
    expect(seen).toEqual([0]);
  });
});

describe('sources.json migrations', () => {
  const awesome = { id: 'antigravity-awesome-skills', name: 'Awesome', url: 'https://github.com/sickn33/antigravity-awesome-skills', enabled: true, builtin: true };
  const writeUser = (list) => {
    fs.mkdirSync(path.dirname(paths.USER_SOURCES_PATH), { recursive: true });
    fs.writeFileSync(paths.USER_SOURCES_PATH, JSON.stringify(list));
  };
  const readUser = () => JSON.parse(fs.readFileSync(paths.USER_SOURCES_PATH, 'utf8'));
  const state = () => JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));

  beforeEach(() => {
    fs.rmSync(paths.USER_SOURCES_PATH, { force: true });
    fs.rmSync(STATE_PATH, { force: true });
  });

  it('disables antigravity-awesome-skills once for upgrading users', async () => {
    const mine = { id: 'mine', name: 'Mine', url: 'https://example.com/m.git', enabled: true };
    writeUser([awesome, mine]);
    const list = await loadSources();
    expect(list.find(s => s.id === awesome.id).enabled).toBe(false);
    expect(readUser()).toEqual([{ ...awesome, enabled: false }, mine]);
    expect(state().migrations).toEqual(['3.4.0-disable-antigravity-awesome-skills']);

    // The user turns it back on: never overridden again.
    writeUser([awesome, mine]);
    expect((await loadSources()).find(s => s.id === awesome.id).enabled).toBe(true);
    expect(readUser()[0].enabled).toBe(true);
    expect(state().migrations).toEqual(['3.4.0-disable-antigravity-awesome-skills']);
  });

  it('only records the migration for fresh installs and keeps other state', async () => {
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    fs.writeFileSync(STATE_PATH, JSON.stringify({ other: 1, migrations: ['older'] }));
    const list = await loadSources({ seed: true });
    expect(list.find(s => s.id === awesome.id).enabled).toBe(false);
    expect(state()).toEqual({ other: 1, migrations: ['older', '3.4.0-disable-antigravity-awesome-skills'] });

    // Enabling it after a fresh install sticks.
    writeUser(readUser().map(s => (s.id === awesome.id ? { ...s, enabled: true } : s)));
    expect((await loadSources()).find(s => s.id === awesome.id).enabled).toBe(true);
  });

  it('writes nothing for read-only loads without a user file', async () => {
    const list = await loadSources();
    expect(list.find(s => s.id === awesome.id).enabled).toBe(false);
    expect(fs.existsSync(paths.USER_SOURCES_PATH)).toBe(false);
    expect(fs.existsSync(STATE_PATH)).toBe(false);
  });

  it('records the migration when saveSources creates the user file', async () => {
    const list = await loadSources();
    await saveSources(list.map(s => (s.id === awesome.id ? { ...s, enabled: true } : s)));
    expect(state().migrations).toEqual(['3.4.0-disable-antigravity-awesome-skills']);
    expect((await loadSources()).find(s => s.id === awesome.id).enabled).toBe(true);
  });

  it('records the migration when saveSources replaces a corrupt user file', async () => {
    fs.mkdirSync(path.dirname(paths.USER_SOURCES_PATH), { recursive: true });
    fs.writeFileSync(paths.USER_SOURCES_PATH, '{ corrupt');
    const list = await loadSources();
    expect(list.find(s => s.id === awesome.id).enabled).toBe(false);
    // read-only load of a corrupt file: nothing written
    expect(fs.readFileSync(paths.USER_SOURCES_PATH, 'utf8')).toBe('{ corrupt');
    expect(fs.existsSync(STATE_PATH)).toBe(false);

    await saveSources(list.map(s => (s.id === awesome.id ? { ...s, enabled: true } : s)));
    expect(state().migrations).toEqual(['3.4.0-disable-antigravity-awesome-skills']);
    expect((await loadSources()).find(s => s.id === awesome.id).enabled).toBe(true);
    expect(readUser().find(s => s.id === awesome.id).enabled).toBe(true);
  });

  it('records the migration when saveSources rewrites a file from another machine', async () => {
    // A dotfiles-shared sources.json (already migrated elsewhere), no state.json here.
    const mine = { id: 'mine', name: 'Mine', url: 'https://example.com/m.git', enabled: true };
    writeUser([{ ...awesome, enabled: false }, mine]);
    await saveSources([awesome, mine]); // the user enables it on this machine
    expect(state().migrations).toEqual(['3.4.0-disable-antigravity-awesome-skills']);
    expect((await loadSources()).find(s => s.id === awesome.id).enabled).toBe(true);
  });

  it('records each migration once', async () => {
    writeUser([awesome]);
    await loadSources();
    await saveSources(readUser());
    await loadSources();
    expect(state().migrations).toEqual(['3.4.0-disable-antigravity-awesome-skills']);
  });

  it('does not rewrite a user file that needs no change', async () => {
    const user = [{ id: 'local', name: 'L', url: 'local', enabled: true }];
    writeUser(user);
    const before = fs.statSync(paths.USER_SOURCES_PATH).ino;
    await loadSources();
    expect(fs.statSync(paths.USER_SOURCES_PATH).ino).toBe(before);
    expect(state().migrations).toContain('3.4.0-disable-antigravity-awesome-skills');
  });
});

describe('writeFileAtomic through symlinks', () => {
  beforeEach(() => fs.rmSync(paths.USER_SOURCES_PATH, { force: true }));

  it('keeps a symlinked sources.json a symlink and updates its target', async () => {
    const dotfiles = path.join(TMP, 'dotfiles');
    fs.mkdirSync(dotfiles, { recursive: true });
    const real = path.join(dotfiles, 'sources.json');
    fs.writeFileSync(real, '[]');
    fs.mkdirSync(path.dirname(paths.USER_SOURCES_PATH), { recursive: true });
    fs.symlinkSync(real, paths.USER_SOURCES_PATH);

    const list = [{ id: 'local', name: 'L', url: 'local', enabled: true, builtin: true }];
    await saveSources(list);
    expect(fs.lstatSync(paths.USER_SOURCES_PATH).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(real, 'utf8'))).toEqual(list);
    expect(fs.readdirSync(dotfiles)).toEqual(['sources.json']);
  });

  it('creates the target of a dangling symlink', async () => {
    const real = path.join(TMP, 'dotfiles2', 'nested', 'sources.json');
    fs.mkdirSync(path.dirname(paths.USER_SOURCES_PATH), { recursive: true });
    fs.symlinkSync(real, paths.USER_SOURCES_PATH);
    await saveSources([{ id: 'local', url: 'local', enabled: true }]);
    expect(fs.lstatSync(paths.USER_SOURCES_PATH).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(real, 'utf8'))).toEqual([{ id: 'local', url: 'local', enabled: true }]);
  });
});
