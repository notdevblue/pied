import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  COMMAND_POLICY,
  commandTypesFor,
  isOriginAllowed,
  type CommandType,
} from '@pied/shared';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, 'fixtures', 'plugins');

/**
 * MCP surface invariant tests.
 *
 * These tests verify the hard requirements from AGENTS.md:
 * 1. No tool may exist for plan.approve, publish.approve, approval.resolve, or
 *    any permission decision — the tool must not be offered at all.
 * 2. The MCP tool set is a strict subset of what the CLI can do.
 * 3. agent.dispatch from MCP is gated by config mcp.allowDirectDispatch.
 *
 * The invariants that matter are tested at the policy level (COMMAND_POLICY) and
 * at the MCP package level (FORBIDDEN_TOOL_COMMANDS). This file covers both.
 */

/** Commands that hold a human gate — these must never be exposed to MCP. */
const HUMAN_GATE_COMMANDS: CommandType[] = [
  'plan.approve',
  'plan.reject',
  'publish.approve',
  'agent.respondTool',
  'agent.discard',
  'approval.resolve',
  'vcs.setup',
];

describe('MCP surface invariants', () => {
  describe('COMMAND_POLICY enforcement', () => {
    it('never allows MCP to reach human-gate commands', () => {
      for (const type of HUMAN_GATE_COMMANDS) {
        const policy = COMMAND_POLICY[type];
        expect(policy.humanGate, `${type} should be marked as humanGate`).toBe(true);
        expect(policy.origins, `${type} should not include mcp in origins`).not.toContain('mcp');
        expect(
          policy.configGated ?? [],
          `${type} should not be config-gatable for mcp`,
        ).not.toContain('mcp');
        expect(
          isOriginAllowed(type, 'mcp', { mcpAllowDirectDispatch: true }),
          `${type} should never be allowed for mcp, even with config override`,
        ).toBe(false);
      }
    });

    it('exposes no approval/publish/discard tool to MCP', () => {
      const mcpCommands = commandTypesFor('mcp', { mcpAllowDirectDispatch: true });
      for (const t of mcpCommands) {
        expect(t, `${t} must not be reachable from MCP`).not.toMatch(
          /approve|publish\.approve|discard|respondTool|approval\.resolve|vcs\.setup/,
        );
      }
    });

    it('keeps MCP command set a strict subset of CLI', () => {
      const cliCommands = new Set(commandTypesFor('cli'));
      const mcpCommands = commandTypesFor('mcp', { mcpAllowDirectDispatch: true });

      for (const t of mcpCommands) {
        expect(cliCommands.has(t), `${t} reachable from MCP but not CLI`).toBe(true);
      }
      // MCP must be strictly smaller than CLI
      expect(mcpCommands.length).toBeLessThan(cliCommands.size);
    });

    it('gates agent.dispatch for MCP behind config, default off', () => {
      expect(isOriginAllowed('agent.dispatch', 'mcp', {})).toBe(false);
      expect(isOriginAllowed('agent.dispatch', 'mcp', { mcpAllowDirectDispatch: false })).toBe(
        false,
      );
      expect(isOriginAllowed('agent.dispatch', 'mcp', { mcpAllowDirectDispatch: true })).toBe(
        true,
      );
    });

    it('always allows MCP to propose plans', () => {
      expect(isOriginAllowed('plan.request', 'mcp', {})).toBe(true);
      expect(isOriginAllowed('plan.propose', 'mcp', {})).toBe(true);
    });
  });
});

/**
 * Integration test: verify no agent can reach PROVISIONING through MCP without
 * a plan.approve event from web or cli.
 *
 * This requires a real event log to demonstrate the invariant.
 */
describe('MCP cannot dispatch without human approval', () => {
  let sandbox: { base: string; work: string; home: string };

  function git(cwd: string, args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
  }

  beforeEach(() => {
    const base = mkdtempSync(join(tmpdir(), 'pied-mcp-test-'));
    const origin = join(base, 'origin.git');
    const work = join(base, 'work');
    const home = join(base, 'home');

    execFileSync('git', ['init', '--bare', origin], { windowsHide: true });
    execFileSync('git', ['init', work], { windowsHide: true });
    git(work, ['config', 'user.email', 'pied@test.local']);
    git(work, ['config', 'user.name', 'Pied Test']);
    git(work, ['config', 'commit.gpgsign', 'false']);
    writeFileSync(join(work, 'README.md'), '# fixture\n', 'utf8');
    git(work, ['add', '-A']);
    git(work, ['commit', '-m', 'initial']);
    git(work, ['remote', 'add', 'origin', origin.replace(/\\/g, '/')]);
    const branch = git(work, ['rev-parse', '--abbrev-ref', 'HEAD']);
    git(work, ['push', '-u', 'origin', branch]);

    // The machine layer, so a test writing its own pied.config.json keeps the
    // model. The engine refuses to start a session without one.
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, 'config.json'),
      JSON.stringify({ defaultProvider: 'fake', defaultModel: 'fake-model' }),
      'utf8',
    );

    sandbox = { base, work, home };
    process.env['PIED_HOME'] = home;
  });

  afterEach(async () => {
    delete process.env['PIED_HOME'];
    // Windows holds file locks longer; allow time for SQLite connections to close
    await new Promise((r) => setTimeout(r, 100));
    try {
      rmSync(sandbox.base, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
    } catch {
      // Ignore cleanup failures on Windows — file locks are released eventually
    }
  });

  it('MCP plan.propose creates a plan that requires human approval', { timeout: 15000 }, async () => {
    const { createRuntime } = await import('../src/runtime.js');
    const { bundledPluginsDir } = await import('../src/paths.js');

    const runtime = await createRuntime({
      projectDir: sandbox.work,
      eventLogPath: join(sandbox.base, 'events.sqlite'),
      pluginDirs: [bundledPluginsDir(), FIXTURES],
    });

    try {
      // MCP can propose a plan
      const { planId } = await runtime.bus.execute(
        {
          type: 'plan.propose',
          tasks: [
            {
              taskId: 't1',
              title: 'Test task',
              instruction: 'Do something',
              provider: 'fake',
            },
          ],
        },
        'mcp',
      );

      expect(planId).toBeDefined();

      // The plan is in proposed state
      const status = await runtime.engine.status();
      const plan = status.plans.find((p) => p.planId === planId);
      expect(plan).toBeDefined();
      expect(plan!.status).toBe('proposed');

      // MCP cannot approve the plan
      await expect(runtime.bus.execute({ type: 'plan.approve', planId }, 'mcp')).rejects.toThrow(
        /not available to the mcp surface/,
      );

      // Plan is still proposed (no agents created)
      const afterReject = await runtime.engine.status();
      expect(afterReject.plans.find((p) => p.planId === planId)!.status).toBe('proposed');
      expect(afterReject.agents).toHaveLength(0);

      // CLI can approve the plan and dispatch agents
      const { agentIds } = await runtime.bus.execute({ type: 'plan.approve', planId }, 'cli');
      expect(agentIds.length).toBeGreaterThan(0);

      // Now agents exist
      const afterApprove = await runtime.engine.status();
      expect(afterApprove.agents.length).toBeGreaterThan(0);
    } finally {
      await runtime.dispose();
    }
  });

  it('MCP cannot dispatch directly without config opt-in', async () => {
    const { createRuntime } = await import('../src/runtime.js');
    const { bundledPluginsDir } = await import('../src/paths.js');

    const runtime = await createRuntime({
      projectDir: sandbox.work,
      eventLogPath: join(sandbox.base, 'events.sqlite'),
      pluginDirs: [bundledPluginsDir(), FIXTURES],
    });

    try {
      // Default config has mcp.allowDirectDispatch = false
      expect(runtime.config.mcp.allowDirectDispatch).toBe(false);

      // MCP cannot dispatch directly
      await expect(
        runtime.bus.execute(
          {
            type: 'agent.dispatch',
            task: {
              taskId: 't1',
              title: 'Test',
              instruction: 'Do something',
              provider: 'fake',
            },
          },
          'mcp',
        ),
      ).rejects.toThrow(/not available to the mcp surface/);

      // No agents created
      const status = await runtime.engine.status();
      expect(status.agents).toHaveLength(0);
    } finally {
      await runtime.dispose();
    }
  });

  it('MCP can dispatch with config opt-in', async () => {
    // Write config enabling direct dispatch
    writeFileSync(
      join(sandbox.work, 'pied.config.json'),
      JSON.stringify({ mcp: { allowDirectDispatch: true }, defaultProvider: 'fake', defaultModel: 'fake-model' }),
      'utf8',
    );

    const { createRuntime } = await import('../src/runtime.js');
    const { bundledPluginsDir } = await import('../src/paths.js');

    const runtime = await createRuntime({
      projectDir: sandbox.work,
      eventLogPath: join(sandbox.base, 'events.sqlite'),
      pluginDirs: [bundledPluginsDir(), FIXTURES],
    });

    try {
      expect(runtime.config.mcp.allowDirectDispatch).toBe(true);

      // MCP can dispatch directly with opt-in
      const { agentId } = await runtime.bus.execute(
        {
          type: 'agent.dispatch',
          task: {
            taskId: 't1',
            title: 'Test',
            instruction: 'Do something',
            provider: 'fake',
          },
        },
        'mcp',
      );

      expect(agentId).toBeDefined();
    } finally {
      await runtime.dispose();
    }
  });

  it('MCP cannot approve publish even with dispatch opt-in', async () => {
    writeFileSync(
      join(sandbox.work, 'pied.config.json'),
      JSON.stringify({ mcp: { allowDirectDispatch: true }, defaultProvider: 'fake', defaultModel: 'fake-model' }),
      'utf8',
    );

    const { createRuntime } = await import('../src/runtime.js');
    const { bundledPluginsDir } = await import('../src/paths.js');

    const runtime = await createRuntime({
      projectDir: sandbox.work,
      eventLogPath: join(sandbox.base, 'events.sqlite'),
      pluginDirs: [bundledPluginsDir(), FIXTURES],
    });

    try {
      // Even with dispatch opt-in, publish.approve is never allowed
      await expect(
        runtime.bus.execute({ type: 'publish.approve', agentId: 'fake-agent' }, 'mcp'),
      ).rejects.toThrow(/not available to the mcp surface/);
    } finally {
      await runtime.dispose();
    }
  });
});
