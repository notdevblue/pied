import { z } from 'zod';
import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import type { HostTool, Logger } from '@pied/plugin-api';

/**
 * Bridge host tools into the Agent SDK.
 *
 * Pied describes tools with JSON Schema so the contract stays provider-neutral,
 * but this SDK's `tool()` wants a Zod raw shape. The conversion below covers the
 * shapes a tool input realistically uses; anything outside that is refused with
 * a clear reason rather than silently degraded to `unknown`, because a tool
 * whose arguments are not validated is worse than a tool that is missing.
 */

type Shape = Record<string, z.ZodTypeAny>;

class UnsupportedSchema extends Error {}

function leaf(spec: Record<string, unknown>, path: string): z.ZodTypeAny {
  const description = typeof spec['description'] === 'string' ? spec['description'] : undefined;

  const withDescription = (t: z.ZodTypeAny): z.ZodTypeAny =>
    description === undefined ? t : t.describe(description);

  const enumValues = spec['enum'];
  if (Array.isArray(enumValues) && enumValues.length > 0) {
    if (!enumValues.every((v) => typeof v === 'string')) {
      throw new UnsupportedSchema(`${path}: only string enums are supported`);
    }
    return withDescription(z.enum(enumValues as [string, ...string[]]));
  }

  switch (spec['type']) {
    case 'string':
      return withDescription(z.string());
    case 'number':
      return withDescription(z.number());
    case 'integer':
      return withDescription(z.number().int());
    case 'boolean':
      return withDescription(z.boolean());
    case 'array': {
      const items = spec['items'];
      if (typeof items !== 'object' || items === null) {
        throw new UnsupportedSchema(`${path}: array needs an "items" schema`);
      }
      return withDescription(z.array(leaf(items as Record<string, unknown>, `${path}[]`)));
    }
    case 'object': {
      const nested = objectShape(spec, path);
      return withDescription(z.object(nested));
    }
    default:
      throw new UnsupportedSchema(`${path}: unsupported type ${JSON.stringify(spec['type'])}`);
  }
}

function objectShape(schema: Record<string, unknown>, path: string): Shape {
  const properties = schema['properties'];
  if (typeof properties !== 'object' || properties === null) return {};
  const required = new Set(
    Array.isArray(schema['required']) ? (schema['required'] as unknown[]).filter((r) => typeof r === 'string') : [],
  );

  const shape: Shape = {};
  for (const [key, raw] of Object.entries(properties as Record<string, unknown>)) {
    if (typeof raw !== 'object' || raw === null) {
      throw new UnsupportedSchema(`${path}.${key}: property must be a schema object`);
    }
    const built = leaf(raw as Record<string, unknown>, `${path}.${key}`);
    shape[key] = required.has(key) ? built : built.optional();
  }
  return shape;
}

/**
 * Convert host tools to SDK tools, skipping any whose schema cannot be
 * represented. A skipped tool is logged loudly: the alternative is the model
 * calling a tool whose arguments were never checked.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches the
// SDK's own `Array<SdkMcpToolDefinition<any>>`: each tool has a different shape,
// so the array cannot be given one concrete parameter.
export type SdkTool = SdkMcpToolDefinition<any>;

export function toSdkTools(hostTools: readonly HostTool[], logger: Logger): SdkTool[] {
  const out: SdkTool[] = [];
  for (const t of hostTools) {
    let shape: Shape;
    try {
      shape = objectShape(t.definition.inputSchema, t.definition.name);
    } catch (err) {
      logger.error('skipping tool with an unsupported input schema', {
        tool: t.definition.name,
        reason: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    out.push(
      tool(t.definition.name, t.definition.description, shape, async (args) => {
        try {
          const result = await t.run(args);
          return {
            content: [
              { type: 'text' as const, text: typeof result === 'string' ? result : JSON.stringify(result) },
            ],
          };
        } catch (err) {
          // Hand the failure to the model instead of killing the turn — it can
          // often recover by trying something else.
          return {
            content: [
              {
                type: 'text' as const,
                text: `tool ${t.definition.name} failed: ${err instanceof Error ? err.message : String(err)}`,
              },
            ],
            isError: true,
          };
        }
      }) as SdkTool,
    );
  }
  return out;
}
