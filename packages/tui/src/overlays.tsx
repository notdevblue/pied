import { Box, Text } from 'ink';
import type { DoctorReport } from '@pied/plugin-api';
import type { CommandResults } from '@pied/shared';
import { fit, visibleSlice, wrap } from './model.js';

export type PluginRow = CommandResults['plugin.list']['plugins'][number];

export interface Choice {
  readonly label: string;
  /** Irreversible or outward-facing. Never the default focus. */
  readonly danger?: boolean;
  readonly run: () => void;
}

export interface ConfirmState {
  readonly title: string;
  readonly lines: readonly string[];
  readonly choices: readonly Choice[];
  readonly focus: number;
}

/**
 * Every human gate goes through this.
 *
 * Focus starts on the first choice and the first choice is always the harmless
 * one, because the alternative is a layout where one mistyped key pushes to a
 * remote. The letters are not accelerators for the same reason — you move to a
 * decision and then take it.
 */
export function Confirm({ state, width, height }: { state: ConfirmState; width: number; height: number }) {
  const body = state.lines
    .flatMap((l) => wrap(l, width - 6))
    // Ink drops a Text with no content, so a deliberate blank has to be a space.
    .map((l) => (l.length === 0 ? ' ' : l))
    .slice(0, Math.max(1, height - 6));
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="yellow" width={width - 2}>
      <Text bold color="yellow">
        {fit(state.title, width - 6)}
      </Text>
      <Text> </Text>
      {body.map((l, i) => (
        <Text key={i}>{l}</Text>
      ))}
      <Text> </Text>
      <Box>
        {state.choices.map((c, i) => (
          <Text
            key={c.label}
            inverse={i === state.focus}
            color={c.danger ? 'red' : undefined}
            bold={i === state.focus}
          >
            {` ${c.label} `}
          </Text>
        ))}
      </Box>
      <Text dimColor>←→ move · enter choose · esc cancel</Text>
    </Box>
  );
}

export function Pager({
  title,
  lines,
  width,
  height,
  scroll,
}: {
  title: string;
  lines: readonly string[];
  width: number;
  height: number;
  scroll: number;
}) {
  const view = Math.max(1, height - 2);
  return (
    <Box flexDirection="column" width={width}>
      <Text bold>
        {title}
        <Text dimColor>{`  (${lines.length} lines)`}</Text>
      </Text>
      {visibleSlice(lines, view, scroll).map((l, i) => (
        <Text key={i} color={diffColour(l)} wrap="truncate">
          {l}
        </Text>
      ))}
      <Text dimColor>↑↓ / PgUp PgDn / g G scroll · esc close</Text>
    </Box>
  );
}

function diffColour(line: string): string | undefined {
  if (line.startsWith('+') && !line.startsWith('+++')) return 'green';
  if (line.startsWith('-') && !line.startsWith('---')) return 'red';
  if (line.startsWith('@@')) return 'cyan';
  return undefined;
}

/**
 * Same data as `pied plugin list` and `pied doctor`.
 *
 * The CLI is the primary surface for both, so this shows the command that
 * produced each section rather than inventing its own vocabulary — the web
 * panel makes the same choice.
 */
export function SystemPanel({
  plugins,
  doctor,
  width,
  height,
}: {
  plugins: readonly PluginRow[] | undefined;
  doctor: DoctorReport | undefined;
  width: number;
  height: number;
}) {
  return (
    <Box flexDirection="column" width={width} height={height}>
      <Text bold>
        system <Text dimColor>· r refresh · esc close</Text>
      </Text>
      <Text bold dimColor>
        {'plugins · pied plugin list'}
      </Text>
      {plugins === undefined ? (
        <Text dimColor> loading…</Text>
      ) : (
        plugins.map((p) => (
          <Text key={p.id} color={p.status === 'loaded' ? undefined : 'red'}>
            {fit(
              ` ${p.status === 'loaded' ? 'ok  ' : 'FAIL'} ${p.id} (${p.kind}) ${p.displayName}${p.reason ? ` — ${p.reason}` : ''}`,
              width,
            )}
          </Text>
        ))
      )}
      <Text bold dimColor>
        {'doctor · pied doctor'}
      </Text>
      {doctor === undefined ? (
        <Text dimColor> loading…</Text>
      ) : (
        doctor.checks.map((c) => (
          <Box key={c.id} flexDirection="column">
            <Text color={c.status === 'fail' ? 'red' : c.status === 'warn' ? 'yellow' : undefined}>
              {fit(` ${c.status.padEnd(4)} ${c.id}  ${c.detail}`, width)}
            </Text>
            {c.fix && (
              <Text dimColor>
                {fit(
                  `      ${c.fix.automatable ? 'fix' : 'fix (run this yourself)'}: ${c.fix.command}`,
                  width,
                )}
              </Text>
            )}
          </Box>
        ))
      )}
    </Box>
  );
}
