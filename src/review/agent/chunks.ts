import type { ModelCall } from './calls.js';
import type { RoleOutcome } from './runner.js';

/** The most uses put to the model in one call. */
export const MAX_USES_PER_CALL = 10;

export interface Stopped {
  reason: 'no-model' | 'failed';
  code: string;
}

export interface Chunk<T> {
  /** Whether the call carries code that may only go to a local provider. */
  localOnly: boolean;
  items: T[];
}

/**
 * Splits uses into calls. A call may go only to a provider that may receive the code of every repo
 * in it, so uses from a local-only consumer are kept apart from the rest, and the rest are as
 * open as the PR repo itself is. Calls hold at most `MAX_USES_PER_CALL` uses.
 */
export function consentChunks<T extends { consumerLocalOnly: boolean }>(
  items: readonly T[],
  providerLocalOnly: boolean,
  size = MAX_USES_PER_CALL,
): Chunk<T>[] {
  const groups = [
    { localOnly: providerLocalOnly, items: items.filter((u) => !u.consumerLocalOnly) },
    { localOnly: true, items: items.filter((u) => u.consumerLocalOnly) },
  ];
  const chunks: Chunk<T>[] = [];
  for (const group of groups)
    for (let at = 0; at < group.items.length; at += size)
      chunks.push({
        localOnly: group.localOnly,
        items: group.items.slice(at, at + size),
      });
  return chunks;
}

/**
 * Asks about each chunk in turn (a local model usually serves one request at a time), hands each
 * good answer to `onOk`, and collects every call's cost and why any call did not answer. A chunk
 * the consent gate refuses is not retried for other chunks of the same kind: they would be
 * refused the same way.
 */
export async function askInChunks<T, V>(
  chunks: readonly Chunk<T>[],
  ask: (chunk: Chunk<T>) => Promise<RoleOutcome<V>>,
  onOk: (chunk: Chunk<T>, value: V) => void,
): Promise<{ calls: ModelCall[]; stopped: Stopped[] }> {
  const calls: ModelCall[] = [];
  const stopped: Stopped[] = [];
  const refused = new Set<boolean>();
  for (const chunk of chunks) {
    if (refused.has(chunk.localOnly)) continue;
    const outcome = await ask(chunk);
    calls.push(...outcome.calls);
    if (outcome.kind === 'ok') {
      onOk(chunk, outcome.value);
      continue;
    }
    if (outcome.kind === 'no-model') {
      stopped.push({ reason: 'no-model', code: outcome.reason });
      refused.add(chunk.localOnly);
    } else {
      stopped.push({ reason: 'failed', code: outcome.code });
    }
  }
  return { calls, stopped };
}
