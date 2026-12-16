import { describe, it, expect, afterAll } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { physicalPath, samePath } = require('./paths');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-paths-'));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

// 'junction' makes directory links work without privileges on Windows; the
// type is ignored elsewhere.
function linkDir(target, link) {
  fs.symlinkSync(target, link, 'junction');
}

// A home directory reached through a symlink, like /home -> /var/home on
// Fedora Atomic or /var -> /private/var (TMPDIR) on macOS.
function symlinkedHome(name) {
  const real = path.join(TMP, `${name}-real`);
  const link = path.join(TMP, `${name}-link`);
  fs.mkdirSync(real, { recursive: true });
  linkDir(real, link);
  return { real, link };
}

// SCOPES_COLLIDE is computed at require time: evaluate it in a fresh process.
function scopesCollide({ cwd, env }) {
  const clean = { ...process.env };
  for (const key of ['AG_PLUGIN_HOME', 'AG_PLUGIN_SKILLS_DIR']) delete clean[key];
  const script = `process.stdout.write(JSON.stringify(require(${JSON.stringify(require.resolve('./paths'))}).SCOPES_COLLIDE))`;
  return JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd, env: { ...clean, ...env } }).toString());
}

describe('physicalPath / samePath', () => {
  it('resolves symlinks in the existing part and keeps the missing tail', () => {
    const { real, link } = symlinkedHome('phys');
    const realPhysical = fs.realpathSync(real);
    expect(physicalPath(link)).toBe(realPhysical);
    expect(physicalPath(path.join(link, '.antigravity', 'plugins'))).toBe(path.join(realPhysical, '.antigravity', 'plugins'));
    expect(samePath(path.join(link, 'a', 'b'), path.join(real, 'a', 'b'))).toBe(true);
    expect(samePath(path.join(link, 'a'), path.join(real, 'b'))).toBe(false);
  });

  it('follows a dangling symlink by name only', () => {
    const dangling = path.join(TMP, 'dangling');
    linkDir(path.join(TMP, 'nowhere'), dangling);
    expect(physicalPath(path.join(dangling, 'x'))).toBe(path.join(fs.realpathSync(TMP), 'dangling', 'x'));
  });

  it('compares case-insensitively on Windows only', () => {
    const a = path.join(TMP, 'Missing', 'Plugins');
    const b = path.join(TMP, 'missing', 'plugins');
    expect(samePath(a, b, 'win32')).toBe(true);
    expect(samePath(a, b, 'linux')).toBe(false);
  });
});

describe('SCOPES_COLLIDE', () => {
  it('is true from a symlinked home directory (HOME is the link, cwd is physical)', () => {
    const { link } = symlinkedHome('home');
    // Nothing under the home exists yet: the nearest existing ancestor decides.
    expect(scopesCollide({ cwd: link, env: { HOME: link, USERPROFILE: link } })).toBe(true);
  });

  it('is true when AG_PLUGIN_HOME names the cwd through a symlink', () => {
    const { real, link } = symlinkedHome('aghome');
    fs.mkdirSync(path.join(real, '.antigravity', 'plugins'), { recursive: true });
    const env = {
      HOME: path.join(TMP, 'elsewhere'),
      USERPROFILE: path.join(TMP, 'elsewhere'),
      AG_PLUGIN_HOME: path.join(link, '.antigravity'),
      AG_PLUGIN_SKILLS_DIR: path.join(TMP, 'skills')
    };
    expect(scopesCollide({ cwd: real, env })).toBe(true);
  });

  it('is false in a project directory', () => {
    const { link } = symlinkedHome('home2');
    const project = path.join(TMP, 'project');
    fs.mkdirSync(project, { recursive: true });
    expect(scopesCollide({ cwd: project, env: { HOME: link, USERPROFILE: link } })).toBe(false);
  });
});
