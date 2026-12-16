import { installHistoryTraversalInterception } from '@/lib/navigation/history-traversal';

// Next 在水合前执行本文件，监听因此早于路由注册。
installHistoryTraversalInterception();
