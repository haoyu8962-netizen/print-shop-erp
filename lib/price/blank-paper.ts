import { z } from 'zod';
import {
  canonicalizeCreateOrderPaperFact,
  canonicalizeCreateOrderSpecification,
} from './create-order/canonical-facts';
import { parseCatalogPaperWeight } from '../order/catalog-pricing-facts';
import { MAX_MATERIAL_NAME_LENGTH } from '../order/limits';

export const BLANK_SPECIFICATIONS = [
  { key: 'mini', label: '迷你封', specification: '迷你封50×80' },
  { key: 'square', label: '方形封', specification: '方形88×88' },
  { key: 'mid', label: '中号封', specification: '中号封80×115' },
  { key: 'large', label: '大号封', specification: '大号封90×165' },
  { key: 'west-mid', label: '西封中号', specification: '西封中号80×120' },
  { key: 'west-large', label: '西封大号', specification: '西封大号85×165' },
] as const;

export function blankSpecificationKey(
  label: string | null | undefined,
): string | null {
  const canonical = label ? canonicalizeCreateOrderSpecification(label) : null;
  return (
    BLANK_SPECIFICATIONS.find((spec) => spec.label === canonical)?.key ?? null
  );
}

export function blankPaperFact(paper: {
  name: string;
  specification: string | null;
}) {
  return canonicalizeCreateOrderPaperFact(
    paper.name,
    parseCatalogPaperWeight(paper.specification) ??
      parseCatalogPaperWeight(paper.name),
  );
}

/** 斜线和竖线用来分隔多种纸张，含有它们的名称不能作为一种纸张定价。 */
export function hasPaperNameSeparator(name: string): boolean {
  return /[/／|]/u.test(name);
}

const safeId = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{1,128}$/, '请选择有效记录');
const paperName = z
  .string()
  .trim()
  .min(1, '请填写纸张名称')
  .max(60, '纸张名称最多 60 字')
  .refine(
    (value) => !hasPaperNameSeparator(value) && !/[\u0000-\u001f]/u.test(value),
    '纸张名称不能包含控制字符或多个纸张',
  );
/** 填价时页面显示的“克重＋纸名”，保存时用来确认纸张没有换成另一种。 */
const displayedPaperLabel = z.string().min(1).max(120);
export const addBlankPaperSchema = z
  .object({
    priceBookId: safeId,
    expectedUpdatedAt: z.iso.datetime(),
    paper: z.discriminatedUnion('mode', [
      z.object({ mode: z.literal('existing'), id: safeId, label: displayedPaperLabel }).strict(),
      z
        .object({
          mode: z.literal('new'),
          name: paperName,
          weight: z
            .number()
            .int()
            .min(1, '克重至少为 1')
            .max(2000, '克重不能超过 2000'),
        })
        .strict()
        .refine(
          (paper) =>
            canonicalizeCreateOrderPaperFact(paper.name, paper.weight) !== null,
          { message: '纸张名称与克重不一致', path: ['weight'] },
        )
        .refine(
          (paper) => {
            const fact = canonicalizeCreateOrderPaperFact(paper.name, paper.weight);
            return !fact || `${fact.paperWeightGsm}g${fact.paperType}`.length <= MAX_MATERIAL_NAME_LENGTH;
          },
          { message: `纸张名称加上克重最多 ${MAX_MATERIAL_NAME_LENGTH} 个字符，请缩短名称`, path: ['name'] },
        ),
    ]),
    specifications: z
      .array(
        z
          .object({
            key: z.enum([
              'mini',
              'square',
              'mid',
              'large',
              'west-mid',
              'west-large',
            ]),
            amount: z
              .string()
              .trim()
              .regex(
                /^(?:0|[1-9]\d{0,9})(?:\.\d{1,4})?$/,
                '单价须为非负数字，最多四位小数',
              )
              .nullable(),
          })
          .strict(),
      )
      .min(1, '请选择至少一种规格')
      .max(6)
      .refine(
        (rows) => new Set(rows.map((row) => row.key)).size === rows.length,
        '规格不能重复',
      ),
  })
  .strict();
export type AddBlankPaperInput = z.infer<typeof addBlankPaperSchema>;
export type AddBlankPaperResult =
  | { status: 'success'; paperId: string; priceBookId: string }
  | { status: 'error'; message: string };

/** 一次保存最多写入的单价数，只计有改动的格子，与可定价纸张的数量无关。 */
export const MAX_BLANK_PRICE_CHANGES = 1200;

export const blankPriceMatrixSchema = z.object({
  priceBookId: safeId,
  expectedUpdatedAt: z.iso.datetime(),
  cells: z.array(z.object({
    paperId: safeId,
    paperLabel: displayedPaperLabel,
    specificationKey: z.enum(BLANK_SPECIFICATIONS.map((spec) => spec.key)),
    amount: z.string().trim().regex(/^(?:0|[1-9]\d{0,9})(?:\.\d{1,4})?$/, '单价须为非负数字，最多四位小数').nullable(),
  }).strict()).max(MAX_BLANK_PRICE_CHANGES),
}).strict();
export type BlankPriceMatrixInput = z.infer<typeof blankPriceMatrixSchema>;
