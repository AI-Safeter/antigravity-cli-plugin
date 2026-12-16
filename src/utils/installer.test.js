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
    const id = 'folder-src--skills--good';
    const registry = [{ id, name: 'Good', source: 'folder-src', relativeSkillDir: 'skills/good' }];
    // Installed by ag-plugin (marker present), then the runtime copy became a link.
    expect((await installPluginsCore([id], registry, 'user')).installedIds).toEqual([id]);
    fs.rmSync(path.join(paths.GLOBAL_SKILLS_DIR, id), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(paths.GLOBAL_SKILLS_DIR, id));
    expect((await installPluginsCore([id], registry, 'user')).installedIds).toEqual([id]);
    expect(fs.lstatSync(path.join(paths.GLOBAL_SKILLS_DIR, id)).isDirectory()).toBe(true);
    expect(fs.readdirSync(outside)).toEqual(['precious.txt']);
    expect(fs.readFileSync(path.join(outside, 'precious.txt'), 'utf8')).toBe('keep me');
  });

  it("never replaces a runtime folder ag-plugin did not install", async () => {
    const id = 'folder-src--skills--good';
    const registry = [{ id, name: 'Good', source: 'folder-src', relativeSkillDir: 'skills/good' }];
    await uninstallPlugin(id, 'user');
    const own = path.join(paths.GLOBAL_SKILLS_DIR, id);
    writeFiles(own, { 'NOTES.md': 'my own notes', 'SKILL.md': 'my own skill' });
    const result = await installPluginsCore([id], registry, 'user');
    expect(result).toEqual({
      success: [],
      fail: [`Good: ${own} exists but was not installed by ag-plugin; move or remove it first`],
      installedIds: [],
      failedIds: [id]
    });
    expect(fs.readdirSync(own).sort()).toEqual(['NOTES.md', 'SKILL.md']);
    expect(fs.readFileSync(path.join(own, 'NOTES.md'), 'utf8')).toBe('my own notes');
    expect(present(path.join(paths.GLOBAL_PLUGIN_DIR, id))).toBe(false);
    for (const dir of [paths.GLOBAL_SKILLS_DIR, paths.GLOBAL_PLUGIN_DIR]) {
      expect(fs.readdirSync(dir).filter(n => n.includes('.ag-'))).toEqual([]);
    }

    // The same for a symlink of the user's (not followed, not replaced).
    fs.rmSync(own, { recursive: true });
    const theirs = path.join(TMP, 'their-skill');
    writeFiles(theirs, { 'SKILL.md': 'linked skill' });
    fs.symlinkSync(theirs, own);
    expect((await installPluginsCore([id], registry, 'user')).failedIds).toEqual([id]);
    expect(fs.lstatSync(own).isSymbolicLink()).toBe(true);
    fs.unlinkSync(own);

    // Once moved away, the install goes through.
    expect((await installPluginsCore([id], registry, 'user')).installedIds).toEqual([id]);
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

  it.each(['plugin', 'skill'])('rolls back when the %s target swap fails', async (which) => {
    fs.writeFileSync(path.join(CACHE(), 'skills', 's', 'SKILL.md'), 'v3');
    const realRename = fsExtra.rename;
    const failing = path.join(which === 'plugin' ? paths.GLOBAL_PLUGIN_DIR : paths.GLOBAL_SKILLS_DIR, ID);
    vi.spyOn(fsExtra, 'rename').mockImplementation(async (from, to) => {
      if (to === failing && String(from).includes('.ag-staging-')) {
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

  it('swaps the canonical marker in before the runtime copy', async () => {
    const realRename = fsExtra.rename;
    const order = [];
    vi.spyOn(fsExtra, 'rename').mockImplementation(async (from, to) => {
      if (String(from).includes('.ag-staging-')) order.push(path.dirname(to));
      return realRename(from, to);
    });
    expect((await installPluginsCore([ID], REGISTRY, 'user')).installedIds).toEqual([ID]);
    expect(order).toEqual([paths.GLOBAL_PLUGIN_DIR, paths.GLOBAL_SKILLS_DIR]);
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

  it('restores an install a dead process set aside instead of deleting it', async () => {
    // Crash between the two renames of a swap: the marker of another plugin
    // was moved aside and its new copy never renamed in.
    const other = 'tx-src--kept';
    const target = path.join(paths.GLOBAL_PLUGIN_DIR, other);
    const newer = path.join(paths.GLOBAL_PLUGIN_DIR, `.${other}.ag-old-2147483646-0000000b`);
    const older = path.join(paths.GLOBAL_PLUGIN_DIR, `.${other}.ag-old-2147483645-0000000a`);
    writeFiles(newer, { 'SKILL.md': 'set aside' });
    writeFiles(older, { 'SKILL.md': 'older copy' });
    const past = new Date(Date.now() - 60000);
    fs.utimesSync(older, past, past);
    writeFiles(path.join(paths.GLOBAL_SKILLS_DIR, other), { 'SKILL.md': 'set aside' });
    // A dead aside whose target exists is just garbage.
    const garbage = path.join(paths.GLOBAL_SKILLS_DIR, `.${ID}.ag-old-2147483646-0000000c`);
    writeFiles(garbage, { 'SKILL.md': 'stale' });

    expect((await installPluginsCore([ID], REGISTRY, 'user')).installedIds).toEqual([ID]);
    expect(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8')).toBe('set aside');
    expect((await getInstalledPlugins()).global).toContain(other);
    expect(leftovers()).toEqual([]);
    expect(installed(paths.GLOBAL_SKILLS_DIR)).not.toBe('stale');
    // ...and the plugin is a normal install again (reinstall/uninstall work).
    expect(await uninstallPlugin(other, 'user')).toBe(true);
    expect(present(path.join(paths.GLOBAL_SKILLS_DIR, other))).toBe(false);
  });

  it('does not resurrect the runtime copy of a plugin uninstalled since', async () => {
    const gone = 'tx-src--gone';
    const aside = path.join(paths.GLOBAL_SKILLS_DIR, `.${gone}.ag-old-2147483646-0000000e`);
    writeFiles(aside, { 'SKILL.md': 'orphan' });
    await installPluginsCore([ID], REGISTRY, 'user');
    expect(present(aside)).toBe(false);
    expect(present(path.join(paths.GLOBAL_SKILLS_DIR, gone))).toBe(false);
  });

  it('leaves the set-aside copies of live processes alone', async () => {
    const other = 'tx-src--live';
    const aside = path.join(paths.GLOBAL_PLUGIN_DIR, `.${other}.ag-old-${process.pid}-0000000d`);
    writeFiles(aside, { 'SKILL.md': 'in flight' });
    await installPluginsCore([ID], REGISTRY, 'user');
    expect(present(aside)).toBe(true);
    expect(present(path.join(paths.GLOBAL_PLUGIN_DIR, other))).toBe(false);
    fs.rmSync(aside, { recursive: true });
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

describe('installer.js (same id installed by two processes at once)', () => {
  const present = (p) => { try { fs.lstatSync(p); return true; } catch (e) { return false; } };
  const ID = 'race-src--skills--r';
  const REGISTRY = [{ id: ID, name: 'R', source: 'race-src', relativeSkillDir: 'skills/r' }];
  const CACHE = () => paths.getCacheDir('race-src');
  const targets = () => [path.join(paths.GLOBAL_PLUGIN_DIR, ID), path.join(paths.GLOBAL_SKILLS_DIR, ID)];
  const read = (dir) => fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
  const transients = () => [paths.GLOBAL_SKILLS_DIR, paths.GLOBAL_PLUGIN_DIR]
    .flatMap(dir => (fs.existsSync(dir) ? fs.readdirSync(dir) : []))
    .filter(n => n.startsWith(`.${ID}.`));
  // What the other process leaves at a target: a complete install.
  const competitorCopy = (target) => {
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'SKILL.md'), 'theirs');
  };

  beforeAll(() => {
    fs.mkdirSync(path.join(CACHE(), '.git'), { recursive: true });
    fs.mkdirSync(path.join(CACHE(), 'skills', 'r'), { recursive: true });
    fs.writeFileSync(path.join(CACHE(), 'skills', 'r', 'SKILL.md'), 'ours');
  });

  afterEach(() => {
    for (const t of targets()) fs.rmSync(t, { recursive: true, force: true });
    for (const dir of [paths.GLOBAL_SKILLS_DIR, paths.GLOBAL_PLUGIN_DIR]) {
      for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
        if (name.startsWith(`.${ID}.`) || name.startsWith('competitor-')) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      }
    }
  });

  it('a target that vanishes before it is set aside is not an error', async () => {
    await installPluginsCore([ID], REGISTRY, 'user');
    const realRename = fsExtra.rename;
    vi.spyOn(fsExtra, 'rename').mockImplementation(async (from, to) => {
      if (targets().includes(from) && String(to).includes('.ag-old-')) {
        // The other process sets it aside first.
        await realRename(from, path.join(path.dirname(from), `competitor-${path.basename(from)}`));
      }
      return realRename(from, to);
    });
    const result = await installPluginsCore([ID], REGISTRY, 'user');
    expect(result.fail).toEqual([]);
    expect(result.installedIds).toEqual([ID]);
    for (const t of targets()) expect(read(t)).toBe('ours');
    expect(transients()).toEqual([]);
  });

  it('a target that reappears before the rename in is set aside once more', async () => {
    const realRename = fsExtra.rename;
    const raced = new Set();
    vi.spyOn(fsExtra, 'rename').mockImplementation(async (from, to) => {
      if (targets().includes(to) && String(from).includes('.ag-staging-') && !raced.has(to)) {
        raced.add(to);
        competitorCopy(to); // the other process renamed its copy in first
      }
      return realRename(from, to);
    });
    const result = await installPluginsCore([ID], REGISTRY, 'user');
    expect(result).toMatchObject({ fail: [], installedIds: [ID] });
    expect(raced.size).toBe(2);
    for (const t of targets()) expect(read(t)).toBe('ours');
    expect(transients()).toEqual([]);
  });

  it("keeps the other process's complete copy when it keeps winning", async () => {
    const realRename = fsExtra.rename;
    vi.spyOn(fsExtra, 'rename').mockImplementation(async (from, to) => {
      if (targets().includes(to) && String(from).includes('.ag-staging-') && !present(to)) competitorCopy(to);
      return realRename(from, to);
    });
    const result = await installPluginsCore([ID], REGISTRY, 'user');
    expect(result).toMatchObject({ fail: [], installedIds: [ID] });
    for (const t of targets()) expect(read(t)).toBe('theirs');
    expect(transients()).toEqual([]);
  });

  it('an incomplete target that keeps reappearing is an error, and nothing is lost', async () => {
    await installPluginsCore([ID], REGISTRY, 'user');
    fs.writeFileSync(path.join(CACHE(), 'skills', 'r', 'SKILL.md'), 'ours v2');
    const realRename = fsExtra.rename;
    const [pluginTarget] = targets();
    vi.spyOn(fsExtra, 'rename').mockImplementation(async (from, to) => {
      if (to === pluginTarget && String(from).includes('.ag-staging-') && !present(to)) {
        fs.writeFileSync(to, 'not a directory');
      }
      return realRename(from, to);
    });
    try {
      const result = await installPluginsCore([ID], REGISTRY, 'user');
      expect(result.failedIds).toEqual([ID]);
    } finally {
      vi.restoreAllMocks();
      fs.writeFileSync(path.join(CACHE(), 'skills', 'r', 'SKILL.md'), 'ours');
    }
    expect(fs.lstatSync(pluginTarget).isFile()).toBe(true); // theirs, left alone
    expect(read(targets()[1])).toBe('ours'); // runtime copy untouched
    expect(transients()).toEqual([]);
  });

  it('a reinstall in progress elsewhere is not mistaken for a hand-made folder', async () => {
    await installPluginsCore([ID], REGISTRY, 'user');
    // Another (live) process has just set the marker aside.
    const [pluginTarget] = targets();
    const aside = path.join(paths.GLOBAL_PLUGIN_DIR, `.${ID}.ag-old-${process.pid}-0000abcd`);
    fs.renameSync(pluginTarget, aside);
    const result = await installPluginsCore([ID], REGISTRY, 'user');
    expect(result).toMatchObject({ fail: [], installedIds: [ID] });
    expect(present(aside)).toBe(true); // a live process's aside is not ours to touch
  });

  posixOnly('two processes installing the same id concurrently both succeed', async () => {
    const script = `
      const { installPluginsCore } = require(${JSON.stringify(require.resolve('./installer'))});
      const registry = ${JSON.stringify(REGISTRY)};
      (async () => {
        const failures = [];
        for (let i = 0; i < 40; i++) {
          const r = await installPluginsCore([${JSON.stringify(ID)}], registry, 'user');
          failures.push(...r.fail);
        }
        process.stdout.write(JSON.stringify(failures));
      })();
    `;
    const env = { ...process.env, AG_PLUGIN_HOME: paths.AG_HOME, AG_PLUGIN_SKILLS_DIR: paths.GLOBAL_SKILLS_DIR };
    const { spawn } = require('child_process');
    const run = () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script], { cwd: TMP, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', reject);
      child.on('close', code => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err || `exit ${code}`))));
    });
    const results = await Promise.all([run(), run(), run()]);
    expect(results).toEqual([[], [], []]);
    for (const t of targets()) expect(read(t)).toBe('ours');
    expect(transients()).toEqual([]);
  }, 30000);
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

  it('also does so from a home directory reached through a symlink', () => {
    const real = path.join(TMP, 'collide-real-home');
    const link = path.join(TMP, 'collide-link-home');
    fs.mkdirSync(path.join(real, '.antigravity', 'plugins', 'one'), { recursive: true });
    fs.symlinkSync(real, link, 'junction');
    const script = `
      const installer = require(${JSON.stringify(require.resolve('./installer'))});
      const { SCOPES_COLLIDE } = require(${JSON.stringify(require.resolve('../core/paths'))});
      installer.getInstalledPlugins().then(r => process.stdout.write(JSON.stringify({ SCOPES_COLLIDE, ...r })));
    `;
    const env = { ...process.env, HOME: link, USERPROFILE: link, AG_PLUGIN_HOME: path.join(link, '.antigravity'), AG_PLUGIN_SKILLS_DIR: path.join(link, 'skills') };
    const out = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: link, env }).toString());
    expect(out).toMatchObject({ SCOPES_COLLIDE: true, all: ['one'], global: ['one'], local: [] });
  });

  // 3.3.1 allowed a "project" install from $HOME: ~/.antigravity/plugins/<id>
  // plus ~/.agents/skills/<id>. Uninstalling (user scope) removes both.
  function uninstallFromHome(home, id) {
    const script = `
      const installer = require(${JSON.stringify(require.resolve('./installer'))});
      installer.uninstallPlugin(${JSON.stringify(id)}, 'user').then(r => process.stdout.write(JSON.stringify(r)));
    `;
    const env = { ...process.env, HOME: home, USERPROFILE: home, AG_PLUGIN_HOME: path.join(home, '.antigravity'), AG_PLUGIN_SKILLS_DIR: path.join(home, '.gemini', 'skills') };
    return JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: home, env }).toString());
  }

  it("uninstall from the home directory also removes 3.3.1's ~/.agents/skills copy", () => {
    const home = path.join(TMP, 'legacy-home');
    const marker = path.join(home, '.antigravity', 'plugins', 'py');
    const legacyMirror = path.join(home, '.agents', 'skills', 'py');
    const userMirror = path.join(home, '.gemini', 'skills', 'py');
    for (const dir of [marker, legacyMirror, userMirror]) {
      fs.mkdirSync(path.join(dir, 'refs'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), 'py');
    }
    expect(uninstallFromHome(home, 'py')).toBe(true);
    for (const dir of [marker, legacyMirror, userMirror]) expect(fs.existsSync(dir)).toBe(false);
  });

  it('leaves ~/.agents/skills alone when the plugin was not installed or it is a symlink', () => {
    const home = path.join(TMP, 'legacy-home-2');
    const mine = path.join(home, '.agents', 'skills', 'mine');
    fs.mkdirSync(mine, { recursive: true });
    fs.writeFileSync(path.join(mine, 'SKILL.md'), 'not from ag-plugin');
    expect(uninstallFromHome(home, 'mine')).toBe(false);
    expect(fs.readFileSync(path.join(mine, 'SKILL.md'), 'utf8')).toBe('not from ag-plugin');

    const linked = path.join(home, '.agents', 'skills', 'linked');
    const target = path.join(TMP, 'linked-target');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'SKILL.md'), 'keep');
    fs.symlinkSync(target, linked, 'junction');
    fs.mkdirSync(path.join(home, '.antigravity', 'plugins', 'linked'), { recursive: true });
    expect(uninstallFromHome(home, 'linked')).toBe(true);
    expect(fs.lstatSync(linked).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8')).toBe('keep');
  });

  it('keeps a hand-made ~/.agents/skills folder whose SKILL.md differs from the installed one', () => {
    const home = path.join(TMP, 'legacy-home-3');
    const marker = path.join(home, '.antigravity', 'plugins', 'py');
    const own = path.join(home, '.agents', 'skills', 'py');
    fs.mkdirSync(marker, { recursive: true });
    fs.writeFileSync(path.join(marker, 'SKILL.md'), 'from ag-plugin');
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, 'SKILL.md'), 'my own py skill');
    expect(uninstallFromHome(home, 'py')).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readFileSync(path.join(own, 'SKILL.md'), 'utf8')).toBe('my own py skill');
  });
});
