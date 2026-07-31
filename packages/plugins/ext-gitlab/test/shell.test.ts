import { describe, expect, it } from 'vitest';
import { hostOfRemote, parseAuthenticatedHosts } from '../src/shell.js';

describe('hostOfRemote', () => {
  it('handles the scp-style form git uses for ssh remotes', () => {
    expect(hostOfRemote('git@gitlab.piedpixels.work:team/app.git')).toBe(
      'gitlab.piedpixels.work',
    );
    expect(hostOfRemote('git@github.com:owner/repo.git')).toBe('github.com');
  });

  it('handles https and ssh URLs', () => {
    expect(hostOfRemote('https://gitlab.example.org/group/sub/app.git')).toBe(
      'gitlab.example.org',
    );
    expect(hostOfRemote('ssh://git@gitlab.example.org:2222/group/app.git')).toBe(
      'gitlab.example.org',
    );
  });

  it('lowercases the host so comparisons are stable', () => {
    expect(hostOfRemote('https://GitLab.Example.ORG/a/b.git')).toBe('gitlab.example.org');
  });

  it('returns undefined for things that are not remotes', () => {
    expect(hostOfRemote('')).toBeUndefined();
    expect(hostOfRemote('   ')).toBeUndefined();
    expect(hostOfRemote('not a url')).toBeUndefined();
  });

  it('does not decide GitLab-ness from the hostname', () => {
    // A self-hosted instance can be called anything, and plenty of non-GitLab
    // hosts have "gitlab" in the name. The caller cross-checks against
    // `glab auth status` instead of trusting this.
    expect(hostOfRemote('https://scm.internal.corp/team/app.git')).toBe('scm.internal.corp');
  });
});

describe('parseAuthenticatedHosts', () => {
  // Verbatim from `glab auth status` on a machine with one working host and one
  // configured-but-expired host.
  const REAL_OUTPUT = `gitlab.com
  x gitlab.com: API call failed: GET https://gitlab.com/api/v4/user: 401 {message: 401 Unauthorized}
  ✓ Git operations for gitlab.com configured to use ssh protocol.
  ✓ API calls for gitlab.com are made over https protocol.
  ✓ REST API Endpoint: https://gitlab.com/api/v4/
  ! No token found (checked config file, keyring, and environment variables).
gitlab.piedpixels.work
  ✓ Logged in to gitlab.piedpixels.work as han (C:\\Users\\han\\AppData\\Local\\glab-cli\\config.yml)
  ✓ Git operations for gitlab.piedpixels.work configured to use https protocol.`;

  it('returns only hosts that are actually logged in', () => {
    // gitlab.com is listed and configured but its token is dead; treating
    // "appears in the output" as authenticated would make merge requests fail
    // at the worst moment instead of at diagnose time.
    expect(parseAuthenticatedHosts(REAL_OUTPUT)).toEqual(['gitlab.piedpixels.work']);
  });

  it('returns nothing for empty or unrecognised output', () => {
    expect(parseAuthenticatedHosts('')).toEqual([]);
    expect(parseAuthenticatedHosts('some future format nobody predicted')).toEqual([]);
  });

  it('deduplicates repeated hosts', () => {
    const out = 'Logged in to h.example as a\nLogged in to h.example as a';
    expect(parseAuthenticatedHosts(out)).toEqual(['h.example']);
  });
});
