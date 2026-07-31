/**
 * Diagnostics contract.
 *
 * Every check that fails or warns MUST carry a `fix` describing the next command
 * to run. `pied doctor --json` is designed to be consumed by an AI agent that
 * loops "diagnose -> run fix -> diagnose again" until `ok`, so a check without a
 * fix is a dead end for that loop.
 */

export type DoctorStatus = 'pass' | 'warn' | 'fail';

export interface DoctorFix {
  /** Exact shell command that resolves the problem. */
  readonly command: string;
  /**
   * `false` means an AI agent must NOT run this on the user's behalf — browser
   * OAuth logins, credential entry, multi-gigabyte first syncs. The agent should
   * surface the command and stop.
   */
  readonly automatable: boolean;
  /** Why it is not automatable. Required when `automatable` is false. */
  readonly reason?: string;
}

export interface DoctorCheck {
  /** Stable dotted id, e.g. `provider.claude.auth`. Used as a machine key. */
  readonly id: string;
  readonly status: DoctorStatus;
  /** One-line human/AI readable explanation of the observed state. */
  readonly detail: string;
  readonly fix?: DoctorFix;
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly checks: readonly DoctorCheck[];
}
