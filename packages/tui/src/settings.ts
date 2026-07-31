import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { piedHome } from '@pied/core';
import { type ThemeName, detectTheme } from './theme.js';

/**
 * Settings that belong to the person, not the project.
 *
 * They live in PIED_HOME rather than `pied.config.json` because this surface
 * shows several projects at once: a theme stored per project would have to pick
 * one of them to believe, and would change under you as the cursor moved.
 */

export interface TuiSettings {
  /** 'auto' resolves per launch; anything else is the user having decided. */
  readonly theme: ThemeName | 'auto';
}

const DEFAULTS: TuiSettings = { theme: 'auto' };

export function settingsFile(): string {
  return join(piedHome(), 'tui.json');
}

export function loadSettings(): TuiSettings {
  try {
    const raw = JSON.parse(readFileSync(settingsFile(), 'utf8')) as Partial<TuiSettings>;
    const theme = raw.theme;
    if (theme === 'dark' || theme === 'light' || theme === 'auto') return { theme };
  } catch {
    // No file, or one we cannot read. Defaults are always usable.
  }
  return DEFAULTS;
}

export function saveSettings(s: TuiSettings): void {
  const path = settingsFile();
  mkdirSync(dirname(path), { recursive: true });
  // Write-then-rename: a half-written settings file would be read as defaults
  // on next launch, silently discarding a choice the user made on purpose.
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`);
  renameSync(tmp, path);
}

/** `PIED_TUI_THEME` wins over the file — it is how you check the other one once. */
export function resolveTheme(s: TuiSettings, env: NodeJS.ProcessEnv = process.env): ThemeName {
  const override = env['PIED_TUI_THEME'];
  if (override === 'dark' || override === 'light') return override;
  return s.theme === 'auto' ? detectTheme(env) : s.theme;
}
