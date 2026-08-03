import { AGENT_STATES, COMMAND_POLICY, COMMAND_TYPES } from '@pied/shared';

/**
 * Machine-readable contracts.
 *
 * `pied schema <name>` prints these to stdout so an agent can read the shape of
 * a config file or a wire message instead of guessing it from prose. The command
 * surface is derived from COMMAND_POLICY rather than duplicated, so the printed
 * schema cannot drift from what the bus actually enforces.
 */

export type SchemaName = 'config' | 'events' | 'protocol' | 'plugin';

export const SCHEMA_NAMES: readonly SchemaName[] = ['config', 'events', 'protocol', 'plugin'];

const CONFIG_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://pied.dev/schema/config.json',
  title: 'pied.config.json',
  type: 'object',
  additionalProperties: false,
  properties: {
    port: { type: 'integer', default: 4517, description: 'Daemon port on 127.0.0.1' },
    logLevel: {
      type: 'string',
      enum: ['debug', 'info', 'warn', 'error'],
      default: 'info',
      description:
        'How much the daemon writes to PIED_HOME/logs/daemon.log. An auto-started daemon has no terminal, so that file is the only account of what it did.',
    },
    defaultProvider: { type: 'string', description: 'Provider plugin id used when none is given' },
    defaultModel: { type: 'string' },
    defaultEffort: {
      type: 'string',
      enum: ['low', 'medium', 'high', 'xhigh', 'max'],
      description:
        'How hard the provider should think. Claude Code takes --effort; a provider without an equivalent ignores it.',
    },
    mcp: {
      type: 'object',
      additionalProperties: false,
      properties: {
        allowDirectDispatch: {
          type: 'boolean',
          default: false,
          description:
            'Let the MCP surface call agent.dispatch directly instead of only proposing a plan. Off by default; pied doctor warns when on.',
        },
      },
    },
    autoPublish: {
      type: 'object',
      additionalProperties: false,
      properties: {
        enabled: {
          type: 'boolean',
          default: false,
          description:
            'Publish without a human approval. Off by default; turning this on gives up the invariant the guard design protects.',
        },
      },
    },
    agent: {
      type: 'object',
      additionalProperties: false,
      properties: {
        autoAllow: {
          type: 'array',
          items: { type: 'string' },
          default: [],
          description:
            'Bash commands that may run without stopping for a person. Globs (* ?), anchored, matched against the whole command. A chained, quoted or redirected command is never eligible, and the publish guard still decides first. Empty by default; pied doctor prints the list when it is not.',
        },
        alwaysAsk: {
          type: 'array',
          items: { type: 'string' },
          default: [],
          description:
            'Commands that must reach a person even when autoAllow matches. Beats autoAllow and the screener, unconditionally — which is what makes a wide autoAllow a sensible thing to write.',
        },
        screen: {
          type: 'object',
          additionalProperties: false,
          properties: {
            enabled: {
              type: 'boolean',
              default: false,
              description:
                'Let a model decide the Bash commands the rules left undecided. It can never reach a chained command, a guard-denied one, or anything in alwaysAsk. Off by default; pied doctor warns when on.',
            },
            model: {
              type: 'string',
              description:
                'Model for the screener. Usually smaller than a worker model — it reads one line. Unset means the provider default.',
            },
          },
        },
      },
    },
    workspace: {
      type: 'object',
      additionalProperties: false,
      properties: {
        setup: {
          type: 'string',
          description:
            'Command run in a fresh agent workspace before the agent starts, e.g. "npm ci" or "uv sync". A checkout is not a buildable tree: without this an agent can edit code but cannot compile or test it. Unset by default.',
        },
        setupTimeoutMs: {
          type: 'integer',
          default: 900000,
          description: 'Budget for workspace.setup. A cold dependency cache needs minutes.',
        },
      },
    },
    plugins: {
      type: 'object',
      description: 'Per-plugin config, keyed by plugin id. Validated against each plugin configSchema.',
      additionalProperties: { type: 'object' },
    },
  },
} as const;

const PLUGIN_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://pied.dev/schema/plugin.json',
  title: 'pied.plugin.json',
  type: 'object',
  additionalProperties: false,
  required: ['id', 'kind', 'apiVersion', 'displayName', 'entry'],
  properties: {
    id: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]*$' },
    kind: { enum: ['provider', 'vcs', 'extension'] },
    apiVersion: { type: 'integer', const: 1 },
    displayName: { type: 'string', minLength: 1 },
    entry: { type: 'string', minLength: 1, description: 'Module path relative to the plugin dir' },
    configSchema: { type: 'object', description: 'JSON Schema for this plugin config block' },
    secrets: {
      type: 'array',
      items: { type: 'string' },
      description: 'Secret NAMES only — values live in the environment or OS credential store',
    },
  },
} as const;

function eventsSchema(): unknown {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://pied.dev/schema/events.json',
    title: 'Pied domain events',
    description:
      'Append-only log entries. Agent state is a fold over these; nothing else is authoritative.',
    type: 'object',
    required: ['seq', 'at', 'event'],
    properties: {
      seq: { type: 'integer', minimum: 1 },
      at: { type: 'string', format: 'date-time' },
      event: {
        type: 'object',
        required: ['type'],
        properties: { type: { type: 'string' } },
      },
    },
    $defs: {
      agentState: { enum: [...AGENT_STATES] },
    },
  };
}

function protocolSchema(): unknown {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://pied.dev/schema/protocol.json',
    title: 'Pied command surface',
    description:
      'Every surface marshals into one of these commands. Origin is supplied by the transport, never by the payload.',
    type: 'object',
    properties: {
      commands: {
        type: 'object',
        properties: Object.fromEntries(
          COMMAND_TYPES.map((t) => [
            t,
            {
              type: 'object',
              properties: {
                origins: { type: 'array', items: { type: 'string' }, const: COMMAND_POLICY[t].origins },
                humanGate: { type: 'boolean', const: COMMAND_POLICY[t].humanGate },
                configGated: COMMAND_POLICY[t].configGated
                  ? { type: 'array', items: { type: 'string' }, const: COMMAND_POLICY[t].configGated }
                  : { type: 'array', maxItems: 0 },
              },
            },
          ]),
        ),
      },
    },
  };
}

export function schemaFor(name: SchemaName): unknown {
  switch (name) {
    case 'config':
      return CONFIG_SCHEMA;
    case 'plugin':
      return PLUGIN_SCHEMA;
    case 'events':
      return eventsSchema();
    case 'protocol':
      return protocolSchema();
  }
}
