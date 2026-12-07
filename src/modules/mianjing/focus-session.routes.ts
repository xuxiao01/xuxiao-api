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
  res.json(success(await focusSession(focusOwner(req, res.locals.focusDevice))));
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

export default routes;
