import { Hono } from 'hono';
import { users } from './users';

const app = new Hono();
const v1 = app.basePath('/v1');

app.get('/health', (c) => c.text('ok')).post('/echo', (c) => c.json({}));
v1.get('/posts/:id{[0-9]+}', (c) => c.json({}));
app.on(['GET', 'POST'], '/hooks/:name', (c) => c.json({}));
app.route('/users', users);

export default app;
