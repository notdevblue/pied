import type { HostTool, ToolDefinition } from '@pied/plugin-api';
import { PLAN_SCHEMA, parsePlan, type ProposedPlan } from './plan-schema.js';

/**
 * The plan, as a tool the orchestrator calls rather than as the shape its last
 * message must take.
 *
 * An `outputSchema` makes every turn a plan. That is correct for a session that
 * exists to answer one question and stop, and wrong for a conversation: asked
 * "what does this package do", a schema-bound orchestrator has no legal way to
 * answer — it emits a plan nobody wanted, or it fails to match and the agent
 * dies. Moving the plan to a tool leaves prose as the ordinary end of a turn and
 * makes proposing an explicit act.
 *
 * The schema is the same one, reused rather than copied: a second description of
 * a task is a second thing to keep in step with `toTaskSpecs`.
 */
export const PROPOSE_PLAN_TOOL: ToolDefinition = {
  name: 'propose_plan',
  description:
    'Propose a set of tasks for coding agents to carry out. Call this once you know how the ' +
    'work should be split and you have read enough of the project to be specific. Do NOT call ' +
    'it to answer a question, to think out loud, or to confirm you understood — say those in ' +
    'your reply. Nothing starts when you call this: the user reads the proposal and approves ' +
    'or rejects it, so a proposal is a suggestion, not a dispatch. Call it again with a ' +
    'different split if the user asks for one.',
  inputSchema: PLAN_SCHEMA,
};

/**
 * Wire the tool to whatever actually records a proposal.
 *
 * A malformed plan comes back to the model as an error rather than killing the
 * agent, which is the one thing this path can do that the schema path cannot:
 * there is a session left to correct it. It is still never *partially* accepted
 * — `parsePlan` throws rather than skipping the task it could not read, because
 * telling the user five agents are coming when four are is worse than failing.
 */
export function proposePlanTool(
  propose: (plan: ProposedPlan) => { planId: string; count: number },
): HostTool {
  return {
    definition: PROPOSE_PLAN_TOOL,
    run: async (input: unknown) => {
      let plan: ProposedPlan;
      try {
        plan = parsePlan(input);
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      const { planId, count } = propose(plan);
      return {
        ok: true,
        planId,
        detail:
          `Proposed ${count} task(s). The user has been shown the proposal and decides whether ` +
          `to approve it — do not propose the same split again, and do not report the work as ` +
          `started. Tell them briefly what you proposed and why.`,
      };
    },
  };
}
