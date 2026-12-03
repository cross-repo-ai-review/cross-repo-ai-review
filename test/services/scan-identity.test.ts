import { afterAll, describe, expect, it } from 'vitest';
import { scanDirectory } from '../../src/services/scan-directory.js';
import { removeTrees, writeTree } from '../helpers/fixture-dir.js';
import { mfeHost } from '../helpers/scan.js';

describe('the identity a scan reads', () => {
  afterAll(removeTrees);

  it('comes from the config file of the scanned commit', async () => {
    const dir = await writeTree({
      ...mfeHost(['Button']),
      '.cross-repo-ai-review.yml': 'version: 1\nidentity:\n  envVars: [HOST_BASE_URL]\n',
    });
    const { result } = await scanDirectory('host', dir);
    expect(result.identity).toEqual({ urls: [], envVars: ['HOST_BASE_URL'], databases: [] });
  });

  it('is absent without a file, with an invalid one, or with none declared', async () => {
    for (const config of [undefined, 'version: [unclosed', 'version: 1\n']) {
      const dir = await writeTree({
        ...mfeHost(['Button']),
        ...(config === undefined ? {} : { '.cross-repo-ai-review.yml': config }),
      });
      const { result } = await scanDirectory('host', dir);
      expect(result.identity).toBeUndefined();
    }
  });

  it('hands each extractor its block of the config file: a listed schema declares its event', async () => {
    const dir = await writeTree({
      ...mfeHost(['Button']),
      '.cross-repo-ai-review.yml':
        'version: 1\nextractors:\n  asyncapi:\n    schemas: [{ path: contracts/order.avsc, event: "kafka:orders" }]\n',
      'contracts/order.avsc':
        '{"type":"record","name":"Order","fields":[{"name":"id","type":"string"}]}',
    });
    const { result } = await scanDirectory('host', dir);
    const event = result.exposes.find((e) => e.name === 'kafka:orders');
    expect(event?.signature).toEqual({ family: 'kafka', payload: { fields: ['id'] } });
    expect(event?.dialect).toBe('schema-file');
  });
});
