import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(
    new Map(
      Object.entries({
        'package.json': '{ "name": "mfe", "dependencies": { "react": "18.0.0" } }',
        ...files,
      }),
    ),
  );
  const registry = new PackRegistry().register(jsPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['browser-shared-state']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}
type Result = Awaited<ReturnType<typeof scan>>;
const written = (r: Result) => r.exposes.map((e) => e.name).sort();
const read = (r: Result) =>
  r.consumes.map((c) => `${c.reference.specifier}:${c.reference.name}`).sort();
const fieldsOf = (r: Result, name: string) =>
  r.consumes
    .find((c) => c.reference.name === name)
    ?.usages.flatMap((u) => (u.details as { fieldsRead?: string[] } | undefined)?.fieldsRead ?? []);

describe('browser-shared-state', () => {
  it('reads writes and reads of window globals, with the path read, and ignores what the browser provides', async () => {
    const result = await scan({
      'a.ts': `window.appState = { user: null, theme: 'x' };
(globalThis as any).other = 1;
const n = window.appState.user.name;
window.appState.refresh();
window.location.href; window.scrollTo(0, 0); window.addEventListener('click', f);`,
    });
    expect(written(result)).toEqual(['window:appState', 'window:other']);
    expect(result.exposes.find((e) => e.name === 'window:appState')?.signature).toEqual({
      family: 'window',
      fields: ['theme', 'user'],
    });
    expect(read(result)).toEqual(['window:appState']);
    expect(fieldsOf(result, 'appState')).toEqual(['user', 'user.name']);
  });

  it('reads storage keys through methods, properties, constants and the storage event', async () => {
    const result = await scan({
      'a.ts': `const KEY = 'cart';
localStorage.setItem(KEY, JSON.stringify({ items: [] }));
sessionStorage.setItem('tok', 'x');
window.localStorage.getItem('prefs');
localStorage.removeItem('gone');
localStorage.lastSeen = 1;
const v = localStorage.lastSeen;
localStorage.clear(); localStorage.length;
window.addEventListener('storage', (e) => { if (e.key === 'cart') go(); });`,
    });
    expect(written(result)).toEqual([
      'localStorage:cart',
      'localStorage:lastSeen',
      'sessionStorage:tok',
    ]);
    expect(read(result)).toEqual([
      'localStorage:cart',
      'localStorage:gone',
      'localStorage:lastSeen',
      'localStorage:prefs',
    ]);
  });

  it('reads custom events with their detail, and skips events the browser fires', async () => {
    const result = await scan({
      'a.ts': `window.dispatchEvent(new CustomEvent('cart:updated', { detail: { count: 1 } }));
window.dispatchEvent(new Event('ready'));
new Event('click');
window.addEventListener('cart:updated', function (e) { use(e.detail.count, e.detail.total); });
window.addEventListener('ready', ({ detail: { id } }) => id);
window.addEventListener('keydown', () => {});`,
    });
    expect(written(result)).toEqual(['event:cart:updated', 'event:ready']);
    expect(read(result)).toEqual(['event:cart:updated', 'event:ready']);
    expect(fieldsOf(result, 'cart:updated')).toEqual(['count', 'total']);
    expect(fieldsOf(result, 'ready')).toEqual(['id']);
  });

  it('reads BroadcastChannels, and postMessage types sent and tested, not messages to a worker', async () => {
    const result = await scan({
      'a.ts': `const ch = new BroadcastChannel('sync');
ch.postMessage({ a: 1 });
ch.onmessage = () => {};
parent.postMessage({ type: 'ready', height: 3 }, '*');
myWorker.postMessage({ type: 'job' });
postMessage({ nothing: 1 });
window.addEventListener('message', (e) => {
  if (e.data.type === 'ack') return;
  switch (e.data.action) { case 'go': case 'stop': break; }
});`,
    });
    expect(written(result)).toEqual(['channel:sync', 'message:ready']);
    expect(read(result)).toEqual(['channel:sync', 'message:ack', 'message:go', 'message:stop']);
  });

  it('skips names that are not literals, and files that mention no browser API', async () => {
    const result = await scan({
      'a.ts':
        'localStorage.setItem(key, 1); window.dispatchEvent(new CustomEvent(name)); window[dynamic] = 1;',
      'b.ts': 'const x = { type: "a" }; emitter.postMessage(x);',
    });
    expect(result.exposes).toEqual([]);
    expect(result.consumes).toEqual([]);
  });
});
