import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { AppError } from '../../utils/app-error';
import { idSchema } from './mianjing.schema';
import { reviewTasks, validRange } from './focus-session.service';
import {
  activeSpans,
  eventSchema,
  parseHits,
  summarize,
  instruction,
  type Plan,
  type Event,
  type Hit,
} from './focus-attribution';
import { write } from './personal.service';
import { complete } from './ai-provider';

export const submitSchema = z
  .object({
    deviceId: idSchema,
    requestId: idSchema,
    roundId: idSchema,
    revision: z.number().int().nonnegative(),
    draftVersion: z.string().max(80),
    fromMs: z.number().int().positive(),
    toMs: z.number().int().positive(),
    elapsedMs: z.number().int().positive(),
    additionalTaskIds: z.array(idSchema).min(1).max(999).optional(),
    shares: z
      .array(
        z.object({ id: idSchema, percent: z.number().int().min(0).max(100), locked: z.boolean() }),
      )
      .min(2)
      .max(1000),
  })
  .strict();
type Device = { id: string; userId: number; secretHash: string };
const jobs = prisma.mianjingAttributionJob;
const stale = () => new AppError(409, '本轮状态已变化，请重试');
const expiry = (ms: number) => new Date(Date.now() + ms);
// Keep the entire fallback chain below the evidence proxy (100s) and Mac (110s).
const batchBudgetMs = 85_000;
const attemptBudgetMs = 40_000;
const modelBudgetMs = 120_000;
// Expired entries are inaccessible immediately, including when a client disappears.
const cleanup = setInterval(
  () => void jobs.deleteMany({ where: { expiresAt: { lt: expiry(-10000) } } }).catch(() => {}),
  60000,
);
cleanup.unref();

export async function createJob(userId: number, data: z.infer<typeof submitSchema>) {
  const { deviceId, requestId, roundId, revision, fromMs, toMs, elapsedMs, draftVersion, shares } =
    data;
  return write(userId, async (tx) => {
    const session = await tx.mianjingFocusSession.findFirst({
      where: { userId, roundId, revision, endedAt: { not: null } },
    });
    if (!session) throw stale();
    validRange(session, fromMs, toMs, elapsedMs);
    if (toMs - fromMs > 86400000) throw new AppError(400, '单轮分析最多 24 小时');
    const tasks = (await reviewTasks(tx, session, data.additionalTaskIds)).items;
    if (
      tasks.length !== shares.length ||
      tasks.some((t, i) => shares[i].id !== t.id) ||
      shares.reduce((s, v) => s + v.percent, 0) !== 100 ||
      shares.filter((v) => !v.locked).length < 2 ||
      !shares.some((v) => !v.locked && v.percent)
    )
      throw new AppError(400, '请检查可分配的任务和比例');
    const device = await tx.mianjingFocusDevice.findFirst({
      where: { id: deviceId, userId, pkceChallenge: null, expiresAt: { gt: new Date() } },
    });
    if (!device?.aiGrant) throw new AppError(403, '请先在 Mac 单独授权');
    const configs = await tx.mianjingAiConfig.findMany({
      where: { userId, enabled: true, approved: true },
      select: { id: true, version: true },
      orderBy: { priority: 'asc' },
    });
    if (!configs.length) throw new AppError(400, '请在设置中启用已授权的模型');
    const spans = activeSpans(fromMs, toMs, +session.openedAt!, +session.endedAt!, session.spans);
    if (!spans.length) throw new AppError(400, '所选区间没有可分析的专注时间');
    const snapshot: Plan = {
      tasks,
      configs,
      fromMs,
      toMs,
      elapsedMs,
      draftVersion,
      spans,
      legacy: !session.spans,
    };
    const table = tx.mianjingAttributionJob;
    const prior = await table.findUnique({ where: { roundId } });
    if (prior?.requestId === requestId && prior.expiresAt > new Date()) return prior.id;
    if (prior) await table.deleteMany({ where: { userId, roundId } });
    return (
      await table.create({
        data: {
          userId,
          roundId,
          deviceId,
          revision,
          requestId,
          grant: device.aiGrant,
          status: 'waiting',
          expiresAt: expiry(15000),
          snapshot,
        },
      })
    ).id;
  });
}

export async function stopJob(userId: number, id: string) {
  await jobs.deleteMany({ where: { id, userId } });
}
export async function grantDevice(userId: number, id: string, grant: string | null) {
  return write(userId, async (tx) => {
    const { count } = await tx.mianjingFocusDevice.updateMany({
      where: { userId, id, pkceChallenge: null, expiresAt: { gt: new Date() } },
      data: { aiGrant: grant },
    });
    if (!count) throw stale();
    await tx.mianjingAttributionJob.deleteMany({ where: { userId, deviceId: id } });
    return { grant };
  });
}
export async function claim(d: Device, grant: string, indexed = false, expectedId?: string) {
  const job = await jobs.findFirst({
    where: {
      ...(expectedId && { id: expectedId }),
      deviceId: d.id,
      userId: d.userId,
      grant,
      status: 'waiting',
      device: { aiGrant: grant, secretHash: d.secretHash },
      expiresAt: { gt: new Date() },
    },
  });
  if (!job) return null;
  const plan = job.snapshot as Plan;
  if (
    !(await prisma.mianjingAiConfig.count({
      where: { userId: d.userId, approved: true, enabled: true, OR: plan.configs },
    }))
  ) {
    await jobs.deleteMany({ where: { id: job.id } });
    return null;
  }
  const ticket = randomUUID();
  const changed = await jobs.updateMany({
    where: { id: job.id, status: 'waiting', expiresAt: { gt: new Date() } },
    data: { status: indexed ? 'preparing' : 'reading', ticket, expiresAt: expiry(indexed ? 300000 : 120000) },
  });
  if (!changed.count) return null;
  return {
    id: job.id,
    ticket,
    roundId: job.roundId,
    revision: job.revision,
    spans: plan.spans,
    fromMs: plan.fromMs,
    toMs: plan.toMs,
  };
}

export const uploadSchema = z
  .object({
    ticket: idSchema,
    grant: idSchema,
    last: z.boolean(),
    events: z.array(eventSchema).max(1500),
    failed: z.boolean().optional(),
  })
  .strict();
type PartialResult = {
  hits: Hit[];
  used: string[];
  count: number;
  calls: number;
  fallback: boolean;
};
const valid = (id: string, d: Device, grant: string) => ({
  id,
  userId: d.userId,
  deviceId: d.id,
  grant,
  expiresAt: { gt: new Date() },
  device: { aiGrant: grant, secretHash: d.secretHash, expiresAt: { gt: new Date() } },
});

async function classify(
  id: string,
  d: Device,
  grant: string,
  plan: Plan,
  events: Event[],
  state: PartialResult,
  until: number,
) {
  const links = await prisma.mianjingProjectLink.findMany({
    where: {
      userId: d.userId,
      projectRef: { in: events.map((e) => e.project) },
      taskId: { in: plan.tasks.map((t) => t.id) },
    },
  });
  const hints = new Map(
    links.map((l) => [l.projectRef, plan.tasks.findIndex((t) => t.id === l.taskId)]),
  );
  const tasks = plan.tasks.map(({ title, parentTask }) =>
    [parentTask?.title, title].filter(Boolean).join(' / '),
  );
  const input = JSON.stringify({
    tasks,
    events: events.map(({ at, thread, project, label, role, text }, i) => ({
      i,
      at,
      thread: thread.slice(0, 12),
      label,
      role,
      text,
      hint: hints.get(project),
    })),
  });
  if (Buffer.byteLength(input) > 160000) throw new Error();
  let failure = 'failed';
  for (const [index, config] of plan.configs.entries()) {
    const row = await prisma.mianjingAiConfig.findFirst({
      where: { ...config, userId: d.userId, approved: true, enabled: true },
    });
    if (!row) continue;
    if (
      ++state.calls > 24 ||
      !(await jobs.count({ where: { ...valid(id, d, grant), status: 'processing' } }))
    )
      throw stale();
    const remaining = until - Date.now();
    if (remaining < 100) throw new ModelFailure('model_timeout');
    const signal = AbortSignal.timeout(Math.min(remaining, attemptBudgetMs));
    try {
      const output = await complete(
        row,
        instruction,
        input,
        signal,
      );
      const hits = parseHits(events, plan.tasks, output);
      state.hits.push(...hits);
      if (!state.used.includes(row.model)) state.used.push(row.model);
      state.fallback ||= index > 0;
      return;
    } catch (error) {
      if (signal.aborted) failure = 'model_timeout';
      else if (error instanceof AppError) failure = 'provider_error';
      else if (error instanceof Error && 'code' in error) failure = 'connection_error';
      else failure = 'failed';
    }
  }
  throw new ModelFailure(failure);
}

class ModelFailure extends Error {}

export async function upload(id: string, d: Device, body: z.infer<typeof uploadSchema>) {
  const batchDeadline = Date.now() + batchBudgetMs;
  const { ticket, grant, events, last } = body;
  const filter = { ...valid(id, d, grant), ticket, status: { in: ['reading', 'preparing'] } };
  const job = await jobs.findFirst({ where: filter });
  if (!job) throw stale();
  // Only the first accepted batch starts the model budget. Retries cannot extend it.
  const expiresAt = job.result == null ? expiry(modelBudgetMs) : job.expiresAt;
  const started = await jobs.updateMany({
    where: filter, data: { status: 'processing', ticket: null, expiresAt },
  });
  if (!started.count) throw stale();
  const plan = job.snapshot as Plan;
  const state = (job.result as PartialResult | null) ?? {
    hits: [],
    used: [],
    count: 0,
    calls: 0,
    fallback: false,
  };
  const where = { ...valid(id, d, grant), status: 'processing' };
  try {
    if (
      body.failed ||
      ++state.count > 16 ||
      state.hits.length + events.length > 4000 ||
      events.some((e) => !plan.spans.some(([l, r]) => e.at >= l && e.at < r))
    )
      throw new Error();
    if (events.some((e) => e.role === 'user'))
      await classify(id, d, grant, plan, events, state, Math.min(batchDeadline, +expiresAt));
    if (!last) {
      const next = randomUUID();
      if (
        !(
          await jobs.updateMany({ where, data: { status: 'reading', ticket: next, result: state } })
        ).count
      )
        throw stale();
      return { ticket: next };
    }
    const result = {
      ...summarize(state.hits, plan.spans),
      used: state.used,
      fallback: state.fallback,
      legacy: plan.legacy,
      draftVersion: plan.draftVersion,
    };
    if (
      !(
        await jobs.updateMany({
          where,
          data: { status: 'done', result, expiresAt: expiry(300000) },
        })
      ).count
    )
      throw stale();
  } catch (e) {
    const status = body.failed
      ? 'incompatible'
      : e instanceof ModelFailure ? e.message
      : e instanceof AppError && e.statusCode === 422
        ? 'empty'
        : 'failed';
    await jobs.updateMany({ where, data: { status, result: {}, expiresAt: expiry(60000) } });
  }
  return {};
}
