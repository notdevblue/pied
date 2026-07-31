import { Box, Text } from 'ink';
import type { RenderedLine, StatusSnapshot } from '@pied/shared';
import { agentLabel } from '@pied/shared';
import {
  type DetailLayout,
  type Geometry,
  type PinnedView,
  type Row,
  agentRows,
  fit,
  gateRows,
  visibleSlice,
  wrap,
} from './model.js';
import { CATEGORY_STYLE, SPINNER, STATE_LOOK, TONE_STYLE } from './theme.js';

export function Header({
  snapshot,
  connected,
  url,
}: {
  snapshot: StatusSnapshot;
  connected: boolean;
  url: string;
}) {
  const c = snapshot.capacity;
  return (
    <Box>
      <Text bold>pied </Text>
      <Text color={connected ? 'green' : 'red'}>{connected ? '●' : '○'} </Text>
      <Text dimColor>{url}</Text>
      {c && (
        <Text dimColor>
          {'  workspaces: '}
          {c.total === null ? 'unbounded' : `${c.available ?? '?'} of ${c.total} free`}
        </Text>
      )}
      <Box flexGrow={1} />
      <Text dimColor>[s] system</Text>
    </Box>
  );
}

/**
 * The gates.
 *
 * Rendered separately from the rail so they stay prominent, but they share the
 * rail's cursor — see `buildRows`. Absent entirely when there is nothing
 * waiting, the same way the web's banners are.
 */
export function GateStrip({
  rows,
  cursor,
  width,
}: {
  rows: readonly Row[];
  cursor: string | undefined;
  width: number;
}) {
  const gates = gateRows(rows);
  if (gates.length === 0) return null;
  return (
    <Box flexDirection="column">
      <Text color="yellow" wrap="truncate">
        {fit(`── waiting on you ${'─'.repeat(Math.max(0, width - 18))}`, width)}
      </Text>
      {gates.map((g) => {
        const on = g.key === cursor;
        const label =
          g.kind === 'plan'
            ? `plan    ${g.plan.tasks.length} task(s) from ${g.plan.origin}`
            : `${fit(g.approval.pluginId, 7).padEnd(7)} ${g.approval.title}`;
        return (
          <Text key={g.key} color="yellow" bold={on} inverse={on} wrap="truncate">
            {` ${on ? '▸' : ' '} ${fit(label, Math.max(1, width - 4))}`}
          </Text>
        );
      })}
    </Box>
  );
}

export function Rail({
  rows,
  cursor,
  width,
  height,
  tick,
}: {
  rows: readonly Row[];
  cursor: string | undefined;
  width: number;
  height: number;
  tick: number;
}) {
  const agents = agentRows(rows);
  const at = agents.findIndex((r) => r.key === cursor);
  // Keep the cursor on screen without scrolling for its own sake.
  const start = Math.max(0, Math.min(agents.length - height, at - Math.floor(height / 2)));
  const shown = agents.slice(Math.max(0, start), Math.max(0, start) + height);

  return (
    <Box flexDirection="column" width={width}>
      {agents.length === 0 && <Text dimColor> no agents yet</Text>}
      {shown.map((r) => {
        const a = r.agent;
        const look = STATE_LOOK[a.state];
        const glyph = a.state === 'RUNNING' ? (SPINNER[tick % SPINNER.length] ?? '✱') : look.glyph;
        const on = r.key === cursor;
        const badge = a.pending.length > 0 ? ` ${a.pending.length}` : '';
        // The other two surfaces mark the orchestrator; a rail that did not
        // would make a planning session look like a worker.
        const kind = a.kind === 'orchestrator' ? 'plan ' : '';
        const title = fit(
          `${kind}${agentLabel(a.spec)}`,
          Math.max(1, width - 4 - badge.length),
        );
        return (
          <Text key={r.key} {...TONE_STYLE[look.tone]} inverse={on}>
            {`${on ? '▸' : ' '}${glyph} ${title}${badge}`.padEnd(width)}
          </Text>
        );
      })}
    </Box>
  );
}

/** Stands in for the rail when the terminal is too narrow to afford one. */
export function TabStrip({
  rows,
  cursor,
  width,
}: {
  rows: readonly Row[];
  cursor: string | undefined;
  width: number;
}) {
  const agents = agentRows(rows);
  const at = agents.findIndex((r) => r.key === cursor);
  const current = agents[at];
  if (!current) return <Text dimColor>no agents yet</Text>;
  const look = STATE_LOOK[current.agent.state];
  const kind = current.agent.kind === 'orchestrator' ? 'plan ' : '';
  return (
    <Text {...TONE_STYLE[look.tone]} wrap="truncate">
      {`◂ ${at + 1}/${agents.length} ${look.glyph} ${kind}${fit(agentLabel(current.agent.spec), Math.max(1, width - 12))} ▸`}
    </Text>
  );
}

export function Detail({
  row,
  layout,
  geo,
  scroll,
}: {
  row: Row | undefined;
  layout: DetailLayout | undefined;
  geo: Geometry;
  scroll: number;
}) {
  if (!row) {
    return (
      <Box flexDirection="column" width={geo.detail} paddingLeft={1}>
        <Text dimColor>Nothing running. Press / and describe what needs doing,</Text>
        <Text dimColor>or dispatch one directly: pied dispatch --task "..."</Text>
      </Box>
    );
  }
  if (row.kind === 'plan') return <PlanDetail row={row} geo={geo} />;
  if (row.kind === 'approval') return <ApprovalDetail row={row} geo={geo} />;
  if (!layout) return null;

  const a = row.agent;
  const { width, pinned, logHeight, lines } = layout;
  const behind = Math.min(scroll, Math.max(0, lines.length - logHeight));
  // The indicator costs a log line rather than an extra row: the pane's height
  // is fixed, and anything that grows it pushes the top line off the screen.
  const shown = behind > 0 ? logHeight - 1 : logHeight;

  return (
    <Box flexDirection="column" width={geo.detail} paddingLeft={1}>
      <Text bold>{fit(agentLabel(a.spec), width)}</Text>
      <Text dimColor>
        {fit(
          [
            a.kind === 'orchestrator' ? 'orchestrator' : undefined,
            a.state,
            a.spec.provider,
            a.spec.model,
            a.agentId,
          ]
            .filter(Boolean)
            .join(' · '),
          width,
        )}
      </Text>
      <Text dimColor>{'─'.repeat(Math.max(0, width))}</Text>
      <Box flexDirection="column" height={logHeight}>
        {visibleSlice(lines, shown, behind).map((l, i) => (
          <LogLine key={i} line={l} />
        ))}
        {behind > 0 && <Text color="cyan">{`▼ ${behind} more below`}</Text>}
      </Box>
      <PinnedBlock pinned={pinned} width={width} />
    </Box>
  );
}

function LogLine({ line }: { line: RenderedLine }) {
  return (
    <Text {...CATEGORY_STYLE[line.category]} wrap="truncate">
      {line.text}
    </Text>
  );
}

/** Draws exactly the lines `pinnedView` counted — no slicing of its own. */
function PinnedBlock({ pinned, width }: { pinned: PinnedView; width: number }) {
  if (pinned.height === 0) return null;

  if (!pinned.bordered) {
    return (
      <Box flexDirection="column">
        {pinned.lines.map((l, i) => (
          <Text key={i} dimColor>
            {l}
          </Text>
        ))}
      </Box>
    );
  }

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={pinned.colour} width={width}>
      <Text color={pinned.colour} bold>
        {fit(pinned.title, Math.max(1, width - 4))}
      </Text>
      {pinned.lines.map((l, i) => (
        <Text key={i}>{l}</Text>
      ))}
    </Box>
  );
}

function PlanDetail({ row, geo }: { row: Extract<Row, { kind: 'plan' }>; geo: Geometry }) {
  return (
    <Box flexDirection="column" width={geo.detail} paddingLeft={1}>
      <Text bold>{`${row.plan.tasks.length} task(s) proposed`}</Text>
      <Text dimColor>{`${row.plan.planId} · from ${row.plan.origin}`}</Text>
      <Text dimColor>{'─'.repeat(Math.max(0, geo.detail - 1))}</Text>
      {row.plan.tasks.map((t) => (
        <Box key={t.taskId} flexDirection="column">
          <Text>{fit(`• ${t.title}  [${t.provider}]`, geo.detail - 1)}</Text>
          <Text dimColor>{fit(`    ${t.instruction}`, geo.detail - 1)}</Text>
        </Box>
      ))}
      <Box flexGrow={1} />
      <Text color="yellow">enter → approve or reject. Nothing is dispatched until you do.</Text>
    </Box>
  );
}

function ApprovalDetail({ row, geo }: { row: Extract<Row, { kind: 'approval' }>; geo: Geometry }) {
  const a = row.approval;
  return (
    <Box flexDirection="column" width={geo.detail} paddingLeft={1}>
      <Text bold>{fit(a.title, geo.detail - 1)}</Text>
      <Text dimColor>{`${a.pluginId} · requested ${a.requestedAt}`}</Text>
      <Text dimColor>{'─'.repeat(Math.max(0, geo.detail - 1))}</Text>
      {wrap(a.detail, geo.detail - 1).map((l, i) => (
        <Text key={i}>{l}</Text>
      ))}
      {a.outboundTo && (
        <Text color="yellow">{fit(`This sends to ${a.outboundTo}. Nothing has been sent yet.`, geo.detail - 1)}</Text>
      )}
      <Box flexGrow={1} />
      <Text color="yellow">enter → decide.</Text>
    </Box>
  );
}
