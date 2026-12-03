import semver from 'semver';
import { canonicalJson, compareText } from '../lib/hash.js';

/**
 * `breaking`: an existing consumer can stop working (a prop removed, a parameter now required).
 * `risky`: it may, depending on use or behaviour (a default changed, an unknown difference).
 * `safe`: additive (an optional prop added). Whether a consumer is hit is decided later, from
 * its usages; this only says what changed.
 */
export const SEVERITIES = ['breaking', 'risky', 'safe'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** One difference inside a signature, e.g. prop `loading` removed. */
export interface SignatureChange {
  /** What the name refers to: `prop`, `param`, `return-field`, `export`, `member`, ... */
  part: string;
  name: string;
  change: 'removed' | 'added' | 'changed' | 'now-required' | 'now-optional';
  /** The field that changed, for `changed`: `type`, `default`, `range`, ... */
  field?: string;
  before?: unknown;
  after?: unknown;
  severity: Severity;
}

type Obj = Record<string, unknown>;

/**
 * Field-by-field comparison of two signatures. Known parts (props, params, returned fields,
 * members, exports, package fields) get precise rules; any other top-level difference is risky.
 */
export function diffSignature(before: unknown, after: unknown): SignatureChange[] {
  const b = objectOf(before);
  const a = objectOf(after);
  const out: SignatureChange[] = [];
  const handled = new Set<string>();
  const part = (key: string, run: () => void) => {
    handled.add(key);
    if (!same(b[key], a[key])) run();
  };

  part('props', () => out.push(...namedList('prop', b.props, a.props, inputRules)));
  part('emits', () => out.push(...namedList('emit', b.emits, a.emits, optionalRules, EMIT_FIELDS)));
  part('slots', () => out.push(...slots(b.slots, a.slots)));
  part('exposed', () => out.push(...names('exposed', b.exposed, a.exposed)));
  part('params', () => out.push(...params('param', b.params, a.params)));
  part('constructor', () => out.push(...params('constructor-param', b.constructor, a.constructor)));
  part('members', () => out.push(...namedList('member', b.members, a.members, inputRules)));
  part('returns', () => out.push(...returns(b.returns, a.returns)));
  part('requestHeaders', () => out.push(...requestHeaders(b.requestHeaders, a.requestHeaders)));
  part('responseFields', () => out.push(...responseFields(b.responseFields, a.responseFields)));
  // The fields and which of them are required change together: a field that became required
  // changes only the second list.
  handled.add('requestFields');
  handled.add('requiredRequestFields');
  if (
    !same(b.requestFields, a.requestFields) ||
    !same(b.requiredRequestFields, a.requiredRequestFields)
  )
    out.push(...requestFields(b, a));
  handled.add('queryParams');
  handled.add('requiredQueryParams');
  if (!same(b.queryParams, a.queryParams) || !same(b.requiredQueryParams, a.requiredQueryParams))
    out.push(...queryParams(b, a));
  part('statuses', () => out.push(...statuses(b.statuses, a.statuses)));
  // An event's payload fields, when both sides name them. If one side does not, the generic
  // rule below says a payload changed, which is all that is known.
  // The fields of shared browser state (a global's object, a store's state): plain names.
  if (stringList(b.fields) && stringList(a.fields)) {
    handled.add('fields');
    if (!same(b.fields, a.fields)) out.push(...namesChanged('state-field', b.fields, a.fields));
  }
  const was = payloadFields(b.payload);
  const is = payloadFields(a.payload);
  if (was !== undefined && is !== undefined) {
    handled.add('payload');
    if (!same(was, is)) out.push(...payloadChanges(was, is));
  }
  part('exports', () => out.push(...names('export', b.exports, a.exports)));
  part('bin', () => out.push(...names('bin', b.bin, a.bin)));
  part('peerDependencies', () =>
    out.push(...record('peer-dependency', b.peerDependencies, a.peerDependencies, 'breaking')),
  );
  part('engines', () => out.push(...record('engine', b.engines, a.engines, 'breaking')));
  part('acceptsMoreProps', () =>
    out.push(flag('acceptsMoreProps', b.acceptsMoreProps, a.acceptsMoreProps)),
  );
  part('acceptsRef', () => out.push(flag('acceptsRef', b.acceptsRef, a.acceptsRef)));
  part('version', () =>
    out.push({
      part: 'package',
      name: 'version',
      change: 'changed',
      field: 'version',
      before: b.version,
      after: a.version,
      // Consumers are judged against their own ranges when joined; a version alone breaks nothing.
      severity: 'safe',
    }),
  );
  part('container', () =>
    out.push({
      part: 'federation',
      name: 'container',
      change: 'changed',
      field: 'name',
      before: b.container,
      after: a.container,
      // Remotes load the container by this name; renaming it breaks every one of them.
      severity: 'breaking',
    }),
  );
  // Where a module lives, and which modes declare it, are not part of what consumers use.
  for (const ignored of ['file', 'modes']) handled.add(ignored);

  for (const key of [...new Set([...Object.keys(b), ...Object.keys(a)])].sort(compareText)) {
    if (handled.has(key) || same(b[key], a[key])) continue;
    out.push({
      part: 'signature',
      name: key,
      change: b[key] === undefined ? 'added' : a[key] === undefined ? 'removed' : 'changed',
      before: b[key],
      after: a[key],
      severity: 'risky',
    });
  }
  return out;
}

interface Rules {
  /** Whether an entry is required of the consumer (a required prop or member). */
  required(entry: Obj): boolean;
}

// Props and type members: consumers must pass required ones and may pass optional ones.
const inputRules: Rules = {
  required: (e) => e.required === true || (e.required === undefined && e.optional !== true),
};

// Events a component can emit: a consumer never has to listen, so an extra event breaks nobody.
const optionalRules: Rules = { required: () => false };
// A slot is required of the consumer only when the component says so.
const slotRules: Rules = { required: (e) => e.required === true };

const VALUE_FIELDS = ['type', 'default', 'fields', 'acceptsMoreFields', 'kind', 'static', 'params'];
const EMIT_FIELDS = ['payload'];

/** Lists of `{ name, ... }` matched by name: props, type and class members. */
function namedList(
  part: string,
  before: unknown,
  after: unknown,
  rules: Rules,
  fields: readonly string[] = VALUE_FIELDS,
): SignatureChange[] {
  const b = byName(before);
  const a = byName(after);
  const out: SignatureChange[] = [];
  for (const name of [...new Set([...b.keys(), ...a.keys()])].sort(compareText)) {
    const was = b.get(name);
    const now = a.get(name);
    if (was !== undefined && now === undefined) {
      out.push({ part, name, change: 'removed', before: was, severity: 'breaking' });
    } else if (was === undefined && now !== undefined) {
      const required = rules.required(now);
      out.push({
        part,
        name,
        change: 'added',
        after: now,
        severity: required ? 'breaking' : 'safe',
      });
    } else if (was !== undefined && now !== undefined) {
      out.push(...entryChanges(part, name, was, now, rules, fields));
    }
  }
  return out;
}

function entryChanges(
  part: string,
  name: string,
  was: Obj,
  now: Obj,
  rules: Rules,
  fields: readonly string[] = VALUE_FIELDS,
): SignatureChange[] {
  const out: SignatureChange[] = [];
  const wasRequired = rules.required(was);
  const nowRequired = rules.required(now);
  if (!wasRequired && nowRequired)
    out.push({ part, name, change: 'now-required', severity: 'breaking' });
  if (wasRequired && !nowRequired)
    out.push({ part, name, change: 'now-optional', severity: 'safe' });
  for (const field of fields) {
    if (same(was[field], now[field])) continue;
    out.push({
      part,
      name,
      change: 'changed',
      field,
      before: was[field],
      after: now[field],
      severity: fieldSeverity(field, was[field], now[field]),
    });
  }
  return out;
}

function fieldSeverity(field: string, before: unknown, after: unknown): Severity {
  // A default only changes behaviour; a type, shape or call style can stop the consumer.
  if (field === 'default') return 'risky';
  // What an event carries: a listener that reads it may stop working, or may not.
  if (field === 'payload') return 'risky';
  if (field === 'fields') return removedNames(before, after).length > 0 ? 'breaking' : 'safe';
  if (field === 'acceptsMoreFields') return after === true ? 'safe' : 'breaking';
  if (field === 'type' && before === undefined) return 'safe';
  return 'breaking';
}

/**
 * Named slots a consumer can fill, each with the props it hands to the consumer's template. A slot
 * that goes away breaks whoever fills it; one that becomes required breaks whoever does not; a
 * prop of the slot's scope that goes away breaks whoever reads it. A slot's prop is named
 * `slot#prop`, because slot names can hold dots (`item.name`) but never end in `#prop`.
 */
function slots(before: unknown, after: unknown): SignatureChange[] {
  const out = namedList('slot', before, after, slotRules, []);
  const b = byName(before);
  const a = byName(after);
  for (const [slot, now] of [...a.entries()].sort(([x], [y]) => compareText(x, y))) {
    const was = b.get(slot);
    if (was === undefined) continue;
    const wasProps = byName(was.props);
    const nowProps = byName(now.props);
    for (const prop of [...new Set([...wasProps.keys(), ...nowProps.keys()])].sort(compareText)) {
      const old = wasProps.get(prop);
      const next = nowProps.get(prop);
      const name = `${slot}#${prop}`;
      if (old !== undefined && next === undefined)
        out.push({ part: 'slot-prop', name, change: 'removed', before: old, severity: 'breaking' });
      else if (old === undefined && next !== undefined)
        out.push({ part: 'slot-prop', name, change: 'added', after: next, severity: 'safe' });
      else if (old !== undefined && next !== undefined && !same(old.type, next.type))
        out.push({
          part: 'slot-prop',
          name,
          change: 'changed',
          field: 'type',
          before: old.type,
          after: next.type,
          severity: old.type === undefined ? 'safe' : 'risky',
        });
    }
  }
  return out;
}

/** Positional parameters: callers pass them by position, so names matter less than order. */
function params(part: string, before: unknown, after: unknown): SignatureChange[] {
  const b = arrayOf(before).map(objectOf);
  const a = arrayOf(after).map(objectOf);
  const out: SignatureChange[] = [];
  const optional = (p: Obj) => p.optional === true || p.default !== undefined || p.rest === true;
  for (let i = 0; i < Math.max(b.length, a.length); i += 1) {
    const was = b[i];
    const now = a[i];
    const named = now?.name ?? was?.name;
    const name = typeof named === 'string' ? named : `#${i}`;
    if (was !== undefined && now === undefined) {
      out.push({ part, name, change: 'removed', before: was, severity: 'breaking' });
    } else if (was === undefined && now !== undefined) {
      out.push({
        part,
        name,
        change: 'added',
        after: now,
        severity: optional(now) ? 'safe' : 'breaking',
      });
    } else if (was !== undefined && now !== undefined) {
      if (optional(was) && !optional(now))
        out.push({ part, name, change: 'now-required', severity: 'breaking' });
      if (!optional(was) && optional(now))
        out.push({ part, name, change: 'now-optional', severity: 'safe' });
      const rules: Rules = { required: (e) => !optional(e) };
      out.push(
        ...entryChanges(part, name, was, now, rules).filter(
          (c) => c.change !== 'now-required' && c.change !== 'now-optional',
        ),
      );
    }
  }
  return out;
}

/** What a function or hook returns: named fields when known, else the type as text. */
function returns(before: unknown, after: unknown): SignatureChange[] {
  const b = objectOf(before);
  const a = objectOf(after);
  if (Array.isArray(b.fields) || Array.isArray(a.fields)) {
    return [
      ...elementFieldChanges(b.elementFields, a.elementFields),
      ...removedNames(b.fields, a.fields).map((name) => ({
        part: 'return-field',
        name,
        change: 'removed' as const,
        severity: 'breaking' as const,
      })),
      ...removedNames(a.fields, b.fields).map((name) => ({
        part: 'return-field',
        name,
        change: 'added' as const,
        severity: 'safe' as const,
      })),
    ];
  }
  return [
    {
      part: 'returns',
      name: 'returns',
      change: 'changed',
      before,
      after,
      severity: before === undefined ? 'safe' : 'breaking',
    },
  ];
}

/**
 * The fields of the items of a list a hook returns (`items[].title`). Compared only for a list
 * both versions describe: a list one version could not follow is not a difference.
 */
function elementFieldChanges(before: unknown, after: unknown): SignatureChange[] {
  const b = objectOf(before);
  const a = objectOf(after);
  return Object.keys(b)
    .filter((list) => list in a)
    .sort()
    .flatMap((list) => [
      ...removedNames(b[list], a[list]).map((name) => ({
        part: 'return-element-field',
        name: `${list}[].${name}`,
        change: 'removed' as const,
        severity: 'breaking' as const,
      })),
      ...removedNames(a[list], b[list]).map((name) => ({
        part: 'return-element-field',
        name: `${list}[].${name}`,
        change: 'added' as const,
        severity: 'safe' as const,
      })),
    ]);
}

/** Lists of plain names: module exports, bin commands, `exports` subpaths. */
function names(part: string, before: unknown, after: unknown): SignatureChange[] {
  return [
    ...removedNames(before, after).map((name) => ({
      part,
      name,
      change: 'removed' as const,
      severity: 'breaking' as const,
    })),
    ...removedNames(after, before).map((name) => ({
      part,
      name,
      change: 'added' as const,
      severity: 'safe' as const,
    })),
  ];
}

/**
 * `{ name: range }` maps: peer dependencies, engines. Adding or changing one can break, unless
 * the new range takes every version the old one did (`^18` to `^18 || ^19`): nothing that
 * worked before stops working.
 */
function record(
  part: string,
  before: unknown,
  after: unknown,
  onChange: Severity,
): SignatureChange[] {
  const b = objectOf(before);
  const a = objectOf(after);
  const out: SignatureChange[] = [];
  for (const name of [...new Set([...Object.keys(b), ...Object.keys(a)])].sort(compareText)) {
    if (same(b[name], a[name])) continue;
    const change = b[name] === undefined ? 'added' : a[name] === undefined ? 'removed' : 'changed';
    out.push({
      part,
      name,
      change,
      ...(change === 'changed' ? { field: 'range' } : {}),
      ...(b[name] === undefined ? {} : { before: b[name] }),
      ...(a[name] === undefined ? {} : { after: a[name] }),
      severity: change === 'removed' || widened(b[name], a[name]) ? 'safe' : onChange,
    });
  }
  return out;
}

/** Whether `after` is a semver range that holds every version `before` did. */
function widened(before: unknown, after: unknown): boolean {
  if (typeof before !== 'string' || typeof after !== 'string') return false;
  if (semver.validRange(before) === null || semver.validRange(after) === null) return false;
  return semver.subset(before, after, { includePrerelease: true });
}

/** A boolean capability: losing it breaks consumers that relied on it. */
function flag(name: string, before: unknown, after: unknown): SignatureChange {
  return {
    part: 'component',
    name,
    change: 'changed',
    field: name,
    before: before ?? false,
    after: after ?? false,
    severity: before === true && after !== true ? 'breaking' : 'safe',
  };
}

function removedNames(before: unknown, after: unknown): string[] {
  const kept = new Set(arrayOf(after).filter((x): x is string => typeof x === 'string'));
  return arrayOf(before)
    .filter((x): x is string => typeof x === 'string' && !kept.has(x))
    .sort(compareText);
}

function byName(list: unknown): Map<string, Obj> {
  const out = new Map<string, Obj>();
  for (const entry of arrayOf(list).map(objectOf))
    if (typeof entry.name === 'string') out.set(entry.name, entry);
  return out;
}

function same(a: unknown, b: unknown): boolean {
  return canonicalJson(a ?? null) === canonicalJson(b ?? null);
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

// A null-prototype copy: signature keys such as `constructor` must never resolve to
// Object.prototype members.
function objectOf(value: unknown): Obj {
  const out = Object.create(null) as Obj;
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.assign(out, value)
    : out;
}

/**
 * The status codes an HTTP route sends. A code that is no longer sent is risky (a caller may
 * tell it apart and handle it), one that is added is safe. Only when both sides were read: a
 * route whose handlers could not be read says nothing.
 */
function statuses(before: unknown, after: unknown): SignatureChange[] {
  if (!Array.isArray(before) || !Array.isArray(after)) return [];
  const had = new Set(before.map(String));
  const has = new Set(after.map(String));
  return [
    ...[...had].filter((c) => !has.has(c)).map((c) => status(c, 'removed', 'risky')),
    ...[...has].filter((c) => !had.has(c)).map((c) => status(c, 'added', 'safe')),
  ].sort((x, y) => compareText(x.name, y.name));
}

const status = (
  name: string,
  change: 'removed' | 'added',
  severity: Severity,
): SignatureChange => ({
  part: 'status',
  name,
  change,
  severity,
});

/**
 * The request headers an HTTP route reads. One no longer read is risky (a caller may still send
 * it, and what replaces it is what decides), one added is safe because a header is often optional.
 */
function requestHeaders(before: unknown, after: unknown): SignatureChange[] {
  const had = new Set(arrayOf(before).map(String));
  const has = new Set(arrayOf(after).map(String));
  const change = (name: string, kind: 'removed' | 'added'): SignatureChange => ({
    part: 'request-header',
    name,
    change: kind,
    severity: kind === 'removed' ? 'risky' : 'safe',
  });
  return [
    ...[...had].filter((h) => !has.has(h)).map((h) => change(h, 'removed')),
    ...[...has].filter((h) => !had.has(h)).map((h) => change(h, 'added')),
  ].sort((x, y) => compareText(x.name, y.name));
}

/**
 * The request body fields a route takes. One no longer taken is risky, one added is safe, unless
 * it is required (`requiredRequestFields`, from a model that declares it): a caller that does not
 * send it is refused, so that is breaking. A field that becomes required is the same.
 */
function requestFields(before: Obj, after: Obj): SignatureChange[] {
  const had = new Set(arrayOf(before.requestFields).map(String));
  const has = new Set(arrayOf(after.requestFields).map(String));
  const wasRequired = new Set(arrayOf(before.requiredRequestFields).map(String));
  const isRequired = new Set(arrayOf(after.requiredRequestFields).map(String));
  const change = (name: string, kind: 'removed' | 'added'): SignatureChange => ({
    part: 'request-field',
    name,
    change: kind,
    severity: kind === 'removed' ? 'risky' : isRequired.has(name) ? 'breaking' : 'safe',
  });
  const nowRequired = [...has]
    .filter((f) => had.has(f) && isRequired.has(f) && !wasRequired.has(f))
    .map((f): SignatureChange => ({
      part: 'request-field',
      name: f,
      change: 'changed',
      field: 'required',
      before: 'optional',
      after: 'required',
      severity: 'breaking',
    }));
  return [
    ...[...had].filter((f) => !has.has(f)).map((f) => change(f, 'removed')),
    ...[...has].filter((f) => !had.has(f)).map((f) => change(f, 'added')),
    ...nowRequired,
  ].sort((x, y) => compareText(x.name, y.name));
}

/**
 * The query parameters a route reads. One no longer read is safe (a caller that still sends it is
 * not refused), one added is safe unless it is required (`requiredQueryParams`, from a declared
 * query schema or type): a caller that does not send it is refused, so that is breaking, and so
 * is one that becomes required.
 */
function queryParams(before: Obj, after: Obj): SignatureChange[] {
  const had = new Set(arrayOf(before.queryParams).map(String));
  const has = new Set(arrayOf(after.queryParams).map(String));
  const wasRequired = new Set(arrayOf(before.requiredQueryParams).map(String));
  const isRequired = new Set(arrayOf(after.requiredQueryParams).map(String));
  const change = (name: string, kind: 'removed' | 'added'): SignatureChange => ({
    part: 'query-param',
    name,
    change: kind,
    severity: kind === 'added' && isRequired.has(name) ? 'breaking' : 'safe',
  });
  const nowRequired = [...has]
    .filter((q) => had.has(q) && isRequired.has(q) && !wasRequired.has(q))
    .map((q): SignatureChange => ({
      part: 'query-param',
      name: q,
      change: 'now-required',
      severity: 'breaking',
    }));
  return [
    ...[...had].filter((q) => !has.has(q)).map((q) => change(q, 'removed')),
    ...[...has].filter((q) => !had.has(q)).map((q) => change(q, 'added')),
    ...nowRequired,
  ].sort((x, y) => compareText(x.name, y.name));
}

const stringList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Names gone (breaking for whoever reads them) and names added (safe). */
function namesChanged(
  part: string,
  before: readonly string[],
  after: readonly string[],
): SignatureChange[] {
  const had = new Set(before);
  const has = new Set(after);
  return [
    ...before
      .filter((f) => !has.has(f))
      .map((name) => ({ part, name, change: 'removed' as const, severity: 'breaking' as const })),
    ...after
      .filter((f) => !had.has(f))
      .map((name) => ({ part, name, change: 'added' as const, severity: 'safe' as const })),
  ].sort((x, y) => compareText(x.name, y.name));
}

function payloadFields(payload: unknown): string[] | undefined {
  const fields = objectOf(payload).fields;
  return Array.isArray(fields) ? fields.map(String) : undefined;
}

/**
 * The fields an event carries. One that is gone breaks a subscriber that reads it (impact checks
 * that against what the subscriber reads), one added is safe.
 */
function payloadChanges(before: readonly string[], after: readonly string[]): SignatureChange[] {
  const had = new Set(before);
  const has = new Set(after);
  return [
    ...[...had]
      .filter((f) => !has.has(f))
      .map((name) => ({
        part: 'payload-field',
        name,
        change: 'removed' as const,
        severity: 'breaking' as const,
      })),
    ...[...has]
      .filter((f) => !had.has(f))
      .map((name) => ({
        part: 'payload-field',
        name,
        change: 'added' as const,
        severity: 'safe' as const,
      })),
  ].sort((x, y) => compareText(x.name, y.name));
}

/**
 * The fields of the success responses a route sends. One that is gone breaks a caller that reads
 * it, one added is safe, and a field that was a single value and now has fields of its own (or the
 * other way round) changes what a caller that reads it gets. Only when both sides were read.
 */
function responseFields(before: unknown, after: unknown): SignatureChange[] {
  if (!Array.isArray(before) || !Array.isArray(after)) return [];
  const had = new Set(before.map(String));
  const has = new Set(after.map(String));
  const nested = (all: ReadonlySet<string>, path: string) =>
    [...all].some((p) => p.startsWith(`${path}.`) || p.startsWith(`${path}[]`));
  const out: SignatureChange[] = [];
  for (const field of [...had].filter((f) => !has.has(f)))
    out.push({ part: 'response-field', name: field, change: 'removed', severity: 'breaking' });
  for (const field of [...has].filter((f) => !had.has(f)))
    out.push({ part: 'response-field', name: field, change: 'added', severity: 'safe' });
  for (const field of [...had].filter((f) => has.has(f))) {
    const was = nested(had, field);
    const is = nested(has, field);
    if (was !== is)
      out.push({
        part: 'response-field',
        name: field,
        change: 'changed',
        field: 'type',
        before: was ? 'object' : 'value',
        after: is ? 'object' : 'value',
        severity: 'breaking',
      });
  }
  return out.sort((x, y) => compareText(x.name, y.name));
}
