import { describe, it, expect } from 'vitest';
const { parseCli, wantsJson, suggestCommand, formatGlobalHelp, formatCommandHelp, COMMAND_NAMES } = require('./args');
const { UsageError, EXIT_USAGE } = require('./errors');
const { closest, suggestPluginIds, levenshtein } = require('./suggest');

function usageError(argv) {
  try {
    parseCli(argv);
  } catch (err) {
    return err;
  }
  throw new Error(`expected a usage error for ${JSON.stringify(argv)}`);
}

describe('parseCli', () => {
  it('returns the dashboard for no arguments', () => {
    expect(parseCli([])).toEqual({ command: 'dashboard' });
  });

  it('handles global help and version flags', () => {
    expect(parseCli(['-h'])).toEqual({ command: 'help', topic: null });
    expect(parseCli(['--help'])).toEqual({ command: 'help', topic: null });
    expect(parseCli(['--help', 'install'])).toEqual({ command: 'help', topic: 'install' });
    expect(parseCli(['-v'])).toEqual({ command: 'version' });
    expect(parseCli(['--version'])).toEqual({ command: 'version' });
  });

  it('accepts --json next to the global help/version flags', () => {
    expect(parseCli(['--version', '--json'])).toEqual({ command: 'version' });
    expect(parseCli(['--json', '-v'])).toEqual({ command: 'version' });
    expect(parseCli(['--help', '--json', 'install'])).toEqual({ command: 'help', topic: 'install' });
    expect(parseCli(['--json', '--help'])).toEqual({ command: 'help', topic: null });
    expect(parseCli(['help', 'sync', '--json'])).toEqual({ command: 'help', topic: 'sync' });
    expect(wantsJson(['--version', '--json'])).toBe(true);
    // --json alone, or before a command, is still an error
    expect(() => parseCli(['--json'])).toThrow(/Unknown option '--json'/);
    expect(() => parseCli(['--json', 'list'])).toThrow(/Unknown option '--json'/);
  });

  it('parses help [command] and per-command --help/-h', () => {
    expect(parseCli(['help'])).toEqual({ command: 'help', topic: null });
    expect(parseCli(['help', 'sync'])).toEqual({ command: 'help', topic: 'sync' });
    expect(parseCli(['install', '--help'])).toEqual({ command: 'help', topic: 'install' });
    expect(parseCli(['search', '-h'])).toEqual({ command: 'help', topic: 'search' });
    // --help wins over otherwise-invalid arguments
    expect(parseCli(['install', '-h'])).toEqual({ command: 'help', topic: 'install' });
  });

  it('parses list filters', () => {
    expect(parseCli(['list'])).toEqual({ command: 'list', json: false, installed: false, category: undefined, source: undefined });
    expect(parseCli(['list', '--installed', '--category', 'frontend', '--source=local', '--json'])).toEqual({
      command: 'list', json: true, installed: true, category: 'frontend', source: 'local'
    });
  });

  it('parses search query words and --limit', () => {
    expect(parseCli(['search', 'react', 'hooks'])).toEqual({ command: 'search', json: false, query: 'react hooks', limit: 20 });
    expect(parseCli(['search', 'pdf', '--limit', '5', '--json'])).toEqual({ command: 'search', json: true, query: 'pdf', limit: 5 });
    expect(parseCli(['search', '--', '--weird'])).toMatchObject({ query: '--weird' });
  });

  it('parses info <id>', () => {
    expect(parseCli(['info', 'angular', '--json'])).toEqual({ command: 'info', json: true, id: 'angular' });
  });

  it('parses install scopes (project by default, -g for user)', () => {
    expect(parseCli(['install', 'a', 'b'])).toEqual({ command: 'install', json: false, ids: ['a', 'b'], scope: 'project' });
    expect(parseCli(['install', '-g', 'a'])).toMatchObject({ ids: ['a'], scope: 'user' });
    expect(parseCli(['install', 'a', '--global'])).toMatchObject({ scope: 'user' });
    expect(parseCli(['install', 'a', '-p'])).toMatchObject({ scope: 'project' });
    expect(parseCli(['install', 'a', 'a'])).toMatchObject({ ids: ['a'] });
  });

  it('parses uninstall scopes (all scopes by default)', () => {
    expect(parseCli(['uninstall', 'a'])).toEqual({ command: 'uninstall', json: false, ids: ['a'], scopes: null });
    expect(parseCli(['uninstall', 'a', '-g'])).toMatchObject({ scopes: ['user'] });
    expect(parseCli(['uninstall', 'a', '--project', '--json'])).toMatchObject({ scopes: ['project'], json: true });
  });

  it('parses update, sync, categories and sources', () => {
    expect(parseCli(['update'])).toEqual({ command: 'update', json: false, sync: false });
    expect(parseCli(['update', '--sync', '--json'])).toEqual({ command: 'update', json: true, sync: true });
    expect(parseCli(['sync'])).toEqual({ command: 'sync', json: false });
    expect(parseCli(['sync', '--concurrency', '8'])).toEqual({ command: 'sync', json: false, concurrency: 8 });
    expect(parseCli(['categories', '--json'])).toEqual({ command: 'categories', json: true });
    expect(parseCli(['sources'])).toEqual({ command: 'sources', json: false });
  });

  describe('usage errors (exit code 2)', () => {
    const cases = [
      [['instal', 'x'], /Unknown command 'instal'/],
      [['--bogus'], /Unknown option '--bogus'/],
      [['list', '--bogus'], /Unknown option '--bogus' for 'list'/],
      [['list', 'extra'], /Unexpected argument for 'list': extra/],
      [['list', '--category'], /requires a value/],
      [['list', '--json=yes'], /does not take a value/],
      [['search'], /Missing search query/],
      [['search', 'x', '--limit', '0'], /positive integer/],
      [['search', 'x', '--limit', 'ten'], /positive integer/],
      [['info'], /Missing <id>/],
      [['info', 'a', 'b'], /Unexpected argument/],
      [['install'], /Missing <id>/],
      [['install', 'a', '-g', '-p'], /cannot be combined/],
      [['uninstall', 'a', '--global', '--project'], /cannot be combined/],
      [['uninstall'], /Missing <id>/],
      [['update', 'now'], /Unexpected argument/],
      [['sync', '--concurrency', '-1'], /requires a value|positive integer/],
      [['sync', '--concurrency', '1.5'], /positive integer/],
      [['categories', '-x'], /Unknown option '-x'/],
      [['help', 'nope'], /Unknown command 'nope'/],
      [['help', 'a', 'b'], /Unexpected argument/],
      // `--help <topic>` behaves exactly like `help <topic>`
      [['--help', 'bogus'], /Unknown command 'bogus'/],
      [['-h', 'bogus'], /Unknown command 'bogus'/],
      [['--json', '--help', 'bogus'], /Unknown command 'bogus'/],
      [['--help', 'install', 'extra'], /Unexpected argument/]
    ];
    for (const [argv, message] of cases) {
      it(`${argv.join(' ')}`, () => {
        const err = usageError(argv);
        expect(err).toBeInstanceOf(UsageError);
        expect(err.exitCode).toBe(EXIT_USAGE);
        expect(err.message).toMatch(message);
      });
    }

    it('suggests the closest command', () => {
      expect(usageError(['instal']).details.suggestions).toEqual(['install']);
      expect(usageError(['serch']).details.suggestions).toEqual(['search']);
      expect(usageError(['remove', 'x']).details.suggestions).toEqual(['uninstall']);
      expect(usageError(['instal']).hint).toMatch(/Did you mean 'ag-plugin install'/);
      expect(usageError(['zzzzzzzz']).details.suggestions).toBeUndefined();
    });

    it('suggests the closest flag', () => {
      expect(usageError(['list', '--instaled']).details.suggestions).toEqual(['--installed']);
      expect(usageError(['install', 'a', '--globl']).details.suggestions).toEqual(['--global']);
    });

    it('reports an unknown --help topic like an unknown help topic', () => {
      const viaFlag = usageError(['--help', 'instal']);
      const viaCommand = usageError(['help', 'instal']);
      expect(viaFlag.message).toBe(viaCommand.message);
      expect(viaFlag.command).toBe('help');
      expect(viaFlag.details).toEqual({ suggestions: ['install'] });
      expect(viaFlag.hint).toBe("Did you mean 'ag-plugin help install'?");
    });

    it('records the command for per-command usage hints', () => {
      expect(usageError(['install']).command).toBe('install');
      expect(usageError(['nope']).command).toBeNull();
    });
  });
});

describe('wantsJson', () => {
  it('detects --json before a -- terminator only', () => {
    expect(wantsJson(['list', '--json'])).toBe(true);
    expect(wantsJson(['install', '--json'])).toBe(true);
    expect(wantsJson(['search', '--', '--json'])).toBe(false);
    expect(wantsJson(['list'])).toBe(false);
  });
});

describe('help text', () => {
  it('global help lists every command', () => {
    const text = formatGlobalHelp({ version: '9.9.9' });
    expect(text).toContain('v9.9.9');
    for (const name of COMMAND_NAMES) expect(text).toContain(name);
    expect(text).not.toMatch(/\u001b\[/);
  });

  it('per-command help shows usage and options', () => {
    const text = formatCommandHelp('install');
    expect(text).toContain('Usage: ag-plugin install <id...> [-g|--global] [-p|--project] [--json]');
    expect(text).toContain('-g, --global');
    expect(text).toContain('-h, --help');
  });

  it('describes search and update accurately', () => {
    const global = formatGlobalHelp();
    expect(global).toMatch(/search\s+Fuzzy-search plugins by name, id, description and category/);
    expect(global).toMatch(/update\s+Reinstall installed plugins \(fetches sources only when needed\)/);
    expect(global).not.toContain('from the local source cache');
    // every global help row fits an 80-column terminal
    for (const line of global.split('\n')) expect(line.length).toBeLessThanOrEqual(80);

    const search = formatCommandHelp('search');
    expect(search).toContain('ag-plugin search docker');
    expect(search).not.toContain('react hooks');

    const update = formatCommandHelp('update');
    expect(update).toContain('cloned when its cache is\nmissing');
    expect(update).toContain('fetched when a plugin\'s skill folder moved upstream');
    expect(update).toMatch(/--sync\s+Pull every enabled source and rebuild the registry first/);
  });
});

describe('suggest helpers', () => {
  it('levenshtein', () => {
    expect(levenshtein('kitten', 'sitting')).toBe(3);
    expect(levenshtein('', 'abc')).toBe(3);
  });

  it('closest prefers prefix and small distances', () => {
    expect(closest('ins', ['install', 'info', 'list'])[0]).toBe('install');
    expect(closest('lst', ['list', 'sync'])).toEqual(['list']);
    expect(closest('qqqqqq', ['list'])).toEqual([]);
  });

  it('suggestCommand uses hint words', () => {
    expect(suggestCommand('ls')).toEqual(['list']);
    expect(suggestCommand('upgrade')).toEqual(['update']);
  });

  it('suggestPluginIds matches trailing id segments, names and typos', () => {
    const registry = [
      { id: 'angular', name: 'angular' },
      { id: 'src-a--skills--pdf', name: 'pdf' },
      { id: 'src-b--rules--typescript', name: 'TypeScript Rules' }
    ];
    expect(suggestPluginIds('pdf', registry)[0]).toBe('src-a--skills--pdf');
    expect(suggestPluginIds('angulr', registry)[0]).toBe('angular');
    expect(suggestPluginIds('typescript', registry)).toContain('src-b--rules--typescript');
    expect(suggestPluginIds('x', [])).toEqual([]);
  });
});
