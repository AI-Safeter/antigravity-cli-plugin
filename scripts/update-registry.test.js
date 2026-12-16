import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { pathToFileURL } = require('url');
const yaml = require('js-yaml');

// Sandbox BEFORE requiring project modules: paths.js resolves at require time.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-registry-'));
process.env.AG_PLUGIN_HOME = path.join(TMP, 'home');
process.env.AG_PLUGIN_SKILLS_DIR = path.join(TMP, 'home', 'skills');

const fsExtra = require('fs-extra');
const paths = require('../src/core/paths');
const sourcesModule = require('../src/core/sources');
const {
  generateRegistry,
  REGISTRY_SCHEMA_VERSION,
  CUSTOM_CATEGORY,
  mergeBuiltinFlags,
  syncMissingRemoteCaches
} = require('./update-registry');

const PKG_VERSION = JSON.parse(fs.readFileSync(paths.PACKAGE_JSON_PATH, 'utf8')).version;

afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

describe('mergeBuiltinFlags', () => {
  const shipped = [
    { id: 'local', builtin: true },
    { id: 'claude-skills-official', builtin: true },
    { id: 'claude-scientific-skills', builtin: true }
  ];

  it('is the shared implementation from src/core/sources', () => {
    expect(mergeBuiltinFlags).toBe(sourcesModule.mergeBuiltinFlags);
  });

  it('stamps builtin onto legacy user entries that match a shipped id', () => {
    const userSources = [
      { id: 'claude-skills-official', enabled: true },
      { id: 'my-custom', enabled: true, url: 'https://example.com/repo.git' }
    ];
    const merged = mergeBuiltinFlags(userSources, shipped);
    expect(merged[0].builtin).toBe(true);
    expect(merged[1].builtin).toBeUndefined();
  });

  it('re-stamps builtin:false because false is treated as unset', () => {
    // We never write builtin:false ourselves; the only way to get one is by
    // someone hand-editing sources.json. We treat any falsy builtin value
    // as "needs migration" and re-stamp matching ids. Documented behavior.
    const userSources = [{ id: 'claude-skills-official', enabled: true, builtin: false }];
    const merged = mergeBuiltinFlags(userSources, shipped);
    expect(merged[0].builtin).toBe(true);
  });

  it('leaves custom (non-shipped) sources alone', () => {
    const userSources = [{ id: 'my-fork', enabled: true }];
    const merged = mergeBuiltinFlags(userSources, shipped);
    expect(merged[0].builtin).toBeUndefined();
  });

  it('handles missing or empty shipped sources gracefully', () => {
    expect(mergeBuiltinFlags([{ id: 'x' }], null)).toEqual([{ id: 'x' }]);
    expect(mergeBuiltinFlags([{ id: 'x' }], [])).toEqual([{ id: 'x' }]);
  });

  it('returns non-arrays unchanged', () => {
    expect(mergeBuiltinFlags(null, shipped)).toBeNull();
    expect(mergeBuiltinFlags(undefined, shipped)).toBeUndefined();
  });
});

describe('generateRegistry', () => {
  const FX = path.join(TMP, 'fixture');
  const cacheRoot = path.join(FX, 'cache');
  const localPluginsDir = path.join(FX, 'plugins');
  const categoriesPath = path.join(FX, 'categories.json');
  const curatedPath = path.join(FX, 'curated.json');
  const outDir = path.join(TMP, 'out');

  // Builtin (curated) sources: categories.json decides what is kept.
  const SOURCES = [
    { id: 'local', name: 'Local', url: 'local', enabled: true, builtin: true },
    { id: 'mdc-src', name: 'Rules', url: 'https://example.com/rules', enabled: true, builtin: true, format: 'mdc' },
    { id: 'folder-src', name: 'Folders', url: 'https://example.com/folders', enabled: true, builtin: true },
    { id: 'off-src', name: 'Off', url: 'https://example.com/off', enabled: false, builtin: true },
    { id: 'absent-src', name: 'No cache yet', url: 'https://example.com/absent', enabled: true, builtin: true }
  ];

  const ASSIGNMENTS = {
    'local-a': 'core',
    'local-b': 'core',
    'local-broken': 'core',
    'mdc-src--vercel-deployment': 'devops',
    'mdc-src--react': 'frontend',
    'mdc-src--plain': 'misc',
    'mdc-src--globbed': 'misc',
    'folder-src--skills--zeta': 'tools',
    'folder-src--skills--alpha': 'tools',
    'folder-src--skills--nested--group--beta': 'tools',
    'folder-src--skills--no-frontmatter': 'tools',
    'folder-src--skills--bad-yaml': 'tools',
    'folder-src--skills--linked': 'tools',
    'folder-src--.hidden--secret': 'tools',
    'off-src--skills--x': 'tools'
  };

  const opts = (extra = {}) => ({
    sources: SOURCES,
    cacheRoot,
    localPluginsDir,
    categoriesPath,
    curatedPath,
    registryPath: path.join(outDir, 'registry.json'),
    allowEmptyCache: true,
    log: null,
    ...extra
  });

  beforeAll(() => {
    writeFiles(localPluginsDir, {
      'local-b/SKILL.md': '---\nname: Local B\ndescription: second local\n---\nbody',
      'local-a/SKILL.md': '﻿---\r\nname: Local A\r\ndescription: "first: local"\r\n---\r\nbody',
      'local-broken/SKILL.md': '---\nname: Local Broken\ndescription: still read\nglobs: **/*.ts\n---\nbody',
      'local-uncategorized/SKILL.md': '---\nname: nope\n---\n',
      'not-a-skill/README.md': 'no SKILL.md here'
    });

    writeFiles(path.join(cacheRoot, 'mdc-src'), {
      '.git/HEAD': 'ref: refs/heads/main\n',
      'rules/vercel-deployment-cursorrules-prompt-file.mdc': '---\ndescription: legacy vercel\n---\nold',
      'rules/vercel-deployment.mdc': '---\ndescription: "Canonical vercel"\nglobs: ["vercel.json"]\n---\nnew',
      'rules/react-cursorrules-prompt-file.mdc': '---\ndescription: React rules\nglobs: **/*.tsx\nalwaysApply: false\n---\nbody',
      'rules/globbed.mdc': '---\ndescription: >\n  Folded rule\n  description\nglobs: **/*.ts, **/*.js\nnotes: "unterminated\n---\nbody',
      'rules/plain.mdc': 'no frontmatter at all',
      'rules/uncategorized.mdc': '---\ndescription: skipped\n---\n',
      'README.md': '# not a rule'
    });
    fs.writeFileSync(path.join(FX, 'secret.txt'), 'top secret');
    fs.symlinkSync(path.join(FX, 'secret.txt'), path.join(cacheRoot, 'mdc-src', 'rules', 'evil.mdc'));

    writeFiles(path.join(cacheRoot, 'folder-src'), {
      '.git/HEAD': 'ref: refs/heads/main\n',
      'skills/zeta/SKILL.md': "---\nname: Zeta Skill\ndescription: 'Z: colon # not a comment'\n---\n",
      'skills/alpha/SKILL.md': '---\nname: alpha\ndescription: >\n  Folded\n  description\n---\n',
      'skills/alpha/nested/SKILL.md': '---\nname: inner\n---\n', // not reached: alpha is a skill
      'skills/nested/group/beta/SKILL.md': '---\nname: 42\ndescription: [not, a, string]\n---\n',
      'skills/no-frontmatter/SKILL.md': '# Just a body',
      'skills/bad-yaml/SKILL.md': '---\nname: [unclosed\ndescription: kept anyway\n---\n',
      'skills/not-categorized/SKILL.md': '---\nname: x\n---\n',
      '.hidden/secret/SKILL.md': '---\nname: hidden\n---\n',
      'elsewhere/real/SKILL.md': '---\nname: target of a symlink\n---\n'
    });
    fs.symlinkSync(path.join(cacheRoot, 'folder-src', 'elsewhere', 'real'), path.join(cacheRoot, 'folder-src', 'skills', 'linked'));

    writeFiles(path.join(cacheRoot, 'off-src'), { 'skills/x/SKILL.md': '---\nname: x\n---\n' });

    fs.writeFileSync(categoriesPath, JSON.stringify({ categories: [{ id: 'core' }], assignments: ASSIGNMENTS }));
    fs.writeFileSync(curatedPath, JSON.stringify({}));
  });

  it('indexes folder, single-file and local skills in source order, sorted by id', async () => {
    const registry = await generateRegistry(opts());
    expect(registry.schemaVersion).toBe(REGISTRY_SCHEMA_VERSION);
    expect(registry.plugins.map(p => p.id)).toEqual([
      'local-a',
      'local-b',
      'local-broken',
      'mdc-src--globbed',
      'mdc-src--plain',
      'mdc-src--react',
      'mdc-src--vercel-deployment',
      'folder-src--skills--alpha',
      'folder-src--skills--bad-yaml',
      'folder-src--skills--nested--group--beta',
      'folder-src--skills--no-frontmatter',
      'folder-src--skills--zeta'
    ]);
    const onDisk = JSON.parse(fs.readFileSync(path.join(outDir, 'registry.json'), 'utf8'));
    expect(onDisk).toEqual(registry);
    expect(Object.keys(onDisk)).toEqual(['schemaVersion', 'packageVersion', 'plugins']);
    expect(onDisk.packageVersion).toBe(PKG_VERSION);
  });

  it('builds entries from frontmatter with fallbacks', async () => {
    const { plugins } = await generateRegistry(opts());
    const byId = Object.fromEntries(plugins.map(p => [p.id, p]));

    expect(byId['local-a']).toEqual({
      id: 'local-a',
      name: 'Local A',
      description: 'first: local',
      repository: 'https://github.com/AI-Safeter/antigravity-cli-plugin',
      type: 'skill',
      source: 'local',
      category: 'core'
    });
    expect(byId['local-broken']).toMatchObject({ name: 'Local Broken', description: 'still read' });
    expect(byId['folder-src--skills--zeta']).toEqual({
      id: 'folder-src--skills--zeta',
      name: 'Zeta Skill',
      description: 'Z: colon # not a comment',
      repository: 'https://example.com/folders',
      type: 'skill',
      source: 'folder-src',
      relativeSkillDir: 'skills/zeta',
      category: 'tools'
    });
    expect(byId['folder-src--skills--alpha'].description).toBe('Folded description');
    expect(byId['folder-src--skills--nested--group--beta']).toMatchObject({
      name: '42',
      description: 'No description available',
      relativeSkillDir: 'skills/nested/group/beta'
    });
    expect(byId['folder-src--skills--no-frontmatter']).toMatchObject({ name: 'no-frontmatter', description: 'No description available' });
    // Invalid YAML: the lenient parser still recovers each top-level scalar.
    expect(byId['folder-src--skills--bad-yaml']).toMatchObject({ name: '[unclosed', description: 'kept anyway' });

    expect(byId['mdc-src--react']).toEqual({
      id: 'mdc-src--react',
      name: 'React',
      description: 'React rules',
      repository: 'https://example.com/rules',
      type: 'skill',
      source: 'mdc-src',
      relativeSkillFile: 'rules/react-cursorrules-prompt-file.mdc',
      category: 'frontend'
    });
    expect(byId['mdc-src--globbed'].description).toBe('Folded rule description');
    expect(byId['mdc-src--plain'].description).toBe('Cursor rule from awesome-cursorrules.');
  });

  it('keeps unquoted Cursor globs from discarding the description', async () => {
    const { plugins } = await generateRegistry(opts());
    const react = plugins.find(p => p.id === 'mdc-src--react');
    expect(react.description).toBe('React rules'); // frontmatter has `globs: **/*.tsx`
  });

  it('dedupes colliding .mdc ids, preferring the canonical file, and warns', async () => {
    const messages = [];
    const { plugins } = await generateRegistry(opts({ log: m => messages.push(m) }));
    const vercel = plugins.filter(p => p.id === 'mdc-src--vercel-deployment');
    expect(vercel).toHaveLength(1);
    expect(vercel[0]).toMatchObject({ relativeSkillFile: 'rules/vercel-deployment.mdc', description: 'Canonical vercel' });
    const warning = messages.find(m => m.includes("duplicate skill id 'mdc-src--vercel-deployment'"));
    expect(warning).toContain('rules/vercel-deployment.mdc');
    expect(warning).toContain('rules/vercel-deployment-cursorrules-prompt-file.mdc');
  });

  it('never emits duplicate ids, whatever the source list', async () => {
    const messages = [];
    const doubled = [SOURCES[2], { ...SOURCES[2], name: 'Folders again' }];
    const { plugins } = await generateRegistry(opts({ sources: doubled, log: m => messages.push(m) }));
    const ids = plugins.map(p => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(5);
    expect(messages.filter(m => m.startsWith('Warning: duplicate skill id'))).toHaveLength(5);
  });

  it('ignores symlinks, hidden dirs, disabled sources and uncategorized skills', async () => {
    const { plugins } = await generateRegistry(opts());
    const ids = plugins.map(p => p.id);
    expect(ids).not.toContain('mdc-src--evil');
    expect(ids).not.toContain('folder-src--skills--linked');
    expect(ids).not.toContain('folder-src--.hidden--secret');
    expect(ids).not.toContain('off-src--skills--x');
    expect(ids).not.toContain('local-uncategorized');
    expect(ids).not.toContain('folder-src--skills--not-categorized');
    expect(ids).not.toContain('mdc-src--uncategorized');
  });

  it('falls back to curated/include-all rules without category assignments', async () => {
    fs.writeFileSync(path.join(FX, 'curated-legacy.json'), JSON.stringify({
      'folder-src--skills--zeta': { name: 'Curated Zeta', description: 'From curation' }
    }));
    const { plugins } = await generateRegistry(opts({
      categoriesPath: path.join(FX, 'missing-categories.json'),
      curatedPath: path.join(FX, 'curated-legacy.json')
    }));
    const ids = plugins.map(p => p.id);
    expect(ids.filter(id => !id.includes('--'))).toEqual(['local-a', 'local-b', 'local-broken', 'local-uncategorized']);
    expect(ids.filter(id => id.startsWith('folder-src--'))).toEqual(['folder-src--skills--zeta']);
    expect(ids).toContain('mdc-src--uncategorized');
    expect(plugins.find(p => p.id === 'folder-src--skills--zeta')).toMatchObject({
      name: 'Curated Zeta',
      description: 'From curation',
      category: 'uncategorized'
    });
  });

  it('is byte-for-byte deterministic regardless of readdir order', async () => {
    const first = path.join(outDir, 'det-1.json');
    const second = path.join(outDir, 'det-2.json');
    await generateRegistry(opts({ registryPath: first }));

    const realReaddir = fsExtra.readdir;
    vi.spyOn(fsExtra, 'readdir').mockImplementation(async (...args) => (await realReaddir(...args)).reverse());
    await generateRegistry(opts({ registryPath: second }));
    expect(fsExtra.readdir).toHaveBeenCalled();

    expect(fs.readFileSync(second, 'utf8')).toBe(fs.readFileSync(first, 'utf8'));
    expect(fs.readFileSync(first, 'utf8').endsWith('}\n')).toBe(true);
  });

  it('prints nothing with log: null, and logs through `log` otherwise', async () => {
    const spies = ['log', 'warn', 'error', 'info'].map(m => vi.spyOn(console, m).mockImplementation(() => {}));
    await generateRegistry(opts({ log: null }));
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();

    const messages = [];
    await generateRegistry(opts({ log: m => messages.push(m) }));
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(messages.some(m => /invalid YAML frontmatter in local plugin local-broken/.test(m))).toBe(true);
    expect(messages[messages.length - 1]).toBe('Generated registry with 12 skills (3 local, 9 remote).');

    await generateRegistry(opts({ log: undefined }));
    expect(console.log).toHaveBeenCalledWith('Generated registry with 12 skills (3 local, 9 remote).');
  });

  it('strips terminal control characters from log lines', async () => {
    const root = path.join(TMP, 'esc-cache');
    const evil = 'evil\u001b]0;pwned\u0007\u001b[2J';
    writeFiles(path.join(root, 'esc-src'), {
      '.git/HEAD': 'ref: refs/heads/main\n',
      [`rules/${evil}.mdc`]: '---\ndescription: a\n---\n',
      [`rules/${evil}-cursorrules-prompt-file.mdc`]: '---\ndescription: b\n---\n'
    });
    const messages = [];
    await generateRegistry({
      sources: [{ id: 'esc-src', url: 'https://example.com/esc', enabled: true, format: 'mdc' }],
      cacheRoot: root,
      categoriesPath: path.join(FX, 'missing-categories.json'),
      curatedPath,
      registryPath: path.join(outDir, 'esc.json'),
      allowEmptyCache: true,
      log: m => messages.push(m)
    });
    const warning = messages.find(m => m.startsWith('Warning: duplicate skill id'));
    expect(warning).toContain('evil]0;pwned[2J');
    // eslint-disable-next-line no-control-regex
    expect(messages.filter(m => /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/.test(m))).toEqual([]);
  });

  it('accepts the lenient source ids 3.3.1 allowed (mixed case, dots, underscores)', async () => {
    const root = path.join(TMP, 'lenient-cache');
    writeFiles(path.join(root, 'My.Source_1'), {
      '.git/HEAD': 'ref: refs/heads/main\n',
      'skills/k/SKILL.md': '---\nname: K\n---\n'
    });
    const messages = [];
    const { plugins } = await generateRegistry({
      sources: [{ id: 'My.Source_1', url: 'https://example.com/m', enabled: true, builtin: true }],
      cacheRoot: root,
      categoriesPath: path.join(FX, 'missing-categories.json'),
      curatedPath: path.join(FX, 'curated-lenient.json'),
      registryPath: path.join(outDir, 'lenient.json'),
      allowEmptyCache: true,
      log: m => messages.push(m)
    });
    expect(messages.filter(m => /Invalid source id/.test(m))).toEqual([]);
    expect(plugins).toEqual([]); // not include-all/curated, but scanned without error

    fs.writeFileSync(path.join(FX, 'curated-lenient.json'), JSON.stringify({ 'My.Source_1--skills--k': { name: 'K' } }));
    const again = await generateRegistry({
      sources: [{ id: 'My.Source_1', url: 'https://example.com/m', enabled: true, builtin: true }],
      cacheRoot: root,
      categoriesPath: path.join(FX, 'missing-categories.json'),
      curatedPath: path.join(FX, 'curated-lenient.json'),
      registryPath: path.join(outDir, 'lenient.json'),
      allowEmptyCache: true,
      log: null
    });
    expect(again.plugins.map(p => p.id)).toEqual(['My.Source_1--skills--k']);
  });

  it('writes atomically, leaving no temp files', async () => {
    await generateRegistry(opts());
    expect(fs.readdirSync(outDir).filter(n => n.includes('.tmp-'))).toEqual([]);
  });

  it('skips sources with invalid ids instead of failing', async () => {
    const messages = [];
    const { plugins } = await generateRegistry(opts({
      sources: [{ id: '../escape', url: 'x', enabled: true }, SOURCES[0]],
      log: m => messages.push(m)
    }));
    expect(plugins.map(p => p.id)).toEqual(['local-a', 'local-b', 'local-broken']);
    expect(messages.some(m => /Invalid source id/.test(m))).toBe(true);
    expect(messages.some(m => /lowercase/.test(m))).toBe(false);
  });

  describe('custom (user-added) sources', () => {
    const custom = (extra = {}) => ({ id: 'folder-src', name: 'Mine', url: 'https://example.com/mine', enabled: true, ...extra });

    it('keeps every folder skill, in the custom category unless assigned', async () => {
      const { plugins } = await generateRegistry(opts({ sources: [custom()] }));
      expect(plugins.map(p => [p.id, p.category])).toEqual([
        ['folder-src--elsewhere--real', CUSTOM_CATEGORY],
        ['folder-src--skills--alpha', 'tools'],
        ['folder-src--skills--bad-yaml', 'tools'],
        ['folder-src--skills--nested--group--beta', 'tools'],
        ['folder-src--skills--no-frontmatter', 'tools'],
        ['folder-src--skills--not-categorized', CUSTOM_CATEGORY],
        ['folder-src--skills--zeta', 'tools']
      ]);
      expect(CUSTOM_CATEGORY).toBe('custom');
      // still never through symlinks or hidden folders
      const ids = plugins.map(p => p.id);
      expect(ids).not.toContain('folder-src--skills--linked');
      expect(ids).not.toContain('folder-src--.hidden--secret');
    });

    it('keeps every .mdc rule of a custom single-file source', async () => {
      const { plugins } = await generateRegistry(opts({
        sources: [{ id: 'mdc-src', name: 'My rules', url: 'https://example.com/r', enabled: true, format: 'mdc' }]
      }));
      expect(plugins.map(p => [p.id, p.category])).toEqual([
        ['mdc-src--globbed', 'misc'],
        ['mdc-src--plain', 'misc'],
        ['mdc-src--react', 'frontend'],
        ['mdc-src--uncategorized', CUSTOM_CATEGORY],
        ['mdc-src--vercel-deployment', 'devops']
      ]);
      expect(plugins.map(p => p.id)).not.toContain('mdc-src--evil');
    });

    it('indexes custom sources without any categories.json and in legacy mode', async () => {
      const { plugins } = await generateRegistry(opts({
        sources: [custom()],
        categoriesPath: path.join(FX, 'missing-categories.json')
      }));
      expect(plugins).toHaveLength(7);
      expect(new Set(plugins.map(p => p.category))).toEqual(new Set([CUSTOM_CATEGORY]));
    });

    it('treats ids of shipped builtin sources as builtin even without the flag', async () => {
      const root = path.join(TMP, 'shipped-id-cache');
      writeFiles(path.join(root, 'superpowers'), {
        '.git/HEAD': 'ref: refs/heads/main\n',
        'skills/unassigned/SKILL.md': '---\nname: u\n---\n'
      });
      const { plugins } = await generateRegistry(opts({
        sources: [{ id: 'superpowers', url: 'https://github.com/obra/superpowers', enabled: true }],
        cacheRoot: root
      }));
      expect(plugins).toEqual([]);
    });
  });

  it('stamps user registries with the package version', async () => {
    const pkgPath = path.join(FX, 'package.json');
    fs.writeFileSync(pkgPath, JSON.stringify({ version: '9.9.9', repository: { url: 'git+https://example.com/x.git' } }));
    const registry = await generateRegistry(opts({ packageJsonPath: pkgPath, registryPath: path.join(outDir, 'ver.json') }));
    expect(registry.packageVersion).toBe('9.9.9');
    expect(registry.plugins.find(p => p.id === 'local-a').repository).toBe('https://example.com/x');
    fs.writeFileSync(pkgPath, '{}');
    const unversioned = await generateRegistry(opts({ packageJsonPath: pkgPath, registryPath: path.join(outDir, 'ver.json') }));
    expect(unversioned).not.toHaveProperty('packageVersion');
  });

  it('builds the shipped registry from the shipped sources only, without packageVersion', async () => {
    // A maintainer's own sources.json with a custom source that has a cache.
    const root = path.join(TMP, 'shipped-build-cache');
    writeFiles(path.join(root, 'my-own'), { '.git/HEAD': 'x', 'skills/s/SKILL.md': '---\nname: s\n---\n' });
    writeFiles(path.join(root, 'superpowers'), { '.git/HEAD': 'x', 'skills/unassigned/SKILL.md': '---\nname: u\n---\n' });
    fs.mkdirSync(path.dirname(paths.USER_SOURCES_PATH), { recursive: true });
    fs.writeFileSync(paths.USER_SOURCES_PATH, JSON.stringify([
      { id: 'local', url: 'local', enabled: true, builtin: true },
      { id: 'my-own', url: 'https://example.com/own', enabled: true }
    ]));
    const loadSpy = vi.spyOn(sourcesModule, 'loadSources');
    let written;
    vi.spyOn(sourcesModule, 'writeJsonAtomic').mockImplementation(async (file, value) => { written = { file, value }; });
    const before = fs.readFileSync(paths.SHIPPED_REGISTRY_PATH);
    try {
      await generateRegistry({ registryPath: paths.SHIPPED_REGISTRY_PATH, cacheRoot: root, allowEmptyCache: true, log: null });
    } finally {
      fs.rmSync(paths.USER_SOURCES_PATH, { force: true });
      if (!before.equals(fs.readFileSync(paths.SHIPPED_REGISTRY_PATH))) {
        fs.writeFileSync(paths.SHIPPED_REGISTRY_PATH, before);
        throw new Error('shipped registry.json was modified by the test');
      }
    }
    expect(loadSpy).not.toHaveBeenCalled();
    expect(written.file).toBe(paths.SHIPPED_REGISTRY_PATH);
    expect(Object.keys(written.value)).toEqual(['schemaVersion', 'plugins']);
    expect(written.value.plugins.length).toBeGreaterThan(0);
    expect(written.value.plugins.every(p => p.source === 'local')).toBe(true);
  });

  it('refuses to overwrite the shipped registry when caches are missing', async () => {
    const before = fs.readFileSync(paths.SHIPPED_REGISTRY_PATH);
    try {
      await expect(generateRegistry({
        sources: [{ id: 'never-cloned', url: 'https://example.com/x', enabled: true }],
        log: null
      })).rejects.toThrow(/Refusing to write shipped registry.json: .*\[never-cloned\]/);
    } finally {
      if (!before.equals(fs.readFileSync(paths.SHIPPED_REGISTRY_PATH))) {
        fs.writeFileSync(paths.SHIPPED_REGISTRY_PATH, before);
        throw new Error('shipped registry.json was modified by the test');
      }
    }
  });
});

describe('syncMissingRemoteCaches', () => {
  const GIT_ENV = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com'
  };
  const git = (args, cwd) => execFileSync('git', args, { cwd, env: GIT_ENV, stdio: 'pipe' });

  function makeUpstream(name, files) {
    const work = path.join(TMP, 'work', name);
    const bare = path.join(TMP, 'upstream', `${name}.git`);
    fs.mkdirSync(work, { recursive: true });
    git(['init', '-q', '-b', 'main'], work);
    writeFiles(work, files);
    git(['add', '-A'], work);
    git(['commit', '-q', '-m', 'init'], work);
    fs.mkdirSync(path.dirname(bare), { recursive: true });
    git(['clone', '-q', '--bare', work, bare]);
    return pathToFileURL(bare).href;
  }

  it('clones only missing caches and reports progress', async () => {
    const url = makeUpstream('auto', { 'skills/s/SKILL.md': '---\nname: S\ndescription: auto-synced\n---\n' });
    const sources = [
      { id: 'local', url: 'local', enabled: true },
      { id: 'auto-src', name: 'Auto', url, enabled: true },
      { id: 'auto-off', name: 'Off', url, enabled: false }
    ];
    const messages = [];
    const events = [];
    await syncMissingRemoteCaches(sources, { log: m => messages.push(m), onProgress: e => events.push(e.status) });
    expect(fs.existsSync(path.join(paths.getCacheDir('auto-src'), 'skills', 's', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(paths.getCacheDir('auto-off'))).toBe(false);
    expect(messages).toEqual([`Cloning Auto (${url}) ...`]);
    expect(events).toEqual(['start', 'done']);

    // Already populated: nothing to do, nothing logged.
    messages.length = 0;
    await syncMissingRemoteCaches(sources, { log: m => messages.push(m) });
    expect(messages).toEqual([]);

    // generateRegistry's autoSync + default cache root pick it up.
    fs.writeFileSync(path.join(TMP, 'auto-categories.json'), JSON.stringify({ assignments: { 'auto-src--skills--s': 'x' } }));
    const { plugins } = await generateRegistry({
      sources: [sources[1]],
      autoSync: true,
      registryPath: path.join(TMP, 'out', 'auto.json'),
      categoriesPath: path.join(TMP, 'auto-categories.json'),
      log: null
    });
    expect(plugins).toMatchObject([{ id: 'auto-src--skills--s', description: 'auto-synced' }]);
  });

  it('throws one error naming every source that failed', async () => {
    const good = makeUpstream('auto-good', { 'a.md': 'a' });
    const bad = pathToFileURL(path.join(TMP, 'nowhere.git')).href;
    const sources = [
      { id: 'fail-one', name: 'One', url: bad, enabled: true },
      { id: 'ok-one', name: 'Ok', url: good, enabled: true },
      { id: 'fail-two', name: 'Two', url: bad, enabled: true }
    ];
    let error;
    try {
      await syncMissingRemoteCaches(sources, { log: null });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/^Failed to clone source\(s\) \[fail-one, fail-two\]: /);
    expect(error.message).toMatch(/Check your network, or clone the source manually into /);
    expect(error.failed.map(f => f.id)).toEqual(['fail-one', 'fail-two']);
    expect(fs.existsSync(path.join(paths.getCacheDir('ok-one'), 'a.md'))).toBe(true);
  });
});
