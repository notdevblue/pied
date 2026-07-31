import { useEffect, useMemo, useState } from 'react';
import { Box, Text, useApp, useInput, useStdout } from 'ink';
import type { DoctorReport } from '@pied/plugin-api';
import type { ProjectEntry } from '@pied/core';
import { type ClientFactory, useFleet } from './fleet.js';
import {
  type Row,
  actionFor,
  buildRows,
  canInterrupt,
  clampScroll,
  detailLayout,
  gateRows,
  geometry,
  initialCursor,
  keepCursor,
  moveCursor,
  pinnedFor,
} from './model.js';
import { Detail, GateStrip, Header, Rail, TabStrip } from './panes.js';
import { Composer, type ComposerState, composerKey } from './composer.js';
import { Confirm, Pager, SystemPanel, type ConfirmState, type PluginRow } from './overlays.js';
import { EMPTY_DRAFT, InputLine, applyKey, type Draft } from './input.js';
import { PaletteContext } from './palette.js';
import { PALETTES, type ThemeName } from './theme.js';
import { type TuiSettings, saveSettings } from './settings.js';

type Mode = 'nav' | 'answer';

type Overlay =
  | { kind: 'none' }
  | { kind: 'compose'; state: ComposerState }
  | { kind: 'confirm'; state: ConfirmState }
  | { kind: 'pager'; title: string; lines: readonly string[]; scroll: number }
  | {
      kind: 'system';
      plugins: readonly PluginRow[] | undefined;
      doctor: DoctorReport | undefined;
    };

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
  createClient,
}: {
  entries: readonly ProjectEntry[];
  startDir: string;
  theme: ThemeName;
  settings: TuiSettings;
  /** Test seam — see `ClientFactory`. Production passes nothing. */
  createClient?: ClientFactory;
}) {
  const { exit } = useApp();
  const fleet = useFleet(entries, startDir, createClient);
  const { cols, rows } = useTerminalSize();

  const [theme, setTheme] = useState<ThemeName>(initialTheme);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  // Whether the person has expressed a preference yet. Until they have, the
  // auto-follow rule keeps applying — the first rows to arrive are one project
  // header with nothing under it, and treating that as a choice would pin the
  // cursor there and leave the gates that show up a moment later unselected.
  const [touched, setTouched] = useState(false);
  const [mode, setMode] = useState<Mode>('nav');
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [answerTo, setAnswerTo] = useState<
    { dir: string; agentId: string; requestId: string } | undefined
  >(undefined);
  const [scroll, setScroll] = useState(0);
  const [overlay, setOverlay] = useState<Overlay>({ kind: 'none' });
  const [error, setError] = useState<string | undefined>(undefined);
  const [tick, setTick] = useState(0);

  const projects = fleet.projects;
  const allRows = useMemo(() => buildRows(projects), [projects]);
  const geo = useMemo(() => geometry(cols, rows, gateRows(allRows).length), [cols, rows, allRows]);

  useEffect(() => {
    setCursor((c) => (touched ? keepCursor(allRows, c) : initialCursor(allRows)));
  }, [allRows, touched]);

  const row: Row | undefined = allRows.find((r) => r.key === cursor);
  const layout = useMemo(
    () =>
      row?.kind === 'agent' ? detailLayout(row.agent, row.project.events, geo) : undefined,
    [row, geo],
  );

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
  const exec = (dir: string, command: Parameters<typeof fleet.execute>[1]): void =>
    run(() => fleet.execute(dir, command));

  const close = (): void => setOverlay({ kind: 'none' });

  const openDiff = (dir: string, agentId: string): void =>
    run(async () => {
      const r = await fleet.execute(dir, { type: 'query.diff', agentId });
      setOverlay({ kind: 'pager', title: `diff · ${agentId}`, lines: r.diff.split('\n'), scroll: 0 });
    });

  const openSystem = (dir: string): void => {
    setOverlay({ kind: 'system', plugins: undefined, doctor: undefined });
    run(async () => {
      const [p, d] = await Promise.all([
        fleet.execute(dir, { type: 'plugin.list' }),
        fleet.execute(dir, { type: 'doctor.run' }),
      ]);
      setOverlay({ kind: 'system', plugins: [...p.plugins], doctor: d });
    });
  };

  const openComposer = (): void =>
    setOverlay({
      kind: 'compose',
      state: {
        // Start on whatever the cursor is already looking at — usually the
        // project you have a question about is the one you want work in.
        projectDir: row?.project.entry.dir ?? startDir,
        draft: EMPTY_DRAFT,
        model: '',
        field: 'request',
      },
    });

  const cycleTheme = (): void => {
    const next: ThemeName = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    // Persisted, because a theme you have to re-pick every launch is not a
    // setting. `auto` is only a starting guess, and choosing ends the guessing.
    try {
      saveSettings({ ...settings, theme: next });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  /**
   * Every human gate arrives here.
   *
   * Focus starts at 0 and 0 is always `cancel`, so no single keystroke can
   * publish, send, or discard. That is the same reason the MCP surface has no
   * approval tool at all — the gate is supposed to cost a deliberate act.
   */
  const confirm = (
    title: string,
    lines: readonly string[],
    choices: ConfirmState['choices'],
  ): void => setOverlay({ kind: 'confirm', state: { title, lines, choices, focus: 0 } });

  const act = (): void => {
    const action = actionFor(row);
    switch (action.kind) {
      case 'connect':
        return fleet.connect(action.dir, true);

      case 'collapse':
        return fleet.toggleCollapse(action.dir);

      case 'answer':
        setAnswerTo({ dir: action.dir, agentId: action.agentId, requestId: action.requestId });
        setDraft(EMPTY_DRAFT);
        setMode('answer');
        return;

      case 'toolDecision':
        confirm('Permission requested', [action.detail], [
          { label: 'cancel', run: close },
          {
            label: 'deny',
            run: () => {
              close();
              exec(action.dir, {
                type: 'agent.respondTool',
                agentId: action.agentId,
                requestId: action.requestId,
                decision: 'deny',
              });
            },
          },
          {
            label: 'allow',
            danger: true,
            run: () => {
              close();
              exec(action.dir, {
                type: 'agent.respondTool',
                agentId: action.agentId,
                requestId: action.requestId,
                decision: 'approve',
              });
            },
          },
        ]);
        return;

      case 'publish': {
        const project = projects.find((p) => p.entry.dir === action.dir);
        const agent = project?.snapshot.agents.find((a) => a.agentId === action.agentId);
        confirm(
          `Publish ${action.agentId} in ${project?.entry.name ?? action.dir}?`,
          [
            `${agent?.changedFiles.length ?? 0} file(s) changed:`,
            ...(agent?.changedFiles ?? []).map((f) => `  ${f}`),
            '',
            'The agent was blocked from publishing on its own. This is the only',
            'way the change leaves your machine.',
          ],
          [
            { label: 'cancel', run: close },
            {
              label: 'view diff',
              run: () => {
                close();
                openDiff(action.dir, action.agentId);
              },
            },
            {
              label: 'approve publish',
              danger: true,
              run: () => {
                close();
                exec(action.dir, { type: 'publish.approve', agentId: action.agentId });
              },
            },
          ],
        );
        return;
      }

      case 'plan': {
        const project = projects.find((p) => p.entry.dir === action.dir);
        const plan = project?.snapshot.plans.find((p) => p.planId === action.planId);
        confirm(
          `Approve ${plan?.tasks.length ?? 0} task(s) in ${project?.entry.name ?? action.dir}?`,
          [
            ...(plan?.tasks ?? []).map((t) => `  • ${t.title}  [${t.provider}]`),
            '',
            'Approving dispatches these agents: it leases a workspace and spends',
            'tokens for each one.',
          ],
          [
            { label: 'cancel', run: close },
            {
              label: 'reject',
              run: () => {
                close();
                exec(action.dir, { type: 'plan.reject', planId: action.planId });
              },
            },
            {
              label: 'approve & dispatch',
              danger: true,
              run: () => {
                close();
                exec(action.dir, { type: 'plan.approve', planId: action.planId });
              },
            },
          ],
        );
        return;
      }

      case 'outbound': {
        const project = projects.find((p) => p.entry.dir === action.dir);
        const a = project?.snapshot.approvals.find((x) => x.approvalId === action.approvalId);
        confirm(
          a?.title ?? 'Outbound action',
          [
            a?.detail ?? '',
            ...(a?.outboundTo
              ? ['', `This sends to ${a.outboundTo}. Nothing has been sent yet.`]
              : []),
          ],
          [
            { label: 'cancel', run: close },
            {
              label: 'deny',
              run: () => {
                close();
                exec(action.dir, {
                  type: 'approval.resolve',
                  approvalId: action.approvalId,
                  decision: 'deny',
                });
              },
            },
            {
              label: 'allow & send',
              danger: true,
              run: () => {
                close();
                exec(action.dir, {
                  type: 'approval.resolve',
                  approvalId: action.approvalId,
                  decision: 'approve',
                });
              },
            },
          ],
        );
        return;
      }

      case 'none':
        return;
    }
  };

  useInput((input, key) => {
    // --- overlays own the keyboard while they are up ------------------------
    if (overlay.kind === 'compose') {
      const ev = composerKey(overlay.state, input, key, projects);
      if (ev.kind === 'ignore') return;
      if (ev.kind === 'cancel') return close();
      if (ev.kind === 'state') return setOverlay({ ...overlay, state: ev.state });
      close();
      return exec(ev.projectDir, {
        type: 'plan.request',
        request: ev.request,
        ...(ev.model.length === 0 ? {} : { model: ev.model }),
      });
    }

    if (overlay.kind === 'confirm') {
      const { state } = overlay;
      if (key.escape) return close();
      if (key.leftArrow || (key.tab && key.shift)) {
        return setOverlay({ ...overlay, state: { ...state, focus: Math.max(0, state.focus - 1) } });
      }
      if (key.rightArrow || key.tab) {
        return setOverlay({
          ...overlay,
          state: { ...state, focus: Math.min(state.choices.length - 1, state.focus + 1) },
        });
      }
      if (key.return) return state.choices[state.focus]?.run();
      return;
    }

    if (overlay.kind === 'pager') {
      const page = Math.max(1, geo.body - 2);
      if (key.escape || input === 'q') return close();
      if (key.upArrow || input === 'k') return setOverlay({ ...overlay, scroll: overlay.scroll + 1 });
      if (key.downArrow || input === 'j') {
        return setOverlay({ ...overlay, scroll: Math.max(0, overlay.scroll - 1) });
      }
      if (key.pageUp) return setOverlay({ ...overlay, scroll: overlay.scroll + page });
      if (key.pageDown) return setOverlay({ ...overlay, scroll: Math.max(0, overlay.scroll - page) });
      if (input === 'g') return setOverlay({ ...overlay, scroll: overlay.lines.length });
      if (input === 'G') return setOverlay({ ...overlay, scroll: 0 });
      return;
    }

    if (overlay.kind === 'system') {
      if (key.escape || input === 'q') return close();
      if (input === 'r' && row) return openSystem(row.project.entry.dir);
      return;
    }

    // --- answering ----------------------------------------------------------
    if (mode === 'answer') {
      const edit = applyKey(draft, input, key);
      if (edit.kind === 'draft') return setDraft(edit.draft);
      if (edit.kind === 'ignore') return;
      setDraft(EMPTY_DRAFT);
      setMode('nav');
      if (edit.kind === 'cancel' || !answerTo) return;
      const target = answerTo;
      return exec(target.dir, {
        type: 'agent.answer',
        agentId: target.agentId,
        requestId: target.requestId,
        text: edit.value,
      });
    }

    // --- nav ----------------------------------------------------------------
    if (input === 'q') return exit();
    if (input === 'n' || input === '/') return openComposer();
    if (input === 't') return cycleTheme();
    if (input === 's' && row) return openSystem(row.project.entry.dir);
    // Functional updates: a held arrow key can deliver several events before
    // React re-renders, and reading `cursor` from this closure would make every
    // one of them move from the same place.
    if (key.upArrow || input === 'k') {
      setScroll(0);
      setTouched(true);
      return setCursor((c) => moveCursor(allRows, c, -1));
    }
    if (key.downArrow || input === 'j') {
      setScroll(0);
      setTouched(true);
      return setCursor((c) => moveCursor(allRows, c, 1));
    }
    if (key.return) return act();

    if (row?.kind === 'agent') {
      const a = row.agent;
      const dir = row.project.entry.dir;
      const page = layout ? Math.max(1, layout.logHeight - 1) : 10;
      const total = layout?.lines.length ?? 0;
      const height = layout?.logHeight ?? 1;
      if (key.pageUp) return setScroll((s) => clampScroll(total, height, s + page));
      if (key.pageDown) return setScroll((s) => clampScroll(total, height, s - page));
      if (input === 'g') return setScroll(clampScroll(total, height, total));
      if (input === 'G') return setScroll(0);
      if (input === 'd') return openDiff(dir, a.agentId);
      if (input === 'p' && a.state === 'AWAITING_APPROVAL') return act();
      if (input === 'X') {
        return confirm(
          `Discard ${a.agentId}?`,
          [
            'Its workspace lease is released and any unpublished work in it goes',
            'away. There is no undo.',
          ],
          [
            { label: 'cancel', run: close },
            {
              label: 'discard',
              danger: true,
              run: () => {
                close();
                exec(dir, { type: 'agent.discard', agentId: a.agentId });
              },
            },
          ],
        );
      }
      // Numbered answers for a question that offered options.
      const pinned = pinnedFor(a);
      if (pinned.kind === 'question' && /^[1-9]$/.test(input)) {
        const choice = pinned.options[Number(input) - 1];
        const requestId = a.pending[0]?.requestId;
        if (choice !== undefined && requestId !== undefined) {
          return exec(dir, {
            type: 'agent.answer',
            agentId: a.agentId,
            requestId,
            text: choice,
          });
        }
      }
      // Only where it means something, so a habitual esc is not a stray command.
      if (key.escape && canInterrupt(row)) {
        return exec(dir, { type: 'agent.interrupt', agentId: a.agentId });
      }
    }
  });

  const palette = PALETTES[theme];
  const multi = projects.length > 1;

  return (
    <PaletteContext.Provider value={palette}>
      <Box flexDirection="column" width={cols} height={rows}>
        {overlay.kind === 'compose' ? (
          <Composer state={overlay.state} projects={projects} geo={{ cols, rows }} />
        ) : (
          <>
            <Header projects={projects} theme={theme} />
            <GateStrip rows={allRows} cursor={cursor} width={cols} showProject={multi} />

            {overlay.kind === 'confirm' ? (
              <Box flexDirection="column" height={geo.body} alignItems="flex-start">
                <Confirm state={overlay.state} width={cols} height={geo.body} />
              </Box>
            ) : overlay.kind === 'pager' ? (
              <Pager
                title={overlay.title}
                lines={overlay.lines}
                width={cols}
                height={geo.body}
                scroll={overlay.scroll}
              />
            ) : overlay.kind === 'system' ? (
              <SystemPanel
                plugins={overlay.plugins}
                doctor={overlay.doctor}
                width={cols}
                height={geo.body}
              />
            ) : geo.rail === 0 ? (
              <Box flexDirection="column" height={geo.body + 1}>
                <TabStrip rows={allRows} cursor={cursor} width={cols} />
                <Detail row={row} layout={layout} geo={geo} scroll={scroll} />
              </Box>
            ) : (
              <Box height={geo.body}>
                <Rail
                  rows={allRows}
                  cursor={cursor}
                  width={geo.rail}
                  height={geo.body}
                  tick={tick}
                />
                <Divider height={geo.body} />
                <Detail row={row} layout={layout} geo={geo} scroll={scroll} />
              </Box>
            )}

            {mode === 'nav' ? (
              <StatusLine error={error} row={row} overlay={overlay.kind} />
            ) : (
              <InputLine
                prefix={`answer ${answerTo?.agentId ?? ''}>`}
                draft={draft}
                width={cols}
              />
            )}
            {geo.showHints && <Hints mode={mode} row={row} overlay={overlay.kind} />}
          </>
        )}
      </Box>
    </PaletteContext.Provider>
  );
}

/** A column, not a character: one <Text> only ever fills the first row. */
function Divider({ height }: { height: number }) {
  return (
    <Box flexDirection="column" width={1}>
      {Array.from({ length: height }, (_, i) => (
        <Text key={i}>│</Text>
      ))}
    </Box>
  );
}

function StatusLine({
  error,
  row,
  overlay,
}: {
  error: string | undefined;
  row: Row | undefined;
  overlay: Overlay['kind'];
}) {
  if (error) return <Text color={PALETTES.dark.danger}>{error}</Text>;
  // An overlay states its own keys; repeating the nav hint under it is a lie.
  if (overlay !== 'none') return <Text> </Text>;
  const action = actionFor(row);
  const disconnected =
    row !== undefined && row.project.status !== 'connected' && row.kind !== 'project';
  if (disconnected) return <Text>{`${row.project.entry.name} is not connected`}</Text>;
  return (
    <Text wrap="truncate">
      {action.kind === 'none' ? 'nav' : `nav — enter: ${describe(action.kind)}`}
    </Text>
  );
}

function describe(kind: string): string {
  switch (kind) {
    case 'connect':
      return "start this project's daemon";
    case 'collapse':
      return 'collapse or expand this project';
    case 'answer':
      return 'answer the question';
    case 'toolDecision':
      return 'decide the permission request';
    case 'publish':
      return 'review and approve the publish';
    case 'plan':
      return 'review the proposed plan';
    case 'outbound':
      return 'decide the outbound action';
    default:
      return kind;
  }
}

function Hints({
  mode,
  row,
  overlay,
}: {
  mode: Mode;
  row: Row | undefined;
  overlay: Overlay['kind'];
}) {
  if (overlay !== 'none') return null;
  if (mode !== 'nav') return <Text>[esc] cancel   [enter] send</Text>;
  const agent = row?.kind === 'agent' ? row.agent : undefined;
  // One line, always. A hint that wraps costs a row the layout already spent,
  // and a key listed where it does nothing is worse than one not listed.
  return (
    <Text wrap="truncate">
      {[
        '[↑↓] select',
        '[enter] act',
        '[n] new plan',
        ...(agent ? ['[d] diff'] : []),
        ...(agent?.state === 'AWAITING_APPROVAL' ? ['[p] publish'] : []),
        ...(agent ? ['[X] discard'] : []),
        ...(canInterrupt(row) ? ['[esc] interrupt'] : []),
        '[t] theme',
        '[s] system',
        '[q] quit',
      ].join('  ')}
    </Text>
  );
}
