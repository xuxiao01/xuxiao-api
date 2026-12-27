import { Router, type IRouter, type Request } from 'express';
import { success } from '../../utils/response';
import { idSchema } from './mianjing.schema';
import * as input from './personal.schema';
import * as personal from './personal.service';
import { focusSession } from './focus-session.service';

const router: IRouter = Router();
const owner = (req: Request) => req.user!.userId;
const id = (req: Request, key = 'id') => idSchema.parse(req.params[key]);

router.get('/notebooks', async (req, res) => {
  res.json(success(await personal.listNotebooks(owner(req))));
});
router.get('/notebooks/:id', async (req, res) => {
  res.json(success(await personal.getNotebook(owner(req), id(req))));
});
router.post('/notebooks', async (req, res) => {
  res
    .status(201)
    .json(success(await personal.createNotebook(owner(req), input.notebookInput.parse(req.body))));
});
router.patch('/notebooks/:id', async (req, res) => {
  res.json(
    success(
      await personal.updateNotebook(owner(req), id(req), input.notebookPatch.parse(req.body)),
    ),
  );
});
router.delete('/notebooks/:id', async (req, res) => {
  await personal.deleteNotebook(owner(req), id(req));
  res.json(success(null));
});
router.post('/notebooks/:id/problems', async (req, res) => {
  res
    .status(201)
    .json(
      success(await personal.addProblem(owner(req), id(req), input.problemInput.parse(req.body))),
    );
});
router.patch('/notebooks/:id/problems/:problemId', async (req, res) => {
  const problem = await personal.updateProblem(
    owner(req), id(req), id(req, 'problemId'), input.problemPatch.parse(req.body),
  );
  res.json(success(problem));
});
router.patch('/notebooks/:id/problems/:problemId/progress', async (req, res) => {
  res.json(
    success(
      await personal.updateProgress(
        owner(req),
        id(req),
        id(req, 'problemId'),
        input.progressInput.parse(req.body),
      ),
    ),
  );
});

router.get('/notebook-types', async (req, res) => {
  res.json(success(await personal.listTypes(owner(req))));
});
router.post('/notebook-types', async (req, res) => {
  res
    .status(201)
    .json(success(await personal.createType(owner(req), input.nameInput.parse(req.body).name)));
});
router.patch('/notebook-types/:id', async (req, res) => {
  res.json(
    success(await personal.updateType(owner(req), id(req), input.nameInput.parse(req.body).name)),
  );
});
router.delete('/notebook-types/:id', async (req, res) => {
  await personal.deleteType(owner(req), id(req));
  res.json(success(null));
});

router.get('/focus-tasks', async (req, res) => {
  res.json(success(await personal.listTasks(owner(req))));
});
router.post('/focus-tasks', async (req, res) => {
  res
    .status(201)
    .json(success(await personal.createTask(owner(req), input.taskInput.parse(req.body))));
});
router.patch('/focus-tasks/:id', async (req, res) => {
  res.json(
    success(await personal.updateTask(owner(req), id(req), input.taskPatch.parse(req.body))),
  );
});
router.delete('/focus-tasks/:id', async (req, res) => {
  await personal.deleteTask(owner(req), id(req));
  res.json(success(null));
});

router.get('/focus-records', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  await focusSession(owner(req));
  const data = req.query.versioned === '1'
    ? await personal.historySnapshot(owner(req))
    : await personal.listRecords(owner(req));
  res.json(success(data));
});
router.put('/focus-records/:id', async (req, res) => {
  const { created, record } = await personal.saveRecord(
    owner(req),
    id(req),
    input.focusInput.parse(req.body),
  );
  res.status(created ? 201 : 200).json(success(record));
});
router.delete('/focus-records/:id', async (req, res) => {
  await personal.deleteRecord(owner(req), id(req));
  res.json(success(null));
});

export default router;
