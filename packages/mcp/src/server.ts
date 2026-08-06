/**
 * MCP server for Pied.
 *
 * Exposes Pied as an MCP server over stdio. Every tool call marshals a Command
 * and calls CommandBus.execute with origin 'mcp' — no behaviour lives in this
 * surface itself, exactly like the CLI.
 *
 * Hard requirements (from AGENTS.md):
 * 1. No tool exists for plan.approve, publish.approve, approval.resolve, or any
 *    permission decision. COMMAND_POLICY refuses them, but the tool must not be
 *    offered at all.
 * 2. The tool set is a strict subset of what the CLI can do.
 * 3. agent.dispatch is gated by config mcp.allowDirectDispatch (default off).
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type { Command, TaskSpec } from '@pied/shared';
import { isOriginAllowed } from '@pied/shared';
import { toPiedError, type CommandBus } from '@pied/core';
import type { PiedConfig } from '@pied/core';
import { assertNoForbiddenTools, TOOL_DEFINITIONS } from './tools.js';

export interface McpServerOptions {
  readonly bus: CommandBus;
  readonly config: PiedConfig;
  readonly name?: string;
  readonly version?: string;
}

/**
 * Create and configure the MCP server.
 *
 * The server exposes only commands that COMMAND_POLICY allows for origin 'mcp'.
 * Approval commands are never registered — the invariant is that an external AI
 * never even sees the affordance.
 */
export function createMcpServer(opts: McpServerOptions): McpServer {
  // Belt-and-suspenders: verify no forbidden tools before we even start.
  assertNoForbiddenTools();

  const server = new McpServer(
    {
      name: opts.name ?? 'pied',
      version: opts.version ?? '0.1.0',
    },
    { capabilities: { tools: {} } },
  );

  const bus = opts.bus;
  const config = opts.config;

  // Register each tool, checking origin allowance.
  for (const def of TOOL_DEFINITIONS) {
    // Skip agent.dispatch if not allowed by config.
    if (
      !isOriginAllowed(def.commandType, 'mcp', {
        mcpAllowDirectDispatch: config.mcp.allowDirectDispatch,
      })
    ) {
      continue;
    }

    // Typed as its own narrow signature rather than left to overload
    // resolution. `tool()` is generic over the Zod shape and has several
    // overloads; handed a `Record` rather than a literal shape it has nothing
    // to narrow against, and resolving it against a callback that itself
    // touches the `Command` union exceeded TypeScript's instantiation depth
    // (TS2589) — on this branch before it was ever merged, which is how a
    // package that does not compile reached a publish.
    const register = server.tool.bind(server) as unknown as (
      name: string,
      description: string,
      shape: Record<string, z.ZodTypeAny>,
      handler: (params: Record<string, unknown>) => Promise<McpToolResult>,
    ) => unknown;

    register(
      def.name,
      def.description,
      buildZodSchema(def.inputSchema),
      // `params` is annotated rather than inferred, and the result is widened to
      // `unknown`. The SDK's `tool()` is generic over the Zod shape, and this
      // shape is a `Record` rather than a literal, so inference has nothing to
      // narrow against and follows the callback into `Command` — a union that
      // grew two members and tipped the whole thing past TS's instantiation
      // depth. Nothing is lost: `toCommand` already validates, and the response
      // is JSON either way.
      async (params: Record<string, unknown>): Promise<McpToolResult> => {
        try {
          const command = toCommand(def.commandType, params);
          const result: unknown = await bus.execute(command, 'mcp');
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
          };
        } catch (err) {
          const piedError = toPiedError(err);
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(piedError, null, 2),
              },
            ],
            isError: true,
          };
        }
      },
    );
  }

  return server;
}

/**
 * Build a Zod schema from the tool's JSON Schema-like inputSchema.
 */
/** What the SDK expects a tool handler to resolve to. */
interface McpToolResult {
  readonly content: readonly { readonly type: 'text'; readonly text: string }[];
  readonly isError?: boolean;
}

function buildZodSchema(
  schema: {
    readonly type: 'object';
    readonly properties: Record<string, { type: string; description?: string }>;
    readonly required?: readonly string[];
  },
): Record<string, z.ZodTypeAny> {
  const result: Record<string, z.ZodTypeAny> = {};
  const required = new Set(schema.required ?? []);

  for (const [key, prop] of Object.entries(schema.properties)) {
    let zodType: z.ZodTypeAny;

    switch (prop.type) {
      case 'string':
        zodType = z.string();
        break;
      case 'number':
        zodType = z.number();
        break;
      case 'boolean':
        zodType = z.boolean();
        break;
      case 'array':
        zodType = z.array(z.unknown());
        break;
      case 'object':
        zodType = z.record(z.string(), z.unknown());
        break;
      default:
        zodType = z.unknown();
    }

    if (prop.description) {
      zodType = zodType.describe(prop.description);
    }

    if (!required.has(key)) {
      zodType = zodType.optional();
    }

    result[key] = zodType;
  }

  return result;
}

/**
 * Convert tool parameters to a Command.
 */
function toCommand(type: Command['type'], params: Record<string, unknown>): Command {
  switch (type) {
    case 'plan.request':
      return {
        type: 'plan.request',
        request: params['request'] as string,
        ...(params['model'] !== undefined ? { model: params['model'] as string } : {}),
        ...(params['fresh'] === true ? { fresh: true } : {}),
      };
    case 'plan.propose':
      return {
        type: 'plan.propose',
        tasks: params['tasks'] as TaskSpec[],
        ...(params['note'] !== undefined ? { note: params['note'] as string } : {}),
      };
    case 'agent.dispatch':
      return {
        type: 'agent.dispatch',
        task: params['task'] as TaskSpec,
      };
    case 'agent.answer':
      return {
        type: 'agent.answer',
        agentId: params['agentId'] as string,
        requestId: params['requestId'] as string,
        text: params['text'] as string,
      };
    case 'agent.interrupt':
      return {
        type: 'agent.interrupt',
        agentId: params['agentId'] as string,
      };
    case 'query.status':
      return { type: 'query.status' };
    case 'query.diff':
      return {
        type: 'query.diff',
        agentId: params['agentId'] as string,
        ...(params['file'] !== undefined ? { file: params['file'] as string } : {}),
      };
    case 'query.events':
      return {
        type: 'query.events',
        ...(params['sinceSeq'] !== undefined ? { sinceSeq: params['sinceSeq'] as number } : {}),
      };
    case 'doctor.run':
      return { type: 'doctor.run' };
    case 'plugin.list':
      return { type: 'plugin.list' };
    default:
      // TypeScript exhaustiveness check - this should never happen if TOOL_DEFINITIONS
      // is correctly maintained.
      throw new Error(`Unhandled command type: ${type}`);
  }
}

/**
 * Run the MCP server on stdio.
 *
 * This is the entry point for `pied mcp`. It creates a runtime, builds the
 * server, and runs until the connection closes.
 */
export async function runMcpServer(opts: McpServerOptions): Promise<void> {
  const server = createMcpServer(opts);
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // The server runs until the transport closes (client disconnects or EOF).
  // McpServer handles the lifecycle internally.
}
