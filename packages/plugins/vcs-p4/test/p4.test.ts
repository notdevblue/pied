import { describe, expect, it } from 'vitest';
import { openedLocalPaths, parseTagged, slotName, unresolvedPaths } from '../src/p4.js';

/**
 * Parsing `p4 -ztag` output.
 *
 * Tagged output is the only stable machine-readable form p4 offers, and every
 * decision the pool makes — which files changed, whether a change was really
 * submitted, what failed to merge — is read out of it. A parser that quietly
 * returns nothing would make the pool look like it had no changes to review.
 */

const OPENED = `... depotFile //depot/main/src/a.cpp
... clientFile c:\\p4pool\\ws01\\main\\src\\a.cpp
... rev 3
... action edit
... change 12345
... type text

... depotFile //depot/main/src/new.cpp
... clientFile c:\\p4pool\\ws01\\main\\src\\new.cpp
... rev 1
... action add
... change 12345
... type text
`;

describe('tagged output', () => {
  it('splits records on blank lines and keeps every field', () => {
    const records = parseTagged(OPENED);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      depotFile: '//depot/main/src/a.cpp',
      action: 'edit',
      change: '12345',
    });
    expect(records[1]?.['action']).toBe('add');
  });

  it('tolerates CRLF, which is what p4 emits on Windows', () => {
    expect(parseTagged(OPENED.replace(/\n/g, '\r\n'))).toHaveLength(2);
  });

  it('returns nothing for empty output rather than a blank record', () => {
    expect(parseTagged('')).toEqual([]);
    expect(parseTagged('\n\n')).toEqual([]);
  });

  it('keeps a field whose value is empty', () => {
    // `... desc` with no text is a real shape and must not drop the key.
    expect(parseTagged('... change 1\n... desc \n')[0]).toEqual({ change: '1', desc: '' });
  });

  it('ignores lines that are not tagged fields', () => {
    expect(parseTagged('some banner\n... change 7\n')[0]).toEqual({ change: '7' });
  });
});

describe('path extraction', () => {
  it('reads local paths from opened files', () => {
    // clientFile is the local path, which is what the diff view and the overlap
    // check work in — depotFile would not match anything on disk.
    expect(openedLocalPaths(OPENED)).toEqual([
      'c:\\p4pool\\ws01\\main\\src\\a.cpp',
      'c:\\p4pool\\ws01\\main\\src\\new.cpp',
    ]);
  });

  it('reads unresolved files, falling back to fromFile', () => {
    const resolveOut = `... clientFile c:\\p4pool\\ws01\\a.cpp
... fromFile //depot/a.cpp

... fromFile //depot/b.cpp
`;
    expect(unresolvedPaths(resolveOut)).toEqual(['c:\\p4pool\\ws01\\a.cpp', '//depot/b.cpp']);
  });

  it('returns nothing when everything merged cleanly', () => {
    expect(unresolvedPaths('')).toEqual([]);
  });
});

describe('slot naming', () => {
  it('zero-pads so clients sort the way a human expects', () => {
    expect(slotName('han', 0)).toBe('han_pied_01');
    expect(slotName('han', 9)).toBe('han_pied_10');
  });
});
