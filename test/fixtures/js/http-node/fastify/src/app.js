import Fastify from 'fastify';
import usersPlugin from './plugins/users.js';

const app = Fastify({ logger: true });

app.get('/health', async () => ({ ok: true }));
app.get('/orders/:orderId', { schema: { params: {} } }, async (request, reply) => reply.send({}));
app.route({ method: ['PUT', 'PATCH'], url: '/orders/:orderId', handler: async () => ({}) });
app.get('setting');

app.register(usersPlugin, { prefix: '/users' });
app.register(
  async (instance) => {
    instance.delete('/items/:itemId', async () => ({}));
  },
  { prefix: '/v2' },
);
