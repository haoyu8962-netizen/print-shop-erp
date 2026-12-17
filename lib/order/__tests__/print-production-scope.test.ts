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
    expect(getAssignedLabel(job(snapshot), items)).toBe('生产师傅：张师傅 · 图 1 新增 200、图 3 无新增');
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
