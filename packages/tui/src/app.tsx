import { useEffect, useMemo, useState } from 'react';
import { Box, Text, useApp, useInput, useStdout } from 'ink';
import type { DoctorReport } from '@pied/plugin-api';
import type { DaemonClient } from '@pied/cli/client';
import { useDaemon } from './daemon.js';
import {
  type Row,
  actionFor,
  buildRows,
  canInterrupt,
  clampScroll,
  detailLayout,
  gateRows,
  geometry,
  keepCursor,
  moveCursor,
  pinnedFor,
} from './model.js';
import { Detail, GateStrip, Header, Rail, TabStrip } from './panes.js';
import { Confirm, Pager, SystemPanel, type ConfirmState, type PluginRow } from './overlays.js';
import { EMPTY_DRAFT, InputLine, applyKey, type Draft } from './input.js';

type Mode = 'nav' | 'plan' | 'answer';

type Overlay =
  | { kind: 'none' }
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

export function App({ client, url }: { client: DaemonClient; url: string }) {
  const { exit } = useApp();
  const { connected, snapshot, events, execute } = useDaemon(client);
  const { cols, rows } = useTerminalSize();

  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [mode, setMode] = useState<Mode>('nav');
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [answerTo, setAnswerTo] = useState<{ agentId: string; requestId: string } | undefined>(
    undefined,
  );
  const [scroll, setScroll] = useState(0);
  const [overlay, setOverlay] = useState<Overlay>({ kind: 'none' });
  const [error, setError] = useState<string | undefined>(undefined);
  const [tick, setTick] = useState(0);

  const allRows = useMemo(() => buildRows(snapshot), [snapshot]);
  const geo = useMemo(
    () => geometry(cols, rows, gateRows(allRows).length),
    [cols, rows, allRows],
  );

  // Keep the selection where the user left it; only re-pick when it is gone.
  useEffect(() => {
    setCursor((c) => keepCursor(allRows, c));
  }, [allRows]);

  const row: Row | undefined = allRows.find((r) => r.key === cursor);
  const layout = useMemo(
    () => (row?.kind === 'agent' ? detailLayout(row.agent, events, geo) : undefined),
    [row, events, geo],
  );

  const busy = snapshot.agents.some((a) => a.state === 'RUNNING');
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setTick((n) => n + 1), 120);
    return () => clearInterval(t);
  }, [busy]);

  const run = (fn: () => Promise<unknown>): void => {
    setError(undefined);
    void fn().catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  };

  const close = (): void => setOverlay({ kind: 'none' });

  const openDiff = (agentId: string): void =>
    run(async () => {
      const r = await execute({ type: 'query.diff', agentId });
      setOverlay({ kind: 'pager', title: `diff · ${agentId}`, lines: r.diff.split('\n'), scroll: 0 });
    });

  const openSystem = (): void => {
    setOverlay({ kind: 'system', plugins: undefined, doctor: undefined });
    run(async () => {
      const [p, d] = await Promise.all([
        execute({ type: 'plugin.list' }),
        execute({ type: 'doctor.run' }),
      ]);
      setOverlay({ kind: 'system', plugins: [...p.plugins], doctor: d });
    });
  };

  /**
   * Every human gate arrives here.
   *
   * Focus starts at 0 and 0 is always `cancel`, so no single keystroke can
   * publish, send, or discard. That is the same reason the MCP surface has no
   * approval tool at all — the gate is supposed to cost a deliberate act.
   */
  const confirm = (title: string, lines: readonly string[], choices: ConfirmState['choices']): void =>
    setOverlay({ kind: 'confirm', state: { title, lines, choices, focus: 0 } });

  const act = (): void => {
    const action = actionFor(row);
    switch (action.kind) {
      case 'answer':
        setAnswerTo({ agentId: action.agentId, requestId: action.requestId });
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
              run(() =>
                execute({
                  type: 'agent.respondTool',
                  agentId: action.agentId,
                  requestId: action.requestId,
                  decision: 'deny',
                }),
              );
            },
          },
          {
            label: 'allow',
            danger: true,
            run: () => {
              close();
              run(() =>
                execute({
                  type: 'agent.respondTool',
                  agentId: action.agentId,
                  requestId: action.requestId,
                  decision: 'approve',
                }),
              );
            },
          },
        ]);
        return;

      case 'publish': {
        const agent = snapshot.agents.find((a) => a.agentId === action.agentId);
        confirm(
          `Publish ${action.agentId}?`,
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
                openDiff(action.agentId);
              },
            },
            {
              label: 'approve publish',
              danger: true,
              run: () => {
                close();
                run(() => execute({ type: 'publish.approve', agentId: action.agentId }));
              },
            },
          ],
        );
        return;
      }

      case 'plan': {
        const plan = snapshot.plans.find((p) => p.planId === action.planId);
        confirm(
          `Approve ${plan?.tasks.length ?? 0} task(s)?`,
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
                run(() => execute({ type: 'plan.reject', planId: action.planId }));
              },
            },
            {
              label: 'approve & dispatch',
              danger: true,
              run: () => {
                close();
                run(() => execute({ type: 'plan.approve', planId: action.planId }));
              },
            },
          ],
        );
        return;
      }

      case 'outbound': {
        const a = snapshot.approvals.find((x) => x.approvalId === action.approvalId);
        confirm(
          a?.title ?? 'Outbound action',
          [
            a?.detail ?? '',
            ...(a?.outboundTo ? ['', `This sends to ${a.outboundTo}. Nothing has been sent yet.`] : []),
          ],
          [
            { label: 'cancel', run: close },
            {
              label: 'deny',
              run: () => {
                close();
                run(() =>
                  execute({
                    type: 'approval.resolve',
                    approvalId: action.approvalId,
                    decision: 'deny',
                  }),
                );
              },
            },
            {
              label: 'allow & send',
              danger: true,
              run: () => {
                close();
                run(() =>
                  execute({
                    type: 'approval.resolve',
                    approvalId: action.approvalId,
                    decision: 'approve',
                  }),
                );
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
      if (input === 'r') return openSystem();
      return;
    }

    // --- text modes ---------------------------------------------------------
    if (mode !== 'nav') {
      const edit = applyKey(draft, input, key);
      if (edit.kind === 'draft') return setDraft(edit.draft);
      if (edit.kind === 'ignore') return;
      if (edit.kind === 'cancel') {
        setDraft(EMPTY_DRAFT);
        setMode('nav');
        return;
      }
      const value = edit.value;
      setDraft(EMPTY_DRAFT);
      setMode('nav');
      if (mode === 'plan') return run(() => execute({ type: 'plan.request', request: value }));
      if (answerTo) {
        const target = answerTo;
        return run(() =>
          execute({
            type: 'agent.answer',
            agentId: target.agentId,
            requestId: target.requestId,
            text: value,
          }),
        );
      }
      return;
    }

    // --- nav ----------------------------------------------------------------
    if (input === 'q') return exit();
    if (input === '/') {
      setDraft(EMPTY_DRAFT);
      return setMode('plan');
    }
    if (input === 's') return openSystem();
    // Functional updates: a held arrow key can deliver several events before
    // React re-renders, and reading `cursor` from this closure would make every
    // one of them move from the same place.
    if (key.upArrow || key.leftArrow || input === 'k') {
      setScroll(0);
      return setCursor((c) => moveCursor(allRows, c, -1));
    }
    if (key.downArrow || key.rightArrow || input === 'j') {
      setScroll(0);
      return setCursor((c) => moveCursor(allRows, c, 1));
    }
    if (key.return) return act();

    if (row?.kind === 'agent') {
      const a = row.agent;
      const page = layout ? Math.max(1, layout.logHeight - 1) : 10;
      const total = layout?.lines.length ?? 0;
      const height = layout?.logHeight ?? 1;
      if (key.pageUp) return setScroll((s) => clampScroll(total, height, s + page));
      if (key.pageDown) return setScroll((s) => clampScroll(total, height, s - page));
      if (input === 'g') return setScroll(clampScroll(total, height, total));
      if (input === 'G') return setScroll(0);
      if (input === 'd') return openDiff(a.agentId);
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
                run(() => execute({ type: 'agent.discard', agentId: a.agentId }));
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
          return run(() =>
            execute({ type: 'agent.answer', agentId: a.agentId, requestId, text: choice }),
          );
        }
      }
      // Only where it means something, so a habitual esc is not a stray command.
      if (key.escape && canInterrupt(row)) {
        return run(() => execute({ type: 'agent.interrupt', agentId: a.agentId }));
      }
    }
  });

  // Named for what comes back. `ask` is the other direction in this UI — the
  // question an agent is waiting on, three rows up.
  const prefix =
    mode === 'plan' ? 'plan>' : mode === 'answer' ? `answer ${answerTo?.agentId ?? ''}>` : '';

  return (
    <Box flexDirection="column" width={cols} height={rows}>
      <Header snapshot={snapshot} connected={connected} url={url} />
      <GateStrip rows={allRows} cursor={cursor} width={cols} />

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
          <Rail rows={allRows} cursor={cursor} width={geo.rail} height={geo.body} tick={tick} />
          <Divider height={geo.body} />
          <Detail row={row} layout={layout} geo={geo} scroll={scroll} />
        </Box>
      )}

      {mode === 'nav' ? (
        <StatusLine error={error} connected={connected} row={row} overlay={overlay.kind} />
      ) : (
        <InputLine prefix={prefix} draft={draft} width={cols} />
      )}
      {geo.showHints && <Hints mode={mode} row={row} overlay={overlay.kind} />}
    </Box>
  );
}

/** A column, not a character: one <Text> only ever fills the first row. */
function Divider({ height }: { height: number }) {
  return (
    <Box flexDirection="column" width={1}>
      {Array.from({ length: height }, (_, i) => (
        <Text key={i} dimColor>
          │
        </Text>
      ))}
    </Box>
  );
}

function StatusLine({
  error,
  connected,
  row,
  overlay,
}: {
  error: string | undefined;
  connected: boolean;
  row: Row | undefined;
  overlay: Overlay['kind'];
}) {
  if (!connected) {
    return <Text color="red">the daemon went away — restart it and reopen: pied tui</Text>;
  }
  if (error) return <Text color="red">{error}</Text>;
  // An overlay states its own keys; repeating the nav hint under it is a lie.
  if (overlay !== 'none') return <Text> </Text>;
  const action = actionFor(row);
  return (
    <Text dimColor wrap="truncate">
      {action.kind === 'none' ? 'nav' : `nav — enter: ${describe(action.kind)}`}
    </Text>
  );
}

function describe(kind: string): string {
  switch (kind) {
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
  if (mode !== 'nav') return <Text dimColor>[esc] cancel   [enter] send</Text>;
  const agent = row?.kind === 'agent';
  // One line, always. A hint that wraps costs a row the layout already spent.
  return (
    <Text dimColor wrap="truncate">
      {[
        '[↑↓] select',
        '[enter] act',
        '[/] plan',
        ...(agent ? ['[d] diff', '[p] publish', '[X] discard'] : []),
        ...(canInterrupt(row) ? ['[esc] interrupt'] : []),
        '[s] system',
        '[q] quit',
      ].join('  ')}
    </Text>
  );
}
