import { isAttributionEnabled } from './attribution-feature';
import type {
  MianjingFocusRecord,
  MianjingFocusTask,
  Prisma,
} from '../../generated/client';
import { prisma } from '../../lib/prisma';
import { AppError } from '../../utils/app-error';
import type {
  FocusInput,
  NotebookInput,
  NotebookPatch,
  ProblemInput,
  ProblemPatch,
  ProgressInput,
  TaskPatch,
} from './personal.schema';

export function write<T>(userId: number, change: (tx: Prisma.TransactionClient) => Promise<T>) {
  return prisma.$transaction(async (tx) => {
    // Order allocation and linked writes for this account share one transaction lock.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(19787, ${userId}::int)::text AS locked`;
    return change(tx);
  });
}

function requireRow<T>(row: T | null, message: string): T {
  if (!row) throw new AppError(404, message);
  return row;
}

const notebookSummary = {
  id: true,
  name: true,
  cover: true,
  createdAt: true,
  _count: { select: { problems: true } },
} satisfies Prisma.MianjingNotebookSelect;

function summary({
  _count,
  ...notebook
}: Prisma.MianjingNotebookGetPayload<{ select: typeof notebookSummary }>) {
  return { ...notebook, problemCount: _count.problems };
}

const problemInclude = {
  tags: { select: { typeId: true }, orderBy: { position: 'asc' } },
} satisfies Prisma.MianjingNotebookProblemInclude;

function problemView({
  id,
  title,
  url,
  leetcodeNumber,
  typeId,
  tags,
  practiceCount,
  mastery,
}: Prisma.MianjingNotebookProblemGetPayload<{ include: typeof problemInclude }>) {
  const typeIds = tags.length ? tags.map((tag) => tag.typeId) : typeId ? [typeId] : [];
  return {
    id,
    title,
    url,
    leetcodeNumber,
    typeIds,
    typeId: typeIds[0] ?? null,
    practiceCount: Number(practiceCount),
    mastery,
  };
}

export async function listNotebooks(userId: number) {
  const rows = await prisma.mianjingNotebook.findMany({
    where: { userId },
    select: notebookSummary,
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
  });
  return rows.map(summary);
}

export async function getNotebook(userId: number, id: string) {
  const row = requireRow(
    await prisma.mianjingNotebook.findUnique({
      where: { id, userId },
      select: { ...notebookSummary, problems: { include: problemInclude, orderBy: { position: 'asc' } } },
    }),
    '做题本不存在',
  );
  const { problems, ...notebook } = row;
  return { ...summary(notebook), problems: problems.map(problemView) };
}

export async function createNotebook(userId: number, input: NotebookInput) {
  return summary(
    await prisma.mianjingNotebook.create({
      data: { userId, ...input },
      select: notebookSummary,
    }),
  );
}

export async function updateNotebook(userId: number, id: string, input: NotebookPatch) {
  return write(userId, async (tx) => {
    requireRow(
      await tx.mianjingNotebook.findUnique({ where: { id, userId }, select: { id: true } }),
      '做题本不存在',
    );
    return summary(
      await tx.mianjingNotebook.update({
        where: { id, userId },
        data: input,
        select: notebookSummary,
      }),
    );
  });
}

export async function deleteNotebook(userId: number, id: string) {
  return write(userId, async (tx) => {
    const { count } = await tx.mianjingNotebook.deleteMany({ where: { id, userId } });
    if (!count) throw new AppError(404, '做题本不存在');
  });
}

const typeView = {
  id: true,
  name: true,
  _count: { select: { tags: true } },
} satisfies Prisma.MianjingNotebookTypeSelect;
function typeSummary({
  id,
  name,
  _count,
}: Prisma.MianjingNotebookTypeGetPayload<{ select: typeof typeView }>) {
  return { id, name, problemCount: _count.tags };
}

export async function listTypes(userId: number) {
  const rows = await prisma.mianjingNotebookType.findMany({
    where: { userId },
    select: typeView,
    orderBy: { position: 'asc' },
  });
  return rows.map(typeSummary);
}

async function checkTypeName(
  tx: Prisma.TransactionClient,
  userId: number,
  name: string,
  id?: string,
) {
  const [result] = await tx.$queryRaw<Array<{ duplicate: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM mianjing_notebook_types
      WHERE user_id = ${userId} AND lower(name) = lower(${name})
        AND id IS DISTINCT FROM ${id ?? null}::uuid
    ) AS duplicate
  `;
  if (result?.duplicate) throw new AppError(409, '题目类型名称已存在');
}

export async function createType(userId: number, name: string) {
  return write(userId, async (tx) => {
    await checkTypeName(tx, userId, name);
    const { _max } = await tx.mianjingNotebookType.aggregate({
      where: { userId },
      _max: { position: true },
    });
    return typeSummary(
      await tx.mianjingNotebookType.create({
        data: { userId, name, position: (_max.position ?? 0) + 1 },
        select: typeView,
      }),
    );
  });
}

export async function updateType(userId: number, id: string, name: string) {
  return write(userId, async (tx) => {
    requireRow(
      await tx.mianjingNotebookType.findUnique({ where: { id, userId }, select: { id: true } }),
      '题目类型不存在',
    );
    await checkTypeName(tx, userId, name, id);
    return typeSummary(
      await tx.mianjingNotebookType.update({
        where: { id, userId },
        data: { name },
        select: typeView,
      }),
    );
  });
}

export async function deleteType(userId: number, id: string) {
  return write(userId, async (tx) => {
    // Keep the first remaining tag visible to older clients.
    await tx.$executeRaw`
      UPDATE mianjing_notebook_problems p
      SET type_id = (
        SELECT t.type_id FROM mianjing_notebook_problem_types t
        WHERE t.problem_id = p.id AND t.type_id <> ${id}::uuid ORDER BY t.position LIMIT 1
      )
      FROM mianjing_notebooks n
      WHERE p.notebook_id = n.id AND n.user_id = ${userId} AND p.type_id = ${id}::uuid
    `;
    const { count } = await tx.mianjingNotebookType.deleteMany({ where: { id, userId } });
    if (!count) throw new AppError(404, '题目类型不存在');
  });
}

async function problemTags(tx: Prisma.TransactionClient, userId: number, ids: string[]) {
  if (ids.length) {
    const count = await tx.mianjingNotebookType.count({ where: { userId, id: { in: ids } } });
    if (count !== ids.length) throw new AppError(404, '题目类型不存在，请重新选择');
  }
  return ids.map((typeId, index) => ({ typeId, position: index + 1 }));
}

export async function addProblem(userId: number, notebookId: string, input: ProblemInput) {
  return write(userId, async (tx) => {
    requireRow(
      await tx.mianjingNotebook.findUnique({
        where: { id: notebookId, userId },
        select: { id: true },
      }),
      '做题本不存在',
    );
    const { typeIds, ...fields } = input;
    const tags = await problemTags(tx, userId, typeIds);
    const { _max } = await tx.mianjingNotebookProblem.aggregate({
      where: { notebookId },
      _max: { position: true },
    });
    return problemView(
      await tx.mianjingNotebookProblem.create({
        data: {
          notebookId,
          ...fields,
          position: (_max.position ?? 0) + 1,
          typeId: typeIds[0] ?? null,
          tags: { create: tags },
        },
        include: problemInclude,
      }),
    );
  });
}

export async function updateProblem(
  userId: number,
  notebookId: string,
  id: string,
  input: ProblemPatch,
) {
  return write(userId, async (tx) => {
    const where = { id, notebookId, notebook: { userId } };
    requireRow(
      await tx.mianjingNotebookProblem.findUnique({ where, select: { id: true } }),
      '题目不存在',
    );
    const { typeIds, leetcodeNumber } = input;
    const data: Prisma.MianjingNotebookProblemUncheckedUpdateInput = { leetcodeNumber };
    if (typeIds !== undefined) {
      const tags = await problemTags(tx, userId, typeIds);
      await tx.mianjingNotebookProblemType.deleteMany({ where: { problemId: id } });
      data.tags = { create: tags };
      data.typeId = typeIds[0] ?? null;
    }
    return problemView(
      await tx.mianjingNotebookProblem.update({ where, data, include: problemInclude }),
    );
  });
}

export async function updateProgress(
  userId: number,
  notebookId: string,
  id: string,
  input: ProgressInput,
) {
  return write(userId, async (tx) => {
    const where = { id, notebookId, notebook: { userId } };
    const previous = requireRow(
      await tx.mianjingNotebookProblem.findUnique({ where }),
      '题目不存在',
    );
    if (input.kind === 'increment' && previous.practiceCount >= BigInt(Number.MAX_SAFE_INTEGER))
      throw new AppError(409, '刷题次数已达到上限');
    const data =
      input.kind === 'increment'
        ? { practiceCount: { increment: 1n } }
        : input.kind === 'count'
          ? { practiceCount: BigInt(input.count) }
          : { mastery: input.mastery };
    return problemView(await tx.mianjingNotebookProblem.update({ where, data, include: problemInclude }));
  });
}

function taskView({ id, attributionNote, title, parentId, createdAt, completedAt }: MianjingFocusTask) {
  return {
    id,
    title,
    parentId,
    ...(isAttributionEnabled() && attributionNote && { attributionNote }),
    createdAt: createdAt.getTime(),
    completedAt: completedAt?.getTime() ?? null,
  };
}

export async function listTasks(userId: number) {
  const rows = await prisma.mianjingFocusTask.findMany({
    where: { userId },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
  });
  return rows.map(taskView);
}

export async function createTask(
  userId: number,
  { title, parentId, attributionNote }: { title: string; parentId?: string; attributionNote?: string },
) {
  return write(userId, async (tx) => {
    if (parentId) {
      const parent = requireRow(
        await tx.mianjingFocusTask.findUnique({ where: { id: parentId, userId } }),
        '父任务不存在',
      );
      if (parent.parentId) throw new AppError(409, '任务最多支持两层');
      if (parent.completedAt) throw new AppError(409, '请先恢复父任务');
    }
    return taskView(await tx.mianjingFocusTask.create({
      data: { userId, title, parentId, attributionNote: isAttributionEnabled() ? attributionNote : undefined },
    }));
  });
}

async function requireIdleTask(tx: Prisma.TransactionClient, userId: number, id: string) {
  const state = await tx.mianjingFocusSession.findUnique({
    where: { userId }, select: { roundId: true, taskSnapshot: true },
  });
  if (!state?.roundId) return;
  const snapshot = state.taskSnapshot as { items: { id: string; parentTask?: { id: string } }[]; parentTask?: { id: string } };
  if (snapshot.parentTask?.id === id || snapshot.items.some((task) => task.id === id || task.parentTask?.id === id))
    throw new AppError(409, '本轮专注结束后再修改该任务');
}

export async function updateTask(userId: number, id: string, input: TaskPatch) {
  return write(userId, async (tx) => {
    const where = { id, userId };
    const task = requireRow(await tx.mianjingFocusTask.findUnique({ where }), '任务不存在');
    await requireIdleTask(tx, userId, id);
    if (input.completed === true && !task.completedAt) {
      const unfinished = await tx.mianjingFocusTask.findFirst({
        where: { parentId: id, completedAt: null },
        select: { id: true },
      });
      if (unfinished) throw new AppError(409, '请先完成全部子任务');
    }
    if (input.completed === false && task.parentId && task.completedAt) {
      const parent = await tx.mianjingFocusTask.findUnique({ where: { id: task.parentId } });
      if (parent?.completedAt) throw new AppError(409, '请先恢复父任务');
    }
    const data = {
      title: input.title ?? task.title,
      attributionNote: isAttributionEnabled() ? input.attributionNote : undefined,
      completedAt:
        input.completed === undefined
          ? task.completedAt
          : input.completed
            ? (task.completedAt ?? new Date())
            : null,
    };
    return taskView(await tx.mianjingFocusTask.update({ where, data }));
  });
}

export async function deleteTask(userId: number, id: string) {
  return write(userId, async (tx) => {
    requireRow(await tx.mianjingFocusTask.findUnique({ where: { id, userId } }), '任务不存在');
    await requireIdleTask(tx, userId, id);
    const child = await tx.mianjingFocusTask.findFirst({
      where: { parentId: id },
      select: { id: true },
    });
    if (child) throw new AppError(409, '请先删除子任务');
    const { count } = await tx.mianjingFocusTask.deleteMany({ where: { id, userId } });
    if (!count) throw new AppError(404, '任务不存在');
  });
}

export function rewardCode(input: Pick<FocusInput, 'status' | 'elapsedMs'>) {
  if (input.status === 'ended-early') return 'none';
  const minutes = Math.floor(input.elapsedMs / 60_000);
  if (minutes < 25) return 'half_regular';
  if (minutes === 25) return 'regular';
  return minutes <= 45 ? 'silver' : 'gold';
}

export function recordView(record: MianjingFocusRecord) {
  const {
    id,
    taskId,
    taskTitle,
    allocations,
    parentTask,
    startedAt,
    endedAt,
    elapsedMs,
    mode,
    rewardCode,
  } = record;
  const reward =
    rewardCode === 'none'
      ? null
      : rewardCode === 'half_regular'
        ? { grade: 'regular', count: 0.5 }
        : { grade: rewardCode, count: 1 };
  return {
    id,
    mode,
    openedAt: startedAt.getTime(),
    endedAt: endedAt.getTime(),
    ...(record.corrected && { corrected: true }),
    elapsedMs: Number(elapsedMs),
    status: reward ? 'completed' : 'ended-early',
    reward,
    ...(taskTitle !== null && { task: { id: taskId, title: taskTitle } }),
    ...(allocations !== null && { allocations }),
    ...(parentTask !== null && { parentTask }),
  };
}

type HistoryReader = Pick<Prisma.TransactionClient, 'mianjingFocusHistoryVersion'>;

export async function recordsRevision(db: HistoryReader, userId: number) {
  const row = await db.mianjingFocusHistoryVersion.findUnique({ where: { userId } });
  return String(row?.revision ?? 0);
}

export function historySnapshot(userId: number) {
  // A racing save must never give an older list a newer revision.
  return prisma.$transaction(async (tx) => ({
    recordsRevision: await recordsRevision(tx, userId),
    records: await listRecords(userId, tx),
  }), { isolationLevel: 'RepeatableRead' });
}

export async function listRecords(userId: number, db: Pick<Prisma.TransactionClient, 'mianjingFocusRecord'> = prisma) {
  const rows = await db.mianjingFocusRecord.findMany({
    where: { userId, deletedAt: null },
    orderBy: [{ endedAt: 'desc' }, { id: 'asc' }],
  });
  return rows.map(recordView);
}

function usableRecord(record: MianjingFocusRecord | null, userId: number) {
  if (!record || record.userId !== userId) throw new AppError(404, '专注记录不存在');
  if (record.deletedAt) throw new AppError(410, '本轮专注记录已删除');
  return recordView(record);
}

export async function saveRecord(userId: number, id: string, input: FocusInput) {
  return write(userId, async (tx) => {
    const existing = await tx.mianjingFocusRecord.findUnique({ where: { id } });
    if (existing) return { created: false, record: usableRecord(existing, userId) };
    if (await tx.mianjingFocusSession.findUnique({ where: { userId }, select: { userId: true } }))
      throw new AppError(409, '账号已启用同步计时，请刷新页面');

    const taskIds = input.task ? [input.task.id] : (input.allocations ?? []).map(({ id }) => id);
    const ids = input.parentTask ? [...taskIds, input.parentTask.id] : taskIds;
    const rows = ids.length
      ? await tx.mianjingFocusTask.findMany({
          where: { id: { in: ids } },
          select: {
            id: true,
            userId: true,
            parentId: true,
            parent: { select: { id: true, title: true } },
          },
        })
      : [];
    if (rows.some((row) => row.userId !== userId)) throw new AppError(404, '任务不存在');
    const byId = new Map(rows.map((row) => [row.id, row]));
    const selected = rows.filter(({ id }) => id !== input.parentTask?.id);
    let parentTask = input.parentTask;
    if (parentTask) {
      const parentId = parentTask.id;
      if (byId.get(parentId)?.parentId || selected.some((row) => row.parentId !== parentId)) {
        throw new AppError(409, '子任务与父任务不匹配');
      }
    } else {
      // Clients with an older open page can still save a live child's attribution.
      const parent = selected[0]?.parent;
      if (
        parent &&
        selected.length === taskIds.length &&
        selected.every((row) => row.parentId === parent.id)
      ) {
        parentTask = parent;
      }
    }
    const { count } = await tx.mianjingFocusRecord.createMany({
      skipDuplicates: true,
      data: {
        id,
        userId,
        taskId: input.task && byId.has(input.task.id) ? input.task.id : null,
        taskTitle: input.task?.title ?? null,
        ...(input.allocations && { allocations: input.allocations }),
        ...(parentTask && { parentTask }),
        startedAt: new Date(input.openedAt),
        endedAt: new Date(input.endedAt),
        elapsedMs: BigInt(input.elapsedMs),
        mode: input.mode,
        rewardCode: rewardCode(input),
      },
    });
    const saved = await tx.mianjingFocusRecord.findUnique({ where: { id } });
    return { created: count === 1, record: usableRecord(saved, userId) };
  });
}

export async function deleteRecord(userId: number, id: string) {
  return write(userId, async (tx) => {
    const where = { id, userId };
    const record = requireRow(
      await tx.mianjingFocusRecord.findUnique({ where, select: { deletedAt: true } }),
      '专注记录不存在',
    );
    if (!record.deletedAt)
      await tx.mianjingFocusRecord.update({ where, data: { deletedAt: new Date() } });
  });
}
