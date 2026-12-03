exports.plugin = {
  name: 'accounts',
  register: async function (server, options) {
    server.route({ method: 'GET', path: '/', handler: () => [] });
    server.route({ method: 'GET', path: '/{accountId}', handler: () => ({}) });
    server.route({ method: 'DELETE', path: '/{accountId}', handler: () => ({}) });
  },
};
