import { createHmac } from 'node:crypto';
import { mianjingConfig } from './mianjing.config';

// Allow saving a reviewed draft after the short-lived evidence job has expired.
export function threadReceipt(userId: number, roundId: string, thread: string) {
  const key = mianjingConfig.MIANJING_AI_MASTER_KEY;
  if (!key) throw new Error('AI unavailable');
  return createHmac('sha256', key)
    .update(JSON.stringify(['focus-thread-v2', userId, roundId, thread]))
    .digest('hex');
}
