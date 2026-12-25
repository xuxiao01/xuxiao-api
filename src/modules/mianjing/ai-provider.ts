import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import ipaddr from 'ipaddr.js';
import { z } from 'zod';
import { mianjingConfig } from './mianjing.config';
import { AppError } from '../../utils/app-error';
import type { MianjingAiConfig } from '../../generated/client';

export const configSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    baseUrl: z
      .string()
      .trim()
      .max(512)
      .transform((s) => s.replace(/\/+$/, ''))
      .refine((s) => {
        try {
          const u = new URL(s);
          return (
            u.protocol === 'https:' &&
            !u.username &&
            !u.password &&
            !/[?#\\\s]/.test(s) &&
            !u.hostname.startsWith('[') &&
            !/^(localhost|.*\.local)\.?$/i.test(u.hostname) &&
            (!ipaddr.isValid(u.hostname) || isPublic(u.hostname))
          );
        } catch {
          return false;
        }
      }, '请填写公网 HTTPS Base URL，不含凭据、查询或片段'),
    model: z.string().trim().min(1).max(128),
    key: z
      .string()
      .trim()
      .min(8)
      .max(2048)
      .regex(/^[!-~]+$/)
      .optional(),
    approved: z.boolean(),
    enabled: z.boolean(),
  })
  .strict();

export const publicConfig = {
  id: true,
  name: true,
  baseUrl: true,
  model: true,
  enabled: true,
  approved: true,
  priority: true,
  last4: true,
  version: true,
} as const;

function master() {
  const value = Buffer.from(mianjingConfig.MIANJING_AI_MASTER_KEY ?? '', 'base64');
  if (value.length !== 32) throw new AppError(503, '服务端尚未配置 AI 加密密钥');
  return value;
}

type Owner = Pick<MianjingAiConfig, 'userId' | 'id' | 'baseUrl'>;
const binding = (c: Owner) => Buffer.from(JSON.stringify([c.userId, c.id, c.baseUrl]));
export function seal(key: string, owner: Owner) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', master(), nonce);
  cipher.setAAD(binding(owner));
  const data = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()]);
  return {
    secret: 'v1.' + Buffer.concat([nonce, cipher.getAuthTag(), data]).toString('base64'),
    last4: key.slice(-4),
  };
}
function reveal(c: MianjingAiConfig) {
  if (!c.secret.startsWith('v1.')) throw new Error();
  const data = Buffer.from(c.secret.slice(3), 'base64');
  const cipher = createDecipheriv('aes-256-gcm', master(), data.subarray(0, 12));
  cipher.setAAD(binding(c));
  cipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString();
}

export function isPublic(ip: string) {
  const addr = ipaddr.parse(ip);
  return (
    addr.kind() === 'ipv4' &&
    addr.range() === 'unicast' &&
    !/^(?:0\.|192\.0\.0\.|192\.88\.99\.|198\.1[89]\.|168\.63\.129\.16$)/.test(ip)
  );
}

// Pin the checked IP for this connection. Keep the URL host for TLS verification and Host.
export async function complete(
  c: MianjingAiConfig,
  system: string,
  input: string,
  signal: AbortSignal,
) {
  const url = new URL(c.baseUrl + '/chat/completions');
  const ips = await Promise.race([
    lookup(url.hostname, { all: true, family: 4 }),
    new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(new Error()), { once: true }),
    ),
  ]);
  if (!ips.length || !ips.every((v) => isPublic(v.address))) throw new Error();
  signal.throwIfAborted();
  const body = JSON.stringify({
    model: c.model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: input },
    ],
  });
  const response = await new Promise<string>((resolve, reject) => {
    const req = request(
      url,
      {
        method: 'POST',
        agent: false,
        family: 4,
        signal,
        lookup: (_host, _options, cb) => cb(null, ips[0].address, 4),
        headers: { Authorization: 'Bearer ' + reveal(c), 'Content-Type': 'application/json' },
      },
      (res) => {
        if (res.statusCode !== 200 || res.socket.remoteAddress !== ips[0].address) {
          res.destroy();
          reject(new Error());
          return;
        }
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
          if (data.length > 256000) res.destroy(new Error());
        });
        res.on('error', reject);
        res.on('end', () => resolve(data));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
  return z.string().min(1).parse(JSON.parse(response)?.choices?.[0]?.message?.content);
}
