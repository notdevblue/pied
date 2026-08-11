import {
  defineExtension,
  type DoctorCheck,
  type ExtensionContext,
  type PluginHostApi,
  type PublishEvent,
} from '@pied/plugin-api';
import { formatReport, postMessage, type SlackConfig } from './slack.js';

/**
 * Slack Report extension.
 *
 * Posts a short report to a Slack channel after a publish. The message is
 * irreversible and outward-facing, so it goes through `requestUserApproval`.
 * A pending approval that resolves to `false` (user declined or shutdown)
 * means "do not send" — the extension does not retry.
 */

interface Config {
  readonly channel?: string;
}

function readConfig(host: PluginHostApi): Config {
  const c = host.config;
  return {
    channel: typeof c['channel'] === 'string' ? c['channel'] : undefined,
  };
}

class SlackReport {
  readonly #host: PluginHostApi;
  readonly #config: Config;

  constructor(host: PluginHostApi) {
    this.#host = host;
    this.#config = readConfig(host);
  }

  async doctor(): Promise<DoctorCheck[]> {
    const checks: DoctorCheck[] = [];

    const token = await this.#host.secrets.get('SLACK_BOT_TOKEN');
    if (!token) {
      checks.push({
        id: 'ext.slack-report.token',
        status: 'warn',
        // No fix, because there is no command that does this. A secret is read
        // from the environment of the process running Pied and from nowhere
        // else, so `pied config set` has no path for one and the syntax for the
        // rest belongs to whichever shell the user is in. The detail carries the
        // whole answer instead — the same shape `project.stateIgnored` uses when
        // it cannot embed a path safely.
        detail:
          'SLACK_BOT_TOKEN is not set, so Slack reports are inactive. A secret is read from the ' +
          'environment of the process running Pied — there is no `pied config set` path for one — ' +
          'so export it in the shell that starts `pied`. A process already running keeps the ' +
          'environment it was started with, so set it first, then `pied stop`.',
      });
      return checks;
    }

    checks.push({
      id: 'ext.slack-report.token',
      status: 'pass',
      detail: 'SLACK_BOT_TOKEN is configured',
    });

    if (!this.#config.channel) {
      checks.push({
        id: 'ext.slack-report.channel',
        status: 'warn',
        detail: 'no channel configured; Slack reports are inactive',
        fix: {
          command: 'pied config set plugins.slack-report.channel "#channel-name"',
          automatable: false,
          reason: "Choosing a channel is the user's call.",
        },
      });
      return checks;
    }

    checks.push({
      id: 'ext.slack-report.channel',
      status: 'pass',
      detail: `Slack reports go to ${this.#config.channel}`,
    });

    return checks;
  }

  async onPublished(event: PublishEvent, ctx: ExtensionContext): Promise<void> {
    const token = await this.#host.secrets.get('SLACK_BOT_TOKEN');
    if (!token || !this.#config.channel) {
      return;
    }

    const config: SlackConfig = {
      channel: this.#config.channel,
      token,
    };

    const report = formatReport(event);

    const approved = await ctx.requestUserApproval({
      title: `Post publish report to Slack?`,
      detail: `Channel: ${this.#config.channel}\n\n${report}`,
      outboundTo: 'slack.com',
    });

    if (!approved) {
      this.#host.logger.info('Slack report declined or shutdown', {
        taskId: event.taskId,
      });
      return;
    }

    const result = await postMessage(config, report);
    if (result.ok) {
      this.#host.logger.info('Slack report posted', {
        taskId: event.taskId,
        channel: this.#config.channel,
      });
    } else {
      this.#host.logger.error('Slack report failed', {
        taskId: event.taskId,
        error: result.error,
      });
    }
  }
}

export default defineExtension({
  activate(ctx: ExtensionContext, host: PluginHostApi): void {
    const slack = new SlackReport(host);

    ctx.registerDoctorCheck(() => slack.doctor());

    ctx.onPublished((event) => {
      void slack.onPublished(event, ctx).catch((err: unknown) => {
        host.logger.error('slack-report onPublished failed', {
          reason: err instanceof Error ? err.message : String(err),
        });
      });
    });

    host.logger.info('slack-report extension active');
  },
});
