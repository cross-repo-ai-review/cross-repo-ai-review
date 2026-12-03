export default defineEventHandler((event) => ({ id: getRouterParam(event, 'productId') }));
