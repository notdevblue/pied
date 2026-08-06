import { useState } from 'react';
import type { DoctorReport } from '@pied/plugin-api';
import type { AgentSnapshot, CommandResults, DomainEvent, StoredEvent } from '@pied/shared';
import { PARKABLE, agentLabel, renderEvent } from '@pied/shared';

export type PluginRow = CommandResults['plugin.list']['plugins'][number];

export function PlanBox({
  onRequest,
  busy,
}: {
  onRequest: (request: string) => void;
  busy: boolean;
}) {
  const [text, setText] = useState('');
  return (
    <form
      className="plan-box"
      onSubmit={(e) => {
        e.preventDefault();
        const t = text.trim();
        if (t.length === 0) return;
        onRequest(t);
        setText('');
      }}
    >
      <input
        value={text}
        placeholder={
          busy
            ? 'it is working — anything you say now is handed over when the turn ends'
            : 'what needs doing? every message continues the same conversation'
        }
        onChange={(e) => setText(e.target.value)}
      />
      {/* Never disabled. Being unable to type while it works is the thing that
          made every message a new session in the first place: a person who has
          more to say has to be able to say it, and the core decides whether that
          is a new turn or a message queued behind this one. */}
      <button className="primary" type="submit">
        {busy ? 'queue' : 'send'}
      </button>
    </form>
  );
}

export function TabBar({
  agents,
  active,
  onSelect,
  pendingCount,
}: {
  agents: readonly AgentSnapshot[];
  active: string | undefined;
  onSelect: (id: string) => void;
  pendingCount: (a: AgentSnapshot) => number;
}) {
  return (
    <nav className="tabs">
      {agents.length === 0 && <span className="muted">no agents yet</span>}
      {agents.map((a) => {
        const waiting = pendingCount(a);
        return (
          <button
            key={a.agentId}
            className={`tab${a.agentId === active ? ' active' : ''}`}
            onClick={() => onSelect(a.agentId)}
          >
            <span className={`dot state-${a.state}`} aria-hidden />
            {a.kind === 'orchestrator' && <span className="kind">plan</span>}
            <span className="tab-title">{agentLabel(a.spec)}</span>
            {/* A waiting question is the one thing a user must not scroll to find. */}
            {waiting > 0 && <span className="badge">{waiting}</span>}
          </button>
        );
      })}
    </nav>
  );
}

export function AgentTab({
  agent,
  events,
  onAnswer,
  onRespondTool,
  onApprove,
  onDiff,
  onDiscard,
  onPark,
  onResume,
}: {
  agent: AgentSnapshot;
  events: readonly StoredEvent<DomainEvent>[];
  onAnswer: (requestId: string, text: string) => void;
  onRespondTool: (requestId: string, decision: 'approve' | 'deny') => void;
  onApprove: () => void;
  onDiff: () => void;
  onDiscard: () => void;
  onPark: () => void;
  onResume: () => void;
}) {
  return (
    <section className="agent">
      <header className="agent-head">
        <div>
          <h2>{agentLabel(agent.spec)}</h2>
          <p className="muted">
            {agent.state} · {agent.spec.provider}
            {agent.spec.model ? ` · ${agent.spec.model}` : ''}
          </p>
        </div>
        <div className="agent-actions">
          {/* Park and resume are here because the browser and the TUI are the
              same daemon: parking in one and being unable to pick it back up in
              the other would make the observer a different product. */}
          {PARKABLE.includes(agent.state) && (
            <button className="ghost" onClick={onPark}>
              park
            </button>
          )}
          {agent.state === 'PARKED' && (
            <button className="ghost" onClick={onResume}>
              resume
            </button>
          )}
          {agent.state !== 'PUBLISHED' && agent.state !== 'DISCARDED' && (
            <button className="ghost" onClick={onDiscard}>
              discard
            </button>
          )}
        </div>
      </header>

      {agent.kind === 'orchestrator' && agent.state === 'IDLE' && (
        <div className="notice">
          Waiting for you. Any proposal it made is at the top of the page, and nothing runs until
          you approve it — say something else here and it carries on from where you left off.
        </div>
      )}

      {agent.kind === 'orchestrator' && agent.state === 'COMPLETED' && (
        <div className="notice ok">
          This conversation is finished. Any proposal it made is at the top of the page — nothing
          runs until you approve it.
        </div>
      )}

      {/* Said but not read yet. Without this a message typed while the agent was
          working looks exactly like one that was ignored. */}
      {agent.queued.length > 0 && (
        <div className="notice">
          {agent.queued.length === 1
            ? 'One message is waiting to be handed over when the current turn ends:'
            : `${agent.queued.length} messages are waiting to be handed over when the current turn ends:`}
          <ul>
            {agent.queued.map((m) => (
              <li key={m.messageId}>{m.text}</li>
            ))}
          </ul>
        </div>
      )}

      {agent.kind === 'worker' && agent.state === 'COMPLETED' && (
        <div className="notice">
          Finished without changing any files, so there is nothing to publish.
        </div>
      )}

      {agent.state === 'ORPHANED' && (
        <div className="notice">
          This agent lost its session when the daemon restarted, and its provider cannot resume.
          Its workspace is still held, so nothing is lost — review the diff, then discard it or
          start a fresh agent on the same task.
        </div>
      )}

      {agent.pending.map((p) => (
        <PendingRequest
          key={p.requestId}
          request={p}
          onAnswer={(text) => onAnswer(p.requestId, text)}
          onRespondTool={(d) => onRespondTool(p.requestId, d)}
        />
      ))}

      {agent.state === 'AWAITING_APPROVAL' && (
        <ApprovalPanel agent={agent} onApprove={onApprove} onDiff={onDiff} />
      )}

      <div className="log">
        {events.map((stored) => {
          const line = renderEvent(stored);
          if (!line) return null;
          // The category is semantic; the CSS class name happening to match it
          // is this surface's mapping, not something @pied/shared decides.
          return (
            <div key={stored.seq} className={`line ${line.category}`}>
              {line.text}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function PendingRequest({
  request,
  onAnswer,
  onRespondTool,
}: {
  request: AgentSnapshot['pending'][number];
  onAnswer: (text: string) => void;
  onRespondTool: (decision: 'approve' | 'deny') => void;
}) {
  const [text, setText] = useState('');

  if (request.kind === 'approve') {
    return (
      <div className="prompt">
        <p className="prompt-q">Permission requested</p>
        <pre className="prompt-detail">{request.text}</pre>
        <div className="row">
          <button onClick={() => onRespondTool('approve')}>allow</button>
          <button className="ghost" onClick={() => onRespondTool('deny')}>
            deny
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="prompt">
      <p className="prompt-q">{request.text}</p>
      {request.options && request.options.length > 0 && (
        <div className="row">
          {request.options.map((o) => (
            <button key={o} onClick={() => onAnswer(o)}>
              {o}
            </button>
          ))}
        </div>
      )}
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim().length === 0) return;
          onAnswer(text.trim());
          setText('');
        }}
      >
        <input
          autoFocus
          value={text}
          placeholder="your answer"
          onChange={(e) => setText(e.target.value)}
        />
        <button type="submit">send</button>
      </form>
    </div>
  );
}

export function ApprovalPanel({
  agent,
  onApprove,
  onDiff,
}: {
  agent: AgentSnapshot;
  onApprove: () => void;
  onDiff: () => void;
}) {
  return (
    <div className="approval">
      <p className="prompt-q">Ready to publish — {agent.changedFiles.length} file(s) changed</p>
      {/* Approving is the one irreversible thing on this page. "the project's
          own build passes" and "nobody ever tried" must not look the same at
          the moment it is clicked. */}
      <p className={agent.validation === undefined ? 'muted' : agent.validation.ok ? 'ok' : 'bad'}>
        {agent.validation === undefined
          ? 'Unverified — this task named no check to run.'
          : agent.validation.ok
            ? `Verified — ${agent.validation.command} passed.`
            : `Did not pass — ${agent.validation.command}.`}
      </p>
      {agent.review !== undefined && agent.review.findings.length > 0 && (
        <ul className="bad">
          {agent.review.findings.map((f, i) => (
            <li key={i}>{f.file ? `${f.file}: ${f.detail}` : f.detail}</li>
          ))}
        </ul>
      )}
      <ul className="files">
        {agent.changedFiles.map((f) => (
          <li key={f}>{f}</li>
        ))}
      </ul>
      <p className="muted">
        Nothing has been pushed. The agent was blocked from publishing on its own; this is the only
        way the change leaves your machine.
      </p>
      <div className="row">
        <button onClick={onDiff}>view diff</button>
        <button className="primary" onClick={onApprove}>
          approve publish
        </button>
      </div>
    </div>
  );
}

/**
 * Plugins and diagnostics, in the browser.
 *
 * Same data as `pied plugin list` and `pied doctor` — the CLI is the primary
 * surface for these, so this panel deliberately shows the command that produced
 * each section rather than inventing its own vocabulary for them.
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
    <div className="diff-overlay" role="dialog">
      <div className="diff-panel">
        <header className="row space">
          <strong>system</strong>
          <div className="row">
            <button onClick={onRefresh}>refresh</button>
            <button className="ghost" onClick={onClose}>
              close
            </button>
          </div>
        </header>

        <div className="system">
          <h3>
            plugins <span className="muted">· pied plugin list</span>
          </h3>
          {plugins === undefined ? (
            <p className="muted">loading…</p>
          ) : (
            <ul className="rows">
              {plugins.map((p) => (
                <li key={p.id} className={p.status === 'loaded' ? '' : 'bad'}>
                  <span className="tag">{p.status === 'loaded' ? 'ok' : 'FAIL'}</span>{' '}
                  <strong>{p.id}</strong> <span className="muted">({p.kind})</span>{' '}
                  {p.displayName}
                  {p.reason && <div className="muted why">{p.reason}</div>}
                </li>
              ))}
            </ul>
          )}

          <h3>
            doctor <span className="muted">· pied doctor</span>
          </h3>
          {doctor === undefined ? (
            <p className="muted">loading…</p>
          ) : (
            <ul className="rows">
              {doctor.checks.map((c) => (
                <li key={c.id} className={c.status === 'fail' ? 'bad' : c.status === 'warn' ? 'warn' : ''}>
                  <span className="tag">{c.status}</span> <strong>{c.id}</strong>
                  <div className="muted why">{c.detail}</div>
                  {c.fix && (
                    <div className="why">
                      <code>{c.fix.command}</code>
                      {!c.fix.automatable && (
                        // Saying so matters: this is the boundary of what an AI
                        // may run on the user's behalf.
                        <span className="muted"> — run this yourself{c.fix.reason ? `: ${c.fix.reason}` : ''}</span>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

export function DiffView({ diff, onClose }: { diff: string; onClose: () => void }) {
  return (
    <div className="diff-overlay" role="dialog">
      <div className="diff-panel">
        <header className="row space">
          <strong>diff</strong>
          <button className="ghost" onClick={onClose}>
            close
          </button>
        </header>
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
      </div>
    </div>
  );
}
