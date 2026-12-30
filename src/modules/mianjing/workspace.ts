import { isAttributionEnabled } from './attribution-feature';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../utils/app-error';
import { prisma } from '../../lib/prisma';
import { idSchema } from './mianjing.schema';

// Only transient device presence and commands. A restart must never enable indexing.
const command = z.enum(['initialize', 'add', 'pause', 'resume', 'rebuild', 'clear']);
const count = z.number().int().nonnegative().safe();
const report = z.object({
  grant: idSchema,
  ack: idSchema.optional(),
  state: z.enum(['off', 'building', 'ready', 'paused', 'error']),
  threads: count, messages: count, roots: count, projects: count,
  bytes: count, since: count, updated: count,
}).strict();
type Device = { id: string; userId: number; aiGrant: string | null };
type Entry = {
  grant: string;
  userId: number;
  seen: number;
  summary: Omit<z.infer<typeof report>, 'grant' | 'ack'>;
  pending?: { id: string; action: z.infer<typeof command>; expires: number };
};
const live = new Map<string, Entry>();
if (isAttributionEnabled()) {
  const cleanup = setInterval(() => {
    for (const [id, item] of live) if (Date.now() - item.seen > 60000) live.delete(id);
  }, 60000);
  cleanup.unref();
}

function active(d: Device) {
  const item = live.get(d.id);
  if (!item || item.userId !== d.userId || item.grant !== d.aiGrant || Date.now() - item.seen > 25000)
    return;
  if (item.pending && item.pending.expires <= Date.now()) delete item.pending;
  return item;
}

export function workspaceStatus(d: Device) {
  const item = active(d);
  return item && { ...item.summary, pending: item.pending?.action };
}
export function workspaceCommand(d: Device) {
  return active(d)?.pending;
}
export function heartbeat(d: Device, input: unknown) {
  const { grant, ack, ...summary } = report.parse(input);
  if (grant !== d.aiGrant) throw new AppError(403, '归因授权已失效');
  const pending = workspaceCommand(d);
  live.set(d.id, { grant, userId: d.userId, summary, seen: Date.now(),
    pending: pending?.id === ack ? undefined : pending });
}

export async function queueWorkspace(userId: number, id: string, input: unknown) {
  const { action } = z.object({ action: command }).strict().parse(input);
  const device = await prisma.mianjingFocusDevice.findFirst({
    where: { id, userId, expiresAt: { gt: new Date() }, pkceChallenge: null },
    select: { id: true, userId: true, aiGrant: true },
  });
  const entry = device && active(device);
  if (!entry) throw new AppError(409, '请在这台 Mac 上打开新版客户端并授权归因');
  if (entry.pending) throw new AppError(409, '请先在 Mac 上完成上一次操作');
  entry.pending = { id: randomUUID(), action, expires: Date.now() + 20000 };
}
