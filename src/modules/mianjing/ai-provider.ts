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

export type ProviderCredential = MianjingAiConfig | { baseUrl: string; key: string };

// Only the opt-in local preview may use the system proxy's virtual addresses
// for the fixed OpenAI API. Keep stored keys and custom destinations public-only.
export function checkProviderAddresses(c: ProviderCredential, addresses: string[]) {
  const localOpenAI =
    process.env.NODE_ENV === 'development' &&
    process.env.MIANJING_LOCAL_OPENAI_FAKE_IP === '1' &&
    'key' in c &&
    c.baseUrl === 'https://api.openai.com/v1';
  if (!addresses.length) throw new AppError(502, '服务商域名没有可用的 IPv4 地址');
  for (const address of addresses) {
    if (isPublic(address)) continue;
    if (/^198\.1[89]\./.test(address)) {
      if (localOpenAI) continue;
      throw new AppError(502, '域名解析到了代理虚拟地址，请检查代理的 DNS 设置');
    }
    throw new AppError(502, '服务商地址未解析到公网 IPv4，已停止请求');
  }
}

function providerError(status: number | undefined, listing: boolean) {
  let message = listing
    ? '获取模型失败，请检查服务地址或手动填写模型 ID'
    : '测试失败，请检查模型和服务地址';
  if (status === 401) message = '服务商拒绝了 API Key，请检查密钥';
  if (status === 403) message = '服务商拒绝访问，请检查账号权限及可用区域';
  if (status === 404 || status === 405)
    message = listing
      ? '服务商未提供模型列表，请检查地址或手动填写模型 ID'
      : '未找到模型或对话接口，请检查模型和服务地址';
  if (status === 429) message = '服务商限流或额度不足，请检查额度或稍后重试';
  if (!listing && status === 400) message = '请检查所选模型是否支持 Chat Completions';
  return new AppError(502, message);
}

// Use the same address checks and pinned TLS connection for discovery and chat.
function providerRequest(c: ProviderCredential, signal: AbortSignal): Promise<string[]>;
function providerRequest(c: ProviderCredential, signal: AbortSignal, body: string): Promise<string>;
async function providerRequest(c: ProviderCredential, signal: AbortSignal, body?: string) {
  const listing = body === undefined;
  const url = new URL(c.baseUrl + (listing ? '/models' : '/chat/completions'));
  const ips = await Promise.race([
    lookup(url.hostname, { all: true, family: 4 }),
    new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(new Error()), { once: true }),
    ),
  ]);
  checkProviderAddresses(
    c,
    ips.map((v) => v.address),
  );
  signal.throwIfAborted();
  const key = 'key' in c ? c.key : reveal(c);
  const response = await new Promise<string>((resolve, reject) => {
    const req = request(
      url,
      {
        method: listing ? 'GET' : 'POST',
        agent: false,
        rejectUnauthorized: true,
        family: 4,
        signal,
        lookup: (_host, _options, cb) => cb(null, ips[0].address, 4),
        headers: {
          Authorization: 'Bearer ' + key,
          Accept: 'application/json',
          ...(!listing && { 'Content-Type': 'application/json' }),
        },
      },
      (res) => {
        if (res.statusCode !== 200 || res.socket.remoteAddress !== ips[0].address) {
          res.destroy();
          const raw = res.headers['retry-after'];
          const retryAfter =
            raw && /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw || '') - Date.now();
          reject(
            Object.assign(providerError(res.statusCode, listing), {
              providerStatus: res.statusCode,
              retryAfter: Number.isFinite(retryAfter) ? Math.max(0, retryAfter) : 0,
            }),
          );
          return;
        }
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
          if (data.length > (listing ? 2000000 : 256000)) res.destroy(new Error());
        });
        res.on('error', reject);
        res.on('end', () => resolve(data));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
  const parsed: unknown = JSON.parse(response);
  if (listing) return parseModels(parsed).filter((id) => !id.includes(key));
  return z
    .string()
    .min(1)
    .parse(
      (parsed as { choices?: { message?: { content?: unknown } }[] })?.choices?.[0]?.message
        ?.content,
    );
}

export function parseModels(payload: unknown): string[] {
  const { data } = z.object({ data: z.array(z.unknown()) }).parse(payload);
  const ids = new Set<string>();
  const collator = new Intl.Collator('en', { numeric: true });
  for (const item of data) {
    const result = configSchema.shape.model.safeParse((item as { id?: unknown } | null)?.id);
    if (result.success && !/[\x00-\x1f\x7f]/.test(result.data)) ids.add(result.data);
  }
  return Array.from(ids).sort(collator.compare);
}

export async function listModels(c: ProviderCredential, signal: AbortSignal) {
  return providerRequest(c, signal);
}

export async function complete(
  c: ProviderCredential & { model: string },
  system: string,
  input: string,
  signal: AbortSignal,
) {
  return providerRequest(
    c,
    signal,
    JSON.stringify({
      model: c.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: input },
      ],
    }),
  );
}
