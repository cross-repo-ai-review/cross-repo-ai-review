import express from 'express';
import users from './users.js';

const app = express();
app.use('/v2', users);
app.get('/files/*splat', (req, res) => res.end());
app.listen(3000);
