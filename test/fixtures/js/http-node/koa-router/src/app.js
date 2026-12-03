const Koa = require('koa');
const Router = require('@koa/router');

const app = new Koa();
const api = new Router({ prefix: '/api' });
const invoices = new Router();

invoices.get('/', async (ctx) => { ctx.body = []; });
invoices.get('invoice', '/:invoiceId', async (ctx) => { ctx.body = {}; });
invoices.post('/:invoiceId/pay', async (ctx) => { ctx.status = 202; });

api.get('/ping', async (ctx) => { ctx.body = 'pong'; });
api.use('/invoices', invoices.routes(), invoices.allowedMethods());

app.use(api.routes());
