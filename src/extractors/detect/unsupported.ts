import path from 'node:path';
import type { Detection } from '../contracts/detection.js';
import type { ExtractorName, Language } from '../contracts/profile.js';

/**
 * Languages recognised by extension but covered by no registered pack. An extension stops
 * counting here as soon as a pack claims it, so adding a pack needs no change to this list.
 */
export const UNSUPPORTED_EXTENSIONS: Readonly<Record<string, string>> = {
  '.go': 'go',
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.cs': 'csharp',
  '.rb': 'ruby',
  '.php': 'php',
  '.rs': 'rust',
  '.swift': 'swift',
  '.scala': 'scala',
  '.dart': 'dart',
  '.ex': 'elixir',
  '.exs': 'elixir',
  '.elm': 'elm',
  '.clj': 'clojure',
  '.proto': 'protobuf',
};

export interface UnsupportedInput {
  detections: readonly Detection[];
  /** Languages of each pack, with the extractor that pack needs to scan them at all. */
  packLanguages: readonly {
    languages: readonly Language[];
    languageExtractor: ExtractorName | undefined;
  }[];
  files: readonly string[];
  available: ReadonlySet<ExtractorName>;
  claims: (extension: string) => boolean;
}

/** Adds to `unsupported` what was detected but cannot be scanned with the available extractors. */
export function recordUnsupported(input: UnsupportedInput, unsupported: Set<string>): void {
  for (const d of input.detections) {
    if (d.kind === 'bundler') continue;
    if (d.extractors.length === 0 || !d.extractors.every((e) => input.available.has(e)))
      unsupported.add(d.label);
  }
  for (const { languages, languageExtractor } of input.packLanguages) {
    if (languageExtractor !== undefined && !input.available.has(languageExtractor)) {
      for (const language of languages) unsupported.add(language);
    }
  }
  for (const file of input.files) {
    const extension = path.posix.extname(file);
    const language = UNSUPPORTED_EXTENSIONS[extension];
    if (language !== undefined && !input.claims(extension)) unsupported.add(language);
  }
}
