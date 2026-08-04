/**
 * URL fetching with text extraction.
 *
 * Fetches a URL and extracts readable text content. HTML is stripped to plain
 * text; other content types are returned as-is when they are text-based.
 */

export interface FetchConfig {
  readonly allowedHosts: readonly string[];
  readonly maxSizeBytes: number;
  readonly timeoutMs: number;
}

export interface FetchResult {
  readonly url: string;
  readonly title?: string;
  readonly text: string;
  readonly truncated: boolean;
}

export interface FetchError {
  readonly error: string;
}

/**
 * Parse a URL and return the hostname if valid.
 * Returns undefined for malformed URLs.
 */
export function parseHost(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return parsed.hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Check if a host is in the allowlist.
 * Comparison is case-insensitive.
 */
export function isHostAllowed(host: string, allowedHosts: readonly string[]): boolean {
  const lowerHost = host.toLowerCase();
  return allowedHosts.some((allowed) => allowed.toLowerCase() === lowerHost);
}

/**
 * Extract the title from HTML content.
 */
export function extractTitle(html: string): string | undefined {
  const match = /<title[^>]*>([^<]*)<\/title>/i.exec(html);
  return match?.[1]?.trim() || undefined;
}

/**
 * Strip HTML tags and decode common entities, producing readable text.
 *
 * This is deliberately simple rather than trying to be a full HTML parser.
 * The goal is readable text for an LLM, not perfect document reconstruction.
 */
export function htmlToText(html: string): string {
  let text = html;

  // Remove script and style blocks entirely
  text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ');
  text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');
  text = text.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ');

  // Remove HTML comments
  text = text.replace(/<!--[\s\S]*?-->/g, ' ');

  // Block elements become paragraph breaks
  text = text.replace(/<\/?(?:p|div|section|article|header|footer|nav|aside|main|h[1-6]|br|hr|li|tr|blockquote|pre)\b[^>]*>/gi, '\n');

  // Remove remaining tags
  text = text.replace(/<[^>]+>/g, ' ');

  // Decode common HTML entities
  text = text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(parseInt(code, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));

  // Collapse whitespace
  text = text.replace(/[ \t]+/g, ' ');
  text = text.replace(/\n[ \t]+/g, '\n');
  text = text.replace(/[ \t]+\n/g, '\n');
  text = text.replace(/\n{3,}/g, '\n\n');
  text = text.trim();

  return text;
}

/**
 * Determine if content type is text-based.
 */
function isTextContent(contentType: string | null): boolean {
  if (!contentType) return false;
  const lower = contentType.toLowerCase();
  return (
    lower.startsWith('text/') ||
    lower.includes('application/json') ||
    lower.includes('application/xml') ||
    lower.includes('+json') ||
    lower.includes('+xml')
  );
}

/**
 * Determine if content type is HTML.
 */
function isHtmlContent(contentType: string | null): boolean {
  if (!contentType) return false;
  const lower = contentType.toLowerCase();
  return lower.includes('text/html') || lower.includes('application/xhtml');
}

/**
 * Fetch a URL and extract text content.
 *
 * Security constraints:
 * - Only http/https URLs
 * - Host must be in the allowlist
 * - Size is capped
 * - Timeout is enforced
 * - No data from the workspace is sent
 */
export async function fetchUrl(
  url: string,
  config: FetchConfig,
): Promise<FetchResult | FetchError> {
  const host = parseHost(url);
  if (!host) {
    return { error: `invalid URL: ${url}` };
  }

  if (!isHostAllowed(host, config.allowedHosts)) {
    return { error: `host not in allowlist: ${host}` };
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), config.timeoutMs);

    const response = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        'User-Agent': 'pied-url-fetch/0.1',
        Accept: 'text/html, text/plain, application/json, */*',
      },
      redirect: 'follow',
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      return { error: `HTTP ${response.status}: ${response.statusText}` };
    }

    const contentType = response.headers.get('content-type');
    if (!isTextContent(contentType)) {
      return { error: `non-text content type: ${contentType ?? 'unknown'}` };
    }

    // Check content-length header if available
    const contentLength = response.headers.get('content-length');
    if (contentLength && parseInt(contentLength, 10) > config.maxSizeBytes) {
      return { error: `content too large: ${contentLength} bytes exceeds ${config.maxSizeBytes} limit` };
    }

    // Read body with size limit
    const reader = response.body?.getReader();
    if (!reader) {
      return { error: 'no response body' };
    }

    const chunks: Uint8Array[] = [];
    let totalSize = 0;
    let truncated = false;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      if (totalSize + value.length > config.maxSizeBytes) {
        const remaining = config.maxSizeBytes - totalSize;
        if (remaining > 0) {
          chunks.push(value.slice(0, remaining));
        }
        truncated = true;
        await reader.cancel();
        break;
      }

      chunks.push(value);
      totalSize += value.length;
    }

    const decoder = new TextDecoder('utf-8', { fatal: false });
    const rawText = decoder.decode(Buffer.concat(chunks));

    let text: string;
    let title: string | undefined;

    if (isHtmlContent(contentType)) {
      title = extractTitle(rawText);
      text = htmlToText(rawText);
    } else {
      text = rawText;
    }

    return { url, title, text, truncated };
  } catch (err) {
    if (err instanceof Error) {
      if (err.name === 'AbortError') {
        return { error: `fetch timed out after ${config.timeoutMs}ms` };
      }
      return { error: err.message };
    }
    return { error: String(err) };
  }
}
