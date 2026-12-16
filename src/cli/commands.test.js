import { describe, it, expect } from 'vitest';
const { run } = require('./index');
const {
  createCommands,
  normalizeInstallResult,
  updateInstalledPlugins,
  syncAndRebuild,
  syncProgressMessage,
  resolveDeps
} = require('./commands');

const ANSI = /\u001b\[/;

const REGISTRY = [
  { id: 'alpha', name: 'Alpha', description: 'Alpha helper for React apps', category: 'frontend', source: 'local' },
  { id: 'beta', name: 'Beta', description: 'Backend API toolkit', category: 'backend', source: 'local' },
  { id: 'src-a--skills--pdf', name: 'pdf', description: 'Read and write PDF files', category: 'documents', source: 'src-a', repository: 'https://example.com/a', relativeSkillDir: 'skills/pdf' },
  { id: 'src-a--skills--git-worktrees', name: 'using-git-worktrees', description: 'Isolated git worktree workflow', category: 'workflow', source: 'src-a' }
];

const SOURCES = [
  { id: 'local', name: 'Local Core Plugins', url: 'local', enabled: true, builtin: true },
  { id: 'src-a', name: 'Source A', url: 'https://example.com/a', enabled: true, builtin: true },
  { id: 'src-b', name: 'Source B', url: 'https://example.com/b', enabled: true },
  { id: 'src-c', name: 'Source C', url: 'https://example.com/c', enabled: false }
];

function makeFakes({ registry = REGISTRY, installed = {}, overrides = {} } = {}) {
  const state = { global: [...(installed.global || [])], local: [...(installed.local || [])] };
  const calls = { getRegistry: [], install: [], uninstall: [], syncSources: [], generateRegistry: [] };
  const deps = {
    getRegistry: async (opts) => {
      calls.getRegistry.push(opts);
      return registry;
    },
    loadCategoriesMeta: () => [
      { id: 'backend', label: 'Backend & APIs', order: 2 },
      { id: 'frontend', label: 'Frontend & UI', order: 1 },
      { id: 'documents', label: 'Documents', order: 3 },
      { id: 'empty', label: 'Empty', order: 4 }
    ],
    getInstalledPlugins: async () => ({
      all: [...new Set([...state.global, ...state.local])],
      global: [...state.global],
      local: [...state.local]
    }),
    installPluginsCore: async (ids, reg, scope) => {
      calls.install.push({ ids, scope });
      const installedIds = [];
      const failedIds = [];
      const success = [];
      const fail = [];
      for (const id of ids) {
        const plugin = reg.find(p => p.id === id);
        if (!plugin || id.includes('broken')) {
          failedIds.push(id);
          fail.push(`${plugin ? plugin.name : id}: boom`);
          continue;
        }
        installedIds.push(id);
        success.push(plugin.name);
        const list = scope === 'user' ? state.global : state.local;
        if (!list.includes(id)) list.push(id);
      }
      return { success, fail, installedIds, failedIds };
    },
    uninstallPlugin: async (id, scope) => {
      calls.uninstall.push({ id, scope });
      if (id === 'locked') throw new Error('EACCES: permission denied');
      const list = scope === 'user' ? state.global : state.local;
      const i = list.indexOf(id);
      if (i < 0) return false;
      list.splice(i, 1);
      return true;
    },
    loadSources: async () => SOURCES.map(s => ({ ...s })),
    syncSources: async (sources, opts) => {
      calls.syncSources.push({ sources, opts });
      const total = sources.length;
      let completed = 0;
      const synced = [];
      const failed = [];
      for (const s of sources) {
        opts.onProgress && opts.onProgress({ id: s.id, name: s.name, status: 'start', completed, total });
        completed++;
        if (s.id === 'src-b') {
          failed.push({ id: s.id, name: s.name, error: 'network down' });
          opts.onProgress && opts.onProgress({ id: s.id, name: s.name, status: 'fail', error: 'network down', completed, total });
        } else {
          synced.push(s.id);
          opts.onProgress && opts.onProgress({ id: s.id, name: s.name, status: 'done', completed, total });
        }
      }
      return { synced, failed };
    },
    generateRegistry: async (opts) => {
      calls.generateRegistry.push(opts);
      return { schemaVersion: 1, plugins: [...registry, { id: 'fresh', name: 'Fresh', description: 'new', source: 'src-a' }] };
    },
    readSkillBody: (plugin) => (plugin.id === 'alpha' ? '# Alpha\n\nUse it \u001b[31mwell\u001b[0m.' : null),
    userRegistryPath: '/tmp/ag-test/registry.json',
    scopesCollide: false,
    pluginDirs: { user: '/tmp/ag-test/plugins', project: '/tmp/proj/.antigravity/plugins' },
    ...overrides
  };
  return { deps, calls, state };
}

function stream({ tty = false, columns = 0 } = {}) {
  const chunks = [];
  return {
    isTTY: tty,
    columns,
    chunks,
    write(s) {
      chunks.push(String(s));
      return true;
    },
    text() {
      return chunks.join('');
    }
  };
}

async function cli(argv, fakes, { env = {}, tty = false } = {}) {
  const stdout = stream({ tty, columns: tty ? 100 : 0 });
  const stderr = stream({ tty });
  const code = await run(argv, { stdout, stderr, env, deps: fakes.deps });
  const out = stdout.text();
  let json;
  if (argv.includes('--json')) json = JSON.parse(out); // throws if stdout is not exactly one document
  return { code, out, err: stderr.text(), json };
}

describe('list', () => {
  it('prints every plugin with install state as JSON', async () => {
    const fakes = makeFakes({ installed: { global: ['alpha'], local: ['alpha', 'beta'] } });
    const { code, json, err } = await cli(['list', '--json'], fakes);
    expect(code).toBe(0);
    expect(err).toBe('');
    expect(json.count).toBe(4);
    expect(json.plugins[0]).toEqual({
      id: 'alpha', name: 'Alpha', description: 'Alpha helper for React apps', category: 'frontend',
      source: 'local', repository: null, installed: true, scopes: ['user', 'project']
    });
    expect(json.plugins.find(p => p.id === 'beta').scopes).toEqual(['project']);
    expect(json.plugins.find(p => p.id === 'src-a--skills--pdf').installed).toBe(false);
    // JSON mode asks getRegistry to stay silent
    expect(fakes.calls.getRegistry[0]).toEqual({ log: null });
  });

  it('filters by --installed and includes installed ids missing from the registry', async () => {
    const fakes = makeFakes({ installed: { global: ['legacy-skill'], local: ['beta'] } });
    const { json } = await cli(['list', '--installed', '--json'], fakes);
    expect(json.plugins.map(p => p.id)).toEqual(['beta', 'legacy-skill']);
    expect(json.plugins[1]).toMatchObject({ id: 'legacy-skill', source: null, installed: true, scopes: ['user'] });
  });

  it('filters by --category and --source', async () => {
    const fakes = makeFakes();
    expect((await cli(['list', '--category', 'frontend', '--json'], fakes)).json.plugins.map(p => p.id)).toEqual(['alpha']);
    expect((await cli(['list', '--source', 'src-a', '--json'], fakes)).json.count).toBe(2);
    expect((await cli(['list', '--category', 'empty', '--json'], fakes)).json).toEqual({ count: 0, plugins: [] });
  });

  it('rejects unknown categories/sources with suggestions (exit 2)', async () => {
    const fakes = makeFakes();
    const cat = await cli(['list', '--category', 'frontnd', '--json'], fakes);
    expect(cat.code).toBe(2);
    expect(cat.json.error).toMatch(/Unknown category 'frontnd'/);
    expect(cat.json.suggestions).toContain('frontend');

    const src = await cli(['list', '--source', 'src-x'], fakes);
    expect(src.code).toBe(2);
    expect(src.err).toMatch(/Unknown source 'src-x'/);
    expect(src.err).toMatch(/Did you mean 'src-a'/);
  });

  it('prints a human table, passes a warning logger to getRegistry', async () => {
    const fakes = makeFakes({ installed: { local: ['beta'] } });
    const { code, out } = await cli(['list'], fakes);
    expect(code).toBe(0);
    expect(out).toMatch(/alpha\s+Alpha helper for React apps/);
    expect(out).toMatch(/● beta\s+Backend API toolkit \[project\]/);
    expect(out).toMatch(/4 plugins, 1 installed/);
    expect(out).not.toMatch(ANSI);
    expect(typeof fakes.calls.getRegistry[0].log).toBe('function');
  });
});

describe('search', () => {
  it('fuzzy-matches name, id and description with a limit', async () => {
    const fakes = makeFakes();
    const { code, json } = await cli(['search', 'git', 'worktree', '--json'], fakes);
    expect(code).toBe(0);
    expect(json.query).toBe('git worktree');
    expect(json.results[0].id).toBe('src-a--skills--git-worktrees');
    expect(json.results[0]).toHaveProperty('installed', false);

    const limited = await cli(['search', 'a', '--limit', '1', '--json'], fakes);
    expect(limited.json.results.length).toBe(1);

    const typo = await cli(['search', 'bakend', '--json'], fakes);
    expect(typo.json.results[0].id).toBe('beta');
  });

  it('reports no results with exit 0', async () => {
    const fakes = makeFakes();
    const { code, out, json } = await cli(['search', 'zzzzqqqq', '--json'], fakes);
    expect(code).toBe(0);
    expect(json).toEqual({ query: 'zzzzqqqq', count: 0, results: [] });
    expect(out.trim().split('\n')[0]).toBe('{');
    const human = await cli(['search', 'zzzzqqqq'], fakes);
    expect(human.out).toMatch(/No plugins match "zzzzqqqq"/);
  });
});

describe('info', () => {
  it('returns metadata, installed scopes and the SKILL.md body', async () => {
    const fakes = makeFakes({ installed: { global: ['alpha'] } });
    const { code, json } = await cli(['info', 'alpha', '--json'], fakes);
    expect(code).toBe(0);
    expect(json).toMatchObject({ id: 'alpha', name: 'Alpha', category: 'frontend', installed: true, scopes: ['user'] });
    expect(json.body).toContain('# Alpha');
  });

  it('prints human output with control characters stripped from the body', async () => {
    const fakes = makeFakes();
    const { out } = await cli(['info', 'alpha'], fakes, { tty: true, env: { NO_COLOR: '1' } });
    expect(out).toMatch(/category\s+Frontend & UI \(frontend\)/);
    expect(out).toMatch(/installed\s+no/);
    expect(out).toContain('Use it well.');
    expect(out).not.toContain('[31m');
    expect(out).not.toMatch(ANSI);
  });

  it('notes when the body is not cached', async () => {
    const fakes = makeFakes();
    const { out, json } = await cli(['info', 'src-a--skills--pdf'], fakes);
    expect(out).toMatch(/not available locally.*ag-plugin sync/);
    expect(json).toBeUndefined();
    expect((await cli(['info', 'src-a--skills--pdf', '--json'], fakes)).json.body).toBeNull();
  });

  it('fails with exit 1 and suggestions for an unknown id', async () => {
    const fakes = makeFakes();
    const { code, json } = await cli(['info', 'alpah', '--json'], fakes);
    expect(code).toBe(1);
    expect(json.error).toMatch(/Unknown plugin id: alpah/);
    expect(json.unknown[0].id).toBe('alpah');
    expect(json.unknown[0].suggestions).toContain('alpha');

    const human = await cli(['info', 'pdf'], fakes);
    expect(human.code).toBe(1);
    expect(human.err).toMatch(/Did you mean 'src-a--skills--pdf'/);
  });
});

describe('install', () => {
  it('installs into project scope by default', async () => {
    const fakes = makeFakes();
    const { code, json } = await cli(['install', 'alpha', 'beta', '--json'], fakes);
    expect(code).toBe(0);
    expect(fakes.calls.install).toEqual([{ ids: ['alpha', 'beta'], scope: 'project' }]);
    expect(json).toEqual({
      scope: 'project',
      directory: '/tmp/proj/.antigravity/plugins',
      installed: ['alpha', 'beta'],
      failed: []
    });
  });

  it('installs into user scope with -g', async () => {
    const fakes = makeFakes();
    const { code, out } = await cli(['install', '-g', 'alpha'], fakes);
    expect(code).toBe(0);
    expect(fakes.calls.install[0].scope).toBe('user');
    expect(out).toMatch(/Installed 1 plugin into user scope \(\/tmp\/ag-test\/plugins\): alpha/);
  });

  it('validates every id before installing anything', async () => {
    const fakes = makeFakes();
    const { code, json } = await cli(['install', 'alpha', 'alpah', 'nope-nothing', '--json'], fakes);
    expect(code).toBe(1);
    expect(fakes.calls.install).toEqual([]);
    expect(json.error).toMatch(/Unknown plugin ids: alpah, nope-nothing/);
    expect(json.unknown.map(u => u.id)).toEqual(['alpah', 'nope-nothing']);
    expect(json.unknown[0].suggestions[0]).toBe('alpha');

    const human = await cli(['install', 'pdf'], fakes);
    expect(human.code).toBe(1);
    expect(human.err).toMatch(/pdf - Did you mean 'src-a--skills--pdf'/);
  });

  it('exits 1 when any plugin fails to install', async () => {
    const registry = [...REGISTRY, { id: 'broken-one', name: 'Broken', description: '', source: 'local' }];
    const fakes = makeFakes({ registry });
    const { code, json } = await cli(['install', 'alpha', 'broken-one', '--json'], fakes);
    expect(code).toBe(1);
    expect(json.installed).toEqual(['alpha']);
    expect(json.failed).toEqual([{ id: 'broken-one', error: 'Broken: boom' }]);
  });
});

describe('uninstall', () => {
  it('without a scope flag removes the plugin from every scope it is installed in', async () => {
    const fakes = makeFakes({ installed: { global: ['alpha'], local: ['alpha', 'beta'] } });
    const { code, json } = await cli(['uninstall', 'alpha', '--json'], fakes);
    expect(code).toBe(0);
    expect(json.removed).toEqual([{ id: 'alpha', scope: 'user' }, { id: 'alpha', scope: 'project' }]);
    expect(json.notInstalled).toEqual([]);
    expect(fakes.state).toEqual({ global: [], local: ['beta'] });
  });

  it('with -g/-p only touches that scope', async () => {
    const fakes = makeFakes({ installed: { global: ['alpha'], local: ['alpha'] } });
    const { json } = await cli(['uninstall', 'alpha', '-p', '--json'], fakes);
    expect(json.removed).toEqual([{ id: 'alpha', scope: 'project' }]);
    expect(fakes.calls.uninstall).toEqual([{ id: 'alpha', scope: 'project' }]);
    expect(fakes.state.global).toEqual(['alpha']);
  });

  it('reports ids that were not installed (exit 0)', async () => {
    const fakes = makeFakes({ installed: { global: ['alpha'] } });
    const { code, json } = await cli(['uninstall', 'alpha', 'ghost', '--json'], fakes);
    expect(code).toBe(0);
    expect(json.removed).toEqual([{ id: 'alpha', scope: 'user' }]);
    expect(json.notInstalled).toEqual(['ghost']);

    const human = await cli(['uninstall', 'beta', '-g'], makeFakes({ installed: { local: ['beta'] } }));
    expect(human.code).toBe(0);
    expect(human.err).toMatch(/beta is not installed in user scope \(installed in: project\)/);
  });

  it('exits 1 when removal fails', async () => {
    const fakes = makeFakes({ installed: { global: ['locked'] } });
    const { code, json } = await cli(['uninstall', 'locked', '--json'], fakes);
    expect(code).toBe(1);
    expect(json.failed).toEqual([{ id: 'locked', scope: 'user', error: 'EACCES: permission denied' }]);
    expect(json.notInstalled).toEqual([]);
  });

  it('tolerates an uninstallPlugin that returns nothing (legacy installer)', async () => {
    const fakes = makeFakes({ installed: { local: ['alpha'] } });
    fakes.deps.uninstallPlugin = async () => undefined;
    const { json } = await cli(['uninstall', 'alpha', 'ghost', '--json'], fakes);
    expect(json.removed).toEqual([{ id: 'alpha', scope: 'project' }]);
    expect(json.notInstalled).toEqual(['ghost']);
  });
});

describe('update', () => {
  it('reinstalls every installed plugin into the scope(s) it is installed in', async () => {
    const fakes = makeFakes({ installed: { global: ['alpha', 'legacy'], local: ['alpha', 'src-a--skills--pdf'] } });
    const { code, json } = await cli(['update', '--json'], fakes);
    expect(code).toBe(0);
    expect(fakes.calls.install).toEqual([
      { ids: ['alpha'], scope: 'user' },
      { ids: ['alpha', 'src-a--skills--pdf'], scope: 'project' }
    ]);
    expect(json.updated).toEqual([
      { id: 'alpha', scope: 'user' },
      { id: 'alpha', scope: 'project' },
      { id: 'src-a--skills--pdf', scope: 'project' }
    ]);
    expect(json.skipped).toEqual([{ id: 'legacy', scope: 'user' }]);
    expect(json.failed).toEqual([]);
    expect(json).not.toHaveProperty('sync');
    expect(fakes.calls.syncSources).toEqual([]);
  });

  it('exits 1 when a reinstall fails', async () => {
    const registry = [...REGISTRY, { id: 'broken-one', name: 'Broken', description: '', source: 'local' }];
    const fakes = makeFakes({ registry, installed: { local: ['broken-one', 'beta'] } });
    const { code, json } = await cli(['update', '--json'], fakes);
    expect(code).toBe(1);
    expect(json.failed).toEqual([{ id: 'broken-one', scope: 'project', error: 'Broken: boom' }]);
    expect(json.updated).toEqual([{ id: 'beta', scope: 'project' }]);
  });

  it('--sync syncs sources, rebuilds the registry and uses it', async () => {
    const fakes = makeFakes({ installed: { global: ['fresh'] } });
    const { code, json } = await cli(['update', '--sync', '--json'], fakes);
    expect(fakes.calls.syncSources.length).toBe(1);
    expect(fakes.calls.getRegistry).toEqual([]); // the rebuilt registry is used directly
    expect(json.updated).toEqual([{ id: 'fresh', scope: 'user' }]);
    expect(json.sync.failed).toEqual([{ id: 'src-b', name: 'Source B', error: 'network down' }]);
    expect(code).toBe(1); // a source failed to sync
  });

  it('says so when nothing is installed', async () => {
    const { code, out } = await cli(['update'], makeFakes());
    expect(code).toBe(0);
    expect(out).toMatch(/nothing to update/);
  });
});

describe('sync', () => {
  it('syncs enabled remote sources and rebuilds the user registry silently', async () => {
    const fakes = makeFakes({
      overrides: {
        syncSources: async (sources, opts) => {
          fakes.calls.syncSources.push({ sources, opts });
          return { synced: sources.map(s => s.id), failed: [] };
        }
      }
    });
    const { code, json, err } = await cli(['sync', '--concurrency', '3', '--json'], fakes);
    expect(code).toBe(0);
    expect(err).toBe('');
    expect(fakes.calls.syncSources[0].sources.map(s => s.id)).toEqual(['src-a', 'src-b']);
    expect(fakes.calls.syncSources[0].opts).toMatchObject({ concurrency: 3, update: true });
    expect(fakes.calls.generateRegistry[0]).toEqual({
      registryPath: '/tmp/ag-test/registry.json',
      sources: SOURCES,
      allowEmptyCache: true,
      log: null
    });
    expect(json).toEqual({
      synced: ['src-a', 'src-b'],
      failed: [],
      registry: { path: '/tmp/ag-test/registry.json', count: 5 }
    });
  });

  it('exits 1 and prints per-source results when a source fails', async () => {
    const fakes = makeFakes();
    const { code, out } = await cli(['sync'], fakes);
    expect(code).toBe(1);
    expect(out).toMatch(/✔ src-a/);
    expect(out).toMatch(/✖ Source B: network down/);
    expect(out).toMatch(/Rebuilt 5 plugins in \/tmp\/ag-test\/registry.json \(1 synced, 1 failed\)/);
  });

  it('exits 1 when the registry cannot be rebuilt', async () => {
    const fakes = makeFakes({ overrides: { generateRegistry: async () => { throw new Error('disk full'); } } });
    const { code, json } = await cli(['sync', '--json'], fakes);
    expect(code).toBe(1);
    expect(json).toEqual({ error: 'Failed to rebuild registry: disk full' });
  });
});

describe('categories and sources', () => {
  it('lists categories in order with counts, including unknown ones', async () => {
    const { code, json } = await cli(['categories', '--json'], makeFakes());
    expect(code).toBe(0);
    expect(json.categories).toEqual([
      { id: 'frontend', label: 'Frontend & UI', count: 1 },
      { id: 'backend', label: 'Backend & APIs', count: 1 },
      { id: 'documents', label: 'Documents', count: 1 },
      { id: 'empty', label: 'Empty', count: 0 },
      { id: 'workflow', label: 'workflow', count: 1 }
    ]);
  });

  it('lists sources with enabled state', async () => {
    const { code, json } = await cli(['sources', '--json'], makeFakes());
    expect(code).toBe(0);
    expect(json.sources[0]).toEqual({ id: 'local', name: 'Local Core Plugins', url: 'local', enabled: true, builtin: true });
    expect(json.sources.find(s => s.id === 'src-c')).toMatchObject({ enabled: false, builtin: false });

    const human = await cli(['sources'], makeFakes());
    expect(human.out).toMatch(/3\/4 enabled/);
  });
});

describe('runner behaviour', () => {
  it('--version and help need no dependencies', async () => {
    const pkg = require('../../package.json');
    const v = await cli(['--version'], { deps: {} });
    expect(v.code).toBe(0);
    expect(v.out.trim()).toBe(pkg.version);
    const h = await cli(['help', 'uninstall'], { deps: {} });
    expect(h.code).toBe(0);
    expect(h.out).toContain('Usage: ag-plugin uninstall');
  });

  it('usage errors in JSON mode print a JSON error and exit 2', async () => {
    const { code, json, err } = await cli(['install', '--json'], makeFakes());
    expect(code).toBe(2);
    expect(json).toEqual({ error: "Missing <id> for 'install'." });
    expect(err).toBe('');
  });

  it('unknown commands suggest the closest one', async () => {
    const { code, err } = await cli(['serch', 'x'], makeFakes());
    expect(code).toBe(2);
    expect(err).toMatch(/Unknown command 'serch'/);
    expect(err).toMatch(/Did you mean 'ag-plugin search'/);
  });

  it('unexpected errors exit 1 (JSON error object in JSON mode)', async () => {
    const fakes = makeFakes({ overrides: { getRegistry: async () => { throw new Error('Unable to load registry: nope'); } } });
    const { code, json } = await cli(['list', '--json'], fakes);
    expect(code).toBe(1);
    expect(json).toEqual({ error: 'Unable to load registry: nope' });
    const human = await cli(['list'], fakes);
    expect(human.code).toBe(1);
    expect(human.err).toMatch(/error: Unable to load registry: nope/);
  });

  it('stray console.log output from dependencies goes to stderr in JSON mode', async () => {
    const fakes = makeFakes({
      overrides: {
        getRegistry: async () => {
          console.log('Generated registry with 4 skills');
          return REGISTRY;
        }
      }
    });
    const { code, json, err } = await cli(['list', '--json'], fakes);
    expect(code).toBe(0);
    expect(json.count).toBe(4);
    expect(err).toBe('Generated registry with 4 skills\n');
    expect(console.log.name).not.toBe('toStderr'); // restored
  });

  it('JSON output has no colors even on a TTY', async () => {
    const { out } = await cli(['list', '--json'], makeFakes({ installed: { global: ['alpha'] } }), { tty: true });
    expect(out).not.toMatch(ANSI);
  });

  it('colors human output on a TTY unless NO_COLOR is set', async () => {
    const chalk = require('chalk');
    const saved = chalk.level;
    chalk.level = 1;
    try {
      const colored = await cli(['list'], makeFakes(), { tty: true });
      expect(colored.out).toMatch(ANSI);
      const plain = await cli(['list'], makeFakes(), { tty: true, env: { NO_COLOR: '1' } });
      expect(plain.out).not.toMatch(ANSI);
    } finally {
      chalk.level = saved;
    }
  });
});

describe('shared helpers', () => {
  it('normalizeInstallResult handles the id-aware and the legacy result shapes', () => {
    expect(normalizeInstallResult(['a', 'b'], { success: ['A'], fail: ['B: x'], installedIds: ['a'], failedIds: ['b'] }))
      .toEqual({ installedIds: ['a'], failed: [{ id: 'b', error: 'B: x' }] });
    expect(normalizeInstallResult(['a'], { success: ['A'], fail: [] }))
      .toEqual({ installedIds: ['a'], failed: [] });
    expect(normalizeInstallResult(['a'], { success: [], fail: ['A: x'] }))
      .toEqual({ installedIds: [], failed: [{ id: null, error: 'A: x' }] });
    expect(normalizeInstallResult(['a', 'b'], { fail: ['oops b'], failedIds: ['b'], installedIds: undefined }))
      .toEqual({ installedIds: ['a'], failed: [{ id: 'b', error: 'oops b' }] });
  });

  it('updateInstalledPlugins reads installed state when not given', async () => {
    const fakes = makeFakes({ installed: { global: ['beta'] } });
    const res = await updateInstalledPlugins(fakes.deps, { registry: REGISTRY });
    expect(res).toEqual({ updated: [{ id: 'beta', scope: 'user' }], failed: [], skipped: [] });
  });

  it('updateInstalledPlugins reports a throwing installer per id', async () => {
    const fakes = makeFakes({ installed: { local: ['alpha', 'beta'] } });
    fakes.deps.installPluginsCore = async () => { throw new Error('kaput'); };
    const res = await updateInstalledPlugins(fakes.deps, { registry: REGISTRY });
    expect(res.failed).toEqual([
      { id: 'alpha', scope: 'project', error: 'kaput' },
      { id: 'beta', scope: 'project', error: 'kaput' }
    ]);
  });

  it('syncAndRebuild uses given sources and reports progress', async () => {
    const fakes = makeFakes();
    const events = [];
    const res = await syncAndRebuild(fakes.deps, { sources: SOURCES, onProgress: e => events.push(syncProgressMessage(e)) });
    expect(res.synced).toEqual(['src-a']);
    expect(res.plugins.length).toBe(5);
    expect(events).toEqual([
      '[0/2] Syncing Source A',
      '[1/2] Synced Source A',
      '[1/2] Syncing Source B',
      '[2/2] Failed Source B'
    ]);
  });

  it('syncAndRebuild skips syncSources when no remote source is enabled', async () => {
    const fakes = makeFakes();
    const res = await syncAndRebuild(fakes.deps, { sources: [SOURCES[0]] });
    expect(fakes.calls.syncSources).toEqual([]);
    expect(res.synced).toEqual([]);
    expect(fakes.calls.generateRegistry.length).toBe(1);
  });

  it('resolveDeps prefers overrides and loads defaults lazily', () => {
    const fake = () => 'fake';
    const deps = resolveDeps({ getRegistry: fake });
    expect(deps.getRegistry).toBe(fake);
    expect(typeof deps.readSkillBody).toBe('function'); // real src/core/skill-content.js
    expect(Object.keys(createCommands({}))).toEqual(
      ['list', 'search', 'info', 'install', 'uninstall', 'update', 'sync', 'categories', 'sources']
    );
  });
});

// ---------------------------------------------------------------------------
// Review fixes

const ESC = '\u001b';
const OSC52 = `${ESC}]52;c;cm0gLXJmIH4K\u0007`;
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
// No colors and no spinner, so any ESC in the output is a leak.
const PLAIN_TTY = { tty: false };

describe('uninstall only touches what ag-plugin lists as installed', () => {
  it('does not call uninstallPlugin for an id installed nowhere', async () => {
    const fakes = makeFakes({ installed: { global: ['alpha'] } });
    const { code, json } = await cli(['uninstall', 'team-skill', '--json'], fakes);
    expect(code).toBe(0);
    expect(fakes.calls.uninstall).toEqual([]);
    expect(json).toEqual({ removed: [], notInstalled: ['team-skill'], failed: [] });
  });

  it('-g/-p restrict to that scope and report notInstalled without touching it', async () => {
    const fakes = makeFakes({ installed: { local: ['beta'] } });
    const g = await cli(['uninstall', 'beta', '-g', '--json'], fakes);
    expect(g.code).toBe(0);
    expect(g.json).toEqual({ removed: [], notInstalled: ['beta'], failed: [] });
    expect(fakes.calls.uninstall).toEqual([]);

    const p = await cli(['uninstall', 'beta', '-p', '--json'], fakes);
    expect(p.json.removed).toEqual([{ id: 'beta', scope: 'project' }]);
    expect(fakes.calls.uninstall).toEqual([{ id: 'beta', scope: 'project' }]);
  });

  it('counts a listed plugin whose removal found nothing as not installed', async () => {
    const fakes = makeFakes({ installed: { global: ['alpha'] } });
    fakes.deps.uninstallPlugin = async () => false;
    const { json } = await cli(['uninstall', 'alpha', '--json'], fakes);
    expect(json).toEqual({ removed: [], notInstalled: ['alpha'], failed: [] });
  });

  for (const bad of ['team-skill/references', '..', '.', '', '   ', 'a\\b', '/etc', 'x/../y']) {
    it(`rejects the id ${JSON.stringify(bad)} as a usage error (exit 2)`, async () => {
      const fakes = makeFakes({ installed: { global: ['team-skill'] } });
      const { code, json } = await cli(['uninstall', 'alpha', bad, '--json'], fakes);
      expect(code).toBe(2);
      expect(json.error).toMatch(/Invalid plugin id/);
      expect(json.invalid).toEqual([bad]);
      expect(fakes.calls.uninstall).toEqual([]); // nothing removed, not even the valid id
    });
  }

  it('install rejects path-like ids before loading the registry', async () => {
    const fakes = makeFakes();
    const { code, err } = await cli(['install', '../alpha'], fakes);
    expect(code).toBe(2);
    expect(err).toMatch(/Invalid plugin id: '\.\.\/alpha'/);
    expect(fakes.calls.getRegistry).toEqual([]);
    expect(fakes.calls.install).toEqual([]);
  });
});

describe('home directory (project scope == user scope)', () => {
  // Before the core change getInstalledPlugins lists the shared folder twice.
  const shared = ['alpha', 'beta'];
  const collide = (opts = {}) => {
    const fakes = makeFakes({ installed: { global: shared, local: shared }, ...opts });
    fakes.deps.scopesCollide = true;
    return fakes;
  };

  it('install without -g is a usage error that explains why', async () => {
    const fakes = collide();
    const human = await cli(['install', 'alpha'], fakes);
    expect(human.code).toBe(2);
    expect(human.err).toMatch(/You are in your home directory, so project scope would be your user scope/);
    expect(human.err).toMatch(/Use -g to install into user scope, or run 'ag-plugin install' from a project directory/);

    const json = await cli(['install', 'alpha', '-p', '--json'], fakes);
    expect(json.code).toBe(2);
    expect(json.json).toEqual({
      error: 'You are in your home directory, so project scope would be your user scope.',
      reason: 'scopes-collide'
    });
    expect(fakes.calls.install).toEqual([]);
  });

  it('install -g still works', async () => {
    const fakes = collide();
    const { code, json } = await cli(['install', '-g', 'alpha', '--json'], fakes);
    expect(code).toBe(0);
    expect(json.scope).toBe('user');
    expect(fakes.calls.install).toEqual([{ ids: ['alpha'], scope: 'user' }]);
  });

  it('uninstall removes from user scope only; -p is a usage error', async () => {
    const fakes = collide();
    const { code, json } = await cli(['uninstall', 'alpha', '--json'], fakes);
    expect(code).toBe(0);
    expect(json.removed).toEqual([{ id: 'alpha', scope: 'user' }]);
    expect(fakes.calls.uninstall).toEqual([{ id: 'alpha', scope: 'user' }]);

    const p = await cli(['uninstall', 'beta', '-p'], fakes);
    expect(p.code).toBe(2);
    expect(p.err).toMatch(/Use -g \(or no scope flag\) to uninstall from user scope/);
    expect(fakes.calls.uninstall.length).toBe(1);
  });

  it('update reinstalls into user scope only', async () => {
    const fakes = collide();
    const { json } = await cli(['update', '--json'], fakes);
    expect(fakes.calls.install).toEqual([{ ids: ['alpha', 'beta'], scope: 'user' }]);
    expect(json.updated).toEqual([{ id: 'alpha', scope: 'user' }, { id: 'beta', scope: 'user' }]);
  });

  it('list --installed, search and info report user scope only', async () => {
    const fakes = collide();
    const list = await cli(['list', '--installed', '--json'], fakes);
    expect(list.json.plugins.map(p => [p.id, p.scopes])).toEqual([['alpha', ['user']], ['beta', ['user']]]);
    expect((await cli(['info', 'alpha', '--json'], fakes)).json.scopes).toEqual(['user']);
    expect((await cli(['search', 'alpha', '--json'], fakes)).json.results[0].scopes).toEqual(['user']);
  });

  it('updateInstalledPlugins (shared with the dashboard) ignores the project list', async () => {
    const fakes = collide();
    const res = await updateInstalledPlugins(fakes.deps, {
      registry: REGISTRY,
      installed: { global: ['alpha'], local: ['alpha'] }
    });
    expect(res.updated).toEqual([{ id: 'alpha', scope: 'user' }]);
  });

  it('normalizeInstalled drops the project list only when scopes collide', () => {
    const { normalizeInstalled } = require('./commands');
    expect(normalizeInstalled({ global: ['a'], local: ['a', 'b'] }, false)).toEqual({ all: ['a', 'b'], global: ['a'], local: ['a', 'b'] });
    expect(normalizeInstalled({ global: ['a'], local: ['a'] }, true)).toEqual({ all: ['a'], global: ['a'], local: [] });
    expect(normalizeInstalled(null, false)).toEqual({ all: [], global: [], local: [] });
  });
});

describe('--help / --version with --json', () => {
  const pkg = require('../../package.json');

  it('--version --json prints { version } in any flag order', async () => {
    for (const argv of [['--version', '--json'], ['-v', '--json'], ['--json', '--version'], ['--json', '-v']]) {
      const { code, json } = await cli(argv, { deps: {} });
      expect(code).toBe(0);
      expect(json).toEqual({ version: pkg.version });
    }
  });

  it('--help --json prints { command, usage } as plain text', async () => {
    const global = await cli(['--help', '--json'], { deps: {} }, { tty: true });
    expect(global.code).toBe(0);
    expect(global.json.command).toBeNull();
    expect(global.json.usage).toContain('ag-plugin <command> [options]');
    expect(global.json.usage).not.toMatch(ANSI);

    for (const argv of [['help', 'install', '--json'], ['install', '--help', '--json'], ['--help', 'install', '--json'], ['--json', '--help', 'install']]) {
      const { code, json } = await cli(argv, { deps: {} });
      expect(code).toBe(0);
      expect(json.command).toBe('install');
      expect(json.usage).toContain('Usage: ag-plugin install <id...>');
    }
  });

  it('human --help/--version are unchanged', async () => {
    expect((await cli(['--version'], { deps: {} })).out).toBe(`${pkg.version}\n`);
    expect((await cli(['help'], { deps: {} })).out).toContain('Commands:');
  });
});

describe('list --source with configured sources', () => {
  it('accepts a configured source without registry entries (empty list, exit 0)', async () => {
    const fakes = makeFakes();
    const { code, json } = await cli(['list', '--source', 'src-c', '--json'], fakes);
    expect(code).toBe(0);
    expect(json).toEqual({ count: 0, plugins: [] });
    const human = await cli(['list', '--source', 'src-b'], fakes);
    expect(human.code).toBe(0);
    expect(human.out).toBe('No plugins match.\n');
  });

  it('rejects ids unknown to both the registry and sources.json, suggesting configured ones', async () => {
    const fakes = makeFakes();
    const { code, json } = await cli(['list', '--source', 'src-cc', '--json'], fakes);
    expect(code).toBe(2);
    expect(json.error).toMatch(/Unknown source 'src-cc'/);
    expect(json.suggestions).toContain('src-c');
  });

  it('falls back to registry sources when sources.json cannot be read', async () => {
    const fakes = makeFakes({ overrides: { loadSources: async () => { throw new Error('EACCES'); } } });
    expect((await cli(['list', '--source', 'src-a', '--json'], fakes)).json.count).toBe(2);
    expect((await cli(['list', '--source', 'src-c', '--json'], fakes)).code).toBe(2);
  });
});

describe('list --installed messages', () => {
  it('says the filters excluded everything when plugins are installed', async () => {
    const fakes = makeFakes({ installed: { global: ['alpha'] } });
    const { code, out } = await cli(['list', '--installed', '--category', 'backend'], fakes);
    expect(code).toBe(0);
    expect(out).toBe('No installed plugins match these filters.\n');
    expect((await cli(['list', '--installed', '--source', 'src-a'], fakes)).out).toBe('No installed plugins match these filters.\n');
  });

  it('says nothing is installed when nothing is', async () => {
    expect((await cli(['list', '--installed'], makeFakes())).out).toBe('No plugins installed.\n');
    expect((await cli(['list', '--installed', '--category', 'backend'], makeFakes())).out).toBe('No plugins installed.\n');
  });
});

describe('search uses the shared ranking (src/core/search.js)', () => {
  const { createSearcher } = require('../core/search');
  const labels = new Map([['backend', 'Backend & APIs'], ['frontend', 'Frontend & UI'], ['documents', 'Documents'], ['empty', 'Empty']]);

  for (const query of ['git worktree', 'pdf', 'a', 'backend', 'frontend']) {
    it(`returns the same ids in the same order as the search screen for "${query}"`, async () => {
      const expected = createSearcher(REGISTRY, { categoryLabels: labels }).search(query).map(p => p.id);
      const { json } = await cli(['search', ...query.split(' '), '--json'], makeFakes());
      expect(json.results.map(r => r.id)).toEqual(expected.slice(0, 20));
      expect(json.count).toBe(Math.min(expected.length, 20));
    });
  }

  it('passes category labels and caps results with --limit', async () => {
    const calls = [];
    const fakes = makeFakes({
      overrides: {
        createSearcher: (registry, opts) => {
          calls.push(opts);
          return { search: () => registry };
        }
      }
    });
    const { json } = await cli(['search', 'x', '--limit', '3', '--json'], fakes);
    expect(json).toMatchObject({ query: 'x', count: 3 });
    expect(json.results.map(r => r.id)).toEqual(['alpha', 'beta', 'src-a--skills--pdf']);
    expect(calls[0].categoryLabels.get('frontend')).toBe('Frontend & UI');
  });

  it('finds plugins by category label like the search screen', async () => {
    const { json } = await cli(['search', 'Documents', '--json'], makeFakes());
    expect(json.results.map(r => r.id)).toContain('src-a--skills--pdf');
  });
});

describe('human output is sanitized centrally', () => {
  const evil = (s) => `${s}${OSC52}${ESC}[2J${ESC}P1;2|x${ESC}\\\u009b31m\u0007`;

  function expectClean(text) {
    expect(text).not.toContain(ESC);
    expect(text).not.toMatch(CONTROL);
    expect(text).not.toContain('cm0gLXJmIH4K');
  }

  it('update: skipped and failed entries', async () => {
    const registry = [...REGISTRY, { id: 'broken-one', name: evil('Broken'), source: 'local' }];
    const fakes = makeFakes({ registry, installed: { global: [evil('legacy')], local: ['broken-one'] } });
    const { code, out, err } = await cli(['update'], fakes, PLAIN_TTY);
    expect(code).toBe(1);
    expectClean(out);
    expectClean(err);
    expect(err).toMatch(/Skipped \(not in registry\): legacy/);
    expect(out).toMatch(/✖ broken-one \(project\): Broken: boom/);
  });

  it('uninstall: did-you-mean and removed ids', async () => {
    const fakes = makeFakes({ installed: { global: ['alpha\u0007', `beta${OSC52}`] } });
    const { out, err } = await cli(['uninstall', 'alphx'], fakes, PLAIN_TTY);
    expectClean(out);
    expectClean(err);
    expect(err).toMatch(/alphx is not installed\. Did you mean 'alpha'\?/);

    const removed = await cli(['uninstall', `beta${OSC52}`], fakes, PLAIN_TTY);
    expect(removed.code).toBe(0);
    expectClean(removed.out);
    expect(removed.out).toMatch(/Removed beta \(user\)/);
  });

  it('spinner messages (sync progress with upstream source names)', async () => {
    const fakes = makeFakes({
      overrides: {
        loadSources: async () => [{ id: 'evil', name: `Evil${OSC52}`, url: 'https://x', enabled: true }],
        syncSources: async (sources, opts) => {
          opts.onProgress({ id: 'evil', name: `Evil${OSC52}`, status: 'start', completed: 0, total: 1 });
          return { synced: ['evil'], failed: [] };
        }
      }
    });
    const { err } = await cli(['sync'], fakes, { tty: true, env: { NO_COLOR: '1' } });
    expect(err).toContain('[0/1] Syncing Evil');
    expectClean(err.split(`\r${ESC}[2K`).join('')); // only the spinner's own line reset remains
  });

  it('categories and info category rows', async () => {
    const registry = [{ id: 'x', name: evil('X'), description: evil('d'), category: evil('cat'), source: evil('src') }];
    const fakes = makeFakes({
      registry,
      overrides: { loadCategoriesMeta: () => [{ id: evil('cat'), label: evil('Label'), order: 1 }] }
    });
    const cats = await cli(['categories'], fakes, PLAIN_TTY);
    expectClean(cats.out);
    expect(cats.out).toMatch(/cat\s+1\s+Label/);
    const info = await cli(['info', 'x'], fakes, PLAIN_TTY);
    expectClean(info.out);
    expect(info.out).toMatch(/category\s+Label \(cat\)/);
  });

  it('registry rebuild warnings passed to out.warn', async () => {
    const fakes = makeFakes({
      overrides: {
        getRegistry: async ({ log }) => {
          log(`Warning: duplicate skill id '${evil('x')}'`);
          return REGISTRY;
        }
      }
    });
    const { err } = await cli(['list'], fakes, PLAIN_TTY);
    expectClean(err);
    expect(err).toMatch(/Warning: duplicate skill id 'x'/);
  });

  it('sources, sync failures and errors', async () => {
    const fakes = makeFakes({
      overrides: {
        loadSources: async () => [{ id: 'evil', name: evil('Evil'), url: evil('https://x'), enabled: true }],
        syncSources: async () => ({ synced: [], failed: [{ id: 'evil', name: evil('Evil'), error: evil('fatal') }] })
      }
    });
    const src = await cli(['sources'], fakes, PLAIN_TTY);
    expectClean(src.out);
    expect(src.out).toMatch(/evil\s+Evil https:\/\/x \[custom\]/);
    const sync = await cli(['sync'], fakes, PLAIN_TTY);
    expectClean(sync.out);
    expect(sync.out).toMatch(/✖ Evil: fatal/);

    const failing = makeFakes({ overrides: { getRegistry: async () => { throw new Error(evil('Unable to load')); } } });
    const res = await cli(['list'], failing, PLAIN_TTY);
    expectClean(res.err);
    expect(res.err).toMatch(/error: Unable to load/);
  });

  it('keeps colors on a TTY while stripping upstream escape sequences from the same line', async () => {
    const chalk = require('chalk');
    const saved = chalk.level;
    chalk.level = 1;
    try {
      const registry = [{ id: 'x', name: 'X', description: `red ${ESC}[31mtext${ESC}[0m ${OSC52}`, source: 'local' }];
      const { out } = await cli(['list'], makeFakes({ registry, installed: { global: ['x'] } }), { tty: true });
      expect(out).toContain(`${ESC}[32m●${ESC}[39m`); // our own color
      expect(out).toContain('red text');
      expect(out).not.toContain(`${ESC}[31m`);
      expect(out).not.toContain(`${ESC}]`);
    } finally {
      chalk.level = saved;
    }
  });

  it('JSON mode keeps upstream text verbatim (escaped by JSON.stringify)', async () => {
    const registry = [{ id: 'x', name: 'X', description: `a${OSC52}b`, source: 'local' }];
    const { out, json } = await cli(['list', '--json'], makeFakes({ registry }));
    expect(json.plugins[0].description).toBe(`a${OSC52}b`);
    expect(out).not.toContain(ESC);
  });

  it('info --json escapes C1, DEL, line separators and bidi controls JSON.stringify leaves raw', async () => {
    // C1 OSC 52 (clipboard write) terminated by C1 ST: no ESC, no C0 byte.
    const c1Osc52 = '\u009d52;c;cm0gLXJmIH4K\u009c';
    const description = `a${c1Osc52}b\u009b2J\u007f\u2028\u2029\u202e\u2066\u200f`;
    const registry = [{ id: 'x', name: `X\u0085`, description, category: 'frontend', source: 'local' }];
    const { code, out, json } = await cli(['info', 'x', '--json'], makeFakes({ registry }), { tty: true });
    expect(code).toBe(0);
    expect(json.description).toBe(description); // identical once parsed
    expect(json.name).toBe('X\u0085');
    expect(out).not.toMatch(/[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200e\u200f]/);
    expect(out).toContain('a\\u009d52;c;cm0gLXJmIH4K\\u009cb\\u009b2J\\u007f\\u2028\\u2029\\u202e\\u2066\\u200f');
  });
});
