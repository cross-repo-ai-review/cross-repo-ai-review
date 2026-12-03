import { Hono } from 'hono';

export const users = new Hono();

users.get('/', (c) => c.json([]));
users.get('/:userId', (c) => c.json({}));
users.delete('/:userId', (c) => c.body(null, 204));
