// Command-line parsing for the app's scripts: node:util parseArgs, but a mistake prints the
// usage line instead of a stack trace.
//
// zsh does not treat `#` as a comment at an interactive prompt unless `interactivecomments`
// is set. If a command is pasted with a trailing comment, the `#` and the words after it
// reach the script as arguments, so the message says that too.
import { parseArgs } from 'node:util';

/**
 * Parses process.argv (or `args`). On `--help` prints the usage and exits 0; on any parse
 * error prints the problem and the usage and exits 2.
 *
 * @param {string} name the script's name, used as the message prefix
 * @param {string} usage one or more usage lines, without the "usage:" prefix
 * @param {import('node:util').ParseArgsConfig['options']} options
 * @param {string[]} [args]
 */
export function parseCliArgs(name, usage, options, args = process.argv.slice(2)) {
  const withHelp = { ...options, help: { type: 'boolean', short: 'h', default: false } };
  let values;
  try {
    ({ values } = parseArgs({ args, options: withHelp, allowPositionals: false, strict: true }));
  } catch (error) {
    if (typeof error?.code !== 'string' || !error.code.startsWith('ERR_PARSE_ARGS_')) throw error;
    console.error(`${name}: ${error.message}`);
    console.error(`usage: ${usage}`);
    if (args.some((arg) => arg.startsWith('#'))) {
      console.error(
        `${name}: an argument starts with '#'. zsh passes a pasted comment to the command unless ` +
          '`setopt interactivecomments` is on; run the command without the comment.',
      );
    }
    process.exit(2);
  }
  if (values.help) {
    console.log(`usage: ${usage}`);
    process.exit(0);
  }
  delete values.help;
  return values;
}
