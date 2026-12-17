import { describe, expect, it } from 'vitest';
import { getAssignedLabel } from '../print-production-scope';

const items = [
  { id: 'a', sequence: 1, fig: 1 },
  { id: 'b', sequence: 2, fig: 3 },
  { id: 'c', sequence: 3, fig: null },
];
const job = (snapshot: unknown, status = 'PENDING', workerName = '张师傅') => ({ workerName, status, snapshot });

describe('单人生产工序行的负责范围', () => {
  it('同工序同数量的两项任务按各自负责的已保存图号区分', () => {
    expect(getAssignedLabel(job({ items: [{ id: 'a' }] }), items)).toBe('生产师傅：张师傅 · 图 1');
    expect(getAssignedLabel(job({ items: [{ id: 'b' }] }, 'PENDING', '李师傅'), items)).toBe('生产师傅：李师傅 · 图 3');
  });

  it('一项任务覆盖多款时按款式顺序列出全部图号，没有保存图号的旧款式用序号', () => {
    expect(getAssignedLabel(job({ items: [{ id: 'c' }, { id: 'a' }] }), items)).toBe('生产师傅：张师傅 · 图 1、3');
  });

  it('改版任务逐款注明本版新增数量，没有新增的款式写明无新增', () => {
    const snapshot = { items: [{ id: 'a' }, { id: 'b' }], productionQuantities: { a: '200', b: '0' } };
    expect(getAssignedLabel(job(snapshot), items)).toBe('生产师傅：张师傅 · 本次新增 图 1：200 · 图 3 无新增');
  });

  it('改版任务款式多时，数量相同的合写，连续图号写成起止，缺号处断开', () => {
    const many = [1, 2, 3, 5, 6, 7, 8].map((fig, index) => ({ id: `m${fig}`, sequence: index + 1, fig }));
    const snapshot = {
      items: many.map(({ id }) => ({ id })),
      productionQuantities: { m1: '200', m2: '200', m3: '1200', m5: '200', m6: '0', m7: '0', m8: '0' },
    };
    expect(getAssignedLabel(job(snapshot), many)).toBe('生产师傅：张师傅 · 本次新增 图 1、2、5：各 200；3：1,200 · 其余图号无新增');
    const partly = { ...snapshot, items: snapshot.items.slice(1) };
    expect(getAssignedLabel(job(partly), many)).toBe('生产师傅：张师傅 · 本次新增 图 2、5：各 200；3：1,200 · 图 6–8 无新增');
    expect(getAssignedLabel(job({ items: snapshot.items }), many)).toBe('生产师傅：张师傅 · 图 1–3、5–8');
  });

  it('全部沿用已产的任务仍注明负责图号', () => {
    const snapshot = { items: [{ id: 'a' }, { id: 'b' }], productionQuantities: { a: '0', b: '0' } };
    expect(getAssignedLabel(job(snapshot, 'CARRIED'), items)).toBe('生产师傅：张师傅 · 图 1、3 · 沿用已产，无新增生产');
  });

  it('快照缺少款式时只印负责师傅，不猜测范围', () => {
    expect(getAssignedLabel(job(null), items)).toBe('生产师傅：张师傅');
    expect(getAssignedLabel(job({ items: [{ id: 'gone' }] }), items)).toBe('生产师傅：张师傅');
  });
});
