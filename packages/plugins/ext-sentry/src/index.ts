import {
  defineExtension,
  type DoctorCheck,
  type ExtensionContext,
  type PluginHostApi,
} from '@pied/plugin-api';
import { parseIssueRef, SentryApi } from './api.js';

/**
 * Sentry integration for Pied.
 *
 * Provides a read-only tool for the orchestrator to fetch issue details when a
 * task references a Sentry issue. This lets the orchestrator plan from the
 * actual error message, stack trace, and context rather than guessing.
 *
 * Write operations (resolving, assigning, commenting) are deliberately omitted.
 * Anything that writes back to Sentry would need to go through
 * requestUserApproval, and that is out of scope here.
 */

interface Config {
  readonly org?: string;
  readonly project?: string;
  readonly baseUrl: string;
}

/**
 * Why the token checks below carry no `fix`.
 *
 * A secret is read from the environment of the process running Pied and from
 * nowhere else, so `pied config set` has no path for one, and the syntax for
 * exporting a variable belongs to whichever shell the user is in. Both halves of
 * a fix are missing, so the detail carries the whole answer — the same shape
 * `project.stateIgnored` uses when it cannot embed a path safely.
 */
const SECRET_HINT =
  'SENTRY_AUTH_TOKEN is read from the environment of the process running Pied — there is no ' +
  '`pied config set` path for a secret — so export it in the shell that starts `pied`. A process ' +
  'already running keeps the environment it was started with, so set it first, then `pied stop`.';

function readConfig(host: PluginHostApi): Config {
  const c = host.config;
  const str = (k: string): string | undefined =>
    typeof c[k] === 'string' && (c[k] as string).length > 0 ? (c[k] as string) : undefined;
  return {
    org: str('org'),
    project: str('project'),
    baseUrl: str('baseUrl') ?? 'https://sentry.io',
  };
}

class Sentry {
  readonly #host: PluginHostApi;
  readonly #config: Config;

  constructor(host: PluginHostApi) {
    this.#host = host;
    this.#config = readConfig(host);
  }

  #getToken(): Promise<string | undefined> {
    return this.#host.secrets.get('SENTRY_AUTH_TOKEN');
  }

  async doctor(): Promise<DoctorCheck[]> {
    const checks: DoctorCheck[] = [];
    const token = await this.#getToken();

    if (!token) {
      checks.push({
        id: 'ext.sentry.token',
        status: 'warn',
        detail: `SENTRY_AUTH_TOKEN is not set, so Sentry features are inactive. ${SECRET_HINT}`,
      });
      return checks;
    }

    if (!this.#config.org) {
      checks.push({
        id: 'ext.sentry.org',
        status: 'warn',
        detail: 'plugins.sentry.org is not configured; Sentry features require an organization',
        fix: {
          command: 'pied config set plugins.sentry.org <org-slug>',
          automatable: false,
          reason: 'The user must choose which Sentry organization to use.',
        },
      });
      return checks;
    }

    const api = new SentryApi({
      org: this.#config.org,
      project: this.#config.project,
      baseUrl: this.#config.baseUrl,
      token,
    });

    const auth = await api.testAuth();
    if (!auth.ok) {
      checks.push({
        id: 'ext.sentry.auth',
        status: 'fail',
        detail: `Sentry authentication failed: ${auth.error}. ${SECRET_HINT}`,
      });
    } else {
      checks.push({
        id: 'ext.sentry.auth',
        status: 'pass',
        detail: `authenticated to ${this.#config.baseUrl} as ${auth.data.user}`,
      });
    }

    return checks;
  }

  /**
   * Fetch a Sentry issue and its recent events for the orchestrator.
   */
  async issue(idOrUrl: string): Promise<unknown> {
    const token = await this.#getToken();
    if (!token) {
      return { error: 'SENTRY_AUTH_TOKEN is not configured' };
    }

    const parsed = parseIssueRef(idOrUrl, this.#config);
    if ('error' in parsed) {
      return { error: parsed.error };
    }

    const api = new SentryApi({
      org: parsed.org,
      project: this.#config.project,
      baseUrl: this.#config.baseUrl,
      token,
    });

    const issue = await api.getIssue(parsed.issueId);
    if (!issue.ok) {
      return { error: issue.error };
    }

    const events = await api.getIssueEvents(parsed.issueId, 3);

    // Return a trimmed view useful for planning
    return {
      id: issue.data.id,
      shortId: issue.data.shortId,
      title: issue.data.title,
      culprit: issue.data.culprit,
      status: issue.data.status,
      level: issue.data.level,
      count: issue.data.count,
      userCount: issue.data.userCount,
      firstSeen: issue.data.firstSeen,
      lastSeen: issue.data.lastSeen,
      permalink: issue.data.permalink,
      metadata: issue.data.metadata,
      recentEvents: events.ok
        ? events.data.map((e) => ({
            eventID: e.eventID,
            title: e.title,
            message: e.message,
            dateCreated: e.dateCreated,
            context: e.context,
            tags: e.tags,
          }))
        : [],
    };
  }
}

export default defineExtension({
  activate(ctx: ExtensionContext, host: PluginHostApi): void {
    const sentry = new Sentry(host);

    ctx.registerDoctorCheck(() => sentry.doctor());

    ctx.registerOrchestratorTool(
      {
        name: 'sentry_issue',
        description:
          'Read a Sentry issue by id, short id, or URL. Use this when the task mentions ' +
          'a Sentry issue (like MYPROJECT-123 or a sentry.io link) so the plan is based ' +
          'on the actual error message, stack trace, and context rather than a guess.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['issue'],
          properties: {
            issue: {
              type: 'string',
              description:
                'Sentry issue reference: numeric id (12345), short id (PROJECT-123), or full URL',
            },
          },
        },
      },
      async (input) => {
        const issue = (input as { issue?: unknown }).issue;
        if (typeof issue !== 'string') return { error: '"issue" must be a string' };
        return sentry.issue(issue);
      },
    );

    host.logger.info('sentry extension active');
  },
});
