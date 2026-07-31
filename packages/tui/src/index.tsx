import { render } from 'ink';
import { listProjects, registerProject, resolvePort, type ProjectEntry } from '@pied/core';
import { App } from './app.js';
import { loadSettings, resolveTheme } from './settings.js';

/**
 * `pied tui` — the one interactive surface in the CLI.
 *
 * It holds no capability the non-interactive commands lack. Every keystroke
 * marshals a `Command` and calls the same `CommandBus` over the same socket,
 * identifying as `cli` because a person at a terminal is what that origin
 * means. There is no `tui` origin and no row in `COMMAND_POLICY` for one.
 *
 * It is the only surface that spans projects, and it does that by holding one
 * client per project rather than by asking the core to serve more than one. A
 * daemon still owns exactly one project and one event log.
 */

/** Alternate buffer on/off. The caret in the input line is drawn, not the real one. */
const ENTER_FULLSCREEN = '\u001B[?1049h\u001B[?25l';
const LEAVE_FULLSCREEN = '\u001B[?25h\u001B[?1049l';

export interface TuiOptions {
  readonly projectDir: string;
  readonly port: number;
}

export async function runTui(opts: TuiOptions): Promise<number> {
  // The project you launched in is always in the list, even on a cold machine
  // where nothing has registered yet.
  registerProject(opts.projectDir, resolvePort(opts.projectDir, opts.port));
  const entries: ProjectEntry[] = listProjects();

  const settings = loadSettings();
  const theme = resolveTheme(settings);

  const out = process.stdout;
  out.write(ENTER_FULLSCREEN);
  try {
    const app = render(
      <App
        entries={entries}
        startDir={opts.projectDir}
        theme={theme}
        settings={settings}
      />,
      { exitOnCtrlC: true },
    );
    await app.waitUntilExit();
  } finally {
    // finally, not after exit: a throw mid-render must not leave the user
    // stranded in the alternate buffer with no cursor.
    out.write(LEAVE_FULLSCREEN);
  }
  return 0;
}
