import { readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { BrainStore } from '../src/brain/store.js';
import { loadConfig } from '../src/config/env.js';
import { createMongoClient } from '../src/db/mongo.js';
import { AppError } from '../src/lib/errors.js';
import { runProvidersCli } from '../src/providers/cli.js';
import { ProviderSettings } from '../src/providers/settings.js';
import { keyRingFrom } from '../src/secrets/crypto.js';
import { SecretStore } from '../src/secrets/store.js';

// Admin helper for model providers, until the admin API and Setup screen exist.
//   pnpm providers add --file ./provider.json [--credential-file ./key.txt] [--acknowledge-external]
//   pnpm providers list | test <name> | enable <name> | disable <name> | remove <name>
//   pnpm providers roles show | roles set --reasoning claude --summary local-ollama --fallback local-ollama
//   pnpm providers repo local-only <repoId> on|off
// The API key is read from a file, never from the command line. An `external` provider needs
// --acknowledge-external: that is the admin agreeing that code may leave the network.

try {
  const config = loadConfig();
  const client = createMongoClient(config.mongodbUri);
  try {
    const db = client.db();
    const secrets = await SecretStore.open(db, keyRingFrom(config.secrets));
    await runProvidersCli(process.argv.slice(2), {
      settings: await ProviderSettings.open(db, secrets),
      store: await BrainStore.open(db),
      actor: `cli:${userInfo().username}`,
      readFile: (path) => readFile(path, 'utf8'),
      print: (line) => {
        console.log(line);
      },
    });
  } finally {
    await client.close();
  }
} catch (error) {
  // A code and a message, never a stack trace: the message names a problem and no secret.
  const code = error instanceof AppError ? `${error.code}: ` : '';
  console.error(`${code}${error instanceof Error ? error.message : 'failed'}`);
  process.exitCode = 1;
}
