import { describe, expect, it } from 'vitest';
import {
  extractTitle,
  htmlToText,
  isHostAllowed,
  parseHost,
} from '../src/fetch.js';

describe('parseHost', () => {
  it('extracts hostname from https URLs', () => {
    expect(parseHost('https://example.com/path')).toBe('example.com');
    expect(parseHost('https://docs.example.org/api/v2')).toBe('docs.example.org');
  });

  it('extracts hostname from http URLs', () => {
    expect(parseHost('http://localhost:3000/test')).toBe('localhost');
  });

  it('lowercases the hostname', () => {
    expect(parseHost('https://Example.COM/Path')).toBe('example.com');
  });

  it('returns undefined for non-http(s) protocols', () => {
    expect(parseHost('ftp://files.example.com')).toBeUndefined();
    expect(parseHost('file:///local/path')).toBeUndefined();
    expect(parseHost('javascript:alert(1)')).toBeUndefined();
  });

  it('returns undefined for malformed URLs', () => {
    expect(parseHost('')).toBeUndefined();
    expect(parseHost('not a url')).toBeUndefined();
    expect(parseHost('://missing-protocol')).toBeUndefined();
  });
});

describe('isHostAllowed', () => {
  it('allows exact match', () => {
    expect(isHostAllowed('example.com', ['example.com'])).toBe(true);
    expect(isHostAllowed('docs.example.org', ['docs.example.org'])).toBe(true);
  });

  it('comparison is case-insensitive', () => {
    expect(isHostAllowed('Example.COM', ['example.com'])).toBe(true);
    expect(isHostAllowed('example.com', ['EXAMPLE.COM'])).toBe(true);
  });

  it('rejects when host is not in allowlist', () => {
    expect(isHostAllowed('evil.com', ['example.com', 'safe.org'])).toBe(false);
    expect(isHostAllowed('example.com', [])).toBe(false);
  });

  it('does not do subdomain matching', () => {
    expect(isHostAllowed('sub.example.com', ['example.com'])).toBe(false);
    expect(isHostAllowed('example.com', ['sub.example.com'])).toBe(false);
  });
});

describe('extractTitle', () => {
  it('extracts title from HTML', () => {
    expect(extractTitle('<html><head><title>My Page</title></head></html>')).toBe('My Page');
  });

  it('handles title with attributes', () => {
    expect(extractTitle('<title lang="en">Page Title</title>')).toBe('Page Title');
  });

  it('trims whitespace', () => {
    expect(extractTitle('<title>  Spaced Title  </title>')).toBe('Spaced Title');
  });

  it('returns undefined when no title', () => {
    expect(extractTitle('<html><body>No title here</body></html>')).toBeUndefined();
    expect(extractTitle('')).toBeUndefined();
  });

  it('returns undefined for empty title', () => {
    expect(extractTitle('<title></title>')).toBeUndefined();
    expect(extractTitle('<title>   </title>')).toBeUndefined();
  });
});

describe('htmlToText', () => {
  it('strips HTML tags', () => {
    expect(htmlToText('<p>Hello <strong>world</strong></p>')).toBe('Hello world');
  });

  it('removes script and style blocks', () => {
    const html = `
      <html>
        <head>
          <style>body { color: red; }</style>
          <script>alert('hi');</script>
        </head>
        <body>Content here</body>
      </html>
    `;
    const text = htmlToText(html);
    expect(text).not.toContain('color: red');
    expect(text).not.toContain("alert('hi')");
    expect(text).toContain('Content here');
  });

  it('removes HTML comments', () => {
    expect(htmlToText('Before <!-- comment --> After')).toBe('Before After');
  });

  it('converts block elements to newlines', () => {
    const html = '<h1>Title</h1><p>First para</p><p>Second para</p>';
    const text = htmlToText(html);
    expect(text).toContain('Title');
    expect(text).toContain('First para');
    expect(text).toContain('Second para');
    // Should have line breaks between sections
    expect(text.split('\n').length).toBeGreaterThan(1);
  });

  it('decodes common HTML entities', () => {
    expect(htmlToText('&lt;tag&gt;')).toBe('<tag>');
    expect(htmlToText('&amp;')).toBe('&');
    expect(htmlToText('&quot;quoted&quot;')).toBe('"quoted"');
    expect(htmlToText('don&#39;t')).toBe("don't");
    expect(htmlToText('word&nbsp;space')).toBe('word space');
  });

  it('decodes numeric entities', () => {
    expect(htmlToText('&#65;&#66;&#67;')).toBe('ABC');
    expect(htmlToText('&#x41;&#x42;&#x43;')).toBe('ABC');
  });

  it('collapses multiple whitespace', () => {
    expect(htmlToText('  multiple   spaces  ')).toBe('multiple spaces');
    expect(htmlToText('\n\n\n\nmany\n\n\n\nlines\n\n\n')).toBe('many\n\nlines');
  });

  it('handles real-world HTML snippets', () => {
    const html = `
      <article>
        <h1>API Documentation</h1>
        <p>This is the <code>GET /users</code> endpoint.</p>
        <ul>
          <li>Returns a list of users</li>
          <li>Requires authentication</li>
        </ul>
      </article>
    `;
    const text = htmlToText(html);
    expect(text).toContain('API Documentation');
    expect(text).toContain('GET /users');
    expect(text).toContain('Returns a list of users');
    expect(text).toContain('Requires authentication');
  });
});
