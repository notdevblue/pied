import type { UserResponse } from '@pied/plugin-api';

/**
 * What a user's decision becomes for the SDK.
 *
 * The shape here is the whole reason this is a separate, tested function.
 * `updatedInput` is the input the tool actually runs with — not a patch merged
 * over the original. Approving with `{}` therefore does not mean "no changes",
 * it means "run this tool with no arguments", and `Bash` then throws
 * `Cannot read properties of undefined` deep inside the SDK. That error came
 * back as the command's own output, so the model concluded it had written the
 * command wrong and retried spelling variations until it gave up.
 */
export type Decision =
  | { readonly behavior: 'allow'; readonly updatedInput: Record<string, unknown> }
  | { readonly behavior: 'deny'; readonly message: string };

export interface PendingRequest {
  /** Exactly what the model asked to run. */
  readonly input: Record<string, unknown>;
  /** Set for AskUserQuestion: the question text the answer must be keyed by. */
  readonly question?: string;
}

export function decide(pending: PendingRequest, response: UserResponse): Decision {
  switch (response.type) {
    case 'approve':
      // Unchanged, deliberately: an approval approves *this* invocation.
      return { behavior: 'allow', updatedInput: pending.input };

    case 'deny':
      return {
        behavior: 'deny',
        message: response.message ?? 'The user declined this action.',
      };

    case 'answer':
      // AskUserQuestion reads the answer out of its own input, keyed by the
      // question text. A bare `{answer: "..."}` is accepted and carries nothing
      // the model ever looks at.
      return {
        behavior: 'allow',
        updatedInput:
          pending.question === undefined
            ? { ...pending.input, answers: { answer: response.text } }
            : { ...pending.input, answers: { [pending.question]: response.text } },
      };
  }
}
