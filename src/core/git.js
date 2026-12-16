// Thin wrappers around the git binary. Both variants pass an argv array
// straight to the process (never through a shell), so URLs and paths coming
// from user-editable sources.json can't be interpreted as shell syntax.

const { spawn, spawnSync } = require('child_process');

// After SIGTERM on timeout, how long git gets to clean up before SIGKILL.
const KILL_GRACE_MS = 2000;

// Environment for non-interactive git: a private, renamed or mistyped repo
// must fail fast instead of blocking forever on a credential prompt that the
// user can't see behind a spinner.
function nonInteractiveEnv() {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never'
  };
}

// Synchronous git. Blocks the event loop: only for short, local commands.
// Throws `git <subcmd> failed to launch: ...` or `git <subcmd> exited with code N: <stderr>`.
function runGit(args, opts = {}) {
  const result = spawnSync('git', args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    ...opts
  });
  if (result.error) {
    throw new Error(`git ${args[0]} failed to launch: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = (result.stderr || '').toString().trim();
    throw new Error(`git ${args[0]} exited with code ${result.status}${stderr ? `: ${stderr}` : ''}`);
  }
  return result;
}

// Asynchronous git: keeps the event loop (and therefore UI spinners) alive and
// lets callers run several network operations concurrently.
// Resolves { stdout, stderr }; rejects with
//   `git <subcmd> exited with code N: <stderr>`
//   `git <subcmd> failed to launch: <reason>`
//   `git <subcmd> timed out after <ms>ms`
//   `git <subcmd> was terminated by signal <SIG>`
function runGitAsync(args, { cwd, timeoutMs } = {}) {
  const subcmd = args[0];
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let killTimer = null;
    let timedOut = false;
    let stdout = '';
    let stderr = '';

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (err) reject(err);
      else resolve(value);
    };
    const timeoutError = () => new Error(`git ${subcmd} timed out after ${timeoutMs}ms`);

    let child;
    try {
      child = spawn('git', args, {
        cwd,
        env: nonInteractiveEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (err) {
      finish(new Error(`git ${subcmd} failed to launch: ${err.message}`));
      return;
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    child.on('error', (err) => {
      finish(new Error(`git ${subcmd} failed to launch: ${err.message}`));
    });

    // 'exit' (not 'close') for the timeout path: an orphaned grandchild may
    // keep the stdio pipes open long after git itself is gone.
    child.on('exit', () => {
      if (!timedOut) return;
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
      const trimmed = stderr.trim();
      if (code === null) {
        finish(new Error(`git ${subcmd} was terminated by signal ${signal}${trimmed ? `: ${trimmed}` : ''}`));
        return;
      }
      finish(new Error(`git ${subcmd} exited with code ${code}${trimmed ? `: ${trimmed}` : ''}`));
    });

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        // SIGTERM first so `git clone` can remove its half-written directory.
        child.kill('SIGTERM');
        killTimer = setTimeout(() => {
          child.kill('SIGKILL');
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
  runGit,
  runGitAsync
};
