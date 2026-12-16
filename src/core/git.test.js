import { describe, it, expect, beforeAll, afterAll } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runGit, runGitAsync } = require('./git');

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
});
