import { z } from 'zod';
import type { ModelCall } from './calls.js';
import { overviewIsGrounded } from './grounding.js';
import { definePrompt } from './prompt.js';
import type { RoleRunner, RoleSpec } from './runner.js';

export const MAX_OVERVIEW_CHARS = 600;
/** The most findings put to the summariser. */
export const MAX_OVERVIEW_FINDINGS = 10;

const answerSchema = z.object({ overview: z.string().min(1).max(MAX_OVERVIEW_CHARS) });

export const SUMMARISER_V1 = definePrompt(
  'summariser',
  1,
  [
    'You write a short overview of an automated review of a pull request, for the person who wrote it.',
    'You are given the overall verdict and what the review found: which things the pull request changes that other repositories use, and how many places are affected.',
    'Write two or three plain sentences saying what the pull request changes that others depend on and what is affected. Use only the facts given and add nothing.',
    'Never say the change is safe unless the verdict given is "safe". Do not use markdown, lists, links or code.',
    'Reply with JSON only, in this form: {"overview":"…"}',
  ].join('\n'),
);

const spec: RoleSpec<z.infer<typeof answerSchema>> = {
  prompt: SUMMARISER_V1,
  providerRole: 'summary',
  schema: answerSchema,
};

export interface OverviewInput {
  verdict: string;
  /** One line per finding, made from the scan. Untrusted: it holds names from repositories. */
  findings: readonly string[];
  /** Some repo named in the findings is local-only, so the names may go only to a local provider. */
  anyLocalOnly: boolean;
}

export interface Overview {
  text?: string;
  calls: ModelCall[];
  /** The code of the failure when the model was asked and could not answer; a missing model is not one. */
  failed?: string;
}

/**
 * A few sentences on the whole review (architecture: Review agent, Summariser). It is shown under
 * a label that says an AI wrote it, and the tables stay what the scan found: nothing it says
 * changes a verdict. It sees names and counts, not code, but the names are of repos too, so a
 * local-only repo among them keeps the call off an external provider.
 */
export async function summarise(
  runner: RoleRunner,
  input: OverviewInput,
  signal?: AbortSignal,
): Promise<Overview> {
  const outcome = await runner.run(
    spec,
    {
      task: `Write the overview. The verdict is "${input.verdict}".`,
      data: [
        { label: 'findings', text: input.findings.slice(0, MAX_OVERVIEW_FINDINGS).join('\n') },
      ],
    },
    { localOnly: input.anyLocalOnly },
    signal,
  );
  if (outcome.kind === 'failed') return { calls: outcome.calls, failed: outcome.code };
  if (outcome.kind !== 'ok') return { calls: outcome.calls };
  // One paragraph: the model's line breaks are not trusted to stay out of the layout.
  const text = outcome.value.overview.replace(/\s+/g, ' ').trim();
  // Only the scan's own numbers may appear: a count the model made up drops the overview.
  const grounded = text !== '' && overviewIsGrounded(text, input.findings);
  return { calls: outcome.calls, ...(grounded && { text }) };
}
