import {
  defineExtension,
  type DoctorCheck,
  type ExtensionContext,
  type PluginHostApi,
} from '@pied/plugin-api';
import { fetchUrl, type FetchConfig } from './fetch.js';

/**
 * URL Fetch extension for the orchestrator.
 *
 * Lets the orchestrator read a URL when a task references one — a spec page,
 * an issue link, documentation. This is read-only outbound, so it does not need
 * requestUserApproval, but it does require explicit opt-in: the extension is
 * disabled by default and only fetches from hosts in an explicit allowlist.
 *
 * The tool reaches ONLY the orchestrator, never workers. Workers stay confined
 * to their workspace and cannot fetch arbitrary URLs.
 *
 * Security constraints:
 * - Disabled by default (config.enabled must be true)
 * - Only fetches from hosts in config.allowedHosts
 * - Size is capped (config.maxSizeBytes, default 1 MB)
 * - Timeout is enforced (config.timeoutMs, default 30s)
 * - Never sends anything from the workspace in the request
 */

interface Config {
  readonly enabled: boolean;
  readonly allowedHosts: readonly string[];
  readonly maxSizeBytes: number;
  readonly timeoutMs: number;
}

function readConfig(host: PluginHostApi): Config {
  const c = host.config;
  return {
    enabled: typeof c['enabled'] === 'boolean' ? c['enabled'] : false,
    allowedHosts: Array.isArray(c['allowedHosts'])
      ? (c['allowedHosts'] as unknown[]).filter((h): h is string => typeof h === 'string')
      : [],
    maxSizeBytes:
      typeof c['maxSizeBytes'] === 'number' && c['maxSizeBytes'] > 0
        ? c['maxSizeBytes']
        : 1048576,
    timeoutMs:
      typeof c['timeoutMs'] === 'number' && c['timeoutMs'] >= 1000 && c['timeoutMs'] <= 120000
        ? c['timeoutMs']
        : 30000,
  };
}

export default defineExtension({
  activate(ctx: ExtensionContext, host: PluginHostApi): void {
    const config = readConfig(host);

    ctx.registerDoctorCheck(async (): Promise<readonly DoctorCheck[]> => {
      const checks: DoctorCheck[] = [];

      if (!config.enabled) {
        checks.push({
          id: 'ext.url-fetch.disabled',
          status: 'pass',
          detail: 'URL fetch is disabled; set plugins.url-fetch.enabled = true to enable',
        });
        return checks;
      }

      if (config.allowedHosts.length === 0) {
        checks.push({
          id: 'ext.url-fetch.no-hosts',
          status: 'warn',
          detail:
            'URL fetch is enabled but allowedHosts is empty; the orchestrator cannot fetch any URLs',
        });
      } else {
        checks.push({
          id: 'ext.url-fetch.ready',
          status: 'pass',
          detail: `URL fetch enabled for ${config.allowedHosts.length} host(s): ${config.allowedHosts.join(', ')}`,
        });
      }

      return checks;
    });

    // Do not register the tool if the extension is disabled
    if (!config.enabled) {
      host.logger.info('url-fetch extension inactive (disabled in config)');
      return;
    }

    if (config.allowedHosts.length === 0) {
      host.logger.warn('url-fetch extension enabled but allowedHosts is empty; tool will reject all requests');
    }

    const fetchConfig: FetchConfig = {
      allowedHosts: config.allowedHosts,
      maxSizeBytes: config.maxSizeBytes,
      timeoutMs: config.timeoutMs,
    };

    ctx.registerOrchestratorTool(
      {
        name: 'fetch_url',
        description:
          'Fetch and read text content from a URL. Use this when the request references a URL, ' +
          'an issue link, a spec page, documentation, or any web resource that the plan should be ' +
          'based on rather than guessing its contents. Only works for hosts the operator has ' +
          'explicitly allowed. Returns extracted text from HTML pages, or raw text for JSON/plain text.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['url'],
          properties: {
            url: {
              type: 'string',
              description: 'The URL to fetch (http or https)',
            },
          },
        },
      },
      async (input) => {
        const rawUrl = (input as { url?: unknown }).url;
        if (typeof rawUrl !== 'string') {
          return { error: '"url" must be a string' };
        }

        host.logger.info('fetching URL', { url: rawUrl });

        const result = await fetchUrl(rawUrl, fetchConfig);

        if ('error' in result) {
          host.logger.warn('URL fetch failed', { url: rawUrl, error: result.error });
          return result;
        }

        host.logger.info('URL fetch succeeded', {
          url: rawUrl,
          title: result.title,
          textLength: result.text.length,
          truncated: result.truncated,
        });

        return result;
      },
    );

    host.logger.info('url-fetch extension active', {
      allowedHosts: config.allowedHosts,
      maxSizeBytes: config.maxSizeBytes,
      timeoutMs: config.timeoutMs,
    });
  },
});
