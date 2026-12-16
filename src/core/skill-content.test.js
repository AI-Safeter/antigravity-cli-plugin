import { describe, it, expect, beforeAll, afterAll } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getSkillMarkdownPath, readSkillBody, stripFrontmatter } = require('./skill-content');

describe('skill-content', () => {
  let tmp;
  let cacheRoot;
  let localPluginsDir;

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-skill-content-'));
    cacheRoot = path.join(tmp, 'cache');
    localPluginsDir = path.join(tmp, 'plugins');

    fs.mkdirSync(path.join(localPluginsDir, 'my-skill'), { recursive: true });
    fs.writeFileSync(path.join(localPluginsDir, 'my-skill', 'SKILL.md'), '---\nname: my-skill\ndescription: d\n---\n\n# Body\n');

    fs.mkdirSync(path.join(cacheRoot, 'src-a', 'skills', 'x'), { recursive: true });
    fs.writeFileSync(path.join(cacheRoot, 'src-a', 'skills', 'x', 'SKILL.md'), '---\nname: x\n---\nremote body');
    fs.mkdirSync(path.join(cacheRoot, 'src-b', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(cacheRoot, 'src-b', 'rules', 'r.mdc'), '---\ndescription: r\n---\nrule body');
    fs.writeFileSync(path.join(tmp, 'secret'), 'top secret');
    fs.symlinkSync(path.join(tmp, 'secret'), path.join(cacheRoot, 'src-b', 'rules', 'evil.mdc'));
  });

  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const opts = () => ({ cacheRoot, localPluginsDir });

  it('reads local, folder and single-file skills', () => {
    expect(readSkillBody({ id: 'my-skill', source: 'local' }, opts())).toBe('# Body');
    expect(readSkillBody({ id: 'src-a--skills--x', source: 'src-a', relativeSkillDir: 'skills/x' }, opts())).toBe('remote body');
    expect(readSkillBody({ id: 'src-b--r', source: 'src-b', relativeSkillFile: 'rules/r.mdc' }, opts())).toBe('rule body');
  });

  it('returns null for missing caches and traversal attempts', () => {
    expect(getSkillMarkdownPath({ id: 'nope', source: 'local' }, opts())).toBeNull();
    expect(getSkillMarkdownPath({ id: 'a', source: 'missing', relativeSkillDir: 'x' }, opts())).toBeNull();
    expect(getSkillMarkdownPath({ id: 'a', source: 'src-a', relativeSkillDir: '../../../etc' }, opts())).toBeNull();
    expect(getSkillMarkdownPath({ id: '../secret', source: 'local' }, opts())).toBeNull();
  });

  it('refuses symlinked skill files', () => {
    expect(getSkillMarkdownPath({ id: 'e', source: 'src-b', relativeSkillFile: 'rules/evil.mdc' }, opts())).toBeNull();
  });

  it('strips only a leading frontmatter block', () => {
    expect(stripFrontmatter('---\na: 1\n---\nbody\n---\nmore')).toBe('body\n---\nmore');
    expect(stripFrontmatter('no frontmatter')).toBe('no frontmatter');
  });
});
