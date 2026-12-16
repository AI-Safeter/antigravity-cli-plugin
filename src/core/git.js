// Thin wrappers around the git binary. Both variants pass an argv array
// straight to the process (never through a shell), so URLs and paths coming
// from user-editable sources.json can't be interpreted as shell syntax.

const { spawn, spawnSync } = require('child_process');
const os = require('os');
const path = require('path');

const IS_WINDOWS = process.platform === 'win32';

// After SIGTERM on timeout, how long git gets to clean up before SIGKILL.
const KILL_GRACE_MS = 2000;

// Largest delay setTimeout accepts. Anything above overflows to 1 ms (with a
// TimeoutOverflowWarning), so longer timeouts are treated as "no limit".
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

// Used to make ssh fail instead of prompting, unless the user configured
// their own ssh command (see sshCommandConfigured).
const BATCH_SSH_COMMAND = 'ssh -o BatchMode=yes';

// Variables that would point git at another repository, index or object
// store than the one in `cwd` (e.g. when ag-plugin runs from a git hook).
const REPO_ENV_VARS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE'
]);

// Stall detection for HTTP(S) transports: abort a transfer that stays below
// LIMIT bytes/s for TIME seconds. Replaces a short wall-clock timeout, which
// can't tell a big download on a slow link from a hung one.
const LOW_SPEED_DEFAULTS = {
  GIT_HTTP_LOW_SPEED_LIMIT: '1000',
  GIT_HTTP_LOW_SPEED_TIME: '60'
};

// C0/C1 control characters except \t and \n. Upstream file names and git's
// stderr end up in log lines and error messages; an embedded ESC could drive
// the user's terminal. Single character class: linear time.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

function stripControlChars(text) {
  return String(text).replace(CONTROL_CHARS_RE, '');
}

function withoutRepoVars(base) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    // Windows env names are case-insensitive.
    if (REPO_ENV_VARS.has(IS_WINDOWS ? key.toUpperCase() : key)) continue;
    env[key] = value;
  }
  return env;
}

// Whether git config sets core.sshCommand for the clones and fetches
// ag-plugin runs: system, global (incl. includes) and GIT_CONFIG_* env
// config, but not the local config of a repository the user happens to run
// ag-plugin in (those clones run outside it). GIT_DIR pointing at a path that
// does not exist gives exactly that view. GIT_SSH_COMMAND beats
// core.sshCommand, so injecting BatchMode over it would drop the user's
// per-key ssh setup or Git for Windows' "external OpenSSH" choice. Asked
// once per process; a failing query counts as "not set".
let sshConfigCache = null;

function sshCommandConfigured() {
  if (sshConfigCache === null) {
    let configured = false;
    try {
      const noRepo = path.join(os.tmpdir(), `ag-plugin-no-repo-${process.pid}-${Date.now()}`);
      const res = spawnSync('git', ['config', '--get', 'core.sshCommand'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        encoding: 'utf8',
        env: { ...withoutRepoVars(process.env), GIT_DIR: noRepo },
        timeout: 10000,
        windowsHide: true
      });
      configured = res.status === 0 && String(res.stdout || '').trim() !== '';
    } catch (err) {
      configured = false;
    }
    sshConfigCache = configured;
  }
  return sshConfigCache;
}

// Tests: forget the cached core.sshCommand lookup.
function resetSshConfigCache() {
  sshConfigCache = null;
}

// Environment for non-interactive git: a private, renamed or mistyped repo
// must fail fast instead of blocking forever on a credential or host-key
// prompt that the user can't see behind a spinner. `extra` wins over
// everything (callers use it for GIT_CEILING_DIRECTORIES).
// ssh gets BatchMode only when the user has no ssh command of their own
// (GIT_SSH_COMMAND, GIT_SSH or core.sshCommand). Without it, ssh still can't
// prompt on POSIX: async git runs detached, in a session with no controlling
// terminal.
function nonInteractiveEnv(extra = {}, base = process.env) {
  const env = withoutRepoVars(base);
  env.GIT_TERMINAL_PROMPT = '0';
  env.GCM_INTERACTIVE = 'never';
  if (!env.GIT_SSH_COMMAND && !env.GIT_SSH && !sshCommandConfigured()) {
    env.GIT_SSH_COMMAND = BATCH_SSH_COMMAND;
  }
  for (const [key, value] of Object.entries(LOW_SPEED_DEFAULTS)) {
    if (env[key] === undefined || env[key] === '') env[key] = value;
  }
  return { ...env, ...extra };
}

function withStderr(message, stderr) {
  const trimmed = stripControlChars(stderr || '').trim();
  return trimmed ? `${message}: ${trimmed}` : message;
}

// Synchronous git. Blocks the event loop: only for short, local commands.
// Throws `git <subcmd> failed to launch: ...` or `git <subcmd> exited with code N: <stderr>`.
function runGit(args, opts = {}) {
  const result = spawnSync('git', args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    env: nonInteractiveEnv(),
    windowsHide: true,
    ...opts
  });
  if (result.error) {
    throw new Error(`git ${args[0]} failed to launch: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(withStderr(`git ${args[0]} exited with code ${result.status}`, (result.stderr || '').toString()));
  }
  return result;
}

// ---------------------------------------------------------------------------
// Process-group bookkeeping (POSIX). Async git runs in its own process group
// so a timeout can kill git *and* its helpers (git-remote-https, ssh,
// index-pack) in one go. The flip side is that the terminal's Ctrl+C no
// longer reaches those groups, so while any is alive we forward SIGINT /
// SIGTERM / SIGHUP and kill them when this process exits.

const activeGroups = new Set();
const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const signalHandlers = new Map();

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (err) {
    return false;
  }
}

function killActiveGroups() {
  for (const pid of activeGroups) signalGroup(pid, 'SIGTERM');
}

function removeParentHandlers() {
  process.removeListener('exit', killActiveGroups);
  for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
  signalHandlers.clear();
}

function installParentHandlers() {
  process.on('exit', killActiveGroups);
  for (const signal of FORWARDED_SIGNALS) {
    const handler = () => {
      killActiveGroups();
      // Only our listener: restore the default action (terminate) so adding
      // it doesn't change how the CLI reacts to Ctrl+C.
      if (process.listenerCount(signal) === 1) {
        removeParentHandlers();
        process.kill(process.pid, signal);
      }
    };
    signalHandlers.set(signal, handler);
    process.on(signal, handler);
  }
}

function trackGroup(pid) {
  if (activeGroups.size === 0) installParentHandlers();
  activeGroups.add(pid);
}

function untrackGroup(pid) {
  if (!activeGroups.delete(pid)) return;
  if (activeGroups.size === 0) removeParentHandlers();
}

// Kill git and everything it spawned.
function killTree(child, signal) {
  if (!child.pid) return;
  if (!IS_WINDOWS) {
    if (!signalGroup(child.pid, signal)) {
      try { child.kill(signal); } catch (err) { /* already gone */ }
    }
    return;
  }
  // Windows has no process groups: taskkill /T walks the tree.
  try {
    const res = spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true });
    if (res.status === 0) return;
  } catch (err) {
    // fall through
  }
  try { child.kill(signal); } catch (err) { /* already gone */ }
}

// Asynchronous git: keeps the event loop (and therefore UI spinners) alive and
// lets callers run several network operations concurrently.
//   timeoutMs  overall cap; 0 / undefined / above MAX_TIMEOUT_MS = none
//   env        extra environment variables
// Resolves { stdout, stderr }; rejects with
//   `git <subcmd> exited with code N: <stderr>`
//   `git <subcmd> failed to launch: <reason>`
//   `git <subcmd> timed out after <ms>ms`   (err.timedOut === true)
//   `git <subcmd> was terminated by signal <SIG>`
function runGitAsync(args, { cwd, timeoutMs, env } = {}) {
  const subcmd = args[0];
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let killTimer = null;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let child = null;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (child && child.pid && !IS_WINDOWS) untrackGroup(child.pid);
      if (err) reject(err);
      else resolve(value);
    };
    const timeoutError = () => {
      const err = new Error(`git ${subcmd} timed out after ${timeoutMs}ms`);
      err.timedOut = true;
      return err;
    };

    try {
      child = spawn('git', args, {
        cwd,
        env: nonInteractiveEnv(env),
        stdio: ['ignore', 'pipe', 'pipe'],
        // Own process group on POSIX (see above); no-op for groups on Windows.
        detached: !IS_WINDOWS,
        windowsHide: true
      });
    } catch (err) {
      finish(new Error(`git ${subcmd} failed to launch: ${err.message}`));
      return;
    }
    if (child.pid && !IS_WINDOWS) trackGroup(child.pid);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    child.on('error', (err) => {
      finish(new Error(`git ${subcmd} failed to launch: ${err.message}`));
    });

    // 'exit' (not 'close') for the timeout path: an orphaned grandchild may
    // keep the stdio pipes open long after git itself is gone. Git is dead
    // and we are giving up, so take any straggling helper down with it.
    child.on('exit', () => {
      if (!timedOut) return;
      killTree(child, 'SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
      finish(timeoutError());
    });

    child.on('close', (code, signal) => {
      if (timedOut) {
        finish(timeoutError());
        return;
      }
      if (code === 0) {
        finish(null, { stdout, stderr });
        return;
      }
      if (code === null) {
        finish(new Error(withStderr(`git ${subcmd} was terminated by signal ${signal}`, stderr)));
        return;
      }
      finish(new Error(withStderr(`git ${subcmd} exited with code ${code}`, stderr)));
    });

    if (Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS) {
      timer = setTimeout(() => {
        timedOut = true;
        // SIGTERM first so `git clone` can remove its half-written directory.
        killTree(child, 'SIGTERM');
        killTimer = setTimeout(() => {
          killTree(child, 'SIGKILL');
          child.stdout.destroy();
          child.stderr.destroy();
          finish(timeoutError());
        }, KILL_GRACE_MS);
        if (killTimer.unref) killTimer.unref();
      }, timeoutMs);
    }
  });
}

module.exports = {
  MAX_TIMEOUT_MS,
  runGit,
  runGitAsync,
  nonInteractiveEnv,
  sshCommandConfigured,
  resetSshConfigCache,
  stripControlChars
};
