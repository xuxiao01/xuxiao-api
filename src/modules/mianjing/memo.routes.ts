import { Router, type IRouter, type Request } from 'express';
import { success } from '../../utils/response';
import { idSchema } from './mianjing.schema';
import * as input from './memo.schema';
import * as memos from './memo.service';

const router: IRouter = Router();
const owner = (req: Request) => req.user!.userId;
const id = (req: Request) => idSchema.parse(req.params.id);

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

router.get('/', async (req, res) => {
  res.json(success(await memos.list(owner(req), input.memoQuery.parse(req.query))));
});
router.get('/:id', async (req, res) => {
  res.json(success(await memos.get(owner(req), id(req))));
});
router.post('/', async (req, res) => {
  const { content } = input.createMemo.parse(req.body);
  res.status(201).json(success(await memos.create(owner(req), content)));
});
router.patch('/:id', async (req, res) => {
  const data = input.editMemo.parse(req.body);
  res.json(success(await memos.change(owner(req), id(req), { action: 'edit', ...data })));
});
router.patch('/:id/position', async (req, res) => {
  const data = input.moveMemo.parse(req.body);
  res.json(success(await memos.change(owner(req), id(req), { action: 'move', ...data })));
});
router.post('/:id/archive', async (req, res) => {
  const data = input.memoVersion.parse(req.body);
  res.json(success(await memos.change(owner(req), id(req), { action: 'archive', ...data })));
});
router.post('/:id/restore', async (req, res) => {
  const data = input.restoreMemo.parse(req.body);
  res.json(success(await memos.change(owner(req), id(req), { action: 'restore', ...data })));
});
router.delete('/:id', async (req, res) => {
  const data = input.memoVersion.parse(req.body);
  res.json(success(await memos.change(owner(req), id(req), { action: 'delete', ...data })));
});

export default router;
