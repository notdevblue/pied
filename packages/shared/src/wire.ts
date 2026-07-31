import type { Command, CommandResults, CommandType, StatusSnapshot } from './commands.js';
import type { DomainEvent, StoredEvent } from './events.js';

/** Structured error shape used by every surface. `hint` tells an AI what to do next. */
export interface PiedError {
  readonly code: string;
  readonly message: string;
  readonly hint?: string;
  readonly docs?: string;
}

export type ClientMessage =
  | { readonly kind: 'command'; readonly id: string; readonly command: Command }
  | { readonly kind: 'subscribe'; readonly sinceSeq?: number };

export type ServerMessage =
  /** Sent immediately on connect: full replay point + current derived state. */
  | {
      readonly kind: 'hello';
      readonly version: string;
      readonly snapshot: StatusSnapshot;
      readonly lastSeq: number;
    }
  | { readonly kind: 'event'; readonly stored: StoredEvent<DomainEvent> }
  | {
      readonly kind: 'result';
      readonly id: string;
      readonly ok: true;
      readonly data: CommandResults[CommandType];
    }
  | { readonly kind: 'result'; readonly id: string; readonly ok: false; readonly error: PiedError };

export const DEFAULT_PORT = 4517;
export const DEFAULT_HOST = '127.0.0.1';
