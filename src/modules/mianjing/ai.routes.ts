import { randomUUID } from 'node:crypto';
import { Router, type IRouter, type RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { success, fail } from '../../utils/response';
import { AppError } from '../../utils/app-error';
import { idSchema } from './mianjing.schema';
import { write } from './personal.service';
import { complete, configSchema, publicConfig, seal } from './ai-provider';
import { createJob, submitSchema, stopJob } from './attribution-jobs';
import { projectRef } from './focus-attribution';

const routes: IRouter = Router();
const limit = rateLimit({
  windowMs: 60000,
  limit: 10,
  keyGenerator: (req) => String(req.user!.userId),
  message: fail('请求频繁，请稍后再试'),
});
routes.use(['/ai', '/focus-attributions', '/focus-project-links'], (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
routes.get('/ai/configs', async (req, res) => {
  const userId = req.user!.userId;
  res.json(
    success(
      await prisma.mianjingAiConfig.findMany({
        where: { userId },
        orderBy: { priority: 'asc' },
        select: publicConfig,
      }),
    ),
  );
});
routes.put('/ai/configs/order', async (req, res) => {
  const userId = req.user!.userId;
  const ids = z.array(idSchema).max(20).parse(req.body.ids);
  await write(userId, async (tx) => {
    const table = tx.mianjingAiConfig;
    if (
      new Set(ids).size !== ids.length ||
      (await table.count({ where: { userId } })) !== ids.length
    )
      throw new AppError(409, '配置有变化，请刷新');
    for (const [priority, id] of ids.entries()) {
      const changed = await table.updateMany({
        where: { id, userId },
        data: { priority, version: { increment: 1 } },
      });
      if (!changed.count) throw new AppError(409, '配置有变化，请刷新');
    }
  });
  res.json(success(null));
});
routes.route('/ai/configs/:id').delete(async (req, res) => {
  const userId = req.user!.userId,
    id = idSchema.parse(req.params.id);
  await write(userId, (tx) => tx.mianjingAiConfig.deleteMany({ where: { id, userId } }));
  res.json(success(null));
});
routes.post('/ai/configs/:id/test', limit, async (req, res) => {
  const userId = req.user!.userId,
    id = idSchema.parse(req.params.id);
  const row = await prisma.mianjingAiConfig.findFirst({
    where: { id, userId, enabled: true, approved: true },
  });
  if (!row) throw new AppError(400, '请先启用并确认接收方');
  const start = Date.now();
  try {
    await complete(row, 'Reply OK', 'ping', AbortSignal.timeout(10000));
  } catch {
    throw new AppError(502, '连接失败，请检查地址、模型、密钥和额度');
  }
  res.json(success({ ms: Date.now() - start }));
});

const upsert: RequestHandler = async (req, res) => {
  const userId = req.user!.userId;
  const editing = req.method === 'PATCH';
  const id = editing ? idSchema.parse(req.params.id) : randomUUID();
  const parsed = configSchema.safeParse(req.body);
  if (!parsed.success) throw new AppError(400, '请检查名称、模型、密钥及公网 HTTPS 地址');
  const { key, ...data } = parsed.data;
  if (data.enabled && !data.approved) throw new AppError(400, '请先授权接收方');
  const result = await write(userId, async (tx) => {
    const table = tx.mianjingAiConfig;
    const old = editing ? await table.findFirst({ where: { id, userId } }) : null;
    if (editing && !old) throw new AppError(404, '配置不存在');
    if (!key && old?.baseUrl !== data.baseUrl) throw new AppError(400, '请为该地址填写密钥');
    const secret = key ? seal(key, { userId, id, baseUrl: data.baseUrl }) : undefined;
    if (old)
      return table.update({
        where: { id, userId },
        data: { ...data, ...secret, version: { increment: 1 } },
        select: publicConfig,
      });
    if ((await table.count({ where: { userId } })) >= 20)
      throw new AppError(400, '最多保存 20 个配置');
    const last = await table.aggregate({ where: { userId }, _max: { priority: true } });
    return table.create({
      data: { id, userId, ...data, ...secret!, priority: (last._max.priority ?? -1) + 1 },
      select: publicConfig,
    });
  });
  res.json(success(result));
};
routes.post('/ai/configs', upsert);
routes.patch('/ai/configs/:id', upsert);

routes.post('/focus-attributions', limit, async (req, res) => {
  const jobId = await createJob(req.user!.userId, submitSchema.parse(req.body));
  res.status(202).json(success({ jobId }));
});
routes.get('/focus-attributions/:id', async (req, res) => {
  const userId = req.user!.userId,
    id = idSchema.parse(req.params.id);
  const job = await prisma.mianjingAttributionJob.findFirst({
    where: { id, userId, expiresAt: { gt: new Date() } },
    select: { status: true, result: true },
  });
  if (!job) throw new AppError(410, '分析已取消、超时或 Mac 离线');
  res.json(success({ status: job.status, result: job.status === 'done' ? job.result : null }));
});
routes.delete('/focus-attributions/:id', async (req, res) => {
  await stopJob(req.user!.userId, idSchema.parse(req.params.id));
  res.json(success(null));
});
routes.put('/focus-project-links/:ref', async (req, res) => {
  const userId = req.user!.userId,
    ref = projectRef.parse(req.params.ref),
    taskId = idSchema.parse(req.body.taskId);
  if (!(await prisma.mianjingFocusTask.findFirst({ where: { id: taskId, userId } })))
    throw new AppError(404, '任务不可用');
  await prisma.mianjingProjectLink.upsert({
    where: { userId_projectRef: { userId, projectRef: ref } },
    create: { userId, projectRef: ref, taskId },
    update: { taskId },
  });
  res.json(success(null));
});
routes.delete('/focus-project-links/:ref', async (req, res) => {
  await prisma.mianjingProjectLink.deleteMany({
    where: { userId: req.user!.userId, projectRef: projectRef.parse(req.params.ref) },
  });
  res.json(success(null));
});
export default routes;
