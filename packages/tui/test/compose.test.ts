import { describe, expect, it } from 'vitest';
import { composeKey, startCompose, type ComposeState } from '../src/compose.js';

/**
 * The plan composer's keyboard.
 *
 * The one thing worth pinning here is the axis split: up and down change the
 * field, left and right move inside the text. A form where the arrows mean
 * different things depending on which box has focus is worse than one where
 * they always mean the same thing, even at the cost of line-by-line movement.
 */

function state(over: Partial<ComposeState> = {}): ComposeState {
  return { ...startCompose('', ['sonnet', 'opus']), ...over };
}

const REQUEST = { value: 'one\ntwo', cursor: 7 };

describe('moving between fields', () => {
  it('opens on the request, which is what you came to write', () => {
    expect(startCompose().field).toBe('request');
  });

  it('changes field on up and down, and on tab', () => {
    expect(composeKey(state(), '', { upArrow: true })).toMatchObject({
      state: { field: 'model' },
    });
    expect(composeKey(state({ field: 'model' }), '', { downArrow: true })).toMatchObject({
      state: { field: 'request' },
    });
    expect(composeKey(state(), '', { tab: true })).toMatchObject({ state: { field: 'model' } });
    expect(composeKey(state(), '', { tab: true, shift: true })).toMatchObject({
      state: { field: 'model' },
    });
  });

  it('carries a model forward when the screen is opened again', () => {
    expect(startCompose('sonnet').model).toBe('sonnet');
  });
});

describe('the request field', () => {
  it('moves the cursor with left and right, across a newline like any character', () => {
    const back = composeKey(state({ request: REQUEST }), '', { leftArrow: true });
    expect(back).toMatchObject({ state: { request: { cursor: 6 } } });
    // Four lefts from the end lands on the newline itself, not on a wall.
    let s = state({ request: REQUEST });
    for (let i = 0; i < 4; i++) {
      const next = composeKey(s, '', { leftArrow: true });
      if (next.kind === 'state') s = next.state;
    }
    expect(s.request.cursor).toBe(3);
    expect(s.request.value[s.request.cursor]).toBe('\n');
  });

  it('inserts a newline on ctrl+j and sends on enter', () => {
    expect(composeKey(state(), '\n', {})).toMatchObject({
      state: { request: { value: '\n', cursor: 1 } },
    });
    expect(composeKey(state({ request: REQUEST }), '', { return: true })).toEqual({
      kind: 'submit',
      model: '',
      request: 'one\ntwo',
    });
  });

  it('will not send an empty request', () => {
    expect(composeKey(state({ request: { value: '   ', cursor: 3 } }), '', { return: true })).toEqual(
      { kind: 'ignore' },
    );
  });

  it('keeps the newlines in a paste, because they were meant', () => {
    expect(composeKey(state(), 'a\nb', {})).toMatchObject({
      state: { request: { value: 'a\nb' } },
    });
  });
});

describe('the model field', () => {
  /**
   * A picker, not a text box.
   *
   * A model name nothing will honour is worse than a short list — and the list
   * comes from what the providers advertise, so it cannot drift from them.
   */
  it('walks what the providers offer and sends the choice', () => {
    const s = state({ field: 'model' });
    const picked = composeKey(s, '', { rightArrow: true });
    expect(picked).toMatchObject({ state: { model: 'sonnet' } });
    if (picked.kind !== 'state') throw new Error('expected a state');
    expect(composeKey({ ...picked.state, request: REQUEST }, '', { return: true })).toMatchObject({
      kind: 'submit',
      model: 'sonnet',
    });
  });

  it('ignores typing, because there is nothing to type into', () => {
    expect(composeKey(state({ field: 'model' }), 'x', {})).toEqual({ kind: 'ignore' });
  });

  it('keeps a model the providers do not list, if one was already chosen', () => {
    // Set by hand in the config; not evidence that the config is wrong.
    expect(startCompose('claude-opus-4-6', ['sonnet']).models).toContain('claude-opus-4-6');
  });

  it('leaves the model out entirely when it is blank', () => {
    expect(composeKey(state({ request: REQUEST, model: '  ' }), '', { return: true })).toMatchObject(
      { model: '' },
    );
  });

  it('escapes without sending anything', () => {
    expect(composeKey(state({ request: REQUEST }), '', { escape: true })).toEqual({
      kind: 'cancel',
    });
  });
});
