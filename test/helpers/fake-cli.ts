import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * A stand-in for the agent CLI: a script that reads its prompt from stdin and acts on a keyword
 * in it. `DUMP` echoes what it was given as its answer, so tests can check args, working
 * directory, environment and input.
 */
const SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs');
const stdin = fs.readFileSync(0, 'utf8');
const out = (value) => process.stdout.write(JSON.stringify(value));
const ok = (result) => out({
  result,
  is_error: false,
  usage: { input_tokens: 3, cache_creation_input_tokens: 100, cache_read_input_tokens: 20, output_tokens: 9 },
  modelUsage: { 'claude-fake-1': {} },
});
if (stdin.includes('SLEEP')) setInterval(() => {}, 1000);
else if (stdin.includes('EXIT3')) { process.stderr.write('boom key=' + process.env.ANTHROPIC_API_KEY); process.exit(3); }
else if (stdin.includes('ERRFLAG')) out({ result: 'Credit balance is too low', is_error: true });
else if (stdin.includes('NOTJSON')) process.stdout.write('hello');
else if (stdin.includes('BIG')) process.stdout.write('x'.repeat(9 * 1024 * 1024));
else if (stdin.includes('DUMP')) ok(JSON.stringify({
  args: process.argv.slice(2),
  cwd: process.cwd(),
  entries: fs.readdirSync('.'),
  env: Object.keys(process.env).sort(),
  apiKey: process.env.ANTHROPIC_API_KEY ?? null,
  stdin,
}));
else ok('{"ok":true}');
`;

export async function writeFakeCli(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'crr-fake-cli-'));
  const file = path.join(dir, 'fake-agent');
  await writeFile(file, SCRIPT);
  await chmod(file, 0o755);
  return file;
}
