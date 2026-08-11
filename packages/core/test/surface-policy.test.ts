import { describe, expect, it } from 'vitest';
import {
  COMMAND_POLICY,
  COMMAND_TYPES,
  commandTypesFor,
  isOriginAllowed,
  type CommandType,
} from '@pied/shared';

/**
 * The surface policy is the whole reason "publish needs a person" survives an AI
 * driving Pied. These assertions are the machine-checkable form of that claim.
 */
describe('command surface policy', () => {
  it('never lets MCP hold a human gate', () => {
    for (const type of COMMAND_TYPES) {
      const policy = COMMAND_POLICY[type];
      if (!policy.humanGate) continue;
      expect(policy.origins, type).not.toContain('mcp');
      // Not even opt-in: a config flag must not be able to hand a gate to an AI.
      expect(policy.configGated ?? [], type).not.toContain('mcp');
      expect(isOriginAllowed(type, 'mcp', { mcpAllowDirectDispatch: true }), type).toBe(false);
    }
  });

  it('exposes no approval or publish command to MCP', () => {
    const mcp = commandTypesFor('mcp', { mcpAllowDirectDispatch: true });
    for (const t of mcp) {
      expect(t, `${t} must not be reachable from MCP`).not.toMatch(/approve|publish|discard/);
    }
  });

  it('keeps the MCP command set a strict subset of the CLI set', () => {
    // Not "identical results" — MCP is deliberately smaller. What must hold is
    // that MCP can never do something the CLI cannot.
    const cli = new Set(commandTypesFor('cli'));
    const mcp = commandTypesFor('mcp', { mcpAllowDirectDispatch: true });
    for (const t of mcp) expect(cli.has(t), `${t} reachable from MCP but not CLI`).toBe(true);
    expect(mcp.length).toBeLessThan(cli.size);
  });

  it('gates direct dispatch for MCP behind config, off by default', () => {
    const type: CommandType = 'agent.dispatch';
    expect(isOriginAllowed(type, 'mcp', {})).toBe(false);
    expect(isOriginAllowed(type, 'mcp', { mcpAllowDirectDispatch: false })).toBe(false);
    expect(isOriginAllowed(type, 'mcp', { mcpAllowDirectDispatch: true })).toBe(true);
    // The proposal path is always open — an AI can suggest work, not start it.
    expect(isOriginAllowed('plan.propose', 'mcp', {})).toBe(true);
  });

  it('gives every command a policy entry', () => {
    // A command added without a policy row would default to "nobody can call it"
    // only because the lookup happens to fail; make the omission loud instead.
    for (const type of COMMAND_TYPES) {
      expect(COMMAND_POLICY[type], type).toBeDefined();
      expect(COMMAND_POLICY[type].origins.length, type).toBeGreaterThan(0);
    }
  });

  it('does not let an external AI stop the process everything else runs in', () => {
    // Closed for the reason `agent.park` is, at a larger size: a stop ends every
    // live session at once and each loses the turn it was in. Not a `humanGate` —
    // invariant 3 keeps every lease and a restart re-attaches what it can — so the
    // thing that has to be pinned instead is that there is no opt-in row either,
    // because the surface that would opt in is the one it is closed to.
    expect(isOriginAllowed('daemon.stop', 'mcp', {})).toBe(false);
    expect(isOriginAllowed('daemon.stop', 'mcp', { mcpAllowDirectDispatch: true })).toBe(false);
    expect(COMMAND_POLICY['daemon.stop'].configGated).toBeUndefined();
    expect(isOriginAllowed('daemon.stop', 'cli', {})).toBe(true);
  });

  it('lets web and cli reach every command', () => {
    const web = new Set(commandTypesFor('web'));
    const cli = new Set(commandTypesFor('cli'));
    for (const type of COMMAND_TYPES) {
      expect(web.has(type) || cli.has(type), type).toBe(true);
    }
  });
});
