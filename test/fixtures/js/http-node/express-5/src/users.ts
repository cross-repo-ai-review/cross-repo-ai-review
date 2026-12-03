import { Router } from 'express';

const router = Router();
router.get('/users{/:id}', (req, res) => res.json({}));
router.put('/users/:id', (req, res) => res.json({}));
export default router;
