import axios from 'axios';
import ky from 'ky';
import { ofetch } from 'ofetch';

const CATALOG = process.env.CATALOG_URL;
const catalog = axios.create({ baseURL: `${CATALOG}/v1` });
const orders = ky.create({ prefixUrl: import.meta.env.VITE_ORDERS_URL });

export const listProducts = () => catalog.get('/products');
export const getProduct = (id: string) => catalog.get(`/products/${id}?expand=1`);
export const createProduct = (body: unknown) => catalog.post('/products', body);
export const placeOrder = (body: unknown) => orders.post('orders', { json: body });
export const ping = () => ofetch('https://status.example.com/ping');
export const search = (q: string) => $fetch('/api/search', { method: 'POST', body: { q } });
export const legacy = () => axios({ method: 'delete', url: '/api/cart', baseURL: 'https://shop.example.com' });
export const loadUser = (id: string) => fetch(`/api/users/${id}`);
export const save = (id: string, method: string) => fetch(`/api/users/${id}`, { method });
export const dynamic = (u: string) => fetch(u);
export async function reserve(id: string) {
  const res = await fetch(`/api/products/${id}/reserve`, { method: 'POST' });
  if (res.status === 409) return null;
  switch (res.status) {
    case 404:
      return undefined;
  }
  return res.json();
}
const SHARED = { accept: 'application/json' };
export const withKey = (key: string) =>
  fetch('/api/secure', { headers: { ...SHARED, 'X-Api-Key': key, 'x-tenant': 't' } });
export const plain = () => fetch('/api/open', { headers: SHARED });
