// Neutralise untrusted text (skill names, descriptions, SKILL.md bodies,
// source names/URLs, error messages, folder names) before it reaches a
// terminal.
//
// Removed:
//   - escape sequences, whole: CSI (ESC [ / 0x9B ... final byte), string
//     sequences OSC/DCS/SOS/PM/APC (ESC ] P X ^ _ / 0x9D 0x90 0x98 0x9E 0x9F)
//     up to their terminator (BEL, ESC \ or 0x9C), and two-character /
//     nF escapes (ESC 7, ESC c, ESC ( B, ...);
//   - every other C0/C1 control character except \n and \t (so also CR and
//     DEL);
//   - bidi override/isolate characters ("Trojan Source" reordering).
//
// A string sequence without a terminator only loses its introducer: its
// payload stays as plain (harmless) text.
//
// Single pass, linear time: no regex scans ahead for a terminator, and once
// one scan has found no terminator, later unterminated introducers are not
// rescanned (200 KB of "\x1b]" must not take quadratic time).

const ESC = 0x1b;
const BEL = 0x07;
const ST = 0x9c;
const C1_CSI = 0x9b;
const BACKSLASH = 0x5c;
const LEFT_BRACKET = 0x5b;

// Cheap pre-check: text without any of these is returned unchanged.
// eslint-disable-next-line no-control-regex
const UNSAFE_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F‪-‮⁦-⁩]/;

function isStringIntroducerAfterEsc(code) {
  // ] OSC, P DCS, X SOS, ^ PM, _ APC
  return code === 0x5d || code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f;
}

function isC1StringIntroducer(code) {
  return code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f;
}

function isUnsafe(code) {
  if (code < 0x20) return code !== 0x0a && code !== 0x09;
  if (code >= 0x7f && code <= 0x9f) return true;
  return (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
}

function sanitizeText(input) {
  if (input === null || input === undefined) return '';
  const s = String(input);
  if (!UNSAFE_RE.test(s)) return s;

  const n = s.length;
  const parts = [];
  let runStart = 0;
  let i = 0;
  // Smallest index from which no string terminator exists (Infinity until a
  // scan proves it). Keeps unterminated sequences linear overall.
  let noTerminatorFrom = Infinity;

  // Index just past the terminator of a string sequence whose payload starts
  // at `start`, or -1 if it is unterminated.
  const endOfString = (start) => {
    if (start >= noTerminatorFrom) return -1;
    for (let j = start; j < n; j++) {
      const c = s.charCodeAt(j);
      if (c === BEL || c === ST) return j + 1;
      if (c === ESC && j + 1 < n && s.charCodeAt(j + 1) === BACKSLASH) return j + 2;
    }
    noTerminatorFrom = start;
    return -1;
  };

  // Index just past a CSI sequence whose parameters start at `start`, or -1
  // if it is malformed (then only the introducer is dropped).
  const endOfCsi = (start) => {
    let j = start;
    while (j < n) {
      const c = s.charCodeAt(j);
      if (c < 0x30 || c > 0x3f) break; // parameter bytes
      j++;
    }
    while (j < n) {
      const c = s.charCodeAt(j);
      if (c < 0x20 || c > 0x2f) break; // intermediate bytes
      j++;
    }
    if (j < n) {
      const c = s.charCodeAt(j);
      if (c >= 0x40 && c <= 0x7e) return j + 1; // final byte
    }
    return -1;
  };

  while (i < n) {
    const code = s.charCodeAt(i);
    if (!isUnsafe(code)) {
      i++;
      continue;
    }
    if (i > runStart) parts.push(s.slice(runStart, i));

    let next = i + 1; // default: drop this one character
    if (code === ESC && i + 1 < n) {
      const c = s.charCodeAt(i + 1);
      if (c === LEFT_BRACKET) {
        const end = endOfCsi(i + 2);
        next = end === -1 ? i + 2 : end;
      } else if (isStringIntroducerAfterEsc(c)) {
        const end = endOfString(i + 2);
        next = end === -1 ? i + 2 : end;
      } else if (c >= 0x20 && c <= 0x2f) {
        // nF escape: intermediates then one final byte (ESC ( B, ESC # 8, ...)
        let j = i + 1;
        while (j < n && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x2f) j++;
        if (j < n && s.charCodeAt(j) >= 0x30 && s.charCodeAt(j) <= 0x7e) j++;
        next = j;
      } else if (c >= 0x30 && c <= 0x7e) {
        next = i + 2; // two-character escape (ESC 7, ESC c, ESC =, ...)
      }
    } else if (code === C1_CSI) {
      const end = endOfCsi(i + 1);
      next = end === -1 ? i + 1 : end;
    } else if (isC1StringIntroducer(code)) {
      const end = endOfString(i + 1);
      next = end === -1 ? i + 1 : end;
    }
    i = next;
    runStart = i;
  }
  if (runStart < n) parts.push(s.slice(runStart));
  return parts.join('');
}

// sanitizeText, then collapse all whitespace (newlines and tabs included) so
// the result is safe to show on one row (list entries, prompts, notes).
function sanitizeLine(input) {
  return sanitizeText(input).replace(/\s+/g, ' ').trim();
}

module.exports = { sanitizeText, sanitizeLine };
