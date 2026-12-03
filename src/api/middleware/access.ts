import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { CsrfError, PasswordChangeRequiredError } from '../../auth/errors.js';
import { parseCookies } from '../../auth/cookies.js';
import { can, type Permission, type Role } from '../../auth/roles.js';
import { actorOf, type AuthService } from '../../auth/service.js';
import { AppError, RateLimitedError } from '../../lib/errors.js';
import { csrfAllowed, SAFE_METHODS, sessionCookieName } from './session.js';

export class UnauthorizedError extends AppError {
  constructor() {
    super('UNAUTHORIZED', 'A valid admin token or a signed-in session is required', 401);
  }
}

/** Neither an admin token nor sign-in is set up, so the admin endpoints stay shut instead of running open. */
/** Signed in, but the role does not allow this. */
export class ForbiddenError extends AppError {
  constructor() {
    super('FORBIDDEN', 'Your role does not allow this', 403);
  }
}

/** Who a request acts as, once it has passed the guard. */
export interface Access {
  /** The name the audit log records. */
  actor: string;
  role: Role;
  via: 'token' | 'session';
}

const LOCALS_KEY = 'crrAccess';

/** Who the request acts as; set by the guard, so it is there on every guarded route. */
export function accessOf(res: Response): Access | undefined {
  const value: unknown = res.locals[LOCALS_KEY];
  return typeof value === 'object' && value !== null && 'actor' in value && 'role' in value
    ? (value as Access)
    : undefined;
}

export const ADMIN_TOKEN_ACTOR = 'admin-token';
const FAILED_ATTEMPTS_PER_MINUTE = 20;
const BEARER = /^Bearer ([\x21-\x7e]+)$/i;

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

export interface AccessOptions {
  /** The static admin token, if one is set up; it acts as an admin. */
  adminToken: string | undefined;
  auth: AuthService;
  /** Where browsers reach the hub; changes made with a session must come from it. */
  publicUrl: string;
  secureCookies: boolean;
}

/**
 * Who may call an admin endpoint (architecture: Security, Sign-in). A request carries either the
 * admin token as a bearer token, which counts as the admin role, or a session cookie, which counts
 * as the signed-in person's role. A bearer token that is wrong is refused outright and never falls
 * back to a cookie. Changes made with a session must also pass the CSRF check; a token has no
 * ambient credential for another site to ride on, so it needs none. The token is compared as
 * fixed-length digests, so the time does not depend on how much of a guess is right. A caller that
 * keeps sending wrong bearer tokens is throttled per address; right ones, and requests that send
 * no token at all, are never counted.
 *
 * Use the returned handlers on the routes that need access, not on a whole router: other routes on
 * the same paths are open.
 */
export function createAccessGuard(
  options: AccessOptions,
): (permission: Permission) => RequestHandler[] {
  const expected = options.adminToken === undefined ? undefined : digest(options.adminToken);
  const cookieName = sessionCookieName(options.secureCookies);

  const throttle = rateLimit({
    windowMs: 60_000,
    limit: FAILED_ATTEMPTS_PER_MINUTE,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    // Guessing needs a token to send; a browser that is merely signed out is not guessing.
    skip: (req) => req.headers.authorization === undefined,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (_req, res) => res.statusCode !== 401,
    handler: (_req, _res, next) => {
      next(new RateLimitedError());
    },
  });

  const grant = (res: Response, access: Access): void => {
    res.locals[LOCALS_KEY] = access;
  };

  const refuse = (req: Request, res: Response, next: (error: unknown) => void): void => {
    // The address, never the token, so the log helps spot guessing without leaking a near miss.
    req.log.warn(
      { ip: req.ip, bearer: req.headers.authorization !== undefined },
      'admin request refused',
    );
    res.set('WWW-Authenticate', 'Bearer');
    next(new UnauthorizedError());
  };

  const authorize = (permission: Permission): RequestHandler => {
    return async (req, res, next) => {
      try {
        // Nothing to check a request against: say so, whatever it carries.
        if (req.headers.authorization !== undefined) {
          const given = BEARER.exec(req.headers.authorization)?.[1];
          if (
            expected !== undefined &&
            given !== undefined &&
            timingSafeEqual(digest(given), expected)
          ) {
            // The break-glass credential never expires, so every use is said aloud: who it came
            // from and what it asked for, never the token.
            req.log.warn(
              { ip: req.ip, method: req.method, path: req.path },
              'the static admin token was used',
            );
            grant(res, { actor: ADMIN_TOKEN_ACTOR, role: 'admin', via: 'token' });
            next();
            return;
          }
          refuse(req, res, next);
          return;
        }

        const sessionId = parseCookies(req.headers.cookie).get(cookieName);
        const session = await options.auth.session(sessionId);
        if (session !== undefined) {
          // Before the role check: until a password is chosen nothing else is reachable.
          if (session.mustChangePassword) {
            next(new PasswordChangeRequiredError());
            return;
          }
          if (!can(session.role, permission)) {
            next(new ForbiddenError());
            return;
          }
          if (!SAFE_METHODS.has(req.method) && !csrfAllowed(req, session, options.publicUrl)) {
            next(new CsrfError());
            return;
          }
          grant(res, { actor: actorOf(session), role: session.role, via: 'session' });
          next();
          return;
        }

        refuse(req, res, next);
      } catch (error) {
        next(error);
      }
    };
  };

  return (permission) => [throttle, authorize(permission)];
}
