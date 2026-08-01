import { useEffect, useMemo, useState } from 'react';
import type { DoctorReport } from '@pied/plugin-api';
import { AgentTab, DiffView, PlanBox, SystemPanel, TabBar, type PluginRow } from './components.js';
import { eventsForAgent, useDaemon } from './daemon.js';

export default function App() {
  const { connected, error, snapshot, events, execute } = useDaemon();
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const [diff, setDiff] = useState<string | undefined>(undefined);
  const [actionError, setActionError] = useState<string | undefined>(undefined);
  const [systemOpen, setSystemOpen] = useState(false);
  const [plugins, setPlugins] = useState<PluginRow[] | undefined>(undefined);
  const [doctor, setDoctor] = useState<DoctorReport | undefined>(undefined);

  // Follow the agent that needs a person: an unanswered question first, then a
  // change waiting to be approved. Otherwise leave the user where they were.
  useEffect(() => {
    if (selected && snapshot.agents.some((a) => a.agentId === selected)) return;
    const needsUser =
      snapshot.agents.find((a) => a.pending.length > 0) ??
      snapshot.agents.find((a) => a.state === 'AWAITING_APPROVAL') ??
      snapshot.agents[0];
    setSelected(needsUser?.agentId);
  }, [snapshot.agents, selected]);

  const agent = useMemo(
    () => snapshot.agents.find((a) => a.agentId === selected),
    [snapshot.agents, selected],
  );
  const agentEvents = useMemo(
    () => (agent ? eventsForAgent(events, agent.agentId) : []),
    [events, agent],
  );

  const run = (fn: () => Promise<unknown>) => {
    setActionError(undefined);
    void fn().catch((err: unknown) =>
      setActionError(err instanceof Error ? err.message : String(err)),
    );
  };

  const proposals = snapshot.plans.filter((p) => p.status === 'proposed');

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

  return (
    <div className="app">
      <header className="top">
        <strong>pied</strong>
        <span className={`status ${connected ? 'up' : 'down'}`}>
          {connected ? 'connected' : 'disconnected'}
        </span>
        {snapshot.capacity && (
          <span className="muted">
            workspaces:{' '}
            {snapshot.capacity.total === null
              ? 'unbounded'
              : `${snapshot.capacity.available ?? '?'} of ${snapshot.capacity.total} free`}
          </span>
        )}
        <span className="spacer" />
        <button
          className="ghost"
          onClick={() => {
            setSystemOpen(true);
            loadSystem();
          }}
        >
          system{failingPlugins > 0 ? ` (${failingPlugins})` : ''}
        </button>
      </header>

      {error && <div className="banner error">{error}</div>}
      {actionError && <div className="banner error">{actionError}</div>}

      <PlanBox
        busy={snapshot.agents.some((a) => a.kind === 'orchestrator' && a.state === 'RUNNING')}
        onRequest={(request) => run(() => execute({ type: 'plan.request', request }))}
      />


      {snapshot.approvals.length > 0 && (
        <div className="banner outbound">
          {snapshot.approvals.map((a) => (
            <div key={a.approvalId} className="proposal">
              <div>
                <strong>{a.title}</strong>
                <span className="muted"> · {a.pluginId}</span>
                <p className="muted">{a.detail}</p>
                {a.outboundTo && (
                  <p className="muted">
                    This sends to <code>{a.outboundTo}</code>. Nothing has been sent yet.
                  </p>
                )}
              </div>
              <div className="row">
                <button
                  className="primary"
                  onClick={() =>
                    run(() =>
                      execute({
                        type: 'approval.resolve',
                        approvalId: a.approvalId,
                        decision: 'approve',
                      }),
                    )
                  }
                >
                  allow
                </button>
                <button
                  className="ghost"
                  onClick={() =>
                    run(() =>
                      execute({
                        type: 'approval.resolve',
                        approvalId: a.approvalId,
                        decision: 'deny',
                      }),
                    )
                  }
                >
                  deny
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {proposals.length > 0 && (
        <div className="banner">
          {proposals.map((p) => (
            <div key={p.planId} className="proposal">
              <div>
                <strong>{p.tasks.length} task(s) proposed</strong>
                <span className="muted"> from {p.origin}</span>
                <ul className="files">
                  {p.tasks.map((t) => (
                    <li key={t.taskId}>
                      {t.title} <span className="muted">[{t.provider}]</span>
                    </li>
                  ))}
                </ul>
              </div>
              <div className="row">
                <button
                  className="primary"
                  onClick={() => run(() => execute({ type: 'plan.approve', planId: p.planId }))}
                >
                  approve &amp; dispatch
                </button>
                <button
                  className="ghost"
                  onClick={() => run(() => execute({ type: 'plan.reject', planId: p.planId }))}
                >
                  reject
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <TabBar
        agents={snapshot.agents}
        active={selected}
        onSelect={setSelected}
        pendingCount={(a) => a.pending.length + (a.state === 'AWAITING_APPROVAL' ? 1 : 0)}
      />

      {agent ? (
        <AgentTab
          agent={agent}
          events={agentEvents}
          onAnswer={(requestId, text) =>
            run(() => execute({ type: 'agent.answer', agentId: agent.agentId, requestId, text }))
          }
          onRespondTool={(requestId, decision) =>
            run(() =>
              execute({ type: 'agent.respondTool', agentId: agent.agentId, requestId, decision }),
            )
          }
          onApprove={() =>
            run(() => execute({ type: 'publish.approve', agentId: agent.agentId }))
          }
          onDiff={() =>
            run(async () => {
              const r = await execute({ type: 'query.diff', agentId: agent.agentId });
              setDiff(r.diff);
            })
          }
          onDiscard={() => run(() => execute({ type: 'agent.discard', agentId: agent.agentId }))}
          onPark={() => run(() => execute({ type: 'agent.park', agentId: agent.agentId }))}
          onResume={() => run(() => execute({ type: 'agent.resume', agentId: agent.agentId }))}
        />
      ) : (
        <section className="empty">
          <p>No agents yet. Ask for something above, or dispatch one directly:</p>
          <pre>pied dispatch --task "fix the login redirect"</pre>
          <p className="muted">
            The CLI and this page drive the same daemon — start work in either and it shows up in
            both.
          </p>
        </section>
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
