/**
 * MCP tool definitions for the Pied surface.
 *
 * This file defines which commands are exposed as MCP tools. The hard invariant
 * is that approval commands (plan.approve, publish.approve, agent.respondTool,
 * approval.resolve, agent.discard, vcs.setup) are NEVER registered — an external
 * AI must never even see an affordance for decisions that belong to a person.
 *
 * COMMAND_POLICY in @pied/shared is the single source of truth for origin gating;
 * this file only decides which subset of MCP-allowed commands to surface as tools.
 */

import type { CommandType } from '@pied/shared';

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: {
    readonly type: 'object';
    readonly properties: Record<string, { type: string; description?: string }>;
    readonly required?: readonly string[];
  };
  readonly commandType: CommandType;
}

/**
 * Approval-shaped commands that must NEVER be exposed as MCP tools.
 *
 * These are explicitly listed here as a belt-and-suspenders check. COMMAND_POLICY
 * already refuses them for origin 'mcp', but the point of hard requirement #1 is
 * that the tool must not be offered at all — an external AI never even sees an
 * approval affordance.
 */
export const FORBIDDEN_TOOL_COMMANDS: readonly CommandType[] = [
  'plan.approve',
  'plan.reject',
  'publish.approve',
  'agent.respondTool',
  'agent.discard',
  'approval.resolve',
  'vcs.setup',
  // Not approval-shaped, and listed here for the same reason the others are: the
  // point is that no tool is ever registered for it. A stop ends every live
  // session at once and each loses the turn it was in, which is the user's tokens
  // — COMMAND_POLICY already refuses it for `mcp`, and this is what makes adding
  // the tool anyway a failing assertion rather than a working feature.
  'daemon.stop',
];

/**
 * Commands exposed as MCP tools.
 *
 * These match what COMMAND_POLICY allows for origin 'mcp' (or allows with
 * mcpAllowDirectDispatch), minus query commands which are exposed separately.
 */
export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: 'plan_request',
    description:
      'Say something to the orchestrator, which reads the project and proposes plans. Continues the conversation this project is already having rather than starting a new one, so use it to follow up, correct a proposal, or answer a point it raised — not only to open a topic. Any plan it proposes must be approved by a human before agents are dispatched, so this commits no resources.',
    inputSchema: {
      type: 'object',
      properties: {
        request: {
          type: 'string',
          description: 'What you want done or what you want to say, in natural language',
        },
        model: {
          type: 'string',
          description:
            'Optional model override. Only takes effect on a new conversation — a session that is already running cannot change model.',
        },
        fresh: {
          type: 'boolean',
          description:
            'Start a new conversation instead of continuing the current one, ending it. Use only when the existing thread is genuinely finished or has gone off track: it discards the context the orchestrator has built up about this project.',
        },
      },
      required: ['request'],
    },
    commandType: 'plan.request',
  },
  {
    name: 'plan_propose',
    description:
      'Submit a pre-formed plan for human approval. Each task specifies what an agent will do. The plan must be approved by a human before agents are dispatched.',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          description:
            'Array of task specifications, each with taskId, title, instruction, provider, and optional model/validateCommand',
        },
        note: {
          type: 'string',
          description: 'Optional note explaining the plan',
        },
      },
      required: ['tasks'],
    },
    commandType: 'plan.propose',
  },
  {
    name: 'agent_dispatch',
    description:
      'Dispatch a single agent directly, bypassing the plan approval flow. Only available when mcp.allowDirectDispatch is enabled in config. Use plan_request or plan_propose instead when possible.',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'object',
          description:
            'Task spec with taskId, title, instruction, provider, and optional model/validateCommand',
        },
      },
      required: ['task'],
    },
    commandType: 'agent.dispatch',
  },
  {
    name: 'agent_answer',
    description:
      "Answer a question an agent has asked. Use query_status to see pending questions. This answers informational questions only — tool permission decisions require a human.",
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'The agent that asked' },
        requestId: { type: 'string', description: 'The specific question to answer' },
        text: { type: 'string', description: 'Your answer' },
      },
      required: ['agentId', 'requestId', 'text'],
    },
    commandType: 'agent.answer',
  },
  {
    name: 'agent_interrupt',
    description:
      'Signal an agent to stop what it is doing. The agent may take time to wind down gracefully.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'The agent to interrupt' },
      },
      required: ['agentId'],
    },
    commandType: 'agent.interrupt',
  },
  {
    name: 'query_status',
    description:
      'Get the current state of all agents, plans, and pending approvals. Returns agents with their state, pending questions, and changed files; plans with their approval status; and any extension actions awaiting human decision.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    commandType: 'query.status',
  },
  {
    name: 'query_diff',
    description:
      "Show what an agent has changed. Returns a unified diff of the agent's workspace against the base branch.",
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'The agent whose changes to show' },
        file: { type: 'string', description: 'Optional: limit to a specific file' },
      },
      required: ['agentId'],
    },
    commandType: 'query.diff',
  },
  {
    name: 'query_events',
    description:
      'Read the event log. Returns all domain events since a sequence number, useful for understanding what happened.',
    inputSchema: {
      type: 'object',
      properties: {
        sinceSeq: {
          type: 'number',
          description: 'Return events after this sequence number (0 for all)',
        },
      },
    },
    commandType: 'query.events',
  },
  {
    name: 'doctor_run',
    description:
      'Run diagnostics. Returns a report of what is configured, what is missing, and how to fix it.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    commandType: 'doctor.run',
  },
  {
    name: 'plugin_list',
    description: 'List all loaded and failed plugins.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    commandType: 'plugin.list',
  },
];

/**
 * Verify that no forbidden command type is exposed as a tool.
 *
 * This is a compile-time/startup assertion, not runtime enforcement —
 * COMMAND_POLICY handles actual enforcement. But it catches mistakes in this file.
 */
export function assertNoForbiddenTools(): void {
  const exposed = new Set(TOOL_DEFINITIONS.map((t) => t.commandType));
  for (const forbidden of FORBIDDEN_TOOL_COMMANDS) {
    if (exposed.has(forbidden)) {
      throw new Error(
        `INVARIANT VIOLATION: "${forbidden}" must never be exposed as an MCP tool`,
      );
    }
  }
}
