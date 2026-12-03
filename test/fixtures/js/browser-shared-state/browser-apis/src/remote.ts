const orders = new BroadcastChannel('orders');

export function init() {
  const theme = window.appConfig.theme;
  const user = window.appConfig.features.beta.enabled;
  window.appConfig.refresh();
  console.log(window.unknownGlobal, window.location, window.localStorage.getItem('cart.v2'));

  const cart = JSON.parse(localStorage.getItem('cart.v2') ?? '{}');
  localStorage.removeItem('lastVisit');
  const token = sessionStorage.getItem('auth.token');

  window.addEventListener('cart:updated', (e: CustomEvent) => {
    console.log(e.detail.count);
    const { total } = e.detail;
  });
  window.addEventListener('shell:ready', onReady);
  window.addEventListener('resize', () => {});
  window.addEventListener('storage', (e) => {
    if (e.key === 'cart.v2') refresh();
  });
  window.addEventListener('message', (e) => {
    if (e.data.type === 'resize') apply(e.data.height);
    switch (e.data.type) {
      case 'close':
        break;
    }
  });
  orders.onmessage = () => {};
}

function onReady() {}
