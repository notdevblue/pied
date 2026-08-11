import {
  isOriginAllowed,
  type Command,
  type CommandResults,
  type Origin,
  type PiedError,
} from '@pied/shared';
import type { PiedConfig } from './config.js';
import { Engine, EngineError } from './engine.js';

/**
 * The single entry point for every surface.
 *
 * The web socket handler, the CLI, and the MCP server all build a `Command` and
 * call `execute`. None of them may contain behavior of their own — if a rule
 * lives in a surface it exists in one surface and not the others, which is
 * exactly how a headless run and a browser run drift apart.
 *
 * Origin policy is enforced here and nowhere else, so `COMMAND_POLICY` is the
 * only thing a reader has to audit to know what an external AI can do. Origin is
 * a parameter rather than a field on the command so a caller cannot forge it,
 * and rather than instance state so two concurrent dispatches from different
 * surfaces cannot clobber each other.
 */
export interface BusDeps {
  /**
   * Whoever owns this process, if anyone has said so yet.
   *
   * A lookup rather than the handler itself: the bus is assembled before the
   * daemon that can be stopped exists, and "nobody registered one" has to stay
   * distinguishable from "stopped" — a `daemon.stop` that quietly did nothing is
   * the same false completion the command was added to end.
   *
   * The handler it returns must **return before anything is closed**. The result
   * of `daemon.stop` travels over the socket the stop is about to terminate, so a
   * handler that shuts down inline answers by disconnecting and leaves the caller
   * waiting on a promise nothing will settle — a hang, in the one command an
   * unattended loop reaches for when it is already stuck. Scheduling is the
   * handler's job because only the process owner knows what it has to flush.
   */
  readonly findStopHandler?: () => (() => void) | undefined;
}

export class CommandBus {
  readonly #engine: Engine;
  readonly #config: PiedConfig;
  readonly #deps: BusDeps;

  constructor(engine: Engine, config: PiedConfig, deps: BusDeps = {}) {
    this.#engine = engine;
    this.#config = config;
    this.#deps = deps;
  }

  async execute<C extends Command>(command: C, origin: Origin): Promise<CommandResults[C['type']]> {
    if (
      !isOriginAllowed(command.type, origin, {
        mcpAllowDirectDispatch: this.#config.mcp.allowDirectDispatch,
      })
    ) {
      throw new EngineError(
        'origin.forbidden',
        `"${command.type}" is not available to the ${origin} surface`,
        origin === 'mcp'
          ? 'Approvals and direct dispatch are reserved for a person. Use plan.propose and let the user approve it in the browser or with `pied approve-plan`.'
          : undefined,
      );
    }
    // One cast at the boundary: the switch returns the matching member of
    // CommandResults per command type, which TS cannot prove structurally.
    return (await this.#run(command, origin)) as CommandResults[C['type']];
  }

  /**
   * For a caller holding a `Command` it built at runtime rather than wrote out.
   *
   * `execute` is generic so a call site that names its command gets the matching
   * result type back. Handed the whole union instead, TypeScript distributes
   * `CommandResults[C['type']]` across every member — which is fine at two
   * dozen commands and stopped being fine the moment the MCP surface put that
   * inference inside an SDK callback already generic over a Zod shape
   * (TS2589). The surfaces that dispatch by table want `unknown` back anyway:
   * they serialise it.
   */
  executeDynamic(command: Command, origin: Origin): Promise<unknown> {
    return this.execute(command, origin);
  }

  async #run(command: Command, origin: Origin): Promise<unknown> {
    const engine = this.#engine;
    switch (command.type) {
      case 'plan.request':
        return engine.requestPlan(command.request, origin, command.model, command.fresh);
      case 'plan.propose':
        return engine.proposePlan(command.tasks, origin, command.note);
      case 'plan.approve':
        return engine.approvePlan(command.planId, origin);
      case 'plan.reject':
        return engine.rejectPlan(command.planId, origin, command.reason);
      case 'agent.dispatch':
        return engine.dispatch(command.task, origin);
      case 'agent.answer':
        await engine.answer(command.agentId, command.requestId, command.text, origin);
        return { ok: true } as const;
      case 'agent.respondTool':
        await engine.respondTool(
          command.agentId,
          command.requestId,
          command.decision,
          origin,
          command.message,
        );
        return { ok: true } as const;
      case 'agent.interrupt':
        await engine.interrupt(command.agentId);
        return { ok: true } as const;
      case 'agent.park':
        await engine.park(command.agentId);
        return { ok: true } as const;
      case 'agent.resume':
        await engine.resume(command.agentId);
        return { ok: true } as const;
      case 'agent.validate':
        return engine.revalidate(command.agentId);
      case 'agent.rebase':
        return engine.rebase(command.agentId);
      case 'agent.discard':
        await engine.discard(command.agentId);
        return { ok: true } as const;
      case 'publish.request':
        await engine.requestPublish(command.agentId);
        return { ok: true } as const;
      case 'publish.approve':
        return engine.approvePublish(command.agentId, origin);
      case 'approval.resolve':
        engine.resolveApproval(command.approvalId, command.decision, origin);
        return { ok: true } as const;
      case 'query.status':
        return engine.status();
      case 'query.diff':
        return { diff: await engine.diff(command.agentId, command.file) };
      case 'query.events':
        return { events: engine.events(command.sinceSeq ?? 0) };
      case 'doctor.run':
        return engine.doctor();
      case 'plugin.list':
        return engine.pluginList();
      case 'vcs.setup':
        return engine.setupVcs();
      case 'daemon.stop': {
        // The engine decides whether this is allowed and what it costs; the owner
        // of the process only carries it out. Asked in that order so a refusal
        // never leaves a half-stopped daemon behind.
        const stop = this.#deps.findStopHandler?.();
        if (stop === undefined) {
          throw new EngineError(
            'daemon.notStoppable',
            'nothing here owns a stoppable process',
            'This engine was built without a daemon around it — `pied mcp` and the tests are that shape. Stop the process that started it.',
          );
        }
        const interrupted = engine.stopPlan(command.force === true);
        stop();
        return { ok: true, interrupted } as const;
      }
    }
  }
}

export function toPiedError(err: unknown): PiedError {
  if (err instanceof EngineError) {
    return {
      code: err.code,
      message: err.message,
      ...(err.hint === undefined ? {} : { hint: err.hint }),
    };
  }
  return {
    code: 'internal',
    message: err instanceof Error ? err.message : String(err),
  };
}
