import { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useApp, useInput, useStdout } from 'ink';
import type { DoctorReport } from '@pied/plugin-api';
import {
  allModels,
  configSet,
  findProject,
  forgetProject,
  piedHome,
  registerProject,
  providerModels,
  resolvePort,
  setPiedHome,
  type ProjectEntry,
} from '@pied/core';
import {
  PARKABLE,
  buildFeed,
  defaultGate,
  gates,
  type AgentSnapshot,
  type Command,
  type FeedEntry,
  type Gate,
} from '@pied/shared';
import { type ClientFactory, type ProjectView, useFleet } from './fleet.js';
import { eventsForAgent, transcriptLines } from './model.js';
import {
  type BrowseState,
  browseKey,
  columnsFor,
  startAt,
} from './browse.js';
import {
  type ComposeState,
  composeKey,
  startCompose,
  withComposeModels,
} from './compose.js';
import { type SetupState, needsSetup, setupKey, startSetup, withModels } from './setup.js';
import {
  AgentPicker,
  AgentScreen,
  BrowseScreen,
  ComposeScreen,
  ProjectsScreen,
  SetupScreen,
  WorkbenchScreen,
  type Choice,
} from './screens.js';
import { Pager, SystemPanel, type PluginRow } from './overlays.js';
import { EMPTY_DRAFT, applyKey, type Draft } from './input.js';
import { PaletteContext } from './palette.js';
import { PALETTES, type ThemeName } from './theme.js';
import { type TuiSettings, saveSettings } from './settings.js';
import { useStaleBuild } from './stale.js';

/**
 * Projects, then a conversation.
 *
 * The first version was a dashboard with a nav mode and a dozen single-letter
 * commands, and it failed the only test that matters: someone who opened it
 * could not tell what to do with it. This one has one always-focused input, and
 * every key it offers is printed on the screen at the moment it works.
 */

type Screen =
  | { kind: 'setup'; state: SetupState }
  | { kind: 'projects' }
  | { kind: 'browse'; state: BrowseState }
  | { kind: 'compose'; dir: string; state: ComposeState }
  | { kind: 'project'; dir: string }
  | { kind: 'agents'; dir: string }
  | { kind: 'agent'; dir: string; agentId: string }
  | { kind: 'pager'; dir: string; title: string; lines: readonly string[] }
  | {
      kind: 'system';
      dir: string;
      plugins: readonly PluginRow[] | undefined;
      doctor: DoctorReport | undefined;
    };

export interface SlashCommand {
  readonly name: string;
  readonly help: string;
}

export const COMMANDS: readonly SlashCommand[] = [
  { name: '/new', help: 'a plan request with the model to use' },
  { name: '/setup', help: 'the first-run questions again: home, model, effort' },
  { name: '/agents', help: 'every agent here, and its full transcript' },
  { name: '/projects', help: 'switch to another project' },
  { name: '/system', help: 'plugins and doctor' },
  { name: '/theme', help: 'switch between dark and light' },
  { name: '/quit', help: 'leave the TUI; the daemons keep running' },
];

/**
 * `/` starts a command only as the first character of the line.
 *
 * Anywhere else it is a slash, because that is what typing into a prose box has
 * to mean. Showing the menu the moment it *is* a command is the other half —
 * otherwise the prefix is an invisible mode.
 */
export function slashMatches(value: string): readonly SlashCommand[] | undefined {
  if (!value.startsWith('/')) return undefined;
  const word = value.split(/\s+/)[0] ?? '/';
  const hits = COMMANDS.filter((c) => c.name.startsWith(word));
  return hits.length > 0 ? hits : undefined;
}

function useTerminalSize(): { cols: number; rows: number } {
  const { stdout } = useStdout();
  const [size, setSize] = useState({ cols: stdout.columns ?? 80, rows: stdout.rows ?? 24 });
  useEffect(() => {
    const onResize = (): void => setSize({ cols: stdout.columns ?? 80, rows: stdout.rows ?? 24 });
    stdout.on('resize', onResize);
    return () => {
      stdout.off('resize', onResize);
    };
  }, [stdout]);
  return size;
}

export function App({
  entries,
  startDir,
  theme: initialTheme,
  settings,
  firstRun,
  createClient,
}: {
  entries: readonly ProjectEntry[];
  startDir: string;
  theme: ThemeName;
  settings: TuiSettings;
  /**
   * Whether to open on the first-run questions. Defaults to "the machine layer
   * does not exist yet"; passed explicitly by tests, which must not behave
   * differently depending on whether the developer has run the wizard.
   */
  firstRun?: boolean;
  /** Test seam — see `ClientFactory`. Production passes nothing. */
  createClient?: ClientFactory;
}) {
  const { exit } = useApp();
  // Grows when a project is added from the browser, so the fleet picks it up
  // without a restart.
  const [registered, setRegistered] = useState<readonly ProjectEntry[]>(entries);
  const fleet = useFleet(registered, startDir, createClient);
  const { cols, rows } = useTerminalSize();

  const [theme, setTheme] = useState<ThemeName>(initialTheme);
  // Shown when the machine layer does not exist yet, which is the closest
  // thing to "first run" that survives a reinstall.
  const [screen, setScreen] = useState<Screen>(() =>
    (firstRun ?? needsSetup())
      ? { kind: 'setup', state: startSetup(piedHome()) }
      : { kind: 'projects' },
  );
  const [listCursor, setListCursor] = useState(0);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [answerTo, setAnswerTo] = useState<{ agentId: string; requestId: string } | undefined>(
    undefined,
  );
  const [selectedGate, setSelectedGate] = useState<string | undefined>(undefined);
  // The workbench keeps one agent under the chat pane. This is intentionally
  // separate from the project-list cursor: shifting attention between workers
  // must not also move the project that the terminal is connected to.
  const [selectedAgentId, setSelectedAgentId] = useState<string | undefined>(undefined);
  // `agent.created` is streamed asynchronously. Keep an acknowledgement in
  // the UI between pressing enter and the first durable event so a request
  // never looks like it vanished.
  const [sending, setSending] = useState<{ agentId?: string; text: string } | undefined>(undefined);
  const [choice, setChoice] = useState<
    { title: string; choices: readonly (Choice & { run: () => void })[]; focus: number } | undefined
  >(undefined);
  const [scroll, setScroll] = useState(0);
  const [error, setError] = useState<string | undefined>(undefined);
  const [tick, setTick] = useState(0);
  const quitArmed = useRef(false);
  const [lastModel, setLastModel] = useState('');

  const projects = fleet.projects;
  // Removing the last row would otherwise leave the cursor past the end.
  const listAt = Math.min(listCursor, Math.max(0, projects.length - 1));
  const dir = 'dir' in screen ? screen.dir : undefined;
  const project = projects.find((p) => p.entry.dir === dir);

  const feed: FeedEntry[] = useMemo(
    () => (project ? buildFeed(project.snapshot, project.events) : []),
    [project],
  );
  const openGates = useMemo(() => gates(feed), [feed]);

  const agentList: readonly AgentSnapshot[] = project?.snapshot.agents ?? [];

  // Prefer the orchestrator as the default conversation, then keep the person
  // on whatever worker they chose until it goes away. A freshly-created
  // orchestrator is selected by `requestPlan` before this effect needs to.
  useEffect(() => {
    if (agentList.some((a) => a.agentId === selectedAgentId)) return;
    setSelectedAgentId(agentList.find((a) => a.kind === 'orchestrator')?.agentId ?? agentList[0]?.agentId);
  }, [agentList, selectedAgentId]);

  // The local acknowledgement lasts until the daemon has recorded that the
  // target agent began moving. After that the Agents rail has the authoritative
  // status and queued-message count.
  useEffect(() => {
    if (!sending?.agentId) return;
    const target = agentList.find((a) => a.agentId === sending.agentId);
    if (target && target.state !== 'PLAN_PROPOSED') setSending(undefined);
  }, [agentList, sending]);

  // The gate the keyboard is aimed at, oldest first. Re-picked only once the
  // one you were looking at has been answered and is gone.
  useEffect(() => {
    setSelectedGate((g) => (g && openGates.some((x) => x.key === g) ? g : defaultGate(feed)));
  }, [feed, openGates]);

  // Asked once, and only while the screen that needs it is up: it loads the
  // plugins and probes them, which is a second or two and pointless otherwise.
  /**
   * What the providers say they can run.
   *
   * Asked once, and only while a screen that offers the choice is open: it
   * loads the plugins and probes them, which costs a second or two and is
   * wasted everywhere else. Whichever screen is up when the answer lands gets
   * it — a picker that filled in only if you were quick enough would be worse
   * than no picker.
   */
  const [models, setModels] = useState<readonly string[]>([]);
  const wantsModels = screen.kind === 'setup' || screen.kind === 'compose';
  useEffect(() => {
    if (!wantsModels || models.length > 0) return;
    let live = true;
    void providerModels(startDir)
      .then((providers) => {
        if (!live) return;
        const found = allModels(providers.filter((x) => x.available));
        setModels(found);
        setScreen((sc) => {
          if (sc.kind === 'setup') return { ...sc, state: withModels(sc.state, found) };
          if (sc.kind === 'compose') {
            return { ...sc, state: withComposeModels(sc.state, found) };
          }
          return sc;
        });
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [wantsModels, startDir, models.length]);

  const busy = projects.some((p) => p.snapshot.agents.some((a) => a.state === 'RUNNING'));
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setTick((n) => n + 1), 120);
    return () => clearInterval(t);
  }, [busy]);

  const run = (fn: () => Promise<unknown>): void => {
    setError(undefined);
    void fn().catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  };
  const exec = (at: string, command: Command): void => {
    run(() => fleet.execute(at, command));
  };

  const requestPlan = (
    at: string,
    command: Extract<Command, { type: 'plan.request' }>,
  ): void => {
    setError(undefined);
    setSending({ text: 'sending to the orchestrator…' });
    void fleet
      .execute(at, command)
      .then(({ agentId }) => {
        setSelectedAgentId(agentId);
        setSending({ agentId, text: 'orchestrator accepted the request — starting…' });
      })
      .catch((err: unknown) => {
        setSending(undefined);
        setError(err instanceof Error ? err.message : String(err));
      });
  };

  /**
   * Put a directory on the list.
   *
   * Registering is all this does — it claims a port and writes the row. No
   * daemon starts until the project is opened, which keeps "add ten of them"
   * from spawning ten node processes.
   */
  const addProject = (at: string): void => {
    if (findProject(at)) {
      setScreen({ kind: 'projects' });
      setError(`${at} is already on the list`);
      return;
    }
    try {
      const entry = registerProject(at, resolvePort(at));
      setRegistered((rs) => [entry, ...rs.filter((r) => r.dir !== entry.dir)]);
      setScreen({ kind: 'projects' });
      setError(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  /**
   * Take a project off the list.
   *
   * A confirm, because the list is the only index of what exists and there is
   * no undo for the row. Not a dangerous one though: the project's own
   * `.pied/pied.sqlite` is untouched, so adding it back restores its history —
   * and the choice says so, because "remove" reads like "delete" otherwise.
   */
  const removeProject = (at: string, name: string): void =>
    setChoice({
      title: `Remove ${name} from the list? Its history in ${at} stays where it is.`,
      focus: 0,
      choices: [
        { label: 'cancel', run: () => setChoice(undefined) },
        {
          label: 'remove',
          danger: true,
          run: () => {
            setChoice(undefined);
            try {
              forgetProject(at);
              setRegistered((rs) => rs.filter((r) => r.dir !== at));
              setError(undefined);
            } catch (err) {
              setError(err instanceof Error ? err.message : String(err));
            }
          },
        },
      ],
    });

  /**
   * Write the three answers, home first.
   *
   * Order matters: the machine config lives *inside* the home, so setting the
   * model before moving the home would write it into the place being left.
   */
  const saveSetup = (state: SetupState): void => {
    try {
      // Only when it changed: writing the bootstrap for an answer that matches
      // what is already resolved pins a path nobody asked to pin.
      if (state.home.trim() !== piedHome()) setPiedHome(state.home.trim());
      const model = state.model.trim();
      if (model.length > 0) configSet(startDir, 'defaultModel', model, 'machine');
      if (state.effort.length > 0) configSet(startDir, 'defaultEffort', state.effort, 'machine');
      // An empty machine config still counts as answered — the screen must not
      // come back every launch just because both answers were "the default".
      if (model.length === 0 && state.effort.length === 0) {
        configSet(startDir, 'logLevel', 'info', 'machine');
      }
      setError(undefined);
      setScreen({ kind: 'projects' });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const openProject = (at: string): void => {
    fleet.connect(at, true);
    setScreen({ kind: 'project', dir: at });
    setDraft(EMPTY_DRAFT);
    setAnswerTo(undefined);
    setSelectedAgentId(undefined);
    setSending(undefined);
    setScroll(0);
  };

  const openSystem = (at: string): void => {
    setScreen({ kind: 'system', dir: at, plugins: undefined, doctor: undefined });
    run(async () => {
      const [p, d] = await Promise.all([
        fleet.execute(at, { type: 'plugin.list' }),
        fleet.execute(at, { type: 'doctor.run' }),
      ]);
      setScreen({ kind: 'system', dir: at, plugins: [...p.plugins], doctor: d });
    });
  };

  const openDiff = (at: string, agentId: string): void =>
    run(async () => {
      const r = await fleet.execute(at, { type: 'query.diff', agentId });
      setScroll(0);
      setScreen({ kind: 'pager', dir: at, title: `diff · ${agentId}`, lines: r.diff.split('\n') });
    });

  const cycleTheme = (): void => {
    const next: ThemeName = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    // Persisted, because a theme you re-pick every launch is not a setting.
    try {
      saveSettings({ ...settings, theme: next });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  /**
   * Enter is the only key a card takes.
   *
   * The first cut let a card answer to `x`, `d` and the digits whenever the
   * input happened to be empty, which meant a message could not begin with any
   * of them — a hidden mode wearing a helpful hat, and a test caught it. So a
   * question opens the answer prompt, and every decision opens a choice row
   * that replaces the input. Letters are safe there because nothing is typed.
   */
  const openGate = (at: string, gate: Gate): void => {
    if (gate.kind === 'question') {
      setAnswerTo({ agentId: gate.agentId, requestId: gate.requestId });
      setDraft(EMPTY_DRAFT);
      return;
    }
    const decide = (fn: () => void) => () => {
      setChoice(undefined);
      fn();
    };
    const cancel: Choice & { run: () => void } = {
      label: 'cancel',
      run: () => setChoice(undefined),
    };

    switch (gate.kind) {
      case 'permission':
        return setChoice({
          title: `Permission — ${gate.detail}`,
          focus: 0,
          choices: [
            cancel,
            // "Not now" is a different answer from "no", and without it the only
            // way to walk away from a prompt is to leave it sitting there.
            {
              label: 'park',
              run: decide(() => exec(at, { type: 'agent.park', agentId: gate.agentId })),
            },
            {
              label: 'deny',
              run: decide(() =>
                exec(at, {
                  type: 'agent.respondTool',
                  agentId: gate.agentId,
                  requestId: gate.requestId,
                  decision: 'deny',
                }),
              ),
            },
            {
              label: 'allow',
              danger: true,
              run: decide(() =>
                exec(at, {
                  type: 'agent.respondTool',
                  agentId: gate.agentId,
                  requestId: gate.requestId,
                  decision: 'approve',
                }),
              ),
            },
          ],
        });
      case 'plan':
        return setChoice({
          title: `Approve ${gate.tasks.length} task(s)? Each leases a workspace and spends tokens.`,
          focus: 0,
          choices: [
            cancel,
            {
              label: 'reject',
              run: decide(() => exec(at, { type: 'plan.reject', planId: gate.planId })),
            },
            {
              label: 'approve & dispatch',
              danger: true,
              run: decide(() => exec(at, { type: 'plan.approve', planId: gate.planId })),
            },
          ],
        });
      case 'publish':
        return setChoice({
          title: `Publish ${gate.agentId}? ${gate.files.length} file(s) — the only way this leaves your machine.`,
          focus: 0,
          choices: [
            cancel,
            { label: 'view diff', run: decide(() => openDiff(at, gate.agentId)) },
            {
              label: 'discard',
              run: decide(() => exec(at, { type: 'agent.discard', agentId: gate.agentId })),
            },
            {
              label: 'approve publish',
              danger: true,
              run: decide(() => exec(at, { type: 'publish.approve', agentId: gate.agentId })),
            },
          ],
        });
      case 'outbound':
        return setChoice({
          title: `${gate.title}${gate.outboundTo ? ` — sends to ${gate.outboundTo}` : ''}. Nothing has been sent yet.`,
          focus: 0,
          choices: [
            cancel,
            {
              label: 'deny',
              run: decide(() =>
                exec(at, {
                  type: 'approval.resolve',
                  approvalId: gate.approvalId,
                  decision: 'deny',
                }),
              ),
            },
            {
              label: 'allow & send',
              danger: true,
              run: decide(() =>
                exec(at, {
                  type: 'approval.resolve',
                  approvalId: gate.approvalId,
                  decision: 'approve',
                }),
              ),
            },
          ],
        });
    }
  };

  const runCommand = (at: string, text: string): void => {
    const name = text.split(/\s+/)[0] ?? '';
    switch (name) {
      case '/new':
        // Carries the last model forward: choosing one for a run usually means
        // the next run wants it too.
        return setScreen({ kind: 'compose', dir: at, state: startCompose(lastModel, models) });
      case '/setup':
        return setScreen({ kind: 'setup', state: startSetup(piedHome(), lastModel) });
      case '/agents':
        setListCursor(0);
        return setScreen({ kind: 'agents', dir: at });
      case '/projects':
        return setScreen({ kind: 'projects' });
      case '/system':
        return openSystem(at);
      case '/theme':
        return cycleTheme();
      case '/quit':
        return exit();
      default:
        setError(`no such command: ${name}`);
    }
  };

  /**
   * Plain text continues the conversation; a card's question is answered through
   * the card.
   *
   * `answerTo` is not this branch stealing the input — it is only set by pressing
   * enter on a question card, it renames the prompt while it is on, and esc turns
   * it off. Without it a question has no way to be answered at all. Everything
   * else goes to the orchestrator, which is now one session per project rather
   * than one per sentence: the core decides whether that means a new turn or a
   * message queued behind the current one.
   */
  const submit = (at: string, text: string): void => {
    if (text.startsWith('/')) return runCommand(at, text);
    if (answerTo) {
      const target = answerTo;
      setAnswerTo(undefined);
      return exec(at, {
        type: 'agent.answer',
        agentId: target.agentId,
        requestId: target.requestId,
        text,
      });
    }
    requestPlan(at, { type: 'plan.request', request: text });
  };

  useInput((input, key) => {
    // ctrl+c twice, the way every terminal program does it.
    if (key.ctrl && input === 'c') {
      if (quitArmed.current) return exit();
      quitArmed.current = true;
      setError('press ctrl+c again to quit');
      setTimeout(() => {
        quitArmed.current = false;
      }, 2000);
      return;
    }

    if (screen.kind === 'setup') {
      const action = setupKey(screen.state, input, key);
      if (action.kind === 'ignore') return;
      if (action.kind === 'skip') return setScreen({ kind: 'projects' });
      if (action.kind === 'state') return setScreen({ kind: 'setup', state: action.state });
      return saveSetup(action.state);
    }

    if (screen.kind === 'projects') {
      if (choice) {
        if (key.escape) return setChoice(undefined);
        if (key.leftArrow || (key.tab && key.shift)) {
          return setChoice({ ...choice, focus: Math.max(0, choice.focus - 1) });
        }
        if (key.rightArrow || key.tab) {
          return setChoice({ ...choice, focus: Math.min(choice.choices.length - 1, choice.focus + 1) });
        }
        if (key.return) return choice.choices[choice.focus]?.run();
        return;
      }
      if (key.upArrow) return setListCursor((c) => Math.max(0, c - 1));
      if (key.downArrow) return setListCursor((c) => Math.min(projects.length - 1, c + 1));
      // Safe as a bare letter: this screen has no input to type into, and the
      // footer prints it.
      if (input === 'a') {
        setError(undefined);
        return setScreen({
          kind: 'browse',
          state: startAt(projects[listAt]?.entry.dir ?? startDir),
        });
      }
      // Safe as bare letters here: this screen has no input to type into and
      // the footer prints both.
      if (input === 'x') {
        const chosen = projects[listAt];
        if (chosen) removeProject(chosen.entry.dir, chosen.entry.name);
        return;
      }
      if (key.return) {
        const chosen = projects[listAt];
        if (chosen) openProject(chosen.entry.dir);
      }
      return;
    }

    if (screen.kind === 'compose') {
      const action = composeKey(screen.state, input, key);
      if (action.kind === 'ignore') return;
      if (action.kind === 'cancel') return setScreen({ kind: 'project', dir: screen.dir });
      if (action.kind === 'state') {
        return setScreen({ kind: 'compose', dir: screen.dir, state: action.state });
      }
      setLastModel(action.model);
      setScreen({ kind: 'project', dir: screen.dir });
      return requestPlan(screen.dir, {
        type: 'plan.request',
        request: action.request,
        ...(action.model.length === 0 ? {} : { model: action.model }),
        // `/new` means new. Typing at the prompt continues the conversation, so
        // this is the only way back from one that has gone somewhere unhelpful —
        // and it is also where a model is picked, which cannot change under a
        // session that has already started.
        fresh: true,
      });
    }

    if (screen.kind === 'browse') {
      const action = browseKey(screen.state, input, key, Math.max(1, rows - 8));
      if (action.kind === 'ignore') return;
      if (action.kind === 'close') return setScreen({ kind: 'projects' });
      if (action.kind === 'error') return setError(action.message);
      if (action.kind === 'state') {
        setError(undefined);
        return setScreen({ kind: 'browse', state: action.state });
      }
      return addProject(action.dir);
    }

    if (screen.kind === 'agents') {
      // Two panes, so the arrows split by axis the way the browser's do: ↑↓ move
      // the cursor, → steps into what it is on, ← comes back out. j/k/h/l ride
      // along because they are safe here — nothing on this screen is typed into —
      // and because the other pane-and-cursor screen already takes them.
      if (key.escape || key.leftArrow || input === 'h') {
        return setScreen({ kind: 'project', dir: screen.dir });
      }
      if (key.upArrow || input === 'k') return setListCursor((c) => Math.max(0, c - 1));
      if (key.downArrow || input === 'j') {
        return setListCursor((c) => Math.min(agentList.length - 1, c + 1));
      }
      if (key.return || key.rightArrow || input === 'l') {
        const chosen = agentList[listCursor];
        if (chosen) {
          setScroll(0);
          setScreen({ kind: 'agent', dir: screen.dir, agentId: chosen.agentId });
        }
      }
      return;
    }

    if (screen.kind === 'agent' || screen.kind === 'pager') {
      const page = Math.max(1, rows - 6);
      // Letters are safe on this screen for the same reason they are on the
      // system panel and unsafe on the project screen: nothing is being typed.
      if (screen.kind === 'agent') {
        const a = project?.snapshot.agents.find((x) => x.agentId === screen.agentId);
        if (input === 'p' && a && PARKABLE.includes(a.state)) {
          return exec(screen.dir, { type: 'agent.park', agentId: screen.agentId });
        }
        if (input === 'r' && a?.state === 'PARKED') {
          return exec(screen.dir, { type: 'agent.resume', agentId: screen.agentId });
        }
      }
      if (key.escape || input === 'q') {
        return setScreen(
          screen.kind === 'agent'
            ? { kind: 'agents', dir: screen.dir }
            : { kind: 'project', dir: screen.dir },
        );
      }
      if (key.upArrow) return setScroll((s) => s + 1);
      if (key.downArrow) return setScroll((s) => Math.max(0, s - 1));
      if (key.pageUp) return setScroll((s) => s + page);
      if (key.pageDown) return setScroll((s) => Math.max(0, s - page));
      return;
    }

    if (screen.kind === 'system') {
      if (key.escape || input === 'q') return setScreen({ kind: 'project', dir: screen.dir });
      if (input === 'r') return openSystem(screen.dir);
      return;
    }

    // --- the project screen: the input owns the keyboard --------------------
    const at = screen.dir;

    // Nothing here works without a daemon, so the only key that does is the
    // one that goes and gets one.
    if (project && project.status !== 'connected') {
      if (key.escape) return setScreen({ kind: 'projects' });
      if (key.return) return fleet.connect(at, true);
      return;
    }

    // Keep the prose input focused while letting the person inspect a worker
    // immediately. Plain arrows still operate the gate queue or transcript;
    // the modifier is the visible boundary between those two actions.
    if (key.shift && (key.upArrow || key.downArrow) && agentList.length > 0) {
      const ordered = [...agentList].sort((a, b) =>
        a.kind === b.kind ? 0 : a.kind === 'orchestrator' ? -1 : 1,
      );
      const current = Math.max(0, ordered.findIndex((a) => a.agentId === selectedAgentId));
      const next = Math.min(
        ordered.length - 1,
        Math.max(0, current + (key.upArrow ? -1 : 1)),
      );
      setScroll(0);
      return setSelectedAgentId(ordered[next]?.agentId);
    }
    const selected = openGates.find((g) => g.key === selectedGate);
    const empty = draft.value.length === 0;

    // A decision replaces the input while it is open, so its keys are its own.
    if (choice) {
      if (key.escape) return setChoice(undefined);
      if (key.leftArrow || (key.tab && key.shift)) {
        return setChoice({ ...choice, focus: Math.max(0, choice.focus - 1) });
      }
      if (key.rightArrow || key.tab) {
        return setChoice({ ...choice, focus: Math.min(choice.choices.length - 1, choice.focus + 1) });
      }
      if (key.return) return choice.choices[choice.focus]?.run();
      return;
    }

    if (key.escape) {
      if (answerTo) return setAnswerTo(undefined);
      if (!empty) return setDraft(EMPTY_DRAFT);
      return setScreen({ kind: 'projects' });
    }

    // Enter reaches the card only with nothing typed; otherwise it sends. The
    // arrows are safe either way, because they are not characters.
    if (empty && selected && key.return) return openGate(at, selected);
    if (empty && selected && (key.upArrow || key.downArrow)) {
      const i = openGates.findIndex((g) => g.key === selectedGate);
      const next =
        openGates[Math.min(openGates.length - 1, Math.max(0, i + (key.upArrow ? -1 : 1)))];
      if (next) return setSelectedGate(next.key);
    }

    // With no gate competing for them, the arrows scroll the feed.
    if (empty && !selected) {
      if (key.upArrow) return setScroll((s) => s + 1);
      if (key.downArrow) return setScroll((s) => Math.max(0, s - 1));
    }
    if (key.pageUp) return setScroll((s) => s + Math.max(1, rows - 8));
    if (key.pageDown) return setScroll((s) => Math.max(0, s - Math.max(1, rows - 8)));

    // ctrl+j is a literal newline with no `return` flag — measured, not assumed.
    if (input === '\n' && !key.return) {
      return setDraft((d) => ({
        value: `${d.value.slice(0, d.cursor)}\n${d.value.slice(d.cursor)}`,
        cursor: d.cursor + 1,
      }));
    }

    const edit = applyKey(draft, input, key);
    if (edit.kind === 'draft') {
      setScroll(0);
      return setDraft(edit.draft);
    }
    if (edit.kind === 'submit') {
      setDraft(EMPTY_DRAFT);
      return submit(at, edit.value);
    }
  });

  // A long-running TUI holds the build it started with, and `npm run build`
  // does not reach into it. Saying so beats the alternative, which twice read
  // as "the feature was never added".
  const stale = useStaleBuild(project?.startedAt);
  const notice = stale.self
    ? 'a newer build is on disk — q and relaunch to pick it up'
    : stale.daemon
      ? "this project's daemon predates the build on disk — restart it to pick it up"
      : undefined;
  const palette = PALETTES[theme];

  return (
    <PaletteContext.Provider value={palette}>
      {renderScreen({
        screen,
        projects,
        project,
        listCursor,
        feed,
        selectedGate,
        selectedAgentId,
        sending: sending?.text,
        draft,
        answerTo,
        slash: slashMatches(draft.value),
        defaultHome: piedHome(),
        choice,
        cols,
        // The notice takes a row from the screen rather than being drawn over
        // one: every screen here is sized to the terminal exactly, and one row
        // too many is a dropped title.
        rows: notice === undefined ? rows : rows - 1,
        scroll,
        tick,
        error,
      })}
      {notice !== undefined && <Text color={palette.attention}>{notice}</Text>}
    </PaletteContext.Provider>
  );
}

function renderScreen(p: {
  screen: Screen;
  projects: readonly ProjectView[];
  project: ProjectView | undefined;
  listCursor: number;
  feed: readonly FeedEntry[];
  selectedGate: string | undefined;
  selectedAgentId: string | undefined;
  sending: string | undefined;
  draft: Draft;
  answerTo: { agentId: string } | undefined;
  slash: readonly SlashCommand[] | undefined;
  defaultHome: string;
  choice: { title: string; choices: readonly Choice[]; focus: number } | undefined;
  cols: number;
  rows: number;
  scroll: number;
  tick: number;
  error: string | undefined;
}) {
  const s = p.screen;
  if (s.kind === 'setup') {
    return (
      <SetupScreen
        state={s.state}
        defaultHome={p.defaultHome}
        cols={p.cols}
        rows={p.rows}
        error={p.error}
      />
    );
  }
  if (s.kind === 'projects') {
    return (
      <ProjectsScreen
        projects={p.projects}
        // Clamped here rather than once for both lists. One `listCursor` drives
        // two of them, and holding it to the project count meant the agent list's
        // cursor could not move past the last project — on a machine with one
        // project, it could not move at all.
        cursor={Math.min(p.listCursor, Math.max(0, p.projects.length - 1))}
        choice={p.choice}
        cols={p.cols}
        rows={p.rows}
        error={p.error}
      />
    );
  }
  if (s.kind === 'compose') {
    return (
      <ComposeScreen
        state={s.state}
        project={p.projects.find((x) => x.entry.dir === s.dir)?.entry.name ?? s.dir}
        cols={p.cols}
        rows={p.rows}
      />
    );
  }
  if (s.kind === 'browse') {
    return (
      <BrowseScreen
        columns={columnsFor(s.state)}
        typed={s.state.typed}
        known={(dir) => p.projects.some((x) => x.entry.dir === dir)}
        cols={p.cols}
        rows={p.rows}
        error={p.error}
      />
    );
  }
  const view = p.project;
  if (!view) return <Text>unknown project</Text>;

  if (s.kind === 'agents') {
    return (
      <AgentPicker
        agents={view.snapshot.agents}
        cursor={p.listCursor}
        events={view.events}
        cols={p.cols}
        rows={p.rows}
        tick={p.tick}
      />
    );
  }
  if (s.kind === 'agent') {
    const a = view.snapshot.agents.find((x) => x.agentId === s.agentId);
    if (!a) return <Text>that agent is gone</Text>;
    return (
      <AgentScreen
        agent={a}
        lines={transcriptLines(eventsForAgent(view.events, a.agentId), p.cols - 2)}
        cols={p.cols}
        rows={p.rows}
        scroll={p.scroll}
        tick={p.tick}
      />
    );
  }
  if (s.kind === 'pager') {
    return (
      <Box flexDirection="column" width={p.cols} height={p.rows} paddingX={1}>
        <Pager title={s.title} lines={s.lines} width={p.cols - 2} height={p.rows - 1} scroll={p.scroll} />
      </Box>
    );
  }
  if (s.kind === 'system') {
    return (
      <Box flexDirection="column" width={p.cols} height={p.rows} paddingX={1}>
        <SystemPanel plugins={s.plugins} doctor={s.doctor} width={p.cols - 2} height={p.rows - 1} />
      </Box>
    );
  }
  return (
    <WorkbenchScreen
      project={view}
      feed={p.feed}
      selectedAgentId={p.selectedAgentId}
      selectedGate={p.selectedGate}
      sending={p.sending}
      draft={p.draft}
      answerTo={p.answerTo}
      slash={p.slash}
      choice={p.choice}
      cols={p.cols}
      rows={p.rows}
      scroll={p.scroll}
      tick={p.tick}
      error={p.error}
    />
  );
}
