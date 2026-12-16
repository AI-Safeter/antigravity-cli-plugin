// Read-only access to a skill's markdown, wherever it lives (bundled plugins/
// folder or a cloned upstream source cache). Never clones, never writes.

const fs = require('fs');
const path = require('path');
const { CACHE_SOURCES_DIR, LOCAL_PLUGINS_SRC_DIR, SOURCE_ID_RE } = require('./paths');

function safeJoin(baseDir, rel) {
  const base = path.resolve(baseDir);
  const target = path.resolve(base, rel);
  const relative = path.relative(base, target);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Path '${rel}' escapes '${baseDir}'`);
  }
  return target;
}

// True when `target` is `base` or below it (both already resolved).
function isWithin(base, target) {
  const relative = path.relative(base, target);
  return relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

// safeJoin() only compares strings. Upstream repos are untrusted and may
// contain symlinked directories (`link -> /etc`), so also resolve the real
// path of everything but the last component and require it to stay inside
// the real base. The last component is returned unresolved: callers lstat it
// and refuse symlinks. Throws when missing or escaping.
function resolveInside(baseDir, rel) {
  const lexical = safeJoin(baseDir, rel);
  const realBase = fs.realpathSync(baseDir);
  const realParent = fs.realpathSync(path.dirname(lexical));
  if (!isWithin(realBase, realParent)) {
    throw new Error(`Path '${rel}' escapes '${baseDir}' through a symlink`);
  }
  return path.join(realParent, path.basename(lexical));
}

// A real (non-symlink) directory inside baseDir.
function dirInside(baseDir, rel) {
  const dir = resolveInside(baseDir, rel);
  if (!fs.lstatSync(dir).isDirectory()) throw new Error(`'${rel}' is not a directory`);
  return dir;
}

// Absolute path to the skill's SKILL.md (folder skills) or .mdc file
// (single-file skills), or null when it is not available on disk.
// Symlinks are refused: upstream repos are untrusted.
function getSkillMarkdownPath(plugin, opts = {}) {
  if (!plugin || !plugin.id) return null;
  const cacheRoot = opts.cacheRoot || CACHE_SOURCES_DIR;
  const localPluginsDir = opts.localPluginsDir || LOCAL_PLUGINS_SRC_DIR;

  try {
    let file;
    if (!plugin.source || plugin.source === 'local') {
      file = path.join(dirInside(localPluginsDir, plugin.id), 'SKILL.md');
    } else {
      if (typeof plugin.source !== 'string' || !SOURCE_ID_RE.test(plugin.source)) return null;
      const cacheDir = path.join(cacheRoot, plugin.source);
      if (plugin.relativeSkillFile) {
        file = resolveInside(cacheDir, plugin.relativeSkillFile);
      } else if (plugin.relativeSkillDir) {
        file = path.join(dirInside(cacheDir, plugin.relativeSkillDir), 'SKILL.md');
      } else {
        return null;
      }
    }
    const stat = fs.lstatSync(file);
    return stat.isFile() ? file : null;
  } catch (err) {
    return null;
  }
}

function stripFrontmatter(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '');
}

// Markdown body of the skill with YAML frontmatter removed, or null if the
// file is unavailable or empty.
function readSkillBody(plugin, opts = {}) {
  const file = getSkillMarkdownPath(plugin, opts);
  if (!file) return null;
  try {
    const body = stripFrontmatter(fs.readFileSync(file, 'utf8')).trim();
    return body || null;
  } catch (err) {
    return null;
  }
}

module.exports = {
  getSkillMarkdownPath,
  readSkillBody,
  stripFrontmatter
};
