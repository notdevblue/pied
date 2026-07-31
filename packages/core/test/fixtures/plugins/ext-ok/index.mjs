/** Registers one of each contribution point, and a hook that throws on purpose. */
export default {
  apiVersion: 1,
  activate(ctx) {
    ctx.registerMcpServer('fixture-mcp', { command: 'node', args: ['-e', ''] }, 'orchestrator');
    ctx.registerOrchestratorTool(
      { name: 'fixture_tool', description: 'noop', inputSchema: { type: 'object' } },
      async () => ({ ok: true }),
    );
    // A hook that throws must not stop other extensions' hooks from running.
    ctx.onPublished(() => {
      throw new Error('deliberate hook failure');
    });
    globalThis.__piedFixtureActivated = (globalThis.__piedFixtureActivated ?? 0) + 1;
  },
};
