import { useEffect, useMemo, useRef, useState } from 'react';
import type { DoctorReport } from '@pied/plugin-api';
import { buildFeed, gates, history, summaryOf } from '@pied/shared';
import {
  AgentsPanel,
  Composer,
  Counts,
  DiffView,
  Feed,
  GateCard,
  Hints,
  Horizon,
  Section,
  SystemPanel,
  type Decisions,
  type PluginRow,
} from './components.js';
import { useDaemon } from './daemon.js';

/**
 * One project, as a conversation.
 *
 * This page and the terminal render the same model — `buildFeed` in
 * `@pied/shared` — because the alternative is what this replaced: the browser had
 * a rail of tabs and a log per agent, which answered "what is the state of
 * everything" and nothing about what to do next. Four agents at once stay legible
 * only if most of what they do goes unsaid, and the drill-in is where the rest is.
 *
 * The gates sit under their own rule and do not scroll. Inline, the one thing
 * that needed a decision looked exactly like everything the agents happened to
 * say, and left the screen as they said more.
 */
/**
 * How much conversation the page keeps on screen.
 *
 * Enough that scrolling back covers a working session, small enough that the DOM
 * does not grow without limit. `pied events` is the whole record; this is a view.
 */
const MAX_LINES = 220;

export default function App() {
  const { connected, error, snapshot, events, execute } = useDaemon();
  const [diff, setDiff] = useState<string | undefined>(undefined);
  const [actionError, setActionError] = useState<string | undefined>(undefined);
  const [agentsOpen, setAgentsOpen] = useState(false);
  const [systemOpen, setSystemOpen] = useState(false);
  const [inspecting, setInspecting] = useState<string | undefined>(undefined);
  const [plugins, setPlugins] = useState<PluginRow[] | undefined>(undefined);
  const [doctor, setDoctor] = useState<DoctorReport | undefined>(undefined);

  const feed = useMemo(() => buildFeed(snapshot, events), [snapshot, events]);
  const all = useMemo(() => history(feed), [feed]);
  // The tail, not the lot. A project's log only grows — this one was already at
  // 650 lines of conversation after a fortnight — and every one of them in the
  // DOM is a page that gets slower every day it is used. Said out loud rather
  // than truncated quietly: a feed that silently drops its own beginning reads
  // as one that never had it.
  const conversation = useMemo(() => all.slice(-MAX_LINES), [all]);
  const earlier = all.length - conversation.length;
  const open = useMemo(() => gates(feed), [feed]);
  const summary = useMemo(() => summaryOf(snapshot), [snapshot]);

  // Follow the tail, the way a chat does. Only when already near it, so reading
  // back through a long run is not yanked away by an agent saying something.
  const tail = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = tail.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
    if (near) el.scrollTop = el.scrollHeight;
  }, [conversation.length]);

  const run = (fn: () => Promise<unknown>) => {
    setActionError(undefined);
    void fn().catch((err: unknown) =>
      setActionError(err instanceof Error ? err.message : String(err)),
    );
  };

  const openDiff = (agentId: string): void =>
    run(async () => {
      const r = await execute({ type: 'query.diff', agentId });
      setDiff(r.diff);
    });

  const decide: Decisions = {
    answer: (agentId, requestId, text) =>
      run(() => execute({ type: 'agent.answer', agentId, requestId, text })),
    respondTool: (agentId, requestId, decision) =>
      run(() => execute({ type: 'agent.respondTool', agentId, requestId, decision })),
    approvePlan: (planId) => run(() => execute({ type: 'plan.approve', planId })),
    rejectPlan: (planId) => run(() => execute({ type: 'plan.reject', planId })),
    approvePublish: (agentId) => run(() => execute({ type: 'publish.approve', agentId })),
    rebase: (agentId) => run(() => execute({ type: 'agent.rebase', agentId })),
    discard: (agentId) => run(() => execute({ type: 'agent.discard', agentId })),
    resolveApproval: (approvalId, decision) =>
      run(() => execute({ type: 'approval.resolve', approvalId, decision })),
    showDiff: openDiff,
  };

  const loadSystem = (): void => {
    setPlugins(undefined);
    setDoctor(undefined);
    run(async () => {
      const [p, d] = await Promise.all([
        execute({ type: 'plugin.list' }),
        execute({ type: 'doctor.run' }),
      ]);
      setPlugins([...p.plugins]);
      setDoctor(d);
    });
  };

  const failingPlugins = (plugins ?? []).filter((p) => p.status === 'failed').length;
  const busy = snapshot.agents.some((a) => a.kind === 'orchestrator' && a.state === 'RUNNING');

  return (
    <div className="app">
      <header className="top">
        <h1 className="wordmark">pied</h1>
        <Counts summary={summary} connected={connected} />
        <span className="spacer" />
        <button
          className="link"
          aria-pressed={agentsOpen}
          onClick={() => setAgentsOpen(true)}
        >
          agents{snapshot.agents.length > 0 ? ` (${snapshot.agents.length})` : ''}
        </button>
        <button
          className="link"
          aria-pressed={systemOpen}
          onClick={() => {
            setSystemOpen(true);
            loadSystem();
          }}
        >
          system{failingPlugins > 0 ? ` (${failingPlugins})` : ''}
        </button>
      </header>

      {/* The one question this page exists to answer, before a word is read. */}
      <Horizon waiting={summary.waiting} connected={connected} />

      {error && <div className="banner">{error}</div>}
      {actionError && <div className="banner">{actionError}</div>}

      <div className="feed" ref={tail}>
        {earlier > 0 && (
          <p className="elided">
            {earlier} earlier line{earlier === 1 ? '' : 's'} — the whole record is{' '}
            <code>pied events</code>
          </p>
        )}
        <Feed entries={conversation} />
      </div>

      {open.length > 0 && (
        <>
          <Section label={`needs you${open.length > 1 ? ` · ${open.length}` : ''}`} />
          <div className="gates">
            {open.map((g) => (
              <GateCard key={g.key} gate={g} decide={decide} />
            ))}
          </div>
        </>
      )}

      <div className="rule" aria-hidden>
        {'─'.repeat(400)}
      </div>

      <Composer
        busy={busy}
        onSend={(request) => run(() => execute({ type: 'plan.request', request }))}
      />

      {/* The keys, along the bottom, the way the terminal prints them — and kept
          to one line that fits, since a hint truncated to `thi…` is worse than a
          shorter one. Nothing is offered here that is not on screen when it works. */}
      <Hints>
        <b>⏎</b> send ·{' '}
        {open.length > 0 ? (
          <>
            click a <b>[bracketed]</b> word to decide
          </>
        ) : (
          <>
            <b>agents</b> for tool calls and transcripts
          </>
        )}
      </Hints>

      {agentsOpen && (
        <AgentsPanel
          agents={snapshot.agents}
          events={events}
          selected={inspecting}
          onSelect={setInspecting}
          onClose={() => setAgentsOpen(false)}
          onPark={(agentId) => run(() => execute({ type: 'agent.park', agentId }))}
          onResume={(agentId) => run(() => execute({ type: 'agent.resume', agentId }))}
          onDiscard={(agentId) => run(() => execute({ type: 'agent.discard', agentId }))}
          onDiff={openDiff}
        />
      )}

      {diff !== undefined && <DiffView diff={diff} onClose={() => setDiff(undefined)} />}

      {systemOpen && (
        <SystemPanel
          plugins={plugins}
          doctor={doctor}
          onRefresh={loadSystem}
          onClose={() => setSystemOpen(false)}
        />
      )}
    </div>
  );
}
