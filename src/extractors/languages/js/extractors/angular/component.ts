import ts from 'typescript';
import type { AngularElement } from '../../parse/angular.js';
import { componentSignature } from '../modules/component-signature.js';
import type { Signature } from '../modules/signatures.js';
import { text, unwrap, type Prop } from '../react/props.js';

/** What other repos can rely on in one Angular component, plus where it is declared. */
export interface AngularComponent {
  signature: Signature;
  line: number;
  /** Where the template is: inline text, or a path relative to the component file. */
  template: { inline: string; line: number } | { url: string } | undefined;
  /** Uses signal `input()`, `output()` or `model()`. */
  signals: boolean;
  /** `standalone: true` in the decorator. */
  standalone: boolean;
  /** Class names listed in the decorator's `imports`. */
  imports: string[];
}

const SIGNAL_INPUT = /^(?:input|model)$/;

/** The `@Component` decorator's options object of a class, if it has one. */
export function componentDecorator(
  node: ts.ClassLikeDeclaration,
): ts.ObjectLiteralExpression | undefined {
  for (const decorator of ts.getDecorators(node) ?? []) {
    const call = decorator.expression;
    if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) continue;
    if (call.expression.text !== 'Component') continue;
    const options = call.arguments[0];
    if (options !== undefined && ts.isObjectLiteralExpression(options)) return options;
  }
  return undefined;
}

/**
 * Inputs and outputs of a component class: `@Input()` and `@Output()` members, signal
 * `input()`, `output()` and `model()`, the decorator's `inputs` and `outputs` lists, and the
 * `<ng-content>` slots of its template.
 */
export function analyseAngular(
  node: ts.ClassLikeDeclaration,
  options: ts.ObjectLiteralExpression,
  sf: ts.SourceFile,
  template: readonly AngularElement[],
): AngularComponent {
  const props = new Map<string, Prop>();
  const emits = new Map<string, { name: string; payload?: string }>();
  const slots = new Map<string, { props: Map<string, string | undefined> }>();
  let acceptsMoreProps = false;
  let signals = false;
  const setProp = (next: Prop): void => {
    const current = props.get(next.name);
    props.set(next.name, { ...current, ...next });
  };
  const setEmit = (name: string, payload: string | undefined): void => {
    const kept = payload === undefined || payload === 'void' ? undefined : payload;
    emits.set(name, { name, ...(kept === undefined ? {} : { payload: kept }) });
  };

  for (const clause of node.heritageClauses ?? []) {
    if (clause.token === ts.SyntaxKind.ExtendsKeyword) acceptsMoreProps = true;
  }
  let selector: string | undefined;
  let standalone = false;
  let template_: AngularComponent['template'];
  let imports: string[] = [];
  for (const property of options.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    const key = property.name.getText(sf);
    const value = unwrap(property.initializer);
    if (key === 'selector' && ts.isStringLiteralLike(value)) selector = value.text;
    else if (key === 'standalone') standalone = value.kind === ts.SyntaxKind.TrueKeyword;
    else if (key === 'template' && ts.isStringLiteralLike(value))
      template_ = {
        inline: value.text,
        line: sf.getLineAndCharacterOfPosition(value.getStart(sf)).line + 1,
      };
    else if (key === 'templateUrl' && ts.isStringLiteralLike(value))
      template_ = { url: value.text };
    else if (key === 'imports' && ts.isArrayLiteralExpression(value))
      imports = value.elements.filter(ts.isIdentifier).map((e) => e.text);
    else if ((key === 'inputs' || key === 'outputs') && ts.isArrayLiteralExpression(value)) {
      for (const item of value.elements) {
        if (!ts.isStringLiteralLike(item)) continue;
        // `'prop: alias'` binds the class member `prop` under the name `alias`.
        const name = (item.text.split(':')[1] ?? item.text).trim();
        if (key === 'inputs') setProp({ name, required: false });
        else setEmit(name, undefined);
      }
    }
  }

  for (const member of node.members) {
    if (!ts.isPropertyDeclaration(member) && !ts.isSetAccessorDeclaration(member)) continue;
    if (ts.isComputedPropertyName(member.name)) continue;
    const memberName = member.name.getText(sf);
    for (const decorator of ts.getDecorators(member) ?? []) {
      const call = decorator.expression;
      const decorated = ts.isCallExpression(call) ? call.expression : call;
      if (!ts.isIdentifier(decorated)) continue;
      const [first] = ts.isCallExpression(call) ? call.arguments : [];
      if (decorated.text === 'Input') {
        const config =
          first !== undefined && ts.isObjectLiteralExpression(first) ? first : undefined;
        const alias =
          first !== undefined && ts.isStringLiteralLike(first)
            ? first.text
            : stringOption(config, 'alias');
        const type = ts.isSetAccessorDeclaration(member)
          ? text(member.parameters[0]?.type, sf)
          : text(member.type, sf);
        const def = ts.isPropertyDeclaration(member) ? text(member.initializer, sf) : undefined;
        setProp({
          name: alias ?? memberName,
          required: config !== undefined && booleanOption(config, 'required'),
          ...(type === undefined ? {} : { type }),
          ...(def === undefined ? {} : { default: def }),
        });
      } else if (decorated.text === 'Output') {
        const alias = first !== undefined && ts.isStringLiteralLike(first) ? first.text : undefined;
        const init = ts.isPropertyDeclaration(member) ? member.initializer : undefined;
        const generic =
          init !== undefined && ts.isNewExpression(init)
            ? text(init.typeArguments?.[0], sf)
            : undefined;
        setEmit(alias ?? memberName, generic);
      }
    }
    if (!ts.isPropertyDeclaration(member) || member.initializer === undefined) continue;
    const init = unwrap(member.initializer);
    if (!ts.isCallExpression(init)) continue;
    const callee = init.expression;
    // `input<T>(default)`, `input.required<T>()`, `model<T>()`, `output<T>()`.
    const base = ts.isPropertyAccessExpression(callee) ? callee.expression : callee;
    const required = ts.isPropertyAccessExpression(callee) && callee.name.text === 'required';
    if (!ts.isIdentifier(base)) continue;
    const type = text(init.typeArguments?.[0], sf);
    if (SIGNAL_INPUT.test(base.text)) {
      signals = true;
      const optionsArg = init.arguments[required ? 0 : 1];
      const config =
        optionsArg !== undefined && ts.isObjectLiteralExpression(optionsArg)
          ? optionsArg
          : undefined;
      const name = stringOption(config, 'alias') ?? memberName;
      const def = required ? undefined : text(init.arguments[0], sf);
      setProp({
        name,
        required,
        ...(type === undefined ? {} : { type }),
        ...(def === undefined ? {} : { default: def }),
      });
      if (base.text === 'model') setEmit(`${name}Change`, type);
    } else if (base.text === 'output') {
      signals = true;
      const optionsArg = init.arguments[0];
      const config =
        optionsArg !== undefined && ts.isObjectLiteralExpression(optionsArg)
          ? optionsArg
          : undefined;
      setEmit(stringOption(config, 'alias') ?? memberName, type);
    }
  }

  for (const select of projectionSelectors(template)) {
    if (!slots.has(select)) slots.set(select, { props: new Map() });
  }

  const signature = componentSignature({
    props,
    emits,
    slots,
    exposed: new Set(),
    acceptsMoreProps,
  });
  if (selector !== undefined) signature.selector = selector;
  return {
    signature,
    line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
    template: template_,
    signals,
    standalone,
    imports,
  };
}

function stringOption(
  config: ts.ObjectLiteralExpression | undefined,
  key: string,
): string | undefined {
  for (const p of config?.properties ?? []) {
    if (
      ts.isPropertyAssignment(p) &&
      p.name.getText() === key &&
      ts.isStringLiteralLike(p.initializer)
    )
      return p.initializer.text;
  }
  return undefined;
}

function booleanOption(config: ts.ObjectLiteralExpression, key: string): boolean {
  return config.properties.some(
    (p) =>
      ts.isPropertyAssignment(p) &&
      p.name.getText() === key &&
      p.initializer.kind === ts.SyntaxKind.TrueKeyword,
  );
}

/**
 * Slot names from `<ng-content>`: no `select` or `*` is the default slot; `[header]` is
 * `header`, `.footer` stays `.footer`, a tag name stays as it is, a list gives one per selector.
 */
export function projectionSelectors(nodes: readonly AngularElement[]): string[] {
  const out: string[] = [];
  const visit = (list: readonly AngularElement[]): void => {
    for (const element of list) {
      if (element.tag === 'ng-content') {
        const select = element.attributes.find((a) => a.name === 'select')?.value;
        if (select === undefined || select.trim() === '' || select.trim() === '*')
          out.push('default');
        else
          for (const part of select.split(',')) {
            const name = part.trim().replace(/^\[([^\]=]+).*\]$/, '$1');
            if (name !== '') out.push(name);
          }
      }
      visit(element.children);
    }
  };
  visit(nodes);
  return out;
}

/**
 * The tags the components and directives of a file declare: `selector: 'app-card'` and the
 * element part of `'app-card[kind]'`; attribute and class selectors declare no tag.
 */
export function declaredTags(sf: ts.SourceFile): string[] {
  const tags: string[] = [];
  for (const statement of sf.statements) {
    if (!ts.isClassDeclaration(statement)) continue;
    for (const decorator of ts.getDecorators(statement) ?? []) {
      const call = decorator.expression;
      if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) continue;
      if (call.expression.text !== 'Component' && call.expression.text !== 'Directive') continue;
      const options = call.arguments[0];
      if (options === undefined || !ts.isObjectLiteralExpression(options)) continue;
      const selector = stringOption(options, 'selector');
      for (const part of selector?.split(',') ?? []) {
        const tag = /^\s*([a-z][\w-]*)/i.exec(part)?.[1];
        if (tag !== undefined) tags.push(tag);
      }
    }
  }
  return tags;
}
