// Read-only access to a skill's markdown, wherever it lives (bundled plugins/
// folder or a cloned upstream source cache). Never clones, never writes.

const fs = require('fs');
const path = require('path');
const { CACHE_SOURCES_DIR, LOCAL_PLUGINS_SRC_DIR } = require('./paths');

function safeJoin(baseDir, rel) {
  const base = path.resolve(baseDir);
  const target = path.resolve(base, rel);
  const relative = path.relative(base, target);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Path '${rel}' escapes '${baseDir}'`);
  }
  return target;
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
      file = path.join(safeJoin(localPluginsDir, plugin.id), 'SKILL.md');
    } else {
      const cacheDir = safeJoin(cacheRoot, plugin.source);
      if (plugin.relativeSkillFile) {
        file = safeJoin(cacheDir, plugin.relativeSkillFile);
      } else if (plugin.relativeSkillDir) {
        file = path.join(safeJoin(cacheDir, plugin.relativeSkillDir), 'SKILL.md');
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
