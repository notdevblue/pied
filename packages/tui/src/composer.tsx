import type { ReactNode } from 'react';
import { Box, Text } from 'ink';
import type { ProjectView } from './fleet.js';
import { fit, wrap } from './model.js';
import { usePalette } from './palette.js';
import type { Draft, KeyLike } from './input.js';

/**
 * A screen, not a prompt line.
 *
 * Two reasons it stopped being one. With several projects, a request has to say
 * which one it is for, and a one-line input has nowhere to put that choice. And
 * a plan request is usually a paragraph — the thing the orchestrator splits up —
 * which a single line makes miserable to write and impossible to re-read.
 */

export interface ComposerState {
  readonly projectDir: string;
  readonly draft: Draft;
  readonly model: string;
  readonly field: 'project' | 'request' | 'model';
}

export type ComposerEvent =
  | { readonly kind: 'state'; readonly state: ComposerState }
  | { readonly kind: 'submit'; readonly projectDir: string; readonly request: string; readonly model: string }
  | { readonly kind: 'cancel' }
  | { readonly kind: 'ignore' };

const FIELDS: ComposerState['field'][] = ['project', 'request', 'model'];

/** Stands in for the caret while the text is wrapped. Never typed by a user. */
const CARET = String.fromCharCode(0);

/**
 * `enter` sends and `ctrl+j` inserts a newline.
 *
 * Measured, not assumed: ink reports ctrl+j as the character `\n` with no
 * `return` flag, while enter arrives as `\r` with one, so the two are cleanly
 * separable. `alt+enter` is not — it comes through as a bare `\r` — so it is
 * deliberately unused.
 */
export function composerKey(
  state: ComposerState,
  input: string,
  key: KeyLike,
  projects: readonly ProjectView[],
): ComposerEvent {
  if (key.escape) return { kind: 'cancel' };

  if (key.tab) {
    const at = FIELDS.indexOf(state.field);
    const next = FIELDS[(at + (key.shift ? FIELDS.length - 1 : 1)) % FIELDS.length];
    return next === undefined ? { kind: 'ignore' } : { kind: 'state', state: { ...state, field: next } };
  }

  if (state.field === 'project') {
    const at = projects.findIndex((p) => p.entry.dir === state.projectDir);
    const step = key.leftArrow ? -1 : key.rightArrow ? 1 : 0;
    if (step !== 0 && projects.length > 0) {
      const i = (at + step + projects.length) % projects.length;
      const dir = projects[i]?.entry.dir;
      return dir === undefined ? { kind: 'ignore' } : { kind: 'state', state: { ...state, projectDir: dir } };
    }
  }

  if (key.return) {
    const request = state.draft.value.trim();
    if (request.length === 0) return { kind: 'ignore' };
    return { kind: 'submit', projectDir: state.projectDir, request, model: state.model.trim() };
  }

  if (state.field === 'model') {
    const model = editLine(state.model, input, key);
    return model === undefined ? { kind: 'ignore' } : { kind: 'state', state: { ...state, model } };
  }
  if (state.field !== 'request') return { kind: 'ignore' };

  // ctrl+j: a literal newline with no `return` flag.
  if (input === '\n' && !key.return) {
    return {
      kind: 'state',
      state: {
        ...state,
        draft: {
          value: `${state.draft.value.slice(0, state.draft.cursor)}\n${state.draft.value.slice(state.draft.cursor)}`,
          cursor: state.draft.cursor + 1,
        },
      },
    };
  }

  const draft = editDraft(state.draft, input, key);
  return draft === undefined ? { kind: 'ignore' } : { kind: 'state', state: { ...state, draft } };
}

function editDraft(draft: Draft, input: string, key: KeyLike): Draft | undefined {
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
  if (key.meta || key.upArrow || key.downArrow || input.length === 0) return undefined;
  const clean = input.replace(/\r/g, '');
  if (clean.length === 0) return undefined;
  return {
    value: draft.value.slice(0, draft.cursor) + clean + draft.value.slice(draft.cursor),
    cursor: draft.cursor + clean.length,
  };
}

function editLine(value: string, input: string, key: KeyLike): string | undefined {
  if (key.backspace || key.delete) return value.slice(0, -1);
  if (key.ctrl && input === 'u') return '';
  if (key.ctrl || key.meta || key.upArrow || key.downArrow || key.leftArrow || key.rightArrow) {
    return undefined;
  }
  const clean = input.replace(/[\r\n]/g, '');
  return clean.length === 0 ? undefined : value + clean;
}

export function Composer({
  state,
  projects,
  geo,
}: {
  state: ComposerState;
  projects: readonly ProjectView[];
  geo: { cols: number; rows: number };
}) {
  const p = usePalette();
  const project = projects.find((x) => x.entry.dir === state.projectDir);
  const live = projects.filter((x) => x.status === 'connected').length;
  const width = geo.cols - 4;

  // The caret is drawn: ink does not move the terminal's own. The sentinel
  // goes in *before* wrapping so it occupies a column and lands on the right
  // line — splicing it in afterwards would put it wherever the wrap fell.
  const before = state.draft.value.slice(0, state.draft.cursor);
  const after = state.draft.value.slice(state.draft.cursor);
  const lines = wrap(`${before}${CARET}${after}`, width - 2);
  const boxHeight = Math.max(3, Math.min(lines.length + 2, geo.rows - 12));

  return (
    <Box flexDirection="column" width={geo.cols} height={geo.rows} paddingX={1}>
      <Text bold>new plan</Text>
      <Text color={p.muted}>{'─'.repeat(Math.max(0, geo.cols - 2))}</Text>

      <Field label="project" focused={state.field === 'project'}>
        <Text>{`◂ ${fit(project?.entry.name ?? '(none)', 28)} ▸`}</Text>
        <Text color={p.muted}>{`   ${projects.length} registered, ${live} running`}</Text>
      </Field>

      <Field label="model" focused={state.field === 'model'}>
        <Text>{state.model.length > 0 ? state.model : ''}</Text>
        {state.model.length === 0 && <Text color={p.muted}>provider default</Text>}
      </Field>

      <Box marginTop={1}>
        <Text bold>What needs doing?</Text>
      </Box>
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={state.field === 'request' ? p.accent : p.muted}
        height={boxHeight}
        width={width}
      >
        {lines.map((l, i) => (
          <CaretLine key={i} line={l} focused={state.field === 'request'} />
        ))}
      </Box>

      <Text color={p.muted}>
        {fit(
          'The orchestrator reads this project read-only and comes back with a plan. Nothing is dispatched until you approve it.',
          geo.cols - 2,
        )}
      </Text>
      <Box flexGrow={1} />
      <Text>[tab] field   [ctrl+j] newline   [enter] send   [esc] cancel</Text>
    </Box>
  );
}

function CaretLine({ line, focused }: { line: string; focused: boolean }) {
  const at = line.indexOf(CARET);
  if (at === -1) return <Text>{line}</Text>;
  const after = line.slice(at + 1);
  return (
    <Text>
      {line.slice(0, at)}
      <Text inverse={focused}>{after.slice(0, 1) || ' '}</Text>
      {after.slice(1)}
    </Text>
  );
}

function Field({
  label,
  focused,
  children,
}: {
  label: string;
  focused: boolean;
  children: ReactNode;
}) {
  const p = usePalette();
  return (
    <Box>
      <Text color={focused ? p.accent : p.muted} bold={focused}>
        {`${focused ? '▸' : ' '} ${label.padEnd(9)}`}
      </Text>
      {children}
    </Box>
  );
}
