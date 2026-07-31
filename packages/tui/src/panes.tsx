import { Box, Text } from 'ink';
import type { RenderedLine } from '@pied/shared';
import { agentLabel } from '@pied/shared';
import type { ProjectView } from './fleet.js';
import {
  type DetailLayout,
  type Geometry,
  type PinnedView,
  type Row,
  agentRows,
  fit,
  fleetSummary,
  gateRows,
  railRows,
  visibleSlice,
  wrap,
} from './model.js';
import { usePalette } from './palette.js';
import { SPINNER, STATE_LOOK, categoryStyle, toneStyle } from './theme.js';

/**
 * The panes.
 *
 * Nothing here sets `dimColor`. Text a person reads is drawn in the terminal's
 * own foreground; what recedes uses the measured grey from the palette. See
 * `theme.ts` for why.
 */

export function Header({
  projects,
  theme,
}: {
  projects: readonly ProjectView[];
  theme: string;
}) {
  const p = usePalette();
  const live = projects.some((x) => x.status === 'connected');
  return (
    <Box>
      <Text bold>pied </Text>
      <Text color={live ? p.ok : p.danger}>{live ? '●' : '○'} </Text>
      <Text>{fleetSummary(projects)}</Text>
      <Box flexGrow={1} />
      <Text color={p.muted}>{`${theme} · [t] theme  [s] system`}</Text>
    </Box>
  );
}

/**
 * The gates, pooled across every project.
 *
 * Rendered separately from the rail so they stay prominent, but they share the
 * rail's cursor — see `buildRows`. Absent entirely when there is nothing
 * waiting, the same way the web's banners are.
 */
export function GateStrip({
  rows,
  cursor,
  width,
  showProject,
}: {
  rows: readonly Row[];
  cursor: string | undefined;
  width: number;
  showProject: boolean;
}) {
  const p = usePalette();
  const gates = gateRows(rows);
  if (gates.length === 0) return null;
  return (
    <Box flexDirection="column">
      <Text color={p.attention} wrap="truncate">
        {fit(`── waiting on you ${'─'.repeat(Math.max(0, width - 18))}`, width)}
      </Text>
      {gates.map((g) => {
        const on = g.key === cursor;
        const where = showProject ? `${fit(g.project.entry.name, 10).padEnd(10)} ` : '';
        const what =
          g.kind === 'plan'
            ? `plan    ${g.plan.tasks.length} task(s) from ${g.plan.origin}`
            : `${fit(g.approval.pluginId, 7).padEnd(7)} ${g.approval.title}`;
        return (
          <Text key={g.key} color={p.attention} bold={on} inverse={on} wrap="truncate">
            {` ${on ? '▸' : ' '} ${fit(where + what, Math.max(1, width - 4))}`}
          </Text>
        );
      })}
    </Box>
  );
}

/** Agents grouped under the project they belong to. */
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
  const p = usePalette();
  const items = railRows(rows);
  const at = items.findIndex((r) => r.key === cursor);
  // Keep the cursor on screen without scrolling for its own sake.
  const start = Math.max(0, Math.min(items.length - height, at - Math.floor(height / 2)));
  const shown = items.slice(Math.max(0, start), Math.max(0, start) + height);

  return (
    <Box flexDirection="column" width={width}>
      {items.length === 0 && <Text color={p.muted}> no projects registered</Text>}
      {shown.map((r) => {
        const on = r.key === cursor;
        if (r.kind === 'project') {
          const s = r.project.status;
          const tag =
            s === 'connected'
              ? `:${r.project.entry.port}`
              : s === 'connecting'
                ? '…'
                : s === 'failed'
                  ? '(failed)'
                  : '(off)';
          const name = fit(r.project.entry.name, Math.max(1, width - tag.length - 2));
          return (
            <Text key={r.key} bold inverse={on} color={s === 'connected' ? undefined : p.muted}>
              {`${name} ${tag}`.padEnd(width)}
            </Text>
          );
        }
        const a = r.agent;
        const look = STATE_LOOK[a.state];
        const glyph = a.state === 'RUNNING' ? (SPINNER[tick % SPINNER.length] ?? '✱') : look.glyph;
        // The other two surfaces mark the orchestrator; a rail that did not
        // would make a planning session look like a worker.
        const kind = a.kind === 'orchestrator' ? 'plan ' : '';
        const badge = a.pending.length > 0 ? ` ${a.pending.length}` : '';
        const title = fit(`${kind}${agentLabel(a.spec)}`, Math.max(1, width - 5 - badge.length));
        return (
          <Text key={r.key} {...toneStyle(p, look.tone)} inverse={on}>
            {` ${on ? '▸' : ' '}${glyph} ${title}${badge}`.padEnd(width)}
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
  const p = usePalette();
  const agents = agentRows(rows);
  const at = agents.findIndex((r) => r.key === cursor);
  const current = agents[at];
  if (!current) return <Text color={p.muted}>no agent selected</Text>;
  const look = STATE_LOOK[current.agent.state];
  const kind = current.agent.kind === 'orchestrator' ? 'plan ' : '';
  const where = `${current.project.entry.name}/`;
  return (
    <Text {...toneStyle(p, look.tone)} wrap="truncate">
      {`◂ ${at + 1}/${agents.length} ${look.glyph} ${where}${kind}${fit(agentLabel(current.agent.spec), Math.max(1, width - 16))} ▸`}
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
  const p = usePalette();
  if (!row) {
    return (
      <Box flexDirection="column" width={geo.detail} paddingLeft={1}>
        <Text>Nothing to show yet.</Text>
        <Text color={p.muted}>Press n to describe work for the orchestrator to plan.</Text>
      </Box>
    );
  }
  if (row.kind === 'project') return <ProjectDetail row={row} geo={geo} />;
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
      <Text>
        {fit(
          [
            row.project.entry.name,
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
      <Text color={p.muted}>{'─'.repeat(Math.max(0, width))}</Text>
      <Box flexDirection="column" height={logHeight}>
        {visibleSlice(lines, shown, behind).map((l, i) => (
          <LogLine key={i} line={l} />
        ))}
        {behind > 0 && <Text color={p.accent}>{`▼ ${behind} more below`}</Text>}
      </Box>
      <PinnedBlock pinned={pinned} width={width} />
    </Box>
  );
}

function LogLine({ line }: { line: RenderedLine }) {
  const p = usePalette();
  return (
    <Text {...categoryStyle(p, line.category)} wrap="truncate">
      {line.text}
    </Text>
  );
}

/** Draws exactly the lines `pinnedView` counted — no slicing of its own. */
function PinnedBlock({ pinned, width }: { pinned: PinnedView; width: number }) {
  const p = usePalette();
  if (pinned.height === 0) return null;
  const colour = pinned.tone === 'accent' ? p.accent : p.attention;

  if (!pinned.bordered) {
    return (
      <Box flexDirection="column">
        {pinned.lines.map((l, i) => (
          <Text key={i}>{l}</Text>
        ))}
      </Box>
    );
  }

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={colour} width={width}>
      <Text color={colour} bold>
        {fit(pinned.title, Math.max(1, width - 4))}
      </Text>
      {pinned.lines.map((l, i) => (
        <Text key={i}>{l}</Text>
      ))}
    </Box>
  );
}

function ProjectDetail({ row, geo }: { row: Extract<Row, { kind: 'project' }>; geo: Geometry }) {
  const p = usePalette();
  const { entry, status, detail, snapshot } = row.project;
  return (
    <Box flexDirection="column" width={geo.detail} paddingLeft={1}>
      <Text bold>{fit(entry.name, geo.detail - 1)}</Text>
      <Text>{fit(entry.dir, geo.detail - 1)}</Text>
      <Text color={p.muted}>{'─'.repeat(Math.max(0, geo.detail - 1))}</Text>
      {status === 'connected' ? (
        <>
          <Text>{`daemon on port ${entry.port} · ${snapshot.agents.length} agent(s)`}</Text>
          {snapshot.capacity && (
            <Text>
              {`workspaces: ${
                snapshot.capacity.total === null
                  ? 'unbounded'
                  : `${snapshot.capacity.available ?? '?'} of ${snapshot.capacity.total} free`
              }`}
            </Text>
          )}
          <Box flexGrow={1} />
          <Text color={p.muted}>enter → collapse or expand this project.</Text>
        </>
      ) : (
        <>
          <Text>{`No daemon answering on port ${entry.port}.`}</Text>
          {detail && <Text color={p.muted}>{fit(detail, geo.detail - 1)}</Text>}
          <Box flexGrow={1} />
          <Text color={p.attention}>enter → start this project&apos;s daemon.</Text>
        </>
      )}
    </Box>
  );
}

function PlanDetail({ row, geo }: { row: Extract<Row, { kind: 'plan' }>; geo: Geometry }) {
  const p = usePalette();
  return (
    <Box flexDirection="column" width={geo.detail} paddingLeft={1}>
      <Text bold>{`${row.plan.tasks.length} task(s) proposed`}</Text>
      <Text>{`${row.project.entry.name} · ${row.plan.planId} · from ${row.plan.origin}`}</Text>
      <Text color={p.muted}>{'─'.repeat(Math.max(0, geo.detail - 1))}</Text>
      {row.plan.tasks.map((t) => (
        <Box key={t.taskId} flexDirection="column">
          <Text>{fit(`• ${t.title}  [${t.provider}]`, geo.detail - 1)}</Text>
          <Text color={p.muted}>{fit(`    ${t.instruction}`, geo.detail - 1)}</Text>
        </Box>
      ))}
      <Box flexGrow={1} />
      <Text color={p.attention}>enter → approve or reject. Nothing is dispatched until you do.</Text>
    </Box>
  );
}

function ApprovalDetail({ row, geo }: { row: Extract<Row, { kind: 'approval' }>; geo: Geometry }) {
  const p = usePalette();
  const a = row.approval;
  return (
    <Box flexDirection="column" width={geo.detail} paddingLeft={1}>
      <Text bold>{fit(a.title, geo.detail - 1)}</Text>
      <Text>{`${row.project.entry.name} · ${a.pluginId} · requested ${a.requestedAt}`}</Text>
      <Text color={p.muted}>{'─'.repeat(Math.max(0, geo.detail - 1))}</Text>
      {wrap(a.detail, geo.detail - 1).map((l, i) => (
        <Text key={i}>{l}</Text>
      ))}
      {a.outboundTo && (
        <Text color={p.attention}>
          {fit(`This sends to ${a.outboundTo}. Nothing has been sent yet.`, geo.detail - 1)}
        </Text>
      )}
      <Box flexGrow={1} />
      <Text color={p.attention}>enter → decide.</Text>
    </Box>
  );
}
