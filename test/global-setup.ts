import { readFileSync } from 'node:fs';
import semver from 'semver';

/**
 * Runs once before all test files. The project requires one Node major (`engines` and `.nvmrc`),
 * and a result from another does not count: a run on the wrong version once passed locally for a
 * whole session while CI used the right one. Fail early, with the fix in the message.
 */
export default function setup(): void {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { engines?: { node?: string } };
  const wanted = pkg.engines?.node;
  if (wanted === undefined || semver.satisfies(process.versions.node, wanted)) return;
  // Printed and exited, not thrown: Vitest cannot render an error thrown here on the wrong Node.
  console.error(
    `\nThese tests need Node ${wanted} (see .nvmrc), but this is Node ${process.versions.node}. Run \`nvm use\` first.\n`,
  );
  process.exit(1);
}
