import {
  ProviderRequestError,
  ProviderResponseError,
  type CompletionRequest,
  type CompletionResult,
  type ConnectionCheck,
  type ConnectionReport,
} from './types.js';

/**
 * The shape every adapter's connection test shares (architecture: Model providers, Test
 * connection): named checks that each pass or fail with a short, secret-free reason, then a JSON
 * round trip that also measures speed. A provider fault becomes a failed check, never a throw.
 */
export function startConnectionTest() {
  const checks: ConnectionCheck[] = [];
  return {
    async run(name: string, step: () => Promise<void>): Promise<boolean> {
      try {
        await step();
        checks.push({ name, ok: true });
        return true;
      } catch (error) {
        checks.push({ name, ok: false, detail: faultOf(error) });
        return false;
      }
    },
    async finish(
      complete: (request: CompletionRequest) => Promise<CompletionResult>,
      signal?: AbortSignal,
    ): Promise<ConnectionReport> {
      let tokensPerSecond: number | undefined;
      await this.run('round-trip', async () => {
        const result = await complete({
          messages: [
            { role: 'user', content: 'Reply with the JSON object {"ok": true} and nothing else.' },
          ],
          json: true,
          maxOutputTokens: 32,
          ...(signal && { signal }),
        });
        // A local call can finish inside one millisecond; count it as one rather than divide by 0.
        if (result.usage.outputTokens > 0)
          tokensPerSecond = result.usage.outputTokens / (Math.max(result.durationMs, 1) / 1000);
      });
      return {
        ok: checks.every((c) => c.ok),
        checks,
        ...(tokensPerSecond !== undefined && { tokensPerSecond }),
      };
    },
  };
}

const faultOf = (error: unknown): string =>
  error instanceof ProviderRequestError || error instanceof ProviderResponseError
    ? error.message
    : 'unexpected error';
