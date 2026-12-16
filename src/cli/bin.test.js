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

function runBin(args, { env = {} } = {}) {
  const res = spawnSync(process.execPath, [BIN, ...args], {
    cwd: workDir,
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
