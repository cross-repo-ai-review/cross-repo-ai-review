import { read, type Live } from '../../lib/live-value.js';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { clearedCookie, serializeCookie } from '../../auth/cookies.js';
import { CsrfError, TooManyAttemptsError } from '../../auth/errors.js';
import type { AuthService, RequestInfo, SignedIn } from '../../auth/service.js';
import type { SessionView } from '../../auth/sessions.js';
import { ValidationError } from '../../lib/errors.js';
import {
  loadSession,
  requireCsrf,
  requireSession,
  sessionCookieName,
  sessionOf,
} from '../middleware/session.js';
import { changePasswordBodySchema, meSchema, signInBodySchema } from './schemas.js';

export interface AuthRouterOptions {
  publicUrl: string;
  secureCookies: boolean;
  /** Read at each sign-in, so a change applies to the next login. */
  sessionMaxMs: Live<number>;
}

export function createAuthRouter(auth: AuthService, options: AuthRouterOptions): Router {
  const router = Router();
  const sessionName = sessionCookieName(options.secureCookies);
  const session = loadSession(auth, options.secureCookies);
  const csrf = requireCsrf(options.publicUrl);

  router.use(['/auth', '/api/v1/me'], (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  const startSession = (res: Response, signedIn: SignedIn): void => {
    res.append(
      'Set-Cookie',
      serializeCookie(sessionName, signedIn.sessionId, {
        maxAgeSeconds: read(options.sessionMaxMs) / 1000,
        secure: options.secureCookies,
      }),
    );
  };

  // There is no session yet, so there is no token to check; but a browser always names the page
  // it came from, so a form on another site cannot sign a person in to an account of its choosing.
  const sameOrigin: RequestHandler = (req, _res, next) => {
    const origin = req.get('origin');
    next(origin !== undefined && origin !== options.publicUrl ? new CsrfError() : undefined);
  };

  router.post('/auth/sign-in', sameOrigin, async (req, res) => {
    const body = parse(signInBodySchema, req.body);
    try {
      const signedIn = await auth.signIn(body, requestInfo(req));
      startSession(res, signedIn);
      res.json(meOf(signedIn.session));
    } catch (error) {
      if (error instanceof TooManyAttemptsError)
        res.set('Retry-After', String(error.retryAfterSeconds));
      throw error;
    }
  });

  router.post('/auth/sign-out', session, requireSession, csrf, async (req, res) => {
    const loaded = sessionOf(res);
    if (loaded !== undefined) await auth.logout(loaded.sessionId, loaded.session, requestInfo(req));
    res.append('Set-Cookie', clearedCookie(sessionName, options.secureCookies));
    res.status(204).end();
  });

  router.get('/api/v1/me', session, requireSession, (_req, res) => {
    const current = sessionOf(res)?.session;
    if (current !== undefined) res.json(meOf(current));
  });

  router.post('/api/v1/me/password', session, requireSession, csrf, async (req, res) => {
    const loaded = sessionOf(res);
    if (loaded === undefined) return;
    const body = parse(changePasswordBodySchema, req.body);
    try {
      const signedIn = await auth.changePassword({ ...loaded, ...body }, requestInfo(req));
      startSession(res, signedIn);
      res.json(meOf(signedIn.session));
    } catch (error) {
      if (error instanceof TooManyAttemptsError)
        res.set('Retry-After', String(error.retryAfterSeconds));
      throw error;
    }
  });

  return router;
}

function meOf(current: SessionView) {
  return meSchema.parse({
    user: {
      sub: current.sub,
      username: current.username,
      ...(current.email !== undefined && { email: current.email }),
      ...(current.name !== undefined && { name: current.name }),
    },
    role: current.role,
    mustChangePassword: current.mustChangePassword,
    csrfToken: current.csrfToken,
    expiresAt: current.expiresAt.toISOString(),
  });
}

function parse<T>(
  schema: {
    safeParse(
      value: unknown,
    ):
      | { success: true; data: T }
      | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
  },
  value: unknown,
): T {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new ValidationError(
      result.error.issues.map((i) => `${i.path.map(String).join('.')}: ${i.message}`),
    );
  return result.data;
}

function requestInfo(req: Request): RequestInfo {
  return {
    requestId: typeof req.id === 'string' ? req.id : 'unknown',
    ...(req.ip !== undefined && { ip: req.ip }),
  };
}
