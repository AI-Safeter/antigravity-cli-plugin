// Entry point of the non-interactive interface: parse argv, run one command,
// print its result (human or --json) and return the process exit code.

const util = require('util');
const { parseCli, wantsJson, formatGlobalHelp, formatCommandHelp, COMMANDS, BIN } = require('./args');
const { createOutput } = require('./output');
const { createCommands } = require('./commands');
const { CliError, UsageError, EXIT_OK, EXIT_FAILURE } = require('./errors');

function readVersion() {
  try {
    return require(require('../core/paths').PACKAGE_JSON_PATH).version;
  } catch (err) {
    return require('../../package.json').version;
  }
}

// In --json mode stdout must carry exactly one JSON document. Route stray
// console.log/info output from dependencies to stderr while a command runs.
function guardConsole(stderr) {
  const saved = { log: console.log, info: console.info, debug: console.debug };
  const toStderr = (...args) => { stderr.write(`${util.format(...args)}\n`); };
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  return () => Object.assign(console, saved);
}

function reportError(err, out, env = {}) {
  const isCliError = err instanceof CliError;
  const exitCode = isCliError ? err.exitCode : EXIT_FAILURE;
  if (out.json) {
    out.emitJson({ error: err.message, ...(isCliError ? err.details : {}) });
    return exitCode;
  }
  out.error(err.message, isCliError ? err.hint : null);
  if (err instanceof UsageError) {
    const spec = err.command && COMMANDS[err.command];
    out.info(spec
      ? `Usage: ${BIN} ${spec.usage}  (see '${BIN} help ${err.command}')`
      : `Run '${BIN} help' for usage.`);
  } else if (!isCliError && env.AG_PLUGIN_DEBUG && err.stack) {
    out.info(err.stack);
  }
  return exitCode;
}

// argv: arguments after the script path. io: { stdout, stderr, env, deps }
// (deps = fakes for tests). Resolves to an exit code; never throws.
async function run(argv, io = {}) {
  const { stdout = process.stdout, stderr = process.stderr, env = process.env, deps } = io;
  const out = createOutput({ json: wantsJson(argv), stdout, stderr, env });

  try {
    const parsed = parseCli(argv);
    switch (parsed.command) {
      case 'dashboard':
        throw new UsageError('No command given.');
      case 'version':
        if (out.json) out.emitJson({ version: readVersion() });
        else out.print(readVersion());
        return EXIT_OK;
      case 'help': {
        // out.c has colors disabled in JSON mode, so `usage` is plain text.
        const usage = parsed.topic
          ? formatCommandHelp(parsed.topic, { c: out.c })
          : formatGlobalHelp({ c: out.c, version: readVersion() });
        if (out.json) out.emitJson({ command: parsed.topic || null, usage });
        else out.print(usage);
        return EXIT_OK;
      }
      default: {
        const commands = createCommands(deps);
        const restoreConsole = out.json ? guardConsole(stderr) : null;
        let result;
        try {
          result = await commands[parsed.command](parsed, { out });
        } finally {
          if (restoreConsole) restoreConsole();
        }
        if (out.json) out.emitJson(result.data);
        else result.render(out);
        return result.exitCode;
      }
    }
  } catch (err) {
    return reportError(err, out, env);
  }
}

module.exports = { run, readVersion, formatGlobalHelp };
