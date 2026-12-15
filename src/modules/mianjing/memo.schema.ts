import { z } from 'zod';

// PostgreSQL JSONB cannot store NUL or unpaired UTF-16 surrogates.
const text = z.string().regex(/^[^\u0000\uD800-\uDFFF]*$/u, '包含无法存储的字符');
const color = z.enum(['#FFF1A8', '#FFD6DF', '#CDE7FF', '#CCF0D4', '#E4D9FF', '#FFD9B3']);
const line = z.strictObject({ text, done: z.boolean() });
const content = z.strictObject({
  title: text.transform((value) => value.trim()),
  mode: z.enum(['text', 'list']),
  color,
  lines: z
    .array(line)
    .refine((lines) => lines.some((entry) => entry.text.trim()), '请填写便签内容'),
});

export const createMemo = z.strictObject({ content });
export const memoVersion = z.strictObject({
  updatedAt: z.iso.datetime({ precision: 3 }).pipe(z.coerce.date()),
});
export const editMemo = memoVersion.extend({ content });
export const moveMemo = memoVersion.extend({ position: z.int().min(0).max(2147483647) });
export const restoreMemo = memoVersion.extend({ placement: z.enum(['original', 'first']) });

const positive = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(z.int().positive());
export const memoQuery = z.strictObject({
  page: positive.pipe(z.number().max(2147483647)).default(1),
  pageSize: positive.pipe(z.number().max(100)).default(12),
  keyword: text
    .max(1000)
    .transform((value) => value.trim())
    .default(''),
  sort: z.enum(['newest', 'manual']).default('newest'),
  archived: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(false),
});

export type MemoQuery = z.infer<typeof memoQuery>;
export type MemoContent = z.infer<typeof content>;
