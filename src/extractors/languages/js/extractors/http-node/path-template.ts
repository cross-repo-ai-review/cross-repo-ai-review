/**
 * Turns Express path syntax into the template the linker matches, the same form OpenAPI uses:
 * `/users/:id(\\d+)?` → `/users/{id}`, `/files/*` → `/files/{wildcard}`. `syntax` names the
 * Express dialect when the path itself decides it (version 5 added `{/:id}` groups and `*name`).
 */
export function toTemplate(
  prefix: string,
  route: string,
): { path: string; params: string[]; syntax?: 'express-5' } {
  const joined = `${prefix.replace(/\/+$/, '')}/${route.replace(/^\/+/, '')}`;
  const params: string[] = [];
  const syntax = /\{\/|\*\w/.test(route) ? ('express-5' as const) : undefined;
  const path = joined
    .replace(/\{(\/[^}]*)\}/g, '$1')
    .replace(/:(\w+)(?:\([^)]*\))?\??/g, (_m, name: string) => {
      params.push(name);
      return `{${name}}`;
    })
    .replace(/\*(\w*)/g, (_m, name: string) => {
      const label = name === '' ? 'wildcard' : name;
      params.push(label);
      return `{${label}}`;
    })
    .replace(/\/{2,}/g, '/')
    .replace(/(.)\/$/, '$1');
  return { path: path === '' ? '/' : path, params, ...(syntax === undefined ? {} : { syntax }) };
}
