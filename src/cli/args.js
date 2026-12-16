// Command-line grammar for the non-interactive interface: command specs,
// argv parsing (node:util parseArgs, strict) and help text.

const { parseArgs } = require('node:util');
const { UsageError } = require('./errors');
const { closest } = require('./suggest');

const BIN = 'ag-plugin';

const JSON_OPTION = { type: 'boolean', description: 'Print a single JSON document to stdout' };
const SCOPE_OPTIONS = {
  global: { type: 'boolean', short: 'g', description: 'User scope (~/.antigravity/plugins)' },
  project: { type: 'boolean', short: 'p', description: 'Project scope (./.antigravity/plugins)' }
};

const COMMANDS = {
  list: {
    summary: 'List plugins in the registry',
    usage: 'list [--installed] [--category <id>] [--source <id>] [--json]',
    options: {
      installed: { type: 'boolean', description: 'Only plugins installed in any scope' },
      category: { type: 'string', arg: 'id', description: 'Only plugins in this category (see `categories`)' },
      source: { type: 'string', arg: 'id', description: 'Only plugins from this source (see `sources`)' },
      json: JSON_OPTION
    },
    positionals: { min: 0, max: 0 },
    examples: ['list --category frontend', 'list --installed --json']
  },
  search: {
    summary: 'Fuzzy-search plugins by name, id, description and category',
    usage: 'search <query...> [--limit <n>] [--json]',
    options: {
      limit: { type: 'string', arg: 'n', description: 'Maximum number of results (default: 20)' },
      json: JSON_OPTION
    },
    positionals: { min: 1, max: Infinity, name: 'query' },
    examples: ['search docker', 'search pdf --limit 5 --json']
  },
  info: {
    summary: 'Show metadata, install state and SKILL.md of a plugin',
    usage: 'info <id> [--json]',
    options: { json: JSON_OPTION },
    positionals: { min: 1, max: 1, name: 'id' },
    examples: ['info angular']
  },
  install: {
    summary: 'Install plugins (project scope by default)',
    usage: 'install <id...> [-g|--global] [-p|--project] [--json]',
    options: { ...SCOPE_OPTIONS, json: JSON_OPTION },
    positionals: { min: 1, max: Infinity, name: 'id' },
    examples: ['install angular', 'install -g angular typescript']
  },
  uninstall: {
    summary: 'Remove plugins (from every scope unless -g/-p is given)',
    usage: 'uninstall <id...> [-g|--global] [-p|--project] [--json]',
    options: { ...SCOPE_OPTIONS, json: JSON_OPTION },
    positionals: { min: 1, max: Infinity, name: 'id' },
    examples: ['uninstall angular', 'uninstall -p angular']
  },
  update: {
    summary: 'Reinstall installed plugins (fetches sources only when needed)',
    details: [
      'Reinstalls from the local source cache. A source is cloned when its cache is',
      'missing, and fetched when a plugin\'s skill folder moved upstream. --sync',
      'pulls every enabled source and rebuilds the registry first.'
    ],
    usage: 'update [--sync] [--json]',
    options: {
      sync: { type: 'boolean', description: 'Pull every enabled source and rebuild the registry first' },
      json: JSON_OPTION
    },
    positionals: { min: 0, max: 0 },
    examples: ['update', 'update --sync']
  },
  sync: {
    summary: 'Clone/pull enabled sources and rebuild the user registry',
    usage: 'sync [--concurrency <n>] [--json]',
    options: {
      concurrency: { type: 'string', arg: 'n', description: 'Parallel git operations (default: 4)' },
      json: JSON_OPTION
    },
    positionals: { min: 0, max: 0 },
    examples: ['sync', 'sync --concurrency 8 --json']
  },
  categories: {
    summary: 'List categories with plugin counts',
    usage: 'categories [--json]',
    options: { json: JSON_OPTION },
    positionals: { min: 0, max: 0 }
  },
  sources: {
    summary: 'List configured skill sources',
    usage: 'sources [--json]',
    options: { json: JSON_OPTION },
    positionals: { min: 0, max: 0 }
  },
  help: {
    summary: 'Show help for a command',
    usage: 'help [command] [--json]',
    options: { json: JSON_OPTION },
    positionals: { min: 0, max: 1, name: 'command' }
  }
};

const COMMAND_NAMES = Object.keys(COMMANDS);

// Common words people type for a command we spell differently. Used only for
// "did you mean" hints, never accepted as commands.
const COMMAND_HINTS = {
  add: 'install', i: 'install', remove: 'uninstall', rm: 'uninstall', delete: 'uninstall',
  ls: 'list', find: 'search', show: 'info', view: 'info', upgrade: 'update', refresh: 'sync',
  version: '--version'
};

function suggestCommand(input) {
  const lower = String(input).toLowerCase();
  if (COMMAND_HINTS[lower]) return [COMMAND_HINTS[lower]];
  return closest(lower, COMMAND_NAMES, { max: 1, maxDistance: 2 });
}

const GLOBAL_FLAGS = new Set(['-h', '--help', '-v', '--version']);

function wantsJson(argv) {
  for (const arg of argv) {
    if (arg === '--') return false;
    if (arg === '--json') return true;
  }
  return false;
}

function parsePositiveInt(raw, flag, command) {
  if (!/^\d+$/.test(String(raw)) || Number(raw) < 1) {
    throw new UsageError(`Option '--${flag}' expects a positive integer, got '${raw}'.`, { command });
  }
  return Number(raw);
}

function translateParseError(err, command, spec) {
  const quoted = /'([^']+)'/.exec(err.message);
  const token = quoted ? quoted[1] : null;
  if (err.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' && token) {
    const flags = Object.keys(spec.options).map(f => `--${f}`).concat('--help');
    const suggestion = closest(token.replace(/=.*$/, ''), flags, { max: 1, maxDistance: 2 });
    return new UsageError(`Unknown option '${token}' for '${command}'.`, {
      command,
      details: suggestion.length ? { suggestions: suggestion } : undefined,
      hint: suggestion.length ? `Did you mean '${suggestion[0]}'?` : null
    });
  }
  if (err.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' && token) {
    const name = token.replace(/^-+/, '').split(/[ ,]/)[0];
    const opt = spec.options[name] || Object.values(spec.options).find(o => `-${o.short}` === token.split(/[ ,]/)[0]);
    if (opt && opt.type === 'string') {
      return new UsageError(`Option '--${name}' requires a value: --${name} <${opt.arg || 'value'}>.`, { command });
    }
    return new UsageError(`Option '${token.split(/[ ,]/)[0]}' does not take a value.`, { command });
  }
  return new UsageError(err.message, { command });
}

// Parse argv (without node and script path). Returns one of:
//   { command: 'dashboard' }
//   { command: 'version' }
//   { command: 'help', topic: string|null }
//   { command, json, ...normalized options }
// Throws UsageError for anything malformed.
function parseCli(argv) {
  if (!argv || argv.length === 0) return { command: 'dashboard' };

  // --json may also come first when it accompanies a global flag
  // (`ag-plugin --json --version`).
  const args = argv[0] === '--json' && GLOBAL_FLAGS.has(argv[1]) ? argv.slice(1) : argv;
  const [first, ...rest] = args;
  // `--help [command]` is `help [command]`: same topics, same errors (an
  // unknown topic is a usage error, exit 2).
  if (first === '-h' || first === '--help') return parseCli(['help', ...rest]);
  if (first === '-v' || first === '--version') return { command: 'version' };
  if (first.startsWith('-')) {
    throw new UsageError(`Unknown option '${first}'.`, {
      hint: `Options go after the command, e.g. '${BIN} list --json'.`
    });
  }

  const command = first;
  const spec = COMMANDS[command];
  if (!spec) {
    const suggestions = suggestCommand(command);
    throw new UsageError(`Unknown command '${command}'.`, {
      details: suggestions.length ? { suggestions } : undefined,
      hint: suggestions.length ? `Did you mean '${BIN} ${suggestions[0]}'?` : null
    });
  }

  const parseOptions = { help: { type: 'boolean', short: 'h' } };
  for (const [name, opt] of Object.entries(spec.options)) {
    parseOptions[name] = opt.short ? { type: opt.type, short: opt.short } : { type: opt.type };
  }

  let parsed;
  try {
    parsed = parseArgs({ args: rest, options: parseOptions, allowPositionals: true, strict: true });
  } catch (err) {
    throw translateParseError(err, command, spec);
  }
  const { values, positionals } = parsed;

  if (values.help) return { command: 'help', topic: command };

  const { min, max, name } = spec.positionals;
  if (positionals.length < min) {
    throw new UsageError(`Missing ${name === 'query' ? 'search query' : `<${name}>`} for '${command}'.`, { command });
  }
  if (positionals.length > max) {
    const extra = positionals.slice(max).join(' ');
    throw new UsageError(`Unexpected argument${positionals.length - max > 1 ? 's' : ''} for '${command}': ${extra}`, { command });
  }

  const result = { command, json: Boolean(values.json) };

  switch (command) {
    case 'list':
      result.installed = Boolean(values.installed);
      result.category = values.category;
      result.source = values.source;
      break;
    case 'search':
      result.query = positionals.join(' ').trim();
      if (!result.query) throw new UsageError(`Missing search query for 'search'.`, { command });
      result.limit = values.limit !== undefined ? parsePositiveInt(values.limit, 'limit', command) : 20;
      break;
    case 'info':
      result.id = positionals[0];
      break;
    case 'install':
    case 'uninstall':
      if (values.global && values.project) {
        throw new UsageError(`Options '-g/--global' and '-p/--project' cannot be combined.`, { command });
      }
      result.ids = [...new Set(positionals)];
      if (command === 'install') {
        result.scope = values.global ? 'user' : 'project';
      } else {
        result.scopes = values.global ? ['user'] : values.project ? ['project'] : null;
      }
      break;
    case 'update':
      result.sync = Boolean(values.sync);
      break;
    case 'sync':
      if (values.concurrency !== undefined) {
        result.concurrency = parsePositiveInt(values.concurrency, 'concurrency', command);
      }
      break;
    case 'help': {
      const topic = positionals[0] || null;
      if (topic && !COMMANDS[topic]) {
        const suggestions = suggestCommand(topic);
        throw new UsageError(`Unknown command '${topic}'.`, {
          command: 'help',
          details: suggestions.length ? { suggestions } : undefined,
          hint: suggestions.length ? `Did you mean '${BIN} help ${suggestions[0]}'?` : null
        });
      }
      return { command: 'help', topic };
    }
    default:
      break;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Help text

function plain(text) { return text; }

function formatOptionRows(options) {
  const rows = Object.entries(options).map(([name, opt]) => {
    const flag = `${opt.short ? `-${opt.short}, ` : '    '}--${name}${opt.arg ? ` <${opt.arg}>` : ''}`;
    return [flag, opt.description];
  });
  rows.push(['-h, --help', 'Show this help']);
  return rows;
}

function table(rows, indent = '  ') {
  const width = Math.max(...rows.map(([left]) => left.length)) + 3;
  return rows.map(([left, right]) => `${indent}${left.padEnd(width)}${right || ''}`.trimEnd()).join('\n');
}

function formatGlobalHelp({ c, version } = {}) {
  const bold = c ? c.bold : plain;
  const dim = c ? c.dim : plain;
  const cyan = c ? c.cyan : plain;
  const lines = [
    `${bold(BIN)}${version ? ` ${dim(`v${version}`)}` : ''} - Antigravity-CLI plugin manager`,
    '',
    bold('Usage:'),
    `  ${BIN}                        ${dim('Interactive dashboard')}`,
    `  ${BIN} <command> [options]`,
    '',
    bold('Commands:'),
    table(COMMAND_NAMES.map(name => [cyan(name.padEnd(11)), COMMANDS[name].summary])),
    '',
    bold('Global options:'),
    table([
      ['-h, --help', 'Show help (also: ag-plugin <command> --help)'],
      ['-v, --version', 'Print the version'],
      ['    --json', 'Machine-readable output (every command, --help and --version)']
    ]),
    '',
    bold('Scopes:'),
    table([
      ['project (default)', './.antigravity/plugins of the current directory'],
      ['user (-g)', '~/.antigravity/plugins, available in every project']
    ]),
    dim('  In your home directory both are the same folder: use -g there.'),
    '',
    bold('Exit codes:'),
    '  0 ok, 1 operation failed, 2 usage error',
    '',
    `Run '${BIN} help <command>' for details on a command.`
  ];
  return lines.join('\n');
}

function formatCommandHelp(command, { c } = {}) {
  const spec = COMMANDS[command];
  if (!spec) return formatGlobalHelp({ c });
  const bold = c ? c.bold : plain;
  const lines = [
    `${bold('Usage:')} ${BIN} ${spec.usage}`,
    '',
    spec.summary + '.'
  ];
  if (spec.details) lines.push('', ...spec.details);
  if (command !== 'help') {
    lines.push('', bold('Options:'), table(formatOptionRows(spec.options)));
  }
  if (spec.examples && spec.examples.length) {
    lines.push('', bold('Examples:'), ...spec.examples.map(e => `  ${BIN} ${e}`));
  }
  return lines.join('\n');
}

module.exports = {
  BIN,
  COMMANDS,
  COMMAND_NAMES,
  parseCli,
  wantsJson,
  suggestCommand,
  formatGlobalHelp,
  formatCommandHelp
};
