// Errors that carry a process exit code. Anything else that escapes a command
// is treated as an operation failure (exit 1).

const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;

class CliError extends Error {
  // details: extra fields merged into the JSON error document
  // (e.g. { suggestions: [...] }); hint: extra line for human output.
  constructor(message, { exitCode = EXIT_FAILURE, details, hint } = {}) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
    this.details = details || {};
    this.hint = hint || null;
  }
}

class UsageError extends CliError {
  constructor(message, { command, details, hint } = {}) {
    super(message, { exitCode: EXIT_USAGE, details, hint });
    this.name = 'UsageError';
    this.command = command || null;
  }
}

module.exports = { CliError, UsageError, EXIT_OK, EXIT_FAILURE, EXIT_USAGE };
