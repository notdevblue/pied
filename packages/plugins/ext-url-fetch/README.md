# ext-url-fetch

Lets the orchestrator read a URL when a task references one — a spec page, an
issue link, documentation. This is read-only outbound, so it does not need user
approval for each fetch, but it does require explicit opt-in.

## The tool reaches only the orchestrator

Worker agents are confined to their workspace and cannot call this tool. The
orchestrator uses it during planning to read a URL the user referenced, so the
plan is based on the actual content rather than a guess at it.

## Configuration

The extension is disabled by default. Enable it in `pied.config.json`:

```jsonc
{
  "plugins": {
    "url-fetch": {
      "enabled": true,
      "allowedHosts": ["docs.example.com", "api.github.com"],
      "maxSizeBytes": 1048576,
      "timeoutMs": 30000
    }
  }
}
```

| Key            | Type       | Default   | Description                                           |
|----------------|------------|-----------|-------------------------------------------------------|
| `enabled`      | `boolean`  | `false`   | Must be `true` for the tool to be available           |
| `allowedHosts` | `string[]` | `[]`      | Hostnames the orchestrator may fetch from             |
| `maxSizeBytes` | `integer`  | `1048576` | Maximum response body size (default 1 MB)             |
| `timeoutMs`    | `integer`  | `30000`   | Fetch timeout in milliseconds (default 30 seconds)    |

When `enabled` is `true` but `allowedHosts` is empty, the tool will reject all
requests. The allowlist uses exact hostname matching — `docs.example.com` does
not allow `sub.docs.example.com`.

## Security constraints

- **Disabled by default** — the operator must explicitly opt in
- **Explicit allowlist** — only fetches from hosts the operator named
- **No workspace data sent** — the request contains only the URL
- **Size cap** — large responses are truncated
- **Timeout** — prevents hanging on slow servers
- **Text only** — non-text content types are rejected

## Tool description

The orchestrator sees this tool as:

> **fetch_url**: Fetch and read text content from a URL. Use this when the
> request references a URL, an issue link, a spec page, documentation, or any
> web resource that the plan should be based on rather than guessing its
> contents. Only works for hosts the operator has explicitly allowed. Returns
> extracted text from HTML pages, or raw text for JSON/plain text.

## What the tool returns

For HTML pages:
```json
{
  "url": "https://docs.example.com/api",
  "title": "API Documentation",
  "text": "Extracted text content without HTML tags...",
  "truncated": false
}
```

For non-HTML text (JSON, plain text):
```json
{
  "url": "https://api.github.com/repos/owner/repo",
  "text": "{\"name\": \"repo\", ...}",
  "truncated": false
}
```

On error:
```json
{
  "error": "host not in allowlist: evil.com"
}
```
