import { isAttributionEnabled } from './attribution-feature';
import { present } from './attribution-worker';
import { heartbeat, queueWorkspace, workspaceCommand } from './workspace';
import { randomUUID } from 'node:crypto';
import { prisma } from '../../lib/prisma';
import { claim, grantDevice, upload, uploadSchema } from './attribution-jobs';
import { Router, type IRouter } from 'express';
import { rateLimit } from 'express-rate-limit';
import { AppError } from '../../utils/app-error';
import { success, fail } from '../../utils/response';
import { authenticateMianjing, requireAdmin } from './mianjing.middleware';
import { idSchema } from './mianjing.schema';
import { sessionAction } from './focus-session.schema';
import { applyFocusAction, focusSession } from './focus-session.service';
import {
  authenticateFocus, authorizeDevice, authorizeInput, exchangeDevice, exchangeInput,
  focusOwner, listDevices, revokeDevice,
} from './focus-device';

const routes: IRouter = Router();
const safe = [authenticateMianjing, requireAdmin];
const limits = {
  windowMs: 60_000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: fail('请求过多，请稍后重试'),
};
const authorizeLimit = rateLimit({
  ...limits,
  keyGenerator: (req) => String(req.user!.userId),
});
const exchangeLimit = rateLimit({
  ...limits,
  // This service uses the peer address and does not trust forwarded client addresses.
  validate: { xForwardedForHeader: false },
});

routes.get('/focus-session', authenticateFocus, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const d = res.locals.focusDevice;
  const session = await focusSession(focusOwner(req, d));
  if (!isAttributionEnabled()) {
    // An older Mac erases its index if the grant changes. Echo only its existing
    // marker, without any jobs, workspace capability or indexing commands.
    res.json(success({ ...session, ...(d?.aiGrant && { aiGrant: d.aiGrant }) }));
    return;
  }
  const job = d?.aiGrant && session.pending && await prisma.mianjingAttributionJob.findFirst({
    where: { deviceId: d.id, grant: d.aiGrant, roundId: session.pending.id, revision: session.revision,
      status: { in: ['waiting', 'preparing', 'reading', 'processing'] }, expiresAt: { gt: new Date() } },
    select: { id: true, status: true },
  });
  const webJob = !d && session.pending && await prisma.mianjingAttributionJob.findFirst({
    where: { userId: req.user!.userId, roundId: session.pending.id, revision: session.revision,
      expiresAt: { gt: new Date() } },
  });
  res.json(success({ ...session, ...(!d && { attribution: webJob ? present(webJob,false) : null }), ...(d?.aiGrant && {
    aiGrant: d.aiGrant, aiWaiting: job?.status === 'waiting', aiJobId: job?.id ?? null,
    workspaceVersion: 1, workspaceCommand: workspaceCommand(d),
  }) }));
});

routes.post('/focus-devices/:id/workspace', ...safe, authorizeLimit, async (req, res) => {
  await queueWorkspace(req.user!.userId, idSchema.parse(req.params.id), req.body);
  res.json(success(null));
});

routes.post('/focus-session/actions', authenticateFocus, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const input = sessionAction.parse(req.body);
  const device = res.locals.focusDevice;
  if (device && !['start', 'pause', 'resume'].includes(input.action))
    throw new AppError(403, '请在网页上完成此操作');
  res.json(success(await applyFocusAction(focusOwner(req, device), input, device)));
});

routes.post('/focus-devices/authorize', ...safe, authorizeLimit, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  await authorizeDevice(req.user!.userId, authorizeInput.parse(req.body).challenge);
  res.json(success(null));
});

routes.post('/focus-devices/exchange', exchangeLimit, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { verifier } = exchangeInput.parse(req.body);
  res.json(success(await exchangeDevice(verifier)));
});

routes.get('/focus-devices', ...safe, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(success(await listDevices(req.user!.userId)));
});

routes.delete('/focus-devices/current', authenticateFocus, async (_req, res) => {
  const device = res.locals.focusDevice;
  if (!device) throw new AppError(403, '请使用 Mac 凭据退出此设备');
  await revokeDevice(device.userId, device.id);
  res.json(success(null));
});

routes.delete('/focus-devices/:id', ...safe, async (req, res) => {
  await revokeDevice(req.user!.userId, idSchema.parse(req.params.id));
  res.json(success(null));
});

routes.delete('/focus-devices/:id/attribution', ...safe, async(req,res)=>{
  res.json(success(await grantDevice(req.user!.userId,idSchema.parse(req.params.id),null)));
});

routes.use('/focus-attributions/device',authenticateFocus,(_req,res,next)=>{
  res.set('Cache-Control','no-store');
  if(!res.locals.focusDevice) throw new AppError(403,'仅限已配对的 Mac');
  next();
});
routes.post('/focus-attributions/device/workspace', (req, res) => {
  heartbeat(res.locals.focusDevice, req.body);
  res.json(success({}));
});
routes.post('/focus-attributions/device/grant',async(req,res)=>{
  const d=res.locals.focusDevice;
  res.json(success(await grantDevice(d.userId,d.id,randomUUID())));
});
routes.delete('/focus-attributions/device/grant',async(_req,res)=>{
  const d=res.locals.focusDevice;
  res.json(success(await grantDevice(d.userId,d.id,null)));
});
routes.post('/focus-attributions/device/claim',async(req,res)=>{
  const expectedId = idSchema.optional().parse(req.body.jobId);
  res.json(success(await claim(
    res.locals.focusDevice, idSchema.parse(req.body.grant), req.body.indexed === true, expectedId, req.body.selective === true, req.body.compact === true,
  )));
});
routes.post('/focus-attributions/device/:id/evidence',async(req,res)=>{
  if(Number(req.headers['content-length'])>524288) throw new AppError(413,'对话分块过大');
  const parsed=uploadSchema.safeParse(req.body);
  if(!parsed.success) throw new AppError(400,'不支持的归因数据');
  res.json(success(await upload(idSchema.parse(req.params.id),res.locals.focusDevice,parsed.data)));
});
export default routes;
