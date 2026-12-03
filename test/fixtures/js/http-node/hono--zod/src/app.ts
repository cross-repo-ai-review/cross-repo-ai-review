import { zValidator } from '@hono/zod-validator';
import { Hono } from 'hono';
import { z } from 'zod';

const userSchema = z.object({
  name: z.string(),
  email: z.string().email(),
  nickname: z.string().nullish(),
});

const querySchema = z.object({ page: z.number() });

const app = new Hono();

app.post('/users', zValidator('json', userSchema), (c) => c.json({}, 201));
app.get('/users', zValidator('query', querySchema), (c) => c.json([]));

export default app;
