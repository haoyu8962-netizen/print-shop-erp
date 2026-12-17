import { afterEach, describe, expect, it } from 'vitest';
import { paginatePrintDocument } from '../print-pagination';

let host: HTMLElement | undefined;
afterEach(() => {
  host?.remove();
  delete document.documentElement.dataset.printPagination;
});

describe('print pagination preserves detail rows with totals', () => {
  it.each([10, 30])('keeps all %i rows in order and the total after a nonempty final table', (count) => {
    host = document.createElement('main');
    host.className = 'work-order-document';
    host.innerHTML = `<style>
      .pagination-test { width: 210mm; }
      .pagination-test .hd, .pagination-test .ft { height: 100px; }
      .pagination-test table { border-collapse: collapse; width: 100%; }
      .pagination-test td { padding: 0; border: 0; }
      .pagination-test tbody td { height: 80px; }
      .pagination-test tfoot td { height: 150px; }
    </style><section class="sheet pagination-test"><header class="hd"></header>
      <section class="sec"><table><tbody>${Array.from({ length: count }, (_, i) => `<tr><td>款式 ${i + 1}</td></tr>`).join('')}</tbody><tfoot><tr><td>合计</td></tr></tfoot></table></section>
      <footer class="ft"><span></span></footer></section>`;
    document.body.append(host);
    expect(paginatePrintDocument(document)).toBe(true);
    expect([...host.querySelectorAll('tbody tr')].map((row) => row.textContent)).toEqual(
      Array.from({ length: count }, (_, i) => `款式 ${i + 1}`),
    );
    expect(host.querySelectorAll('tfoot')).toHaveLength(1);
    for (const body of host.querySelectorAll('tbody')) expect(body.rows.length).toBeGreaterThan(0);
    const tables = host.querySelectorAll('table');
    expect(tables[tables.length - 1].tFoot?.textContent).toBe('合计');
    const pageCount = host.querySelectorAll('.sheet').length;
    expect(pageCount).toBeGreaterThan(1);
    expect(paginatePrintDocument(document)).toBe(true);
    expect(host.querySelectorAll('.sheet')).toHaveLength(pageCount);
  });
});

describe('工序行分散到多页时按实际高度合并', () => {
  // 每页除页眉、页脚外约可放 9 行；主页另有一段占位内容时只剩约 6 行。
  function mountFlow(pages: Array<{ rows: number; filler?: boolean }>, mergeable: boolean) {
    host = document.createElement('main');
    host.className = 'work-order-document';
    if (mergeable) host.dataset.mergeFlow = 'true';
    let next = 0;
    host.innerHTML = `<style>
      .flow-test { width: 210mm; }
      .flow-test .hd, .flow-test .ft { height: 100px; }
      .flow-test .filler { height: 300px; }
      .flow-test table { border-collapse: collapse; width: 100%; }
      .flow-test td { padding: 0; border: 0; height: 100px; }
    </style>${pages.map(({ rows, filler }) => `<article class="sheet flow-test"><header class="hd"></header>
      ${filler ? '<section class="sec filler"></section>' : ''}
      ${rows ? `<section class="sec"><table class="flow"><tbody>${Array.from({ length: rows }, () => `<tr><td>工序 ${next += 1}</td></tr>`).join('')}</tbody></table></section>` : ''}
      <footer class="ft"><span></span></footer></article>`).join('')}`;
    document.body.append(host);
    expect(paginatePrintDocument(document)).toBe(true);
    expect([...host.querySelectorAll('tbody tr')].map((row) => row.textContent)).toEqual(
      Array.from({ length: next }, (_, index) => `工序 ${index + 1}`),
    );
    return [...host.querySelectorAll('.sheet')].map((sheet) => sheet.querySelectorAll('tr').length);
  }

  it('主页放不下的行并入已有的工序附页，不再各占一页', () => {
    expect(mountFlow([{ rows: 7, filler: true }, { rows: 2 }], false)).toEqual([6, 3]);
  });

  it('附页按估算分多了时填满前一页，省下末页', () => {
    expect(mountFlow([{ rows: 5, filler: true }, { rows: 7 }, { rows: 2 }], true)).toEqual([6, 8]);
  });

  it('合并后省不下整页时保持原来的分页', () => {
    expect(mountFlow([{ rows: 4, filler: true }, { rows: 8 }], true)).toEqual([4, 8]);
  });

  it('普通工单主页放得下时不改动原来的附页', () => {
    expect(mountFlow([{ rows: 4, filler: true }, { rows: 2 }], false)).toEqual([4, 2]);
  });

  it('没有工序附页时，放不下的行移到后面有空位的附页', () => {
    expect(mountFlow([{ rows: 7, filler: true }, { rows: 0, filler: true }], false)).toEqual([6, 1]);
  });
});
