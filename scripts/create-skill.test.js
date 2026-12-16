import { describe, it, expect, beforeEach, afterEach } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSkill, parseCliArgs } = require('./create-skill');
const { readSkillMeta } = require('../src/core/frontmatter');
const { validate } = require('./validate-plugin');

const REPO = 'https://github.com/example/catalog';

let tmp;
let root;

function skillMd(name, description) {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;
}

function localEntry(id, name, description, category) {
  return { id, name, description, repository: REPO, type: 'skill', source: 'local', category };
}

function setupRoot() {
  fs.mkdirSync(path.join(root, 'plugins', 'alpha'), { recursive: true });
  fs.mkdirSync(path.join(root, 'plugins', 'gamma'), { recursive: true });
  fs.writeFileSync(path.join(root, 'plugins', 'alpha', 'SKILL.md'), skillMd('Alpha', 'First.'));
  fs.writeFileSync(path.join(root, 'plugins', 'gamma', 'SKILL.md'), skillMd('Gamma', 'Third.'));

  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'fixture',
    repository: { type: 'git', url: `git+${REPO}.git` }
  }, null, 2));

  // Deliberately written without a trailing newline, like the shipped file.
  fs.writeFileSync(path.join(root, 'categories.json'), JSON.stringify({
    categories: [
      { id: 'devops', label: 'DevOps', order: 2 },
      { id: 'languages', label: 'Languages', order: 1 }
    ],
    assignments: {
      gamma: 'languages',
      alpha: 'devops',
      'src-a--skills--one': 'devops'
    }
  }, null, 2));

  fs.writeFileSync(path.join(root, 'sources.json'), JSON.stringify([
    { id: 'local', name: 'Local', url: 'local', enabled: true, builtin: true },
    { id: 'src-a', name: 'Source A', url: 'https://github.com/example/a', enabled: true, builtin: true }
  ], null, 2) + '\n');

  fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify({
    schemaVersion: 1,
    plugins: [
      localEntry('alpha', 'Alpha', 'First.', 'devops'),
      localEntry('gamma', 'Gamma', 'Third.', 'languages'),
      {
        id: 'src-a--skills--one', name: 'one', description: 'Remote.', repository: 'https://github.com/example/a',
        type: 'skill', source: 'src-a', relativeSkillDir: 'skills/one', category: 'devops'
      }
    ]
  }, null, 2) + '\n');
}

const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const readJson = (file) => JSON.parse(read(file));

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-create-skill-'));
  root = path.join(tmp, 'repo');
  setupRoot();
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('createSkill', () => {
  it('writes SKILL.md with YAML-safe frontmatter', () => {
    const name = 'Redis: Caching';
    const description = 'Cache things: fast # really, "quoted" too';
    createSkill({ root, id: 'beta', name, description, category: 'languages' });

    const content = read('plugins/beta/SKILL.md');
    const meta = readSkillMeta(content);
    expect(meta.error).toBeUndefined();
    expect(meta.data).toEqual({ name, description });
    expect(content).toContain(`# ${name}`);
  });

  it('appends the categories.json assignment and keeps the file layout', () => {
    const before = read('categories.json');
    createSkill({ root, id: 'beta', name: 'Beta', description: 'Second.', category: 'languages' });
    const after = read('categories.json');

    const data = JSON.parse(after);
    expect(Object.keys(data.assignments)).toEqual(['gamma', 'alpha', 'src-a--skills--one', 'beta']);
    expect(data.assignments.beta).toBe('languages');
    expect(data.categories).toEqual(JSON.parse(before).categories);
    expect(after.endsWith('\n')).toBe(false);
    expect(after).toBe(JSON.stringify(data, null, 2));
  });

  it('inserts the registry entry among local entries, sorted by id', () => {
    createSkill({ root, id: 'beta', name: 'Beta', description: 'Second.', category: 'languages' });
    const registry = readJson('registry.json');
    expect(registry.schemaVersion).toBe(1);
    expect(registry.plugins.map(p => p.id)).toEqual(['alpha', 'beta', 'gamma', 'src-a--skills--one']);
    const entry = registry.plugins[1];
    expect(entry).toEqual(localEntry('beta', 'Beta', 'Second.', 'languages'));
    expect(Object.keys(entry)).toEqual(['id', 'name', 'description', 'repository', 'type', 'source', 'category']);
    expect(read('registry.json').endsWith('}\n')).toBe(true);
  });

  it('puts an id that sorts last at the end of the local block, before remote entries', () => {
    createSkill({ root, id: 'zeta', name: 'Zeta', description: 'Last.', category: 'devops' });
    expect(readJson('registry.json').plugins.map(p => p.id)).toEqual(['alpha', 'gamma', 'zeta', 'src-a--skills--one']);
  });

  it('produces a catalog that passes validation', () => {
    createSkill({ root, id: 'beta', name: 'Beta: B', description: 'Second: skill.', category: 'languages' });
    const res = validate({ root, cacheRoot: path.join(tmp, 'no-cache') });
    expect(res.errors).toEqual([]);
    expect(res.checkedSkills).toBe(3);
  });

  it('rejects bad input without writing anything', () => {
    const snapshot = () => [read('categories.json'), read('registry.json'), fs.readdirSync(path.join(root, 'plugins')).join(',')];
    const before = snapshot();

    expect(() => createSkill({ root, id: 'alpha', name: 'A', description: 'd', category: 'devops' })).toThrow(/already exists/);
    expect(() => createSkill({ root, id: 'Bad_Id', name: 'A', description: 'd', category: 'devops' })).toThrow(/kebab-case/);
    expect(() => createSkill({ root, id: 'two--dashes', name: 'A', description: 'd', category: 'devops' })).toThrow(/kebab-case/);
    expect(() => createSkill({ root, id: 'beta', name: ' ', description: 'd', category: 'devops' })).toThrow(/Name is required/);
    expect(() => createSkill({ root, id: 'beta', name: 'B', description: 'x'.repeat(201), category: 'devops' })).toThrow(/concise/);
    expect(() => createSkill({ root, id: 'beta', name: 'B', description: 'a --- b', category: 'devops' })).toThrow(/---/);
    expect(() => createSkill({ root, id: 'beta', name: 'B', description: 'd', category: 'nope' })).toThrow(/Unknown category "nope"/);

    expect(snapshot()).toEqual(before);
  });

  it('rejects a display name already used by a bundled skill (trimmed, case-insensitive)', () => {
    // The existing name is padded and quoted; the parser trims it, like the validator.
    fs.writeFileSync(path.join(root, 'plugins', 'gamma', 'SKILL.md'), '---\nname: " Gamma "\ndescription: Third.\n---\n');
    const snapshot = () => [read('categories.json'), read('registry.json'), fs.readdirSync(path.join(root, 'plugins')).join(',')];
    const before = snapshot();

    for (const name of ['alpha', '  ALPHA ', 'gamma']) {
      expect(() => createSkill({ root, id: 'alpha2', name, description: 'd', category: 'devops' }))
        .toThrow(/already used by plugins\/(alpha|gamma)/);
    }
    expect(snapshot()).toEqual(before);

    createSkill({ root, id: 'alpha2', name: 'Alpha 2', description: 'd', category: 'devops' });
    expect(fs.existsSync(path.join(root, 'plugins', 'alpha2', 'SKILL.md'))).toBe(true);
  });
});

describe('parseCliArgs', () => {
  it('reads the non-interactive flags', () => {
    expect(parseCliArgs(['--id', 'x', '--name', 'X Y', '--description', 'd: e', '--category', 'devops'])).toEqual({
      id: 'x', name: 'X Y', description: 'd: e', category: 'devops'
    });
  });

  it('leaves missing flags undefined so they get prompted', () => {
    const values = parseCliArgs(['--id', 'x']);
    expect(values.id).toBe('x');
    expect(values.name).toBeUndefined();
    expect(values.category).toBeUndefined();
  });

  it('rejects unknown flags', () => {
    expect(() => parseCliArgs(['--bogus'])).toThrow();
  });
});
