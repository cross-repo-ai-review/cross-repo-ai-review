import type { Confidence, ConsumedContract, ExposedContract } from './contract.js';
import type { UsageDetails } from './usage-details.js';

/**
 * The broker or protocol an event travels over. A topic called `orders` on Kafka and a queue called
 * `orders` on SQS are different events, so the family is part of an event's identity.
 */
export const EVENT_FAMILIES = [
  'kafka',
  'amqp',
  'bullmq',
  'sns',
  'sqs',
  'eventbridge',
  'pubsub',
  'nats',
  'redis',
  'mqtt',
  'celery',
] as const;
export type EventFamily = (typeof EVENT_FAMILIES)[number];

export const isEventFamily = (value: string): value is EventFamily =>
  (EVENT_FAMILIES as readonly string[]).includes(value);

/**
 * The dialect of an event exposed only to lend its payload's fields: a schema file attached to a
 * topic by its name alone (`orders-value.avsc`). A repo may keep a copy of a schema it only reads,
 * so the pipeline keeps such an event only when something else in the repo sends it, and merges the
 * fields into that one.
 */
export const PAYLOAD_ONLY_DIALECT = 'schema-file-name';

export interface EventWhere {
  path: string;
  line: number;
  snippet?: string;
}

const MAX_USAGES = 50;

/**
 * Collects the events a package sends and receives (architecture: Contract kinds, `event`). An event
 * is one contract per family and name, named `family:name`, reached through `event:<family>`.
 * Producers (and Celery workers, whose tasks callers depend on) expose it, with the payload fields
 * when the message is written out as an object literal. Subscribers and callers use it.
 */
export class EventCollector {
  private readonly produced = new Map<
    string,
    {
      family: EventFamily;
      name: string;
      where: EventWhere;
      payload: Set<string>;
      confidence: Confidence;
      dialect: string;
    }
  >();
  private readonly consumed = new Map<string, ConsumedContract>();

  constructor(private readonly dialect: string) {}

  produce(
    family: EventFamily,
    name: string,
    where: EventWhere,
    options: { payload?: readonly string[]; confidence?: Confidence } = {},
  ): void {
    const key = `${family}:${name}`;
    const existing = this.produced.get(key);
    if (existing === undefined) {
      this.produced.set(key, {
        family,
        name,
        where,
        payload: new Set(options.payload ?? []),
        confidence: options.confidence ?? 'high',
        dialect: this.dialect,
      });
      return;
    }
    for (const f of options.payload ?? []) existing.payload.add(f);
    if (options.confidence === 'high') existing.confidence = 'high';
  }

  consume(
    family: EventFamily,
    name: string,
    where: EventWhere,
    confidence: Confidence = 'high',
    /** What the code that handles the message reads from it: `readsFields`, per path the lines. */
    details?: UsageDetails,
  ): void {
    const key = `${family}:${name}`;
    const usage = {
      location: { path: where.path, line: where.line },
      ...(where.snippet === undefined
        ? {}
        : { snippet: where.snippet.replace(/\s+/g, ' ').trim().slice(0, 200) }),
      ...(details === undefined || Object.keys(details).length === 0 ? {} : { details }),
    };
    const existing = this.consumed.get(key);
    if (existing === undefined) {
      this.consumed.set(key, {
        kind: 'event',
        reference: { specifier: family, name },
        usages: [usage],
        confidence,
        evidence: 'event-subscription',
        dialect: this.dialect,
      });
      return;
    }
    if (existing.usages.length < MAX_USAGES) existing.usages.push(usage);
    if (confidence === 'high') existing.confidence = 'high';
  }

  exposes(): ExposedContract[] {
    return [...this.produced.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, p]) => ({
        kind: 'event' as const,
        name: key,
        location: { path: p.where.path, line: p.where.line },
        signature: {
          family: p.family,
          ...(p.payload.size === 0 ? {} : { payload: { fields: [...p.payload].sort() } }),
        },
        exposedVia: `event:${p.family}`,
        confidence: p.confidence,
        dialect: p.dialect,
      }));
  }

  consumes(): ConsumedContract[] {
    return [...this.consumed.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, c]) => c);
  }
}

/** The last part of an ARN, queue URL or path: `arn:aws:sns:eu:123:orders` → `orders`. */
export function lastSegment(name: string): string {
  const parts = name.split(/[:/]/).filter((p) => p !== '');
  return parts.at(-1) ?? name;
}
