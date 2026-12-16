import { describe, it, expect, beforeEach, afterEach } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { validate } = require('./validate-plugin');
const { generateRegistry } = require('./update-registry');

const REPO = 'https://github.com/example/catalog';

function skillMd(name, description, extra = '') {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n${extra}`;
}

function baseFixture() {
  return {
    plugins: {
      alpha: skillMd('Alpha', 'First skill.'),
      beta: skillMd('Beta', 'Second skill.')
    },
    categories: {
      categories: [
        { id: 'languages', label: 'Languages', order: 1 },
        { id: 'devops', label: 'DevOps', order: 2 }
      ],
      assignments: {
        alpha: 'languages',
        beta: 'devops',
        'src-a--skills--one': 'devops',
        'src-m--foo': 'languages'
      }
    },
    sources: [
      { id: 'local', name: 'Local', url: 'local', enabled: true, builtin: true },
      { id: 'src-a', name: 'Source A', url: 'https://github.com/example/a', enabled: true, builtin: true },
      { id: 'src-m', name: 'Source M', url: 'https://github.com/example/m', enabled: true, builtin: true, format: 'mdc' }
    ],
    registry: {
      schemaVersion: 1,
      plugins: [
        { id: 'alpha', name: 'Alpha', description: 'First skill.', repository: REPO, type: 'skill', source: 'local', category: 'languages' },
        { id: 'beta', name: 'Beta', description: 'Second skill.', repository: REPO, type: 'skill', source: 'local', category: 'devops' },
        // Curated below, so it carries the curated name and description.
        { id: 'src-a--skills--one', name: 'One', description: 'Curated one.', repository: 'https://github.com/example/a', type: 'skill', source: 'src-a', relativeSkillDir: 'skills/one', category: 'devops' },
        { id: 'src-m--foo', name: 'Foo', description: 'Rule.', repository: 'https://github.com/example/m', type: 'skill', source: 'src-m', relativeSkillFile: 'rules/foo-cursorrules-prompt-file.mdc', category: 'languages' }
      ]
    },
    curated: {
      'src-a--skills--one': { name: 'One', description: 'Curated one.' }
    }
  };
}

function remoteEntry(id, source, relativeSkillDir, category) {
  return {
    id, name: path.basename(relativeSkillDir), description: 'Remote.', repository: `https://github.com/example/${source}`,
    type: 'skill', source, relativeSkillDir, category
  };
}

let tmp;
let root;
let cacheRoot;

function writeFixture(fx) {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(path.join(root, 'plugins'), { recursive: true });
  for (const [id, content] of Object.entries(fx.plugins)) {
    fs.mkdirSync(path.join(root, 'plugins', id), { recursive: true });
    if (content !== null) fs.writeFileSync(path.join(root, 'plugins', id, 'SKILL.md'), content);
  }
  const write = (file, data) => {
    if (data === undefined) return;
    fs.writeFileSync(path.join(root, file), typeof data === 'string' ? data : JSON.stringify(data, null, 2));
  };
  write('categories.json', fx.categories);
  write('sources.json', fx.sources);
  write('registry.json', fx.registry);
  write('curated-skills.json', fx.curated);
}

function run(fx, opts = {}) {
  writeFixture(fx);
  return validate({ root, cacheRoot, allowNonAscii: false, ...opts });
}

function makeCache(sourceId, files) {
  const dir = path.join(cacheRoot, sourceId);
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-validate-'));
  root = path.join(tmp, 'repo');
  cacheRoot = path.join(tmp, 'cache');
  fs.mkdirSync(cacheRoot, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('validate: baseline', () => {
  it('passes a consistent fixture', () => {
    const res = run(baseFixture());
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([]);
    expect(res.checkedSkills).toBe(2);
  });
});

describe('validate: existing plugin checks', () => {
  it('reports invalid folder names, missing SKILL.md and missing frontmatter fields', () => {
    const fx = baseFixture();
    fx.plugins.Bad_Name = skillMd('Bad', 'x');
    fx.plugins.empty = null;
    fx.plugins.noname = '---\ndescription: d\n---\n';
    fx.categories.assignments.noname = 'devops';
    const { errors } = run(fx);
    expect(errors.some(e => e.includes('[Bad_Name] Invalid folder name'))).toBe(true);
    expect(errors.some(e => e.includes('[empty] Missing SKILL.md'))).toBe(true);
    expect(errors.some(e => e.includes("[noname] Missing required 'name'"))).toBe(true);
  });

  it('rejects Hangul unless allowed, then only warns', () => {
    const fx = baseFixture();
    fx.plugins.alpha = skillMd('Alpha', 'First skill.', '한글\n');
    expect(run(fx).errors.some(e => e.includes('Hangul'))).toBe(true);
    const allowed = run(fx, { allowNonAscii: true });
    expect(allowed.errors).toEqual([]);
    expect(allowed.warnings.some(w => w.includes('Hangul'))).toBe(true);
  });

  it('reports registry drift for local skills', () => {
    const fx = baseFixture();
    fx.registry.plugins[0].description = 'Stale.';
    fx.registry.plugins[1].category = 'languages';
    fx.registry.plugins.push({ id: 'ghost', name: 'Ghost', description: 'x', source: 'local', category: 'devops' });
    const { errors } = run(fx);
    expect(errors.some(e => e.includes('Description mismatch for ID "alpha"'))).toBe(true);
    expect(errors.some(e => e.includes('Category mismatch for ID "beta"'))).toBe(true);
    expect(errors.some(e => e.includes('Orphaned registry entry found for skill ID: "ghost"'))).toBe(true);
  });
});

describe('validate: registry.json', () => {
  it('flags duplicate ids', () => {
    const fx = baseFixture();
    fx.registry.plugins.push({ ...fx.registry.plugins[3] });
    const { errors } = run(fx);
    expect(errors).toContain('[registry] Duplicate registry id "src-m--foo".');
  });

  it('flags entries with an unknown or missing category', () => {
    const fx = baseFixture();
    fx.registry.plugins[2].category = 'nope';
    delete fx.registry.plugins[3].category;
    const { errors } = run(fx);
    expect(errors.some(e => e.includes('"src-a--skills--one" has unknown category "nope"'))).toBe(true);
    expect(errors.some(e => e.includes('"src-m--foo" has unknown category "undefined"'))).toBe(true);
  });

  it('flags a registry that is not an array or {plugins: []}', () => {
    const fx = baseFixture();
    fx.registry = { foo: 1 };
    expect(run(fx).errors.some(e => e.includes('no plugins[] field'))).toBe(true);
  });
});

describe('validate: categories.json', () => {
  it('flags assignments to unknown categories', () => {
    const fx = baseFixture();
    fx.categories.assignments.beta = 'made-up';
    const { errors } = run(fx);
    expect(errors).toContain('[categories] Assignment "beta" points at unknown category "made-up".');
  });

  it('flags duplicate category ids and orders', () => {
    const fx = baseFixture();
    fx.categories.categories.push({ id: 'devops', label: 'Again', order: 3 });
    fx.categories.categories.push({ id: 'testing', label: 'Testing', order: 1 });
    const { errors } = run(fx);
    expect(errors).toContain('[categories] Duplicate category id "devops".');
    expect(errors.some(e => e.includes('Duplicate category order 1'))).toBe(true);
  });

  it('flags bundled skills without an assignment', () => {
    const fx = baseFixture();
    delete fx.categories.assignments.beta;
    const { errors } = run(fx);
    expect(errors.some(e => e.includes('Bundled skill plugins/beta has no category assignment'))).toBe(true);
  });

  it('warns about local-looking assignments with no folder', () => {
    const fx = baseFixture();
    fx.categories.assignments.vanished = 'devops';
    const res = run(fx);
    expect(res.errors).toEqual([]);
    expect(res.warnings.some(w => w.includes('"vanished" has no plugins/vanished folder'))).toBe(true);
  });

  it('accepts a category that has no assignments or registry entries yet', () => {
    const fx = baseFixture();
    fx.categories.categories.push({ id: 'custom', label: 'Custom Sources', order: 3 });
    const res = run(fx);
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([]);
  });

  it('reports a malformed file instead of throwing', () => {
    const fx = baseFixture();
    fx.categories = '{ not json';
    expect(run(fx).errors.some(e => e.startsWith('[categories] Error reading categories.json'))).toBe(true);
  });
});

describe('validate: sources.json', () => {
  it('requires an array', () => {
    const fx = baseFixture();
    fx.sources = { id: 'local' };
    expect(run(fx).errors).toContain('[sources] sources.json must be an array.');
  });

  it('flags duplicate and malformed ids', () => {
    const fx = baseFixture();
    fx.sources.push({ ...fx.sources[1] });
    fx.sources.push({ id: 'Bad_ID', name: 'Bad', url: 'https://github.com/x/y', enabled: true, builtin: false });
    fx.sources.push({ id: '../escape', name: 'Esc', url: 'https://github.com/x/y', enabled: true, builtin: false });
    const { errors } = run(fx);
    expect(errors).toContain('[sources] Duplicate source id "src-a".');
    expect(errors.some(e => e.startsWith('[sources] Source Bad_ID: id must match'))).toBe(true);
    expect(errors.some(e => e.startsWith('[sources] Source ../escape: id must match'))).toBe(true);
  });

  it('validates url, format and boolean flags', () => {
    const fx = baseFixture();
    fx.sources.push({ id: 'ssh-ok', name: 'SSH', url: 'git@github.com:example/repo.git', enabled: false, builtin: false });
    fx.sources.push({ id: 'ssh-url-ok', name: 'SSH2', url: 'ssh://git@example.com/repo.git', enabled: false, builtin: false });
    fx.sources.push({ id: 'file-url', name: 'File', url: 'file:///tmp/repo', enabled: true, builtin: false });
    fx.sources.push({ id: 'bad-format', name: 'Fmt', url: 'https://github.com/x/y', enabled: true, builtin: false, format: 'zip' });
    fx.sources.push({ id: 'bad-flags', name: 'Flags', url: 'https://github.com/x/y', enabled: 'yes' });
    const { errors } = run(fx);
    expect(errors.filter(e => e.includes('ssh-ok') || e.includes('ssh-url-ok'))).toEqual([]);
    expect(errors.some(e => e.startsWith('[sources] Source file-url: url must be'))).toBe(true);
    expect(errors.some(e => e.startsWith('[sources] Source bad-format: format must be absent'))).toBe(true);
    expect(errors).toContain('[sources] Source bad-flags: enabled must be a boolean.');
    expect(errors).toContain('[sources] Source bad-flags: builtin must be a boolean.');
  });
});

describe('validate: source caches', () => {
  it('stays silent when no cache exists (CI)', () => {
    const fx = baseFixture();
    fx.categories.assignments['src-a--skills--gone'] = 'devops';
    fx.registry.plugins.push(remoteEntry('src-a--skills--gone', 'src-a', 'skills/gone', 'devops'));
    const res = run(fx);
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([]);
  });

  it('warns about assignments that do not resolve in an existing cache', () => {
    makeCache('src-a', {
      'skills/one/SKILL.md': skillMd('one', 'Remote.'),
      'skills/nested/two/SKILL.md': skillMd('two', 'Nested.')
    });
    makeCache('src-m', { 'rules/foo-cursorrules-prompt-file.mdc': '---\ndescription: Rule.\n---\n' });
    const fx = baseFixture();
    // The registry was generated before upstream moved/removed two of them.
    for (const [id, rel, source] of [
      ['src-a--skills--nested--two', 'skills/nested/two', 'src-a'],
      ['src-a--skills--gone', 'skills/gone', 'src-a'],
      ['src-m--bar', 'rules/bar.mdc', 'src-m']
    ]) {
      fx.categories.assignments[id] = 'devops';
      fx.registry.plugins.push(remoteEntry(id, source, rel, 'devops'));
    }
    const { errors, warnings } = run(fx);
    expect(errors).toEqual([]);
    expect(warnings).toHaveLength(2);
    expect(warnings.some(w => w.includes('"src-a--skills--gone" does not resolve'))).toBe(true);
    expect(warnings.some(w => w.includes('"src-m--bar" does not resolve'))).toBe(true);
  });

  it('ignores a cache directory without .git (interrupted clone)', () => {
    fs.mkdirSync(path.join(cacheRoot, 'src-a'), { recursive: true });
    const fx = baseFixture();
    fx.categories.assignments['src-a--skills--gone'] = 'devops';
    fx.registry.plugins.push(remoteEntry('src-a--skills--gone', 'src-a', 'skills/gone', 'devops'));
    expect(run(fx).warnings).toEqual([]);
  });

  it('warns about assignments for unknown sources', () => {
    const fx = baseFixture();
    fx.categories.assignments['nowhere--skills--x'] = 'devops';
    expect(run(fx).warnings.some(w => w.includes('unknown source "nowhere"'))).toBe(true);
  });
});

describe('validate: frontmatter is parsed like the registry generator', () => {
  const tricky = {
    // folded block scalar: the generator stores the trimmed, folded text
    alpha: '---\nname: Alpha\ndescription: >\n  First line\n  continues here.\n---\n\n# Alpha\n',
    // quoted name with padding: the generator trims it
    beta: '---\nname: "Beta "\ndescription: Second skill.\n---\n\n# Beta\n',
    // '---' inside a value does not end the block; only a line of its own does
    gamma: '---\nname: Gamma\ndescription: "Use --- to separate sections."\n---\n\n# Gamma\n---\nMore text.\n'
  };

  function trickyFixture() {
    const fx = baseFixture();
    Object.assign(fx.plugins, tricky);
    fx.categories.assignments.gamma = 'devops';
    fx.registry.plugins[0].description = 'First line continues here.';
    fx.registry.plugins.splice(2, 0, {
      id: 'gamma', name: 'Gamma', description: 'Use --- to separate sections.', repository: REPO,
      type: 'skill', source: 'local', category: 'devops'
    });
    return fx;
  }

  it('accepts block scalars, padded quoted names and --- inside a value', () => {
    const res = run(trickyFixture());
    expect(res.errors).toEqual([]);
    expect(res.checkedSkills).toBe(3);
  });

  it('agrees with what `npm run registry` writes', async () => {
    const fx = trickyFixture();
    fx.registry = { schemaVersion: 1, plugins: [] };
    writeFixture(fx);
    makeCache('src-a', { 'skills/one/SKILL.md': skillMd('one', 'Remote.') });
    makeCache('src-m', { 'rules/foo-cursorrules-prompt-file.mdc': '---\ndescription: Rule.\n---\n' });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ repository: { url: `git+${REPO}.git` } }));

    await generateRegistry({
      registryPath: path.join(root, 'registry.json'),
      sources: fx.sources,
      cacheRoot,
      categoriesPath: path.join(root, 'categories.json'),
      curatedPath: path.join(root, 'curated-skills.json'),
      localPluginsDir: path.join(root, 'plugins'),
      packageJsonPath: path.join(root, 'package.json'),
      log: null
    });
    const registry = JSON.parse(fs.readFileSync(path.join(root, 'registry.json'), 'utf8'));
    expect(registry.plugins.find(p => p.id === 'beta').name).toBe('Beta');

    const res = validate({ root, cacheRoot, allowNonAscii: false });
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([]);
  });

  it('still reports a stale registry entry after trimming', () => {
    const fx = trickyFixture();
    fx.registry.plugins[1].name = 'Beta ';
    const { errors } = run(fx);
    expect(errors).toEqual([expect.stringContaining('Name mismatch for ID "beta"')]);
  });

  it('reports an unterminated block, a YAML error and an empty name', () => {
    const fx = baseFixture();
    fx.plugins.open = '---\nname: Open\ndescription: Never closed.\n\n# Open\n';
    fx.plugins.broken = '---\nname: [unclosed\ndescription: d\n---\n';
    fx.plugins.blank = '---\nname: "  "\ndescription: d\n---\n';
    Object.assign(fx.categories.assignments, { open: 'devops', broken: 'devops', blank: 'devops' });
    const { errors } = run(fx);
    expect(errors.some(e => e.startsWith('[open] Missing frontmatter block'))).toBe(true);
    expect(errors.some(e => e.startsWith('[broken] YAML parsing error in frontmatter'))).toBe(true);
    expect(errors.some(e => e.startsWith("[blank] Missing required 'name'"))).toBe(true);
  });

  it('treats names that differ only in case or padding as duplicates', () => {
    const fx = baseFixture();
    fx.plugins.beta = skillMd('"  ALPHA "', 'Second skill.');
    const { errors } = run(fx);
    expect(errors.some(e => e.includes('[beta] Duplicate human-readable name "ALPHA"'))).toBe(true);
  });
});

describe('validate: registry.json <-> categories.json (offline)', () => {
  it('flags a remote entry whose category differs from its assignment', () => {
    const fx = baseFixture();
    fx.registry.plugins[2].category = 'languages';
    const { errors } = run(fx);
    expect(errors).toEqual([expect.stringContaining('Category mismatch for ID "src-a--skills--one"')]);
  });

  it('flags a registry entry whose assignment was deleted without regenerating', () => {
    const fx = baseFixture();
    delete fx.categories.assignments['src-m--foo'];
    const { errors } = run(fx);
    expect(errors).toEqual([expect.stringContaining('Entry "src-m--foo" has no categories.json assignment')]);
  });

  it('flags an assignment of an enabled source that is missing from the registry', () => {
    const fx = baseFixture();
    fx.categories.assignments['src-a--skills--new'] = 'devops';
    const { errors, warnings } = run(fx);
    expect(errors).toEqual([expect.stringMatching(/Assignment "src-a--skills--new" .*has no registry\.json entry\. Please run "npm run registry"/)]);
    expect(warnings).toEqual([]);
  });

  it('only warns about assignments of disabled sources', () => {
    const fx = baseFixture();
    fx.sources.push({ id: 'src-off', name: 'Off', url: 'https://github.com/example/off', enabled: false, builtin: true });
    fx.categories.assignments['src-off--skills--x'] = 'devops';
    const { errors, warnings } = run(fx);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining('"src-off--skills--x" belongs to disabled source "src-off"')]);
  });

  it('flags registry entries from disabled or unconfigured sources', () => {
    const fx = baseFixture();
    fx.sources[2].enabled = false;
    fx.categories.assignments['gone--skills--x'] = 'devops';
    fx.registry.plugins.push(remoteEntry('gone--skills--x', 'gone', 'skills/x', 'devops'));
    const { errors } = run(fx);
    expect(errors.some(e => e.includes('"src-m--foo" comes from source "src-m", which is disabled'))).toBe(true);
    expect(errors.some(e => e.includes('"gone--skills--x" comes from source "gone", which is not configured'))).toBe(true);
  });

  it('matches the longest source id when one id prefixes another', () => {
    const fx = baseFixture();
    fx.sources.push({ id: 'src-a--extra', name: 'Extra', url: 'https://github.com/example/extra', enabled: false, builtin: false });
    fx.categories.assignments['src-a--extra--skills--x'] = 'devops';
    const { errors, warnings } = run(fx);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining('disabled source "src-a--extra"')]);
  });
});

describe('validate: curated-skills.json', () => {
  it('warns about entries without name or description', () => {
    const fx = baseFixture();
    fx.curated['src-a--skills--other'] = { name: 'Only a name' };
    fx.curated['src-a--skills--third'] = 'nope';
    const { errors, warnings } = run(fx);
    expect(errors).toEqual([]);
    expect(warnings).toContain('[curated] Entry "src-a--skills--other" should have a non-empty name and description.');
    expect(warnings).toContain('[curated] Entry "src-a--skills--third" should have a non-empty name and description.');
  });

  it('flags a registry entry whose name or description differs from its curation', () => {
    const fx = baseFixture();
    fx.registry.plugins[2].name = 'one';
    fx.registry.plugins[2].description = 'Remote.';
    const { errors, warnings } = run(fx);
    expect(errors).toEqual([
      '[curated] Name mismatch for ID "src-a--skills--one". registry.json name: "one", curated-skills.json: "One". Please run "npm run registry".',
      '[curated] Description mismatch for ID "src-a--skills--one". registry.json description: "Remote.", curated-skills.json: "Curated one.". Please run "npm run registry".'
    ]);
    expect(warnings).toEqual([]);
  });

  it('compares curated values the way the generator applies them (trimmed, blank falls back)', () => {
    const fx = baseFixture();
    // Padded values are trimmed; a blank description keeps the SKILL.md one,
    // which cannot be checked without the source cache.
    fx.curated['src-a--skills--one'] = { name: '  One ', description: '  ' };
    fx.registry.plugins[2].description = 'Remote.';
    const { errors, warnings } = run(fx);
    expect(errors).toEqual([]);
    expect(warnings).toEqual(['[curated] Entry "src-a--skills--one" should have a non-empty name and description.']);
  });

  it('only warns about curated ids that are not in the registry (dead curation)', () => {
    const fx = baseFixture();
    fx.curated['src-a--skills--moved'] = { name: 'Moved', description: 'Gone from the registry.' };
    const { errors, warnings } = run(fx);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining('[curated] Entry "src-a--skills--moved" matches no registry.json entry')]);
  });

  it('warns that bundled and .mdc skills are not curated instead of reporting a mismatch', () => {
    const fx = baseFixture();
    fx.curated.alpha = { name: 'Other Alpha', description: 'Other.' };
    fx.curated['src-m--foo'] = { name: 'Other Foo', description: 'Other.' };
    const { errors, warnings } = run(fx);
    expect(errors).toEqual([]);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('[curated] Entry "alpha" is a bundled skill');
    expect(warnings[1]).toContain('[curated] Entry "src-m--foo" is a single-file (.mdc) skill');
  });

  it('does not compare against a missing registry', () => {
    const fx = baseFixture();
    fx.plugins = {};
    fx.categories.assignments = {};
    fx.registry = undefined;
    const { errors, warnings } = run(fx);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('agrees with what `npm run registry` writes for curated skills', async () => {
    const fx = baseFixture();
    fx.curated['src-a--skills--one'] = { name: ' One ', description: 'Curated one.' };
    fx.registry = { schemaVersion: 1, plugins: [] };
    writeFixture(fx);
    makeCache('src-a', { 'skills/one/SKILL.md': skillMd('one', 'Remote.') });
    makeCache('src-m', { 'rules/foo-cursorrules-prompt-file.mdc': '---\ndescription: Rule.\n---\n' });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ repository: { url: `git+${REPO}.git` } }));

    await generateRegistry({
      registryPath: path.join(root, 'registry.json'),
      sources: fx.sources,
      cacheRoot,
      categoriesPath: path.join(root, 'categories.json'),
      curatedPath: path.join(root, 'curated-skills.json'),
      localPluginsDir: path.join(root, 'plugins'),
      packageJsonPath: path.join(root, 'package.json'),
      log: null
    });
    const registry = JSON.parse(fs.readFileSync(path.join(root, 'registry.json'), 'utf8'));
    expect(registry.plugins.find(p => p.id === 'src-a--skills--one')).toMatchObject({ name: 'One', description: 'Curated one.' });

    const res = validate({ root, cacheRoot, allowNonAscii: false });
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([]);
  });
});

describe('validate: shipped catalog', () => {
  it('has consistent plugins, categories, sources and curated data', () => {
    // registry.json is regenerated from upstream caches, so its errors (and
    // its agreement with curated-skills.json) are checked by
    // `npm run validate` rather than pinned here.
    const res = validate({ root: path.join(__dirname, '..'), cacheRoot });
    expect(res.errors.filter(e => !e.startsWith('[registry]') && !e.startsWith('[curated]'))).toEqual([]);
    expect(res.checkedSkills).toBeGreaterThan(0);
  });

  it('defines the Custom Sources category that custom sources are indexed under', () => {
    const { categories } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'categories.json'), 'utf8'));
    expect(categories.find(c => c.id === 'custom')).toMatchObject({ label: 'Custom Sources' });
  });
});
