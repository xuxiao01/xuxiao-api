import { describe, it, expect, vi } from 'vitest';
import { activeSpans, summarize, parseHits, type Hit } from './focus-attribution';
import { checkProviderAddresses, configSchema, isPublic, parseModels } from './ai-provider';
const m = 60000;
const hit = (minute: number, task = 'a'): Hit => ({
  at: minute * m,
  thread: task,
  project: task,
  label: task,
  task,
  reading: false,
});
describe('focus attribution', () => {
  it('bridges related reading without double counting and leaves long gaps for proportional sharing', () => {
    const r = summarize([hit(5), hit(15), hit(15), hit(55)], [[0, 60 * m]]);
    expect([r.direct, r.inferred, r.shared]).toEqual([15 * m, 5 * m, 40 * m]);
  });
  it('splits simultaneous projects and excludes pauses and the end boundary', () => {
    const spans = activeSpans(0, 50 * m, 0, 50 * m, [
      [0, 10 * m],
      [25 * m, 50 * m],
    ]);
    const r = summarize([hit(5), hit(5, 'b'), hit(15), hit(50)], spans);
    expect(r.total).toBe(35 * m);
    expect(r.projects.map((p) => Object.values(p.weights)[0])).toEqual([2.5 * m, 2.5 * m]);
  });
  it('rejects absent evidence and invented model classifications', () => {
    expect(() => summarize([], [[0, m]])).toThrow();
    expect(() =>
      parseHits([{ ...hit(1), text: 'a', role: 'user' }], [], '[{"i":0,"task":9,"reading":false}]'),
    ).toThrow();
  });
  it('lists unique valid model IDs without provider metadata', () => {
    const data = [
      { id: 'demo-10', owner: 'private' },
      { id: 'demo-2' },
      { id: ' demo-2 ' },
      { id: 'vendor/model:free' },
      { id: '' },
      { id: 'a'.repeat(129) },
      { id: 0 },
      null,
    ];
    expect(parseModels({ data })).toEqual(['demo-2', 'demo-10', 'vendor/model:free']);
    expect(parseModels({ data: [] })).toEqual([]);
    expect(() => parseModels({ error: 'unsupported' })).toThrow();
  });
  it('only accepts proxy DNS for a local, explicit OpenAI draft probe', () => {
    const baseUrl = 'https://api.openai.com/v1';
    const draft = { baseUrl, key: 'test-only' };
    const ips = ['198.18.0.98'];
    try {
      vi.stubEnv('NODE_ENV', 'development');
      vi.stubEnv('MIANJING_LOCAL_OPENAI_FAKE_IP', '0');
      expect(() => checkProviderAddresses(draft, ips)).toThrow('代理虚拟地址');
      vi.stubEnv('MIANJING_LOCAL_OPENAI_FAKE_IP', '1');
      expect(() => checkProviderAddresses(draft, ips)).not.toThrow();
      expect(() =>
        checkProviderAddresses({ ...draft, baseUrl: 'https://api.openai.com.example.org/v1' }, ips),
      ).toThrow();
      expect(() =>
        checkProviderAddresses({ ...draft, baseUrl: 'https://api.openai.com:8080/v1' }, ips),
      ).toThrow();
      expect(() => checkProviderAddresses(draft, [...ips, '127.0.0.1'])).toThrow();
      expect(() => checkProviderAddresses(draft, ['169.254.169.254'])).toThrow();
      expect(() =>
        checkProviderAddresses(
          { baseUrl, secret: 'stored' } as import('../../generated/client').MianjingAiConfig,
          ips,
        ),
      ).toThrow();
      vi.stubEnv('NODE_ENV', 'production');
      expect(() => checkProviderAddresses(draft, ips)).toThrow();
      expect(isPublic(ips[0])).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('rejects nonpublic and disguised loopback endpoints', () => {
    for (const ip of [
      '127.0.0.1',
      '10.0.0.1',
      '169.254.169.254',
      '192.168.1.2',
      '::1',
      '::ffff:127.0.0.1',
    ])
      expect(isPublic(ip)).toBe(false);
    for (const url of [
      'http://example.com',
      'https://0x7f000001',
      'https://user@host',
      'https://[::1]',
      'https://a.com?key=x',
    ])
      expect(configSchema.shape.baseUrl.safeParse(url).success).toBe(false);
  });
});
