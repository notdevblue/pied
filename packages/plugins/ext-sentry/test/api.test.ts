import { describe, expect, it } from 'vitest';
import { parseIssueRef, parseIssueUrl } from '../src/api.js';

describe('parseIssueUrl', () => {
  it('parses organization-style URLs', () => {
    expect(parseIssueUrl('https://sentry.io/organizations/myorg/issues/12345/')).toEqual({
      org: 'myorg',
      issueId: '12345',
    });
    expect(
      parseIssueUrl('https://sentry.example.com/organizations/acme-corp/issues/67890/'),
    ).toEqual({
      org: 'acme-corp',
      issueId: '67890',
    });
  });

  it('parses subdomain-style URLs', () => {
    expect(parseIssueUrl('https://myorg.sentry.io/issues/12345/')).toEqual({
      org: 'myorg',
      issueId: '12345',
    });
    expect(parseIssueUrl('https://acme.sentry.io/issues/99999')).toEqual({
      org: 'acme',
      issueId: '99999',
    });
  });

  it('handles URLs with extra path segments', () => {
    expect(
      parseIssueUrl('https://sentry.io/organizations/myorg/issues/12345/events/abc123/'),
    ).toEqual({
      org: 'myorg',
      issueId: '12345',
    });
  });

  it('returns undefined for non-Sentry URLs', () => {
    expect(parseIssueUrl('https://github.com/org/repo/issues/123')).toBeUndefined();
    expect(parseIssueUrl('not a url')).toBeUndefined();
    expect(parseIssueUrl('')).toBeUndefined();
  });
});

describe('parseIssueRef', () => {
  const configWithOrg = { org: 'myorg', project: 'myproject', baseUrl: 'https://sentry.io' };
  const configNoOrg = { baseUrl: 'https://sentry.io' };

  it('parses full URLs regardless of config', () => {
    const result = parseIssueRef(
      'https://sentry.io/organizations/other-org/issues/12345/',
      configNoOrg,
    );
    expect(result).toEqual({ org: 'other-org', issueId: '12345' });
  });

  it('parses short ids when org is configured', () => {
    expect(parseIssueRef('PROJECT-123', configWithOrg)).toEqual({
      org: 'myorg',
      issueId: 'PROJECT-123',
    });
    expect(parseIssueRef('my_project-456', configWithOrg)).toEqual({
      org: 'myorg',
      issueId: 'my_project-456',
    });
  });

  it('parses numeric ids when org is configured', () => {
    expect(parseIssueRef('12345', configWithOrg)).toEqual({
      org: 'myorg',
      issueId: '12345',
    });
  });

  it('requires org for short ids', () => {
    const result = parseIssueRef('PROJECT-123', configNoOrg);
    expect(result).toHaveProperty('error');
    expect((result as { error: string }).error).toContain('org');
  });

  it('requires org for numeric ids', () => {
    const result = parseIssueRef('12345', configNoOrg);
    expect(result).toHaveProperty('error');
    expect((result as { error: string }).error).toContain('org');
  });

  it('handles whitespace in input', () => {
    expect(parseIssueRef('  12345  ', configWithOrg)).toEqual({
      org: 'myorg',
      issueId: '12345',
    });
  });

  it('rejects unparseable input', () => {
    const result = parseIssueRef('not-a-valid-ref!@#', configWithOrg);
    expect(result).toHaveProperty('error');
    expect((result as { error: string }).error).toContain('cannot parse');
  });
});
