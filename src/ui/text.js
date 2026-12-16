// Pure, dependency-free helpers for measuring and shaping terminal text.
//
// Terminal cells are not JavaScript string length: CJK ideographs, Hangul
// syllables, fullwidth forms and most emoji occupy two cells, combining marks
// and zero-width characters occupy none, and ANSI escape sequences occupy none.
// Every width computation in the UI goes through stringWidth() so wrapping,
// truncation, padding and redraw cursor math agree with what the terminal does.

// Same shape as the `ansi-regex` package (CSI sequences plus OSC-style strings
// terminated by BEL / ESC \ / ST).
const ANSI_REGEX = new RegExp(
  '[\\u001B\\u009B][[\\]()#;?]*(?:' +
    '(?:(?:(?:;[-a-zA-Z\\d\\/#&.:=?%@~_]+)*|[a-zA-Z\\d]+(?:;[-a-zA-Z\\d\\/#&.:=?%@~_]*)*)?(?:\\u0007|\\u001B\\u005C|\\u009C))' +
    '|(?:(?:\\d{1,4}(?:;\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~]))',
  'g'
);

// OSC / DCS / SOS / PM / APC strings carry arbitrary payloads (window titles,
// hyperlinks, clipboard writes). Remove them whole, payload included. Like a
// terminal, the payload ends at BEL, ST (ESC \ or U+009C), at any other ESC
// (which aborts the string and starts a new sequence) or at the end of the
// text. The payload class cannot contain a terminator, so each opener is
// scanned once and there is no backtracking: linear time on hostile input.
const STRING_SEQUENCE_REGEX = /(?:\u001B[\]PX^_]|[\u0090\u0098\u009D\u009E\u009F])[^\u0007\u001B\u009C]*(?:\u0007|\u001B\\|\u009C|(?=\u001B)|$)/g;

// Untrusted text is cut to a bounded length before it is sanitized or
// measured, so one enormous field cannot stall a render.
const MAX_SINGLE_LINE_INPUT = 2000;

// Bidirectional overrides/isolates can visually reorder text ("Trojan Source").
const BIDI_CONTROL_REGEX = /[‪-‮⁦-⁩]/g;

const ASCII_PRINTABLE_REGEX = /^[\x20-\x7E]*$/;
const ZERO_WIDTH_REGEX = /^[\p{Mn}\p{Me}\p{Cf}]$/u;
const EMOJI_PRESENTATION_REGEX = /^\p{Emoji_Presentation}$/u;
const EMOJI_REGEX = /^[\p{Emoji}\p{Extended_Pictographic}]$/u;

// East Asian Wide (W) and Fullwidth (F) blocks, outside the emoji ranges that
// are handled through the Emoji_Presentation property.
const WIDE_RANGES = [
  [0x1100, 0x115F], // Hangul Jamo leading consonants
  [0x2E80, 0x303E], // CJK Radicals .. CJK Symbols and Punctuation
  [0x3041, 0x33FF], // Hiragana, Katakana, Bopomofo, Hangul Compat Jamo .. CJK Compatibility
  [0x3400, 0x4DBF], // CJK Unified Ideographs Extension A
  [0x4E00, 0x9FFF], // CJK Unified Ideographs
  [0xA000, 0xA4CF], // Yi
  [0xA960, 0xA97F], // Hangul Jamo Extended-A
  [0xAC00, 0xD7A3], // Hangul Syllables
  [0xF900, 0xFAFF], // CJK Compatibility Ideographs
  [0xFE10, 0xFE19], // Vertical Forms
  [0xFE30, 0xFE6F], // CJK Compatibility Forms, Small Form Variants
  [0xFF00, 0xFF60], // Fullwidth ASCII variants
  [0xFFE0, 0xFFE6], // Fullwidth signs
  [0x16FE0, 0x16FE4], // Ideographic symbols
  [0x17000, 0x18CFF], // Tangut, Khitan
  [0x1B000, 0x1B2FF], // Kana Supplement/Extended, Nushu
  [0x1F200, 0x1F265], // Enclosed Ideographic Supplement
  [0x20000, 0x2FFFD], // CJK Extensions B..F
  [0x30000, 0x3FFFD] // CJK Extension G+
];

function isWideCodePoint(cp) {
  for (const [lo, hi] of WIDE_RANGES) {
    if (cp < lo) return false;
    if (cp <= hi) return true;
  }
  return false;
}

// Width of a single code point (given as a one-code-point string).
function codePointWidth(ch) {
  const cp = ch.codePointAt(0);
  if (cp < 0x20 || (cp >= 0x7F && cp < 0xA0)) return 0;
  if (cp < 0x300) return 1;
  // Hangul medial vowels / final consonants combine with the leading jamo.
  if ((cp >= 0x1160 && cp <= 0x11FF) || (cp >= 0xD7B0 && cp <= 0xD7FF)) return 0;
  if (ZERO_WIDTH_REGEX.test(ch)) return 0;
  if (EMOJI_PRESENTATION_REGEX.test(ch)) return 2;
  return isWideCodePoint(cp) ? 2 : 1;
}

let segmenter = null;
function getSegmenter() {
  if (segmenter === null) {
    segmenter = (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function')
      ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
      : false;
  }
  return segmenter;
}

// Split into user-perceived characters (grapheme clusters).
function splitGraphemes(str) {
  if (typeof str !== 'string' || str === '') return [];
  if (ASCII_PRINTABLE_REGEX.test(str)) return str.split('');
  const seg = getSegmenter();
  if (seg) return Array.from(seg.segment(str), (s) => s.segment);
  // Fallback: code points, folding zero-width ones into the previous cluster.
  const out = [];
  for (const ch of str) {
    if (out.length > 0 && codePointWidth(ch) === 0) out[out.length - 1] += ch;
    else out.push(ch);
  }
  return out;
}

// Cell width of one grapheme cluster (no ANSI inside).
function graphemeWidth(cluster) {
  const first = String.fromCodePoint(cluster.codePointAt(0));
  if (first.length === cluster.length) return codePointWidth(first);
  // Emoji sequences: VS16 presentation, ZWJ families, keycaps, skin tones, flags.
  if (EMOJI_REGEX.test(first) && (cluster.includes('️') || cluster.includes('‍') || EMOJI_PRESENTATION_REGEX.test(first))) {
    return 2;
  }
  // Base character plus combining marks: the base decides.
  for (const ch of cluster) {
    const w = codePointWidth(ch);
    if (w > 0) return w;
  }
  return 0;
}

function stripAnsi(str) {
  if (typeof str !== 'string') return '';
  return str.replace(ANSI_REGEX, '');
}

// Number of terminal cells `str` occupies on one line.
function stringWidth(str) {
  if (typeof str !== 'string' || str === '') return 0;
  const plain = stripAnsi(str);
  if (ASCII_PRINTABLE_REGEX.test(plain)) return plain.length;
  let width = 0;
  for (const cluster of splitGraphemes(plain)) width += graphemeWidth(cluster);
  return width;
}

// Split a string into ANSI escape tokens and visible text tokens.
function tokenizeAnsi(str) {
  const tokens = [];
  const re = new RegExp(ANSI_REGEX.source, 'g');
  let last = 0;
  let m;
  while ((m = re.exec(str)) !== null) {
    if (m.index > last) tokens.push({ text: str.slice(last, m.index) });
    tokens.push({ ansi: m[0] });
    last = m.index + m[0].length;
    if (m[0].length === 0) re.lastIndex++;
  }
  if (last < str.length) tokens.push({ text: str.slice(last) });
  return tokens;
}

// Longest prefix of `str` that fits in `max` cells. ANSI-aware: escape codes
// are kept, and a reset is appended if any were seen.
function takeWidth(str, max) {
  let out = '';
  let used = 0;
  let sawAnsi = false;
  for (const token of tokenizeAnsi(str)) {
    if (token.ansi) {
      out += token.ansi;
      sawAnsi = true;
      continue;
    }
    for (const cluster of splitGraphemes(token.text)) {
      const w = graphemeWidth(cluster);
      if (used + w > max) return { text: out, width: used, sawAnsi, cut: true };
      out += cluster;
      used += w;
    }
  }
  return { text: out, width: used, sawAnsi, cut: false };
}

// Fit `str` into `width` cells, ending with `ellipsis` when shortened. The
// result never exceeds `width` cells.
function truncate(str, width, ellipsis = '…') {
  if (typeof str !== 'string') return '';
  if (!(width > 0)) return '';
  if (stringWidth(str) <= width) return str;
  const ellipsisWidth = stringWidth(ellipsis);
  const budget = ellipsisWidth <= width ? width - ellipsisWidth : width;
  const head = takeWidth(str, budget);
  const tail = ellipsisWidth <= width ? ellipsis : '';
  return head.text + tail + (head.sawAnsi ? '\u001B[0m' : '');
}

// Fit plain `str` into `width` cells keeping its END (for input fields).
function truncateStart(str, width, ellipsis = '…') {
  if (typeof str !== 'string') return '';
  if (!(width > 0)) return '';
  if (stringWidth(str) <= width) return str;
  const ellipsisWidth = stringWidth(ellipsis);
  const budget = Math.max(0, width - ellipsisWidth);
  const clusters = splitGraphemes(str);
  let used = 0;
  let i = clusters.length;
  while (i > 0) {
    const w = graphemeWidth(clusters[i - 1]);
    if (used + w > budget) break;
    used += w;
    i--;
  }
  return (ellipsisWidth <= width ? ellipsis : '') + clusters.slice(i).join('');
}

// Right-pad with spaces to `width` cells (never truncates).
function padEnd(str, width) {
  return str + ' '.repeat(Math.max(0, width - stringWidth(str)));
}

// Remove the last user-perceived character (Backspace in an input field).
function dropLastGrapheme(str) {
  const clusters = splitGraphemes(str);
  clusters.pop();
  return clusters.join('');
}

// Break a word into pieces of at most `firstWidth` cells for the first piece
// and `width` cells for the rest. A single grapheme wider than the limit
// (a wide character on a 1-cell line) still gets a piece of its own.
function hardBreak(word, firstWidth, width = firstWidth) {
  const pieces = [];
  let current = '';
  let used = 0;
  for (const cluster of splitGraphemes(word)) {
    const w = graphemeWidth(cluster);
    const limit = pieces.length === 0 ? firstWidth : width;
    if (used + w > limit && current !== '') {
      pieces.push(current);
      current = '';
      used = 0;
    }
    current += cluster;
    used += w;
  }
  if (current !== '') pieces.push(current);
  return pieces;
}

function wrapParagraph(line, width) {
  const out = [];
  let current = '';
  let currentWidth = 0;
  let pendingSpace = '';
  const tokens = line.match(/\S+|\s+/g) || [];

  for (const token of tokens) {
    if (/^\s/.test(token)) {
      if (current === '' && out.length === 0) {
        // Leading indentation of the paragraph is preserved, bounded by
        // width (not length: U+3000 and friends are two cells wide).
        const indent = takeWidth(token, Math.max(0, width - 1));
        current = indent.text;
        currentWidth = indent.width;
      } else if (current !== '') {
        pendingSpace = token;
      }
      continue;
    }

    const wordWidth = stringWidth(token);
    const spaceWidth = current === '' ? 0 : stringWidth(pendingSpace);
    if (currentWidth + spaceWidth + wordWidth <= width) {
      current += (current === '' ? '' : pendingSpace) + token;
      currentWidth += spaceWidth + wordWidth;
      pendingSpace = '';
      continue;
    }

    if (current.trim() !== '') {
      out.push(current.replace(/\s+$/, ''));
      current = '';
      currentWidth = 0;
    }
    pendingSpace = '';

    if (currentWidth + wordWidth <= width) {
      current += token;
      currentWidth += wordWidth;
    } else {
      // Only indentation can be left on the line here. Keep it when the
      // word's first character fits after it; otherwise drop it, so a wide
      // character never pushes the line past `width`.
      let room = width - currentWidth;
      if (currentWidth > 0 && graphemeWidth(splitGraphemes(token)[0]) > room) {
        current = '';
        currentWidth = 0;
        room = width;
      }
      const pieces = hardBreak(token, Math.max(1, room), width);
      const prefix = current;
      current = '';
      currentWidth = 0;
      pieces.forEach((piece, idx) => {
        const text = idx === 0 ? prefix + piece : piece;
        if (idx < pieces.length - 1) {
          out.push(text);
        } else {
          current = text;
          currentWidth = stringWidth(text);
        }
      });
    }
  }
  out.push(current.replace(/\s+$/, ''));
  return out;
}

// Word-wrap plain text to `width` cells per line. Explicit newlines are kept,
// words wider than the line (or unspaced CJK runs) are broken by grapheme.
function wrapText(text, width) {
  if (typeof text !== 'string' || text === '') return [''];
  const w = Math.max(1, Math.floor(width) || 1);
  const lines = [];
  for (const paragraph of text.split('\n')) {
    if (paragraph.trim() === '') {
      lines.push('');
      continue;
    }
    lines.push(...wrapParagraph(paragraph, w));
  }
  return lines;
}

// Number of terminal rows `text` occupies when printed at column 0 of a
// terminal `termWidth` cells wide. Simulates auto-wrap, including a wide
// character that does not fit in the last column moving to the next row.
function getVisualRowCount(text, termWidth) {
  const width = (termWidth && termWidth > 0) ? Math.floor(termWidth) : 80;
  if (typeof text !== 'string') return 0;
  let rows = 0;
  for (const line of text.split('\n')) {
    const plain = stripAnsi(line);
    if (ASCII_PRINTABLE_REGEX.test(plain)) {
      rows += Math.max(1, Math.ceil(plain.length / width));
      continue;
    }
    let lineRows = 1;
    let col = 0;
    for (const cluster of splitGraphemes(plain)) {
      const w = graphemeWidth(cluster);
      if (w === 0) continue;
      if (col + w > width) {
        lineRows++;
        col = Math.min(w, width);
      } else {
        col += w;
      }
    }
    rows += lineRows;
  }
  return rows;
}

// Neutralise untrusted text (skill names, descriptions, SKILL.md bodies)
// before it is written to the terminal: escape sequences are removed whole,
// remaining C0/C1 control characters and bidi overrides are dropped, CR/CRLF
// become LF and tabs become two spaces. Newlines are preserved.
//
// Linear in the input length; callers bound the length of untrusted text
// with clampLength() first (toSingleLine does so itself).
function sanitizeTerminalInput(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(STRING_SEQUENCE_REGEX, '')
    .replace(ANSI_REGEX, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g, '')
    .replace(BIDI_CONTROL_REGEX, '');
}

// First `max` UTF-16 units of `text`, without splitting a surrogate pair.
function clampLength(text, max) {
  if (typeof text !== 'string' || !(text.length > max)) return text;
  let end = Math.max(0, Math.floor(max));
  const last = text.charCodeAt(end - 1);
  if (last >= 0xD800 && last <= 0xDBFF) end--;
  return text.slice(0, end);
}

// sanitizeTerminalInput, then collapse all whitespace (incl. newlines) so the
// text is safe to print on a single row. Input is clamped to
// MAX_SINGLE_LINE_INPUT first: no row is wider than that, and it keeps the
// cost of sanitizing hostile names/descriptions bounded.
function toSingleLine(text) {
  if (typeof text !== 'string') return '';
  return sanitizeTerminalInput(clampLength(text, MAX_SINGLE_LINE_INPUT)).replace(/\s+/g, ' ').trim();
}

// Filter a keypress `str` (one character, or a pasted chunk) down to the
// printable characters that may be appended to a search query: any script,
// accents and emoji are accepted; escape sequences, control characters, line
// separators, bidi overrides and lone surrogates are dropped.
function sanitizeQueryInput(str) {
  if (typeof str !== 'string' || str === '') return '';
  return str
    .replace(STRING_SEQUENCE_REGEX, '')
    .replace(ANSI_REGEX, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Cs}]/gu, '')
    .replace(BIDI_CONTROL_REGEX, '');
}

module.exports = {
  ANSI_REGEX,
  stripAnsi,
  stringWidth,
  splitGraphemes,
  truncate,
  truncateStart,
  padEnd,
  dropLastGrapheme,
  wrapText,
  getVisualRowCount,
  sanitizeTerminalInput,
  sanitizeQueryInput,
  toSingleLine,
  clampLength,
  MAX_SINGLE_LINE_INPUT
};
