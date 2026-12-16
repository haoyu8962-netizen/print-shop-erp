const HISTORY_TRAVERSAL_EVENT = 'erp:history-traversal';

/**
 * 同一文档内的前进后退只派发 popstate，不触发 beforeunload。窗口上的监听按注册先后执行，
 * 页面组件注册得比 Next 路由晚，拦不住切换，所以由 instrumentation-client.ts 在水合前调用。
 */
export function installHistoryTraversalInterception(): () => void {
  const onPopState = (event: PopStateEvent) => {
    const traversal = new CustomEvent(HISTORY_TRAVERSAL_EVENT, { cancelable: true });
    if (!window.dispatchEvent(traversal)) event.stopImmediatePropagation();
  };
  window.addEventListener('popstate', onPopState, true);
  return () => window.removeEventListener('popstate', onPopState, true);
}

/** 处理函数调用 preventDefault 后，路由不会切换；此时地址栏已是目标页，由处理函数恢复。 */
export function onHistoryTraversal(handler: (event: Event) => void): () => void {
  window.addEventListener(HISTORY_TRAVERSAL_EVENT, handler);
  return () => window.removeEventListener(HISTORY_TRAVERSAL_EVENT, handler);
}
