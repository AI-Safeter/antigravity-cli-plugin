import { describe, it, expect } from 'vitest';
const { sanitizeText, sanitizeLine } = require('./sanitize');
const { createOutput, createStyler, renderSafe, colorLevelFor, stringifyJson } = require('./output');

const ESC = '\u001b';
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;

describe('sanitizeText', () => {
  it('returns plain text unchanged and maps null/undefined to ""', () => {
    expect(sanitizeText('plain text, ünïcödé, 中文, 🙂')).toBe('plain text, ünïcödé, 中文, 🙂');
    expect(sanitizeText(null)).toBe('');
    expect(sanitizeText(undefined)).toBe('');
    expect(sanitizeText(42)).toBe('42');
  });

  it('removes CSI sequences whole (SGR, cursor movement, erase, private modes)', () => {
    expect(sanitizeText(`a${ESC}[31mred${ESC}[0m b`)).toBe('ared b');
    expect(sanitizeText(`${ESC}[2J${ESC}[H${ESC}[?25l${ESC}[1;31;4mx`)).toBe('x');
    expect(sanitizeText(`a\u009b31mb`)).toBe('ab'); // 8-bit CSI
    expect(sanitizeText(`a${ESC}[38;2;255;0;0mb`)).toBe('ab');
  });

  it('removes OSC/DCS/SOS/PM/APC strings with their payload', () => {
    // OSC 52 clipboard write (the reported repro), BEL and ST terminated
    expect(sanitizeText(`x${ESC}]52;c;cm0gLXJmIH4K\u0007y`)).toBe('xy');
    expect(sanitizeText(`x${ESC}]0;title${ESC}\\y`)).toBe('xy');
    expect(sanitizeText(`x${ESC}]8;;https://evil${ESC}\\link${ESC}]8;;${ESC}\\y`)).toBe('xlinky');
    expect(sanitizeText(`x${ESC}P1;2|payload${ESC}\\y`)).toBe('xy');
    expect(sanitizeText(`x${ESC}Xsos${ESC}\\y${ESC}^pm\u0007z${ESC}_apc\u009cw`)).toBe('xyzw');
    expect(sanitizeText(`x\u009d52;c;Zm9v\u0007y\u0090dcs\u009cz`)).toBe('xyz'); // 8-bit introducers
  });

  it('drops only the introducer of an unterminated string (payload is inert text)', () => {
    expect(sanitizeText(`x${ESC}]52;c;Zm9v`)).toBe('x52;c;Zm9v');
    expect(sanitizeText(`a${ESC}]b${ESC}]c`)).toBe('abc');
  });

  it('removes two-character and nF escapes', () => {
    expect(sanitizeText(`a${ESC}cb${ESC}7c${ESC}8d`)).toBe('abcd');
    expect(sanitizeText(`a${ESC}(Bb${ESC}#8c`)).toBe('abc');
    expect(sanitizeText(`a${ESC}`)).toBe('a');
    expect(sanitizeText(`a${ESC}${ESC}[1mb`)).toBe('ab');
  });

  it('removes C0/C1 controls and DEL but keeps newlines and tabs', () => {
    expect(sanitizeText('a\u0000b\u0007c\u0008d\re\u007ff\u0085g\u009fh')).toBe('abcdefgh');
    expect(sanitizeText('line 1\r\nline\t2\n')).toBe('line 1\nline\t2\n');
  });

  it('removes bidi overrides and isolates', () => {
    expect(sanitizeText('a‮evil‬b⁦c⁩')).toBe('aevilbc');
  });

  it('never leaves an escape or control character behind', () => {
    const nasty = [
      `${ESC}[`, `${ESC}]`, `${ESC}P`, `\u009b`, `\u009d`, `${ESC}[1;`, `${ESC}[?`, `${ESC}(`,
      `${ESC}]x${ESC}`, `\u0007`, `${ESC}\\`, '\r', '\u0085'
    ];
    for (const a of nasty) {
      for (const b of nasty) {
        const out = sanitizeText(`p${a}q${b}r`);
        expect(out).not.toContain(ESC);
        expect(out).not.toMatch(CONTROL);
      }
    }
  });

  it('is linear time on pathological input (200 KB in < 100 ms)', () => {
    const cases = [
      `${ESC}]`.repeat(100000),
      `${ESC}P`.repeat(100000),
      '\u009d'.repeat(200000),
      `${ESC}[`.repeat(100000),
      `${ESC}[${'1;'.repeat(100000)}`,
      `${ESC}]${'a'.repeat(200000)}`,
      `${ESC}]a`.repeat(66666) + '\u0007'
    ];
    for (const input of cases) {
      const start = process.hrtime.bigint();
      const out = sanitizeText(input);
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      expect(out).not.toContain(ESC);
      expect(ms).toBeLessThan(100);
    }
  });
});

describe('sanitizeLine', () => {
  it('collapses whitespace and newlines into single spaces', () => {
    expect(sanitizeLine('  multi\nline\t\ttext \r\n end ')).toBe('multi line text end');
    expect(sanitizeLine(`a${ESC}]52;c;x\u0007\nb`)).toBe('a b');
    expect(sanitizeLine(null)).toBe('');
  });
});

function stream(isTTY) {
  const chunks = [];
  return { isTTY, columns: 80, chunks, write: (s) => { chunks.push(String(s)); return true; }, text: () => chunks.join('') };
}

describe('output colors survive the central sanitizer', () => {

  it('createStyler chains like chalk and is a no-op without colors', () => {
    const plain = createStyler(0);
    expect(plain.bold.cyan('x')).toBe('x');
    expect(plain.green(3)).toBe('3');
    const colored = createStyler(1);
    expect(renderSafe(colored.bold.cyan('x'), true)).toBe(`${ESC}[1m${ESC}[36mx${ESC}[39m${ESC}[22m`);
    expect(renderSafe(colored.red('x'), false)).toBe('x');
    expect(colored.green('')).toBe('');
  });

  it('re-opens an outer style closed by a nested one', () => {
    const c = createStyler(1);
    expect(renderSafe(c.dim(`a ${c.bold('b')} c`), true))
      .toBe(`${ESC}[2ma ${ESC}[1mb${ESC}[22m${ESC}[2m c${ESC}[22m`);
  });

  it('print/warn/error/info strip untrusted sequences but keep their own colors', () => {
    const stdout = stream(true);
    const stderr = stream(true);
    const out = createOutput({ stdout, stderr, env: { FORCE_COLOR: '1' } });
    const evil = `${ESC}]52;c;Zm9v\u0007${ESC}[2J\u0000`;
    out.print(`${out.c.green('ok')} ${evil}done`);
    out.warn(`warn ${evil}`);
    out.info(`info ${evil}`);
    out.error(`bad ${evil}`, `hint ${evil}`);
    expect(stdout.text()).toBe(`${ESC}[32mok${ESC}[39m done\n`);
    const err = stderr.text();
    expect(err).toContain(`${ESC}[33mwarn ${ESC}[39m`);
    expect(err).toContain(`${ESC}[31m${ESC}[1merror:${ESC}[22m${ESC}[39m bad`);
    expect(err).toContain('hint \n');
    expect(err).not.toContain(`${ESC}]`);
    expect(err).not.toContain(`${ESC}[2J`);
    expect(err).not.toContain('\u0000');
  });

  it('drops color markers on streams without colors', () => {
    const stdout = stream(false);
    const stderr = stream(false);
    const out = createOutput({ stdout, stderr, env: {} });
    out.print(out.c.green('x'));
    out.warn('w');
    expect(stdout.text()).toBe('x\n');
    expect(stderr.text()).toBe('w\n');
  });

  it('an untrusted string cannot forge a color marker', () => {
    const stdout = stream(true);
    const out = createOutput({ stdout, stderr: stream(true), env: { FORCE_COLOR: '1' } });
    // Markers carry a per-process random nonce; a guessed one stays text.
    out.print('{0123456789abcdef01:31}text');
    expect(stdout.text()).toBe('{0123456789abcdef01:31}text\n');
  });

  it('emitJson round-trips the data exactly', () => {
    const stdout = stream(false);
    const out = createOutput({ json: true, stdout, stderr: stream(false), env: {} });
    out.emitJson({ d: `a${ESC}]52;c;x\u0007` });
    expect(JSON.parse(stdout.text())).toEqual({ d: `a${ESC}]52;c;x\u0007` });
  });
});

describe('--json output escapes terminal-active code points', () => {
  // Everything JSON.stringify leaves raw that a terminal (or a bidi-aware
  // viewer) acts on.
  const ACTIVE = [
    0x7f, ...Array.from({ length: 0x20 }, (_, i) => 0x80 + i),
    0x061c, 0x200e, 0x200f, 0x2028, 0x2029,
    0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069
  ].map(cp => String.fromCharCode(cp));
  // Raw control/bidi characters; \n is the pretty-printer's own line break.
  const RAW_ACTIVE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
  // C1 OSC 52 clipboard write, terminated by C1 ST: xterm-class terminals
  // execute it if printed raw.
  const C1_OSC52 = '\u009d52;c;cm0gLXJmIH4K\u009c';

  it('keeps the parsed value identical and emits no raw control/bidi character', () => {
    const data = {
      id: 'evil',
      description: `x${C1_OSC52}y \u009b31mred ${ESC}]52;c;Zm9v\u0007 \u202eevil\u202c a\u2028b\u2029c`,
      all: ACTIVE.join(''),
      [`key\u0085${ESC}`]: [`\\${'\u0085'}`, '"\u009b"', 'ünïcödé 中文 🙂', 1, null, true]
    };
    const text = stringifyJson(data);
    expect(JSON.parse(text)).toEqual(data);
    expect(text).not.toMatch(RAW_ACTIVE);
    for (const ch of ACTIVE) expect(text).not.toContain(ch);
    expect(text).toContain('x\\u009d52;c;cm0gLXJmIH4K\\u009cy');
    expect(text).toContain('\\u202eevil\\u202c');
    expect(text).toContain('ünïcödé 中文 🙂');
    // Formatting is unchanged apart from the escapes.
    expect(stringifyJson({ a: [1] })).toBe(JSON.stringify({ a: [1] }, null, 2));
    expect(stringifyJson(undefined)).toBe('null');
  });

  it('emitJson writes the escaped document', () => {
    const stdout = stream(true);
    const out = createOutput({ json: true, stdout, stderr: stream(true), env: { FORCE_COLOR: '3' } });
    const data = { description: `a${C1_OSC52}b\u2028\u202e` };
    out.emitJson(data);
    const text = stdout.text();
    for (const ch of ACTIVE) expect(text).not.toContain(ch);
    expect(text).not.toContain(ESC);
    expect(text.endsWith('}\n')).toBe(true);
    expect(JSON.parse(text)).toEqual(data);
  });
});

describe('color level', () => {
  const tty = { isTTY: true };
  const pipe = { isTTY: false };

  it('honors a detected level of 0 on a TTY (no `|| 1` upgrade)', () => {
    expect(colorLevelFor(tty, {}, 0)).toBe(0);
    expect(colorLevelFor(tty, {}, 1)).toBe(1);
    expect(colorLevelFor(tty, {}, 3)).toBe(3);
    expect(colorLevelFor(pipe, {}, 3)).toBe(0);
  });

  it('FORCE_COLOR=0/false, TERM=dumb and NO_COLOR disable colors on a TTY', () => {
    for (const env of [{ FORCE_COLOR: '0' }, { FORCE_COLOR: 'false' }, { TERM: 'dumb' }, { NO_COLOR: '1' }, { NO_COLOR: '1', FORCE_COLOR: '1' }]) {
      expect(colorLevelFor(tty, env, 2), JSON.stringify(env)).toBe(0);
    }
    // NO_COLOR must be non-empty to count
    expect(colorLevelFor(tty, { NO_COLOR: '' }, 2)).toBe(2);
  });

  it('FORCE_COLOR=1..3/true enables colors even on pipes and TERM=dumb', () => {
    expect(colorLevelFor(pipe, { FORCE_COLOR: '1' }, 0)).toBe(1);
    expect(colorLevelFor(pipe, { FORCE_COLOR: 'true' }, 0)).toBe(1);
    expect(colorLevelFor(pipe, { FORCE_COLOR: '' }, 0)).toBe(1);
    expect(colorLevelFor(pipe, { FORCE_COLOR: '2' }, 0)).toBe(2);
    expect(colorLevelFor(pipe, { FORCE_COLOR: '9' }, 0)).toBe(3);
    expect(colorLevelFor(tty, { FORCE_COLOR: '1', TERM: 'dumb' }, 0)).toBe(1);
    expect(colorLevelFor(tty, { FORCE_COLOR: '1' }, 3)).toBe(3);
    // not a number: ignored, as supports-color does
    expect(colorLevelFor(pipe, { FORCE_COLOR: 'yes' }, 0)).toBe(0);
  });

  it('createOutput emits no SGR codes on a TTY when chalk detects no color support', () => {
    const chalk = require('chalk');
    const saved = [chalk.level, chalk.stderr.level];
    try {
      chalk.level = 0;
      chalk.stderr.level = 0;
      const stdout = stream(true);
      const stderr = stream(true);
      const out = createOutput({ stdout, stderr, env: {} });
      out.print(out.c.green('ok'));
      out.warn('careful');
      out.error('bad');
      expect(stdout.text()).toBe('ok\n');
      expect(stderr.text()).not.toContain(ESC);

      chalk.level = 1;
      chalk.stderr.level = 1;
      for (const env of [{ FORCE_COLOR: '0' }, { TERM: 'dumb' }, { NO_COLOR: '1' }]) {
        const o = stream(true);
        const e = stream(true);
        const quiet = createOutput({ stdout: o, stderr: e, env });
        quiet.print(quiet.c.green('ok'));
        quiet.warn('careful');
        expect(o.text() + e.text(), JSON.stringify(env)).not.toContain(ESC);
      }

      const o = stream(true);
      const e = stream(true);
      const colored = createOutput({ stdout: o, stderr: e, env: { TERM: 'xterm-256color' } });
      colored.print(colored.c.green('ok'));
      colored.warn('careful');
      expect(o.text()).toBe(`${ESC}[32mok${ESC}[39m\n`);
      expect(e.text()).toBe(`${ESC}[33mcareful${ESC}[39m\n`);
    } finally {
      [chalk.level, chalk.stderr.level] = saved;
    }
  });
});
