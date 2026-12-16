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

    // A directory outside the cache, reachable through symlinked parents.
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(outside, 'gh'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'gh', 'SKILL.md'), 'stolen body');
    fs.writeFileSync(path.join(outside, 'r.mdc'), 'stolen rule');
    fs.symlinkSync(outside, path.join(cacheRoot, 'src-a', 'link'));
    fs.symlinkSync(outside, path.join(localPluginsDir, 'linked-local'));

    // A whole source cache that is a symlink (moved to another disk) is fine.
    const moved = path.join(tmp, 'moved', 'src-c');
    fs.mkdirSync(path.join(moved, 'skills', 'y'), { recursive: true });
    fs.writeFileSync(path.join(moved, 'skills', 'y', 'SKILL.md'), 'moved body');
    fs.symlinkSync(moved, path.join(cacheRoot, 'src-c'));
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

  it('refuses symlinked parent directories that escape the cache', () => {
    expect(readSkillBody({ id: 'a', source: 'src-a', relativeSkillDir: 'link/gh' }, opts())).toBeNull();
    expect(readSkillBody({ id: 'a', source: 'src-a', relativeSkillFile: 'link/r.mdc' }, opts())).toBeNull();
    expect(readSkillBody({ id: 'a', source: 'src-a', relativeSkillFile: 'link/gh/SKILL.md' }, opts())).toBeNull();
    expect(readSkillBody({ id: 'linked-local', source: 'local' }, opts())).toBeNull();
  });

  it('follows a symlinked source cache root', () => {
    expect(readSkillBody({ id: 'c', source: 'src-c', relativeSkillDir: 'skills/y' }, opts())).toBe('moved body');
  });

  it('only accepts valid source ids', () => {
    expect(getSkillMarkdownPath({ id: 'a', source: '../cache/src-a', relativeSkillDir: 'skills/x' }, opts())).toBeNull();
    expect(getSkillMarkdownPath({ id: 'a', source: 'src-a/skills', relativeSkillDir: 'x' }, opts())).toBeNull();
  });

  it('strips only a leading frontmatter block', () => {
    expect(stripFrontmatter('---\na: 1\n---\nbody\n---\nmore')).toBe('body\n---\nmore');
    expect(stripFrontmatter('no frontmatter')).toBe('no frontmatter');
  });
});
