import { existsSync } from 'node:fs';
import { machineConfigFile } from '@pied/core';
import type { KeyLike } from './input.js';

/**
 * The first run.
 *
 * Everything here is also `pied config set --machine`, and that is the point:
 * the CLI stays non-interactive, this screen stays the only place that asks,
 * and neither is the only way to get a working setup. It is shown when the
 * machine layer does not exist yet, which is the closest thing to "first run"
 * that survives a reinstall.
 *
 * Three questions, no more. Where state goes, which model, how hard it thinks —
 * a wizard that asks about workspace setup or ports would be asking about a
 * project, and there is no project yet at this point.
 */

export type SetupField = 'home' | 'model' | 'effort';

function fields(): readonly SetupField[] {
  return homeIsFixed() ? ['model', 'effort'] : ['home', 'model', 'effort'];
}

/** `''` means "leave it to the provider", which is not the same as choosing low. */
export const EFFORT_CHOICES: readonly string[] = ['', 'low', 'medium', 'high', 'xhigh', 'max'];

export interface SetupState {
  readonly field: SetupField;
  readonly home: string;
  readonly model: string;
  readonly effort: string;
}

export type SetupAction =
  | { readonly kind: 'state'; readonly state: SetupState }
  | { readonly kind: 'save'; readonly state: SetupState }
  | { readonly kind: 'skip' }
  | { readonly kind: 'ignore' };

export function needsSetup(): boolean {
  return !existsSync(machineConfigFile());
}

/**
 * Whether the home can be chosen here at all.
 *
 * `PIED_HOME` beats the bootstrap file, so writing one while the variable is
 * set would record a preference that never takes effect — and a test that ran
 * with the variable set did exactly that to a real machine.
 */
export function homeIsFixed(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env['PIED_HOME'];
  return v !== undefined && v.length > 0;
}

export function startSetup(home: string, model = '', effort = ''): SetupState {
  return { field: fields()[0] ?? 'model', home, model, effort };
}

function step(field: SetupField, delta: number): SetupField {
  const all = fields();
  const at = all.indexOf(field);
  return all[(at + delta + all.length) % all.length] ?? field;
}

/**
 * Same axis split as the plan composer: up and down change the field, left and
 * right work inside it. On `effort` there is nothing to type, so left and right
 * walk the choices instead — a fixed set is a picker, not a text box.
 */
export function setupKey(state: SetupState, input: string, key: KeyLike): SetupAction {
  if (key.escape) return { kind: 'skip' };
  if (key.upArrow || (key.tab && key.shift)) {
    return { kind: 'state', state: { ...state, field: step(state.field, -1) } };
  }
  if (key.downArrow || key.tab) {
    return { kind: 'state', state: { ...state, field: step(state.field, 1) } };
  }
  if (key.return) {
    // A home is the one answer that cannot be blank: everything else falls back
    // to the provider, and there is nowhere for state to go without this.
    if (state.home.trim().length === 0) return { kind: 'ignore' };
    return { kind: 'save', state };
  }

  if (state.field === 'effort') {
    const at = EFFORT_CHOICES.indexOf(state.effort);
    const delta = key.leftArrow ? -1 : key.rightArrow ? 1 : 0;
    if (delta === 0) return { kind: 'ignore' };
    const next = EFFORT_CHOICES[(at + delta + EFFORT_CHOICES.length) % EFFORT_CHOICES.length];
    return next === undefined ? { kind: 'ignore' } : { kind: 'state', state: { ...state, effort: next } };
  }

  const current = state.field === 'home' ? state.home : state.model;
  const edited = editLine(current, input, key);
  if (edited === undefined) return { kind: 'ignore' };
  return {
    kind: 'state',
    state: state.field === 'home' ? { ...state, home: edited } : { ...state, model: edited },
  };
}

function editLine(value: string, input: string, key: KeyLike): string | undefined {
  if (key.backspace || key.delete) return value.slice(0, -1);
  if (key.ctrl && input === 'u') return '';
  if (key.ctrl || key.meta || key.leftArrow || key.rightArrow) return undefined;
  const clean = input.replace(/[\r\n]/g, '');
  return clean.length === 0 ? undefined : value + clean;
}

export function effortLabel(effort: string): string {
  return effort.length === 0 ? 'provider default' : effort;
}
