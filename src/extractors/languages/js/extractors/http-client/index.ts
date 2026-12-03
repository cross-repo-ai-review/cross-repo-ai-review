import type { ConsumedContract } from '../../../../contracts/contract.js';
import { defineExtractor, SDK_VERSION } from '../../../../contracts/sdk.js';
import type { UsageDetails } from '../../../../contracts/usage-details.js';
import { isJsFile } from '../../parse/parse.js';
import type { JsSession } from '../../session.js';
import type ts from 'typescript';
import { responseReads } from '../shapes/responses.js';
import { BodyShapes, flatten } from '../shapes/send.js';
import { World } from '../shapes/world.js';
import { hasLiteral, type UrlTemplate } from '../../../../contracts/url-template.js';
import { resolveThroughCallers, type ResolvedUrl } from './callers.js';
import { findHttpCalls, type HttpCall } from './calls.js';
import { collectConstants, type Constants } from './url.js';

const MAX_USAGES_PER_CONTRACT = 50;

/**
 * `http-client`: the HTTP calls a JavaScript or TypeScript package makes, as `http-endpoint`
 * uses. The reference is the URL template as written (`{env:CATALOG_URL}/products/{id}`,
 * `/api/orders`) and the method; the linker (a later PR) matches it to a provider's route.
 * Calls through `fetch`, axios, ky, got, ofetch / `$fetch` and superagent, directly or through
 * an instance with a base URL. A URL that cannot be read at all is skipped, and one that starts
 * with an unknown value is `possible`. Angular `HttpClient` and the query libraries come later.
 */
export const httpClient = defineExtractor<JsSession>({
  name: 'http-client',
  version: '1.10.0',
  sdkVersion: SDK_VERSION,
  // Call syntax is the same across the supported majors of these libraries, so one dialect.
  supports: [{ framework: 'js-http-clients', range: '*', dialect: 'js-clients' }],
  detect: () => true,
  async extract(input, { session, signal }) {
    const byKey = new Map<string, ConsumedContract>();
    // Every file is parsed first: a body may be built in one file and sent from another.
    const sources = new Map<string, ts.SourceFile>();
    for (const file of [...input.files].filter(isJsFile).sort()) {
      if (signal.aborted) break;
      const parsed = await session.sources.get(file);
      if (parsed !== undefined) sources.set(file, parsed.sourceFile);
    }
    const world = new World(sources, session.resolver);
    const shapes = new BodyShapes(world);
    const constants = new Map<string, Constants>();
    const constantsOf = (file: string): Constants => {
      let found = constants.get(file);
      if (found === undefined) {
        const sf = sources.get(file);
        found = sf === undefined ? new Map() : collectConstants(sf);
        constants.set(file, found);
      }
      return found;
    };
    /** One use of an endpoint, at the code that names it; the details are per file, where each is written. */
    const record = (call: HttpCall, file: string, url: UrlTemplate, resolved?: ResolvedUrl) => {
      const key = `${call.method} ${url.text}`;
      const sent =
        call.body === undefined
          ? []
          : flatten(shapes.bodyOf(call.body, file) ?? { fields: new Map() });
      const read = responseReads(
        call.node,
        call.client,
        file,
        world,
        resolved === undefined ? undefined : new Set(resolved.chain.map((c) => c.call)),
      );
      // A request made by a helper is a use where the caller writes the path, and its status
      // checks and headers stay on the helper's own line, where they are written.
      const outer = resolved?.chain.at(-1);
      const site =
        outer === undefined
          ? { path: file, line: call.line, snippet: call.snippet }
          : {
              path: outer.file,
              line: lineOf(sources.get(outer.file), outer.call),
              snippet: snippetOf(sources.get(outer.file), outer.call),
            };
      // Per file, the lines where a field is written (sent) or read (response).
      const lines = (
        list: readonly { path: string; file: string; line: number }[],
        where: string,
      ) => {
        const found = new Map<string, number[]>();
        for (const f of list.filter((x) => x.file === where))
          found.set(
            f.path,
            [...new Set([...(found.get(f.path) ?? []), f.line])].sort((x, y) => x - y),
          );
        return found.size === 0
          ? undefined
          : Object.fromEntries([...found].sort(([x], [y]) => x.localeCompare(y)));
      };
      const detailsIn = (where: string) => {
        const sends = lines(sent, where);
        const reads = lines(read, where);
        return {
          ...(sends === undefined ? {} : { sendsFields: sends }),
          ...(reads === undefined ? {} : { readsFields: reads }),
        };
      };
      const requestDetails = {
        ...(call.statusChecks === undefined ? {} : { statusChecks: call.statusChecks }),
        ...(call.headers === undefined ? {} : { sendsHeaders: call.headers }),
        ...(call.spreadsHeaders === true ? { spreadsHeaders: true } : {}),
        ...(call.query === undefined ? {} : { sendsQuery: call.query }),
        ...(call.spreadsQuery === true ? { spreadsQuery: true } : {}),
      };
      const usage = {
        location: { path: site.path, line: site.line },
        snippet: site.snippet,
        details: {
          client: call.client,
          ...(resolved === undefined ? requestDetails : {}),
          ...detailsIn(site.path),
        } satisfies UsageDetails,
      };
      // The helper's own line, when it has something to say about the request.
      const helperDetails = { ...requestDetails, ...detailsIn(file) };
      const atHelper =
        resolved === undefined || Object.keys(helperDetails).length === 0
          ? []
          : [
              {
                location: { path: file, line: call.line },
                snippet: call.snippet,
                details: { client: call.client, ...helperDetails } satisfies UsageDetails,
              },
            ];
      // A field written or read in another file than the request (the caller builds the lines
      // and reads the answer, a helper makes the request) is a use there too, so a break is
      // reported at the line of that code.
      const elsewhere = [...new Set([...sent, ...read].map((f) => f.file))]
        .filter((f) => f !== site.path && !(resolved !== undefined && f === file))
        .sort()
        .map((where) => {
          const details = detailsIn(where);
          const first = Math.min(
            ...Object.values(details.sendsFields ?? {}).flat(),
            ...Object.values(details.readsFields ?? {}).flat(),
          );
          return {
            location: { path: where, line: first },
            details: { client: call.client, ...details } satisfies UsageDetails,
          };
        });
      const usages = [usage, ...atHelper, ...elsewhere];
      const existing = byKey.get(key);
      if (existing === undefined) {
        byKey.set(key, {
          kind: 'http-endpoint',
          reference: { specifier: url.text, name: call.method },
          usages,
          confidence: url.anchored && call.method !== 'ANY' ? 'high' : 'possible',
          evidence: 'http-call',
          dialect: 'js-clients',
        });
      } else if (existing.usages.length < MAX_USAGES_PER_CONTRACT) {
        existing.usages.push(...usages);
      }
    };
    for (const [file, sourceFile] of sources) {
      for (const call of findHttpCalls(sourceFile)) {
        // A helper's request is the endpoint each of its callers names, when they can be read.
        const resolved =
          call.viaParameters === undefined
            ? []
            : resolveThroughCallers(call.viaParameters, file, world, constantsOf);
        if (resolved.length > 0) {
          for (const r of resolved) record(call, file, r.url, r);
          continue;
        }
        // No caller names a path it can read: the URL as the helper writes it, if it has a literal.
        if (hasLiteral(call.url)) record(call, file, call.url);
      }
    }
    const consumes = [...byKey.values()].sort(
      (a, b) =>
        a.reference.specifier.localeCompare(b.reference.specifier) ||
        a.reference.name.localeCompare(b.reference.name),
    );
    return { exposes: [], consumes, problems: [] };
  },
});

/** The line a call starts on. */
function lineOf(sf: ts.SourceFile | undefined, call: ts.Node): number {
  return sf === undefined ? 1 : sf.getLineAndCharacterOfPosition(call.getStart(sf)).line + 1;
}

/** The first line of a call's text, for the evidence of a use. */
function snippetOf(sf: ts.SourceFile | undefined, call: ts.Node): string {
  return sf === undefined ? '' : (call.getText(sf).split('\n')[0]?.slice(0, 200) ?? '');
}
