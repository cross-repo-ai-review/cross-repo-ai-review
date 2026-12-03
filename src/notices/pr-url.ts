/**
 * The address of a PR, built from the registered repo's git address, so nothing in the PR's own
 * text can change where a notice links to. Only a GitHub-style address (`https://host/org/repo`) is
 * understood; for another the notice carries no link and is not sent.
 */
export function pullRequestUrl(gitUrl: string, pr: number): string | undefined {
  try {
    const url = new URL(gitUrl);
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return undefined;
    const parts = url.pathname
      .replace(/\.git$/, '')
      .split('/')
      .filter(Boolean);
    if (parts.length !== 2) return undefined;
    return `https://${url.host}/${parts.join('/')}/pull/${String(pr)}`;
  } catch {
    return undefined;
  }
}
