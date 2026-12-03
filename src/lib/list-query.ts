import { decodeCursor, encodeCursor, InvalidCursorError } from './cursor.js';

export const SORT_ORDERS = ['asc', 'desc'] as const;
export type SortOrder = (typeof SORT_ORDERS)[number];

/** What a list endpoint takes besides the sort: where to start and how much, and what to find. */
export interface ListQuery {
  limit: number;
  cursor?: string;
  /** Only rows whose name matches this text, ignoring case. */
  q?: string;
  order?: SortOrder;
}

/** A table is paged by position, so a page is `offset` rows in; nobody can ask for a page past this. */
export const MAX_OFFSET = 100_000;

export const encodeOffset = (offset: number): string => encodeCursor([String(offset)]);

/** The row a page starts at, from the `nextCursor` of the page before it (0 for the first page). */
export function decodeOffset(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const [text = ''] = decodeCursor(cursor, 1);
  const offset = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(offset) || offset > MAX_OFFSET)
    throw new InvalidCursorError();
  return offset;
}

/** The cursor of the page after one that started at `offset` and showed `shown` of `total` rows. */
export function nextCursorOf(offset: number, shown: number, total: number): string | null {
  return shown > 0 && offset + shown < total ? encodeOffset(offset + shown) : null;
}

/** A case-insensitive "contains" test for text typed by a person; nothing in it is a pattern. */
export function containing(text: string): RegExp {
  return new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
}

/** Sort by `field` in the direction asked, then by `tieBreak` ascending, so a page never reorders. */
export function sortBy(
  field: string,
  tieBreak: string,
  order: SortOrder | undefined,
): Record<string, 1 | -1> {
  const direction = order === 'desc' ? -1 : 1;
  return field === tieBreak ? { [field]: direction } : { [field]: direction, [tieBreak]: 1 };
}
