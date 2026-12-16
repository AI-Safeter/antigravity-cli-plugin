// Output helpers for the scripted commands.
//
// Rules:
//   - --json: exactly one JSON document on stdout, nothing else (no colors,
//     spinners or log lines). Progress/warnings are suppressed.
//   - human: results on stdout, warnings/progress/errors on stderr.
//   - NO_COLOR (non-empty) or a non-TTY stream disables colors for it;
//     FORCE_COLOR re-enables them. Spinners only when stdout and stderr are TTYs.

const chalk = require('chalk');
const os = require('os');
const path = require('path');

function noColorRequested(env) {
  return Boolean(env && env.NO_COLOR);
}

function forceColorRequested(env) {
  return Boolean(env && env.FORCE_COLOR && env.FORCE_COLOR !== '0' && env.FORCE_COLOR !== 'false');
}

function colorLevelFor(stream, env) {
  if (noColorRequested(env)) return 0;
  if (forceColorRequested(env)) return chalk.level || 1;
  return stream && stream.isTTY ? (chalk.level || 1) : 0;
}

// Upstream skill text is untrusted: drop control characters (incl. ESC, so no
// terminal escape sequences) but keep newlines and tabs.
function sanitize(text) {
  if (text === null || text === undefined) return '';
  return String(text).replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F]/g, '');
}

function oneLine(text) {
  return sanitize(text).replace(/\s+/g, ' ').trim();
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

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

function createSpinner(stream, c, enabled) {
  let timer = null;
  let text = '';
  let frame = 0;
  const draw = () => {
    stream.write(`\r\x1b[2K${c.magenta(FRAMES[frame = (frame + 1) % FRAMES.length])} ${text}`);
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
  const c = new chalk.Instance({ level: json ? 0 : colorLevelFor(stdout, env) });
  const ce = new chalk.Instance({ level: json ? 0 : colorLevelFor(stderr, env) });
  const interactive = !json && Boolean(stdout.isTTY) && Boolean(stderr.isTTY);

  return {
    json,
    c,
    ce,
    interactive,
    columns: stdout.isTTY && stdout.columns ? stdout.columns : 0,
    print(line = '') {
      stdout.write(`${line}\n`);
    },
    // Human-mode diagnostics; never reach stdout, silent in JSON mode.
    warn(msg) {
      if (!json) stderr.write(`${ce.yellow(msg)}\n`);
    },
    info(msg) {
      if (!json) stderr.write(`${ce.dim(msg)}\n`);
    },
    error(msg, hint) {
      stderr.write(`${ce.red.bold('error:')} ${msg}\n`);
      if (hint) stderr.write(`${hint}\n`);
    },
    emitJson(data) {
      stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    },
    spinner() {
      return createSpinner(stderr, ce, interactive);
    }
  };
}

module.exports = {
  createOutput,
  noColorRequested,
  sanitize,
  oneLine,
  truncate,
  tildify
};
