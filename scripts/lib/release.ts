/** Semantic version with a leading `v`: no leading zeros, optional pre-release part, no build metadata. */
const NUMBER = '(0|[1-9]\\d*)';
const PRERELEASE_ID = '(0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)';
export const TAG_PATTERN = new RegExp(
  `^v(${NUMBER}\\.${NUMBER}\\.${NUMBER}(-${PRERELEASE_ID}(\\.${PRERELEASE_ID})*)?)$`,
);

export interface ReleaseInput {
  /** The git tag being released, for example `v0.1.0`. */
  tag: string;
  /** `version` in package.json. */
  packageVersion: string;
  /** The `openapi.json` in the tagged commit, as text. */
  committedSpec: string;
  /** The document the code generates now, as the text `pnpm openapi` would write. */
  generatedSpec: string;
}

export interface ReleaseCheck {
  problems: string[];
  /** A tag with a pre-release part (`v0.1.0-rc.1`) is published as a pre-release. */
  prerelease: boolean;
  /** `info.version` of the published spec, when it can be read. */
  apiVersion?: string;
}

export function isPrerelease(tag: string): boolean {
  return TAG_PATTERN.exec(tag)?.[5] !== undefined;
}

/**
 * What must hold before `openapi.json` is attached to a release: the tag is a version, it is the
 * version in package.json (so the release and the package cannot disagree), and the committed
 * spec is the one the code generates (so the UI never builds against a stale contract).
 */
export function checkRelease(input: ReleaseInput): ReleaseCheck {
  const problems: string[] = [];
  const match = TAG_PATTERN.exec(input.tag);
  if (match === null)
    problems.push(`The tag "${input.tag}" is not a version such as v1.2.3 or v1.2.3-rc.1`);
  else if (match[1] !== input.packageVersion)
    problems.push(
      `The tag is ${input.tag} but package.json says ${input.packageVersion}; bump package.json in the release commit`,
    );

  if (input.committedSpec !== input.generatedSpec)
    problems.push("openapi.json is out of date; run 'pnpm openapi' and commit the result");

  let apiVersion: string | undefined;
  try {
    const info = (JSON.parse(input.committedSpec) as { info?: { version?: unknown } }).info;
    if (typeof info?.version === 'string') apiVersion = info.version;
    else problems.push('openapi.json has no info.version');
  } catch {
    problems.push('openapi.json is not valid JSON');
  }

  return {
    problems,
    prerelease: isPrerelease(input.tag),
    ...(apiVersion !== undefined && { apiVersion }),
  };
}
