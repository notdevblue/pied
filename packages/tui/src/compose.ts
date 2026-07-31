import type { Draft, KeyLike } from './input.js';

/**
 * A plan request with the knobs showing.
 *
 * Typing into the conversation is the fast path and stays the fast path — this
 * screen exists for the two things that line cannot carry: choosing a model for
 * one run, and writing a request long enough to want to re-read before sending.
 *
 * The project is not a field. You are already standing in one, and asking again
 * on a screen reached from inside it would be a question with one answer.
 */

export type ComposeField = 'model' | 'request';

export interface ComposeState {
  readonly field: ComposeField;
  readonly model: string;
  /**
   * What the providers advertise, `''` first for "whatever the config says".
   * A picker rather than a text box for the same reason the first-run screen
   * is: a model name nothing will honour is worse than a short list.
   */
  readonly models: readonly string[];
  readonly request: Draft;
}

export type ComposeAction =
  | { readonly kind: 'state'; readonly state: ComposeState }
  | { readonly kind: 'submit'; readonly model: string; readonly request: string }
  | { readonly kind: 'cancel' }
  | { readonly kind: 'ignore' };

/** Opens on the request, because that is what you came here to write. */
export function startCompose(model = '', models: readonly string[] = []): ComposeState {
  const all = ['', ...models];
  // Whatever is already chosen stays selectable even if no provider lists it.
  if (model.length > 0 && !all.includes(model)) all.push(model);
  return { field: 'request', model, models: all, request: { value: '', cursor: 0 } };
}

/** The list, once the probe answers. Keeps whatever was already chosen. */
export function withComposeModels(state: ComposeState, models: readonly string[]): ComposeState {
  const all = ['', ...models];
  if (state.model.length > 0 && !all.includes(state.model)) all.push(state.model);
  return { ...state, models: all };
}

const FIELDS: readonly ComposeField[] = ['model', 'request'];

function step(field: ComposeField, delta: number): ComposeField {
  const at = FIELDS.indexOf(field);
  return FIELDS[(at + delta + FIELDS.length) % FIELDS.length] ?? field;
}

/**
 * One keystroke.
 *
 * The arrows are split by axis rather than by field: up and down change which
 * field has focus, left and right move inside the text. That costs line-by-line
 * navigation in the request box — but the cursor is an index into one string,
 * so left and right walk across a newline the same as any other character, and
 * a form where the arrows mean different things depending on which box you are
 * in is worse than one where they always mean the same thing.
 */
export function composeKey(state: ComposeState, input: string, key: KeyLike): ComposeAction {
  if (key.escape) return { kind: 'cancel' };

  if (key.upArrow || (key.tab && key.shift)) {
    return { kind: 'state', state: { ...state, field: step(state.field, -1) } };
  }
  if (key.downArrow || key.tab) {
    return { kind: 'state', state: { ...state, field: step(state.field, 1) } };
  }

  if (key.return) {
    const request = state.request.value.trim();
    // Sending nothing is not a thing to do; the screen stays open.
    if (request.length === 0) return { kind: 'ignore' };
    return { kind: 'submit', model: state.model.trim(), request };
  }

  if (state.field === 'model') {
    const delta = key.leftArrow ? -1 : key.rightArrow ? 1 : 0;
    if (delta === 0 || state.models.length === 0) return { kind: 'ignore' };
    const at = state.models.indexOf(state.model);
    const model = state.models[(at + delta + state.models.length) % state.models.length];
    return model === undefined ? { kind: 'ignore' } : { kind: 'state', state: { ...state, model } };
  }

  // ctrl+j is a literal newline with no `return` flag — measured, not assumed.
  if (input === '\n' && !key.return) {
    return {
      kind: 'state',
      state: { ...state, request: insert(state.request, '\n') },
    };
  }

  const request = editRequest(state.request, input, key);
  return request === undefined
    ? { kind: 'ignore' }
    : { kind: 'state', state: { ...state, request } };
}

function insert(draft: Draft, text: string): Draft {
  return {
    value: draft.value.slice(0, draft.cursor) + text + draft.value.slice(draft.cursor),
    cursor: draft.cursor + text.length,
  };
}

function editRequest(draft: Draft, input: string, key: KeyLike): Draft | undefined {
  if (key.leftArrow) return { ...draft, cursor: Math.max(0, draft.cursor - 1) };
  if (key.rightArrow) return { ...draft, cursor: Math.min(draft.value.length, draft.cursor + 1) };
  if (key.backspace || key.delete) {
    if (draft.cursor === 0) return undefined;
    return {
      value: draft.value.slice(0, draft.cursor - 1) + draft.value.slice(draft.cursor),
      cursor: draft.cursor - 1,
    };
  }
  if (key.ctrl) {
    if (input === 'u') return { value: '', cursor: 0 };
    if (input === 'a') return { ...draft, cursor: 0 };
    if (input === 'e') return { ...draft, cursor: draft.value.length };
    if (input === 'w') {
      const head = draft.value.slice(0, draft.cursor).replace(/\S+\s*$/, '');
      return { value: head + draft.value.slice(draft.cursor), cursor: head.length };
    }
    return undefined;
  }
  if (key.meta || input.length === 0) return undefined;
  // A paste arrives as one chunk; its newlines are meant, so they are kept.
  const clean = input.replace(/\r/g, '');
  return clean.length === 0 ? undefined : insert(draft, clean);
}

export function modelLabel(model: string): string {
  return model.length === 0 ? 'provider default' : model;
}
