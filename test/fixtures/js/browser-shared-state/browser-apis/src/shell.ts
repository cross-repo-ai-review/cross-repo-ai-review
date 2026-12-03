const CART_KEY = 'cart.v2';
const channel = new BroadcastChannel('orders');

window.appConfig = { apiUrl: '/api', theme: 'dark', features: {} };
(window as any).__SHELL__ = { version: 1 };
window.appConfig.theme = 'light';

localStorage.setItem(CART_KEY, JSON.stringify({ items: [], total: 0 }));
sessionStorage.setItem('auth.token', 'x');
localStorage.lastVisit = Date.now();

window.dispatchEvent(new CustomEvent('cart:updated', { detail: { count: 3, total: 9 } }));
window.dispatchEvent(new Event('shell:ready'));
window.dispatchEvent(new Event('click'));

channel.postMessage({ orderId: 1, status: 'paid' });
window.parent.postMessage({ type: 'resize', height: 100, width: 50 }, '*');
worker.postMessage({ type: 'internal' });
window.scrollTo(0, 0);
