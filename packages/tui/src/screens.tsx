import { Box, Text } from 'ink';
import type {
  AgentSnapshot,
  AgentState,
  Author,
  DomainEvent,
  FeedEntry,
  Gate,
  RenderedLine,
  StoredEvent,
} from '@pied/shared';
import {
  PARKABLE,
  agentLabel,
  agentSummary,
  authorLabel,
  history,
  isGate,
  summarise,
} from '@pied/shared';
import type { ProjectView } from './fleet.js';
import { type Columns, type Entry, looksLikeProject } from './browse.js';
import { CARET, eventsForAgent, fit, transcriptLines, visibleSlice, wrap } from './model.js';
import { usePalette } from './palette.js';
import { SPINNER, STATE_LOOK, categoryStyle, toneStyle, type Palette } from './theme.js';
import type { Draft } from './input.js';
import { type ComposeState, modelLabel as composeModelLabel } from './compose.js';
import {
  type SetupField,
  type SetupState,
  effortLabel,
  homeIsFixed,
  modelLabel,
} from './setup.js';

/**
 * Three screens, each with one obvious thing to do.
 *
 * Nothing here uses `dimColor`, and nothing offers a key that is not printed on
 * the screen at the moment it works — those two rules are what the first
 * version got wrong.
 */

/** Wide enough for a short task title; an id would not have fitted anyway. */
const AUTHOR_WIDTH = 14;

export function ProjectsScreen({
  projects,
  cursor,
  choice,
  rows,
  cols,
  error,
}: {
  projects: readonly ProjectView[];
  cursor: number;
  choice: { title: string; choices: readonly Choice[]; focus: number } | undefined;
  rows: number;
  cols: number;
  error: string | undefined;
}) {
  const p = usePalette();
  return (
    <Box flexDirection="column" width={cols} height={rows} paddingX={1}>
      <Text bold>pied</Text>
      <Text color={p.muted}>{'─'.repeat(Math.max(0, cols - 2))}</Text>
      {projects.length === 0 && (
        <Text>No projects yet. Run any pied command in a project and it appears here.</Text>
      )}
      {projects.map((project, i) => {
        const on = i === cursor;
        const up = project.status === 'connected';
        const where = up ? `:${project.entry.port}` : project.status === 'connecting' ? '…' : 'off';
        return (
          <Box key={project.entry.dir}>
            <Text inverse={on} bold={on} color={up ? undefined : p.muted}>
              {` ${on ? '▸' : ' '} ${fit(project.entry.name, 20).padEnd(20)} ${where.padEnd(6)} `}
            </Text>
            {/* Truncated, because a daemon's error message can be a paragraph
                and this screen is exactly as tall as the terminal. One row
                wrapping to four pushed the confirm dialog off the bottom. */}
            <Text color={up ? undefined : p.muted} wrap="truncate">
              {fit(
                up ? summarise(project.snapshot) : (project.detail ?? 'no daemon running'),
                Math.max(1, cols - 33),
              )}
            </Text>
          </Box>
        );
      })}
      <Box flexGrow={1} />
      <Text color={p.muted}>{'─'.repeat(Math.max(0, cols - 2))}</Text>
      {error && <Text color={p.danger}>{fit(error, cols - 2)}</Text>}
      {choice ? (
        <>
          <ChoiceRow
            title={choice.title}
            choices={choice.choices}
            focus={choice.focus}
            width={cols - 2}
          />
          <Text color={p.muted}>←→ choose · ⏎ do it · esc cancel</Text>
        </>
      ) : (
        <Text>{fit('↑↓ choose · ⏎ open · a add · x remove · ctrl+c quit', cols - 2)}</Text>
      )}
    </Box>
  );
}

/**
 * The project, as a conversation.
 *
 * The input is always focused — there is no mode to be in and no letter that
 * means something other than itself. The only keys are the ones printed on the
 * selected gate card and in the footer.
 */
/**
 * What the keys are, at the moment they work.
 *
 * The pinned card no longer prints its own hint — it can be clipped, and a hint
 * that might not be on screen is worse than none — so `⏎ decide` lives here
 * instead. It has to come before the send hint: with a card up, enter on an
 * empty line opens the decision rather than sending.
 */
function footer(answering: boolean, gateCount: number, gateAt: number, empty: boolean): string {
  if (answering) return 'esc cancel the answer · ⏎ send';
  const send = 'ctrl+j newline · / commands · esc back';
  if (gateCount === 0) return `⏎ send · ${send}`;
  const decide = empty ? '⏎ decide' : '⏎ send (clear the line to decide)';
  const queue = gateCount > 1 ? ` · ↑↓ card ${gateAt + 1}/${gateCount}` : '';
  return `${decide}${queue} · ${send}`;
}

/** A divider that says what the block under it is. */
function rule(label: string, width: number): string {
  const head = `── ${label} `;
  return fit(head + '─'.repeat(Math.max(0, width - head.length)), width);
}

/** Stands in for the rows a card lost to a short terminal. */
const CLIPPED: StyledLine = {
  text: `${' '.repeat(AUTHOR_WIDTH)}   …`,
  style: { color: undefined },
};

/**
 * A decision, opened deliberately.
 *
 * It replaces the input rather than sitting beside it, because that is the only
 * arrangement where a letter can safely mean a choice. Focus starts on the
 * harmless option, so the key that opened this cannot also complete it.
 */
export interface Choice {
  readonly label: string;
  readonly danger?: boolean;
}

export function ChoiceRow({
  title,
  choices,
  focus,
  width,
}: {
  title: string;
  choices: readonly Choice[];
  focus: number;
  width: number;
}) {
  const p = usePalette();
  return (
    <Box flexDirection="column">
      <Text color={p.attention} bold>
        {fit(title, width)}
      </Text>
      <Box>
        {choices.map((c, i) => (
          <Text key={c.label} inverse={i === focus} bold={i === focus} color={c.danger ? p.danger : undefined}>
            {` ${c.label} `}
          </Text>
        ))}
      </Box>
    </Box>
  );
}

export function ProjectScreen({
  project,
  feed,
  selected,
  draft,
  answerTo,
  slash,
  choice,
  cols,
  rows,
  scroll,
  tick,
  error,
}: {
  project: ProjectView;
  feed: readonly FeedEntry[];
  selected: string | undefined;
  draft: Draft;
  answerTo: { agentId: string } | undefined;
  slash: readonly { name: string; help: string }[] | undefined;
  choice: { title: string; choices: readonly Choice[]; focus: number } | undefined;
  cols: number;
  rows: number;
  scroll: number;
  tick: number;
  error: string | undefined;
}) {
  const p = usePalette();
  const live = project.status === 'connected';
  const width = cols - 2;
  const inputRows = choice ? 2 : wrap(draft.value, width - 3).length;
  const menuRows = slash && !choice ? Math.min(slash.length, 6) : 0;

  const gateList = feed.filter(isGate);
  const gateCount = gateList.length;
  const gateAt = Math.max(0, gateList.findIndex((g) => g.key === selected));
  const gate = gateList[gateAt];

  /**
   * The thing waiting on you is pinned, not scrolled.
   *
   * It used to sit inline among everything the agents said, which meant the one
   * item on the screen that needed a decision looked exactly like the sixty
   * that did not, and scrolled away as they arrived. Only the selected card is
   * drawn — it is the one the keys act on, and pinning four at once would eat
   * the conversation to show a queue the footer already counts.
   *
   * Rendered unselected on purpose: nothing is next to it to be distinguished
   * from, so the `▸` and the per-card key hint are noise here. The keys move to
   * the footer, which is never truncated — that is what makes it safe to clip
   * this block when a publish card lists more files than the terminal has room
   * for.
   */
  // header, rule, rule, prompt(s), footer, and the error line when there is one.
  const chrome = 4 + Math.max(1, inputRows) + menuRows + (error ? 1 : 0);
  const forFeedAndGate = Math.max(1, rows - chrome);
  const MIN_FEED = 3;
  const full = live && gate ? renderEntry(p, gate, false, width) : [];
  // Every row of the card costs the conversation a row, and the divider costs
  // one more. Clipped rather than allowed to push the input off the bottom —
  // predicting a height here and drawing a different number of rows is the
  // exact mistake that made yoga silently drop the top line three times.
  const room = Math.max(0, forFeedAndGate - MIN_FEED - 1);
  const pinned = full.length > room ? [...full.slice(0, Math.max(0, room - 1)), CLIPPED] : full;
  const gateRows = pinned.length > 0 ? pinned.length + 1 : 0;
  const feedHeight = Math.max(MIN_FEED, forFeedAndGate - gateRows);

  const lines = history(feed).flatMap((entry) => renderEntry(p, entry, false, width));
  const behind = Math.min(scroll, Math.max(0, lines.length - feedHeight));
  const shown = behind > 0 ? feedHeight - 1 : feedHeight;

  return (
    <Box flexDirection="column" width={cols} height={rows} paddingX={1}>
      <Box>
        <Text bold>{fit(project.entry.name, 24)}</Text>
        <Text color={live ? undefined : p.attention}>
          {`  ${live ? summarise(project.snapshot) : status(project)}`}
        </Text>
        <Box flexGrow={1} />
        <Text color={p.muted}>esc back</Text>
      </Box>
      <Text color={p.muted}>{'─'.repeat(Math.max(0, width))}</Text>

      {/* Bottom-aligned: the feed already shows the tail, so top-aligning it
          left a hole between the newest thing said and the input, and the
          pinned block below looked detached from a conversation it is part of. */}
      <Box flexDirection="column" height={feedHeight} justifyContent="flex-end">
        {!live && <Unreachable project={project} />}
        {live && lines.length === 0 && <Empty />}
        {live &&
          visibleSlice(lines, shown, behind).map((l, i) => (
            <Text key={i} {...l.style} wrap="truncate">
              {l.text}
            </Text>
          ))}
        {live && behind > 0 && <Text color={p.accent}>{`↑ ${behind} earlier`}</Text>}
      </Box>

      {pinned.length > 0 && (
        <>
          <Text color={p.attention} bold>
            {rule(gateCount > 1 ? `needs you (${gateAt + 1}/${gateCount})` : 'needs you', width)}
          </Text>
          {pinned.map((l, i) => (
            <Text key={i} {...l.style} wrap="truncate">
              {l.text}
            </Text>
          ))}
        </>
      )}

      <Text color={p.muted}>{'─'.repeat(Math.max(0, width))}</Text>
      {error && <Text color={p.danger}>{fit(error, width)}</Text>}
      {!live ? null : choice ? (
        <ChoiceRow title={choice.title} choices={choice.choices} focus={choice.focus} width={width} />
      ) : (
        <Prompt draft={draft} answerTo={answerTo} width={width} />
      )}
      {slash && !choice && <SlashMenu commands={slash} width={width} />}
      <Text color={p.muted}>
        {fit(
          !live
            ? '⏎ try again · esc back'
            : choice
              ? '←→ choose · ⏎ do it · esc cancel'
              : footer(answerTo !== undefined, gateCount, gateAt, draft.value.length === 0),
          width,
        )}
      </Text>
    </Box>
  );
}

/**
 * The everyday project view.
 *
 * A conversation alone made a request feel as though it disappeared until the
 * orchestrator chose to speak. A separate agent picker fixed that information
 * problem but made watching two workers a sequence of detours. This keeps the
 * project, every agent, and the selected agent's conversation visible at once.
 *
 * The input still owns the keyboard. `shift+up/down` only changes which agent
 * is being watched, so a person can inspect work without entering a nav mode or
 * making ordinary letters unsafe to type.
 */
export function WorkbenchScreen({
  project,
  feed,
  selectedAgentId,
  selectedGate,
  sending,
  draft,
  answerTo,
  slash,
  choice,
  cols,
  rows,
  scroll,
  tick,
  error,
}: {
  project: ProjectView;
  feed: readonly FeedEntry[];
  selectedAgentId: string | undefined;
  selectedGate: string | undefined;
  /** UI-local acknowledgement before the daemon has streamed its first event. */
  sending: string | undefined;
  draft: Draft;
  answerTo: { agentId: string } | undefined;
  slash: readonly { name: string; help: string }[] | undefined;
  choice: { title: string; choices: readonly Choice[]; focus: number } | undefined;
  cols: number;
  rows: number;
  scroll: number;
  tick: number;
  error: string | undefined;
}) {
  const p = usePalette();
  // Three useful columns need room for the agent title and a chat line. On a
  // small terminal, retain the previous conversation frame rather than drawing
  // three meaningless slivers.
  if (cols < 78 || project.status !== 'connected') {
    return (
      <ProjectScreen
        project={project}
        feed={feed}
        selected={selectedGate}
        draft={draft}
        answerTo={answerTo}
        slash={slash}
        choice={choice}
        cols={cols}
        rows={rows}
        scroll={scroll}
        tick={tick}
        error={error}
      />
    );
  }

  const width = cols - 2;
  const middle = Math.max(22, Math.floor((width - 6) * 0.3));
  const left = Math.max(17, Math.floor((width - 6) * 0.22));
  const right = Math.max(1, width - left - middle - 6);
  const height = Math.max(1, rows - 2);
  const agents = [...project.snapshot.agents].sort((a, b) =>
    a.kind === b.kind ? 0 : a.kind === 'orchestrator' ? -1 : 1,
  );
  const selected = agents.find((a) => a.agentId === selectedAgentId) ?? agents[0];
  const gateList = feed.filter(isGate);
  const gate = gateList.find((g) => g.key === selectedGate) ?? gateList[0];
  const gateAt = Math.max(0, gateList.findIndex((g) => g.key === gate?.key));

  return (
    <Box flexDirection="column" width={cols} height={rows} paddingX={1}>
      <Box>
        <Text bold>{fit(project.entry.name, 24)}</Text>
        <Text color={p.muted}>{`  ${summarise(project.snapshot)}`}</Text>
        <Box flexGrow={1} />
        <Text color={p.muted}>esc projects</Text>
      </Box>
      <Text color={p.muted}>{'─'.repeat(Math.max(0, width))}</Text>
      <Box height={height}>
        <ProjectRail project={project} gates={gateList} width={left} height={height} />
        <Divider height={height} />
        <AgentRail
          agents={agents}
          selectedAgentId={selected?.agentId}
          events={project.events}
          width={middle}
          height={height}
          tick={tick}
        />
        <Divider height={height} />
        <ChatPane
          agent={selected}
          events={project.events}
          gate={gate}
          gateCount={gateList.length}
          gateAt={gateAt}
          sending={sending}
          draft={draft}
          answerTo={answerTo}
          slash={slash}
          choice={choice}
          width={right}
          height={height}
          scroll={scroll}
          error={error}
        />
      </Box>
    </Box>
  );
}

function Divider({ height }: { height: number }) {
  const p = usePalette();
  return (
    <Box flexDirection="column" width={3}>
      {Array.from({ length: height }, (_, i) => (
        <Text key={i} color={p.muted}>{' │ '}</Text>
      ))}
    </Box>
  );
}

function ProjectRail({
  project,
  gates,
  width,
  height,
}: {
  project: ProjectView;
  gates: readonly Gate[];
  width: number;
  height: number;
}) {
  const p = usePalette();
  const live = project.status === 'connected';
  const lines = [
    project.entry.name,
    live ? summarise(project.snapshot) : status(project),
    ' ',
    gates.length === 0 ? 'no decisions waiting' : `needs you (${gates.length})`,
    ...gates.map((g) => fit(`! ${authorLabel(g.author)} — ${gateLabel(g)}`, width)),
  ];
  return (
    <Box flexDirection="column" width={width} height={height}>
      <Text bold>Project</Text>
      <Text color={p.muted}>{'─'.repeat(Math.max(0, width))}</Text>
      {lines.slice(0, Math.max(1, height - 2)).map((line, i) => (
        <Text key={`${i}:${line}`} color={i >= 3 && gates.length > 0 ? p.attention : i === 1 ? p.muted : undefined} wrap="truncate">
          {fit(line, width)}
        </Text>
      ))}
    </Box>
  );
}

function gateLabel(gate: Gate): string {
  switch (gate.kind) {
    case 'question':
      return gate.text;
    case 'permission':
      return `permission: ${gate.detail}`;
    case 'plan':
      return `${gate.tasks.length} task(s) proposed`;
    case 'publish':
      return 'publish approval';
    case 'outbound':
      return gate.title;
  }
}

function AgentRail({
  agents,
  selectedAgentId,
  events,
  width,
  height,
  tick,
}: {
  agents: readonly AgentSnapshot[];
  selectedAgentId: string | undefined;
  events: readonly StoredEvent<DomainEvent>[];
  width: number;
  height: number;
  tick: number;
}) {
  const p = usePalette();
  const room = Math.max(1, height - 2);
  return (
    <Box flexDirection="column" width={width} height={height}>
      <Text bold>Agents</Text>
      <Text color={p.muted}>{'─'.repeat(Math.max(0, width))}</Text>
      {agents.length === 0 && <Text color={p.muted}>none yet</Text>}
      {agents.slice(0, Math.max(1, Math.floor(room / 2))).map((agent) => {
        const look = STATE_LOOK[agent.state];
        const glyph = agent.state === 'RUNNING' ? (SPINNER[tick % SPINNER.length] ?? '✱') : look.glyph;
        const selected = agent.agentId === selectedAgentId;
        return (
          <Box key={agent.agentId} flexDirection="column">
            <Text inverse={selected} bold={selected} {...toneStyle(p, look.tone)} wrap="truncate">
              {fit(`${selected ? '▸' : ' '} ${glyph} ${agent.kind === 'orchestrator' ? 'plan · ' : ''}${agentLabel(agent.spec)}`, width)}
            </Text>
            <Text color={selected ? undefined : p.muted} wrap="truncate">
              {fit(`   ${agentSummary(events, agent)}`, width)}
            </Text>
          </Box>
        );
      })}
    </Box>
  );
}

function ChatPane({
  agent,
  events,
  gate,
  gateCount,
  gateAt,
  sending,
  draft,
  answerTo,
  slash,
  choice,
  width,
  height,
  scroll,
  error,
}: {
  agent: AgentSnapshot | undefined;
  events: readonly StoredEvent<DomainEvent>[];
  gate: Gate | undefined;
  gateCount: number;
  gateAt: number;
  sending: string | undefined;
  draft: Draft;
  answerTo: { agentId: string } | undefined;
  slash: readonly { name: string; help: string }[] | undefined;
  choice: { title: string; choices: readonly Choice[]; focus: number } | undefined;
  width: number;
  height: number;
  scroll: number;
  error: string | undefined;
}) {
  const p = usePalette();
  const inputRows = choice ? 2 : wrap(draft.value, Math.max(1, width - 3)).length;
  const menuRows = slash && !choice ? Math.min(slash.length, 6) : 0;
  const gateLines = gate ? renderEntry(p, gate, false, width).slice(0, 3) : [];
  const chrome = 4 + Math.max(1, inputRows) + menuRows + gateLines.length + (error ? 1 : 0);
  const transcriptHeight = Math.max(1, height - chrome);
  const transcript = agent
    ? transcriptLines(eventsForAgent(events, agent.agentId), width)
    : [];
  const behind = Math.min(scroll, Math.max(0, transcript.length - transcriptHeight));
  const shown = visibleSlice(transcript, behind > 0 ? transcriptHeight - 1 : transcriptHeight, behind);
  const meta = agent
    ? [agent.state, agent.spec.provider, agent.spec.model].filter(Boolean).join(' · ')
    : 'select an agent to inspect it';

  return (
    <Box flexDirection="column" width={width} height={height}>
      <Text bold>{fit(`Chat${agent ? ` · ${agentLabel(agent.spec)}` : ''}`, width)}</Text>
      <Text color={p.muted} wrap="truncate">{fit(meta, width)}</Text>
      <Text color={p.muted}>{'─'.repeat(Math.max(0, width))}</Text>
      <Box flexDirection="column" height={transcriptHeight} justifyContent="flex-end">
        {sending && <Text color={p.attention}>{fit(sending, width)}</Text>}
        {!sending && transcript.length === 0 && agent && (
          <Text color={p.muted}>{fit(agentSummary(events, agent), width)}</Text>
        )}
        {!agent && <Text color={p.muted}>No agent has been started yet.</Text>}
        {shown.map((line, i) => (
          <Text key={i} {...categoryStyle(p, line.category)} wrap="truncate">{line.text}</Text>
        ))}
        {behind > 0 && <Text color={p.accent}>{`↑ ${behind} earlier`}</Text>}
      </Box>
      {gateLines.length > 0 && (
        <Box flexDirection="column">
          {gateLines.map((line, i) => <Text key={i} {...line.style} wrap="truncate">{line.text}</Text>)}
        </Box>
      )}
      {error && <Text color={p.danger} wrap="truncate">{fit(error, width)}</Text>}
      {choice ? (
        <ChoiceRow title={choice.title} choices={choice.choices} focus={choice.focus} width={width} />
      ) : (
        <Prompt draft={draft} answerTo={answerTo} width={width} />
      )}
      {slash && !choice && <SlashMenu commands={slash} width={width} />}
      <Text color={p.muted} wrap="truncate">
        {fit(`⇧↑↓ agent · ${choice ? '←→ choose · ⏎ do it · esc cancel' : footer(answerTo !== undefined, gateCount, gateAt, draft.value.length === 0)}`, width)}
      </Text>
    </Box>
  );
}

function status(project: ProjectView): string {
  return project.status === 'connecting' ? 'starting the daemon…' : 'not connected';
}

/**
 * Why the conversation is empty.
 *
 * An unreachable project and a project nobody has asked anything look the same
 * otherwise, and only one of them is worth typing into — pressing enter on a
 * stopped project used to land you on a blank screen that explained nothing.
 */
function Unreachable({ project }: { project: ProjectView }) {
  const p = usePalette();
  return (
    <Box flexDirection="column">
      <Text color={p.attention}>
        {project.status === 'connecting'
          ? `Starting the daemon for ${project.entry.name}…`
          : `No daemon is answering on port ${project.entry.port}.`}
      </Text>
      {project.detail && <Text color={p.muted}>{project.detail}</Text>}
      <Text> </Text>
      <Text color={p.muted}>{project.entry.dir}</Text>
    </Box>
  );
}

function Empty() {
  const p = usePalette();
  return (
    <Box flexDirection="column">
      {/* Three lines, split by hand and kept short. This block sits inside a
          feed that can be MIN_FEED rows tall on a small terminal, and it is not
          wrapped — a fourth line or a long one is a frame that overflows. */}
      <Text>Nothing has happened in this project yet.</Text>
      <Text color={p.muted}>Say what needs doing below. The orchestrator reads</Text>
      <Text color={p.muted}>this project read-only, and keeps talking to you.</Text>
    </Box>
  );
}

function Prompt({
  draft,
  answerTo,
  width,
}: {
  draft: Draft;
  answerTo: { agentId: string } | undefined;
  width: number;
}) {
  const p = usePalette();
  const prefix = answerTo ? `answer ${answerTo.agentId} >` : '>';
  const before = draft.value.slice(0, draft.cursor);
  const after = draft.value.slice(draft.cursor);

  if (draft.value.length === 0) {
    return (
      <Box>
        <Text color={p.accent}>{`${prefix} `}</Text>
        <Text inverse> </Text>
        <Text color={p.muted}>
          {fit(
            answerTo ? ' your answer' : ' what needs doing? every message continues the same conversation',
            Math.max(1, width - prefix.length - 3),
          )}
        </Text>
      </Box>
    );
  }
  // Wrapped by hand so a long request grows the prompt instead of the frame.
  const lines = wrap(`${before}${CARET}${after}`, width - prefix.length - 1);
  return (
    <Box flexDirection="column">
      {lines.map((line, i) => (
        <Box key={i}>
          <Text color={p.accent}>{i === 0 ? `${prefix} ` : ' '.repeat(prefix.length + 1)}</Text>
          <CaretLine line={line} />
        </Box>
      ))}
    </Box>
  );
}

function CaretLine({ line }: { line: string }) {
  const at = line.indexOf(CARET);
  if (at === -1) return <Text>{line}</Text>;
  const after = line.slice(at + 1);
  return (
    <Text>
      {line.slice(0, at)}
      <Text inverse>{after.slice(0, 1) || ' '}</Text>
      {after.slice(1)}
    </Text>
  );
}

function SlashMenu({
  commands,
  width,
}: {
  commands: readonly { name: string; help: string }[];
  width: number;
}) {
  const p = usePalette();
  return (
    <Box flexDirection="column">
      {commands.slice(0, 6).map((c, i) => (
        <Text key={c.name} color={i === 0 ? p.accent : undefined}>
          {fit(`  ${c.name.padEnd(12)} ${c.help}`, width)}
        </Text>
      ))}
    </Box>
  );
}

export interface StyledLine {
  readonly text: string;
  readonly style: { color?: string; bold?: boolean; italic?: boolean };
}

/**
 * One feed entry, wrapped and prefixed.
 *
 * A gate prints its own keys, and only while it is the selected one — a key
 * shown next to a card that will not respond to it is worse than no key.
 *
 * Pure, and takes the palette rather than reaching for it: the feed is sliced
 * for scrolling before anything is drawn, so the line count has to be known
 * outside a component.
 */
export function renderEntry(
  p: Palette,
  entry: FeedEntry,
  selected: boolean,
  width: number,
): StyledLine[] {
  const plain = { color: undefined as string | undefined };
  const muted = { color: p.muted };
  const attention = { color: p.attention };
  const ok = { color: p.ok };
  const danger = { color: p.danger };
  const accent = { color: p.accent };

  const mark = selected ? '▸' : ' ';
  const gutter = (a: Author): string =>
    `${mark}${fit(authorLabel(a), AUTHOR_WIDTH - 1).padEnd(AUTHOR_WIDTH - 1)}`;
  const body = width - AUTHOR_WIDTH - 1;
  const say = (a: Author, text: string, style: StyledLine['style']): StyledLine[] =>
    wrap(text, body).map((line, i) => ({
      text: `${i === 0 ? gutter(a) : ' '.repeat(AUTHOR_WIDTH)} ${line}`,
      style: i === 0 ? { ...style, bold: selected } : { ...style },
    }));

  switch (entry.kind) {
    case 'said':
      return say(entry.author, entry.text, entry.author.kind === 'you' ? accent : plain);
    case 'note':
      return say(
        entry.author,
        entry.text,
        entry.tone === 'bad' ? danger : entry.tone === 'ok' ? ok : entry.tone === 'attention' ? attention : muted,
      );
    case 'question':
      return [
        ...say(entry.author, `? ${entry.text}`, attention),
        ...(entry.options.length > 0
          ? [line(`${' '.repeat(AUTHOR_WIDTH)} ${entry.options.map((o, i) => `${i + 1}) ${o}`).join('   ')}`, muted, body)]
          : []),
        ...keys(selected, '⏎ answer this', accent),
      ];
    case 'permission':
      return [
        ...say(entry.author, `? permission: ${entry.detail}`, attention),
        ...keys(selected, '⏎ decide', accent),
      ];
    case 'plan':
      return [
        ...say(entry.author, `${entry.tasks.length} task(s) proposed`, attention),
        ...entry.tasks.map((t) =>
          line(`${' '.repeat(AUTHOR_WIDTH)}   • ${t.title}  [${t.provider}]`, plain, width),
        ),
        ...keys(selected, '⏎ decide', accent),
      ];
    case 'publish':
      return [
        ...say(entry.author, `ready to publish — ${entry.files.length} file(s)`, attention),
        line(
          `${' '.repeat(AUTHOR_WIDTH)}   ${
            entry.validation === undefined
              ? 'unverified — this task named no check to run'
              : entry.validation.ok
                ? `verified — ${entry.validation.command} passed`
                : `DID NOT PASS — ${entry.validation.command}`
          }`,
          entry.validation?.ok === true ? ok : entry.validation === undefined ? muted : danger,
          width,
        ),
        // A second reader's findings, on the card rather than in a transcript
        // nobody opens before approving. Advisory: it never changes what the
        // keys do, only what the person pressing them knows.
        ...entry.findings.map((f) =>
          line(`${' '.repeat(AUTHOR_WIDTH)}   reviewer: ${f}`, attention, width),
        ),
        ...entry.files.slice(0, 5).map((f) => line(`${' '.repeat(AUTHOR_WIDTH)}   ${f}`, muted, width)),
        ...keys(selected, '⏎ decide', accent),
      ];
    case 'outbound':
      return [
        ...say(entry.author, `${entry.title} — ${entry.detail}`, attention),
        ...(entry.outboundTo
          ? [line(`${' '.repeat(AUTHOR_WIDTH)}   sends to ${entry.outboundTo}; nothing sent yet`, muted, width)]
          : []),
        ...keys(selected, '⏎ decide', accent),
      ];
  }
}

function line(text: string, style: StyledLine['style'], width: number): StyledLine {
  return { text: fit(text, width), style };
}

/**
 * A card's keys, printed only on the card they work on.
 *
 * An unselected gate prints nothing: repeating "press up or down" under every
 * card is noise, and the footer already says how many are queued.
 */
function keys(selected: boolean, text: string, on: StyledLine['style']): StyledLine[] {
  return selected ? [{ text: `${' '.repeat(AUTHOR_WIDTH)} ${text}`, style: { ...on, bold: true } }] : [];
}

/** The drill-in: one agent's whole transcript, tool calls and all. */
function parkHint(state: AgentState): string {
  if (state === 'PARKED') return ' · r resume';
  return PARKABLE.includes(state) ? ' · p park' : '';
}

export function AgentScreen({
  agent,
  lines,
  cols,
  rows,
  scroll,
  tick,
}: {
  agent: AgentSnapshot;
  lines: readonly RenderedLine[];
  cols: number;
  rows: number;
  scroll: number;
  tick: number;
}) {
  const p = usePalette();
  const look = STATE_LOOK[agent.state];
  const glyph = agent.state === 'RUNNING' ? (SPINNER[tick % SPINNER.length] ?? '✱') : look.glyph;
  const height = Math.max(1, rows - 4);
  const behind = Math.min(scroll, Math.max(0, lines.length - height));

  return (
    <Box flexDirection="column" width={cols} height={rows} paddingX={1}>
      <Box>
        <Text {...toneStyle(p, look.tone)}>{`${glyph} `}</Text>
        <Text bold>{fit(agentLabel(agent.spec), cols - 12)}</Text>
        <Box flexGrow={1} />
        <Text color={p.muted}>{`esc back${parkHint(agent.state)}`}</Text>
      </Box>
      <Text>
        {fit(
          [agent.state, agent.spec.provider, agent.spec.model, agent.agentId]
            .filter(Boolean)
            .join(' · '),
          cols - 2,
        )}
      </Text>
      <Text color={p.muted}>{'─'.repeat(Math.max(0, cols - 2))}</Text>
      <Box flexDirection="column" height={height}>
        {visibleSlice(lines, behind > 0 ? height - 1 : height, behind).map((l, i) => (
          <Text key={i} {...categoryStyle(p, l.category)} wrap="truncate">
            {l.text}
          </Text>
        ))}
        {behind > 0 && <Text color={p.accent}>{`↑ ${behind} earlier`}</Text>}
      </Box>
    </Box>
  );
}

/**
 * The `/agents` picker, laid out like the directory browser.
 *
 * Two panes for the same reason that one has three: a list of names answers
 * "which agents exist" and nothing about what any of them is doing, so you had to
 * open each one to find out — and with four running, that is four round trips to
 * answer one question. The pane on the right is what the highlighted row is
 * actually doing, in the same place the browser puts the contents of the folder
 * under the cursor.
 *
 * The detail pane is built as a flat array and then clipped to the exact height,
 * because ink answers an overflowing box by dropping its top row rather than
 * complaining — which is how the last three layout bugs on this surface hid.
 */
export function AgentPicker({
  agents,
  cursor,
  events,
  cols,
  rows,
  tick,
}: {
  agents: readonly AgentSnapshot[];
  cursor: number;
  events: readonly StoredEvent<DomainEvent>[];
  cols: number;
  rows: number;
  tick: number;
}) {
  const p = usePalette();
  // title, the rule under it, the rule above the footer, the footer.
  const height = Math.max(3, rows - 4);
  const at = Math.min(Math.max(0, cursor), Math.max(0, agents.length - 1));
  const selected = agents[at];

  // Same thresholds as the browser: the pane you are steering is the one that
  // survives a narrow terminal.
  const showDetail = cols >= 72;
  const width = cols - 2 - (showDetail ? 3 : 0);
  const listWidth = showDetail ? Math.max(24, Math.floor(width * 0.4)) : width;
  const detailWidth = showDetail ? width - listWidth : 0;

  const start = Math.max(0, Math.min(agents.length - height, at - Math.floor(height / 2)));
  const shown = agents.slice(Math.max(0, start), Math.max(0, start) + height);

  return (
    <Box flexDirection="column" width={cols} height={rows} paddingX={1}>
      <Box>
        <Text bold>agents</Text>
        <Text color={p.muted}>{agents.length === 0 ? '' : `  ${at + 1}/${agents.length}`}</Text>
        <Box flexGrow={1} />
        <Text color={p.muted}>esc back</Text>
      </Box>
      <Text color={p.muted}>{'─'.repeat(Math.max(0, cols - 2))}</Text>

      <Box height={height}>
        <Box flexDirection="column" width={listWidth}>
          {agents.length === 0 && <Text>No agents in this project yet.</Text>}
          {shown.map((a, i) => {
            const look = STATE_LOOK[a.state];
            const glyph =
              a.state === 'RUNNING' ? (SPINNER[tick % SPINNER.length] ?? '✱') : look.glyph;
            const on = start + i === at;
            // The state comes back into the row when there is no pane to carry
            // it. A glyph is enough next to the full story and not enough on its
            // own — a narrow terminal was reading `?` and `!` with nothing to
            // say which was which.
            const label = `${a.kind === 'orchestrator' ? 'plan · ' : ''}${agentLabel(a.spec)}`;
            const row = showDetail ? label : `${fit(a.state, 18).padEnd(18)} ${label}`;
            return (
              <Box key={a.agentId}>
                <Text {...toneStyle(p, look.tone)} inverse={on}>
                  {`${on ? '▸' : ' '}${glyph} `}
                </Text>
                <Text inverse={on} bold={on}>
                  {fit(row, listWidth - 4).padEnd(listWidth - 4)}
                </Text>
              </Box>
            );
          })}
        </Box>
        {showDetail && <Gap height={height} />}
        {showDetail && (
          <Box flexDirection="column" width={detailWidth}>
            {(selected
              ? detailLines(p, selected, events, detailWidth)
              : [{ text: 'nothing selected', style: { color: p.muted } }]
            )
              .slice(0, height)
              .map((l, i) => (
                <Text key={i} {...l.style} wrap="truncate">
                  {l.text}
                </Text>
              ))}
          </Box>
        )}
      </Box>

      <Text color={p.muted}>{'─'.repeat(Math.max(0, cols - 2))}</Text>
      <Text>
        {fit(
          `↑↓ choose · →/⏎ open transcript${selected ? ` for ${agentLabel(selected.spec)}` : ''} · esc back`,
          cols - 2,
        )}
      </Text>
    </Box>
  );
}

/**
 * What the highlighted agent is doing, as lines.
 *
 * Ordered by what you would ask next: what is it doing, where, has it been
 * proven, what did a reader think, and then the tail of the transcript. The
 * transcript is last because it is the only part that is worth scrolling, and
 * scrolling belongs on the drill-in.
 */
function detailLines(
  p: Palette,
  agent: AgentSnapshot,
  events: readonly StoredEvent<DomainEvent>[],
  width: number,
): StyledLine[] {
  const out: StyledLine[] = [];
  const push = (text: string, style: StyledLine['style'] = {}): void => {
    for (const l of wrap(text, width)) out.push({ text: l, style });
  };
  // A single space, not an empty string: ink gives a zero-height box to the
  // latter, so every blank line budgeted here vanished from the screen.
  const blank = (): void => {
    out.push({ text: ' ', style: {} });
  };

  push(agentLabel(agent.spec), { bold: true });
  push(
    [agent.state, agent.spec.provider, agent.spec.model].filter(Boolean).join(' · '),
    { color: p.muted },
  );
  blank();
  push(agentSummary(events, agent), toneStyle(p, STATE_LOOK[agent.state].tone));

  if (agent.queued.length > 0) {
    blank();
    push(
      agent.queued.length === 1
        ? '1 message waiting to be handed over'
        : `${agent.queued.length} messages waiting to be handed over`,
      { color: p.attention },
    );
    for (const m of agent.queued) push(`  ${m.text}`, { color: p.muted });
  }

  if (agent.changedFiles.length > 0) {
    blank();
    push(`${agent.changedFiles.length} file(s) changed`, { color: p.muted });
    for (const f of agent.changedFiles.slice(0, 6)) push(`  ${f}`);
    if (agent.changedFiles.length > 6) {
      push(`  …and ${agent.changedFiles.length - 6} more`, { color: p.muted });
    }
  }

  // The publish card's own wording, deliberately. This is the same question
  // asked earlier — has anything actually proven this — and answering it in two
  // vocabularies makes them look like two different facts.
  if (agent.kind === 'worker') {
    blank();
    push(
      agent.validation === undefined
        ? agent.spec.validateCommand === undefined
          ? 'unverified — this task named no check to run'
          : `not checked yet — ${agent.spec.validateCommand}`
        : agent.validation.ok
          ? `verified — ${agent.validation.command} passed`
          : `DID NOT PASS — ${agent.validation.command}`,
      {
        color:
          agent.validation === undefined ? p.muted : agent.validation.ok ? p.ok : p.danger,
      },
    );
  }

  if (agent.review !== undefined) {
    blank();
    push(`reviewer: ${agent.review.summary}`, { color: p.muted });
    for (const f of agent.review.findings.slice(0, 4)) {
      push(`  • ${f.file ? `${f.file}: ` : ''}${f.detail}`);
    }
  }

  const tail = transcriptLines(eventsForAgent(events, agent.agentId), width).slice(-8);
  if (tail.length > 0) {
    blank();
    push('recently', { color: p.muted });
    for (const l of tail) out.push({ text: l.text, style: categoryStyle(p, l.category) });
  }

  return out;
}

export { AUTHOR_WIDTH };

/**
 * The directory picker.
 *
 * Three columns, the way a file manager does it: where you came from, where you
 * are, and what is inside the thing under the cursor — so you can tell a
 * project from an empty folder without stepping into it. Narrow terminals drop
 * columns from the left, because the one you are standing in is the one that
 * matters.
 */
export function BrowseScreen({
  columns,
  typed,
  known,
  cols,
  rows,
  error,
}: {
  columns: Columns;
  typed: string | undefined;
  /** Already registered, so adding it again would be a no-op worth saying. */
  known: (dir: string) => boolean;
  cols: number;
  rows: number;
  error: string | undefined;
}) {
  const p = usePalette();
  // Counted, not guessed. The error line and the path prompt are each an extra
  // row, and a body one row too tall makes ink drop the title instead of
  // complaining — which is how this was found, with the heading gone and
  // "esc back" stranded on the path line.
  const chrome =
    1 + // title
    1 + // current path
    2 + // the rules above and below the columns
    1 + // footer
    (error ? 1 : 0) +
    (typed === undefined ? 0 : 1);
  const height = Math.max(3, rows - chrome);
  const showParent = cols >= 90;
  const showPreview = cols >= 64;
  const gaps = (showParent ? 1 : 0) + (showPreview ? 1 : 0);
  const width = cols - 2 - gaps * 3;
  const hereWidth = showParent ? Math.floor(width * 0.4) : showPreview ? Math.floor(width * 0.55) : width;
  const parentWidth = showParent ? Math.floor(width * 0.25) : 0;
  const previewWidth = showPreview ? width - hereWidth - parentWidth : 0;

  const here = columns.here.length > 0 ? columns.here : undefined;
  // ASCII, deliberately. A column is padded to its exact width so the
  // highlight spans it, and a glyph the terminal draws two cells wide then
  // overflows by one and folds a blank row in under every marked entry.
  const marker = (e: Entry): string =>
    known(e.path) ? '*' : looksLikeProject(e.path) ? '+' : ' ';

  return (
    <Box flexDirection="column" width={cols} height={rows} paddingX={1}>
      <Box>
        <Text bold>add a project</Text>
        <Box flexGrow={1} />
        <Text color={p.muted}>esc back</Text>
      </Box>
      <Text color={p.accent}>{fit(columns.cwd, cols - 2)}</Text>
      <Text color={p.muted}>{'─'.repeat(Math.max(0, cols - 2))}</Text>

      <Box height={height}>
        {showParent && (
          <Column
            entries={columns.parent}
            cursor={columns.parentCursor}
            width={parentWidth}
            height={height}
            active={false}
            marker={() => ' '}
          />
        )}
        {showParent && <Gap height={height} />}
        <Column
          entries={columns.here}
          cursor={columns.cursor}
          width={hereWidth}
          height={height}
          active
          marker={marker}
          empty={here === undefined ? 'no subdirectories' : undefined}
        />
        {showPreview && <Gap height={height} />}
        {showPreview && (
          <Column
            entries={columns.preview}
            cursor={-1}
            width={previewWidth}
            height={height}
            active={false}
            marker={() => ' '}
            empty={columns.selected ? 'empty' : ''}
          />
        )}
      </Box>

      <Text color={p.muted}>{'─'.repeat(Math.max(0, cols - 2))}</Text>
      {error && <Text color={p.danger}>{fit(error, cols - 2)}</Text>}
      {typed === undefined ? (
        <Text>
          {fit(
            `⏎ add ${basenameish(columns.selected?.path ?? columns.cwd)} · ←→ up/in · ↑↓ move · / path · esc back` +
              '   (* on the list, + looks like a project)',
            cols - 2,
          )}
        </Text>
      ) : (
        <Box>
          <Text color={p.accent}>{'path> '}</Text>
          <Text>{fit(typed, cols - 10)}</Text>
          {typed.length === 0 && (
            <Text color={p.muted}>{fit(` ${columns.cwd}`, cols - 12)}</Text>
          )}
          <Text inverse> </Text>
        </Box>
      )}
      {typed !== undefined && <Text color={p.muted}>tab completes · ⏎ go there · esc back</Text>}
    </Box>
  );
}

function basenameish(dir: string): string {
  const parts = dir.split(/[\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? dir;
}

function Gap({ height }: { height: number }) {
  const p = usePalette();
  return (
    <Box flexDirection="column" width={3}>
      {Array.from({ length: height }, (_, i) => (
        <Text key={i} color={p.muted}>
          {' │ '}
        </Text>
      ))}
    </Box>
  );
}

function Column({
  entries,
  cursor,
  width,
  height,
  active,
  marker,
  empty,
}: {
  entries: readonly Entry[];
  cursor: number;
  width: number;
  height: number;
  active: boolean;
  marker: (e: Entry) => string;
  empty?: string;
}) {
  const p = usePalette();
  // Keep the cursor on screen without scrolling for its own sake.
  const start = Math.max(0, Math.min(entries.length - height, cursor - Math.floor(height / 2)));
  const shown = entries.slice(Math.max(0, start), Math.max(0, start) + height);
  if (entries.length === 0) {
    return (
      <Box flexDirection="column" width={width}>
        <Text color={p.muted}>{fit(empty ?? '', width)}</Text>
      </Box>
    );
  }
  return (
    <Box flexDirection="column" width={width}>
      {shown.map((e, i) => {
        const at = start + i === cursor;
        // The parent column marks where you came from without taking the
        // cursor's look: a file manager shows both at once, and only one of
        // them answers the arrows.
        const on = active && at;
        return (
          <Text
            key={e.path}
            inverse={on}
            bold={at}
            color={at && !active ? p.accent : e.isDir ? undefined : p.muted}
          >
            {fit(`${marker(e)}${e.isDir ? '' : ' '}${e.name}`, width - 1).padEnd(width - 1)}
          </Text>
        );
      })}
    </Box>
  );
}

/**
 * The plan composer.
 *
 * Two fields, and the arrows say which one you are in. It is reached by name
 * (`/new`) rather than by a chord, because a key that is not printed anywhere
 * is a key nobody finds.
 */
export function ComposeScreen({
  state,
  project,
  cols,
  rows,
}: {
  state: ComposeState;
  project: string;
  cols: number;
  rows: number;
}) {
  const p = usePalette();
  const width = cols - 2;
  const inner = width - 2;

  const before = state.request.value.slice(0, state.request.cursor);
  const after = state.request.value.slice(state.request.cursor);
  const lines = wrap(`${before}${CARET}${after}`, inner);
  // Everything else on this screen is a fixed row, so the box takes the rest.
  const boxHeight = Math.max(3, Math.min(lines.length + 2, rows - 9));

  return (
    <Box flexDirection="column" width={cols} height={rows} paddingX={1}>
      <Box>
        <Text bold>new plan</Text>
        <Text>{`  ${project}`}</Text>
        <Box flexGrow={1} />
        <Text color={p.muted}>esc cancel</Text>
      </Box>
      <Text color={p.muted}>{'─'.repeat(Math.max(0, width))}</Text>

      <Box>
        <Text color={state.field === 'model' ? p.accent : p.muted} bold={state.field === 'model'}>
          {`${state.field === 'model' ? '▸' : ' '} model    `}
        </Text>
        <Text color={state.model.length === 0 ? p.muted : undefined}>
          {`◂ ${composeModelLabel(state.model)} ▸`}
        </Text>
      </Box>
      <Box>
        <Text
          color={state.field === 'request' ? p.accent : p.muted}
          bold={state.field === 'request'}
        >
          {`${state.field === 'request' ? '▸' : ' '} request`}
        </Text>
      </Box>

      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={state.field === 'request' ? p.accent : p.muted}
        height={boxHeight}
        width={width}
      >
        {lines.map((l, i) => (
          <ComposeLine key={i} line={l} focused={state.field === 'request'} />
        ))}
      </Box>

      <Text color={p.muted}>
        {fit(
          'Starts a new conversation with the orchestrator, replacing the current one. To continue that one, just type at the prompt.',
          width,
        )}
      </Text>
      <Box flexGrow={1} />
      <Text>↑↓ field · ←→ move or pick · ctrl+j newline · ⏎ send · esc cancel</Text>
    </Box>
  );
}

function ComposeLine({ line, focused }: { line: string; focused: boolean }) {
  const at = line.indexOf(CARET);
  if (at === -1) return <Text>{line}</Text>;
  const after = line.slice(at + 1);
  return (
    <Text>
      {line.slice(0, at)}
      <Text inverse={focused}>{after.slice(0, 1) || ' '}</Text>
      {after.slice(1)}
    </Text>
  );
}

/**
 * The first-run screen.
 *
 * It says what it is writing and where, because a wizard that quietly changes
 * a machine is worse than no wizard — and every line of it has a
 * `pied config set --machine` equivalent, which the footer names.
 */
export function SetupScreen({
  state,
  defaultHome,
  cols,
  rows,
  error,
}: {
  state: SetupState;
  defaultHome: string;
  cols: number;
  rows: number;
  error: string | undefined;
}) {
  const p = usePalette();
  const width = cols - 2;
  const row = (field: SetupField, label: string, value: string, hint: string) => {
    const on = state.field === field;
    return (
      <Box key={field}>
        <Text color={on ? p.accent : p.muted} bold={on}>
          {`${on ? '▸' : ' '} ${label.padEnd(9)}`}
        </Text>
        {value.length > 0 ? <Text>{fit(value, width - 14)}</Text> : <Text color={p.muted}>{hint}</Text>}
        {on && field !== 'effort' && <Text inverse> </Text>}
      </Box>
    );
  };

  return (
    <Box flexDirection="column" width={cols} height={rows} paddingX={1}>
      <Box>
        <Text bold>pied — first run</Text>
        <Box flexGrow={1} />
        <Text color={p.muted}>esc skip</Text>
      </Box>
      <Text color={p.muted}>{'─'.repeat(Math.max(0, width))}</Text>
      <Text>Three answers, all of them changeable later.</Text>
      <Text> </Text>

      {homeIsFixed() ? (
        <Box>
          <Text color={p.muted}>{'  home     '}</Text>
          <Text>{fit(defaultHome, width - 14)}</Text>
        </Box>
      ) : (
        row('home', 'home', state.home, defaultHome)
      )}
      <Text color={p.muted}>
        {fit(
          homeIsFixed()
            ? '   fixed by PIED_HOME in this shell, so it is not asked here'
            : '   where Pied keeps its state, the registry and the token',
          width,
        )}
      </Text>
      <Box>
        <Text color={state.field === 'model' ? p.accent : p.muted} bold={state.field === 'model'}>
          {`${state.field === 'model' ? '▸' : ' '} ${'model'.padEnd(9)}`}
        </Text>
        <Text color={state.model.length === 0 ? p.muted : undefined}>
          {`◂ ${modelLabel(state)} ▸`}
        </Text>
      </Box>
      <Text color={p.muted}>{fit('   used by every project that does not name its own', width)}</Text>
      <Box>
        <Text color={state.field === 'effort' ? p.accent : p.muted} bold={state.field === 'effort'}>
          {`${state.field === 'effort' ? '▸' : ' '} ${'effort'.padEnd(9)}`}
        </Text>
        <Text color={state.effort.length === 0 ? p.muted : undefined}>
          {`◂ ${effortLabel(state.effort)} ▸`}
        </Text>
      </Box>
      <Text color={p.muted}>{fit('   how hard it thinks; claude takes low … max', width)}</Text>

      <Box flexGrow={1} />
      {error && <Text color={p.danger}>{fit(error, width)}</Text>}
      <Text color={p.muted}>
        {fit('The same three are `pied config set --machine <key> <value>`.', width)}
      </Text>
      <Text>↑↓ field · ←→ pick · ⏎ save · esc skip</Text>
    </Box>
  );
}
