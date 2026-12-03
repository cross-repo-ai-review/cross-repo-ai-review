import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

type Compose = { services: Record<string, { environment?: Record<string, string> }> };
const compose = parse(readFileSync('compose.yaml', 'utf8')) as Compose;

describe('the Compose stack', () => {
  it('gives the hub and the worker the same PUBLIC_URL, because the worker links to the hub in pull request comments', () => {
    const hub = compose.services['hub']?.environment?.['PUBLIC_URL'];
    const worker = compose.services['worker']?.environment?.['PUBLIC_URL'];
    expect(hub).toBeDefined();
    expect(worker).toBe(hub);
  });

  it('is the same in the Helm chart, where the hub and the worker read one shared config', () => {
    for (const file of ['hub', 'worker'])
      expect(readFileSync(`charts/cross-repo-ai-review/templates/${file}.yaml`, 'utf8')).toContain(
        'crr.envFrom',
      );
    expect(readFileSync('charts/cross-repo-ai-review/templates/configmap.yaml', 'utf8')).toContain(
      'PUBLIC_URL',
    );
  });
});
