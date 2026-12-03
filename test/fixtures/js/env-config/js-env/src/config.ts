export const catalogUrl = process.env.CATALOG_URL;
export const ordersUrl = process.env['ORDERS_URL'] ?? 'http://localhost:4003';
export const apiBase = import.meta.env.VITE_API_BASE;
export const port = process.env.PORT || '3000';

const { NODE_ENV, SENTRY_ENV = 'dev', ...rest } = process.env;

process.env.TZ = 'UTC';
console.log(env.NOT_PROCESS, NODE_ENV, SENTRY_ENV, rest);
