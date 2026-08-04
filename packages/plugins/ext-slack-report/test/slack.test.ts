import { describe, expect, it } from 'vitest';
import { formatReport } from '../src/slack.js';
import type { PublishEvent } from '@pied/plugin-api';

function makeEvent(overrides: Partial<PublishEvent> = {}): PublishEvent {
  return {
    agentId: 'agent-1',
    taskId: 'task-42',
    changedFiles: ['file1.ts', 'file2.ts'],
    at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('formatReport', () => {
  it('includes the task id', () => {
    const report = formatReport(makeEvent({ taskId: 'bug-123' }));
    expect(report).toContain('`bug-123`');
  });

  it('includes the file count', () => {
    const report = formatReport(makeEvent({ changedFiles: ['a.ts', 'b.ts', 'c.ts'] }));
    expect(report).toContain('*Files changed:* 3');
  });

  it('samples the first five files', () => {
    const files = ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'];
    const report = formatReport(makeEvent({ changedFiles: files }));
    for (const f of files) {
      expect(report).toContain(`\`${f}\``);
    }
  });

  it('truncates to five files and shows the remainder count', () => {
    const files = ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts', 'g.ts'];
    const report = formatReport(makeEvent({ changedFiles: files }));
    expect(report).toContain('`e.ts`');
    expect(report).not.toContain('`f.ts`');
    expect(report).toContain('and 2 more');
  });

  it('handles zero changed files', () => {
    const report = formatReport(makeEvent({ changedFiles: [] }));
    expect(report).toContain('*Files changed:* 0');
    expect(report).not.toContain('more');
  });

  it('escapes nothing, since filenames are in backticks', () => {
    const report = formatReport(makeEvent({ changedFiles: ['<script>.ts'] }));
    expect(report).toContain('`<script>.ts`');
  });
});
