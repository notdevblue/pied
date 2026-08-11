import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PLAN_SCHEMA,
  PlanParseError,
  parsePlanFile,
  parseTaskSpecs,
} from '../src/orchestrator/plan-schema.js';
import { schemaFor } from '../src/schema/index.js';

/**
 * `pied propose --file` trusted its input, and both `{}` and `{"tasks":[{}]}`
 * came back "proposed" — a plan id for work that could never run, discovered at
 * approval time or not at all. Same rule `parsePlan` states from the
 * orchestrator's side: telling someone five agents are coming when four are is
 * worse than failing.
 */

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const TASK = {
  taskId: 't1',
  title: 'a task',
  instruction: 'do the thing',
  provider: 'claude',
};

describe('reading a hand-written plan', () => {
  it('refuses the two shapes that used to pass', () => {
    expect(() => parsePlanFile({})).toThrow(PlanParseError);
    expect(() => parsePlanFile({ tasks: [{}] })).toThrow(PlanParseError);
    // And says which task and what about it, not just "invalid".
    expect(() => parsePlanFile({ tasks: [{}] })).toThrow(/task 0 has no taskId/);
  });

  it('takes an array, which is what every file in plans/ is', () => {
    expect(parsePlanFile([TASK]).tasks).toEqual([TASK]);
  });

  it('takes {tasks, note}, which is the only way to set a note from a file', () => {
    const plan = parsePlanFile({ tasks: [TASK], note: 'split by package' });
    expect(plan.note).toBe('split by package');
    expect(plan.tasks).toHaveLength(1);
  });

  it('names the task by its title once it has one', () => {
    expect(() => parsePlanFile([{ ...TASK, instruction: '' }])).toThrow(
      /task 0 \("a task"\) has no instruction/,
    );
  });

  it('refuses a field no task has, because that is what a typo looks like', () => {
    // `{"task": "..."}` and `{"tasks":[{"prompt":"..."}]}` are the shapes someone
    // guessing reaches for, and silently ignoring them would dispatch an agent
    // with none of what was written for it.
    expect(() => parsePlanFile([{ ...TASK, prompt: 'x' }])).toThrow(/no such field: prompt/);
  });

  it('refuses two tasks sharing a taskId', () => {
    // `WorkspaceProvider.acquire` keys a worktree by task id, so this is two
    // agents editing one checkout — which nothing downstream would report.
    expect(() => parseTaskSpecs([TASK, { ...TASK, title: 'another' }])).toThrow(/reuses taskId/);
  });

  it('requires a provider rather than choosing one', () => {
    // `codex` carries guard: none. Which provider runs a task is a decision about
    // what happens to work nobody has read, so a default here would be Pied making
    // it on the author's behalf.
    const { provider, ...withoutProvider } = TASK;
    expect(provider).toBeTruthy();
    expect(() => parseTaskSpecs([withoutProvider])).toThrow(/has no provider/);
  });

  it('keeps every optional field a task may carry', () => {
    const full = {
      ...TASK,
      model: 'opus',
      effort: 'high',
      validateCommand: 'npm test',
      expectedFiles: ['a.ts', 'b.ts'],
    };
    expect(parseTaskSpecs([full])[0]).toEqual(full);
  });

  it('refuses an empty plan and one past the bound the orchestrator has', () => {
    expect(() => parseTaskSpecs([])).toThrow(/no tasks/);
    const many = Array.from({ length: 21 }, (_, i) => ({ ...TASK, taskId: `t${i}` }));
    expect(() => parseTaskSpecs(many)).toThrow(/at most 20/);
  });
});

describe('the two plan shapes, and which is which', () => {
  /**
   * They are deliberately different documents and the bug was that nothing said
   * so. `PLAN_SCHEMA` is a *model's* answer, and it carries no provider, model or
   * taskId because choosing those is choosing what the work costs — the core fills
   * them in. A `--file` plan is a *person's*, so it names all four.
   */
  it('keeps the orchestrator schema free of the fields a person supplies', () => {
    const item = (PLAN_SCHEMA['properties'] as Record<string, Record<string, unknown>>)['tasks']![
      'items'
    ] as Record<string, unknown>;
    const props = Object.keys(item['properties'] as Record<string, unknown>);
    for (const field of ['taskId', 'provider', 'model']) {
      expect(props, `${field} must not be a model's to choose`).not.toContain(field);
    }
  });

  it('publishes the file shape under a name that exists', () => {
    // The hint used to say `pied schema protocol`, which has no task shape in it —
    // following it cost a command and answered nothing.
    const schema = schemaFor('task') as { oneOf: unknown[]; $defs: Record<string, unknown> };
    const task = schema.$defs['task'] as { required: string[]; properties: object };
    expect(task.required).toEqual(['taskId', 'title', 'instruction', 'provider']);
    // Both accepted forms are described, or the object form is folklore.
    expect(schema.oneOf).toHaveLength(2);
  });

  it('accepts every field the published schema declares, and no others', () => {
    // The schema and the parser are in two files, so this is what stops them from
    // drifting into disagreement about what a task is.
    const schema = schemaFor('task') as { $defs: Record<string, { properties: object }> };
    const declared = Object.keys(schema.$defs['task']!.properties);
    const built = parseTaskSpecs([
      Object.fromEntries(
        declared.map((k) => [k, k === 'expectedFiles' ? ['x.ts'] : `${k}-value`]),
      ),
    ])[0]!;
    expect(Object.keys(built).sort()).toEqual([...declared].sort());
  });
});

describe('the plans this repository ships', () => {
  it('parses every file under plans/, which is what they are for', () => {
    // They are documented as `pied propose --file` inputs, so a validator they do
    // not satisfy is a validator that is wrong about the format.
    const dir = join(REPO, 'plans');
    const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const plan = parsePlanFile(JSON.parse(readFileSync(join(dir, f), 'utf8')));
      expect(plan.tasks.length, f).toBeGreaterThan(0);
    }
  });
});
