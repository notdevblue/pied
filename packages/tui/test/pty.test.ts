import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The TUI in a real terminal.
 *
 * Everything else about this surface is exercised against a fake client and
 * ink's test renderer, which is enough to check layout arithmetic and never
 * enough to check the product. This test runs the built CLI under a pseudo
 * terminal, against a real daemon, and reads the screen back through a terminal
 * emulator — the same path a person's keystrokes take.
 *
 * That is not a luxury. The first run of it found four defects nothing else
 * could see: agent ids rendered as truncated UUIDs where a name belonged,
 * permission cards showing `JSON.stringify` of a tool's whole input, a summary
 * that counted agents where it should have counted cards, and a discarded agent
 * still advertising four unanswerable permission prompts.
 *
 * It is skipped rather than failed when the pty module or the build is absent:
 * a native module that has no prebuild for someone's platform must not turn
 * `npm test` red for work that has nothing to do with the terminal.
 */

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, '..', '..', 'cli', 'dist', 'bin.js');

interface Pty {
  spawn: (
    file: string,
    args: string[],
    opts: Record<string, unknown>,
  ) => {
    onData: (cb: (d: string) => void) => void;
    write: (d: string) => void;
    resize: (cols: number, rows: number) => void;
    kill: () => void;
  };
}
interface TerminalCtor {
  new (opts: Record<string, unknown>): {
    write: (d: string) => void;
    resize: (cols: number, rows: number) => void;
    rows: number;
    buffer: { active: { viewportY: number; getLine: (n: number) => { translateToString: (trim: boolean) => string } | undefined } };
  };
}

let pty: Pty | undefined;
let Terminal: TerminalCtor | undefined;
try {
  pty = (await import('@homebridge/node-pty-prebuilt-multiarch')) as unknown as Pty;
  // @xterm/headless is CommonJS, so under NodeNext the class is on default.
  const xterm = (await import('@xterm/headless')) as unknown as {
    Terminal?: TerminalCtor;
    default?: { Terminal: TerminalCtor };
  };
  Terminal = xterm.Terminal ?? xterm.default?.Terminal;
} catch {
  // No prebuild for this platform, or the optional dependency was skipped.
}

const runnable = pty !== undefined && Terminal !== undefined && existsSync(CLI);

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => res(port));
    });
  });
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Set once the temp home exists; read back to check what the TUI wrote. */
let readRegistry: () => { dir: string }[] = () => [];
const registered = (): { dir: string }[] => readRegistry();

describe.skipIf(!runnable)('pied tui, in a terminal', () => {
  let home: string;
  let project: string;
  let daemon: ChildProcess;
  let port: number;
  let env: NodeJS.ProcessEnv;
  /** A second directory, so there is somewhere to add from. */
  let sibling: string;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pied-pty-home-'));
    project = mkdtempSync(join(tmpdir(), 'pied-pty-proj-'));
    sibling = mkdtempSync(join(tmpdir(), 'pied-pty-other-'));
    env = { ...process.env, PIED_HOME: home, PIED_TUI_THEME: 'dark' };
    // A machine layer already exists, so these runs do not open on the
    // first-run questions. That screen has its own test.
    writeFileSync(join(home, 'config.json'), '{}');
    readRegistry = () => {
      const path = join(home, 'projects.json');
      if (!existsSync(path)) return [];
      return (JSON.parse(readFileSync(path, 'utf8')) as { projects: { dir: string }[] }).projects;
    };

    // A repository, because that is what the git plugin expects to find.
    writeFileSync(join(project, 'README.md'), '# scratch\n');
    execFileSync('git', ['init', '-q'], { cwd: project });
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });

    // Started here rather than left to auto-start, so it can be killed again.
    port = await freePort();
    daemon = spawn(process.execPath, [CLI, 'daemon', '--port', String(port)], {
      cwd: project,
      env,
      stdio: 'ignore',
    });
    for (let i = 0; i < 80; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, {
          signal: AbortSignal.timeout(500),
        });
        if (res.ok) break;
      } catch {
        // Not up yet.
      }
      await wait(250);
    }
  }, 60_000);

  afterAll(() => {
    daemon?.kill();
    for (const dir of [home, project, sibling]) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // A worktree or sqlite handle may still be open on Windows.
      }
    }
  });

  async function open(cols = 96, rows = 28) {
    const term = new Terminal!({ cols, rows, allowProposedApi: true });
    const child = pty!.spawn(process.execPath, [CLI, 'tui'], {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: project,
      env,
    });
    child.onData((d) => term.write(d));

    const screen = (): string[] => {
      const b = term.buffer.active;
      const out: string[] = [];
      for (let y = 0; y < term.rows; y++) {
        out.push((b.getLine(b.viewportY + y)?.translateToString(true) ?? '').replace(/\s+$/, ''));
      }
      return out;
    };

    const press = async (...keys: string[]): Promise<void> => {
      for (const k of keys) {
        child.write(k);
        await wait(250);
      }
    };
    const type = async (text: string): Promise<void> => {
      for (const ch of text) {
        child.write(ch);
        await wait(30);
      }
      await wait(200);
    };

    const text = (): string => screen().join('\n');

    /**
     * Wait for the screen to say something, rather than looking once.
     *
     * Every `press` and `type` above settles on a fixed delay, which is a bet
     * that the render lands within it. Alone it always did; sharing a machine
     * with thirty other test files it lost about one run in three, and the
     * failure read as a missing feature rather than as a slow one.
     *
     * That stopped being a test-suite annoyance the day the core began running
     * `validateCommand` itself: a flaky assertion here now fails an agent's
     * validation, hands it a failure it cannot fix, and burns both of its
     * retries. The bound is generous because being slow costs a second and
     * being wrong costs an agent two turns.
     */
    // 30s, not 8. A poll costs nothing when the answer is already there — it
    // returns on the first check — so the bound is not a delay, it is how much
    // contention the test tolerates before calling a slow render a broken one.
    // Eight seconds was enough alone and not enough sharing a machine with the
    // other 32 files in this suite, which is the only way it ever runs.
    const until = async (ready: () => boolean, timeoutMs = 30_000): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (ready()) return true;
        if (Date.now() >= deadline) return false;
        await wait(50);
      }
    };

    const see = async (want: string, timeoutMs = 30_000): Promise<void> => {
      if (await until(() => text().includes(want), timeoutMs)) return;
      expect(text(), `waited ${timeoutMs}ms for the screen to show it`).toContain(want);
    };

    // Waited for, not slept through. This was 2500ms, which is plenty on an
    // idle machine and not remotely enough with four agents running the whole
    // suite at once — and what it produced was a blank screen that every later
    // assertion then read as a missing feature. The startup cost is a daemon
    // connection and a first render, so the honest condition is "it drew
    // something".
    await until(() => screen().some((l) => l.trim().length > 0), 30_000);
    return { child, term, screen, press, type, text, see, until };
  }

  const CTRL_C = String.fromCharCode(3);
  const ENTER = '\r';

  /** The footer says twice, so the test presses twice. */
  async function pressTwiceForQuit(child: { write: (d: string) => void }): Promise<void> {
    child.write(CTRL_C);
    await wait(400);
    child.write(CTRL_C);
  }
  const ESC = String.fromCharCode(27);
  const DOWN = `${ESC}[B`;
  const UP = `${ESC}[A`;
  const RIGHT = `${ESC}[C`;

  it('opens on the project list and says what the keys are', async () => {
    const t = await open();
    try {
      await t.see('↑↓ choose · ⏎ open · a add · x remove · ctrl+c quit');
      // The project it was launched in is registered and listed by name.
      await t.see(project.slice(-12));
    } finally {
      t.child.kill();
    }
  }, 60_000);

  /**
   * Adding a project by pointing at it.
   *
   * The registry only learned about a directory when a command was run inside
   * it, which is no help for one you are not standing in. Adding must not start
   * anything either — ten added projects would otherwise be ten node processes.
   */
  it('takes a typed path and puts that directory on the list', async () => {
    const t = await open();
    try {
      await t.press('a');
      await t.see('add a project');

      // The prompt starts empty, so an absolute path is simply typed.
      await t.press('/');
      await t.type(sibling);
      await t.press(ENTER);
      // Landed there rather than added blind, so what gets registered is
      // something the user has looked at.
      await t.see(sibling);

      await t.press(ENTER);
      // Settle first, then read one frame: the assertions below are about a
      // single screen agreeing with itself, not about waiting for it.
      await t.see('⏎ open');
      const after = t.text();
      // The list column truncates a long name, so the registry is the honest
      // check that it was added — and that no daemon was started for it.
      expect(after).toContain('off');
      expect(registered().map((r) => resolve(r.dir))).toContain(resolve(sibling));
    } finally {
      t.child.kill();
    }
  }, 60_000);

  it('opens the workbench on enter, with a prompt that asks for words', async () => {
    const t = await open();
    try {
      await t.press(ENTER);
      await t.see('Project');
      const text = t.text();
      expect(text).toContain('Agents');
      expect(text).toContain('Chat');
      expect(text).toContain('No agent has been started yet.');
      expect(text).toContain('what needs doing?');
      expect(text).toContain('⏎ send');
    } finally {
      t.child.kill();
    }
  }, 60_000);

  it('puts what you type in the prompt, and a leading slash opens the menu', async () => {
    const t = await open();
    try {
      await t.press(ENTER);
      await t.type('the a/b test');
      await t.see('the a/b test');
      // A slash mid-sentence is a slash, not a command.
      expect(t.text()).not.toContain('/projects   switch');

      await t.press(ESC);
      await t.type('/');
      await t.see('/agents');
      await t.see('/theme');
    } finally {
      t.child.kill();
    }
  }, 60_000);

  /**
   * The composer's arrows, in a terminal.
   *
   * `↑↓` for the field and `←→` for the text is the sort of split that reads
   * fine in a keymap and can still be wrong once a real terminal is decoding
   * the escape sequences.
   */
  it('opens the plan composer and moves between its fields with the arrows', async () => {
    const t = await open();
    try {
      await t.press(ENTER);
      await t.type('/new');
      await t.press(ENTER);
      await t.see('new plan');
      await t.see('↑↓ field');

      await t.type('fix the redirect');
      await t.press(UP);
      // The model is a picker over what the providers advertise, so it is
      // chosen with the arrows. The list arrives from a probe, which spawns
      // `claude` twice — hence the wait before expecting anything on it.
      await wait(2500);
      await t.press(RIGHT);
      await t.see('▸ model');
      expect(t.text()).not.toContain('provider default');
      // The request survived the trip to the other field and back.
      await t.press(DOWN);
      await t.see('▸ request');
      await t.see('fix the redirect');
    } finally {
      t.child.kill();
    }
  }, 60_000);

  it('walks into the agent list and back out again', async () => {
    const t = await open();
    try {
      await t.press(ENTER);
      await t.type('/agents');
      await t.press(ENTER);
      // Two panes now, so the footer offers the same axes the browser does.
      await t.see('↑↓ choose · →/⏎ open transcript');
      await t.press(ESC);
      await t.see('⏎ send');
    } finally {
      t.child.kill();
    }
  }, 60_000);

  /**
   * The frame has to fit the terminal it is actually in.
   *
   * ink answers an overflowing box by dropping its top line rather than
   * throwing, so this is checked against a real emulator: anything past the
   * bottom row would have scrolled the alternate buffer, and anything past the
   * last column would have wrapped into a row that does not exist.
   */
  it('fits the terminal, and still fits it after a resize', async () => {
    const t = await open(100, 30);
    try {
      await t.press(ENTER);
      let lines = t.screen();
      expect(lines).toHaveLength(30);
      for (const l of lines) expect(l.length).toBeLessThanOrEqual(100);

      t.term.resize(60, 18);
      t.child.resize(60, 18);
      // Waited for rather than slept on. A fixed delay here is what made this
      // test lose about one run in three under load, and since the core began
      // running `validateCommand` itself that lands on a dispatched agent as a
      // build failure it did not cause and cannot fix.
      //
      // The condition is the reflow, not a string: `⏎ send` was already on the
      // 100-column screen, so polling for it returned instantly and read a
      // frame still holding 68-character lines.
      // Both halves, and the second one is why: a blank screen satisfies
      // "every line fits", so waiting on the reflow alone passed instantly
      // against a frame the TUI had not drawn yet, and the real assertion then
      // failed on emptiness. A settle condition that the degenerate case
      // satisfies is not a settle condition.
      await t.until(
        () => t.text().includes('⏎ send') && t.screen().every((l) => l.length <= 60),
      );
      lines = t.screen();
      expect(lines).toHaveLength(18);
      for (const l of lines) expect(l.length).toBeLessThanOrEqual(60);
      expect(lines.join('\n')).toContain('⏎ send');
    } finally {
      t.child.kill();
    }
  }, 60_000);

  it('leaves the alternate buffer on the way out', async () => {
    const cols = 96;
    const term = new Terminal!({ cols, rows: 28, allowProposedApi: true });
    let raw = '';
    const child = pty!.spawn(process.execPath, [CLI, 'tui'], {
      name: 'xterm-256color',
      cols,
      rows: 28,
      cwd: project,
      env,
    });
    child.onData((d) => {
      raw += d;
      term.write(d);
    });
    await wait(2500);
    // ctrl+c twice, the way the footer says.
    await pressTwiceForQuit(child);
    await wait(800);
    // A TUI that exits without restoring the screen leaves the user staring at
    // a dead frame with no cursor.
    expect(raw).toContain(`${String.fromCharCode(27)}[?1049l`);
    expect(raw).toContain(`${String.fromCharCode(27)}[?25h`);
    child.kill();
  }, 60_000);
});
