import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const gitModule = require('./git');
const { runGit, runGitAsync, nonInteractiveEnv, stripControlChars, resetSshConfigCache, MAX_TIMEOUT_MS } = gitModule;

const posixOnly = process.platform === 'win32' ? it.skip : it;

// Whether any process of group `pgid` is still running. Exited processes
// that init has not reaped yet (zombies) still answer kill(); on Linux they
// are told apart through /proc.
function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
  } catch (err) {
    return err.code === 'EPERM';
  }
  if (process.platform !== 'linux') return true;
  for (const pid of fs.readdirSync('/proc').filter(n => /^\d+$/.test(n))) {
    let stat;
    try {
      stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    } catch (err) {
      continue;
    }
    const [state, , pgrp] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (Number(pgrp) === pgid && state !== 'Z') return true;
  }
  return false;
}

describe('git', () => {
  let tmp;

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-git-'));
  });

  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  describe('runGit (sync)', () => {
    it('returns the spawnSync result on success', () => {
      expect(runGit(['--version']).stdout).toMatch(/^git version/);
    });

    it('throws `git <subcmd> exited with code N: <stderr>` on failure', () => {
      expect(() => runGit(['this-subcommand-does-not-exist'])).toThrow(/^git this-subcommand-does-not-exist exited with code \d+: /);
    });
  });

  describe('runGitAsync', () => {
    it('resolves stdout and stderr', async () => {
      const result = await runGitAsync(['--version']);
      expect(result.stdout).toMatch(/^git version/);
      expect(typeof result.stderr).toBe('string');
    });

    it('runs in the given cwd', async () => {
      const repo = path.join(tmp, 'repo');
      fs.mkdirSync(repo);
      await runGitAsync(['init', '-q'], { cwd: repo });
      const { stdout } = await runGitAsync(['rev-parse', '--show-toplevel'], { cwd: repo });
      expect(fs.realpathSync(stdout.trim())).toBe(fs.realpathSync(repo));
    });

    it('rejects with exit code and stderr', async () => {
      await expect(runGitAsync(['this-subcommand-does-not-exist']))
        .rejects.toThrow(/^git this-subcommand-does-not-exist exited with code \d+: .+/);
    });

    it('passes arguments as argv, never through a shell', async () => {
      const marker = path.join(tmp, 'pwned');
      const notRepo = fs.mkdtempSync(path.join(tmp, 'plain-'));
      await expect(runGitAsync(['rev-parse', '--', `$(touch ${marker})`, `; touch ${marker}`], { cwd: notRepo }))
        .rejects.toThrow(/^git rev-parse exited with code/);
      expect(fs.existsSync(marker)).toBe(false);
    });

    posixOnly('disables interactive credential prompts', async () => {
      const { stdout } = await runGitAsync(['-c', 'alias.envcheck=!echo "prompt=$GIT_TERMINAL_PROMPT"', 'envcheck']);
      expect(stdout.trim()).toBe('prompt=0');
    });

    posixOnly('rejects promptly on timeout even if a grandchild holds the pipes', async () => {
      const started = Date.now();
      await expect(runGitAsync(['-c', 'alias.slow=!sleep 5', 'slow'], { timeoutMs: 200 }))
        .rejects.toThrow('git -c timed out after 200ms');
      expect(Date.now() - started).toBeLessThan(4000);
    });

    posixOnly('kills the whole process group on timeout, not just git', async () => {
      // The alias shell starts a background loop (a stand-in for a remote
      // helper) that keeps appending to a file. Killing only git would leave
      // it running.
      const beat = path.join(tmp, 'heartbeat');
      const alias = 'alias.hb=!f() { (while :; do echo x >> "$1"; sleep 0.02; done) & wait; }; f';
      await expect(runGitAsync(['-c', alias, 'hb', beat], { timeoutMs: 300 }))
        .rejects.toMatchObject({ timedOut: true, message: 'git -c timed out after 300ms' });
      await new Promise(r => setTimeout(r, 150));
      const size = fs.statSync(beat).size;
      expect(size).toBeGreaterThan(0);
      await new Promise(r => setTimeout(r, 250));
      expect(fs.statSync(beat).size).toBe(size);
    });

    posixOnly('forwards Ctrl+C to running git groups only while they run', async () => {
      const before = process.listenerCount('SIGINT');
      const run = runGitAsync(['-c', 'alias.nap=!sleep 0.2', 'nap']);
      expect(process.listenerCount('SIGINT')).toBe(before + 1);
      await run;
      expect(process.listenerCount('SIGINT')).toBe(before);
    });

    posixOnly('Ctrl+C kills the git process group and still terminates the CLI', async () => {
      // A fake `git` on PATH that never finishes, with a helper in the
      // background (a stand-in for git-remote-https / ssh). Both append to
      // a heartbeat file while alive.
      const dir = fs.mkdtempSync(path.join(tmp, 'sigint-'));
      const bin = path.join(dir, 'bin');
      const beat = path.join(dir, 'beat');
      const pidFile = path.join(dir, 'pid');
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, 'git'), [
        '#!/bin/sh',
        '[ "$1" = config ] && exit 1 # the core.sshCommand lookup: not set',
        'echo $$ > "$AG_TEST_PIDFILE"',
        '( while :; do echo h >> "$AG_TEST_BEAT"; sleep 0.05; done ) &',
        'while :; do echo g >> "$AG_TEST_BEAT"; sleep 0.05; done',
        ''
      ].join('\n'), { mode: 0o755 });
      const script = `
        const { runGitAsync } = require(${JSON.stringify(require.resolve('./git'))});
        runGitAsync(['clone', '--', 'https://example.invalid/x.git', 'x']).then(
          () => process.exit(0),
          () => process.exit(0) // must not be reached: Ctrl+C should end the process
        );
      `;
      const child = spawn(process.execPath, ['-e', script], {
        env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, AG_TEST_BEAT: beat, AG_TEST_PIDFILE: pidFile },
        stdio: 'ignore'
      });
      const exited = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
      const size = () => (fs.existsSync(beat) ? fs.statSync(beat).size : 0);
      let groupPid = null;
      try {
        const deadline = Date.now() + 10000;
        while (size() < 8 && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
        expect(size()).toBeGreaterThanOrEqual(8); // git and its helper are running
        groupPid = Number(fs.readFileSync(pidFile, 'utf8'));

        child.kill('SIGINT');
        const { code, signal } = await exited;
        expect(code === 0).toBe(false);
        expect(signal === 'SIGINT' || code !== 0).toBe(true);

        const deadline2 = Date.now() + 5000;
        while (groupAlive(groupPid) && Date.now() < deadline2) await new Promise(r => setTimeout(r, 25));
        expect(groupAlive(groupPid)).toBe(false);
        const settled = size();
        await new Promise(r => setTimeout(r, 300));
        expect(size()).toBe(settled); // nothing in the group is left to write
      } finally {
        if (groupPid) { try { process.kill(-groupPid, 'SIGKILL'); } catch (err) { /* gone */ } }
        child.kill('SIGKILL');
      }
    });

    it('treats a timeout above the timer limit as no limit (no overflow to 1 ms)', async () => {
      const warnings = [];
      const onWarning = w => warnings.push(w.name);
      process.on('warning', onWarning);
      try {
        const result = await runGitAsync(['--version'], { timeoutMs: MAX_TIMEOUT_MS + 1 });
        expect(result.stdout).toMatch(/^git version/);
        await new Promise(r => setTimeout(r, 20));
      } finally {
        process.off('warning', onWarning);
      }
      expect(warnings).not.toContain('TimeoutOverflowWarning');
    });

    it('ignores GIT_DIR and friends inherited from the parent environment', async () => {
      const repo = path.join(tmp, 'env-repo');
      fs.mkdirSync(repo);
      await runGitAsync(['init', '-q'], { cwd: repo });
      const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
      process.env.GIT_DIR = path.join(tmp, 'not-a-repo');
      process.env.GIT_WORK_TREE = tmp;
      try {
        const { stdout } = await runGitAsync(['rev-parse', '--show-toplevel'], { cwd: repo });
        expect(fs.realpathSync(stdout.trim())).toBe(fs.realpathSync(repo));
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });

    posixOnly('passes extra env to git', async () => {
      const { stdout } = await runGitAsync(['-c', 'alias.e=!echo "$AG_TEST_VAR"', 'e'], { env: { AG_TEST_VAR: 'hello' } });
      expect(stdout.trim()).toBe('hello');
    });

    it('rejects with a launch error when git is not on PATH', async () => {
      const savedPath = process.env.PATH;
      process.env.PATH = path.join(tmp, 'no-such-bin');
      try {
        await expect(runGitAsync(['--version'])).rejects.toThrow(/^git --version failed to launch: /);
      } finally {
        process.env.PATH = savedPath;
      }
    });
  });

  describe('nonInteractiveEnv', () => {
    // core.sshCommand is looked up once per process: point git at a config
    // without one (no system config) so these tests don't depend on the
    // machine's ~/.gitconfig.
    const saved = {};
    const setGitConfig = (content) => {
      const file = path.join(tmp, `gitconfig-${Math.random().toString(16).slice(2)}`);
      fs.writeFileSync(file, content);
      process.env.GIT_CONFIG_GLOBAL = file;
      process.env.GIT_CONFIG_NOSYSTEM = '1';
      resetSshConfigCache();
      return file;
    };

    beforeAll(() => {
      for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) saved[key] = process.env[key];
    });

    beforeEach(() => setGitConfig(''));

    afterAll(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      resetSshConfigCache();
    });

    const base = {
      PATH: '/bin',
      GIT_DIR: '/x/.git',
      GIT_WORK_TREE: '/x',
      GIT_INDEX_FILE: '/x/index',
      GIT_OBJECT_DIRECTORY: '/x/objects',
      GIT_ALTERNATE_OBJECT_DIRECTORIES: '/y/objects',
      GIT_COMMON_DIR: '/x/common',
      GIT_NAMESPACE: 'ns',
      GIT_AUTHOR_NAME: 'kept'
    };

    it('drops repository-selecting variables and disables prompts', () => {
      const env = nonInteractiveEnv({}, base);
      for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
        'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE']) {
        expect(env).not.toHaveProperty(key);
      }
      expect(env).toMatchObject({
        PATH: '/bin',
        GIT_AUTHOR_NAME: 'kept',
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        GIT_SSH_COMMAND: 'ssh -o BatchMode=yes',
        GIT_HTTP_LOW_SPEED_LIMIT: '1000',
        GIT_HTTP_LOW_SPEED_TIME: '60'
      });
    });

    it("keeps the user's ssh command and stall settings", () => {
      expect(nonInteractiveEnv({}, { GIT_SSH_COMMAND: 'ssh -i key' }).GIT_SSH_COMMAND).toBe('ssh -i key');
      expect(nonInteractiveEnv({}, { GIT_SSH: '/usr/bin/plink' })).not.toHaveProperty('GIT_SSH_COMMAND');
      const env = nonInteractiveEnv({}, { GIT_HTTP_LOW_SPEED_LIMIT: '5', GIT_HTTP_LOW_SPEED_TIME: '600' });
      expect(env).toMatchObject({ GIT_HTTP_LOW_SPEED_LIMIT: '5', GIT_HTTP_LOW_SPEED_TIME: '600' });
    });

    it('applies extra variables last', () => {
      expect(nonInteractiveEnv({ GIT_CEILING_DIRECTORIES: '/c' }, base).GIT_CEILING_DIRECTORIES).toBe('/c');
    });

    it("never overrides the user's core.sshCommand with BatchMode", () => {
      setGitConfig('[core]\n\tsshCommand = ssh -i ~/.ssh/work_key -o IdentitiesOnly=yes\n');
      expect(gitModule.sshCommandConfigured()).toBe(true);
      expect(nonInteractiveEnv({}, base)).not.toHaveProperty('GIT_SSH_COMMAND');
      expect(nonInteractiveEnv({}, { GIT_SSH_COMMAND: 'ssh -v' }).GIT_SSH_COMMAND).toBe('ssh -v');
    });

    it('also sees core.sshCommand set through an include', () => {
      const inner = path.join(tmp, 'gitconfig-inner');
      fs.writeFileSync(inner, '[core]\n\tsshCommand = C:/Windows/System32/OpenSSH/ssh.exe\n');
      setGitConfig(`[include]\n\tpath = ${inner.split(path.sep).join('/')}\n`);
      expect(nonInteractiveEnv({}, base)).not.toHaveProperty('GIT_SSH_COMMAND');
    });

    it("ignores the local config of a repository ag-plugin runs in", () => {
      setGitConfig('');
      const repo = path.join(tmp, `ssh-local-repo-${Math.random().toString(16).slice(2)}`);
      fs.mkdirSync(repo, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: repo });
      execFileSync('git', ['config', 'core.sshCommand', 'ssh -i repo-local-key'], { cwd: repo });
      const script = `process.stdout.write(String(require(${JSON.stringify(require.resolve('./git'))}).sshCommandConfigured()))`;
      const run = () => execFileSync(process.execPath, ['-e', script], { cwd: repo, env: process.env }).toString();
      expect(run()).toBe('false');
      fs.appendFileSync(process.env.GIT_CONFIG_GLOBAL, '[core]\n\tsshCommand = ssh -i global-key\n');
      expect(run()).toBe('true');
    });

    it('asks git config once per process', () => {
      const file = setGitConfig('');
      expect(nonInteractiveEnv({}, base).GIT_SSH_COMMAND).toBe('ssh -o BatchMode=yes');
      fs.writeFileSync(file, '[core]\n\tsshCommand = ssh -i key\n');
      expect(nonInteractiveEnv({}, base).GIT_SSH_COMMAND).toBe('ssh -o BatchMode=yes'); // cached
      resetSshConfigCache();
      expect(nonInteractiveEnv({}, base)).not.toHaveProperty('GIT_SSH_COMMAND');
    });

    posixOnly('git itself sees no GIT_SSH_COMMAND when core.sshCommand is set', async () => {
      const alias = ['-c', 'alias.sshcheck=!echo "cmd=$GIT_SSH_COMMAND"', 'sshcheck'];
      setGitConfig('[core]\n\tsshCommand = my-ssh -i key\n');
      expect((await runGitAsync(alias)).stdout.trim()).toBe('cmd=');
      setGitConfig('');
      expect((await runGitAsync(alias)).stdout.trim()).toBe('cmd=ssh -o BatchMode=yes');
    });
  });

  describe('stripControlChars', () => {
    it('removes C0/C1 controls but keeps newlines and tabs', () => {
      expect(stripControlChars('a\u001b[31mred\u001b[0m\tb\nc\r\u0007\u009bd\u007f')).toBe('a[31mred[0m\tb\ncd');
      expect(stripControlChars(42)).toBe('42');
    });

    it('is linear on long inputs', () => {
      const big = '\u001b['.repeat(200000) + 'x';
      const started = Date.now();
      expect(stripControlChars(big)).toBe('['.repeat(200000) + 'x');
      expect(Date.now() - started).toBeLessThan(1000);
    });
  });
});
