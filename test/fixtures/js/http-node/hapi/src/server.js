const Hapi = require('@hapi/hapi');
const accounts = require('./plugins/accounts');

const init = async () => {
  const server = Hapi.server({ port: 3000 });

  server.route({ method: 'GET', path: '/health', handler: () => 'ok' });
  server.route([
    { method: 'GET', path: '/entries/{entryId}', handler: () => ({}) },
    { method: ['POST', 'PUT'], path: '/entries/{entryId?}', handler: () => ({}) },
    { method: '*', path: '/static/{path*}', handler: () => ({}) },
  ]);

  await server.register(accounts.plugin, { routes: { prefix: '/accounts' } });
  await server.register(
    {
      name: 'reports',
      register: async (instance) => {
        instance.route({ method: 'GET', path: '/daily', handler: () => ({}) });
      },
    },
    { routes: { prefix: '/reports' } },
  );
  await server.start();
};

init();
