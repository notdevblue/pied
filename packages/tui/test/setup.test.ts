import { describe, expect, it } from 'vitest';
import {
  EFFORT_CHOICES,
  effortLabel,
  homeIsFixed,
  setupKey,
  modelLabel,
  startSetup,
  withModels,
  type SetupState,
} from '../src/setup.js';

/**
 * The first-run questions.
 *
 * Two rules carry the weight. The home field disappears when `PIED_HOME` is
 * set, because the variable beats the bootstrap file and writing one anyway
 * records a preference that never takes effect — a test running with the
 * variable set did exactly that to a real machine. And `effort` is a picker,
 * not a text box, so the arrows walk a fixed set instead of typing into it.
 */

function state(over: Partial<SetupState> = {}): SetupState {
  return { ...startSetup('/home'), ...over };
}

describe('the home question', () => {
  it('is not asked when the environment already answers it', () => {
    expect(homeIsFixed({ PIED_HOME: '/somewhere' })).toBe(true);
    expect(homeIsFixed({})).toBe(false);
    expect(homeIsFixed({ PIED_HOME: '' })).toBe(false);
  });

  it('refuses to save an empty one, because state has to go somewhere', () => {
    expect(setupKey(state({ home: '  ' }), '', { return: true })).toEqual({ kind: 'ignore' });
  });
});

describe('moving and picking', () => {
  it('changes field on down', () => {
    const before = state();
    const down = setupKey(before, '', { downArrow: true });
    expect(down.kind).toBe('state');
    if (down.kind === 'state') expect(down.state.field).not.toBe(before.field);
  });

  /**
   * The model list comes from the providers, so the UI cannot drift from them.
   * Until it arrives the field says it is waiting rather than showing an empty
   * picker, and a model already chosen stays selectable even if unlisted.
   */
  it('walks whatever the providers advertised, once they answer', () => {
    const waiting = state({ field: 'model' });
    expect(modelLabel(waiting)).toBe('asking the providers…');
    expect(setupKey(waiting, '', { rightArrow: true })).toEqual({ kind: 'ignore' });

    const ready = withModels(waiting, ['sonnet', 'opus']);
    // Lands on the first one rather than on a blank: "leave it to the provider"
    // is not a default, it is the SDK picking a model nobody chose.
    expect(modelLabel(ready)).toBe('sonnet');
    expect(setupKey(ready, '', { rightArrow: true })).toMatchObject({ state: { model: 'opus' } });
    // Typing does nothing: it is a list, not a box.
    expect(setupKey(ready, 'x', {})).toEqual({ kind: 'ignore' });
  });

  it('will not save without a model, the way it will not save without a home', () => {
    const noModel = withModels(state({ field: 'model' }), []);
    expect(setupKey(noModel, '', { return: true })).toEqual({ kind: 'ignore' });
    expect(modelLabel(noModel)).toBe('no provider advertised one');

    const picked = withModels(state({ field: 'model' }), ['sonnet']);
    expect(setupKey(picked, '', { return: true })).toMatchObject({ kind: 'save' });
  });

  it('keeps a model nothing lists, when one was already set', () => {
    const s = withModels(state({ model: 'claude-opus-4-6' }), ['sonnet']);
    expect(s.models).toContain('claude-opus-4-6');
  });

  it('walks the effort choices with the arrows rather than typing them', () => {
    const s = state({ field: 'effort', effort: '' });
    expect(setupKey(s, '', { rightArrow: true })).toMatchObject({
      state: { effort: EFFORT_CHOICES[1] },
    });
    // A fixed set is a picker; typing into it does nothing at all.
    expect(setupKey(s, 'x', {})).toEqual({ kind: 'ignore' });
  });

  it('wraps back to the provider default rather than stopping at max', () => {
    const s = state({ field: 'effort', effort: 'max' });
    expect(setupKey(s, '', { rightArrow: true })).toMatchObject({ state: { effort: '' } });
  });

  it('names the empty choice instead of showing a blank', () => {
    expect(effortLabel('')).toBe('provider default');
    expect(effortLabel('high')).toBe('high');
  });
});

describe('leaving', () => {
  it('escapes without writing anything', () => {
    expect(setupKey(state(), '', { escape: true })).toEqual({ kind: 'skip' });
  });

  it('hands back what it collected', () => {
    const s = state({ home: '/h', model: 'sonnet', effort: 'high' });
    expect(setupKey(s, '', { return: true })).toEqual({ kind: 'save', state: s });
  });
});
