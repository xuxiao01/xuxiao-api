import { z } from 'zod';
import { idSchema } from './mianjing.schema';

const name = z.string().trim().min(1, '名称不能为空').max(100, '名称最多 100 字');
const cover = z.enum(['saturn', 'mars', 'neptune', 'nebula']);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const mastery = z.enum(['poor', 'fair', 'good']).nullable();
const leetCodeHosts = new Set([
  'leetcode.cn',
  'www.leetcode.cn',
  'leetcode.com',
  'www.leetcode.com',
]);

function normalizeLeetCodeUrl(value: string) {
  if (!/^https:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    if (
      leetCodeHosts.has(url.hostname) &&
      !url.port &&
      !url.username &&
      !url.password &&
      /^\/problems\/[a-z\d-]+(?:\/|$)/i.test(url.pathname)
    )
      return url.href;
  } catch {
    return null;
  }
  return null;
}

export const notebookInput = z.object({ name, cover: cover.default('saturn') }).strict();
export const notebookPatch = z
  .object({ name, cover })
  .strict()
  .partial()
  .refine((value) => value.name !== undefined || value.cover !== undefined, '至少提交一个修改字段');
export const nameInput = z.object({ name }).strict();
const leetcodeNumber = z.number().int().min(1).max(2147483647).nullable();
const typeIds = z
  .array(idSchema)
  .max(3, '最多选择 3 个题目类型')
  .refine((ids) => new Set(ids).size === ids.length, '题目类型不能重复');

export const problemPatch = z
  .object({
    leetcodeNumber: leetcodeNumber.optional(),
    typeIds: typeIds.optional(),
  })
  .strict()
  .refine(
    (value) => value.leetcodeNumber !== undefined || value.typeIds !== undefined,
    '至少提交一个修改字段',
  );

export const problemInput = z
  .object({
    title: name,
    url: z
      .string()
      .trim()
      .transform((value, context) => {
        const url = normalizeLeetCodeUrl(value);
        if (url) return url;
        context.addIssue({ code: 'custom', message: '请输入有效的 HTTPS 力扣题目链接' });
        return z.NEVER;
      }),
    leetcodeNumber: leetcodeNumber.default(null),
    typeIds: typeIds.optional(),
    typeId: idSchema.nullable().optional(),
  })
  .strict()
  .refine(
    (input) =>
      input.typeId === undefined || !input.typeIds || input.typeId === (input.typeIds[0] ?? null),
    '题目类型不一致',
  )
  .transform(({ typeId, typeIds, ...rest }) => ({
    ...rest,
    typeIds: typeIds ?? (typeId ? [typeId] : []),
  }));

export const progressInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('increment') }).strict(),
  z.object({ kind: z.literal('count'), count }).strict(),
  z.object({ kind: z.literal('mastery'), mastery }).strict(),
]);

const attributionNote = z.string().trim().max(300).optional();
export const taskInput = z.object({ attributionNote, title: name, parentId: idSchema.optional() }).strict();
export const taskPatch = z
  .object({ attributionNote, title: name.optional(), completed: z.boolean().optional() })
  .strict()
  .refine(
    (value) => value.attributionNote !== undefined || value.title !== undefined || value.completed !== undefined,
    '至少提交一个修改字段',
  );

const timestamp = z.number().int().min(0).max(8_640_000_000_000_000);
const taskSnapshot = z.object({ id: idSchema, title: name }).strict();
const focusAllocations = z
  .array(taskSnapshot.extend({ percent: z.number().int().min(0).max(100) }))
  .min(2)
  .refine((tasks) => new Set(tasks.map(({ id }) => id)).size === tasks.length, '任务不能重复')
  .refine(
    (tasks) => tasks.reduce((sum, { percent }) => sum + percent, 0) === 100,
    '分配比例合计必须为 100%',
  );
export const focusInput = z
  .object({
    openedAt: timestamp,
    endedAt: timestamp,
    elapsedMs: count.min(1000),
    mode: z.enum(['count-up', 'countdown']),
    status: z.enum(['completed', 'ended-early']),
    task: taskSnapshot.optional(),
    allocations: focusAllocations.optional(),
    parentTask: taskSnapshot.optional(),
  })
  .strict()
  .refine((value) => !value.task || !value.allocations, '任务与多任务分配不能同时提交')
  .refine(
    ({ parentTask, task, allocations }) =>
      !parentTask ||
      (task ? task.id !== parentTask.id : allocations?.every(({ id }) => id !== parentTask.id)),
    '父任务必须关联本轮子任务',
  )
  .refine((value) => value.endedAt >= value.openedAt, '结束时间不能早于开始时间')
  .refine(
    (value) => value.status !== 'ended-early' || value.mode === 'countdown',
    '结束状态与计时模式不符',
  );

export type NotebookInput = z.output<typeof notebookInput>;
export type NotebookPatch = z.output<typeof notebookPatch>;
export type ProblemInput = z.output<typeof problemInput>;
export type ProblemPatch = z.output<typeof problemPatch>;
export type ProgressInput = z.output<typeof progressInput>;
export type TaskPatch = z.output<typeof taskPatch>;
export type FocusInput = z.output<typeof focusInput>;
