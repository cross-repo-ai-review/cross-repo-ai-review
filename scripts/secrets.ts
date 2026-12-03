import { readFile } from 'node:fs/promises';
import { loadConfig } from '../src/config/env.js';
import { createMongoClient } from '../src/db/mongo.js';
import { AppError } from '../src/lib/errors.js';
import { generateKey, keyRingFrom } from '../src/secrets/crypto.js';
import { describeGitHubApp, GITHUB_APP_SECRET, saveGitHubApp } from '../src/secrets/github-app.js';
import {
  describeGitHubWebhookSecret,
  GITHUB_WEBHOOK_SECRET,
  saveGitHubWebhookSecret,
} from '../src/secrets/github-webhook.js';
import { SecretStore } from '../src/secrets/store.js';

// Admin helper for the encrypted secrets, until the admin API and Setup screen exist.
//   pnpm secrets generate-key                              # a new SECRETS_ENCRYPTION_KEY
//   pnpm secrets github-app set --app-id 123 --key-file ./app.pem
//   pnpm secrets github-app status                         # app id and key fingerprint, never the key
//   pnpm secrets github-app remove
//   pnpm secrets github-webhook set --secret-file ./secret.txt   # what GitHub signs deliveries with
//   pnpm secrets github-webhook status | remove
//   pnpm secrets list
//   pnpm secrets rotate                                    # re-encrypt under the current key
// The private key is read from a file, never from the command line, so it stays out of shell
// history and the process list. Nothing here prints a secret.

const args = process.argv.slice(2);
const value = (name: string) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};

if (args[0] === 'generate-key') {
  console.log(generateKey());
  process.exit(0);
}

try {
  await run();
} catch (error) {
  // A code and a message, never a stack trace: the message names a problem and no secret.
  const code = error instanceof AppError ? `${error.code}: ` : '';
  console.error(`${code}${error instanceof Error ? error.message : 'failed'}`);
  process.exitCode = 1;
}

async function run(): Promise<void> {
  const config = loadConfig();
  const client = createMongoClient(config.mongodbUri);
  try {
    const store = await SecretStore.open(client.db(), keyRingFrom(config.secrets));
    if (args[0] === 'github-app' && args[1] === 'set') {
      const appId = Number(value('--app-id'));
      const file = value('--key-file');
      if (file === undefined)
        throw new Error('usage: secrets github-app set --app-id <id> --key-file <path.pem>');
      const info = await saveGitHubApp(
        store,
        { appId, privateKey: await readFile(file, 'utf8') },
        process.env.USER ?? 'admin',
      );
      console.log(`stored GitHub App ${String(info.appId)}, key ${info.fingerprint}`);
    } else if (args[0] === 'github-app' && args[1] === 'status') {
      const info = await describeGitHubApp(store);
      console.log(
        info === undefined
          ? 'no GitHub App is stored'
          : `GitHub App ${String(info.appId)}, key ${info.fingerprint}, set ${info.updatedAt.toISOString()}${info.updatedBy === undefined ? '' : ` by ${info.updatedBy}`}`,
      );
    } else if (args[0] === 'github-app' && args[1] === 'remove') {
      console.log((await store.remove(GITHUB_APP_SECRET)) ? 'removed' : 'nothing to remove');
    } else if (args[0] === 'github-webhook' && args[1] === 'set') {
      const file = value('--secret-file');
      if (file === undefined)
        throw new Error('usage: secrets github-webhook set --secret-file <path>');
      const info = await saveGitHubWebhookSecret(
        store,
        await readFile(file, 'utf8'),
        process.env.USER ?? 'admin',
      );
      console.log(`stored the webhook secret (${String(info.length)} characters)`);
    } else if (args[0] === 'github-webhook' && args[1] === 'status') {
      const info = await describeGitHubWebhookSecret(store);
      console.log(
        info === undefined
          ? 'no webhook secret is stored'
          : `webhook secret of ${String(info.length)} characters, set ${info.updatedAt.toISOString()}${info.updatedBy === undefined ? '' : ` by ${info.updatedBy}`}`,
      );
    } else if (args[0] === 'github-webhook' && args[1] === 'remove') {
      console.log((await store.remove(GITHUB_WEBHOOK_SECRET)) ? 'removed' : 'nothing to remove');
    } else if (args[0] === 'list') {
      for (const s of await store.list())
        console.log(
          `${s.name}  v${String(s.version)}  ${s.encryptedWithCurrentKey ? 'current key' : 'OLD KEY: run rotate'}  ${s.updatedAt.toISOString()}`,
        );
    } else if (args[0] === 'rotate') {
      const { rotated, failed } = await store.rotate();
      console.log(`re-encrypted ${String(rotated)} secret(s)`);
      if (failed.length > 0) {
        console.log(`cannot be opened with the configured keys: ${failed.join(', ')}`);
        process.exitCode = 1;
      }
    } else {
      throw new Error(
        'usage: secrets generate-key | github-app set|status|remove | github-webhook set|status|remove | list | rotate',
      );
    }
  } finally {
    await client.close();
  }
}
