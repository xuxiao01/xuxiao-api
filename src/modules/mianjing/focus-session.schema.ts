import { z } from 'zod';
import { idSchema } from './mianjing.schema';

const revision = z.number().int().min(0);
const change = { revision };
export const sessionAction = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('configure'),
    ...change,
    mode: z.enum(['count-up', 'countdown']).optional(),
    minutes: z.number().int().min(1).max(1_000_000).optional(),
    selectionMode: z.enum(['single', 'multi']).optional(),
    selectedParentIds: z.array(idSchema).max(1000).optional(),
    multiExcludedSubtaskIds: z.array(idSchema).max(1000).optional(),
    selectedTaskId: idSchema.nullable().optional(),
    excludedSubtaskIds: z.array(idSchema).max(1_000).optional(),
  }).strict(),
  z.object({ action: z.literal('start'), ...change }).strict(),
  z.object({ action: z.literal('pause'), ...change, roundId: idSchema }).strict(),
  z.object({ action: z.literal('resume'), ...change, roundId: idSchema }).strict(),
  z.object({ action: z.literal('finish'), ...change, roundId: idSchema }).strict(),
  z.object({ action: z.literal('discard'), ...change, roundId: idSchema }).strict(),
  z.object({
    action: z.literal('save'),
    fromMs: z.number().int().positive().optional(),
    toMs: z.number().int().positive().optional(),
    ...change,
    roundId: idSchema,
    elapsedMs: z.number().int().min(1000).max(Number.MAX_SAFE_INTEGER),
    crossGroup: z.literal(true).optional(),
    corrections: z.array(z.object({
      taskId: idSchema,
      thread: z.string().regex(/^[a-f0-9]{64}$/),
      receipt: z.string().regex(/^[a-f0-9]{64}$/),
    }).strict()).max(100).optional(),
    additionalTaskIds: z.array(idSchema).min(1).max(999).optional(),
    taskShares: z.array(z.object({
      id: idSchema, percent: z.number().int().min(0).max(100),
    }).strict()).min(2).max(1000).optional(),
    shares: z.array(z.number().int().min(0).max(100)).min(2).max(1_000).optional(),
  }).strict(),
]);
export type SessionAction = z.output<typeof sessionAction>;
