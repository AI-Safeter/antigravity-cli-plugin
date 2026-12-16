import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');

// paths.js resolves AG_PLUGIN_HOME at require time: set it first and drop any
// cached copy so nothing in the real home directory is touched.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-registry-'));
process.env.AG_PLUGIN_HOME = tmpHome;
for (const mod of ['./paths', './registry']) delete require.cache[require.resolve(mod)];
const paths = require('./paths');
const { getRegistry, extractPlugins, loadCategoriesMeta } = require('./registry');

const SCHEMA = 7;
const USER_PLUGINS = [{ id: 'user-a', name: 'User A' }];
const REBUILT_PLUGINS = [{ id: 'rebuilt', name: 'Rebuilt' }];

function fakeUpdateRegistry({ failAutoSync = false, failAlways = false } = {}) {
  const calls = [];
  return {
    calls,
    REGISTRY_SCHEMA_VERSION: SCHEMA,
    generateRegistry: vi.fn(async (opts) => {
      calls.push(opts);
      if (failAlways) throw new Error('cannot write');
      if (failAutoSync && opts.autoSync) throw new Error('offline');
      const data = { schemaVersion: SCHEMA, plugins: REBUILT_PLUGINS };
      fs.mkdirSync(path.dirname(opts.registryPath), { recursive: true });
      fs.writeFileSync(opts.registryPath, JSON.stringify(data));
      return data;
    })
  };
}

function writeUserRegistry(content) {
  fs.mkdirSync(path.dirname(paths.USER_REGISTRY_PATH), { recursive: true });
  fs.writeFileSync(paths.USER_REGISTRY_PATH, typeof content === 'string' ? content : JSON.stringify(content));
}

describe('getRegistry', () => {
  beforeAll(() => {
    expect(paths.AG_HOME).toBe(path.resolve(tmpHome));
  });

  beforeEach(() => {
    fs.rmSync(paths.USER_REGISTRY_PATH, { force: true });
  });

  afterAll(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  it('uses the user registry when its schemaVersion matches', async () => {
    writeUserRegistry({ schemaVersion: SCHEMA, plugins: USER_PLUGINS });
    const deps = fakeUpdateRegistry();
    expect(await getRegistry({ log: null, deps })).toEqual(USER_PLUGINS);
    expect(deps.calls).toEqual([]);
  });

  it('rebuilds an outdated user registry with autoSync into USER_REGISTRY_PATH', async () => {
    writeUserRegistry({ schemaVersion: SCHEMA - 1, plugins: USER_PLUGINS });
    const deps = fakeUpdateRegistry();
    const warnings = [];
    const plugins = await getRegistry({ log: msg => warnings.push(msg), deps });
    expect(plugins).toEqual(REBUILT_PLUGINS);
    expect(deps.calls.length).toBe(1);
    expect(deps.calls[0]).toMatchObject({ registryPath: paths.USER_REGISTRY_PATH, autoSync: true, allowEmptyCache: true });
    expect(warnings.join('\n')).toMatch(/schema is outdated \(6 -> 7\)/);
  });

  it('treats a legacy bare-array user registry as schema 0 and rebuilds it', async () => {
    writeUserRegistry(USER_PLUGINS);
    const deps = fakeUpdateRegistry();
    expect(await getRegistry({ log: null, deps })).toEqual(REBUILT_PLUGINS);
  });

  it('falls back to cached sources when the auto-sync fails', async () => {
    writeUserRegistry({ schemaVersion: 0, plugins: [] });
    const deps = fakeUpdateRegistry({ failAutoSync: true });
    const warnings = [];
    expect(await getRegistry({ log: msg => warnings.push(msg), deps })).toEqual(REBUILT_PLUGINS);
    expect(deps.calls.map(c => Boolean(c.autoSync))).toEqual([true, false]);
    expect(deps.calls[1]).toMatchObject({ registryPath: paths.USER_REGISTRY_PATH, allowEmptyCache: true });
    expect(warnings.join('\n')).toMatch(/Could not refresh remote sources \(offline\)/);
  });

  it('uses the shipped registry when there is no user registry', async () => {
    const deps = fakeUpdateRegistry();
    const shipped = JSON.parse(fs.readFileSync(paths.SHIPPED_REGISTRY_PATH, 'utf8'));
    const plugins = await getRegistry({ log: null, deps });
    expect(plugins.length).toBe(shipped.plugins.length);
    expect(plugins.length).toBeGreaterThan(0);
    expect(deps.calls).toEqual([]);
    expect(fs.existsSync(paths.USER_REGISTRY_PATH)).toBe(false);
  });

  it('rebuilds a corrupt user registry', async () => {
    writeUserRegistry('{ not json');
    const deps = fakeUpdateRegistry();
    const warnings = [];
    expect(await getRegistry({ log: msg => warnings.push(msg), deps })).toEqual(REBUILT_PLUGINS);
    expect(warnings.join('\n')).toMatch(/missing or corrupt/);
  });

  it('throws when the registry cannot be rebuilt', async () => {
    writeUserRegistry('{ not json');
    const deps = fakeUpdateRegistry({ failAlways: true });
    await expect(getRegistry({ log: null, deps })).rejects.toThrow(/Unable to load registry: cannot write/);
  });

  it('passes log through to generateRegistry and stays silent with log: null', async () => {
    writeUserRegistry({ schemaVersion: 1, plugins: [] });
    const deps = fakeUpdateRegistry({ failAutoSync: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await getRegistry({ log: null, deps });
      expect(warn).not.toHaveBeenCalled();
      expect(deps.calls.every(c => c.log === null)).toBe(true);

      writeUserRegistry({ schemaVersion: 1, plugins: [] });
      await getRegistry({ deps: fakeUpdateRegistry() }); // default logger: console.warn
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('sanitizes upstream text in the default (console) loggers', async () => {
    writeUserRegistry({ schemaVersion: 1, plugins: [] });
    const evil = 'id \u001b]52;c;Zm9v\u0007\u001b[2Jx';
    const deps = fakeUpdateRegistry({ failAutoSync: true });
    const inner = deps.generateRegistry;
    deps.generateRegistry = async (opts) => {
      opts.log(`Warning: duplicate skill id '${evil}'`);
      if (opts.autoSync) throw new Error(`git failed for ${evil}`);
      return inner(opts);
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await getRegistry({ deps });
      const printed = [...warn.mock.calls, ...log.mock.calls].map(args => args.join(' ')).join('\n');
      expect(log.mock.calls.map(a => a[0])).toContain("Warning: duplicate skill id 'id x'");
      expect(printed).toMatch(/Could not refresh remote sources \(git failed for id x\)/);
      expect(printed).not.toContain('\u001b]');
      expect(printed).not.toContain('\u001b[2J');
      expect(printed).not.toContain('\u0007');
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  it('defaults to scripts/update-registry when no deps are injected', async () => {
    const { REGISTRY_SCHEMA_VERSION } = require('../../scripts/update-registry');
    writeUserRegistry({ schemaVersion: REGISTRY_SCHEMA_VERSION, plugins: USER_PLUGINS });
    expect(await getRegistry({ log: null })).toEqual(USER_PLUGINS);
  });
});

describe('extractPlugins', () => {
  it('accepts the current schema and legacy arrays', () => {
    expect(extractPlugins({ schemaVersion: 3, plugins: [1] })).toEqual({ plugins: [1], schemaVersion: 3 });
    expect(extractPlugins({ plugins: [] })).toEqual({ plugins: [], schemaVersion: 0 });
    expect(extractPlugins([1, 2])).toEqual({ plugins: [1, 2], schemaVersion: 0 });
  });

  it('rejects anything else', () => {
    expect(() => extractPlugins(null)).toThrow(/invalid/);
    expect(() => extractPlugins({ plugins: 'nope' })).toThrow(/invalid/);
  });
});

describe('loadCategoriesMeta', () => {
  it('reads the shipped categories', () => {
    const cats = loadCategoriesMeta();
    expect(cats.length).toBeGreaterThan(0);
    expect(cats[0]).toHaveProperty('id');
    expect(cats[0]).toHaveProperty('label');
  });
});
