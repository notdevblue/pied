import { describe, expect, it } from 'vitest';
import type { DoctorCheck, ExtensionContext, PluginHostApi } from '@pied/plugin-api';
import plugin from '../src/index.js';

/**
 * Neither token check carries a fix, and neither can.
 *
 * `set SENTRY_AUTH_TOKEN=<your-token>` was cmd syntax handed to whichever shell
 * the user is in: git-bash reads it as `set` on positional parameters and changes
 * no environment at all, and PowerShell cannot even parse `<`. The repository has
 * already paid for a shell-specific fix once — `appendLineCommand` exists because
 * `echo x >> file` corrupted a UTF-8 file under PowerShell 5.1 while the check
 * kept failing.
 *
 * And a variable set in the user's shell is not the environment the daemon is
 * running in, so even the shell it was written for leaves the check where it was.
 * Both halves of a fix are missing, so the detail carries the whole answer.
 */

function checksWith(
  config: Record<string, unknown>,
  token?: string,
): Promise<readonly DoctorCheck[]> {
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

describe('ext-sentry doctor', () => {
  it('offers no fix for a missing secret, and says where one is read from instead', async () => {
    const checks = await checksWith({});
    const token = checks.find((c) => c.id === 'ext.sentry.token');

    expect(token?.status).toBe('warn');
    expect(token?.fix).toBeUndefined();
    expect(token?.detail).toContain('SENTRY_AUTH_TOKEN');
    expect(token?.detail).toContain('environment');
    // No shell's syntax gets baked in, because this runs under three of them.
    expect(JSON.stringify(token)).not.toContain('set SENTRY_AUTH_TOKEN=');
  });

  it('still points a missing org at the command that sets it', async () => {
    // The contrast that makes the rule readable: config is settable, so this one
    // keeps its fix.
    const checks = await checksWith({}, 'sntrys-fake');
    const org = checks.find((c) => c.id === 'ext.sentry.org');

    expect(org?.status).toBe('warn');
    expect(org?.fix?.command).toBe('pied config set plugins.sentry.org <org-slug>');
    expect(org?.fix?.automatable).toBe(false);
  });
});
