import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createMongoClient } from '../../src/db/mongo.js';
import { runMigrations } from '../../src/db/migrations/index.js';
import {
  planInline,
  renderInline,
  renderSummary,
  retirement,
  type SummaryInput,
} from '../../src/review/comments.js';
import { agentFindingSchema, fingerprintOf, type AgentFinding } from '../../src/review/findings.js';
import { Findings } from '../../src/review/findings-store.js';
import { emptyDatabase } from '../helpers/mongo.js';

// Known-answer sequences of reviews of one pull request. Each script says which
// issues a review finds, and what the summary and the inline comments must then say. They run through
// the real findings store, the issue list and the renderers; only GitHub and the model are left out.

const sha = (n: number) => String(n).repeat(40);
const key = (head: number) => ({ repo: 'host', pr: 7, headSha: sha(head) });
const versions = [{ repoId: 'host', version: 1 }];

/** A break of one contract, by name: the same name is the same issue in every review. */
const breakOf = (name: string): AgentFinding =>
  agentFindingSchema.parse({
    category: 'cross_repo_breaking',
    severity: 'high',
    title: `${name} was removed`,
    contractId: `host:component:${name}`,
    provider: { repo: 'host', path: 'src/ui.jsx', line: 12 },
    consumers: [{ repo: 'cart', path: 'src/App.jsx', line: 3, verdict: 'breaks-now' }],
    reason: 'Removed.',
  });
/** A note of the repo review, which only counts as fixed when the repo review ran. */
const noteOf = (name: string): AgentFinding =>
  agentFindingSchema.parse({
    category: 'static',
    severity: 'low',
    title: `${name} is unused`,
    provider: { repo: 'host', path: 'src/ui.jsx', line: 20 },
    consumers: [],
    reason: 'Not used.',
  });

interface Review {
  /** The issues this review finds, by name; `~name` is a note of the repo review. */
  finds: string[];
  /** Whether the repo review ran in this review. Default: it did. */
  repoReviewRan?: boolean;
  /** What the review's Open issues table must say: `title | Found column`. */
  open: string[];
  /** What the Fixed issues fold must say, newest first. */
  fixed: string[];
  /** What the first line of each inline comment's lifecycle must be, by issue name; absent means none. */
  inline?: Record<string, string>;
}

const script = (...reviews: Review[]): Review[] => reviews;

const SCRIPTS: Record<string, Review[]> = {
  'an issue that is still found keeps the review that found it': script(
    { finds: ['Card'], open: ['Card was removed | Review 1'], fixed: [] },
    { finds: ['Card'], open: ['Card was removed | Review 1'], fixed: [] },
    { finds: ['Card'], open: ['Card was removed | Review 1'], fixed: [] },
  ),
  'a new issue is tagged with the review that found it, and the old one is not': script(
    { finds: ['Card'], open: ['Card was removed | Review 1'], fixed: [] },
    {
      finds: ['Card', 'Badge'],
      open: ['Card was removed | Review 1', 'Badge was removed | 🆕 New, found in review 2'],
      fixed: [],
      inline: { Badge: '_🆕 New, found in review 2._' },
    },
    {
      finds: ['Card', 'Badge'],
      open: ['Card was removed | Review 1', 'Badge was removed | Review 2'],
      fixed: [],
    },
  ),
  'an issue that is gone is fixed, with the commit and review, and stays listed': script(
    {
      finds: ['Card', 'Badge'],
      open: ['Card was removed | Review 1', 'Badge was removed | Review 1'],
      fixed: [],
    },
    {
      finds: ['Card'],
      open: ['Card was removed | Review 1'],
      fixed: ['Badge was removed: found in review 1, fixed in 222222222222 (review 2)'],
    },
    {
      finds: ['Card'],
      open: ['Card was removed | Review 1'],
      fixed: ['Badge was removed: found in review 1, fixed in 222222222222 (review 2)'],
    },
    {
      finds: [],
      open: [],
      fixed: [
        'Card was removed: found in review 1, fixed in 444444444444 (review 4)',
        'Badge was removed: found in review 1, fixed in 222222222222 (review 2)',
      ],
    },
  ),
  'an issue that comes back is reopened, not fixed, and says when it was first found': script(
    { finds: ['Card'], open: ['Card was removed | Review 1'], fixed: [] },
    {
      finds: [],
      open: [],
      fixed: ['Card was removed: found in review 1, fixed in 222222222222 (review 2)'],
    },
    {
      finds: ['Card'],
      open: ['Card was removed | 🔁 Reopened in review 3 (first found in review 1)'],
      fixed: [],
      inline: { Card: '_🔁 Reopened in review 3 (first found in review 1)._' },
    },
    {
      // Still found, no longer new: it says when it was first found, as any issue that stays open does.
      finds: ['Card'],
      open: ['Card was removed | Review 1'],
      fixed: [],
    },
  ),
  'a note of the repo review is fixed only in a review where the repo review ran': script(
    {
      finds: ['Card', '~Spacer'],
      open: ['Card was removed | Review 1', 'Spacer is unused | Review 1'],
      fixed: [],
    },
    {
      // The repo review did not run: it says nothing about the note, so it is neither fixed nor open.
      finds: ['Card'],
      repoReviewRan: false,
      open: ['Card was removed | Review 1'],
      fixed: [],
    },
    {
      // It ran, and the note is gone: now it is fixed, by this review.
      finds: ['Card'],
      open: ['Card was removed | Review 1'],
      fixed: ['Spacer is unused: found in review 1, fixed in 333333333333 (review 3)'],
    },
  ),
  'a busy pull request: new, fixed and reopened issues together': script(
    {
      finds: ['A', 'B'],
      open: ['A was removed | Review 1', 'B was removed | Review 1'],
      fixed: [],
    },
    {
      finds: ['B', 'C'],
      open: ['B was removed | Review 1', 'C was removed | 🆕 New, found in review 2'],
      fixed: ['A was removed: found in review 1, fixed in 222222222222 (review 2)'],
      inline: { C: '_🆕 New, found in review 2._' },
    },
    {
      finds: ['A', 'C'],
      open: [
        'A was removed | 🔁 Reopened in review 3 (first found in review 1)',
        'C was removed | Review 2',
      ],
      fixed: ['B was removed: found in review 1, fixed in 333333333333 (review 3)'],
      inline: { A: '_🔁 Reopened in review 3 (first found in review 1)._' },
    },
  ),
};

describe('the issue lifecycle of a pull request, review by review', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: Findings;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);
  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });
  beforeEach(async () => {
    db = client.db('lifecycle-golden');
    await emptyDatabase(db);
    await runMigrations(db);
    store = new Findings(db);
  });

  /** The rows of the Open issues table, as `title | Found`. */
  const openRows = (summary: string) =>
    summary
      .split('\n')
      .filter((l) => /^\| .+ \| .+ \| \d+ \|$/.test(l) && !l.startsWith('| Issue |'))
      .map((l) =>
        l
          .replace(/^\| /, '')
          .replace(/ \| \d+ \|$/, '')
          .replace(/ \| /, ' | '),
      );
  /** The lines of the Fixed issues fold. */
  const fixedRows = (summary: string) =>
    summary
      .split('\n')
      .filter((l) => l.startsWith('- ') && l.includes(', fixed in `'))
      .map((l) => l.slice(2).replace(/`/g, ''));

  const find = (name: string) => (name.startsWith('~') ? noteOf(name.slice(1)) : breakOf(name));

  for (const [title, reviews] of Object.entries(SCRIPTS)) {
    it(title, async () => {
      for (const [index, review] of reviews.entries()) {
        const head = index + 1;
        const number = head;
        const at = new Date(Date.UTC(2026, 10, 1, 10, head));
        const found = review.finds.map(find);
        const repoReviewRan = review.repoReviewRan ?? true;
        // What the executor does for a review: the findings are saved, then the earlier heads are settled.
        await store.saveForRun({
          key: key(head),
          brainVersions: versions,
          findings: found.filter((f) => f.category === 'cross_repo_breaking'),
          verified: true,
          review: number,
          now: at,
        });
        const notes = found.filter((f) => f.category !== 'cross_repo_breaking');
        if (notes.length > 0)
          await store.saveForRun({
            key: key(head),
            brainVersions: versions,
            findings: notes,
            verified: false,
            review: number,
            now: at,
          });
        // The first post of a review is before the earlier heads are settled, and the later one after:
        // the issue list must be the same in both.
        const before = await store.ledgerFor({
          key: key(head),
          review: number,
          shown: found,
          repoReviewRan,
        });
        await store.settleAfter(key(head), at, undefined, number, { repoReviewRan });
        const ledger = await store.ledgerFor({
          key: key(head),
          review: number,
          shown: found,
          repoReviewRan,
        });
        expect(ledger).toEqual(before);

        const summary = renderSummary({
          repo: 'host',
          pr: 7,
          headSha: sha(head),
          verdict: 'breaks-now',
          mode: 'advisory',
          changes: [],
          findings: found,
          issues: ledger,
          brainVersions: versions,
          repoReview: repoReviewRan ? 'ran' : 'not-run',
        } satisfies SummaryInput);

        expect(openRows(summary), `review ${String(number)}: open issues`).toEqual(review.open);
        expect(fixedRows(summary), `review ${String(number)}: fixed issues`).toEqual(review.fixed);

        const inline = renderInline(found, ledger);
        for (const f of found) {
          const body = inline.find((c) => c.fingerprint === fingerprintOf(f))?.body ?? '';
          const name = f.title.replace(/ was removed| is unused/, '');
          const expected = review.inline?.[name];
          if (expected === undefined)
            expect(body, `review ${String(number)}: inline ${name}`).not.toMatch(
              /found in review|Reopened/,
            );
          else expect(body, `review ${String(number)}: inline ${name}`).toContain(expected);
        }
      }
    });
  }

  it('says, for a comment of an issue that is gone, where it was fixed', async () => {
    const card = breakOf('Card');
    await store.saveForRun({
      key: key(1),
      brainVersions: versions,
      findings: [card],
      verified: true,
      review: 1,
      now: new Date(Date.UTC(2026, 10, 1, 10, 1)),
    });
    const body = renderInline([card])[0]?.body ?? '';
    const edited = retirement({
      active: new Set<string>(),
      repoReviewRan: true,
      headSha: sha(2),
      review: 2,
    })(body);
    expect(edited).toContain('**✅ Fixed in `222222222222`** (review 2)');
    expect(edited).toContain('Card was removed');
  });

  it('places at most ten inline comments in a busy review, the most severe first, and says so', () => {
    const many = Array.from({ length: 14 }, (_, i) => breakOf(`C${String(i)}`));
    const plan = planInline(many, [], 'enabled');
    expect(plan.findings).toHaveLength(10);
    expect(plan.note).toEqual({ state: 'capped', placed: 10, total: 14 });
    expect(planInline(many, [], 'disabled').create).toBe(false);
  });
});
