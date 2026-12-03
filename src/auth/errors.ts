import { AppError } from '../lib/errors.js';

/** Unknown name, wrong password and disabled account all look the same (Security, Sign-in). */
export class InvalidCredentialsError extends AppError {
  constructor() {
    super('INVALID_CREDENTIALS', 'Wrong username or password', 401);
  }
}

export class TooManyAttemptsError extends AppError {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super('TOO_MANY_ATTEMPTS', 'Too many failed attempts, try again later', 429);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class PasswordChangeRequiredError extends AppError {
  constructor() {
    super('PASSWORD_CHANGE_REQUIRED', 'Choose a new password before doing anything else', 403);
  }
}

export class PasswordTooWeakError extends AppError {
  constructor(reason: string) {
    super('PASSWORD_TOO_WEAK', `The new password is not accepted: ${reason}`, 400);
  }
}

/** Not a 401: the person is signed in, and a 401 would make a client think the session ended. */
export class CurrentPasswordWrongError extends AppError {
  constructor() {
    super('CURRENT_PASSWORD_WRONG', 'The current password is not right', 403);
  }
}

export class UnauthenticatedError extends AppError {
  constructor() {
    super('UNAUTHENTICATED', 'Sign in to continue', 401);
  }
}

export class CsrfError extends AppError {
  constructor() {
    super('CSRF_REJECTED', 'The request was not accepted as coming from the hub', 403);
  }
}
