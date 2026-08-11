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

/**
 * The model has no such blank.
 *
 * "Leave it to the provider" reads like a default and is not one: the SDK picks
 * `claude-opus-4-5-20251101` regardless of anything the user has configured, and
 * the log could not even name it. Effort keeps its blank because an unset effort
 * costs nothing; an unset model costs money.
 */
export function modelChoices(models: readonly string[], chosen: string): readonly string[] {
  const all = [...models];
  if (chosen.length > 0 && !all.includes(chosen)) all.push(chosen);
  return all;
}

export interface SetupState {
  readonly field: SetupField;
  readonly home: string;
  readonly model: string;
  readonly effort: string;
  /**
   * What the providers said they can run, `''` first for "leave it to them".
   * Empty until the probe answers, which is why the field says it is waiting
   * rather than showing an empty picker.
   */
  readonly models: readonly string[];
  readonly modelsLoaded: boolean;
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
  return { field: fields()[0] ?? 'model', home, model, effort, models: [], modelsLoaded: false };
}

/**
 * The list a provider advertised, once it arrives.
 *
 * Anything already chosen is kept even if the provider does not list it — a
 * model set by hand in the config is not evidence that the config is wrong. The
 * first entry is selected when nothing was, so the screen never rests on a blank.
 */
export function withModels(state: SetupState, models: readonly string[]): SetupState {
  const all = modelChoices(models, state.model);
  return {
    ...state,
    models: all,
    modelsLoaded: true,
    model: state.model.length > 0 ? state.model : (all[0] ?? ''),
  };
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
    // Two answers cannot be blank. There is nowhere for state to go without a
    // home, and a blank model is the provider picking one nobody chose.
    if (state.home.trim().length === 0) return { kind: 'ignore' };
    if (state.model.length === 0) return { kind: 'ignore' };
    return { kind: 'save', state };
  }

  // Both of these are fixed sets, so the arrows walk them and typing does
  // nothing. A model the provider does not list is set with
  // `pied config set --machine defaultModel <name>`, which the footer prints —
  // better than a text box that silently accepts a name nothing will honour.
  if (state.field === 'effort') {
    const next = cycle(EFFORT_CHOICES, state.effort, key);
    return next === undefined ? { kind: 'ignore' } : { kind: 'state', state: { ...state, effort: next } };
  }
  if (state.field === 'model') {
    const next = cycle(state.models, state.model, key);
    return next === undefined ? { kind: 'ignore' } : { kind: 'state', state: { ...state, model: next } };
  }

  const edited = editLine(state.home, input, key);
  return edited === undefined
    ? { kind: 'ignore' }
    : { kind: 'state', state: { ...state, home: edited } };
}

function cycle(choices: readonly string[], current: string, key: KeyLike): string | undefined {
  const delta = key.leftArrow ? -1 : key.rightArrow ? 1 : 0;
  // Nothing to move to is not a move. Before the providers answer the model
  // list is one entry long, and reporting a change there would redraw the
  // screen to say the same thing.
  if (delta === 0 || choices.length < 2) return undefined;
  const at = choices.indexOf(current);
  return choices[(at + delta + choices.length) % choices.length];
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

export function modelLabel(state: SetupState): string {
  if (!state.modelsLoaded) return 'asking the providers…';
  return state.model.length === 0 ? 'no provider advertised one' : state.model;
}
