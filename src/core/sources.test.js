import { describe, it, expect, afterAll, beforeEach } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { pathToFileURL } = require('url');

// Sandbox BEFORE requiring project modules: paths.js resolves at require time.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-sources-'));
process.env.AG_PLUGIN_HOME = path.join(TMP, 'home');
process.env.AG_PLUGIN_SKILLS_DIR = path.join(TMP, 'home', 'skills');

const paths = require('./paths');
const {
  loadSources,
  saveSources,
  isCachePopulated,
  ensureSourceCache,
  syncSources,
  mapWithConcurrency,
  writeJsonAtomic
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
  return fs.readdirSync(paths.CACHE_SOURCES_DIR).filter(n => n.includes('.tmp-'));
}

afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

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
    const results = await Promise.all([
      ensureSourceCache({ id: 'ensure-shared', url: up.url }),
      ensureSourceCache({ id: 'ensure-shared', url: up.url })
    ]);
    expect(results[0]).toBe(results[1]);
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
