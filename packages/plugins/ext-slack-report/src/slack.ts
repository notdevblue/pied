import type { PublishEvent } from '@pied/plugin-api';

export interface SlackConfig {
  readonly channel: string;
  readonly token: string;
}

export interface SlackResult {
  readonly ok: boolean;
  readonly error?: string;
}

/**
 * Format a PublishEvent into a short report suitable for Slack.
 *
 * The message is concise: task id, file count, and a short sample of the
 * changed files. Slack's mrkdwn format is used for minimal formatting.
 */
export function formatReport(event: PublishEvent): string {
  const files = event.changedFiles;
  const count = files.length;
  const sample = files.slice(0, 5).map((f) => `\`${f}\``).join(', ');
  const more = count > 5 ? ` and ${count - 5} more` : '';

  return [
    `*Task:* \`${event.taskId}\``,
    `*Files changed:* ${count}`,
    count > 0 ? `${sample}${more}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Post a message to a Slack channel using the Web API.
 *
 * Uses fetch directly to avoid adding a dependency. The Slack Web API expects
 * a JSON body for chat.postMessage.
 */
export async function postMessage(
  config: SlackConfig,
  text: string,
): Promise<SlackResult> {
  const response = await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Authorization': `Bearer ${config.token}`,
    },
    body: JSON.stringify({
      channel: config.channel,
      text,
    }),
  });

  if (!response.ok) {
    return { ok: false, error: `HTTP ${response.status}` };
  }

  const data = (await response.json()) as { ok: boolean; error?: string };
  if (!data.ok) {
    return { ok: false, error: data.error ?? 'unknown Slack API error' };
  }

  return { ok: true };
}
