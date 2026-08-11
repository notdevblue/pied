import { describe, expect, it } from 'vitest';
import { ProviderOutput, isStreamJsonLine, isUnreadableOutput, tail } from '../src/output.js';

/**
 * Keeping the provider's own words.
 *
 * A plain sentence on the stream-json pipe throws a SyntaxError whose message
 * shows about ten characters of it, and the line itself used to exist nowhere.
 * What matters here is that the sentence survives, that nothing from the
 * conversation rides along with it, and that neither can grow without bound.
 */

describe('deciding what a line is', () => {
  it('treats a JSON object as the protocol and anything else as the CLI talking', () => {
    expect(isStreamJsonLine('{"type":"system"}')).toBe(true);
    expect(isStreamJsonLine('  {"type":"system"}')).toBe(true);
    expect(isStreamJsonLine('Claude configuration file is invalid')).toBe(false);
    expect(isStreamJsonLine('[1,2]')).toBe(false);
  });
});

describe('what gets kept', () => {
  it('keeps the sentence and drops every protocol line', () => {
    const out = new ProviderOutput();
    out.noteStdout('{"type":"assistant","message":{"content":"the token is sk-secret"}}\n');
    out.noteStdout('Claude configuration file is invalid\n');
    out.noteStdout('{"type":"result","subtype":"success"}\n');

    expect(out.plainStdout).toBe('Claude configuration file is invalid');
    expect(out.sawPlainStdout).toBe(true);
  });

  it('sees nothing worth reporting in a healthy session', () => {
    const out = new ProviderOutput();
    out.noteStdout('{"type":"system","subtype":"init"}\n{"type":"result"}\n');
    expect(out.sawPlainStdout).toBe(false);
    expect(out.diagnostic()).toEqual({});
  });

  it('reassembles a line split across chunks', () => {
    const out = new ProviderOutput();
    out.noteStdout('Claude con');
    out.noteStdout('figuration file is invalid\n');
    expect(out.plainStdout).toBe('Claude configuration file is invalid');
  });

  it('keeps a last line the process never terminated', () => {
    // The case the whole thing was written for: the CLI prints one sentence and
    // dies, so there is no trailing newline and readline yields it anyway.
    const out = new ProviderOutput();
    out.noteStdout('Claude configuration file is invalid');
    expect(out.plainStdout).toBe('Claude configuration file is invalid');
  });

  it('does not mistake a half-arrived protocol line for a sentence', () => {
    const out = new ProviderOutput();
    out.noteStdout('{"type":"assistant","message":');
    expect(out.sawPlainStdout).toBe(false);
  });

  it('bounds both streams and keeps the end of each', () => {
    const out = new ProviderOutput();
    for (let i = 0; i < 500; i++) out.noteStdout(`line ${i} of noise on stdout\n`);
    for (let i = 0; i < 500; i++) out.noteStderr(`line ${i} of noise on stderr\n`);

    const { stdout, stderr } = out.diagnostic();
    expect(stdout?.length).toBeLessThanOrEqual(2003);
    expect(stderr?.length).toBeLessThanOrEqual(2003);
    expect(stdout).toContain('line 499');
    expect(stderr).toContain('line 499');
    expect(stdout).not.toContain('line 0 of');
  });

  it('offers one line for the feed and caps it', () => {
    const out = new ProviderOutput();
    out.noteStdout(`${'x'.repeat(400)}\nand more\n`);
    expect(out.headline).toHaveLength(203);
    expect(out.headline.endsWith('...')).toBe(true);
  });
});

describe('recognising the failure', () => {
  it('believes the tap first', () => {
    // The tap is positive evidence; `instanceof` depends on a dependency not
    // wrapping the error on its way out, which is not a contract.
    expect(isUnreadableOutput(new Error('wrapped somewhere'), true)).toBe(true);
  });

  it('falls back to SyntaxError when the tap saw nothing', () => {
    // A truncated protocol line throws the same error and leaves no sentence.
    expect(isUnreadableOutput(new SyntaxError('not valid JSON'), false)).toBe(true);
  });

  it('does not claim every failure is this one', () => {
    expect(isUnreadableOutput(new Error('Failed to spawn Claude Code process'), false)).toBe(false);
  });
});

describe('bounding', () => {
  it('marks a truncated report so it does not read as the whole thing', () => {
    expect(tail('abcdef', 3)).toBe('...def');
    expect(tail('  abc  ', 10)).toBe('abc');
  });
});
