/**
 * Turns FastAPI and Flask path syntax into the template the linker matches, the same form OpenAPI
 * uses: Flask `/users/<int:id>` and FastAPI `/files/{path:path}` both become `/…/{id}`.
 */
export function toTemplate(prefix: string, route: string): { path: string; params: string[] } {
  const params: string[] = [];
  const joined = `${prefix.replace(/\/+$/, '')}/${route.replace(/^\/+/, '')}`;
  const path = joined
    .replace(/<(?:[^:>]+:)?(\w+)>/g, (_m, name: string) => {
      params.push(name);
      return `{${name}}`;
    })
    .replace(/\{(\w+)(?::[^}]*)?\}/g, (m, name: string) => {
      if (!params.includes(name)) params.push(name);
      return m.startsWith(`{${name}}`) ? m : `{${name}}`;
    })
    .replace(/\/{2,}/g, '/')
    .replace(/(.)\/$/, '$1');
  return { path: path === '' ? '/' : path, params };
}
