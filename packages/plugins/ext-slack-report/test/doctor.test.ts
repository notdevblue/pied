import { describe, expect, it } from 'vitest';
import type { DoctorCheck, ExtensionContext, PluginHostApi } from '@pied/plugin-api';
import plugin from '../src/index.js';

/**
 * A missing secret gets no fix command, because there is no command.
 *
 * The check used to print `pied config set --machine secrets.SLACK_BOT_TOKEN <token>`
 * and no such setting exists: `configFields` is built from the config schema plus
 * the plugin manifests, and secrets are in neither — `SecretStore.get` reads
 * `process.env`. So an agent looping diagnose → fix → diagnose was handed a
 * command that errors with `unknown setting`, and a person was handed one that
 * changes nothing. `automatable: false` only meant the loop stopped before
 * running it.
 *
 * The net in `core/test/doctor.test.ts` ("only hands out fixes that name a
 * setting config set accepts") is built on the test fixture plugins, so it never
 * saw a bundled one.
 */

function checksWith(config: Record<string, unknown>, token?: string): Promise<readonly DoctorCheck[]> {
  let run: (() => Promise<readonly DoctorCheck[]>) | undefined;
  const dispose = { dispose: () => {} };
  const ctx = {
    registerDoctorCheck: (fn: () => Promise<readonly DoctorCheck[]>) => {
      run = fn;
      return dispose;
    },
    registerMcpServer: () => dispose,
    registerOrchestratorTool: () => dispose,
    onAgentStateChange: () => dispose,
    onPublished: () => dispose,
    requestUserApproval: async () => false,
  } as unknown as ExtensionContext;
  const host = {
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    config,
    secrets: { get: async () => token },
    paths: { projectDir: '.', pluginDir: '.', dataDir: '.', cacheDir: '.' },
  } as unknown as PluginHostApi;

  plugin.activate(ctx, host);
  if (!run) throw new Error('the extension registered no doctor check');
  return run();
}

describe('ext-slack-report doctor', () => {
  it('offers no fix for a missing secret, and says where one is read from instead', async () => {
    const checks = await checksWith({});
    const token = checks.find((c) => c.id === 'ext.slack-report.token');

    expect(token?.status).toBe('warn');
    // The whole point: no command at all, rather than one that cannot work.
    expect(token?.fix).toBeUndefined();
    // A check with no fix has to be actionable by reading.
    expect(token?.detail).toContain('SLACK_BOT_TOKEN');
    expect(token?.detail).toContain('environment');
    // And nothing anywhere on the check may name the setting that does not exist.
    expect(JSON.stringify(token)).not.toContain('secrets.SLACK_BOT_TOKEN');
  });

  it('still points a missing channel at the command that sets it', async () => {
    // The contrast that makes the rule readable: config is settable, so this one
    // keeps its fix.
    const checks = await checksWith({}, 'xoxb-fake');
    const channel = checks.find((c) => c.id === 'ext.slack-report.channel');

    expect(channel?.status).toBe('warn');
    expect(channel?.fix?.command).toBe('pied config set plugins.slack-report.channel "#channel-name"');
    expect(channel?.fix?.automatable).toBe(false);
  });
});
