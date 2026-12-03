export default async function usersPlugin(fastify, opts) {
  fastify.get('/', async () => []);
  fastify.get('/:id', async () => ({}));
  fastify.post('/', async () => ({}));
}
