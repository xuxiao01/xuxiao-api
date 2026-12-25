import { describe, it, expect } from 'vitest';
import { activeSpans, summarize, parseHits, type Hit } from './focus-attribution';
import { configSchema, isPublic } from './ai-provider';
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
