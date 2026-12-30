import { isAttributionEnabled } from './attribution-feature';
import type { ApiModule } from '../module';
import { fail } from '../../utils/response';
import { health } from './mianjing.health';
import { guest } from './mianjing.controller';
import { mianjingBodyError, authenticateMianjing } from './mianjing.middleware';
import routes from './mianjing.routes';
import focusRoutes from './focus-session.routes';

export const mianjingModule: ApiModule = {
  register(app) {
    app.get('/api/mianjing/health', health);
    app.post('/api/mianjing/auth/guest', guest);
    // Cover both device and web requests, including stale clients, before dispatch.
    app.use([
      '/api/mianjing/focus-attributions',
      '/api/mianjing/focus-project-links',
      '/api/mianjing/focus-devices/:id/workspace',
      '/api/mianjing/focus-devices/:id/attribution',
    ], (_req, res, next) => {
      if (isAttributionEnabled()) return next();
      res.set('Cache-Control', 'no-store').status(410).json(fail('AI 归因已停用，请刷新页面后手动分配'));
    });
    app.use('/api/mianjing', focusRoutes);
    app.use('/api/mianjing', authenticateMianjing, routes);
    app.use('/api/mianjing', mianjingBodyError);
  },
};
