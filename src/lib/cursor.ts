import { AppError } from './errors.js';

export class InvalidCursorError extends AppError {
  constructor() {
    super('INVALID_CURSOR', 'The cursor is not one this endpoint returned', 400);
  }
}

/** Opaque to clients: the sort key of the last item on the page, in a form only we read back. */
export function encodeCursor(parts: readonly string[]): string {
  return Buffer.from(JSON.stringify(parts), 'utf8').toString('base64url');
}

/** The parts of a cursor made by `encodeCursor` with exactly `length` parts; anything else is refused. */
export function decodeCursor(cursor: string, length: number): string[] {
  let parts: unknown;
  try {
    parts = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidCursorError();
  }
  if (
    !Array.isArray(parts) ||
    parts.length !== length ||
    !parts.every((p): p is string => typeof p === 'string') ||
    encodeCursor(parts) !== cursor
  )
    throw new InvalidCursorError();
  return parts;
}
