import type { Logger } from '@pied/plugin-api';

/**
 * Logs go to stderr. Always.
 *
 * stdout is reserved for `--json` payloads so a caller can pipe
 * `pied doctor --json | jq` without filtering log noise out first. A log line
 * written to stdout would corrupt that contract.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger(level: LogLevel = 'info'): Logger {
  const min = ORDER[level];
  const write = (lvl: LogLevel, msg: string, meta?: Record<string, unknown>): void => {
    if (ORDER[lvl] < min) return;
    const line = { at: new Date().toISOString(), level: lvl, msg, ...(meta ?? {}) };
    process.stderr.write(`${JSON.stringify(line)}\n`);
  };
  return {
    debug: (m, meta) => write('debug', m, meta),
    info: (m, meta) => write('info', m, meta),
    warn: (m, meta) => write('warn', m, meta),
    error: (m, meta) => write('error', m, meta),
  };
}

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};
