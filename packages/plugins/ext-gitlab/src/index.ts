import {
  defineExtension,
  type DoctorCheck,
  type ExtensionContext,
  type PluginHostApi,
  type PublishEvent,
} from '@pied/plugin-api';
import { hostOfRemote, parseAuthenticatedHosts, run } from './shell.js';

/**
 * GitLab support via the `glab` CLI.
 *
 * GitLab is a forge, not a version control system, so this is an extension
 * rather than a `vcs` plugin — `vcs-git` already pushes to a GitLab remote just
 * fine. What GitLab adds is the layer above the push: merge requests, and issues
 * worth planning from.
 *
 * Opening a merge request is irreversible and outward-facing, so it goes through
 * `requestUserApproval` for the same reason a push does. The extension never
 * sends anything on its own.
 */

interface Config {
  readonly createMergeRequest: boolean;
  readonly targetBranch?: string;
  readonly draft: boolean;
  readonly remote: string;
}

function readConfig(host: PluginHostApi): Config {
  const c = host.config;
  const bool = (k: string, dflt: boolean): boolean =>
    typeof c[k] === 'boolean' ? (c[k] as boolean) : dflt;
  const str = (k: string): string | undefined => (typeof c[k] === 'string' ? (c[k] as string) : undefined);
  return {
    createMergeRequest: bool('createMergeRequest', true),
    ...(str('targetBranch') === undefined ? {} : { targetBranch: str('targetBranch')! }),
    draft: bool('draft', true),
    remote: str('remote') ?? 'origin',
  };
}

class GitLab {
  readonly #host: PluginHostApi;
  readonly #config: Config;

  constructor(host: PluginHostApi) {
    this.#host = host;
    this.#config = readConfig(host);
  }

  get #dir(): string {
    return this.#host.paths.projectDir;
  }

  /** The GitLab host this project pushes to, or undefined if it is not GitLab. */
  async projectHost(): Promise<string | undefined> {
    const remote = await run('git', ['remote', 'get-url', this.#config.remote], this.#dir);
    if (remote.code !== 0) return undefined;
    const host = hostOfRemote(remote.stdout);
    if (!host) return undefined;

    // Don't guess from the hostname — "gitlab" is not required to appear in it,
    // and a self-hosted instance can be called anything. Ask glab which hosts it
    // knows about instead.
    const status = await run('glab', ['auth', 'status'], this.#dir);
    const known = `${status.stdout}\n${status.stderr}`;
    return known.toLowerCase().includes(host) ? host : undefined;
  }

  async doctor(): Promise<DoctorCheck[]> {
    const checks: DoctorCheck[] = [];

    const version = await run('glab', ['--version'], this.#dir);
    if (version.code !== 0) {
      checks.push({
        id: 'ext.gitlab.cli',
        status: 'warn',
        detail: 'the `glab` command is not on PATH, so GitLab features are inactive',
        fix: {
          command: 'winget install --id GitLab.GLab',
          automatable: false,
          reason: 'Installing system software is the user’s call.',
        },
      });
      return checks;
    }

    const remote = await run('git', ['remote', 'get-url', this.#config.remote], this.#dir);
    const host = remote.code === 0 ? hostOfRemote(remote.stdout) : undefined;
    if (!host) {
      // Not an error: most projects are not GitLab projects, and the extension
      // simply stays quiet for them.
      checks.push({
        id: 'ext.gitlab.remote',
        status: 'pass',
        detail: `no "${this.#config.remote}" remote to inspect; GitLab features inactive`,
      });
      return checks;
    }

    const status = await run('glab', ['auth', 'status'], this.#dir);
    const authed = parseAuthenticatedHosts(`${status.stdout}\n${status.stderr}`);
    if (authed.includes(host)) {
      checks.push({
        id: 'ext.gitlab.auth',
        status: 'pass',
        detail: `glab is logged in to ${host}`,
      });
    } else if (`${status.stdout}${status.stderr}`.toLowerCase().includes(host)) {
      checks.push({
        id: 'ext.gitlab.auth',
        status: 'fail',
        detail: `glab knows ${host} but is not logged in to it, so merge requests will fail`,
        fix: {
          command: `glab auth login --hostname ${host}`,
          automatable: false,
          reason: 'Logging in needs a token or a browser — the user has to do it.',
        },
      });
    } else {
      checks.push({
        id: 'ext.gitlab.host',
        status: 'pass',
        detail: `${host} is not a GitLab host glab knows about; GitLab features inactive`,
      });
    }
    return checks;
  }

  /**
   * Offer to open a merge request for a branch that was just published.
   *
   * Runs only after the user has already approved the push, and then asks again
   * — pushing a branch and announcing it to a team are different decisions, and
   * the second one is the one that notifies people.
   */
  async onPublished(event: PublishEvent, ctx: ExtensionContext): Promise<void> {
    if (!this.#config.createMergeRequest) return;

    const host = await this.projectHost();
    if (!host) return;

    const branch = await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], this.#dir);
    // The worktree is gone by now, so recover the branch from the published ref.
    const sourceBranch = await this.#branchForRef(event.ref) ?? branch.stdout.trim();
    if (!sourceBranch) {
      this.#host.logger.warn('cannot tell which branch was published; skipping merge request');
      return;
    }

    const existing = await run(
      'glab',
      ['mr', 'list', '--source-branch', sourceBranch, '--output', 'json'],
      this.#dir,
    );
    if (existing.code === 0 && existing.stdout.trim() !== '[]' && existing.stdout.trim().length > 2) {
      this.#host.logger.info('merge request already exists for this branch', { sourceBranch });
      return;
    }

    const title = `${this.#config.draft ? 'Draft: ' : ''}${event.taskId}`;
    const files = event.changedFiles.slice(0, 20).join('\n- ');
    const description = [
      `Opened by Pied for task \`${event.taskId}\`.`,
      '',
      'Changed files:',
      `- ${files}`,
      event.changedFiles.length > 20 ? `- ...and ${event.changedFiles.length - 20} more` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const approved = await ctx.requestUserApproval({
      title: `Open a merge request for ${sourceBranch}?`,
      detail: `${title}\n\n${event.changedFiles.length} file(s) changed. This notifies anyone watching the project.`,
      outboundTo: host,
    });
    if (!approved) {
      this.#host.logger.info('merge request declined by the user', { sourceBranch });
      return;
    }

    const args = [
      'mr',
      'create',
      '--source-branch',
      sourceBranch,
      '--title',
      title,
      '--description',
      description,
      '--yes',
    ];
    if (this.#config.targetBranch) args.push('--target-branch', this.#config.targetBranch);

    const created = await run('glab', args, this.#dir, 60_000);
    if (created.code === 0) {
      this.#host.logger.info('merge request opened', {
        sourceBranch,
        url: created.stdout.trim().split('\n').at(-1) ?? '',
      });
    } else {
      this.#host.logger.error('glab mr create failed', {
        reason: created.stderr.trim() || created.stdout.trim(),
      });
    }
  }

  /** Map a published commit back to the branch that carries it. */
  async #branchForRef(ref?: string): Promise<string | undefined> {
    if (!ref) return undefined;
    const r = await run(
      'git',
      ['for-each-ref', '--format=%(refname:short)', '--contains', ref, 'refs/heads/'],
      this.#dir,
    );
    if (r.code !== 0) return undefined;
    const branches = r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    // Pied's own branches are the ones it published.
    return branches.find((b) => b.startsWith('pied/')) ?? branches[0];
  }

  /** Fetch an issue so the orchestrator can plan straight from a ticket. */
  async issue(idOrUrl: string): Promise<unknown> {
    const host = await this.projectHost();
    if (!host) {
      return { error: 'this project has no GitLab remote that glab is logged in to' };
    }
    const r = await run('glab', ['issue', 'view', idOrUrl, '--output', 'json'], this.#dir);
    if (r.code !== 0) {
      return { error: r.stderr.trim() || r.stdout.trim() || `glab issue view ${idOrUrl} failed` };
    }
    try {
      const raw = JSON.parse(r.stdout) as Record<string, unknown>;
      // Trim to what a planner needs; the full payload is mostly metadata.
      return {
        iid: raw['iid'],
        title: raw['title'],
        description: raw['description'],
        state: raw['state'],
        labels: raw['labels'],
        webUrl: raw['web_url'],
      };
    } catch {
      return { raw: r.stdout };
    }
  }
}

export default defineExtension({
  activate(ctx: ExtensionContext, host: PluginHostApi): void {
    const gitlab = new GitLab(host);

    ctx.registerDoctorCheck(() => gitlab.doctor());

    ctx.onPublished((event) => {
      // The hook signature is sync; the registry already isolates rejections.
      void gitlab.onPublished(event, ctx).catch((err: unknown) => {
        host.logger.error('gitlab onPublished failed', {
          reason: err instanceof Error ? err.message : String(err),
        });
      });
    });

    ctx.registerOrchestratorTool(
      {
        name: 'gitlab_issue',
        description:
          'Read a GitLab issue by number or URL. Use this when the request refers to an issue instead of describing the work, so the plan is based on the ticket rather than a guess at it.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['issue'],
          properties: {
            issue: { type: 'string', description: 'Issue number (e.g. "42") or full URL' },
          },
        },
      },
      async (input) => {
        const issue = (input as { issue?: unknown }).issue;
        if (typeof issue !== 'string') return { error: '"issue" must be a string' };
        return gitlab.issue(issue);
      },
    );

    host.logger.info('gitlab extension active');
  },
});
