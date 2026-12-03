import { createServer, type IncomingMessage, type Server } from 'node:http';
import { verify, type KeyObject } from 'node:crypto';

export interface Recorded {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: unknown;
  /** For a request authenticated as the App: what its JWT looked like. */
  jwt?: { valid: boolean; iss: string; lifetimeSeconds: number };
}

export interface Reply {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface FakeGitHub {
  /** Base URL to give the adapter as its API URL. */
  url: string;
  requests: Recorded[];
  /** Replace what a route answers with; a reply of `undefined` restores the normal answer. */
  override: {
    installation?: Reply;
    token?: Reply;
    ref?: Reply;
    comments?: Reply;
    permission?: Reply;
  };
  /** What each person may do, by `owner/repo:login`. A person who is not here is not found. */
  collaborators: Record<string, 'admin' | 'write' | 'read' | 'none'>;
  /** Issue and pull request comments, as GitHub would hold them. `appId` is null for a person's. */
  comments: { id: number; issue: number; body: string; appId: number | null }[];
  /** Files each pull request changes, as GitHub lists them. */
  prFiles: Record<number, { filename: string; patch?: string }[]>;
  /** Review comments (inline on the diff). */
  reviewComments: {
    id: number;
    pr: number;
    reviewId: number;
    body: string;
    path: string;
    line: number;
    side: string;
    appId: number | null;
  }[];
  /** Check runs, as GitHub holds them. */
  checkRuns: {
    id: number;
    headSha: string;
    name: string;
    status: string;
    conclusion?: string;
    output: { title: string; summary: string };
    appId: number | null;
  }[];
  /** The commit every branch points at; change it to make a branch move. */
  headSha: string;
  /** The App's slug; its bot account is `<slug>[bot]`. */
  appSlug: string;
  /**
   * Files at a commit, by `owner/repo@ref:path`, for the contents API. A string is text; a
   * buffer is sent as it is; `size` overrides what the API reports.
   */
  files: Record<string, { content: string | Buffer; size?: number; type?: string }>;
  /** The App id it stamps on comments the App posts. */
  appId: number;
  /** The permissions asked for by each installation token request, in order. */
  permissionsAsked: Record<string, string>[];
  /** Seconds a token it issues is valid for (default one hour). */
  tokenLifetimeSeconds: number;
  /** What `GET /app/installations` lists. */
  installationList: { account: { login: string; type: string }; repository_selection: string }[];
  /** The installation id it hands out. */
  installationId: number;
  /** The tokens it has issued, in order. */
  issued: string[];
  /** When set, requests are accepted and never answered. */
  hang: boolean;
  close(): Promise<void>;
}

/**
 * Stands in for api.github.com: it checks that an App request carries a JWT signed by the
 * App's key, hands out installation tokens, and answers branch lookups for the token it issued.
 */
export async function startFakeGitHub(appPublicKey: () => KeyObject): Promise<FakeGitHub> {
  const fake: FakeGitHub = {
    url: '',
    requests: [],
    override: {},
    comments: [],
    checkRuns: [],
    files: {},
    collaborators: {},
    prFiles: {},
    reviewComments: [],
    appId: 4242,
    appSlug: 'cross-repo-ai-review',
    headSha: 'c'.repeat(40),
    permissionsAsked: [],
    tokenLifetimeSeconds: 3600,
    installationId: 99,
    installationList: [
      { account: { login: 'acme', type: 'Organization' }, repository_selection: 'selected' },
    ],
    issued: [],
    hang: false,
    close: () => closeServer(server),
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const recorded: Recorded = {
        method: req.method ?? '',
        path: req.url ?? '',
        headers: req.headers,
        body: text === '' ? undefined : (JSON.parse(text) as unknown),
      };
      fake.requests.push(recorded);
      if (fake.hang) return;
      const reply = answer(recorded);
      res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
      // A 304 has no body, as GitHub sends it.
      res.end(reply.status === 304 ? undefined : JSON.stringify(reply.body ?? {}));
    });
  });

  function answer(r: Recorded): Reply {
    const auth = r.headers.authorization ?? '';
    const path = r.path.split('?')[0] ?? '';
    if (path === '/app') {
      r.jwt = inspect(auth.replace(/^bearer /i, ''), appPublicKey());
      return r.jwt.valid
        ? { status: 200, body: { id: fake.appId, slug: fake.appSlug, name: fake.appSlug } }
        : { status: 401, body: { message: 'Bad credentials' } };
    }
    if (path === '/app/installations') {
      r.jwt = inspect(auth.replace(/^bearer /i, ''), appPublicKey());
      return r.jwt.valid
        ? { status: 200, body: fake.installationList }
        : { status: 401, body: { message: 'Bad credentials' } };
    }
    if (/^\/repos\/[^/]+\/[^/]+\/installation$/.test(path)) {
      r.jwt = inspect(auth.replace(/^bearer /i, ''), appPublicKey());
      return (
        fake.override.installation ??
        (r.jwt.valid
          ? { status: 200, body: { id: fake.installationId } }
          : { status: 401, body: { message: 'Bad credentials' } })
      );
    }
    if (/^\/app\/installations\/\d+\/access_tokens$/.test(path)) {
      r.jwt = inspect(auth.replace(/^bearer /i, ''), appPublicKey());
      if (fake.override.token) return fake.override.token;
      if (!r.jwt.valid) return { status: 401, body: { message: 'Bad credentials' } };
      const token = `ghs_issued${String(fake.issued.length + 1)}`;
      fake.issued.push(token);
      const asked = (r.body as { permissions?: Record<string, string> } | undefined)?.permissions;
      fake.permissionsAsked.push(asked ?? {});
      return {
        status: 201,
        body: {
          token,
          expires_at: new Date(Date.now() + fake.tokenLifetimeSeconds * 1000).toISOString(),
          permissions: asked ?? { contents: 'read', metadata: 'read' },
          repository_selection: 'selected',
        },
      };
    }
    const ref = /^\/repos\/[^/]+\/[^/]+\/git\/ref\/heads\/(.+)$/.exec(path);
    if (ref !== null) {
      if (fake.override.ref) return fake.override.ref;
      if (auth !== '' && !fake.issued.some((t) => auth === `token ${t}`))
        return { status: 401, body: { message: 'Bad credentials' } };
      // Like GitHub: an ETag for the branch's head, and 304 with no body when it has not moved.
      const etag = `"${fake.headSha}"`;
      if (r.headers['if-none-match'] === etag) return { status: 304, headers: { etag } };
      return {
        status: 200,
        headers: { etag },
        body: { ref: `refs/heads/${ref[1] ?? ''}`, object: { sha: fake.headSha } },
      };
    }
    const permission = /^\/repos\/([^/]+)\/([^/]+)\/collaborators\/([^/]+)\/permission$/.exec(path);
    if (permission !== null) {
      if (fake.override.permission) return fake.override.permission;
      if (!fake.issued.some((t) => auth === `token ${t}`))
        return { status: 401, body: { message: 'Bad credentials' } };
      const given =
        fake.collaborators[
          `${permission[1] ?? ''}/${permission[2] ?? ''}:${decodeURIComponent(permission[3] ?? '')}`
        ];
      return given === undefined
        ? { status: 404, body: { message: 'Not Found' } }
        : { status: 200, body: { permission: given, user: { login: permission[3] } } };
    }
    const issueComments = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(path);
    const oneComment = /^\/repos\/[^/]+\/[^/]+\/issues\/comments\/(\d+)$/.exec(path);
    if (issueComments !== null || oneComment !== null) {
      if (fake.override.comments) return fake.override.comments;
      if (!fake.issued.some((t) => auth === `token ${t}`))
        return { status: 401, body: { message: 'Bad credentials' } };
      return comments(r, issueComments, oneComment);
    }
    const contents = /^\/repos\/([^/]+)\/([^/]+)\/contents\/(.+)$/.exec(path);
    if (contents !== null) {
      if (fake.override.comments) return fake.override.comments;
      // Anonymous reads are fine for a public repo; a token must be one it issued.
      if (auth !== '' && !fake.issued.some((t) => auth === `token ${t}`))
        return { status: 401, body: { message: 'Bad credentials' } };
      const ref = new URL(r.path, 'http://x').searchParams.get('ref') ?? '';
      const file =
        fake.files[
          `${contents[1] ?? ''}/${contents[2] ?? ''}@${ref}:${decodeURIComponent(contents[3] ?? '')}`
        ];
      if (file === undefined) return { status: 404, body: { message: 'Not Found' } };
      const bytes = Buffer.isBuffer(file.content)
        ? file.content
        : Buffer.from(file.content, 'utf8');
      return {
        status: 200,
        body: {
          type: file.type ?? 'file',
          size: file.size ?? bytes.length,
          encoding: 'base64',
          content: bytes.toString('base64'),
        },
      };
    }
    const checks =
      /^\/repos\/[^/]+\/[^/]+\/(?:check-runs(?:\/(\d+))?|commits\/([0-9a-f]+)\/check-runs)$/.exec(
        path,
      );
    if (checks !== null) {
      if (fake.override.comments) return fake.override.comments;
      if (!fake.issued.some((t) => auth === `token ${t}`))
        return { status: 401, body: { message: 'Bad credentials' } };
      return checkRoutes(r, checks);
    }
    const pull =
      /^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/(files|comments|reviews)(?:\/(\d+)\/comments)?$/.exec(
        path,
      );
    const editReview = /^\/repos\/[^/]+\/[^/]+\/pulls\/comments\/(\d+)$/.exec(path);
    if (pull !== null || editReview !== null) {
      if (fake.override.comments) return fake.override.comments;
      if (!fake.issued.some((t) => auth === `token ${t}`))
        return { status: 401, body: { message: 'Bad credentials' } };
      return pulls(r, pull, editReview);
    }
    return { status: 404, body: { message: 'Not Found' } };
  }

  function checkRoutes(r: Recorded, match: RegExpExecArray): Reply {
    const shape = (c: (typeof fake.checkRuns)[number]) => ({
      id: c.id,
      name: c.name,
      head_sha: c.headSha,
      status: c.status,
      conclusion: c.conclusion ?? null,
      output: c.output,
      app: c.appId === null ? null : { id: c.appId },
    });
    const body = (r.body ?? {}) as {
      name?: string;
      head_sha?: string;
      status?: string;
      conclusion?: string;
      output?: { title: string; summary: string };
    };
    if (match[2] !== undefined) {
      const name = new URL(r.path, 'http://x').searchParams.get('check_name');
      const runs = fake.checkRuns.filter(
        (c) => c.headSha === match[2] && (name === null || c.name === name),
      );
      return { status: 200, body: { total_count: runs.length, check_runs: runs.map(shape) } };
    }
    // GitHub rejects a completed run that has no conclusion.
    if (body.status === 'completed' && body.conclusion === undefined)
      return { status: 422, body: { message: 'conclusion required' } };
    if (r.method === 'POST') {
      const made = {
        id: 5000 + fake.checkRuns.length,
        headSha: body.head_sha ?? '',
        name: body.name ?? '',
        status: body.status ?? 'queued',
        ...(body.conclusion !== undefined && { conclusion: body.conclusion }),
        output: body.output ?? { title: '', summary: '' },
        appId: fake.appId,
      };
      fake.checkRuns.push(made);
      return { status: 201, body: shape(made) };
    }
    const found = fake.checkRuns.find((c) => c.id === Number(match[1]));
    if (found === undefined) return { status: 404, body: { message: 'Not Found' } };
    if (found.appId !== fake.appId) return { status: 403, body: { message: 'Forbidden' } };
    if (body.status !== undefined) found.status = body.status;
    if (body.conclusion !== undefined) found.conclusion = body.conclusion;
    if (body.output !== undefined) found.output = body.output;
    return { status: 200, body: shape(found) };
  }

  function page<T>(r: Recorded, items: T[]): T[] {
    const params = new URL(r.path, 'http://x').searchParams;
    const perPage = Number(params.get('per_page') ?? 30);
    const n = Number(params.get('page') ?? 1);
    return items.slice((n - 1) * perPage, n * perPage);
  }

  function pulls(r: Recorded, pull: RegExpExecArray | null, edit: RegExpExecArray | null): Reply {
    // As on GitHub: a review comment has no `performed_via_github_app`; only its author says who wrote it.
    const shape = (c: (typeof fake.reviewComments)[number]) => ({
      id: c.id,
      body: c.body,
      path: c.path,
      line: c.line,
      side: c.side,
      performed_via_github_app: null,
      user:
        c.appId === null
          ? { login: 'mallory', type: 'User' }
          : c.appId === fake.appId
            ? { login: `${fake.appSlug}[bot]`, type: 'Bot' }
            : { login: 'other-app[bot]', type: 'Bot' },
    });
    if (edit !== null) {
      const found = fake.reviewComments.find((c) => c.id === Number(edit[1]));
      if (found === undefined) return { status: 404, body: { message: 'Not Found' } };
      if (found.appId !== fake.appId) return { status: 403, body: { message: 'Forbidden' } };
      // As GitHub does: the body of an edit holds the text and nothing else.
      const unknown = Object.keys(r.body as object).find((k) => k !== 'body');
      if (unknown !== undefined)
        return {
          status: 422,
          body: { message: `Invalid request.\n\n"${unknown}" is not a permitted key.` },
        };
      found.body = (r.body as { body: string }).body;
      return { status: 200, body: shape(found) };
    }
    const prNumber = Number(pull?.[1]);
    const kind = pull?.[2];
    if (kind === 'files') return { status: 200, body: page(r, fake.prFiles[prNumber] ?? []) };
    if (kind === 'reviews' && pull?.[3] !== undefined)
      return {
        status: 200,
        body: fake.reviewComments.filter((c) => c.reviewId === Number(pull[3])).map(shape),
      };
    if (kind === 'comments')
      return {
        status: 200,
        body: page(
          r,
          fake.reviewComments.filter((c) => c.pr === prNumber),
        ).map(shape),
      };
    if (kind !== 'reviews' || r.method !== 'POST')
      return { status: 404, body: { message: 'Not Found' } };
    // A new review: GitHub rejects the whole review if a comment is not on a line of the diff.
    const made = (
      r.body as { comments: { path: string; line: number; side: string; body: string }[] }
    ).comments;
    const reviewId = 7000 + fake.reviewComments.length;
    for (const c of made) {
      const patch = fake.prFiles[prNumber]?.find((f) => f.filename === c.path)?.patch;
      if (!patchHasLine(patch, c.line, c.side))
        return { status: 422, body: { message: 'line must be part of the diff' } };
    }
    for (const c of made)
      fake.reviewComments.push({
        id: 9000 + fake.reviewComments.length,
        pr: prNumber,
        reviewId,
        body: c.body,
        path: c.path,
        line: c.line,
        side: c.side,
        appId: fake.appId,
      });
    return { status: 200, body: { id: reviewId } };
  }

  function comments(r: Recorded, list: RegExpExecArray | null, one: RegExpExecArray | null): Reply {
    const shape = (c: (typeof fake.comments)[number]) => ({
      id: c.id,
      body: c.body,
      performed_via_github_app: c.appId === null ? null : { id: c.appId },
    });
    const body = (r.body as { body?: string } | undefined)?.body ?? '';
    if (list !== null && r.method === 'GET') {
      const params = new URL(r.path, 'http://x').searchParams;
      const perPage = Number(params.get('per_page') ?? 30);
      const page = Number(params.get('page') ?? 1);
      const mine = fake.comments.filter((c) => c.issue === Number(list[1]));
      return { status: 200, body: mine.slice((page - 1) * perPage, page * perPage).map(shape) };
    }
    if (list !== null && r.method === 'POST') {
      const made = {
        id: 1000 + fake.comments.length,
        issue: Number(list[1]),
        body,
        appId: fake.appId,
      };
      fake.comments.push(made);
      return { status: 201, body: shape(made) };
    }
    const found = fake.comments.find((c) => c.id === Number(one?.[1]));
    if (found === undefined) return { status: 404, body: { message: 'Not Found' } };
    // A person's comment cannot be edited by the App.
    if (found.appId !== fake.appId) return { status: 403, body: { message: 'Forbidden' } };
    found.body = body;
    return { status: 200, body: shape(found) };
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  fake.url = `http://127.0.0.1:${String(address.port)}`;
  return fake;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => {
      resolve();
    });
  });
}

/** Checks an RS256 JWT's signature against the App's public key. */
function inspect(jwt: string, publicKey: KeyObject): NonNullable<Recorded['jwt']> {
  const [header, payload, signature] = jwt.split('.');
  if (header === undefined || payload === undefined || signature === undefined)
    return { valid: false, iss: '', lifetimeSeconds: 0 };
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
    iss?: string | number;
    iat?: number;
    exp?: number;
  };
  const alg = (JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as { alg?: string })
    .alg;
  const signed = verify(
    'RSA-SHA256',
    Buffer.from(`${header}.${payload}`),
    publicKey,
    Buffer.from(signature, 'base64url'),
  );
  return {
    valid: signed && alg === 'RS256',
    iss: String(claims.iss ?? ''),
    lifetimeSeconds: (claims.exp ?? 0) - (claims.iat ?? 0),
  };
}

/** Whether a line number is in a hunk of the patch, on the given side. Written apart from the code under test. */
function patchHasLine(patch: string | undefined, line: number, side: string): boolean {
  if (patch === undefined) return false;
  let oldN = 0;
  let newN = 0;
  for (const text of patch.split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(text);
    if (hunk) {
      oldN = Number(hunk[1]);
      newN = Number(hunk[2]);
    } else if (text.startsWith('+')) {
      if (side === 'RIGHT' && newN === line) return true;
      newN += 1;
    } else if (text.startsWith('-')) {
      if (side === 'LEFT' && oldN === line) return true;
      oldN += 1;
    } else if (text.startsWith(' ')) {
      if ((side === 'RIGHT' && newN === line) || (side === 'LEFT' && oldN === line)) return true;
      oldN += 1;
      newN += 1;
    }
  }
  return false;
}
