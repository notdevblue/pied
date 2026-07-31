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
