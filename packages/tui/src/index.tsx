import { render } from 'ink';
import { DaemonClient, type ClientOptions } from '@pied/cli/client';
import { DEFAULT_HOST } from '@pied/shared';
import { App } from './app.js';

/**
 * `pied tui` — the one interactive surface in the CLI.
 *
 * It holds no capability the non-interactive commands lack. Every keystroke
 * marshals a `Command` and calls the same `CommandBus` over the same socket,
 * identifying as `cli` because a person at a terminal is what that origin
 * means. There is no `tui` origin and no row in `COMMAND_POLICY` for one.
 */

/** Alternate buffer on/off. The caret in the input line is drawn, not the real one. */
const ENTER_FULLSCREEN = '\u001B[?1049h\u001B[?25l';
const LEAVE_FULLSCREEN = '\u001B[?25h\u001B[?1049l';

export async function runTui(opts: ClientOptions): Promise<number> {
  const client = new DaemonClient(opts);
  // Connect before taking the screen: a daemon that will not start should print
  // an ordinary error, not flash an empty dashboard and vanish with it.
  await client.connect();

  const host = opts.host ?? DEFAULT_HOST;
  const out = process.stdout;
  out.write(ENTER_FULLSCREEN);
  try {
    const app = render(<App client={client} url={`http://${host}:${opts.port}`} />, {
      exitOnCtrlC: true,
    });
    await app.waitUntilExit();
  } finally {
    // finally, not after exit: a throw mid-render must not leave the user
    // stranded in the alternate buffer with no cursor.
    out.write(LEAVE_FULLSCREEN);
    client.close();
  }
  return 0;
}
