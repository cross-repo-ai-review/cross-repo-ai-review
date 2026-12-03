import type { ErrorRequestHandler, RequestHandler } from 'express';
import { AppError, NotFoundError } from '../../lib/errors.js';
import type { ErrorResponse } from '../schemas/error.js';

interface PublicError {
  status: number;
  code: string;
  message: string;
}

// body-parser errors carry an HTTP status and a `type` such as 'entity.parse.failed'.
function isBodyParserError(err: unknown): err is { status: number; type: string } {
  return (
    typeof err === 'object' &&
    err !== null &&
    'type' in err &&
    typeof err.type === 'string' &&
    'status' in err &&
    typeof err.status === 'number'
  );
}

const INTERNAL: PublicError = {
  status: 500,
  code: 'INTERNAL_ERROR',
  message: 'Internal server error',
};

function toPublicError(err: unknown): PublicError {
  if (err instanceof AppError) {
    // Server-side messages can describe internals, so they are never sent to clients.
    return err.status >= 500
      ? { ...INTERNAL, status: err.status }
      : { status: err.status, code: err.code, message: err.message };
  }
  if (isBodyParserError(err)) {
    if (err.type === 'entity.too.large') {
      return { status: 413, code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large' };
    }
    if (err.type === 'entity.parse.failed') {
      return { status: 400, code: 'INVALID_JSON', message: 'Request body is not valid JSON' };
    }
    return { status: 400, code: 'BAD_REQUEST', message: 'Request body could not be read' };
  }
  return INTERNAL;
}

// pino-http types `req.id` loosely; our genReqId always produces a string.
function requestIdOf(id: unknown): string {
  return typeof id === 'string' ? id : 'unknown';
}

export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(new NotFoundError('Route not found'));
};

/** The single error handler: every error leaves the API in the shape of `ErrorResponse`. */
export const errorHandler: ErrorRequestHandler = (err: unknown, req, res, next) => {
  if (res.headersSent) {
    // Too late to send our shape; Express's default handler closes the connection.
    next(err);
    return;
  }
  const publicError = toPublicError(err);
  if (publicError.status >= 500) {
    req.log.error({ err }, 'request failed');
  } else {
    req.log.warn({ code: publicError.code }, 'request rejected');
  }
  const body: ErrorResponse = {
    error: { code: publicError.code, message: publicError.message, requestId: requestIdOf(req.id) },
  };
  res.status(publicError.status).json(body);
};
