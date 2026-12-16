import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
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

const paths = require('../core/paths');
const git = require('../core/git');
const installer = require('./installer');
const { safeResolve, installPluginsCore, uninstallPlugin, getInstalledPlugins, runGit } = installer;

afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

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

  describe('installPluginsCore', () => {
    it('should check for and remove pre-existing symlinks at destination paths before copying', async () => {
      const fs = require('fs-extra');

      // Mock fs.pathExists to return true
      const pathExistsSpy = vi.spyOn(fs, 'pathExists').mockImplementation(async (p) => {
        if (p.includes('plugins/my-test-id')) return true; // sourceDir exists
        return true; // target exists
      });

      // Mock fs.lstat to return a simulated symlink stat
      const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(async (p) => {
        return {
          isSymbolicLink: () => true
        };
      });

      // Mock fs.remove to succeed
      const removeSpy = vi.spyOn(fs, 'remove').mockResolvedValue(undefined);

      // Mock fs.ensureDir and fs.copy to succeed
      const ensureDirSpy = vi.spyOn(fs, 'ensureDir').mockResolvedValue(undefined);
      const copySpy = vi.spyOn(fs, 'copy').mockResolvedValue(undefined);

      const registry = [{ id: 'my-test-id', name: 'Test Plugin' }];
      const result = await installPluginsCore(['my-test-id'], registry, 'project');

      expect(lstatSpy).toHaveBeenCalled();
      expect(removeSpy).toHaveBeenCalled();
      expect(copySpy).toHaveBeenCalled();
      expect(result.success).toContain('Test Plugin');

      // Restore spies
      pathExistsSpy.mockRestore();
      lstatSpy.mockRestore();
      removeSpy.mockRestore();
      ensureDirSpy.mockRestore();
      copySpy.mockRestore();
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
      { id: '../outside', name: 'Outside', source: 'local' }
    ];
    const result = await installPluginsCore(['folder-src--escape', '../outside'], registry, 'user');
    expect(result.failedIds).toEqual(['folder-src--escape', '../outside']);
    expect(result.fail.every(f => f.includes('Path traversal attempt blocked'))).toBe(true);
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

    // A dangling symlink left in SKILLS_DIR still counts and is removed.
    fs.mkdirSync(paths.GLOBAL_SKILLS_DIR, { recursive: true });
    fs.symlinkSync(path.join(TMP, 'nowhere'), path.join(paths.GLOBAL_SKILLS_DIR, 'dangling'));
    expect(await uninstallPlugin('dangling', 'user')).toBe(true);
    expect(present(path.join(paths.GLOBAL_SKILLS_DIR, 'dangling'))).toBe(false);

    await expect(uninstallPlugin('../escape', 'user')).rejects.toThrow(/Path traversal/);
  });
});
