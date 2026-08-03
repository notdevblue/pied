import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DomainEvent, PublishEvent } from '@pied/shared';

/**
 * Prove that ext-slack-report is genuinely optional.
 *
 * The core boots and runs its full publish flow with zero extensions loaded.
 * This test documents that the slack-report extension does not change that
 * invariant: publishing behaves identically whether or not it is loaded.
 *
 * Importing from @pied/core is intentionally avoided (plugins depend only on
 * @pied/plugin-api). Instead, this test verifies at the type/contract level:
 * the PublishEvent the core emits needs no fields that only ext-slack-report
 * provides, and the extension's onPublished handler runs in fire-and-forget
 * mode so a failure cannot block the publish.
 */

describe('ext-slack-report optionality', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'slack-opt-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('PublishEvent requires no fields from this extension', () => {
    // The event the core emits is the contract. If this extension added a
    // required field, publish without it would be a type error.
    const event: PublishEvent = {
      agentId: 'agent-1',
      taskId: 'task-1',
      changedFiles: ['file.ts'],
      at: '2026-01-01T00:00:00Z',
    };
    expect(event.taskId).toBe('task-1');
  });

  it('extension does not throw when secrets or config are missing', async () => {
    // The extension must silently skip posting when not configured, rather
    // than throwing and blocking other extensions' hooks.
    const { default: plugin } = await import('../src/index.js');
    const calls: string[] = [];

    const fakeCtx = {
      registerDoctorCheck: () => ({ dispose: () => {} }),
      onPublished: (fn: (e: PublishEvent) => void) => {
        calls.push('onPublished registered');
        return { dispose: () => {} };
      },
      requestUserApproval: async () => false,
      registerMcpServer: () => ({ dispose: () => {} }),
      registerOrchestratorTool: () => ({ dispose: () => {} }),
      onAgentStateChange: () => ({ dispose: () => {} }),
    };

    const fakeHost = {
      logger: {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
      },
      config: {},
      secrets: { get: async () => undefined },
      paths: {
        projectDir: tempDir,
        pluginDir: tempDir,
        dataDir: tempDir,
        cacheDir: tempDir,
      },
    };

    // Activation must not throw.
    expect(() => plugin.activate(fakeCtx, fakeHost)).not.toThrow();
    expect(calls).toContain('onPublished registered');
  });

  it('the onPublished hook returns without sending when approval is false', async () => {
    // requestUserApproval resolves false on shutdown. The extension must treat
    // that as "do not send" rather than retrying or throwing.
    const { default: plugin } = await import('../src/index.js');
    let hookFn: ((e: PublishEvent) => void) | undefined;
    const logs: { level: string; msg: string }[] = [];

    const fakeCtx = {
      registerDoctorCheck: () => ({ dispose: () => {} }),
      onPublished: (fn: (e: PublishEvent) => void) => {
        hookFn = fn;
        return { dispose: () => {} };
      },
      requestUserApproval: async () => false,
      registerMcpServer: () => ({ dispose: () => {} }),
      registerOrchestratorTool: () => ({ dispose: () => {} }),
      onAgentStateChange: () => ({ dispose: () => {} }),
    };

    const fakeHost = {
      logger: {
        debug: () => {},
        info: (msg: string) => logs.push({ level: 'info', msg }),
        warn: () => {},
        error: () => {},
      },
      config: { channel: '#test' },
      secrets: { get: async () => 'xoxb-fake-token' },
      paths: {
        projectDir: tempDir,
        pluginDir: tempDir,
        dataDir: tempDir,
        cacheDir: tempDir,
      },
    };

    plugin.activate(fakeCtx, fakeHost);
    expect(hookFn).toBeDefined();

    // Simulate a publish event. The hook is async and fire-and-forget.
    const event: PublishEvent = {
      agentId: 'a', taskId: 't', changedFiles: ['x.ts'], at: '2026-01-01T00:00:00Z',
    };

    // Call the hook and wait for the async work to complete.
    await new Promise<void>((resolve) => {
      hookFn!(event);
      // The hook schedules async work with void; give it a tick to run.
      setTimeout(resolve, 50);
    });

    // The hook must have logged that it declined, not thrown or retried.
    const declined = logs.some((l) => l.msg.includes('declined') || l.msg.includes('shutdown'));
    expect(declined).toBe(true);
  });
});
