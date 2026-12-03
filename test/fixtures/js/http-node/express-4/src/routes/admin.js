const express = require('express');
const adminRouter = express.Router();
adminRouter.all('/reindex', (req, res) => res.end());
exports.adminRouter = adminRouter;
const orphan = express.Router();
orphan.get('/orphan/:x', (req, res) => res.end());
