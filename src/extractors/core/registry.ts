import { PluginDefinitionError } from '../contracts/errors.js';
import type { ScanProblem } from '../contracts/problems.js';
import type { RepoFiles } from '../contracts/repo-files.js';
import { classifyFile, type FileClass, type FileClassRule } from '../contracts/file-class.js';
import type { ExtractorName } from '../contracts/profile.js';
import { defineLanguagePack, type LanguagePack } from '../contracts/sdk.js';

/**
 * The language packs a scan uses. The core reaches packs only through a registry, never by
 * importing them, so adding a language is one registration.
 */
export class PackRegistry {
  private readonly registered: LanguagePack[] = [];

  /** Validates and adds a pack; throws `PluginDefinitionError` on a bad or duplicate pack. */
  register(pack: LanguagePack): this {
    const valid = defineLanguagePack(pack);
    if (this.registered.some((p) => p.id === valid.id)) {
      throw new PluginDefinitionError(`pack ${valid.id}`, [
        'a pack with this id is already registered',
      ]);
    }
    this.registered.push(valid);
    return this;
  }

  /** Packs in registration order, which is the order their answers are merged in. */
  packs(): readonly LanguagePack[] {
    return this.registered;
  }

  /** True when some registered pack claims files with this extension. */
  claims(extension: string): boolean {
    return this.registered.some((p) => p.extensions.includes(extension));
  }

  /** The test, story and end-to-end rules of every registered pack. */
  fileClassRules(): readonly FileClassRule[] {
    return this.registered.flatMap((p) => p.fileClasses ?? []);
  }

  classify(path: string, e2eDirs: readonly string[] = []): FileClass {
    return classifyFile(path, this.fileClassRules(), e2eDirs);
  }

  /**
   * The end-to-end test directories the repo's configuration names, from every pack that reads
   * some. A pack that fails to read them gives none and a recorded problem: classification then
   * falls back to the patterns, so a bad config file never costs a scan.
   */
  async e2eDirs(repo: RepoFiles): Promise<{ dirs: string[]; problems: ScanProblem[] }> {
    const dirs = new Set<string>();
    const problems: ScanProblem[] = [];
    for (const pack of this.registered) {
      try {
        for (const dir of (await pack.e2eDirs?.(repo)) ?? []) dirs.add(dir);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        problems.push({
          path: '.',
          message: `pack ${pack.id}@${pack.version} could not read its end-to-end test directories: ${message}`,
        });
      }
    }
    return { dirs: [...dirs].sort(), problems };
  }

  /** Names of every extractor any registered pack implements. */
  availableExtractors(): ReadonlySet<ExtractorName> {
    return new Set(this.registered.flatMap((p) => p.extractors.map((e) => e.name)));
  }
}
