/**
 * What the CLI actually wrote, kept only so a failure can be explained.
 *
 * The SDK talks to `claude` over stream-json on stdout and parses every line
 * with `JSON.parse`. One plain sentence on that stream — a notice, a banner, a
 * first-run message — throws a SyntaxError out of the SDK's transport, and the
 * only thing that reached the event log was the SyntaxError's own text:
 * `Unexpected token 'C', "Claude con"... is not valid JSON`. Node truncates the
 * snippet to about ten characters, the real line was never stored anywhere, and
 * nobody could say afterwards what the CLI had been trying to tell us.
 *
 * Two rules shape what is kept, and both are structural rather than a filter:
 *
 *  - **Only lines stream-json would reject.** Every assistant message, tool
 *    input and tool result on that stream is a JSON object, so skipping lines
 *    that start with `{` excludes the conversation itself by construction. That
 *    is the part that can carry a token the agent happened to read, and it is
 *    excluded because of what it is, not because a pattern matched it. There is
 *    no redactor here on purpose: a hand-written `sk-…|ghp_…|bearer` matcher
 *    misses most real secrets while looking like a boundary, which is the one
 *    thing this repository refuses to ship.
 *  - **Bounded, from the end.** Same shape and same 2000 as the core's `tail`
 *    for a failed validation: the useful half of a failure is the last half.
 *    `tail` is duplicated here rather than imported because a plugin may import
 *    `@pied/plugin-api` and nothing else in this repo.
 */

const MAX_DIAGNOSTIC_CHARS = 2000;

/** How much of the offending line is worth putting in front of the user. */
const MAX_HEADLINE_CHARS = 200;

/** Last `max` characters, so a failure report carries the error and not the banner. */
export function tail(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `...${trimmed.slice(-max)}`;
}

/** A stream-json line is a JSON object. Anything else is the CLI talking out of turn. */
export function isStreamJsonLine(line: string): boolean {
  return line.trimStart().startsWith('{');
}

/**
 * Was this the CLI writing something unreadable, rather than any other failure?
 *
 * The tap is the primary evidence and `SyntaxError` is the fallback, in that
 * order. The error does reach us unwrapped today — the SDK's `Stream.error`
 * rejects with the original object — but that is an implementation detail of a
 * dependency, and a truncated JSON line would throw the same SyntaxError while
 * leaving the tap with nothing to show. Matching the message text was rejected:
 * `is not valid JSON` is V8 wording, not a contract.
 */
export function isUnreadableOutput(err: unknown, sawPlainStdout: boolean): boolean {
  return sawPlainStdout || err instanceof SyntaxError;
}

export class ProviderOutput {
  /** Whatever follows the last newline seen so far — a line the CLI has not finished. */
  #partial = '';
  #plain = '';
  #stderr = '';

  noteStdout(chunk: string): void {
    const lines = (this.#partial + chunk).split('\n');
    this.#partial = lines.pop() ?? '';
    for (const line of lines) this.#notePlain(line);
  }

  noteStderr(chunk: string): void {
    this.#stderr = tail(this.#stderr + chunk, MAX_DIAGNOSTIC_CHARS);
  }

  #notePlain(line: string): void {
    if (line.trim().length === 0 || isStreamJsonLine(line)) return;
    this.#plain = tail(`${this.#plain}\n${line}`, MAX_DIAGNOSTIC_CHARS);
  }

  /**
   * The unreadable lines, including one the CLI never terminated.
   *
   * A process that prints a sentence and dies leaves no trailing newline, and
   * readline still yields that last line — so the case the report is written
   * against is exactly the one a newline-only tap would miss.
   */
  get plainStdout(): string {
    const trailing = isStreamJsonLine(this.#partial) ? '' : this.#partial;
    return tail(`${this.#plain}\n${trailing}`, MAX_DIAGNOSTIC_CHARS);
  }

  get sawPlainStdout(): boolean {
    return this.plainStdout.length > 0;
  }

  /** One line for a person reading the feed; the rest is in the daemon log. */
  get headline(): string {
    const first = this.plainStdout.split('\n').find((l) => l.trim().length > 0) ?? '';
    const trimmed = first.trim();
    return trimmed.length <= MAX_HEADLINE_CHARS
      ? trimmed
      : `${trimmed.slice(0, MAX_HEADLINE_CHARS)}...`;
  }

  /**
   * Meta for one `logger` line. Empty halves are omitted rather than logged as
   * `""`, so the presence of a key means something was actually captured.
   */
  diagnostic(): Record<string, string> {
    const stdout = this.plainStdout;
    const stderr = tail(this.#stderr, MAX_DIAGNOSTIC_CHARS);
    return {
      ...(stdout.length === 0 ? {} : { stdout }),
      ...(stderr.length === 0 ? {} : { stderr }),
    };
  }
}
