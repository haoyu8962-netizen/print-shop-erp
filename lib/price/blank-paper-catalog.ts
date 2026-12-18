import { createHash } from 'node:crypto';
import type { Material, Prisma } from '../../generated/prisma/client';
import { writeAuditLogInTx, type AuditActor } from '../audit-log';
import { activePaperNameConflict } from '../material-paper-identity';
import { findCatalogPaperIdentityMatches } from '../order/catalog-paper-identity';
import { isRetiredPaper, RETIRED_PAPER_MESSAGE } from '../rules/paper-availability';
import { blankPaperFact, hasPaperNameSeparator, type AddBlankPaperInput } from './blank-paper';
import { canonicalizeCreateOrderPaperFact } from './create-order/canonical-facts';

export class BlankPaperCatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlankPaperCatalogError';
  }
}

/**
 * 在调用方的价格写入锁内找到或新增纸张。物料编码与可修改的名称、克重无关，
 * 由调用方在事务外取号，这样编码冲突回滚后再次保存会换用下一个编码。
 */
export async function resolveBlankPaperInTx(
  tx: Prisma.TransactionClient,
  input: AddBlankPaperInput['paper'],
  catalog: { papers: Material[] },
  actor: AuditActor,
  newPaperCode: string | null = null,
) {
  const selected = input.mode === 'existing' ? catalog.papers.find((paper) => paper.id === input.id) : null;
  const fact = input.mode === 'new'
    ? canonicalizeCreateOrderPaperFact(input.name, input.weight)
    : selected ? blankPaperFact(selected) : null;
  if (input.mode === 'existing' && (!fact || `${fact.paperWeightGsm}g${fact.paperType}` !== input.label)) {
    throw new BlankPaperCatalogError(`${input.label}的资料已变化，请刷新后重新填写`);
  }
  if (!fact || fact.paperWeightGsm > 2000) {
    throw new BlankPaperCatalogError('纸张名称或克重不完整，请先完善纸张资料');
  }
  const label = `${fact.paperWeightGsm}g${fact.paperType}`;
  if (hasPaperNameSeparator(fact.paperType)) {
    throw new BlankPaperCatalogError(`${label}：纸张名称含斜线或竖线，不能单独定价，请先在纸张管理中修改名称`);
  }
  const matches = findCatalogPaperIdentityMatches(catalog.papers, {
    name: label, specification: `${fact.paperWeightGsm}g`,
  });
  if (matches.length > 1) {
    throw new BlankPaperCatalogError('同名同克重纸张存在重复记录，请先在纸张管理中处理');
  }
  let paper = selected ?? matches[0];
  if (input.mode === 'existing' && (!selected || matches[0]?.id !== selected.id)) {
    throw new BlankPaperCatalogError('纸张资料已变化，请刷新后重新选择');
  }
  if (paper) {
    const existingFact = blankPaperFact(paper);
    if (!existingFact || existingFact.paperType !== fact.paperType || existingFact.paperWeightGsm !== fact.paperWeightGsm) {
      throw new BlankPaperCatalogError('纸张身份存在歧义，请先在纸张管理中处理');
    }
  }
  if (isRetiredPaper({ weight: fact.paperWeightGsm }) || (paper && isRetiredPaper(paper))) {
    throw new BlankPaperCatalogError(RETIRED_PAPER_MESSAGE);
  }
  if (paper && (!paper.isActive || paper.outOfStock)) {
    throw new BlankPaperCatalogError('纸张已停用或缺货，请先在纸张管理中处理');
  }
  const hash = createHash('sha256').update(label).digest('hex').slice(0, 20);
  if (!paper) {
    if (!newPaperCode) throw new BlankPaperCatalogError('纸张资料已变化，请刷新后重新选择');
    const conflict = await activePaperNameConflict(tx, label);
    if (conflict) throw new BlankPaperCatalogError(conflict);
    try {
      paper = await tx.material.create({ data: {
        code: newPaperCode, name: label, specification: `${fact.paperWeightGsm}g`, category: 'PAPER', unit: '张',
      } });
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== 'P2002') throw error;
      throw new BlankPaperCatalogError(`新增纸张时编码 ${newPaperCode} 或纸张名称已被占用，请重新保存`);
    }
    await writeAuditLogInTx(tx, {
      actor, action: 'CREATE', entityType: 'Material', entityId: paper.id, before: null, after: paper,
    });
    catalog.papers.push(paper);
  }
  return { paper, fact, label, hash };
}
