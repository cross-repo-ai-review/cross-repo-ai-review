import ts from 'typescript';
import { isJsFile } from '../../parse/parse.js';
import type { JsSession } from '../../session.js';
import { collectImports } from './imports.js';
import { unwrap } from '../react/props.js';

/** The initializer of a top-level `const` by name, with the file it was read from. */
export type ConstantLookup = (
  name: string,
) => { expr: ts.Expression; sf: ts.SourceFile } | undefined;

/** A top-level interface or type alias by name, with the file it was read from. */
export type TypeLookup = (
  name: string,
) => { node: ts.InterfaceDeclaration | ts.TypeAliasDeclaration; sf: ts.SourceFile } | undefined;

export interface Symbols {
  constant: ConstantLookup;
  type: TypeLookup;
}

export const NO_SYMBOLS: Symbols = { constant: () => undefined, type: () => undefined };

interface Found {
  constants: Map<string, ReturnType<ConstantLookup>>;
  types: Map<string, ReturnType<TypeLookup>>;
}

/**
 * What a component's options and types refer to by name: `defineProps(buttonProps)` or
 * `defineProps<ButtonProps>()` read `buttonProps` / `ButtonProps` from this file or from the
 * repo file it is imported from. Only top-level declarations are followed.
 */
export async function symbolsOf(
  scripts: readonly ts.SourceFile[],
  file: string,
  session: JsSession,
): Promise<Symbols> {
  const found: Found = { constants: new Map(), types: new Map() };
  for (const sf of scripts) collect(sf, found);
  for (const sf of scripts) {
    for (const binding of collectImports(sf).bindings) {
      const target = session.resolver.resolve(binding.specifier, file);
      if (target.kind !== 'file' || !isJsFile(target.file)) continue;
      const parsed = await session.sources.get(target.file);
      if (parsed === undefined) continue;
      const theirs: Found = { constants: new Map(), types: new Map() };
      collect(parsed.sourceFile, theirs);
      // The local name may differ from the exported one (`import { a as b }`); a namespace or
      // default import names no top-level declaration, so nothing matches.
      const constant = theirs.constants.get(binding.name);
      const type = theirs.types.get(binding.name);
      if (constant !== undefined) found.constants.set(binding.local, constant);
      if (type !== undefined) found.types.set(binding.local, type);
    }
  }
  return {
    constant: (name) => found.constants.get(name),
    type: (name) => found.types.get(name),
  };
}

function collect(sf: ts.SourceFile, into: Found): void {
  for (const statement of sf.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
          into.constants.set(declaration.name.text, {
            expr: unwrap(declaration.initializer),
            sf,
          });
        }
      }
    } else if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
      into.types.set(statement.name.text, { node: statement, sf });
    }
  }
}
