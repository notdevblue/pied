import { useEffect, useState } from 'react';
import type { DoctorReport } from '@pied/plugin-api';
import type {
  AgentSnapshot,
  Author,
  CommandResults,
  DomainEvent,
  Gate,
  NoteEntry,
  SaidEntry,
  StoredEvent,
  Summary,
} from '@pied/shared';
import {
  PARKABLE,
  STATE_LOOK,
  agentLabel,
  agentSummary,
  authorLabel,
  renderEvent,
  renderStaleBasis,
} from '@pied/shared';

export type PluginRow = CommandResults['plugin.list']['plugins'][number];

/**
 * How much of one agent's transcript the panel draws.
 *
 * A busy agent already reaches 300+ events, and the tail is what explains where
 * it is. The count says what was left out, because a log that quietly starts in
 * the middle looks like one that begins there.
 */
const MAX_TRANSCRIPT = 200;

/** Long enough to run past any window; the rule clips whatever is left over. */
const DASHES = '─'.repeat(400);

/**
 * What each gate needs answered.
 *
 * One object rather than eight props: every card here is a decision that only a
 * person may make, and grouping them keeps that list short enough to read.
 */
export interface Decisions {
  answer: (agentId: string, requestId: string, text: string) => void;
  respondTool: (agentId: string, requestId: string, decision: 'approve' | 'deny') => void;
  approvePlan: (planId: string) => void;
  rejectPlan: (planId: string) => void;
  approvePublish: (agentId: string) => void;
  /** Sync onto what has landed since and run the check again. Not a decision — a cost. */
  rebase: (agentId: string) => void;
  discard: (agentId: string) => void;
  resolveApproval: (approvalId: string, decision: 'approve' | 'deny') => void;
  showDiff: (agentId: string) => void;
}

/**
 * The horizon: the same `─` the terminal rules with, carrying an evening sky.
 *
 * Sea when nothing is waiting, sunset when something is — the one question this
 * page exists to answer, legible before a word is read. The header says it in
 * words too; a line of colour cannot be the only place it lives.
 */
export function Horizon({ waiting, connected }: { waiting: number; connected: boolean }) {
  return (
    <div
      className={`rule horizon${!connected ? ' down' : waiting > 0 ? ' waiting' : ''}`}
      aria-hidden
    >
      {DASHES}
    </div>
  );
}

/** `── needs you · 2 ──────────────` */
export function Section({ label }: { label: string }) {
  return (
    <p className="section">
      <span className="lead" aria-hidden>
        ──
      </span>
      <span>{label}</span>
      <span className="fill" aria-hidden>
        {DASHES}
      </span>
    </p>
  );
}

export function Counts({ summary, connected }: { summary: Summary; connected: boolean }) {
  if (!connected) return <span className="counts">not connected to the daemon</span>;
  return (
    <span className="counts">
      {summary.running} running
      {summary.queued > 0 && (
        <>
          {' · '}
          <span className="queued">{summary.queued} queued</span>
        </>
      )}
      {summary.waiting > 0 && (
        <>
          {' · '}
          <span className="waiting">{summary.waiting} waiting on you</span>
        </>
      )}
    </span>
  );
}

function Who({ author }: { author: Author }) {
  return <span className={`who ${author.kind}`}>{authorLabel(author)}</span>;
}

/**
 * Bold and code spans, and nothing else.
 *
 * Models answer in markdown, so leaving it raw put `**like this**` on screen in
 * the middle of a sentence somebody was reading. A parser is a dependency and a
 * sanitising problem for two syntaxes; this handles the two that actually turn up
 * and leaves every other character exactly as it was — no links, no images, no
 * HTML, so there is nothing here to inject through.
 */
const INLINE = /\*\*([^*\n]+)\*\*|`([^`\n]+)`/g;

function inline(text: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let at = 0;
  let key = 0;
  for (const m of text.matchAll(INLINE)) {
    const start = m.index ?? 0;
    if (start > at) out.push(text.slice(at, start));
    out.push(
      m[1] !== undefined ? (
        <strong key={key++}>{m[1]}</strong>
      ) : (
        <code key={key++}>{m[2]}</code>
      ),
    );
    at = start + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/**
 * The conversation.
 *
 * Only what a person would have said out loud reaches this: a request, a reply,
 * a proposal, a refusal, a publish. Tool calls and thinking stay behind the
 * agent panel, which is what keeps four agents at once legible.
 */
export function Feed({ entries }: { entries: readonly (SaidEntry | NoteEntry)[] }) {
  if (entries.length === 0) return <Empty />;
  return (
    <>
      {entries.map((e) =>
        e.kind === 'said' ? (
          <div className="say" key={e.key}>
            <Who author={e.author} />
            <p className="what">{inline(e.text)}</p>
          </div>
        ) : (
          <div className={`say note ${e.tone}`} key={e.key}>
            <Who author={e.author} />
            <p className="what">{e.text}</p>
          </div>
        ),
      )}
    </>
  );
}

function Empty() {
  return (
    <div className="empty">
      <p>Nothing has happened in this project yet.</p>
      <p>
        Say what needs doing below. The orchestrator reads this project read-only and answers;
        every message continues the same conversation, and it proposes a plan when you agree on
        one.
      </p>
      <p>This page and the CLI drive the same daemon — start work in either and it shows up in both.</p>
    </div>
  );
}

export function GateCard({ gate, decide }: { gate: Gate; decide: Decisions }) {
  switch (gate.kind) {
    case 'question':
      return <QuestionCard gate={gate} decide={decide} />;
    case 'permission':
      return (
        <section className="gate">
          <Who author={gate.author} />
          <p className="headline">? {gate.detail}</p>
          <p className="fine">
            The one tool that can reach outside the workspace, so whoever answers is the boundary.
          </p>
          <div className="row keys">
            <button
              className="decide"
              onClick={() => decide.respondTool(gate.agentId, gate.requestId, 'approve')}
            >
              allow
            </button>
            <button onClick={() => decide.respondTool(gate.agentId, gate.requestId, 'deny')}>
              deny
            </button>
          </div>
        </section>
      );
    case 'plan':
      return (
        <section className="gate">
          <Who author={gate.author} />
          <p className="headline">
            {gate.tasks.length} task{gate.tasks.length === 1 ? '' : 's'} proposed
          </p>
          <ul className="lines">
            {gate.tasks.map((t) => (
              <li key={t.taskId}>
                {t.title} <span className="dim">[{t.provider}]</span>
              </li>
            ))}
          </ul>
          <p className="fine">Each one leases a workspace and spends tokens. Nothing has started.</p>
          <div className="row keys">
            <button className="decide" onClick={() => decide.approvePlan(gate.planId)}>
              approve &amp; dispatch
            </button>
            <button onClick={() => decide.rejectPlan(gate.planId)}>reject</button>
          </div>
        </section>
      );
    case 'publish':
      return (
        <section className="gate">
          <Who author={gate.author} />
          <p className="headline">
            ready to publish — {gate.files.length} file{gate.files.length === 1 ? '' : 's'}
          </p>
          {/* Approving is the one irreversible thing on this page. "the project's
              own build passes" and "nobody ever tried" must not look the same at
              the moment it is clicked. */}
          <p
            className={`verdict ${
              gate.validation === undefined ? 'unknown' : gate.validation.ok ? 'ok' : 'bad'
            }`}
          >
            {gate.validation === undefined
              ? 'unverified — this task named no check to run'
              : gate.validation.ok
                ? `verified — ${gate.validation.command} passed`
                : `DID NOT PASS — ${gate.validation.command}`}
          </p>
          {/* Which tree that verdict was true on. Directly under it, because it is a
              qualifier on it and not a separate finding. */}
          {gate.staleBasis && <p className="verdict unknown">{renderStaleBasis(gate.staleBasis)}</p>}
          {gate.findings.length > 0 && (
            <ul className="lines bad">
              {gate.findings.map((f, i) => (
                <li key={i}>{f}</li>
              ))}
            </ul>
          )}
          <ul className="lines">
            {gate.files.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
          <p className="fine">
            Nothing has been pushed. The agent was blocked from publishing on its own; this is the
            only way the change leaves your machine.
          </p>
          <div className="row keys">
            <button onClick={() => decide.showDiff(gate.agentId)}>view diff</button>
            {gate.staleBasis && (
              <button className="plain" onClick={() => decide.rebase(gate.agentId)}>
                sync and re-check
              </button>
            )}
            <button className="plain" onClick={() => decide.discard(gate.agentId)}>
              discard
            </button>
            <button className="irreversible" onClick={() => decide.approvePublish(gate.agentId)}>
              approve publish
            </button>
          </div>
        </section>
      );
    case 'outbound':
      return (
        <section className="gate">
          <Who author={gate.author} />
          <p className="headline">{gate.title}</p>
          <p>{gate.detail}</p>
          {gate.outboundTo !== undefined && (
            <p className="fine">
              This sends to {gate.outboundTo}. Nothing has been sent yet.
            </p>
          )}
          <div className="row keys">
            <button
              className="irreversible"
              onClick={() => decide.resolveApproval(gate.approvalId, 'approve')}
            >
              allow &amp; send
            </button>
            <button onClick={() => decide.resolveApproval(gate.approvalId, 'deny')}>deny</button>
          </div>
        </section>
      );
  }
}

function QuestionCard({ gate, decide }: { gate: Gate & { kind: 'question' }; decide: Decisions }) {
  const [text, setText] = useState('');
  return (
    <section className="gate">
      <Who author={gate.author} />
      <p className="headline">? {gate.text}</p>
      {gate.options.length > 0 && (
        <div className="row keys">
          {gate.options.map((o) => (
            <button key={o} onClick={() => decide.answer(gate.agentId, gate.requestId, o)}>
              {o}
            </button>
          ))}
        </div>
      )}
      <form
        className="row keys"
        onSubmit={(e) => {
          e.preventDefault();
          const t = text.trim();
          if (t.length === 0) return;
          decide.answer(gate.agentId, gate.requestId, t);
          setText('');
        }}
      >
        <input
          value={text}
          placeholder="your answer"
          onChange={(e) => setText(e.target.value)}
          style={{
            flex: 1,
            background: 'none',
            border: 0,
            padding: 0,
            font: 'inherit',
            color: 'inherit',
            minWidth: '20ch',
          }}
        />
        <button className="decide" type="submit">
          answer
        </button>
      </form>
    </section>
  );
}

/**
 * Where a message goes.
 *
 * Never disabled while the orchestrator works. Being unable to type until it
 * finished is what made every message open its own session; a person with more
 * to say has to be able to say it, and the core decides whether that is a new
 * turn or a message queued behind this one.
 */
export function Composer({ busy, onSend }: { busy: boolean; onSend: (text: string) => void }) {
  const [text, setText] = useState('');
  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        const t = text.trim();
        if (t.length === 0) return;
        onSend(t);
        setText('');
      }}
    >
      <span className="prompt" aria-hidden>
        &gt;
      </span>
      <input
        value={text}
        placeholder={
          busy
            ? 'it is working — anything you say now is handed over when the turn ends'
            : 'what needs doing? every message continues the same conversation'
        }
        onChange={(e) => setText(e.target.value)}
        aria-label="say something to the orchestrator"
      />
    </form>
  );
}

/** The key hints, along the bottom, exactly like the other surface. */
export function Hints({ children }: { children: React.ReactNode }) {
  return <p className="hints">{children}</p>;
}

function Glyph({ state }: { state: AgentSnapshot['state'] }) {
  const look = STATE_LOOK[state];
  return (
    <span className={`glyph ${look.tone}`} aria-hidden>
      {look.glyph}
    </span>
  );
}

/**
 * Everything the conversation deliberately leaves out.
 *
 * Two panes, like the terminal's agent list: which agents exist on the left, what
 * the highlighted one is doing on the right. A list of names and states answers
 * "which agents exist" and nothing about what any of them is doing, and the
 * second question is the one you open this for.
 */
export function AgentsPanel({
  agents,
  events,
  selected,
  onSelect,
  onClose,
  onPark,
  onResume,
  onDiscard,
  onDiff,
}: {
  agents: readonly AgentSnapshot[];
  events: readonly StoredEvent<DomainEvent>[];
  selected: string | undefined;
  onSelect: (agentId: string) => void;
  onClose: () => void;
  onPark: (agentId: string) => void;
  onResume: (agentId: string) => void;
  onDiscard: (agentId: string) => void;
  onDiff: (agentId: string) => void;
}) {
  const agent = agents.find((a) => a.agentId === selected) ?? agents[0];
  const mine = agent
    ? events.filter((e) => 'agentId' in e.event && e.event.agentId === agent.agentId)
    : [];

  return (
    <Overlay
      title="agents"
      onClose={onClose}
      hints={
        <>
          <b>click</b> a row to read it · <b>esc</b> back to the conversation
        </>
      }
    >
      {agents.length === 0 ? (
        <p className="muted">No agents in this project yet.</p>
      ) : (
        <div className="panes">
          <div className="list">
            {agents.map((a) => {
              const waiting = a.pending.length + (a.state === 'AWAITING_APPROVAL' ? 1 : 0);
              const on = a.agentId === agent?.agentId;
              return (
                <button
                  key={a.agentId}
                  className="pick"
                  aria-current={on}
                  // Spelled out rather than left to be assembled from the spans:
                  // the state is a glyph and the count is a bare number, so read
                  // aloud the row would otherwise be a title and nothing about
                  // why it is worth looking at.
                  aria-label={`${agentLabel(a.spec)} — ${a.state}${
                    waiting > 0 ? `, ${waiting} waiting on you` : ''
                  }`}
                  onClick={() => onSelect(a.agentId)}
                >
                  <span className="cursor" aria-hidden>
                    {on ? '▸' : ' '}
                  </span>
                  <Glyph state={a.state} />
                  {a.kind === 'orchestrator' && <span className="kind">plan</span>}
                  <span className="name">{agentLabel(a.spec)}</span>
                  {waiting > 0 && <span className="count">{waiting}</span>}
                </button>
              );
            })}
          </div>

          {agent && (
            <div className="detail">
              <h2>{agentLabel(agent.spec)}</h2>
              <p className="meta">
                {[agent.state, agent.spec.provider, agent.spec.model].filter(Boolean).join(' · ')}
              </p>
              <p className="doing">{agentSummary(mine, agent)}</p>

              {agent.queued.length > 0 && (
                <>
                  <p className="eyebrow">waiting to be handed over</p>
                  <ul className="lines">
                    {agent.queued.map((m) => (
                      <li key={m.messageId}>{m.text}</li>
                    ))}
                  </ul>
                </>
              )}

              {agent.kind === 'worker' && (
                <p
                  className={`verdict ${
                    agent.validation === undefined ? 'unknown' : agent.validation.ok ? 'ok' : 'bad'
                  }`}
                >
                  {agent.validation === undefined
                    ? agent.spec.validateCommand === undefined
                      ? 'unverified — this task named no check to run'
                      : `not checked yet — ${agent.spec.validateCommand}`
                    : agent.validation.ok
                      ? `verified — ${agent.validation.command} passed`
                      : `DID NOT PASS — ${agent.validation.command}`}
                </p>
              )}

              {agent.staleBasis && (
                <p className="verdict unknown">{renderStaleBasis(agent.staleBasis)}</p>
              )}

              {agent.changedFiles.length > 0 && (
                <>
                  <p className="eyebrow">
                    {agent.changedFiles.length} file{agent.changedFiles.length === 1 ? '' : 's'}{' '}
                    changed
                  </p>
                  <ul className="lines">
                    {agent.changedFiles.map((f) => (
                      <li key={f}>{f}</li>
                    ))}
                  </ul>
                </>
              )}

              {agent.review !== undefined && (
                <>
                  <p className="eyebrow">reviewer</p>
                  <p className="muted">{agent.review.summary}</p>
                  {agent.review.findings.length > 0 && (
                    <ul className="lines bad">
                      {agent.review.findings.map((f, i) => (
                        <li key={i}>{f.file ? `${f.file}: ${f.detail}` : f.detail}</li>
                      ))}
                    </ul>
                  )}
                </>
              )}

              {agent.state === 'ORPHANED' && (
                <p className="muted">
                  This agent lost its session when the daemon restarted, and its provider cannot
                  resume. Its workspace is still held, so nothing is lost — read the diff, then
                  discard it or start a fresh agent on the same task.
                </p>
              )}

              <div className="row keys">
                {/* Park and resume are here because the browser and the terminal
                    drive one daemon: parking in one and being unable to pick it
                    back up in the other makes an observer a different product. */}
                {PARKABLE.includes(agent.state) && (
                  <button onClick={() => onPark(agent.agentId)}>park</button>
                )}
                {agent.state === 'PARKED' && (
                  <button onClick={() => onResume(agent.agentId)}>resume</button>
                )}
                {agent.changedFiles.length > 0 && (
                  <button onClick={() => onDiff(agent.agentId)}>view diff</button>
                )}
                {agent.state !== 'PUBLISHED' && agent.state !== 'DISCARDED' && (
                  <button className="plain" onClick={() => onDiscard(agent.agentId)}>
                    discard
                  </button>
                )}
              </div>

              <p className="eyebrow">
                transcript
                {mine.length > MAX_TRANSCRIPT && (
                  <span className="muted">
                    {' '}
                    · last {MAX_TRANSCRIPT} of {mine.length}
                  </span>
                )}
              </p>
              <div className="log">
                {mine.slice(-MAX_TRANSCRIPT).map((stored) => {
                  const line = renderEvent(stored);
                  if (!line) return null;
                  // The category is semantic; this file's mapping of it to a class
                  // name is this surface's business, not @pied/shared's.
                  return (
                    <div key={stored.seq} className={`line ${line.category}`}>
                      {line.text}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </Overlay>
  );
}

function Overlay({
  title,
  children,
  onClose,
  actions,
  hints,
}: {
  title: string;
  children: React.ReactNode;
  onClose: () => void;
  actions?: React.ReactNode;
  hints?: React.ReactNode;
}) {
  // Escape closes it, because a screen that only leaves by clicking a specific
  // word is a screen somebody gets stuck in.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="overlay" role="dialog" aria-modal aria-label={title}>
      <div className="panel">
        <header>
          <h1>{title}</h1>
          <span className="spacer" />
          {actions}
          <button className="link" onClick={onClose}>
            esc back
          </button>
        </header>
        <div className="rule" aria-hidden>
          {DASHES}
        </div>
        {children}
        {hints !== undefined && <Hints>{hints}</Hints>}
      </div>
    </div>
  );
}

/**
 * Plugins and diagnostics.
 *
 * Same data as `pied plugin list` and `pied doctor`. The CLI is the primary
 * surface for both, so each section names the command that produced it rather
 * than inventing its own vocabulary.
 */
export function SystemPanel({
  plugins,
  doctor,
  onRefresh,
  onClose,
}: {
  plugins: PluginRow[] | undefined;
  doctor: DoctorReport | undefined;
  onRefresh: () => void;
  onClose: () => void;
}) {
  return (
    <Overlay
      title="system"
      onClose={onClose}
      actions={
        <button className="link" onClick={onRefresh}>
          refresh
        </button>
      }
    >
      <div className="detail" style={{ overflowY: 'auto', paddingLeft: 0, borderLeft: 0 }}>
        <p className="eyebrow">plugins · pied plugin list</p>
        {plugins === undefined ? (
          <p className="muted">loading…</p>
        ) : (
          <ul className="checks">
            {plugins.map((p) => (
              <li key={p.id} className={p.status === 'loaded' ? '' : 'bad'}>
                <span className="tag">{p.status === 'loaded' ? 'ok  ' : 'fail'}</span> {p.id}{' '}
                <span className="muted">
                  ({p.kind}) {p.displayName}
                </span>
                {p.reason && <div className="why">{p.reason}</div>}
              </li>
            ))}
          </ul>
        )}

        <p className="eyebrow">doctor · pied doctor</p>
        {doctor === undefined ? (
          <p className="muted">loading…</p>
        ) : (
          <ul className="checks">
            {doctor.checks.map((c) => (
              <li
                key={c.id}
                className={c.status === 'fail' ? 'bad' : c.status === 'warn' ? 'warn' : ''}
              >
                <span className="tag">{c.status.padEnd(4)}</span> {c.id}
                <div className="why">{c.detail}</div>
                {c.fix && (
                  <div className="why">
                    <code>{c.fix.command}</code>
                    {!c.fix.automatable && (
                      // Saying so matters: this is the boundary of what an AI may
                      // run on someone's behalf.
                      <span> — run this yourself{c.fix.reason ? `: ${c.fix.reason}` : ''}</span>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Overlay>
  );
}

export function DiffView({ diff, onClose }: { diff: string; onClose: () => void }) {
  return (
    <Overlay title="diff" onClose={onClose}>
      <pre className="diff">
        {diff.split('\n').map((l, i) => (
          <span
            key={i}
            className={
              l.startsWith('+') && !l.startsWith('+++')
                ? 'add'
                : l.startsWith('-') && !l.startsWith('---')
                  ? 'del'
                  : l.startsWith('@@')
                    ? 'hunk'
                    : ''
            }
          >
            {l}
            {'\n'}
          </span>
        ))}
      </pre>
    </Overlay>
  );
}
