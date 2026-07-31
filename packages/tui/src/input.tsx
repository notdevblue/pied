import { Box, Text } from 'ink';

/**
 * A one-line editor, hand-rolled.
 *
 * Not for lack of a package — the reason is the mode prefix. The input has to
 * say out loud whether the next enter asks the orchestrator or answers an
 * agent, and it must never switch because the selection moved under a
 * half-typed line.
 */

export interface Draft {
  readonly value: string;
  readonly cursor: number;
}

export const EMPTY_DRAFT: Draft = { value: '', cursor: 0 };

/** Only what this editor reads. Ink's `Key` satisfies it structurally. */
export interface KeyLike {
  readonly leftArrow?: boolean;
  readonly rightArrow?: boolean;
  readonly backspace?: boolean;
  readonly delete?: boolean;
  readonly return?: boolean;
  readonly escape?: boolean;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
  readonly tab?: boolean;
  readonly shift?: boolean;
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
}

export type Edit =
  | { readonly kind: 'draft'; readonly draft: Draft }
  | { readonly kind: 'submit'; readonly value: string }
  | { readonly kind: 'cancel' }
  | { readonly kind: 'ignore' };

export function applyKey(draft: Draft, input: string, key: KeyLike): Edit {
  if (key.escape) return { kind: 'cancel' };
  if (key.return) {
    const value = draft.value.trim();
    return value.length === 0 ? { kind: 'cancel' } : { kind: 'submit', value };
  }
  if (key.leftArrow) return { kind: 'draft', draft: { ...draft, cursor: Math.max(0, draft.cursor - 1) } };
  if (key.rightArrow) {
    return { kind: 'draft', draft: { ...draft, cursor: Math.min(draft.value.length, draft.cursor + 1) } };
  }
  // Windows sends 0x08 (backspace), most terminals 0x7f (delete). Both mean
  // "rub out the character behind the cursor" from a one-line editor.
  if (key.backspace || key.delete) {
    if (draft.cursor === 0) return { kind: 'ignore' };
    return {
      kind: 'draft',
      draft: {
        value: draft.value.slice(0, draft.cursor - 1) + draft.value.slice(draft.cursor),
        cursor: draft.cursor - 1,
      },
    };
  }
  if (key.ctrl) {
    if (input === 'u') return { kind: 'draft', draft: EMPTY_DRAFT };
    if (input === 'a') return { kind: 'draft', draft: { ...draft, cursor: 0 } };
    if (input === 'e') return { kind: 'draft', draft: { ...draft, cursor: draft.value.length } };
    if (input === 'w') {
      const head = draft.value.slice(0, draft.cursor).replace(/\S+\s*$/, '');
      return { kind: 'draft', draft: { value: head + draft.value.slice(draft.cursor), cursor: head.length } };
    }
    return { kind: 'ignore' };
  }
  if (key.meta || key.tab || key.upArrow || key.downArrow) return { kind: 'ignore' };
  // A paste arrives as one multi-character chunk, so insert the whole thing.
  if (input.length === 0) return { kind: 'ignore' };
  const clean = input.replace(/[\r\n]/g, ' ');
  return {
    kind: 'draft',
    draft: {
      value: draft.value.slice(0, draft.cursor) + clean + draft.value.slice(draft.cursor),
      cursor: draft.cursor + clean.length,
    },
  };
}

export function InputLine({
  prefix,
  draft,
  width,
}: {
  prefix: string;
  draft: Draft;
  width: number;
}) {
  const before = draft.value.slice(0, draft.cursor);
  const after = draft.value.slice(draft.cursor);
  // Ink does not move the hardware cursor, so the caret is drawn.
  return (
    <Box width={width}>
      <Text color="cyan">{`${prefix} `}</Text>
      <Text>{before}</Text>
      <Text inverse>{after.slice(0, 1) || ' '}</Text>
      <Text>{after.slice(1)}</Text>
    </Box>
  );
}
