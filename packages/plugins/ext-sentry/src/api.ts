/**
 * Sentry API client — read-only operations only.
 *
 * Uses the Sentry Web API directly rather than a CLI, since Sentry does not
 * have a first-party CLI comparable to glab.
 */

export interface SentryConfig {
  readonly org: string;
  readonly project?: string;
  readonly baseUrl: string;
  readonly token: string;
}

export interface SentryIssue {
  readonly id: string;
  readonly shortId: string;
  readonly title: string;
  readonly culprit: string;
  readonly status: string;
  readonly level: string;
  readonly count: string;
  readonly userCount: number;
  readonly firstSeen: string;
  readonly lastSeen: string;
  readonly permalink: string;
  readonly metadata: Record<string, unknown>;
}

export interface SentryEvent {
  readonly eventID: string;
  readonly title: string;
  readonly message: string;
  readonly dateCreated: string;
  readonly context: Record<string, unknown>;
  readonly tags: Array<{ key: string; value: string }>;
  readonly entries: unknown[];
}

export interface FetchResult<T> {
  readonly ok: true;
  readonly data: T;
}

export interface FetchError {
  readonly ok: false;
  readonly error: string;
}

export type ApiResult<T> = FetchResult<T> | FetchError;

/**
 * Parse a Sentry issue reference into org, project, and issue id.
 *
 * Accepts:
 *   - Full URL: https://sentry.io/organizations/myorg/issues/12345/
 *   - Full URL: https://sentry.io/issues/12345/ (when org/project configured)
 *   - Short id: PROJECT-123 (uses configured org)
 *   - Numeric id: 12345 (uses configured org and project)
 */
export function parseIssueRef(
  ref: string,
  config: { org?: string; project?: string; baseUrl: string },
): { org: string; issueId: string } | { error: string } {
  const trimmed = ref.trim();

  // Try URL first
  const urlParsed = parseIssueUrl(trimmed);
  if (urlParsed) {
    return urlParsed;
  }

  // Short id format: PROJECT-123
  const shortMatch = /^([A-Za-z0-9_-]+)-(\d+)$/i.exec(trimmed);
  if (shortMatch) {
    if (!config.org) {
      return { error: 'short id requires plugins.sentry.org to be configured' };
    }
    // Short ids are looked up directly — Sentry resolves them to numeric ids
    return { org: config.org, issueId: trimmed };
  }

  // Numeric id only
  if (/^\d+$/.test(trimmed)) {
    if (!config.org) {
      return { error: 'numeric id requires plugins.sentry.org to be configured' };
    }
    return { org: config.org, issueId: trimmed };
  }

  return { error: `cannot parse "${ref}" as a Sentry issue id or URL` };
}

/**
 * Extract org and issue id from a Sentry issue URL.
 */
export function parseIssueUrl(url: string): { org: string; issueId: string } | undefined {
  // https://sentry.io/organizations/myorg/issues/12345/
  // https://sentry.example.com/organizations/myorg/issues/12345/
  const orgMatch = /\/organizations\/([^/]+)\/issues\/(\d+)/i.exec(url);
  if (orgMatch?.[1] && orgMatch[2]) {
    return { org: orgMatch[1], issueId: orgMatch[2] };
  }

  // https://myorg.sentry.io/issues/12345/ (org subdomain style)
  const subdomainMatch = /^https?:\/\/([^.]+)\.sentry\.io\/issues\/(\d+)/i.exec(url);
  if (subdomainMatch?.[1] && subdomainMatch[2]) {
    return { org: subdomainMatch[1], issueId: subdomainMatch[2] };
  }

  return undefined;
}

export class SentryApi {
  readonly #config: SentryConfig;

  constructor(config: SentryConfig) {
    this.#config = config;
  }

  /**
   * Fetch an issue by id (numeric) or short id (PROJECT-123).
   */
  async getIssue(issueId: string): Promise<ApiResult<SentryIssue>> {
    const url = `${this.#config.baseUrl}/api/0/issues/${issueId}/`;
    return this.#fetch<SentryIssue>(url);
  }

  /**
   * Fetch recent events for an issue.
   */
  async getIssueEvents(issueId: string, limit = 5): Promise<ApiResult<SentryEvent[]>> {
    const url = `${this.#config.baseUrl}/api/0/issues/${issueId}/events/?limit=${limit}`;
    return this.#fetch<SentryEvent[]>(url);
  }

  /**
   * Test connectivity and token validity.
   */
  async testAuth(): Promise<ApiResult<{ user: string }>> {
    const url = `${this.#config.baseUrl}/api/0/`;
    const result = await this.#fetch<{ user?: { email?: string; name?: string } }>(url);
    if (!result.ok) return result;
    const user = result.data.user?.email ?? result.data.user?.name ?? 'authenticated';
    return { ok: true, data: { user } };
  }

  async #fetch<T>(url: string): Promise<ApiResult<T>> {
    try {
      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${this.#config.token}`,
          'Content-Type': 'application/json',
        },
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        if (response.status === 401) {
          return { ok: false, error: 'invalid or expired token' };
        }
        if (response.status === 403) {
          return { ok: false, error: 'token lacks required scopes (need project:read, event:read)' };
        }
        if (response.status === 404) {
          return { ok: false, error: 'issue not found' };
        }
        return { ok: false, error: `HTTP ${response.status}: ${text.slice(0, 200)}` };
      }

      const data = (await response.json()) as T;
      return { ok: true, data };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `fetch failed: ${msg}` };
    }
  }
}
