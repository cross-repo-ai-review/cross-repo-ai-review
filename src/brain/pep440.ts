/**
 * Python version specifiers, enough to say whether a version is in the range a project declares:
 * PEP 440 clauses (`>=1.0,<2`, `~=1.4.2`, `==1.2.*`, `!=1.3`) and Poetry's `^1.2`, `~1.2`, `*`.
 * Pre-releases order before the release, post-releases after it; epochs and local versions are
 * ignored. A range this cannot read gives `undefined`, never a guess.
 */
interface Version {
  release: number[];
  /** -3 dev, -2 alpha, -1 beta, 0 rc, 1 final, 2 post */
  phase: number;
  number: number;
}

const PHASES: Readonly<Record<string, number>> = {
  dev: -4,
  a: -3,
  alpha: -3,
  b: -2,
  beta: -2,
  c: -1,
  rc: -1,
  pre: -1,
  preview: -1,
};

export function parseVersion(text: string): Version | undefined {
  const m =
    /^v?(\d+(?:\.\d+)*)(?:[-_.]?(a|alpha|b|beta|c|rc|pre|preview)[-_.]?(\d*))?(?:[-_.]?(post|rev|r)[-_.]?(\d*))?(?:[-_.]?dev[-_.]?(\d*))?(?:\+[\w.]+)?$/i.exec(
      text.trim(),
    );
  if (m?.[1] === undefined) return undefined;
  const release = m[1].split('.').map(Number);
  if (m[2] !== undefined)
    return { release, phase: PHASES[m[2].toLowerCase()] ?? -1, number: Number(m[3] || 0) };
  if (m[4] !== undefined) return { release, phase: 2, number: Number(m[5] || 0) };
  if (m[6] !== undefined) return { release, phase: PHASES['dev'] ?? -4, number: Number(m[6] || 0) };
  return { release, phase: 1, number: 0 };
}

export function compareVersions(a: Version, b: Version): number {
  const length = Math.max(a.release.length, b.release.length);
  for (let i = 0; i < length; i += 1) {
    const d = (a.release[i] ?? 0) - (b.release[i] ?? 0);
    if (d !== 0) return d;
  }
  return a.phase - b.phase || a.number - b.number;
}

type Clause = { op: '==' | '!=' | '>=' | '<=' | '>' | '<'; version: Version; prefix?: number };

function clausesOf(spec: string): Clause[] | undefined {
  const out: Clause[] = [];
  for (const raw of spec.split(',')) {
    const part = raw.trim();
    if (part === '' || part === '*') continue;
    // Poetry's caret and tilde.
    const poetry = /^([\^~])(?!=)\s*(\d+(?:\.\d+)*)$/.exec(part);
    if (poetry?.[2] !== undefined) {
      const nums = poetry[2].split('.').map(Number);
      const low = parseVersion(poetry[2]);
      const first = nums.findIndex((n) => n !== 0);
      const bump =
        poetry[1] === '^' ? (first === -1 ? nums.length - 1 : first) : nums.length === 1 ? 0 : 1;
      const high = nums.slice(0, bump + 1).map((n, i) => (i === bump ? n + 1 : n));
      const upper = parseVersion(high.join('.'));
      if (low === undefined || upper === undefined) return undefined;
      out.push({ op: '>=', version: low }, { op: '<', version: upper });
      continue;
    }
    const m = /^(===|==|!=|~=|>=|<=|>|<)?\s*(\S+)$/.exec(part);
    if (m?.[2] === undefined) return undefined;
    const op = m[1] ?? '==';
    const wildcard = m[2].endsWith('.*');
    const version = parseVersion(wildcard ? m[2].slice(0, -2) : m[2]);
    if (version === undefined) return undefined;
    if (op === '~=') {
      if (version.release.length < 2) return undefined;
      const upper = {
        ...version,
        release: version.release
          .slice(0, -1)
          .map((n, i, all) => (i === all.length - 1 ? n + 1 : n)),
        phase: 1,
        number: 0,
      };
      out.push({ op: '>=', version }, { op: '<', version: upper });
    } else if (op === '==' || op === '===' || op === '!=') {
      out.push({
        op: op === '!=' ? '!=' : '==',
        version,
        ...(wildcard ? { prefix: version.release.length } : {}),
      });
    } else if (op === '>=' || op === '<=' || op === '>' || op === '<') {
      out.push({ op, version });
    } else return undefined;
  }
  return out;
}

/** Whether `version` is inside `spec`; `undefined` when either cannot be read. */
export function satisfiesPython(version: string | undefined, spec: string): boolean | undefined {
  const v = version === undefined ? undefined : parseVersion(version);
  const clauses = clausesOf(spec);
  if (v === undefined || clauses === undefined) return undefined;
  return clauses.every((c) => {
    if (c.prefix !== undefined) {
      const same = c.version.release.every((n, i) => (v.release[i] ?? 0) === n);
      return c.op === '==' ? same : !same;
    }
    const d = compareVersions(v, c.version);
    switch (c.op) {
      case '==':
        return d === 0;
      case '!=':
        return d !== 0;
      case '>=':
        return d >= 0;
      case '<=':
        return d <= 0;
      case '>':
        return d > 0;
      case '<':
        return d < 0;
    }
  });
}
