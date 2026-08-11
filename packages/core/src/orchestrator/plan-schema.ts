import type { TaskSpec } from '@pied/shared';

/**
 * The contract between the orchestrator and the core.
 *
 * The orchestrator is an ordinary agent session with a schema attached, not a
 * bespoke tool-calling harness. That keeps it provider-agnostic — anything that
 * can honour a JSON Schema can host it — and it means the question round trip,
 * the tab UI, and the event log all work for it with no special cases.
 */
export const PLAN_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['tasks'],
  properties: {
    tasks: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'instruction'],
        properties: {
          title: {
            type: 'string',
            description: 'Short label for the tab, under 60 characters',
          },
          instruction: {
            type: 'string',
            description:
              'The complete brief for one worker agent. It will not see the original request or the other tasks, so repeat any context it needs.',
          },
          expectedFiles: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Repo-relative paths this task is likely to touch. Used to warn about overlap before any work starts.',
          },
          validateCommand: {
            type: 'string',
            description:
              'Shell command that proves the change works, re-run automatically if another agent publishes first.',
          },
        },
      },
    },
    note: {
      type: 'string',
      description: 'One or two sentences on how the work was split, shown above the tasks.',
    },
  },
};

export interface ProposedTask {
  readonly title: string;
  readonly instruction: string;
  readonly expectedFiles?: readonly string[];
  readonly validateCommand?: string;
}

export interface ProposedPlan {
  readonly tasks: readonly ProposedTask[];
  readonly note?: string;
}

export class PlanParseError extends Error {}

/**
 * Validate what came back before turning it into agents.
 *
 * A malformed plan must fail loudly here. Silently dropping a task would leave
 * the user believing five bugs were dispatched when four were.
 */
export function parsePlan(raw: unknown): ProposedPlan {
  if (typeof raw !== 'object' || raw === null) {
    throw new PlanParseError('the orchestrator returned no structured plan');
  }
  const tasks = (raw as { tasks?: unknown }).tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new PlanParseError('the plan contains no tasks');
  }

  const parsed: ProposedTask[] = tasks.map((t, i) => {
    if (typeof t !== 'object' || t === null) {
      throw new PlanParseError(`task ${i} is not an object`);
    }
    const o = t as Record<string, unknown>;
    if (typeof o['title'] !== 'string' || o['title'].length === 0) {
      throw new PlanParseError(`task ${i} has no title`);
    }
    if (typeof o['instruction'] !== 'string' || o['instruction'].length === 0) {
      throw new PlanParseError(`task ${i} ("${o['title']}") has no instruction`);
    }
    const files = o['expectedFiles'];
    const validate = o['validateCommand'];
    return {
      title: o['title'],
      instruction: o['instruction'],
      ...(Array.isArray(files) ? { expectedFiles: files.filter((f) => typeof f === 'string') } : {}),
      ...(typeof validate === 'string' && validate.length > 0
        ? { validateCommand: validate }
        : {}),
    };
  });

  const note = (raw as { note?: unknown }).note;
  return {
    tasks: parsed,
    ...(typeof note === 'string' && note.length > 0 ? { note } : {}),
  };
}

/**
 * A plan somebody wrote by hand, which is a different document from the one a
 * model answers with.
 *
 * `PLAN_SCHEMA` above is the orchestrator's output: `{tasks:[{title, instruction,
 * …}]}`, with no `provider`, no `model` and no `taskId`, because the core fills
 * those in (`toTaskSpecs`) — choosing a provider or a model is choosing what the
 * work costs, and that is not a decision to take from a model's reply. A file
 * handed to `pied propose --file` is the opposite: a person wrote it, so it names
 * all four. The two shapes coexist on purpose and are not to be unified; what was
 * wrong was that nothing said so and nothing checked either.
 *
 * The array is the canonical form (`plans/*.json` are all arrays). The object form
 * exists because `plan.propose` carries a `note` that the CLI could otherwise
 * never set, and because anyone who has read `PLAN_SCHEMA` will try it.
 */
export interface PlanFile {
  readonly tasks: readonly TaskSpec[];
  readonly note?: string;
}

export function parsePlanFile(raw: unknown): PlanFile {
  if (Array.isArray(raw)) return { tasks: parseTaskSpecs(raw) };
  if (typeof raw !== 'object' || raw === null) {
    throw new PlanParseError(
      'a plan file is an array of tasks, or an object with a "tasks" array',
    );
  }
  const o = raw as Record<string, unknown>;
  if (!Array.isArray(o['tasks'])) {
    throw new PlanParseError(
      Object.keys(o).length === 0
        ? 'the file is an empty object; a plan file is an array of tasks, or an object with a "tasks" array'
        : `no "tasks" array in the file (it has: ${Object.keys(o).join(', ')})`,
    );
  }
  const note = o['note'];
  if (note !== undefined && typeof note !== 'string') {
    throw new PlanParseError('"note" is a string');
  }
  return {
    tasks: parseTaskSpecs(o['tasks']),
    ...(typeof note === 'string' && note.length > 0 ? { note } : {}),
  };
}

/** Every field a task may carry. Anything else is a typo, and is refused as one. */
const TASK_KEYS: readonly string[] = [
  'taskId',
  'title',
  'instruction',
  'provider',
  'model',
  'effort',
  'validateCommand',
  'expectedFiles',
];

const MAX_TASKS = 20;

/**
 * Turn whatever was handed over into tasks, or say why it is not a plan.
 *
 * `plan.propose` used to trust its argument: the CLI cast `JSON.parse` to
 * `TaskSpec[]`, the MCP tool declares `tasks` as an array and nothing about what
 * is in one, and both `{}` and `{"tasks":[{}]}` came back "proposed" — a plan id
 * for work that could never run, discovered at approval time or not at all. It is
 * the same rule `parsePlan` states from the other direction: telling someone five
 * agents are coming when four are is worse than failing.
 *
 * `taskId` and `provider` are required rather than defaulted. A generated id is a
 * new way to fail — `WorkspaceProvider.acquire` keys a worktree by it, so two
 * tasks sharing one silently share a workspace, which is why duplicates are
 * refused here too — and a defaulted provider would be Pied choosing what a
 * hand-written plan costs to run.
 */
export function parseTaskSpecs(raw: unknown): TaskSpec[] {
  if (!Array.isArray(raw)) throw new PlanParseError('"tasks" is an array of tasks');
  if (raw.length === 0) throw new PlanParseError('the plan contains no tasks');
  if (raw.length > MAX_TASKS) {
    throw new PlanParseError(`a plan holds at most ${MAX_TASKS} tasks; this one has ${raw.length}`);
  }

  const seen = new Set<string>();
  const tasks = raw.map((entry, i) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new PlanParseError(`task ${i} is not an object`);
    }
    const o = entry as Record<string, unknown>;
    const where = typeof o['title'] === 'string' && o['title'].length > 0
      ? `task ${i} ("${o['title']}")`
      : `task ${i}`;

    const unknown = Object.keys(o).filter((k) => !TASK_KEYS.includes(k));
    if (unknown.length > 0) {
      throw new PlanParseError(
        `${where} has no such field: ${unknown.join(', ')} (a task takes ${TASK_KEYS.join(', ')})`,
      );
    }
    for (const key of ['taskId', 'title', 'instruction', 'provider'] as const) {
      if (typeof o[key] !== 'string' || (o[key] as string).length === 0) {
        throw new PlanParseError(`${where} has no ${key}`);
      }
    }
    for (const key of ['model', 'effort', 'validateCommand'] as const) {
      if (o[key] !== undefined && (typeof o[key] !== 'string' || (o[key] as string).length === 0)) {
        throw new PlanParseError(`${where}: ${key} is a non-empty string when present`);
      }
    }
    const files = o['expectedFiles'];
    if (files !== undefined && (!Array.isArray(files) || files.some((f) => typeof f !== 'string'))) {
      throw new PlanParseError(`${where}: expectedFiles is an array of repo-relative paths`);
    }

    const taskId = o['taskId'] as string;
    if (seen.has(taskId)) {
      throw new PlanParseError(
        `${where} reuses taskId "${taskId}"; a workspace is acquired by task id, so two tasks sharing one would share a worktree`,
      );
    }
    seen.add(taskId);

    return {
      taskId,
      title: o['title'] as string,
      instruction: o['instruction'] as string,
      provider: o['provider'] as string,
      ...(o['model'] === undefined ? {} : { model: o['model'] as string }),
      ...(o['effort'] === undefined ? {} : { effort: o['effort'] as string }),
      ...(o['validateCommand'] === undefined
        ? {}
        : { validateCommand: o['validateCommand'] as string }),
      ...(files === undefined ? {} : { expectedFiles: files as string[] }),
    };
  });
  return tasks;
}

export function toTaskSpecs(
  plan: ProposedPlan,
  provider: string,
  model: string | undefined,
  idFor: (index: number) => string,
): TaskSpec[] {
  return plan.tasks.map((t, i) => ({
    taskId: idFor(i),
    title: t.title,
    instruction: t.instruction,
    provider,
    ...(model === undefined ? {} : { model }),
    ...(t.expectedFiles === undefined ? {} : { expectedFiles: t.expectedFiles }),
    ...(t.validateCommand === undefined ? {} : { validateCommand: t.validateCommand }),
  }));
}
