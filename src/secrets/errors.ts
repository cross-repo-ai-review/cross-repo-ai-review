import { AppError } from '../lib/errors.js';

/** No encryption key is configured, so a secret cannot be saved or read. */
export class SecretsKeyMissingError extends AppError {
  constructor() {
    super(
      'SECRETS_KEY_MISSING',
      'SECRETS_ENCRYPTION_KEY is not set, so secrets cannot be saved or read',
      503,
    );
  }
}

/** The key is not valid: wrong length or not base64. Never says what the key was. */
export class SecretsKeyInvalidError extends AppError {
  constructor(which: string) {
    super('SECRETS_KEY_INVALID', `${which} must be 32 random bytes encoded as base64`, 500);
  }
}

/** The stored secret cannot be opened with any configured key, or has been tampered with. */
export class SecretDecryptError extends AppError {
  constructor(name: string, options?: ErrorOptions) {
    super(
      'SECRET_DECRYPT_FAILED',
      `The secret ${name} cannot be decrypted with the configured keys`,
      500,
      options,
    );
  }
}

export class SecretNotFoundError extends AppError {
  constructor(name: string) {
    super('SECRET_NOT_FOUND', `No secret ${name} is stored`, 404);
  }
}
