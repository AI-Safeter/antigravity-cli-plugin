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
    expect(typeof json.results[0].score).toBe('number');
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
    expect(out).toContain('Use it [31mwell[0m.');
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
