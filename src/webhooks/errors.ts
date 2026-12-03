import { AppError } from '../lib/errors.js';

/** The delivery's signature is missing or wrong. Says nothing about which, or about the secret. */
export class WebhookSignatureError extends AppError {
  constructor() {
    super('WEBHOOK_SIGNATURE_INVALID', 'The webhook signature is missing or invalid', 401);
  }
}

/** No webhook secret is stored, so no delivery can be trusted; refused rather than accepted unsigned. */
export class WebhookNotConfiguredError extends AppError {
  constructor() {
    super('WEBHOOK_NOT_CONFIGURED', 'Webhooks are not set up on this hub', 503);
  }
}

/** A correctly signed delivery whose body is not what GitHub documents for its event. */
export class WebhookPayloadError extends AppError {
  constructor(event: string) {
    super('WEBHOOK_PAYLOAD_INVALID', `The ${event} payload is not valid`, 400);
  }
}
