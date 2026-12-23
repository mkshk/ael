// Runs a command to completion: stdin from a string, output collected, a timeout. Used for
// PostgreSQL's tools (./postgres.ts). No shell: arguments go to the program as they are.
import { spawn, type SpawnOptions } from 'node:child_process';
import type { CommandResult, CommandRunner } from './postgres';

const MAX_OUTPUT = 256 * 1024;

export function commandRunner(
  start: (command: string, args: string[], options: SpawnOptions) => ReturnType<typeof spawn> = spawn,
): CommandRunner {
  return (command, args, options) =>
    new Promise<CommandResult>((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (result: CommandResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = start(command, args, {
          ...(options.env ? { env: options.env } : {}),
          ...(options.cwd ? { cwd: options.cwd } : {}),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (error) {
        resolve({ code: null, stdout: '', stderr: error instanceof Error ? error.message : String(error) });
        return;
      }
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish({ code: null, stdout, stderr: `${stderr}\n${command} did not finish within ${Math.round((options.timeoutMs ?? 0) / 1000)} s` });
      }, options.timeoutMs ?? 120_000);
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout = (stdout + chunk.toString('utf8')).slice(-MAX_OUTPUT);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-MAX_OUTPUT);
      });
      child.once('error', (error) => finish({ code: null, stdout, stderr: `${stderr}${error.message}` }));
      child.once('close', (code) => finish({ code, stdout, stderr }));
      // pg_ctl leaves the server running; should it ever hold our pipes, 'close' would never come.
      child.once('exit', (code) => setTimeout(() => finish({ code, stdout, stderr }), 500).unref());
      child.stdin?.on('error', () => {}); // EPIPE if the program exits without reading
      child.stdin?.end(options.input ?? '');
    });
}
