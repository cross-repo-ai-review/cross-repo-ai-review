import path from 'node:path';

/**
 * Enforces the language-pack boundaries from the architecture
 * (docs/architecture/extensibility-and-versioning.md):
 *
 * 1. A file in `src/extractors/languages/<pack>/` imports only its own pack and `contracts/`.
 * 2. Pack code never imports file-system, network or process modules; it reads the repo only
 *    through the `RepoFiles` it is given.
 * 3. Outside `languages/`, only the registry (`src/extractors/core/packs.ts`) imports packs.
 */
const FORBIDDEN_MODULES = new Set([
  'fs',
  'fs/promises',
  'net',
  'http',
  'https',
  'http2',
  'dgram',
  'tls',
  'child_process',
  'worker_threads',
  'cluster',
  'vm',
  'inspector',
]);

function normalise(file) {
  return file.split(path.sep).join('/');
}

function locate(file, root) {
  const relative = normalise(path.relative(root, file));
  const pack = /^src\/extractors\/languages\/([^/]+)\//.exec(relative);
  return { relative, pack: pack?.[1] };
}

/** @type {import('eslint').Rule.RuleModule} */
const rule = {
  meta: {
    type: 'problem',
    docs: { description: 'Keep language packs self-contained' },
    schema: [],
    messages: {
      leavesPack:
        'Pack "{{pack}}" may import only its own folder and src/extractors/contracts/, not "{{source}}".',
      forbiddenModule:
        'Pack code may not import "{{source}}": read files only through the RepoFiles you are given.',
      importsPack:
        'Only src/extractors/core/packs.ts may import a language pack; use the registry instead of "{{source}}".',
    },
  },
  create(context) {
    const root = context.cwd;
    const file = context.filename;
    const { relative, pack } = locate(file, root);
    if (!relative.startsWith('src/')) return {};

    function check(node, source) {
      if (typeof source !== 'string') return;
      if (!source.startsWith('.')) {
        if (pack !== undefined && FORBIDDEN_MODULES.has(source.replace(/^node:/, ''))) {
          context.report({ node, messageId: 'forbiddenModule', data: { source } });
        }
        return;
      }
      const target = normalise(path.relative(root, path.resolve(path.dirname(file), source)));
      const targetPack = /^src\/extractors\/languages\/([^/]+)(\/|$)/.exec(target)?.[1];
      if (pack !== undefined) {
        const ownPack = target.startsWith(`src/extractors/languages/${pack}/`);
        const contracts = target.startsWith('src/extractors/contracts/');
        if (!ownPack && !contracts) {
          context.report({ node, messageId: 'leavesPack', data: { pack, source } });
        }
      } else if (targetPack !== undefined && relative !== 'src/extractors/core/packs.ts') {
        context.report({ node, messageId: 'importsPack', data: { source } });
      }
    }

    return {
      ImportDeclaration: (node) => check(node, node.source.value),
      ExportNamedDeclaration: (node) => check(node, node.source?.value),
      ExportAllDeclaration: (node) => check(node, node.source.value),
      ImportExpression: (node) =>
        check(node, node.source.type === 'Literal' ? node.source.value : undefined),
    };
  },
};

export default rule;
