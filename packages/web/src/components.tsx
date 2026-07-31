import { useState } from 'react';
import type { AgentSnapshot, DomainEvent, StoredEvent } from '@pied/shared';
import { agentLabel } from './daemon.js';

export function AskBox({ onAsk, busy }: { onAsk: (request: string) => void; busy: boolean }) {
  const [text, setText] = useState('');
  return (
    <form
      className="ask"
      onSubmit={(e) => {
        e.preventDefault();
        const t = text.trim();
        if (t.length === 0) return;
        onAsk(t);
        setText('');
      }}
    >
      <input
        value={text}
        placeholder="what needs doing? the orchestrator will split it into a plan you approve"
        onChange={(e) => setText(e.target.value)}
      />
      <button className="primary" type="submit" disabled={busy}>
        {busy ? 'planning...' : 'ask'}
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
            <span className="tab-title">{agentLabel(a)}</span>
            {/* A waiting question is the one thing a user must not scroll to find. */}
            {waiting > 0 && <span className="badge">{waiting}</span>}
          </button>
        );
      })}
    </nav>
  );
}

function renderEvent(stored: StoredEvent<DomainEvent>): { cls: string; text: string } | null {
  const e = stored.event;
  switch (e.type) {
    case 'agent.output':
      return { cls: e.stream === 'thinking' ? 'thinking' : 'text', text: e.text };
    case 'agent.tool':
      return { cls: 'tool', text: `${e.status === 'start' ? '→' : '·'} ${e.name} ${short(e.input)}` };
    case 'agent.ask':
      return { cls: 'ask', text: `? ${e.question}` };
    case 'agent.approvalRequested':
      return { cls: 'ask', text: `? permission: ${e.tool}` };
    case 'agent.responded':
      return {
        cls: 'answer',
        text: `you: ${e.response.type === 'answer' ? e.response.text : e.response.type}`,
      };
    case 'agent.state':
      return { cls: 'state', text: `${e.from} → ${e.to}${e.reason ? ` (${e.reason})` : ''}` };
    case 'guard.denied':
      return { cls: 'denied', text: `blocked: ${e.command}` };
    case 'agent.error':
      return { cls: 'error', text: e.message };
    case 'publish.requested':
      return { cls: 'state', text: `${e.changedFiles.length} file(s) ready for review` };
    case 'publish.approved':
      return { cls: 'state', text: `you approved the publish (${e.origin})` };
    case 'publish.completed':
      return { cls: e.ok ? 'state' : 'error', text: e.detail };
    case 'workspace.acquired':
      return { cls: 'state', text: `workspace ${e.root}` };
    default:
      return null;
  }
}

function short(input: unknown): string {
  const s = typeof input === 'string' ? input : JSON.stringify(input);
  return s.length > 120 ? `${s.slice(0, 117)}...` : s;
}

export function AgentTab({
  agent,
  events,
  onAnswer,
  onRespondTool,
  onApprove,
  onDiff,
  onDiscard,
}: {
  agent: AgentSnapshot;
  events: readonly StoredEvent<DomainEvent>[];
  onAnswer: (requestId: string, text: string) => void;
  onRespondTool: (requestId: string, decision: 'approve' | 'deny') => void;
  onApprove: () => void;
  onDiff: () => void;
  onDiscard: () => void;
}) {
  return (
    <section className="agent">
      <header className="agent-head">
        <div>
          <h2>{agentLabel(agent)}</h2>
          <p className="muted">
            {agent.state} · {agent.spec.provider}
            {agent.spec.model ? ` · ${agent.spec.model}` : ''}
          </p>
        </div>
        <div className="agent-actions">
          {agent.state !== 'PUBLISHED' && agent.state !== 'DISCARDED' && (
            <button className="ghost" onClick={onDiscard}>
              discard
            </button>
          )}
        </div>
      </header>

      {agent.kind === 'orchestrator' && agent.state === 'COMPLETED' && (
        <div className="notice ok">
          Planning finished. The proposal is at the top of the page — nothing runs until you
          approve it.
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
          return (
            <div key={stored.seq} className={`line ${line.cls}`}>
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
