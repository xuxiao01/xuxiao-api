import { expire, present, retry } from './attribution-worker';
import { randomUUID } from 'node:crypto';
import { Router, type IRouter, type RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { success, fail } from '../../utils/response';
import { AppError } from '../../utils/app-error';
import { idSchema } from './mianjing.schema';
import { write } from './personal.service';
import {
  complete,
  configSchema,
  listModels,
  publicConfig,
  seal,
  type ProviderCredential,
} from './ai-provider';
import { createJob, submitSchema, stopJob } from './attribution-jobs';
import { threadReceipt } from './thread-receipt';
import { projectRef } from './focus-attribution';

const routes: IRouter = Router();
const modelLimit = () =>
  rateLimit({
    windowMs: 60000,
    limit: 10,
    keyGenerator: (req) => String(req.user!.userId),
    message: fail('请求频繁，请稍后再试'),
  });
const limit = modelLimit();
const retryLimit = modelLimit();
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
const probeSchema = configSchema
  .pick({ baseUrl: true, key: true })
  .extend({
    id: idSchema.optional(),
  })
  .strict();
const testSchema = probeSchema.extend({ model: configSchema.shape.model });

async function probeCredential(
  userId: number,
  input: z.infer<typeof probeSchema>,
): Promise<ProviderCredential> {
  const { id, baseUrl, key } = input;
  if (key) return { key, baseUrl };
  if (!id) throw new AppError(400, '请填写 API Key');
  const row = await prisma.mianjingAiConfig.findFirst({
    where: { id, userId, baseUrl, approved: true, enabled: true },
  });
  if (!row) throw new AppError(400, '原密钥不可用或地址已更改，请填写当前地址的 API Key');
  return row;
}

// Never return upstream error bodies or echo submitted credentials.
async function probe(c: ProviderCredential, model?: string) {
  const start = Date.now();
  const signal = AbortSignal.timeout(10000);
  try {
    if (!model) return { models: await listModels(c, signal) };
    await complete({ ...c, model }, 'Reply OK', 'ping', signal);
    return { ms: Date.now() - start };
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (signal.aborted) throw new AppError(504, '服务商响应超时，请稍后重试');
    throw new AppError(
      502,
      model
        ? '连接失败，请检查服务地址及模型是否支持对话'
        : '无法获取模型列表，请检查服务地址或手动填写模型 ID',
    );
  }
}

routes.post('/ai/models', limit, async (req, res) => {
  const parsed = probeSchema.safeParse(req.body);
  if (!parsed.success) throw new AppError(400, '请检查公网 HTTPS 地址及 API Key');
  const c = await probeCredential(req.user!.userId, parsed.data);
  res.json(success(await probe(c)));
});
routes.post('/ai/test', limit, async (req, res) => {
  const parsed = testSchema.safeParse(req.body);
  if (!parsed.success) throw new AppError(400, '请检查公网 HTTPS 地址、API Key 及模型名称');
  const c = await probeCredential(req.user!.userId, parsed.data);
  res.json(success(await probe(c, parsed.data.model)));
});

routes.post('/ai/configs/:id/test', limit, async (req, res) => {
  const userId = req.user!.userId,
    id = idSchema.parse(req.params.id);
  const row = await prisma.mianjingAiConfig.findFirst({
    where: { id, userId, enabled: true, approved: true },
  });
  if (!row) throw new AppError(400, '请先启用并确认接收方');
  res.json(success(await probe(row, row.model)));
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
routes.post('/focus-attributions/:id/retry', retryLimit, async (req, res) => {
  const { run, requestId } = z
    .object({ run: z.number().int().positive(), requestId: idSchema })
    .strict()
    .parse(req.body);
  const jobId = idSchema.parse(req.params.id);
  await retry(req.user!.userId, jobId, run, requestId);
  res.status(202).json(success({ jobId }));
});
routes.get('/focus-attributions/:id', async (req, res) => {
  const userId = req.user!.userId,
    id = idSchema.parse(req.params.id);
  let job = await prisma.mianjingAttributionJob.findFirst({ where: { id, userId } });
  if (job && +job.expiresAt <= Date.now() && present(job, false)) {
    await expire(job);
    job = await prisma.mianjingAttributionJob.findFirst({
      where: { id, userId, expiresAt: { gt: new Date() } },
    });
    if (!job) throw new AppError(410, '分析结果已过期，请重新分析');
  }
  if (!job) throw new AppError(410, '分析已取消或授权已撤销，请检查 Mac 授权后重试');
  if (+job.expiresAt <= Date.now()) {
    const reason =
      job.status === 'waiting'
        ? 'Mac 未响应，请检查客户端是否在线'
        : job.status === 'preparing'
          ? '本机索引准备超时，请检查 Mac 索引状态'
          : job.status === 'processing'
            ? '模型分析超时，请稍后重试'
            : '读取或传输超时，请重试';
    throw new AppError(410, reason);
  }
  res.json(
    success(
      present(job) ?? { status: job.status, result: job.status === 'done' ? job.result : null },
    ),
  );
});
routes.delete('/focus-attributions/:id', async (req, res) => {
  await stopJob(req.user!.userId, idSchema.parse(req.params.id));
  res.json(success(null));
});
routes.get('/focus-project-links', async (req, res) => {
  const userId = req.user!.userId;
  const [projects, threads] = await Promise.all([
    prisma.mianjingProjectLink.findMany({
      where: { userId },
      select: { projectRef: true, taskId: true },
    }),
    prisma.mianjingThreadLink.findMany({
      where: { userId },
      select: { thread: true, taskId: true },
    }),
  ]);
  res.json(success({ projects, threads }));
});

async function mappingTarget(userId: number, taskId: string) {
  const task = await prisma.mianjingFocusTask.findFirst({
    where: {
      id: taskId,
      userId,
      completedAt: null,
      OR: [
        { parent: { userId, completedAt: null } },
        { parentId: null, children: { none: { completedAt: null } } },
      ],
    },
    select: { id: true },
  });
  if (!task) throw new AppError(404, '请选用当前账号的待办子任务或独立任务');
}

routes.put('/focus-project-links/threads/:ref', async (req, res) => {
  const userId = req.user!.userId,
    thread = projectRef.parse(req.params.ref);
  const { taskId, roundId, receipt } = z
    .object({ taskId: idSchema, roundId: idSchema.optional(), receipt: projectRef.optional() })
    .strict()
    .parse(req.body);
  await mappingTarget(userId, taskId);
  const where = { userId_thread: { userId, thread } };
  if (roundId && receipt && receipt === threadReceipt(userId, roundId, thread)) {
    await prisma.mianjingThreadLink.upsert({
      where,
      create: { userId, thread, taskId },
      update: { taskId },
    });
  } else {
    const updated = await prisma.mianjingThreadLink.updateMany({
      where: { userId, thread },
      data: { taskId },
    });
    if (!updated.count) throw new AppError(400, '请从本账号的分析结果中选择会话');
  }
  res.json(success(null));
});
routes.delete('/focus-project-links/threads/:ref', async (req, res) => {
  await prisma.mianjingThreadLink.deleteMany({
    where: { userId: req.user!.userId, thread: projectRef.parse(req.params.ref) },
  });
  res.json(success(null));
});

routes.put('/focus-project-links/:ref', async (req, res) => {
  const userId = req.user!.userId,
    ref = projectRef.parse(req.params.ref),
    taskId = idSchema.parse(req.body.taskId);
  await mappingTarget(userId, taskId);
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
