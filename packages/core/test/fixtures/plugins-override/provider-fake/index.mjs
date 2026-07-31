/** Same id as the bundled fixture — a later search dir must win. */
export default {
  apiVersion: 1,
  createAdapter() {
    return {
      capabilities: { midRunQuestions: false, toolApproval: false, resume: false, interrupt: false, steer: false, structuredOutput: false, customTools: false, guard: 'none' },
      async probe() { return { available: true, version: 'override-1', models: [], issues: [] }; },
      async start() { throw new Error('not used'); },
    };
  },
};
