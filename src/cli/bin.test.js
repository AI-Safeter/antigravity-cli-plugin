import { describe, it, expect, beforeAll, afterAll } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// Sandbox everything the binary could touch (registry, plugins, home dir).
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-bin-'));
const agHome = path.join(sandbox, 'ag-home');
const fakeHome = path.join(sandbox, 'home');
const workDir = path.join(sandbox, 'project');
for (const dir of [agHome, fakeHome, workDir]) fs.mkdirSync(dir, { recursive: true });
process.env.AG_PLUGIN_HOME = agHome;
process.env.AG_PLUGIN_SKILLS_DIR = path.join(sandbox, 'skills');

const BIN = path.resolve(__dirname, '..', 'ag-plugin-v2.js');
const PKG = require('../../package.json');
const SHIPPED = require('../../registry.json');
const ANSI = /\u001b\[/;

function runBin(args, { env = {}, cwd = workDir } = {}) {
  const res = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 30000,
    env: {
      PATH: process.env.PATH,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      AG_PLUGIN_HOME: agHome,
      AG_PLUGIN_SKILLS_DIR: path.join(sandbox, 'skills'),
      ...env
    }
  });
  return { code: res.status, out: res.stdout, err: res.stderr };
}

describe('ag-plugin binary (smoke)', () => {
  afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

  it('keeps its shebang', () => {
    expect(fs.readFileSync(BIN, 'utf8').startsWith('#!/usr/bin/env node\n')).toBe(true);
  });

  it('--help prints usage and exits 0', () => {
    const { code, out } = runBin(['--help']);
    expect(code).toBe(0);
    expect(out).toContain('Usage:');
    expect(out).toContain('ag-plugin <command> [options]');
    expect(out).not.toMatch(ANSI); // stdout is a pipe
  });

  it('-v/--version print the package version', () => {
    expect(runBin(['--version']).out.trim()).toBe(PKG.version);
    expect(runBin(['-v']).out.trim()).toBe(PKG.version);
  });

  it('--version/--help honor --json', () => {
    const version = runBin(['--version', '--json']);
    expect(version.code).toBe(0);
    expect(JSON.parse(version.out)).toEqual({ version: PKG.version });
    const help = runBin(['install', '--help', '--json']);
    expect(help.code).toBe(0);
    const doc = JSON.parse(help.out);
    expect(doc.command).toBe('install');
    expect(doc.usage).toContain('Usage: ag-plugin install');
    expect(JSON.parse(runBin(['--help', '--json']).out).command).toBeNull();
  });

  it('list --source accepts a configured source without registry entries', () => {
    const { code, out } = runBin(['list', '--source', 'antigravity-awesome-skills', '--json']);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual({ count: 0, plugins: [] });
    expect(runBin(['list', '--source', 'no-such-source']).code).toBe(2);
  });

  it('search ranks exactly like the search screen (src/core/search.js)', () => {
    const { createSearcher } = require('../core/search');
    const searcher = createSearcher(SHIPPED.plugins);
    for (const query of ['react hooks', 'angular', 'pdf']) {
      const { code, out } = runBin(['search', ...query.split(' '), '--limit', '5', '--json']);
      expect(code).toBe(0);
      const doc = JSON.parse(out);
      expect(doc.query).toBe(query);
      expect(doc.results.map(r => r.id)).toEqual(searcher.search(query).slice(0, 5).map(p => p.id));
    }
  });

  it('list --json prints the shipped registry as one JSON document', () => {
    const { code, out, err } = runBin(['list', '--json']);
    expect(err).toBe('');
    expect(code).toBe(0);
    const json = JSON.parse(out);
    expect(json.count).toBe(SHIPPED.plugins.length);
    expect(json.plugins[0]).toHaveProperty('installed', false);
    expect(out).not.toMatch(ANSI);
  });

  it('search and info work against the shipped registry', () => {
    const search = runBin(['search', 'angular', '--limit', '2', '--json']);
    expect(search.code).toBe(0);
    const results = JSON.parse(search.out).results;
    expect(results.length).toBeLessThanOrEqual(2);
    expect(results[0].id).toBe('angular');

    const info = runBin(['info', 'angular', '--json']);
    expect(info.code).toBe(0);
    const plugin = JSON.parse(info.out);
    expect(plugin.id).toBe('angular');
    expect(plugin.body).toMatch(/Angular/);
  });

  it('unknown ids exit 1 with suggestions', () => {
    const { code, out } = runBin(['info', 'angulr', '--json']);
    expect(code).toBe(1);
    expect(JSON.parse(out).unknown[0].suggestions).toContain('angular');
  });

  it('usage errors exit 2', () => {
    const cmd = runBin(['instal', 'angular']);
    expect(cmd.code).toBe(2);
    expect(cmd.err).toMatch(/Did you mean 'ag-plugin install'/);
    expect(runBin(['install', 'x', '-g', '-p']).code).toBe(2);
    expect(runBin(['list', '--nope']).code).toBe(2);
  });

  it('an unknown help topic exits 2 whether asked as `--help <x>` or `help <x>`', () => {
    for (const args of [['--help', 'bogus'], ['-h', 'bogus'], ['help', 'bogus']]) {
      const { code, out, err } = runBin(args);
      expect(code, args.join(' ')).toBe(2);
      expect(out).toBe('');
      expect(err).toContain("error: Unknown command 'bogus'.");
    }
    const json = runBin(['--help', 'bogus', '--json']);
    expect(json.code).toBe(2);
    expect(JSON.parse(json.out)).toEqual({ error: "Unknown command 'bogus'." });
    const near = runBin(['--help', 'instal']);
    expect(near.code).toBe(2);
    expect(near.err).toContain("Did you mean 'ag-plugin help install'?");
    expect(runBin(['--help', 'install']).code).toBe(0);
  });

  it('without a TTY and without arguments prints help to stderr and exits 2', () => {
    const { code, out, err } = runBin([]);
    expect(code).toBe(2);
    expect(out).toBe('');
    expect(err).toContain('Usage:');
    expect(err).toMatch(/no interactive terminal/);
  });

  it('read-only commands leave the sandboxed home untouched', () => {
    runBin(['list', '--json']);
    runBin(['categories']);
    expect(fs.readdirSync(agHome)).toEqual([]);
    expect(fs.readdirSync(fakeHome)).toEqual([]);
    expect(fs.readdirSync(workDir)).toEqual([]);
  });
});

describe('ag-plugin binary: scopes and uninstall safety', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-bin-scopes-'));
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  const exists = (p) => fs.existsSync(p);

  it('uninstall never touches folders ag-plugin did not install', () => {
    const home = path.join(root, 'u-home');
    const project = path.join(root, 'u-project');
    const own = path.join(project, '.agents', 'skills', 'team-skill', 'references', 'notes.md');
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, 'mine');
    fs.mkdirSync(home, { recursive: true });
    const env = { HOME: home, AG_PLUGIN_HOME: path.join(home, '.antigravity'), AG_PLUGIN_SKILLS_DIR: path.join(home, 'skills') };

    const nested = runBin(['uninstall', 'team-skill/references', '--json'], { cwd: project, env });
    expect(nested.code).toBe(2);
    expect(JSON.parse(nested.out).invalid).toEqual(['team-skill/references']);
    expect(runBin(['uninstall', '..'], { cwd: project, env }).code).toBe(2);

    // Only the runtime folder exists, not ag-plugin's canonical plugin folder.
    const plain = runBin(['uninstall', 'team-skill', '--json'], { cwd: project, env });
    expect(plain.code).toBe(0);
    expect(JSON.parse(plain.out)).toEqual({ removed: [], notInstalled: ['team-skill'], failed: [] });
    expect(runBin(['uninstall', 'team-skill', '-p'], { cwd: project, env }).code).toBe(0);
    expect(fs.readFileSync(own, 'utf8')).toBe('mine');
  });

  it('in the home directory project scope is refused and everything is user scope', () => {
    const home = path.join(root, 'c-home');
    fs.mkdirSync(home, { recursive: true });
    const env = {
      HOME: home,
      USERPROFILE: home,
      AG_PLUGIN_HOME: path.join(home, '.antigravity'),
      AG_PLUGIN_SKILLS_DIR: path.join(home, '.agents', 'skills')
    };
    const run = (args) => runBin(args, { cwd: home, env });
    const pluginDir = path.join(home, '.antigravity', 'plugins', 'angular');
    const mirrorDir = path.join(home, '.agents', 'skills', 'angular');

    for (const args of [['install', 'angular'], ['install', '-p', 'angular']]) {
      const res = run(args);
      expect(res.code).toBe(2);
      expect(res.err).toMatch(/home directory, so project scope would be your user scope/);
      expect(res.err).toMatch(/Use -g/);
    }
    expect(exists(pluginDir)).toBe(false);

    const installed = run(['install', '-g', 'angular', '--json']);
    expect(installed.code).toBe(0);
    expect(JSON.parse(installed.out)).toMatchObject({ scope: 'user', installed: ['angular'] });
    expect(exists(pluginDir) && exists(mirrorDir)).toBe(true);

    const listed = JSON.parse(run(['list', '--installed', '--json']).out);
    expect(listed.plugins.map(p => [p.id, p.scopes])).toEqual([['angular', ['user']]]);

    const updated = JSON.parse(run(['update', '--json']).out);
    expect(updated).toEqual({ updated: [{ id: 'angular', scope: 'user' }], failed: [], skipped: [] });

    const projectOnly = run(['uninstall', '-p', 'angular']);
    expect(projectOnly.code).toBe(2);
    expect(exists(pluginDir)).toBe(true);

    const removed = run(['uninstall', 'angular', '--json']);
    expect(removed.code).toBe(0);
    expect(JSON.parse(removed.out).removed).toEqual([{ id: 'angular', scope: 'user' }]);
    expect(exists(pluginDir) || exists(mirrorDir)).toBe(false);
  });
});

describe('main()', () => {
  let main;
  beforeAll(() => {
    ({ main } = require('../ag-plugin-v2.js'));
  });

  function capture(isTTY = false) {
    const chunks = [];
    return { isTTY, chunks, write: (s) => { chunks.push(String(s)); return true; }, text: () => chunks.join('') };
  }

  it('is exported and does not start the dashboard on require', () => {
    expect(typeof main).toBe('function');
  });

  it('refuses to launch the dashboard without a TTY', async () => {
    const stderr = capture();
    const code = await main([], { stdin: { isTTY: false }, stdout: { isTTY: true }, stderr, env: {} });
    expect(code).toBe(2);
    expect(stderr.text()).toContain('Usage:');
  });

  it('emits no color codes on a TTY with FORCE_COLOR=0, TERM=dumb or NO_COLOR', async () => {
    const deps = {
      getRegistry: async () => [{ id: 'a', name: 'A', description: 'd', category: 'frontend' }],
      loadCategoriesMeta: () => [{ id: 'frontend', label: 'Frontend', order: 1 }]
    };
    const chalk = require('chalk');
    const saved = [chalk.level, chalk.stderr.level];
    const detectColors = () => { chalk.level = 1; chalk.stderr.level = 1; };
    try {
      for (const env of [{ FORCE_COLOR: '0' }, { FORCE_COLOR: 'false' }, { TERM: 'dumb' }, { NO_COLOR: '1' }]) {
        const stdout = capture(true);
        const stderr = capture(true);
        for (const argv of [['categories'], ['--help'], ['nope']]) {
          detectColors(); // as if chalk had found a color terminal
          await main(argv, { stdout, stderr, env, deps });
        }
        expect(stdout.text(), JSON.stringify(env)).toContain('frontend');
        expect(stdout.text() + stderr.text(), JSON.stringify(env)).not.toMatch(ANSI);
      }
      // chalk's own "no color support" (level 0) is honored on a TTY ...
      chalk.level = 0;
      chalk.stderr.level = 0;
      const plain = capture(true);
      const plainErr = capture(true);
      await main(['categories'], { stdout: plain, stderr: plainErr, env: {}, deps });
      await main(['nope'], { stdout: plain, stderr: plainErr, env: {}, deps });
      expect(plain.text() + plainErr.text()).not.toMatch(ANSI);
      // ... detected support colors a TTY, and FORCE_COLOR=1 even a pipe.
      detectColors();
      const colored = capture(true);
      await main(['categories'], { stdout: colored, stderr: capture(true), env: {}, deps });
      expect(colored.text()).toMatch(ANSI);
      chalk.level = 0;
      const forced = capture(false);
      await main(['categories'], { stdout: forced, stderr: capture(false), env: { FORCE_COLOR: '1' }, deps });
      expect(forced.text()).toMatch(ANSI);
    } finally {
      [chalk.level, chalk.stderr.level] = saved;
    }
  });

  it('delegates commands to the CLI runner with injected deps', async () => {
    const stdout = capture();
    const stderr = capture();
    const code = await main(['categories', '--json'], {
      stdout,
      stderr,
      env: {},
      deps: {
        getRegistry: async () => [{ id: 'a', category: 'frontend' }],
        loadCategoriesMeta: () => [{ id: 'frontend', label: 'Frontend', order: 1 }]
      }
    });
    expect(code).toBe(0);
    expect(JSON.parse(stdout.text())).toEqual({ categories: [{ id: 'frontend', label: 'Frontend', count: 1 }] });
  });
});
