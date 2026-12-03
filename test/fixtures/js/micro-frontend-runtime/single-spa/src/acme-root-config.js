import { registerApplication, start } from 'single-spa';

registerApplication({
  name: '@acme/dashboard',
  app: () => System.import('@acme/dashboard'),
  activeWhen: ['/dashboard'],
});
registerApplication('@acme/settings', () => import('@acme/settings'), (location) => location.pathname.startsWith('/settings'));
registerApplication({ name: dynamicName(), app: () => System.import('x') });

start({ urlRerouteOnly: true });
