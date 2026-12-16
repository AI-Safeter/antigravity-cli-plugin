// Frontmatter parsing shared by the registry generator, the validator and
// anything else that reads SKILL.md / .mdc metadata. Keeping one parser means
// `npm run validate` and `npm run registry` always agree on name/description.

const yaml = require('js-yaml');

const FRONTMATTER_RE = /^﻿?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;
const TOP_LEVEL_KEY_RE = /^([A-Za-z_][\w.-]*)[ \t]*:(?=[ \t]|$)/;

function isPlainMapping(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Last resort for one `key: value` chunk that js-yaml rejects: the value text
// with continuation lines folded into one line and surrounding quotes removed.
function looseScalar(lines) {
  const first = lines[0].replace(TOP_LEVEL_KEY_RE, '').trim();
  const rest = lines.slice(1).map(l => l.trim()).filter(Boolean);
  let text = [first, ...rest].filter(Boolean).join(' ');
  const quote = text[0];
  if ((quote === '"' || quote === "'") && text.length >= 2 && text.endsWith(quote)) {
    text = text.slice(1, -1);
  }
  return text;
}

// Lenient parser for frontmatter that isn't valid YAML as a whole. Typical
// case: Cursor rules with unquoted `globs: **/*` (`*` starts a YAML alias),
// which would otherwise discard a perfectly good `description`. Splits the
// block into top-level `key:` chunks (each with its indented/continuation
// lines) and parses every chunk on its own, so quoting, escapes and block
// scalars still get real YAML semantics; only chunks that still fail fall
// back to looseScalar(). The first occurrence of a key wins.
function parseLooseFrontmatter(raw) {
  const data = {};
  let chunk = null;
  const flush = () => {
    if (!chunk) return;
    let value;
    try {
      const parsed = yaml.load(chunk.lines.join('\n'));
      value = isPlainMapping(parsed) ? parsed[chunk.key] : undefined;
    } catch (err) {
      value = looseScalar(chunk.lines);
    }
    if (value !== undefined && !Object.prototype.hasOwnProperty.call(data, chunk.key)) {
      data[chunk.key] = value;
    }
    chunk = null;
  };
  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(TOP_LEVEL_KEY_RE);
    if (match) {
      flush();
      chunk = { key: match[1], lines: [line] };
    } else if (chunk && !/^#/.test(line)) {
      chunk.lines.push(line);
    }
  }
  flush();
  return data;
}

// Parse a leading frontmatter block. Returns { data } where data is a plain
// object, or null when there is no frontmatter or it is not a mapping. When
// strict YAML parsing fails, data comes from parseLooseFrontmatter() and
// `error` carries the YAML error for callers that want to report it.
function parseFrontmatter(content) {
  const match = typeof content === 'string' ? content.match(FRONTMATTER_RE) : null;
  if (!match) return { data: null };
  const raw = match[1] || '';
  try {
    const parsed = yaml.load(raw);
    return { data: isPlainMapping(parsed) ? parsed : null };
  } catch (err) {
    return { data: parseLooseFrontmatter(raw), error: err };
  }
}

// Frontmatter values are untrusted: only accept scalars, as trimmed strings.
function stringField(value) {
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

// The metadata the registry derives from a skill file: trimmed string name and
// description (null when absent or not a scalar), plus the YAML error if strict
// parsing failed and the lenient fallback was used.
function readSkillMeta(content) {
  const { data, error } = parseFrontmatter(content);
  return {
    hasFrontmatter: data !== null,
    name: data ? stringField(data.name) : null,
    description: data ? stringField(data.description) : null,
    data,
    error
  };
}

module.exports = {
  FRONTMATTER_RE,
  parseFrontmatter,
  stringField,
  readSkillMeta
};
