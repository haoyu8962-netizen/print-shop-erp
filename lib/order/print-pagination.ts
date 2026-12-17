/**
 * 合并被分散到多页的工序行。渲染时按估算高度分页，主页放不下的行由下面的分页另起一页，
 * 两处余下的几行会各占一页；这里按实际高度依次填满各页，能省下整页才改动，否则保持原分页。
 * 只处理单人生产工单、工序说明占整行宽度的工单（行高变化大）和主页工序已放不下的工单，其余沿用估算分页。
 * 函数源码会嵌入 PDF 页面：函数体内不能引用模块内的其他名称，也不能声明内部命名函数，
 * 任务进程的编译工具会给命名函数加上页面里没有的辅助调用。
 */
function mergeFlowPages(documentRoot: HTMLElement, pageHeight: number): void {
  if (!documentRoot.matches('[data-merge-flow]') && !documentRoot.querySelector('.sheet[data-print-continuation] .flow')) return;
  const limit = pageHeight + 0.5;
  const tables = Array.from(documentRoot.querySelectorAll<HTMLTableElement>('.sheet > .sec > .flow'));
  const bodies = tables.map((table) => table.tBodies[0]!);
  const original = bodies.map((body) => Array.from(body.rows));
  for (let index = 0; index < bodies.length; index += 1) {
    const sheet = tables[index]!.closest<HTMLElement>('.sheet')!;
    let next = index + 1;
    while (next < bodies.length) {
      const row = bodies[next]!.rows[0];
      if (!row) { next += 1; continue; }
      bodies[index]!.append(row);
      if (sheet.getBoundingClientRect().height <= limit) continue;
      bodies[next]!.prepend(row);
      break;
    }
  }
  const emptySections = tables.filter((_, index) => bodies[index]!.rows.length === 0)
    .map((table) => table.closest<HTMLElement>('.sec')!);
  const emptySheets = emptySections.map((section) => section.closest<HTMLElement>('.sheet')!)
    .filter((sheet) => sheet.querySelectorAll(':scope > .sec').length === 1);
  if (emptySheets.length === 0) bodies.forEach((body, index) => body.replaceChildren(...original[index]!));
  else {
    emptySections.forEach((section) => section.remove());
    emptySheets.forEach((sheet) => sheet.remove());
  }
  // 仍单独占一张续页的工序，后面的附页有足够空位时整段移过去。
  for (const sheet of documentRoot.querySelectorAll<HTMLElement>(':scope > .sheet[data-print-continuation]')) {
    const section = sheet.querySelector<HTMLElement>(':scope > .sec:only-of-type');
    if (!section?.querySelector('.flow')) continue;
    for (let target = sheet.nextElementSibling; target; target = target.nextElementSibling) {
      if (target.querySelector('.flow')) continue;
      target.querySelector(':scope > .ft')!.before(section);
      if (target.getBoundingClientRect().height <= limit) { sheet.remove(); break; }
      sheet.querySelector(':scope > .ft')!.before(section);
    }
  }
}

/**
 * Final A4 geometry pass after fonts and artwork settle. This function is
 * deliberately self-contained: the PDF document embeds the same function
 * source that the browser print route calls, without a second paginator.
 * Move real DOM nodes so no task, address, artwork or full-text annex is lost.
 */
export function paginatePrintDocument(documentTarget: Document, mergeFlow = mergeFlowPages): boolean {
  const documentRoot = documentTarget.querySelector<HTMLElement>('.work-order-document');
  if (!documentRoot) return true;
  const ruler = documentTarget.createElement('div');
  ruler.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;height:297mm;width:1px';
  documentRoot.append(ruler);
  const pageHeight = ruler.getBoundingClientRect().height;
  ruler.remove();
  if (!pageHeight) return true;

  // 主页因工序说明换行而超出时，先收紧各段间距，再略缩图稿；仍放不下才恢复原样并续页。
  const mainSheet = documentRoot.querySelector<HTMLElement>(':scope[data-merge-flow] > .sheet');
  if (mainSheet) {
    for (const step of ['tight', 'tight-art']) {
      if (mainSheet.getBoundingClientRect().height > pageHeight + 0.5) mainSheet.classList.add(step);
    }
    if (mainSheet.getBoundingClientRect().height > pageHeight + 0.5) mainSheet.classList.remove('tight', 'tight-art');
  }

  let valid = true;
  let operations = 0;
  for (let index = 0; index < documentRoot.children.length; index += 1) {
    const sheet = documentRoot.children[index] as HTMLElement;
    if (!sheet.classList.contains('sheet')) continue;
    let continuation: HTMLElement | null = null;
    while (sheet.getBoundingClientRect().height > pageHeight + 0.5) {
      operations += 1;
      if (operations > 2000) { valid = false; break; }
      const header = sheet.querySelector<HTMLElement>(':scope > .hd');
      const footer = sheet.querySelector<HTMLElement>(':scope > .ft');
      let candidate: HTMLElement | null = null;
      // A main sheet keeps its complete shipping block. Move the flow table
      // or artwork first instead of creating a continuation with only an address.
      for (const section of sheet.querySelectorAll<HTMLElement>(':scope > .sec')) {
        if (section.getBoundingClientRect().height === 0) continue;
        if (!section.querySelector('.ship-list')) candidate = section;
      }
      if (!candidate) candidate = sheet.querySelector<HTMLElement>(':scope > .sec');
      if (!header || !footer || !candidate) { valid = false; break; }
      const contentCount = sheet.querySelectorAll(':scope > .sec').length;
      if (contentCount === 1 && candidate.getBoundingClientRect().height > pageHeight -
        header.getBoundingClientRect().height - footer.getBoundingClientRect().height) {
        // Bounded rows/images below can still split; a single indivisible
        // record must fail visibly rather than loop or silently clip it.
        const units = candidate.querySelectorAll('tbody > tr, .art > .thumb, .ship-list > .ship');
        const longAddress = candidate.querySelector('.ship-list > .ship > div:last-child');
        if (units.length < 2 && (longAddress?.textContent?.length ?? 0) < 2) { valid = false; break; }
      }
      if (!continuation) {
        continuation = sheet.cloneNode(false) as HTMLElement;
        continuation.removeAttribute('id');
        continuation.dataset.printContinuation = 'true';
        continuation.append(header.cloneNode(true), footer.cloneNode(true));
        sheet.after(continuation);
      }
      const continuationFooter = continuation.querySelector<HTMLElement>(':scope > .ft')!;
      const firstSection = continuation.querySelector<HTMLElement>(':scope > .sec');
      const table = candidate.querySelector<HTMLTableElement>('table');
      const grid = candidate.querySelector<HTMLElement>('.art');
      const shipping = candidate.querySelector<HTMLElement>('.ship-list');
      const source = table?.tBodies[0] ?? grid ?? shipping;
      if (shipping && source?.children.length === 1 && contentCount === 1) {
        // A legal multiline address can exceed one page on its own. Split
        // only its text, repeating receiver/carrier context on each part.
        const address = shipping.querySelector<HTMLElement>('.ship > div:last-child');
        const characters = Array.from(address?.textContent ?? '');
        if (!address || characters.length < 2) { valid = false; break; }
        let low = 1;
        let high = characters.length - 1;
        let fits = 0;
        while (low <= high) {
          const middle = Math.floor((low + high) / 2);
          address.textContent = characters.slice(0, middle).join('');
          if (sheet.getBoundingClientRect().height <= pageHeight + 0.5) {
            fits = middle;
            low = middle + 1;
          } else high = middle - 1;
        }
        if (!fits) {
          address.textContent = characters.join('');
          valid = false;
          break;
        }
        address.textContent = characters.slice(0, fits).join('');
        const split = candidate.cloneNode(true) as HTMLElement;
        split.querySelector<HTMLElement>('.ship > div:last-child')!.textContent = characters.slice(fits).join('');
        continuation.insertBefore(split, firstSection ?? continuationFooter);
      } else if (source && source.children.length > 1) {
        const split = candidate.cloneNode(true) as HTMLElement;
        const splitTable = split.querySelector<HTMLTableElement>('table');
        const destination = splitTable?.tBodies[0] ?? split.querySelector<HTMLElement>('.art, .ship-list');
        if (!destination) { valid = false; break; }
        destination.replaceChildren();
        // The summary belongs only after the final row, on the continuation.
        if (table?.tFoot) table.tFoot.remove();
        continuation.insertBefore(split, firstSection ?? continuationFooter);
        // Removing the summary alone may make the source fit. Keep at least
        // one detail row with that summary instead of creating a totals-only page.
        while (source.children.length > 1 && (destination.children.length === 0 || sheet.getBoundingClientRect().height > pageHeight + 0.5)) {
          destination.prepend(source.lastElementChild!);
        }
        if (sheet.getBoundingClientRect().height > pageHeight + 0.5) {
          destination.prepend(source.lastElementChild!);
          candidate.remove();
        }
      } else {
        continuation.insertBefore(candidate, firstSection ?? continuationFooter);
      }
      // If there is no section left, an oversized header is the cause. Moving
      // it forever cannot make a valid page; preserve the content and fail closed.
      if (!sheet.querySelector(':scope > .sec') && sheet.getBoundingClientRect().height > pageHeight + 0.5) {
        valid = false;
        break;
      }
    }
    if (!valid) break;
  }
  if (valid) mergeFlow(documentRoot, pageHeight);
  const sheets = documentRoot.querySelectorAll<HTMLElement>(':scope > .sheet');
  for (let index = 0; index < sheets.length; index += 1) {
    sheets[index].dataset.printPage = String(index + 1);
    const pageNumber = sheets[index].querySelector<HTMLElement>(':scope > .ft > :last-child');
    if (pageNumber) pageNumber.textContent = `${index + 1} / ${sheets.length}`;
  }
  documentTarget.documentElement.dataset.printPagination = valid ? 'ready' : 'overflow';
  documentRoot.dataset.printPrepared = 'true';
  if (!valid && !documentRoot.querySelector('[data-print-error]')) {
    const warning = documentTarget.createElement('p');
    warning.dataset.printError = 'true';
    warning.setAttribute('role', 'alert');
    warning.textContent = '打印内容超出 A4 页面，已停止自动打印。请检查过长的单条内容后重新生成。';
    warning.style.cssText = 'max-width:210mm;margin:1rem auto;padding:1rem;background:white;color:#a8121a';
    documentRoot.prepend(warning);
  }
  return valid;
}

export function printPaginationScript(): string {
  return `(${paginatePrintDocument.toString()})(document, ${mergeFlowPages.toString()})`;
}
