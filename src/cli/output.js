// Output helpers for the scripted commands.
//
// Rules:
//   - --json: exactly one JSON document on stdout, nothing else (no colors,
//     spinners or log lines). Progress/warnings are suppressed.
//   - human: results on stdout, warnings/progress/errors on stderr.
//   - Colors follow chalk's detection for each stream (supports-color: TERM,
//     COLORTERM, CI, ...): a non-TTY stream, TERM=dumb or FORCE_COLOR=0/false
//     disables them, and so does NO_COLOR (non-empty), which chalk 4 ignores.
//     FORCE_COLOR=1..3/true enables them even on pipes. Spinners only when
//     stdout and stderr are TTYs.
//   - --json text is JSON.stringify output with the terminal-active code points
//     JSON.stringify leaves raw (DEL, C1, U+2028/2029, bidi controls) escaped
//     as \uXXXX: same document when parsed, inert when printed.
//   - Everything written through print/warn/info/error/spinner passes one
//     sanitizer (src/cli/sanitize.js) that removes every escape sequence and
//     control character, so untrusted text can never drive the terminal, even
//     where a command forgot to sanitize a field.
//
// Colors therefore cannot be raw ANSI codes inside the line (the sanitizer
// would strip them). `out.c` / `out.ce` emit per-process random markers
// instead; they survive sanitizing and are turned into SGR codes afterwards.
// Untrusted text cannot forge a marker because it cannot know the nonce.

const crypto = require('crypto');
const os = require('os');
const path = require('path');
const chalk = require('chalk');
const { sanitizeText, sanitizeLine } = require('./sanitize');

function noColorRequested(env) {
  return Boolean(env && env.NO_COLOR);
}

// FORCE_COLOR as supports-color reads it: undefined when unset (or not a
// number), 0 to disable, 1..3 to force that level.
function forcedColorLevel(env) {
  if (!env || env.FORCE_COLOR === undefined || env.FORCE_COLOR === null) return undefined;
  const value = String(env.FORCE_COLOR);
  if (value === '' || value === 'true') return 1;
  if (value === 'false') return 0;
  const level = parseInt(value, 10);
  return Number.isNaN(level) ? undefined : Math.max(0, Math.min(level, 3));
}

// Color level for one output stream. `detected` is chalk's level for that
// stream (supports-color, computed from process.env when chalk loaded); `env`
// may differ from process.env (tests), so its NO_COLOR / FORCE_COLOR / TERM
// are applied on top. A detected 0 is honored: no `|| 1` upgrade.
function colorLevelFor(stream, env, detected = chalk.level) {
  if (noColorRequested(env)) return 0;
  const forced = forcedColorLevel(env);
  if (forced === 0) return 0;
  if (forced !== undefined) return Math.max(forced, detected || 0);
  if (!stream || !stream.isTTY) return 0;
  if (env && env.TERM === 'dumb') return 0;
  return detected || 0;
}

function detectedStderrLevel() {
  return chalk.stderr && typeof chalk.stderr.level === 'number' ? chalk.stderr.level : chalk.level;
}

// Code points JSON.stringify emits raw but a terminal acts on: DEL, C1 controls
// (U+0080-009F, incl. single-byte CSI/OSC/ST, e.g. an OSC 52 clipboard write),
// U+2028/2029 line/paragraph separators and bidi marks, embeddings, overrides
// and isolates ("Trojan Source").
// eslint-disable-next-line no-control-regex
const JSON_UNSAFE_RE = /[\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

// JSON.stringify, then escape JSON_UNSAFE_RE matches as \uXXXX. They can only
// occur inside string literals (the structure is ASCII) and never as part of
// an escape sequence, so the result is valid JSON that parses to the same
// value, while no raw control or bidi character reaches the terminal.
function stringifyJson(data, space = 2) {
  const text = JSON.stringify(data, null, space);
  if (text === undefined) return 'null';
  return text.replace(JSON_UNSAFE_RE, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

// Upstream text is untrusted: remove escape sequences and control characters
// (newlines and tabs are kept).
function sanitize(text) {
  return sanitizeText(text);
}

// sanitize + collapse whitespace: safe on a single row.
function oneLine(text) {
  return sanitizeLine(text);
}

function truncate(text, width) {
  if (!width || width < 4 || text.length <= width) return text;
  return `${text.slice(0, width - 1)}…`;
}

function tildify(p) {
  const home = os.homedir();
  return p && home && (p === home || p.startsWith(home + path.sep))
    ? `~${p.slice(home.length)}`
    : p;
}

// ---------------------------------------------------------------------------
// Colors as sanitizer-proof markers

const MARK_NONCE = crypto.randomBytes(9).toString('hex');
const MARK_RE = new RegExp(`\\{${MARK_NONCE}:(\\d+)\\}`, 'g');
const mark = code => `{${MARK_NONCE}:${code}}`;

// [open, close] SGR codes, the subset of chalk's styles the CLI uses.
const STYLES = {
  bold: [1, 22],
  dim: [2, 22],
  italic: [3, 23],
  underline: [4, 24],
  red: [31, 39],
  green: [32, 39],
  yellow: [33, 39],
  blue: [34, 39],
  magenta: [35, 39],
  cyan: [36, 39],
  white: [37, 39],
  gray: [90, 39],
  grey: [90, 39]
};

// Chainable like chalk (c.bold.cyan('x')); level 0 returns the text as is.
function createStyler(level) {
  const enabled = level > 0;
  const build = (stack) => {
    const style = (...args) => {
      let text = args.join(' ');
      if (!enabled || text === '') return text;
      for (let i = stack.length - 1; i >= 0; i--) {
        const [open, close] = STYLES[stack[i]];
        // Re-open after a nested style that closes with the same code
        // (e.g. bold inside dim), as chalk does.
        text = text.split(mark(close)).join(mark(close) + mark(open));
        text = `${mark(open)}${text}${mark(close)}`;
      }
      return text;
    };
    for (const name of Object.keys(STYLES)) {
      Object.defineProperty(style, name, { get: () => build([...stack, name]) });
    }
    style.level = level;
    return style;
  };
  return build([]);
}

// Sanitize, then turn color markers into SGR codes (or drop them when the
// target stream has colors disabled).
function renderSafe(text, colors, { singleLine = false } = {}) {
  const clean = singleLine ? sanitizeLine(text) : sanitizeText(text);
  return clean.replace(MARK_RE, (_, code) => (colors ? `\x1b[${code}m` : ''));
}

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

function createSpinner(stream, c, enabled) {
  let timer = null;
  let text = '';
  let frame = 0;
  const draw = () => {
    const line = renderSafe(`${c.magenta(FRAMES[frame = (frame + 1) % FRAMES.length])} ${text}`, c.level > 0, { singleLine: true });
    stream.write(`\r\x1b[2K${line}`);
  };
  return {
    start(msg) {
      text = msg || '';
      if (!enabled || timer) return;
      draw();
      timer = setInterval(draw, 80);
      if (timer.unref) timer.unref();
    },
    message(msg) {
      text = msg || '';
      if (timer) draw();
    },
    stop() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
      stream.write('\r\x1b[2K');
    }
  };
}

function createOutput({ json = false, stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  const outLevel = json ? 0 : colorLevelFor(stdout, env, chalk.level);
  const errLevel = json ? 0 : colorLevelFor(stderr, env, detectedStderrLevel());
  const c = createStyler(outLevel);
  const ce = createStyler(errLevel);
  const interactive = !json && Boolean(stdout.isTTY) && Boolean(stderr.isTTY);
  const toStdout = text => renderSafe(text, outLevel > 0);
  const toStderr = text => renderSafe(text, errLevel > 0);

  return {
    json,
    c,
    ce,
    interactive,
    columns: stdout.isTTY && stdout.columns ? stdout.columns : 0,
    print(line = '') {
      stdout.write(`${toStdout(line)}\n`);
    },
    // Human-mode diagnostics; never reach stdout, silent in JSON mode.
    warn(msg) {
      if (!json) stderr.write(`${toStderr(ce.yellow(msg))}\n`);
    },
    info(msg) {
      if (!json) stderr.write(`${toStderr(ce.dim(msg))}\n`);
    },
    error(msg, hint) {
      stderr.write(`${toStderr(`${ce.red.bold('error:')} ${msg}`)}\n`);
      if (hint) stderr.write(`${toStderr(hint)}\n`);
    },
    // Not sanitized (the data must stay exact): JSON.stringify escapes only
    // U+0000-001F, so stringifyJson also escapes DEL, C1, U+2028/2029 and bidi
    // controls. No raw control character reaches stdout.
    emitJson(data) {
      stdout.write(`${stringifyJson(data)}\n`);
    },
    spinner() {
      return createSpinner(stderr, ce, interactive);
    }
  };
}

module.exports = {
  createOutput,
  createStyler,
  renderSafe,
  noColorRequested,
  colorLevelFor,
  stringifyJson,
  sanitize,
  oneLine,
  truncate,
  tildify
};
