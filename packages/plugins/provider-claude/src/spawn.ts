import { spawn } from 'node:child_process';
import { Transform } from 'node:stream';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import type { ProviderOutput } from './output.js';

/**
 * Spawning the CLI ourselves, only so something is watching its stdout.
 *
 * The SDK offers no view of stdout — `options.stderr` is a callback, the
 * transport is not pluggable, and `ProcessTransport.readMessages` parses each
 * line and throws the SyntaxError straight through the caller's `for await`. So
 * the nearest surface we own is the pipe itself, and `spawnClaudeCodeProcess` is
 * the seam the SDK provides for owning it. A copy of stdout goes to the
 * `ProviderOutput` on its way past; the SDK reads the tap rather than the child,
 * so nothing can be consumed before it is seen.
 *
 * Two things move here as a consequence, and both are deliberate:
 *
 *  - **stderr is wired here, not through `options.stderr`.** That option is read
 *    only inside the SDK's own `spawnLocalProcess`, which a custom spawn
 *    replaces — leaving it set would have looked like it still worked.
 *  - **`options.env` is passed through untouched.** The SDK has already set
 *    `CLAUDE_CODE_ENTRYPOINT`, removed `NODE_OPTIONS` and settled `DEBUG` by the
 *    time it hands us the options; anything added here would be second-guessing
 *    a decision that was already made.
 *
 * The SDK's `existsSync` pre-flight on the executable is skipped, which is what
 * a custom spawn always costs. Nothing here sets `pathToClaudeCodeExecutable`,
 * so the path is the `cli.js` inside the SDK package and a missing one is not a
 * failure a user can reach; if it ever happened, `spawn` raises `ENOENT`, the
 * SDK's own `error` handler turns it into `Failed to spawn Claude Code process`,
 * and `probe()` reports a missing CLI before a dispatch either way.
 */

export type SpawnClaude = NonNullable<Options['spawnClaudeCodeProcess']>;

/** Builds the spawn for one attempt, bound to that attempt's recorder. */
export type SpawnFor = (out: ProviderOutput) => SpawnClaude;

/**
 * A pass-through that copies what it carries into `out`.
 *
 * Exported because the tests drive the real SDK through a scripted stdout, and a
 * fake that bypassed this would be testing the fake.
 */
export function tapStdout(out: ProviderOutput): Transform {
  return new Transform({
    transform(chunk: Buffer | string, _encoding, done): void {
      out.noteStdout(chunk.toString());
      done(null, chunk);
    },
  });
}

export function spawnClaude(out: ProviderOutput, onStderr: (data: string) => void): SpawnClaude {
  return ({ command, args, cwd, env, signal }) => {
    const child = spawn(command, args, {
      cwd,
      env,
      signal,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    child.stderr.on('data', (data: Buffer) => {
      const text = data.toString();
      out.noteStderr(text);
      onStderr(text);
    });

    const stdout = child.stdout.pipe(tapStdout(out));

    return {
      stdin: child.stdin,
      stdout,
      get killed(): boolean {
        return child.killed;
      },
      get exitCode(): number | null {
        return child.exitCode;
      },
      kill: (signalName) => child.kill(signalName),
      on: (event, listener) => void child.on(event, listener as never),
      once: (event, listener) => void child.once(event, listener as never),
      off: (event, listener) => void child.off(event, listener as never),
    };
  };
}
