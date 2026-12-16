import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { pathToFileURL } = require('url');
const yaml = require('js-yaml');

// Sandbox BEFORE requiring project modules: paths.js resolves at require time,
// and the real-filesystem tests below install into the 'user' scope.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-installer-'));
process.env.AG_PLUGIN_HOME = path.join(TMP, 'home');
process.env.AG_PLUGIN_SKILLS_DIR = path.join(TMP, 'skills');

const fsExtra = require('fs-extra');
const paths = require('../core/paths');
const git = require('../core/git');
const sources = require('../core/sources');
const installer = require('./installer');
const { safeResolve, installPluginsCore, uninstallPlugin, getInstalledPlugins, runGit } = installer;

afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

const posixOnly = process.platform === 'win32' ? it.skip : it;

describe('installer.js', () => {
  describe('safeResolve', () => {
    it('should resolve a valid relative path within the base directory', () => {
      const baseDir = '/home/user/plugins';
      const targetName = 'my-plugin';
      const resolved = safeResolve(baseDir, targetName);
      expect(resolved).toBe(path.resolve(baseDir, targetName));
    });

    it('should throw an error for path traversal (..)', () => {
      const baseDir = '/home/user/plugins';
      const targetName = '../etc/passwd';
      expect(() => {
        safeResolve(baseDir, targetName);
      }).toThrow(/Security Exception: Path traversal attempt blocked/);
    });

    it('should throw an error for absolute paths', () => {
      const baseDir = '/home/user/plugins';
      const targetName = '/etc/passwd';
      expect(() => {
        safeResolve(baseDir, targetName);
      }).toThrow(/Security Exception: Path traversal attempt blocked/);
    });

    it('should block nested path traversal attempts', () => {
      const baseDir = '/home/user/plugins';
      const targetName = 'plugin/../../etc/passwd';
      expect(() => {
        safeResolve(baseDir, targetName);
      }).toThrow(/Security Exception: Path traversal attempt blocked/);
    });

    it('should throw an error for targetName resolving to base directory itself (.)', () => {
      const baseDir = '/home/user/plugins';
      const targetName = '.';
      expect(() => {
        safeResolve(baseDir, targetName);
      }).toThrow(/Security Exception: Path traversal/);
    });

    it('should throw an error for targetName being empty', () => {
      const baseDir = '/home/user/plugins';
      const targetName = '';
      expect(() => {
        safeResolve(baseDir, targetName);
      }).toThrow(/Security Exception: Path traversal/);
    });

    it('should throw an error for targetName resolving to base directory using folder name tricks', () => {
      const baseDir = '/home/user/plugins';
      const targetName = '../plugins';
      expect(() => {
        safeResolve(baseDir, targetName);
      }).toThrow(/Security Exception: Path traversal/);
    });
  });

  describe('runGit', () => {
    it('treats URL-like arguments as path values, not shell tokens', () => {
      // If runGit used a shell, this would attempt rm. Because we use spawnSync with
      // an argv array, git just sees an unknown subcommand and exits non-zero.
      const malicious = 'https://example.com; rm -rf /tmp/should-not-exist';
      expect(() => runGit(['ls-remote', '--', malicious])).toThrow(/git ls-remote/);
    });

    it('throws a helpful error when git itself fails', () => {
      expect(() => runGit(['this-subcommand-does-not-exist'])).toThrow(/git this-subcommand-does-not-exist/);
    });
  });

});

describe('installer.js (sandboxed filesystem)', () => {
  const GIT_ENV = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com'
  };

  function writeFiles(root, files) {
    for (const [rel, content] of Object.entries(files)) {
      const file = path.join(root, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
  }

  function makeUpstream(name, files) {
    const work = path.join(TMP, 'work', name);
    const bare = path.join(TMP, 'upstream', `${name}.git`);
    const run = (args, cwd) => execFileSync('git', args, { cwd, env: GIT_ENV, stdio: 'pipe' });
    fs.mkdirSync(work, { recursive: true });
    run(['init', '-q', '-b', 'main'], work);
    writeFiles(work, files);
    run(['add', '-A'], work);
    run(['commit', '-q', '-m', 'init'], work);
    fs.mkdirSync(path.dirname(bare), { recursive: true });
    run(['clone', '-q', '--bare', work, bare]);
    return pathToFileURL(bare).href;
  }

  // Pre-populated cache (a .git dir is what marks it as usable).
  const MDC_CACHE = () => paths.getCacheDir('mdc-src');
  const FOLDER_CACHE = () => paths.getCacheDir('folder-src');

  const skillMd = (id) => fs.readFileSync(path.join(paths.GLOBAL_SKILLS_DIR, id, 'SKILL.md'), 'utf8');
  const frontmatter = (text) => yaml.load(text.match(/^---\n([\s\S]*?)\n---\n/)[1]);
  const present = (p) => { try { fs.lstatSync(p); return true; } catch (e) { return false; } };

  beforeAll(() => {
    // Refuse to run anywhere near the real home directory.
    for (const dir of [installer.GLOBAL_PLUGIN_DIR, installer.GLOBAL_SKILLS_DIR, paths.CACHE_SOURCES_DIR]) {
      if (!dir.startsWith(TMP)) throw new Error(`sandbox not applied: ${dir}`);
    }
    writeFiles(MDC_CACHE(), {
      '.git/HEAD': 'ref: refs/heads/main\n',
      'rules/tricky.mdc': "---\ndescription: upstream says hi\nglobs: **/*.ts\nalwaysApply: false\n---\n# Rule body\n\nDo the thing.\n"
    });
    fs.writeFileSync(path.join(TMP, 'secret.txt'), 'top secret');
    fs.symlinkSync(path.join(TMP, 'secret.txt'), path.join(MDC_CACHE(), 'rules', 'evil.mdc'));

    writeFiles(FOLDER_CACHE(), {
      '.git/HEAD': 'ref: refs/heads/main\n',
      'skills/good/SKILL.md': '---\nname: good\n---\nbody',
      'skills/good/assets/a.txt': 'asset',
      'skills/sneaky/SKILL.md': '---\nname: sneaky\n---\nbody'
    });
    fs.symlinkSync(path.join(TMP, 'secret.txt'), path.join(FOLDER_CACHE(), 'skills', 'sneaky', 'key'));
  });

  it('re-exports the install dirs from core/paths and runGit from core/git', () => {
    expect(installer.GLOBAL_PLUGIN_DIR).toBe(paths.GLOBAL_PLUGIN_DIR);
    expect(installer.GLOBAL_SKILLS_DIR).toBe(paths.GLOBAL_SKILLS_DIR);
    expect(installer.LOCAL_PLUGIN_DIR).toBe(paths.LOCAL_PLUGIN_DIR);
    expect(installer.LOCAL_SKILLS_DIR).toBe(paths.LOCAL_SKILLS_DIR);
    expect(runGit).toBe(git.runGit);
  });

  const TRICKY_VALUES = [
    'a: b # c',
    "'single quoted",
    '"double quoted',
    '[bracket start',
    '{brace start',
    '*alias-looking',
    '&anchor-looking',
    '!tag-looking',
    '- dash start',
    '? question',
    '| pipe',
    '> folded',
    '@at %percent `tick',
    'yes',
    'null',
    '123',
    'multi\nline: value\n  indented',
    'trailing space ',
    ''
  ];

  it.each(TRICKY_VALUES)('writes .mdc SKILL.md frontmatter that parses back exactly: %j', async (value) => {
    const registry = [{
      id: 'mdc-src--tricky',
      name: `Name ${value}`,
      description: value,
      repository: 'https://example.com/rules: # repo',
      type: 'skill',
      source: 'mdc-src',
      relativeSkillFile: 'rules/tricky.mdc'
    }];
    const result = await installPluginsCore(['mdc-src--tricky'], registry, 'user');
    expect(result.fail).toEqual([]);

    for (const base of [paths.GLOBAL_SKILLS_DIR, paths.GLOBAL_PLUGIN_DIR]) {
      const text = fs.readFileSync(path.join(base, 'mdc-src--tricky', 'SKILL.md'), 'utf8');
      expect(frontmatter(text)).toEqual({
        name: `Name ${value}`,
        description: value,
        upstream: 'https://example.com/rules: # repo'
      });
    }
  });

  it('installs a single-file skill: SKILL.md body without the Cursor frontmatter, .mdc copied verbatim', async () => {
    const registry = [{ id: 'mdc-src--tricky', name: 'Tricky', description: 'd', source: 'mdc-src', relativeSkillFile: 'rules/tricky.mdc' }];
    const result = await installPluginsCore(['mdc-src--tricky'], registry, 'user');
    expect(result).toEqual({ success: ['Tricky'], fail: [], installedIds: ['mdc-src--tricky'], failedIds: [] });

    const text = skillMd('mdc-src--tricky');
    expect(frontmatter(text)).toEqual({ name: 'Tricky', description: 'd' });
    expect(text.endsWith('---\n\n# Rule body\n\nDo the thing.\n')).toBe(true);
    expect(text).not.toContain('globs');
    expect(fs.readFileSync(path.join(paths.GLOBAL_PLUGIN_DIR, 'mdc-src--tricky', 'tricky.mdc'), 'utf8'))
      .toBe(fs.readFileSync(path.join(MDC_CACHE(), 'rules', 'tricky.mdc'), 'utf8'));
  });

  it('reports unknown ids and keeps installing the rest', async () => {
    const registry = [
      { id: 'folder-src--skills--good', name: 'Good', source: 'folder-src', relativeSkillDir: 'skills/good' }
    ];
    const result = await installPluginsCore(['nope', 'folder-src--skills--good', 'nope', 'folder-src--skills--good'], registry, 'user');
    expect(result).toEqual({
      success: ['Good'],
      fail: ['nope: Unknown plugin id'],
      installedIds: ['folder-src--skills--good'],
      failedIds: ['nope']
    });
    expect(fs.readFileSync(path.join(paths.GLOBAL_PLUGIN_DIR, 'folder-src--skills--good', 'assets', 'a.txt'), 'utf8')).toBe('asset');
    expect(fs.existsSync(path.join(paths.GLOBAL_SKILLS_DIR, 'folder-src--skills--good', 'SKILL.md'))).toBe(true);
    expect(await installPluginsCore([], registry, 'user')).toEqual({ success: [], fail: [], installedIds: [], failedIds: [] });
  });

  it('refuses symlinks from remote sources and leaves nothing half-installed', async () => {
    const registry = [
      { id: 'folder-src--skills--sneaky', name: 'Sneaky', source: 'folder-src', relativeSkillDir: 'skills/sneaky' },
      { id: 'mdc-src--evil', name: 'Evil', source: 'mdc-src', relativeSkillFile: 'rules/evil.mdc' }
    ];
    const result = await installPluginsCore(['folder-src--skills--sneaky', 'mdc-src--evil'], registry, 'user');
    expect(result.installedIds).toEqual([]);
    expect(result.fail[0]).toMatch(/^Sneaky: Refusing to copy symlink from remote source: key$/);
    expect(result.fail[1]).toMatch(/^Evil: Refusing to install non-regular file/);
    for (const id of ['folder-src--skills--sneaky', 'mdc-src--evil']) {
      expect(present(path.join(paths.GLOBAL_SKILLS_DIR, id))).toBe(false);
      expect(present(path.join(paths.GLOBAL_PLUGIN_DIR, id))).toBe(false);
    }
  });

  it('blocks path traversal from registry entries', async () => {
    const registry = [
      { id: 'folder-src--escape', name: 'Escape', source: 'folder-src', relativeSkillDir: '../../../..' },
      { id: '../outside', name: 'Outside', source: 'local' },
      { id: 'nested/id', name: 'Nested', source: 'folder-src', relativeSkillDir: 'skills/good' }
    ];
    const result = await installPluginsCore(['folder-src--escape', '../outside', 'nested/id'], registry, 'user');
    expect(result.failedIds).toEqual(['folder-src--escape', '../outside', 'nested/id']);
    expect(result.fail[0]).toMatch(/Path traversal attempt blocked/);
    expect(result.fail[1]).toMatch(/^Outside: Invalid plugin id '..\/outside'/);
    expect(result.fail[2]).toMatch(/^Nested: Invalid plugin id 'nested\/id'/);
    expect(present(path.join(paths.GLOBAL_PLUGIN_DIR, 'nested'))).toBe(false);
  });

  it('clones a missing source cache atomically before installing', async () => {
    const url = makeUpstream('remote-a', { 'skills/r/SKILL.md': '---\nname: r\n---\nremote body' });
    const badUrl = pathToFileURL(path.join(TMP, 'missing.git')).href;
    const registry = [
      { id: 'remote-a--skills--r', name: 'R', repository: url, source: 'remote-a', relativeSkillDir: 'skills/r' },
      { id: 'remote-bad--x', name: 'X', repository: badUrl, source: 'remote-bad', relativeSkillDir: 'x' },
      { id: 'remote-bad--y', name: 'Y', repository: badUrl, source: 'remote-bad', relativeSkillDir: 'y' }
    ];
    const result = await installPluginsCore(registry.map(p => p.id), registry, 'user');
    expect(result.installedIds).toEqual(['remote-a--skills--r']);
    expect(result.failedIds).toEqual(['remote-bad--x', 'remote-bad--y']);
    expect(result.fail[0]).toMatch(/^X: Failed to clone source 'remote-bad' from .*: git clone exited with code/);
    expect(fs.readFileSync(path.join(paths.GLOBAL_SKILLS_DIR, 'remote-a--skills--r', 'SKILL.md'), 'utf8')).toContain('remote body');
    expect(fs.existsSync(path.join(paths.getCacheDir('remote-a'), '.git'))).toBe(true);
    expect(fs.existsSync(paths.getCacheDir('remote-bad'))).toBe(false);
    expect(fs.readdirSync(paths.CACHE_SOURCES_DIR).filter(n => n.includes('.tmp-'))).toEqual([]);
  });

  it('installs bundled local plugins', async () => {
    const id = fs.readdirSync(paths.LOCAL_PLUGINS_SRC_DIR).find(n => fs.existsSync(path.join(paths.LOCAL_PLUGINS_SRC_DIR, n, 'SKILL.md')));
    const result = await installPluginsCore([id], [{ id, name: id, source: 'local' }], 'user');
    expect(result.installedIds).toEqual([id]);
    expect(skillMd(id)).toBe(fs.readFileSync(path.join(paths.LOCAL_PLUGINS_SRC_DIR, id, 'SKILL.md'), 'utf8'));
  });

  it('uninstallPlugin resolves true when something was removed, false otherwise', async () => {
    const registry = [{ id: 'folder-src--skills--good', name: 'Good', source: 'folder-src', relativeSkillDir: 'skills/good' }];
    await installPluginsCore(['folder-src--skills--good'], registry, 'user');
    expect((await getInstalledPlugins()).global).toContain('folder-src--skills--good');

    expect(await uninstallPlugin('folder-src--skills--good', 'user')).toBe(true);
    expect(present(path.join(paths.GLOBAL_PLUGIN_DIR, 'folder-src--skills--good'))).toBe(false);
    expect(present(path.join(paths.GLOBAL_SKILLS_DIR, 'folder-src--skills--good'))).toBe(false);
    expect((await getInstalledPlugins()).global).not.toContain('folder-src--skills--good');
    expect(await uninstallPlugin('folder-src--skills--good', 'user')).toBe(false);
  });

  it('uninstallPlugin leaves runtime-dir folders it never installed alone', async () => {
    // Another tool's skill, and a stray link, in the shared runtime dir.
    writeFiles(path.join(paths.GLOBAL_SKILLS_DIR, 'team-skill'), {
      'SKILL.md': 'theirs',
      'references/r.md': 'theirs too'
    });
    fs.symlinkSync(path.join(TMP, 'nowhere'), path.join(paths.GLOBAL_SKILLS_DIR, 'dangling'));
    expect(await uninstallPlugin('team-skill', 'user')).toBe(false);
    expect(await uninstallPlugin('dangling', 'user')).toBe(false);
    expect(fs.readFileSync(path.join(paths.GLOBAL_SKILLS_DIR, 'team-skill', 'SKILL.md'), 'utf8')).toBe('theirs');
    expect(present(path.join(paths.GLOBAL_SKILLS_DIR, 'dangling'))).toBe(true);
  });

  it('uninstallPlugin refuses ids that are not a single folder name', async () => {
    fs.mkdirSync(path.join(paths.GLOBAL_PLUGIN_DIR, 'team-skill', 'references'), { recursive: true });
    for (const id of ['team-skill/references', 'team-skill\\references', '..', '.', '', '../escape', '/abs', undefined]) {
      await expect(uninstallPlugin(id, 'user')).rejects.toThrow(/Invalid plugin id/);
    }
    expect(present(path.join(paths.GLOBAL_PLUGIN_DIR, 'team-skill', 'references'))).toBe(true);
    expect(present(path.join(paths.GLOBAL_SKILLS_DIR, 'team-skill', 'references'))).toBe(true);
    fs.rmSync(path.join(paths.GLOBAL_PLUGIN_DIR, 'team-skill'), { recursive: true });
  });

  it('replaces a pre-existing symlink at a target without following it', async () => {
    const outside = path.join(TMP, 'outside-target');
    writeFiles(outside, { 'precious.txt': 'keep me' });
    fs.mkdirSync(paths.GLOBAL_SKILLS_DIR, { recursive: true });
    const id = 'folder-src--skills--good';
    fs.rmSync(path.join(paths.GLOBAL_SKILLS_DIR, id), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(paths.GLOBAL_SKILLS_DIR, id));
    const registry = [{ id, name: 'Good', source: 'folder-src', relativeSkillDir: 'skills/good' }];
    expect((await installPluginsCore([id], registry, 'user')).installedIds).toEqual([id]);
    expect(fs.lstatSync(path.join(paths.GLOBAL_SKILLS_DIR, id)).isDirectory()).toBe(true);
    expect(fs.readdirSync(outside)).toEqual(['precious.txt']);
    expect(fs.readFileSync(path.join(outside, 'precious.txt'), 'utf8')).toBe('keep me');
  });
});

describe('installer.js (transactional installs)', () => {
  const present = (p) => { try { fs.lstatSync(p); return true; } catch (e) { return false; } };
  const leftovers = () => [paths.GLOBAL_SKILLS_DIR, paths.GLOBAL_PLUGIN_DIR]
    .flatMap(dir => (fs.existsSync(dir) ? fs.readdirSync(dir) : []))
    .filter(n => n.includes('.ag-staging-') || n.includes('.ag-old-'));
  const CACHE = () => paths.getCacheDir('tx-src');
  const ID = 'tx-src--skills--s';
  const REGISTRY = [{ id: ID, name: 'S', source: 'tx-src', relativeSkillDir: 'skills/s' }];
  const installed = (base) => fs.readFileSync(path.join(base, ID, 'SKILL.md'), 'utf8');

  function writeFiles(root, files) {
    for (const [rel, content] of Object.entries(files)) {
      const file = path.join(root, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
  }

  beforeAll(async () => {
    writeFiles(CACHE(), { '.git/HEAD': 'ref: refs/heads/main\n', 'skills/s/SKILL.md': 'v1', 'skills/s/a/b.txt': 'b' });
    const result = await installPluginsCore([ID], REGISTRY, 'user');
    expect(result.installedIds).toEqual([ID]);
  });

  it('keeps the previous install when a reinstall is refused', async () => {
    fs.writeFileSync(path.join(CACHE(), 'skills', 's', 'SKILL.md'), 'v2');
    fs.writeFileSync(path.join(TMP, 'secret2.txt'), 'secret');
    const link = path.join(CACHE(), 'skills', 's', 'a', 'z-link');
    fs.symlinkSync(path.join(TMP, 'secret2.txt'), link);
    const copySpy = vi.spyOn(fsExtra, 'copy');
    try {
      const result = await installPluginsCore([ID], REGISTRY, 'user');
      expect(result.fail).toEqual(['S: Refusing to copy symlink from remote source: a/z-link']);
      expect(copySpy).not.toHaveBeenCalled(); // refused by the pre-scan, before any copy
    } finally {
      fs.unlinkSync(link);
    }
    expect(installed(paths.GLOBAL_SKILLS_DIR)).toBe('v1');
    expect(installed(paths.GLOBAL_PLUGIN_DIR)).toBe('v1');
    expect(leftovers()).toEqual([]);
  });

  it('keeps the previous install when copying the second target fails', async () => {
    fs.writeFileSync(path.join(CACHE(), 'skills', 's', 'SKILL.md'), 'v3');
    const realCopy = fsExtra.copy;
    let calls = 0;
    vi.spyOn(fsExtra, 'copy').mockImplementation(async (src, dest, opts) => {
      if (++calls === 2) {
        await realCopy(src, dest, opts); // leave a full partial behind...
        throw new Error('ENOSPC: simulated');
      }
      return realCopy(src, dest, opts);
    });
    const result = await installPluginsCore([ID], REGISTRY, 'user');
    expect(result.fail).toEqual(['S: ENOSPC: simulated']);
    expect(installed(paths.GLOBAL_SKILLS_DIR)).toBe('v1');
    expect(installed(paths.GLOBAL_PLUGIN_DIR)).toBe('v1');
    expect(leftovers()).toEqual([]);
  });

  it('rolls back the first target when the second swap fails', async () => {
    const realRename = fsExtra.rename;
    const pluginTarget = path.join(paths.GLOBAL_PLUGIN_DIR, ID);
    vi.spyOn(fsExtra, 'rename').mockImplementation(async (from, to) => {
      if (to === pluginTarget && String(from).includes('.ag-staging-')) {
        throw Object.assign(new Error('EIO: simulated rename'), { code: 'EIO' });
      }
      return realRename(from, to);
    });
    const result = await installPluginsCore([ID], REGISTRY, 'user');
    expect(result.fail).toEqual(['S: EIO: simulated rename']);
    expect(installed(paths.GLOBAL_SKILLS_DIR)).toBe('v1');
    expect(installed(paths.GLOBAL_PLUGIN_DIR)).toBe('v1');
    expect(leftovers()).toEqual([]);
  });

  it('a successful reinstall replaces both targets and leaves nothing behind', async () => {
    fs.writeFileSync(path.join(CACHE(), 'skills', 's', 'SKILL.md'), 'v4');
    fs.rmSync(path.join(CACHE(), 'skills', 's', 'a'), { recursive: true });
    expect((await installPluginsCore([ID], REGISTRY, 'user')).installedIds).toEqual([ID]);
    for (const base of [paths.GLOBAL_SKILLS_DIR, paths.GLOBAL_PLUGIN_DIR]) {
      expect(installed(base)).toBe('v4');
      expect(present(path.join(base, ID, 'a'))).toBe(false);
    }
    expect(leftovers()).toEqual([]);
  });

  it('refuses a symlink deep in a fresh install and writes no files at all', async () => {
    const files = {};
    for (let i = 0; i < 40; i++) files[`skills/big/d${i}/f.txt`] = `file ${i}`;
    writeFiles(CACHE(), { 'skills/big/SKILL.md': 'big', ...files });
    fs.symlinkSync('/etc', path.join(CACHE(), 'skills', 'big', 'd39', 'etc'));
    const registry = [{ id: 'tx-src--big', name: 'Big', source: 'tx-src', relativeSkillDir: 'skills/big' }];
    const result = await installPluginsCore(['tx-src--big'], registry, 'user');
    expect(result.fail).toEqual(['Big: Refusing to copy symlink from remote source: d39/etc']);
    expect(present(path.join(paths.GLOBAL_SKILLS_DIR, 'tx-src--big'))).toBe(false);
    expect(present(path.join(paths.GLOBAL_PLUGIN_DIR, 'tx-src--big'))).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  posixOnly('refuses special files (FIFOs) in a skill', async () => {
    writeFiles(CACHE(), { 'skills/fifo/SKILL.md': 'fifo' });
    execFileSync('mkfifo', [path.join(CACHE(), 'skills', 'fifo', 'pipe')]);
    const registry = [{ id: 'tx-src--fifo', name: 'Fifo', source: 'tx-src', relativeSkillDir: 'skills/fifo' }];
    const result = await installPluginsCore(['tx-src--fifo'], registry, 'user');
    expect(result.fail).toEqual(['Fifo: Refusing to copy special file from remote source: pipe']);
    expect(present(path.join(paths.GLOBAL_PLUGIN_DIR, 'tx-src--fifo'))).toBe(false);
  });

  it('sweeps staging dirs of dead processes and hides them from getInstalledPlugins', async () => {
    const stale = path.join(paths.GLOBAL_PLUGIN_DIR, `.${ID}.ag-staging-2147483646-deadbeef`);
    fs.mkdirSync(stale, { recursive: true });
    expect((await getInstalledPlugins()).global).not.toContain(path.basename(stale));
    await installPluginsCore([ID], REGISTRY, 'user');
    expect(present(stale)).toBe(false);
  });

  it('refuses symlinked parent directories that escape the source cache', async () => {
    const secretDir = path.join(TMP, 'secret-dir');
    writeFiles(secretDir, { 'gh/SKILL.md': 'stolen', 'gh/hosts.yml': 'oauth_token: x', 'r.mdc': 'stolen rule' });
    fs.symlinkSync(secretDir, path.join(CACHE(), 'link'));
    const registry = [
      { id: 'tx-src--link--gh', name: 'Gh', source: 'tx-src', relativeSkillDir: 'link/gh' },
      { id: 'tx-src--link--r', name: 'R', source: 'tx-src', relativeSkillFile: 'link/r.mdc' }
    ];
    const result = await installPluginsCore(registry.map(p => p.id), registry, 'user');
    expect(result.installedIds).toEqual([]);
    expect(result.fail[0]).toMatch(/^Gh: Security Exception: 'link\/gh' resolves outside .* through a symlink$/);
    expect(result.fail[1]).toMatch(/^R: Security Exception: 'link\/r.mdc' resolves outside/);
    for (const p of registry) {
      expect(present(path.join(paths.GLOBAL_SKILLS_DIR, p.id))).toBe(false);
      expect(present(path.join(paths.GLOBAL_PLUGIN_DIR, p.id))).toBe(false);
    }
  });

  it('still installs from a cache whose own directory is a symlink', async () => {
    const elsewhere = path.join(TMP, 'moved-cache');
    writeFiles(elsewhere, { '.git/HEAD': 'ref: refs/heads/main\n', 'skills/m/SKILL.md': 'moved' });
    fs.symlinkSync(elsewhere, paths.getCacheDir('moved-src'));
    const registry = [{ id: 'moved-src--skills--m', name: 'M', source: 'moved-src', relativeSkillDir: 'skills/m' }];
    expect((await installPluginsCore(['moved-src--skills--m'], registry, 'user')).fail).toEqual([]);
    expect(fs.readFileSync(path.join(paths.GLOBAL_PLUGIN_DIR, 'moved-src--skills--m', 'SKILL.md'), 'utf8')).toBe('moved');
  });
});

describe('installer.js (stale source caches)', () => {
  const GIT_ENV = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com'
  };
  const run = (args, cwd) => execFileSync('git', args, { cwd, env: GIT_ENV, stdio: 'pipe' });

  it('updates a populated cache once when a skill moved upstream, then retries', async () => {
    const work = path.join(TMP, 'work', 'moving');
    const bare = path.join(TMP, 'upstream', 'moving.git');
    fs.mkdirSync(path.join(work, 'old', 'skill'), { recursive: true });
    fs.writeFileSync(path.join(work, 'old', 'skill', 'SKILL.md'), 'before the move');
    run(['init', '-q', '-b', 'main'], work);
    run(['add', '-A'], work);
    run(['commit', '-q', '-m', 'init'], work);
    run(['clone', '-q', '--bare', work, bare]);
    run(['remote', 'add', 'origin', bare], work);
    const url = pathToFileURL(bare).href;
    await sources.ensureSourceCache({ id: 'moving', url });

    // Upstream moves the skill; the registry (rebuilt elsewhere) points at the new path.
    fs.mkdirSync(path.join(work, 'skills'), { recursive: true });
    run(['mv', 'old/skill', 'skills/skill'], work);
    run(['commit', '-q', '-m', 'move'], work);
    run(['push', '-q', 'origin', 'main'], work);

    const registry = [
      { id: 'moving--skills--skill', name: 'Moved', repository: url, source: 'moving', relativeSkillDir: 'skills/skill' },
      { id: 'moving--gone', name: 'Gone', repository: url, source: 'moving', relativeSkillDir: 'skills/gone' },
      { id: 'moving--gone-too', name: 'GoneToo', repository: url, source: 'moving', relativeSkillFile: 'rules/gone.mdc' }
    ];
    const calls = [];
    const real = git.runGitAsync;
    vi.spyOn(git, 'runGitAsync').mockImplementation((args, opts) => {
      calls.push(args[0]);
      return real(args, opts);
    });
    const result = await installPluginsCore(registry.map(p => p.id), registry, 'user');
    expect(result.installedIds).toEqual(['moving--skills--skill']);
    expect(fs.readFileSync(path.join(paths.GLOBAL_PLUGIN_DIR, 'moving--skills--skill', 'SKILL.md'), 'utf8')).toBe('before the move');
    expect(calls.filter(c => c === 'fetch')).toHaveLength(1); // one refresh per source
    expect(result.fail[0]).toMatch(/^Gone: Source plugin directory does not exist at .* for 'moving--gone'\. .*run 'ag-plugin sync'/);
    expect(result.fail[1]).toMatch(/^GoneToo: Source plugin file does not exist at .*run 'ag-plugin sync'/);
  });

  it('mentions a failed refresh in the error', async () => {
    const cache = paths.getCacheDir('offline-src');
    fs.mkdirSync(path.join(cache, '.git'), { recursive: true });
    const registry = [{ id: 'offline-src--x', name: 'X', repository: 'ext::nope', source: 'offline-src', relativeSkillDir: 'x' }];
    const result = await installPluginsCore(['offline-src--x'], registry, 'user');
    expect(result.fail[0]).toMatch(/\(updating source 'offline-src' failed: Invalid URL .*\)\. .*run 'ag-plugin sync'/);
  });
});

describe('getInstalledPlugins when the scopes collide', () => {
  it('reports everything as global when run from the home directory', () => {
    const home = path.join(TMP, 'collide-home');
    const agHome = path.join(home, '.antigravity');
    for (const id of ['one', 'two']) fs.mkdirSync(path.join(agHome, 'plugins', id), { recursive: true });
    const script = `
      const installer = require(${JSON.stringify(require.resolve('./installer'))});
      const { SCOPES_COLLIDE } = require(${JSON.stringify(require.resolve('../core/paths'))});
      installer.getInstalledPlugins().then(r => process.stdout.write(JSON.stringify({ SCOPES_COLLIDE, ...r })));
    `;
    const env = { ...process.env, AG_PLUGIN_HOME: agHome, AG_PLUGIN_SKILLS_DIR: path.join(home, 'skills') };
    const out = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: home, env }).toString());
    expect(out.SCOPES_COLLIDE).toBe(true);
    expect(out.global.sort()).toEqual(['one', 'two']);
    expect(out.all.sort()).toEqual(['one', 'two']);
    expect(out.local).toEqual([]);
  });
});
