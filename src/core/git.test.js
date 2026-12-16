import { describe, it, expect, beforeAll, afterAll } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runGit, runGitAsync, nonInteractiveEnv, stripControlChars } = require('./git');

const posixOnly = process.platform === 'win32' ? it.skip : it;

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
