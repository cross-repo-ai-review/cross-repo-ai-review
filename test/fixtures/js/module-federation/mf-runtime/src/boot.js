import { init, loadRemote, registerRemotes } from '@module-federation/runtime';

init({
  name: 'host',
  remotes: [{ name: 'shop', entry: 'http://localhost:3001/mf-manifest.json' }],
});
registerRemotes([{ name: 'cart', alias: 'basket', entry: 'http://localhost:3002/mf-manifest.json' }]);

export const loadCart = () => loadRemote('shop/Cart');
export const loadBasket = () => loadRemote('basket/Panel');
