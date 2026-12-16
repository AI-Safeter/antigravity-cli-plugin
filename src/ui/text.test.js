import { describe, it, expect } from 'vitest';
const {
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
  clampLength
} = require('./text');

// Deterministic PRNG for the fuzz tests.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ESC_OR_C1 = /[\u001B\u0080-\u009F]/;
const elapsed = (fn) => {
  const t = process.hrtime.bigint();
  const out = fn();
  return { out, ms: Number(process.hrtime.bigint() - t) / 1e6 };
};

const RED = (s) => `\u001B[31m${s}\u001B[39m`;

const SAMPLES = [
  'plain ascii text that is fairly long',
  '한국어 스킬 검색을 지원합니다',
  '日本語のテキストを正しく折り返す',
  'emoji 😀 rocket 🚀 family 👨‍👩‍👧 flag 🇰🇷',
  'café crème brûlée',
  'mixed 漢字 and ascii and ｶﾀｶﾅ',
  RED('colored 한국어 text')
];

describe('stringWidth', () => {
  it('counts ASCII by length', () => {
    expect(stringWidth('')).toBe(0);
    expect(stringWidth('hello')).toBe(5);
  });

  it('counts East Asian wide and fullwidth characters as 2', () => {
    expect(stringWidth('한국어')).toBe(6);
    expect(stringWidth('日本語')).toBe(6);
    expect(stringWidth('ひらがな')).toBe(8);
    expect(stringWidth('ＡＢ')).toBe(4);
    expect(stringWidth('　')).toBe(2); // ideographic space
  });

  it('counts halfwidth katakana and box drawing / UI symbols as 1', () => {
    expect(stringWidth('ｱｲ')).toBe(2);
    expect(stringWidth('✔◆❯━╭│⌕…●○')).toBe(10);
  });

  it('counts emoji (including sequences) as 2', () => {
    expect(stringWidth('😀')).toBe(2);
    expect(stringWidth('🚀')).toBe(2);
    expect(stringWidth('👍🏽')).toBe(2);
    expect(stringWidth('👨‍👩‍👧')).toBe(2);
    expect(stringWidth('🇰🇷')).toBe(2);
    expect(stringWidth('1️⃣')).toBe(2);
    expect(stringWidth('a😀b')).toBe(4);
  });

  it('counts combining marks and zero-width characters as 0', () => {
    expect(stringWidth('é')).toBe(1);
    expect(stringWidth('a​b')).toBe(2);
    expect(stringWidth('﻿')).toBe(0);
    // Conjoining Hangul jamo render as one syllable.
    expect(stringWidth('한')).toBe(2);
  });

  it('ignores ANSI escape sequences', () => {
    expect(stringWidth(RED('abc'))).toBe(3);
    expect(stringWidth(RED('한글'))).toBe(4);
    expect(stringWidth('\u001B[1m\u001B[38;2;34;211;238mX\u001B[39m\u001B[22m')).toBe(1);
  });

  it('treats control characters as 0', () => {
    expect(stringWidth('a\nb')).toBe(2);
    expect(stringWidth('\u0007')).toBe(0);
  });
});

describe('stripAnsi / splitGraphemes', () => {
  it('strips SGR codes', () => {
    expect(stripAnsi(RED('x'))).toBe('x');
  });

  it('keeps user-perceived characters together', () => {
    expect(splitGraphemes('é👨‍👩‍👧🇰🇷a')).toEqual(['é', '👨‍👩‍👧', '🇰🇷', 'a']);
  });
});

describe('truncate', () => {
  it('returns the input unchanged when it fits', () => {
    expect(truncate('hello', 5)).toBe('hello');
    expect(truncate('한국', 4)).toBe('한국');
  });

  it('adds an ellipsis when shortened', () => {
    expect(truncate('hello world', 8)).toBe('hello w…');
    expect(truncate('한국어입니다', 7)).toBe('한국어…');
  });

  it('never splits a wide character to fill an odd column', () => {
    expect(truncate('한국어입니다', 6)).toBe('한국…');
    expect(stringWidth(truncate('한국어입니다', 6))).toBe(5);
  });

  it('never exceeds the requested width', () => {
    for (const s of SAMPLES) {
      for (let w = 0; w <= 40; w++) {
        expect(stringWidth(truncate(s, w))).toBeLessThanOrEqual(w);
      }
    }
  });

  it('handles degenerate widths', () => {
    expect(truncate('abc', 0)).toBe('');
    expect(truncate('abc', -5)).toBe('');
    expect(truncate('한국', 1)).toBe('…');
    expect(truncate(undefined, 5)).toBe('');
  });

  it('keeps ANSI codes and closes them with a reset', () => {
    const out = truncate(RED('abcdefgh'), 4);
    expect(stripAnsi(out)).toBe('abc…');
    expect(out.endsWith('\u001B[0m')).toBe(true);
  });

  it('does not split emoji sequences', () => {
    expect(truncate('ab👨‍👩‍👧cd', 4)).toBe('ab…');
    expect(truncate('ab👨‍👩‍👧cd', 5)).toBe('ab👨‍👩‍👧…');
  });
});

describe('truncateStart', () => {
  it('keeps the end of the string', () => {
    expect(truncateStart('abcdefgh', 4)).toBe('…fgh');
    expect(truncateStart('한국어검색', 5)).toBe('…검색');
    expect(truncateStart('short', 10)).toBe('short');
  });

  it('never exceeds the requested width', () => {
    for (const s of SAMPLES.map(stripAnsi)) {
      for (let w = 0; w <= 30; w++) {
        expect(stringWidth(truncateStart(s, w))).toBeLessThanOrEqual(w);
      }
    }
  });
});

describe('padEnd / dropLastGrapheme', () => {
  it('pads by display width', () => {
    expect(padEnd('한', 4)).toBe('한  ');
    expect(padEnd('abcdef', 3)).toBe('abcdef');
  });

  it('removes a whole grapheme', () => {
    expect(dropLastGrapheme('ab😀')).toBe('ab');
    expect(dropLastGrapheme('한국')).toBe('한');
    expect(dropLastGrapheme('café')).toBe('caf');
    expect(dropLastGrapheme('👨‍👩‍👧')).toBe('');
    expect(dropLastGrapheme('')).toBe('');
  });
});

describe('wrapText', () => {
  it('word-wraps ASCII text', () => {
    expect(wrapText('the quick brown fox jumps', 10)).toEqual(['the quick', 'brown fox', 'jumps']);
  });

  it('keeps explicit newlines and blank lines', () => {
    expect(wrapText('a\n\nb', 10)).toEqual(['a', '', 'b']);
  });

  it('breaks words longer than the width', () => {
    expect(wrapText('abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij']);
  });

  it('breaks unspaced CJK text by display width', () => {
    const lines = wrapText('日本語のテキストを正しく折り返す', 10);
    for (const l of lines) expect(stringWidth(l)).toBeLessThanOrEqual(10);
    expect(lines.join('')).toBe('日本語のテキストを正しく折り返す');
  });

  it('never produces a line wider than the width and loses no content', () => {
    for (const s of SAMPLES.map(stripAnsi)) {
      for (let w = 2; w <= 30; w++) {
        const lines = wrapText(s, w);
        for (const l of lines) expect(stringWidth(l)).toBeLessThanOrEqual(w);
        expect(lines.join('').replace(/\s+/g, '')).toBe(s.replace(/\s+/g, ''));
      }
    }
  });

  it('preserves leading indentation of a paragraph', () => {
    expect(wrapText('    indented code', 40)).toEqual(['    indented code']);
  });

  it('returns a single empty line for empty input', () => {
    expect(wrapText('', 10)).toEqual(['']);
  });

  it('drops indentation rather than overflow when a wide character follows it', () => {
    expect(wrapText(' 한 x', 2)).toEqual(['한', 'x']);
    expect(wrapText('   👨‍👩‍👧b', 4)).toEqual(['👨‍👩‍👧b']);
    expect(wrapText('  한', 4)).toEqual(['  한']); // indentation kept when it fits
    expect(wrapText('\u3000\u3000\u3000ab', 4)).toEqual(['\u3000ab']);
  });

  it('fuzz: random spaces, CJK and emoji never overflow and lose no content', () => {
    const pool = ['a', 'b', 'xy', ' ', '  ', '\u3000', '한', '글', '漢', 'ｱ', '😀', '👨‍👩‍👧', '❤️', 'é', '—', '\u200B'];
    const rand = mulberry32(42);
    for (let i = 0; i < 3000; i++) {
      let s = '';
      const n = Math.floor(rand() * 40);
      for (let j = 0; j < n; j++) s += pool[Math.floor(rand() * pool.length)];
      const width = 2 + Math.floor(rand() * 20);
      const lines = wrapText(s, width);
      for (const l of lines) expect(stringWidth(l), `${JSON.stringify(s)} @${width}`).toBeLessThanOrEqual(width);
      expect(lines.join('').replace(/\s+/g, '')).toBe(s.replace(/\s+/g, ''));
    }
  });
});

describe('getVisualRowCount', () => {
  it('counts one row per short line', () => {
    expect(getVisualRowCount('a\nb\nc', 80)).toBe(3);
    expect(getVisualRowCount('', 80)).toBe(1);
  });

  it('counts wrapped ASCII lines', () => {
    expect(getVisualRowCount('x'.repeat(80), 80)).toBe(1);
    expect(getVisualRowCount('x'.repeat(81), 80)).toBe(2);
  });

  it('uses display width for wide characters', () => {
    // 41 Hangul syllables = 82 columns -> wraps on an 80 column terminal.
    expect(getVisualRowCount('한'.repeat(40), 80)).toBe(1);
    expect(getVisualRowCount('한'.repeat(41), 80)).toBe(2);
    expect(getVisualRowCount('😀'.repeat(41), 80)).toBe(2);
  });

  it('accounts for a wide character that cannot fit in the last column', () => {
    // Width 5: "한한" uses 4 columns, the third syllable wraps leaving a gap.
    expect(getVisualRowCount('한한한', 5)).toBe(2);
    // Width 3: each syllable needs its own row.
    expect(getVisualRowCount('한한한', 3)).toBe(3);
  });

  it('ignores ANSI codes', () => {
    expect(getVisualRowCount(RED('x'.repeat(80)), 80)).toBe(1);
  });

  it('defaults to 80 columns', () => {
    expect(getVisualRowCount('x'.repeat(81), 0)).toBe(2);
  });
});

describe('sanitizeTerminalInput', () => {
  it('removes CSI escape sequences whole', () => {
    expect(sanitizeTerminalInput('a\u001B[31mred\u001B[0m b')).toBe('ared b');
    expect(sanitizeTerminalInput('x\u001B[2J\u001B[Hy')).toBe('xy');
  });

  it('removes OSC sequences including their payload', () => {
    expect(sanitizeTerminalInput('a\u001B]0;evil title\u0007b')).toBe('ab');
    expect(sanitizeTerminalInput('a\u001B]8;;http://x\u001B\\link\u001B]8;;\u001B\\b')).toBe('alinkb');
  });

  it('removes C0/C1 control characters and bidi overrides', () => {
    expect(sanitizeTerminalInput('a\u0000b\u0007c\u009Bd‮e')).toBe('abcde');
    expect(sanitizeTerminalInput('lone\u001Besc')).toBe('loneesc');
  });

  it('keeps newlines, normalises CR and expands tabs', () => {
    expect(sanitizeTerminalInput('a\r\nb\rc\nd')).toBe('a\nb\nc\nd');
    expect(sanitizeTerminalInput('\tx')).toBe('  x');
  });

  it('keeps Unicode text intact', () => {
    expect(sanitizeTerminalInput('한국어 😀 café')).toBe('한국어 😀 café');
  });

  it('passes non-strings through', () => {
    expect(sanitizeTerminalInput(undefined)).toBe(undefined);
  });

  it('removes an unterminated string sequence to the end, and stops one at the next ESC', () => {
    expect(sanitizeTerminalInput('a\u001B]0;evil title')).toBe('a');
    expect(sanitizeTerminalInput('a\u009Dpayload\nmore')).toBe('a');
    expect(sanitizeTerminalInput('a\u001B]0;t\u001B[31mb')).toBe('ab');
    expect(sanitizeTerminalInput('a\u001BPdcs\u001B\\b\u009Fapc\u009Cc')).toBe('abc');
  });

  it('runs in linear time on hostile input (no ReDoS)', () => {
    const hostile = {
      'unterminated OSC openers': '\u001B]'.repeat(100000),
      'OSC openers with text': '\u001B]a '.repeat(50000),
      'C1 OSC run': 'Looks normal ' + '\u009D'.repeat(60000),
      'C1 OSC between words': 'word \u009D'.repeat(30000),
      'DCS openers': '\u001BP'.repeat(100000),
      'CSI parameters': '\u001B[' + ';'.repeat(200000),
      'C1 CSI parameters': '\u009B' + ';'.repeat(200000),
      'CSI openers': '\u001B['.repeat(100000),
      'OSC key/value pairs': '\u001B]' + 'a;'.repeat(100000)
    };
    for (const [label, input] of Object.entries(hostile)) {
      const { out, ms } = elapsed(() => sanitizeTerminalInput(input));
      expect(ms, label).toBeLessThan(100);
      expect(out, label).not.toMatch(ESC_OR_C1);
      const single = elapsed(() => toSingleLine(input));
      expect(single.ms, label).toBeLessThan(100);
      expect(single.out, label).not.toMatch(ESC_OR_C1);
      const query = elapsed(() => sanitizeQueryInput(input));
      expect(query.ms, label).toBeLessThan(100);
      expect(query.out, label).not.toMatch(ESC_OR_C1);
    }
  });
});

describe('toSingleLine', () => {
  it('collapses whitespace and newlines', () => {
    expect(toSingleLine('  a\n b\t\tc  ')).toBe('a b c');
    expect(toSingleLine(null)).toBe('');
  });

  it('bounds the input length before sanitizing', () => {
    expect(toSingleLine('x'.repeat(100000))).toHaveLength(2000);
    // 5000 chars in, only the first 2000 (400 "  a  " blocks) are kept.
    expect(toSingleLine('  a  '.repeat(1000))).toBe(Array(400).fill('a').join(' '));
  });
});

describe('clampLength', () => {
  it('cuts long strings without splitting a surrogate pair', () => {
    expect(clampLength('abcdef', 3)).toBe('abc');
    expect(clampLength('ab', 3)).toBe('ab');
    expect(clampLength('a😀b', 2)).toBe('a');
    expect(clampLength('a😀b', 3)).toBe('a😀');
    expect(clampLength(undefined, 3)).toBe(undefined);
  });
});

describe('sanitizeQueryInput', () => {
  it('accepts any printable Unicode', () => {
    expect(sanitizeQueryInput('a')).toBe('a');
    expect(sanitizeQueryInput('한')).toBe('한');
    expect(sanitizeQueryInput('é')).toBe('é');
    expect(sanitizeQueryInput('́')).toBe('́');
    expect(sanitizeQueryInput('😀')).toBe('😀');
    expect(sanitizeQueryInput('日本')).toBe('日本');
  });

  it('keeps the printable part of a pasted chunk', () => {
    expect(sanitizeQueryInput('react\nhooks\t')).toBe('reacthooks');
    expect(sanitizeQueryInput('검색\u001B[31m어\u001B[0m')).toBe('검색어');
  });

  it('rejects control characters and escape sequences', () => {
    expect(sanitizeQueryInput('\u001B')).toBe('');
    expect(sanitizeQueryInput('\u001B[A')).toBe('');
    expect(sanitizeQueryInput('\u0015')).toBe('');
    expect(sanitizeQueryInput('\u007F')).toBe('');
    expect(sanitizeQueryInput('\u009B')).toBe('');
    expect(sanitizeQueryInput('\uD800')).toBe('');
    expect(sanitizeQueryInput(undefined)).toBe('');
  });
});
