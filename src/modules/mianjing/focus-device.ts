import { isAttributionEnabled } from './attribution-feature';
import { workspaceStatus } from './workspace';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { AppError } from '../../utils/app-error';
import { isMianjingAdmin } from './mianjing.config';
import { authenticateMianjing, requireAdmin } from './mianjing.middleware';
import { write } from './personal.service';

const fiveMinutes = 5 * 60_000;
const thirtyDays = 30 * 24 * 60 * 60_000;
const hash = (value: string) => createHash('sha256').update(value, 'ascii').digest('base64url');
const randomSecret = () => randomBytes(32).toString('base64url');
const challenge = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const authorizeInput = z.object({ challenge }).strict();
export const exchangeInput = z.object({ verifier: challenge }).strict();
const invalid = () => new AppError(401, 'Mac 授权无效或已过期');

export async function authorizeDevice(userId: number, pkceChallenge: string) {
  await write(userId, async (tx) => {
    await tx.mianjingFocusDevice.deleteMany({ where: { userId, expiresAt: { lte: new Date() } } });
    await tx.mianjingFocusDevice.upsert({
      where: { pkceChallenge },
      update: {},
      create: { id: randomUUID(), userId, secretHash: hash(randomSecret()), pkceChallenge,
        expiresAt: new Date(Date.now() + fiveMinutes) },
    });
  });
}

const unavailable = () => new AppError(404, 'Mac 授权尚未确认或已过期');

export async function exchangeDevice(verifier: string) {
  const pkceChallenge = hash(verifier);
  const authorization = await prisma.mianjingFocusDevice.findUnique({ where: { pkceChallenge } });
  if (!authorization || !isMianjingAdmin(authorization.userId)) throw unavailable();
  const token = 'mjf_' + randomSecret();
  const expiresAt = new Date(Date.now() + thirtyDays);
  await write(authorization.userId, async (tx) => {
    const { count } = await tx.mianjingFocusDevice.updateMany({
      where: { id: authorization.id, secretHash: authorization.secretHash, expiresAt: { gt: new Date() },
        pkceChallenge: authorization.pkceChallenge },
      data: { secretHash: hash(token), pkceChallenge: null, expiresAt },
    });
    if (count !== 1) throw unavailable();
  });
  return { token, expiresAt: +expiresAt };
}

export const authenticateFocus: RequestHandler = async (req, res, next) => {
  const token = req.headers.authorization?.match(/^Bearer (mjf_[A-Za-z0-9_-]{43})$/)?.[1];
  if (!token) return authenticateMianjing(req, res, (error?: unknown) => {
    if (error) return next(error);
    return requireAdmin(req, res, next);
  });
  try {
    const secretHash = hash(token);
    const device = await prisma.mianjingFocusDevice.findFirst({
      where: { secretHash, pkceChallenge: null, expiresAt: { gt: new Date() } },
      select: { id: true, userId: true, aiGrant: true },
    });
    if (!device || !isMianjingAdmin(device.userId)) throw invalid();
    res.locals.focusDevice = { ...device, secretHash };
    next();
  } catch (error) {
    next(error);
  }
};

export function focusOwner(req: Request, device?: { userId: number }) {
  return device?.userId ?? req.user!.userId;
}

export async function listDevices(userId: number) {
  const devices = await prisma.mianjingFocusDevice.findMany({
    where: { userId, pkceChallenge: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, aiGrant:true, createdAt: true, expiresAt: true },
  });
  return devices.map(({ id, aiGrant, createdAt, expiresAt }) => ({ id, ...(isAttributionEnabled() && aiGrant && { attribution: true, workspace: workspaceStatus({id, userId, aiGrant}) }), createdAt: +createdAt, expiresAt: +expiresAt }));
}

export async function revokeDevice(userId: number, id: string) {
  await write(userId, (tx) => tx.mianjingFocusDevice.deleteMany({ where: { userId, id } }));
}
