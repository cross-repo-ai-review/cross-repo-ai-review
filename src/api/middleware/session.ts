import { timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import { cookieName, parseCookies } from '../../auth/cookies.js';
import { CsrfError, UnauthenticatedError } from '../../auth/errors.js';
import type { AuthService } from '../../auth/service.js';
import type { SessionView } from '../../auth/sessions.js';

const LOCALS_KEY = 'crrSession';

export interface LoadedSession {
  session: SessionView;
  /** The cookie value the session was found by. */
  sessionId: string;
}

/** The signed-in person, when `loadSession` found a valid session cookie on the request. */
export function sessionOf(res: Response): LoadedSession | undefined {
  const value: unknown = res.locals[LOCALS_KEY];
  return typeof value === 'object' && value !== null && 'session' in value && 'sessionId' in value
    ? (value as LoadedSession)
    : undefined;
}

export const SESSION_COOKIE = 'crr_session';

export function sessionCookieName(secure: boolean): string {
  return cookieName(SESSION_COOKIE, secure);
}

/** Reads the session cookie and, if it names a live session, makes the session available. */
export function loadSession(auth: AuthService, secure: boolean): RequestHandler {
  const name = sessionCookieName(secure);
  return async (req, res, next) => {
    try {
      const sessionId = parseCookies(req.headers.cookie).get(name);
      const session = await auth.session(sessionId);
      if (session !== undefined && sessionId !== undefined)
        res.locals[LOCALS_KEY] = { session, sessionId } satisfies LoadedSession;
      next();
    } catch (error) {
      next(error);
    }
  };
}

/** Refuses the request unless it carries a live session (use after `loadSession`). */
export const requireSession: RequestHandler = (_req, res, next) => {
  if (sessionOf(res) === undefined) {
    next(new UnauthenticatedError());
    return;
  }
  next();
};

export const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Whether a change made with this session proves it came from the hub's own pages: the session's
 * CSRF token in `X-CSRF-Token` and an `Origin` equal to the hub's. A page on another site can make
 * a browser send the cookie but can read neither the token nor choose the `Origin`.
 */
export function csrfAllowed(req: Request, session: SessionView, publicOrigin: string): boolean {
  return sameText(req.get('x-csrf-token'), session.csrfToken) && originOf(req) === publicOrigin;
}

/**
 * For changes made with a session cookie (see `csrfAllowed`). Reads are not checked. Use after
 * `loadSession` and `requireSession`.
 */
export function requireCsrf(publicOrigin: string): RequestHandler {
  return (req, res, next) => {
    if (SAFE_METHODS.has(req.method)) {
      next();
      return;
    }
    const session = sessionOf(res)?.session;
    if (session === undefined || !csrfAllowed(req, session, publicOrigin)) {
      next(new CsrfError());
      return;
    }
    next();
  };
}

/**
 * The origin a browser says a request comes from. A request that says none is not trusted, and
 * the literal `null` some contexts send never equals the hub's origin.
 */
function originOf(req: Request): string | undefined {
  return req.get('origin');
}

function sameText(a: string | undefined, b: string): boolean {
  if (a === undefined) return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
