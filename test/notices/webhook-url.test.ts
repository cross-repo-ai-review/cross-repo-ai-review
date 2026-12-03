import { describe, expect, it } from 'vitest';
import { checkWebhookUrl } from '../../src/notices/webhook-url.js';

describe('the webhook addresses a channel may use', () => {
  it.each([
    ['slack', 'https://hooks.slack.com/services/T000/B000/XXXX'],
    ['teams', 'https://contoso.webhook.office.com/webhookb2/abc/IncomingWebhook/def/ghi'],
    [
      'teams',
      'https://prod-12.westus.logic.azure.com:443/workflows/abc/triggers/manual/paths/invoke',
    ],
    [
      'teams',
      'https://abc.12.environment.api.powerplatform.com/powerautomate/automations/direct/workflows/x',
    ],
  ] as const)('allows %s at %s', (kind, url) => {
    expect(checkWebhookUrl(kind, url).protocol).toBe('https:');
  });

  it.each([
    ['slack', 'http://hooks.slack.com/services/a', 'https'],
    ['slack', 'https://evil.example/services/a', 'webhook address is expected'],
    ['slack', 'https://hooks.slack.com.evil.example/services/a', 'webhook address is expected'],
    ['slack', 'https://user:pass@hooks.slack.com/services/a', 'user name'],
    ['slack', 'https://hooks.slack.com:8443/services/a', 'default https port'],
    ['slack', 'https://169.254.169.254/latest/meta-data', 'webhook address is expected'],
    ['slack', 'https://localhost/hook', 'webhook address is expected'],
    ['teams', 'https://hooks.slack.com/services/a', 'webhook address is expected'],
    ['slack', 'not a url', 'not a web address'],
  ] as const)('refuses %s at %s', (kind, url, why) => {
    expect(() => checkWebhookUrl(kind, url)).toThrow(why);
  });

  it('never puts the address in the refusal', () => {
    try {
      checkWebhookUrl('slack', 'https://evil.example/services/SECRET-TOKEN');
    } catch (error) {
      expect(String(error)).not.toContain('SECRET-TOKEN');
    }
  });
});
