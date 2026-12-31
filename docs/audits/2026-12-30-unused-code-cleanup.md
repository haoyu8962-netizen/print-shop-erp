# 未使用代码与功能清理

基于 `main` 的 `4548586e`，分支 `codex/dead-code-cleanup-20261230`。分两批：第一批删除没有页面、定时任务或脚本调用的代码，页面和接口行为不变；第二批按业主 2026-12-30 的决定删除没有人使用的功能，并给纸张缺货标记增加设置入口。两批都没有改动数据库结构和已有数据。

## 第一批：没有调用方的代码

| 内容 | 依据 | 处理 |
| --- | --- | --- |
| 旧账单的开票和收款 | `issueBill`、`recordPayment` 一调用就返回只读错误，对应的三个 action 只被没有页面使用的表单调用 | 删除 `lib/bill.ts` 中的相关代码、三个 action、返回类型、两个 Zod schema 和 `lib/bill/status-machine.ts` |
| 旧账单的四个组件 | `GenerateBillsForm`、`IssueBillButton`、`RecordPaymentForm`、`BillCostEntryList` 没有页面引用 | 删除组件和它们的测试 |
| 整单发货表单 | `ShipOrderForm`、`ShipOrderFields` 没有页面引用，`shipOrderAction` 只被该表单调用 | 删除表单、action 和测试。发货通过 `registerShipmentAction` 逐地址登记，`lib/order.ts` 的 `shipOrder` 保留 |
| 两个账单读取接口 | `GET /api/owner/agent-bills` 与 `GET /api/owner/agent-bills/:id` 没有页面或脚本调用，[API](../../API.md) 未登记 | 删除路由、处理函数和测试。导出接口保留 |
| 两个校验函数 | `shanghaiDateTimeField`、`ymField` 只被上面删除的 schema 使用 | 删除 |

`lib/__tests__/bill.test.ts` 中 41 项长期跳过的旧账单用例随代码删除。`actions/__tests__/bill.test.ts` 改为覆盖成本补录 action 的权限、校验、保存和错误处理。`tests/e2e/bill-account-identity.spec.ts` 去掉对已删除接口的访问断言，导出接口的越权断言保留。

## 保留

- `generateBillsForPeriod` 与 `BillGenerationUnexpectedError`：月账单定时任务通过它们调用和汇报。
- 旧账单存档页 `/owner/bills/archive` 及读取函数 `listBills`、`getAdminBillDetail`。
- 成本补录 `addOrderCostEntry` 与 `createOrderCostEntryAction`。

## 核实后未删除的候选

| 候选 | 原因 |
| --- | --- |
| 6 个跳转页（`/owner/bills`、`/owner/bills/:id`、`/owner/prices/external-sales`、`/owner/rules/stock-skus` 及其两个子页） | 共 77 行，旧链接和十多个测试依赖它们 |
| `releaseFactoryOrderAction` | [业务规格](../../SPEC-v1.2.md) 第 M 节规定旧请求解析后拒绝写入 |
| `claimProductionOperationAction` | 属于仍在使用的扫码报工流程，生产停滞提醒依据扫码认领记录 |
| `lib/production/operation-migration-preflight.ts` | 用于旧工单转换前的只读预检，是否仍需要取决于生产库的旧工单数量 |
| `PriceTier`、`PriceAdjustment`、`WorkerMachineSalaryRule` 三张表 | 代码中没有读写。删除表需要先核对生产库行数，再编写迁移 |

## 第一批检查结果

本机没有 PostgreSQL。

- `pnpm typecheck`、`pnpm lint`、`pnpm check:architecture`、`pnpm check:docs`、`pnpm test:backup`、`pnpm check:dead-code --check` 通过。未使用代码基线移除 5 条已消除的候选。
- `pnpm exec vitest run --coverage --maxWorkers=4`：9,649 项通过，734 项跳过，82 项失败。失败的 82 项都在连接数据库时报错，分布在 34 个文件。覆盖率门禁因此没有得出结果。
- `pnpm test:browser`：103 个文件、1,344 项通过。
- `pnpm build` 成功，路由表中 `/api/owner/agent-bills` 下只有两个导出接口。

未检查：数据库用例、覆盖率门禁、端到端测试、九视口门禁。这些由 PR 的 CI 运行。

## 第二批：业主决定删除的功能

业主 2026-12-30 指示「没用的都删掉，缺货标记加个开关」，见 [DECISIONS](../../DECISIONS.md) 同日条目。

| 内容 | 处理 |
| --- | --- |
| 库存、采购、盘点、调拨、仓库与库位 | 删除 `/owner/purchases`、`/owner/warehouses`、`/owner/materials/count`、`/foreman/materials`、`/api/admin/inventory-count` 及对应的 action、`lib` 模块、组件和测试 |
| 用料清单 | 删除 `/owner/boms`、`lib/bom.ts`、工单详情的用料估算、产品引用影响里的用料清单数量 |
| 往来单位 | 删除 `/owner/parties`、`lib/party.ts` 及表单。工单上已停用的客户字段和外协单的供应商名称不受影响 |
| 录入页之间的表单草稿 | 删除 `actions/form-drafts.ts`、`lib/form-drafts` 和产品分类新建页的补录返回流程，它们只服务采购单与用料清单 |
| Pigsty 运维页、历史财务看板 | 删除 `/owner/pigsty`、`/owner/historical-finance` 及其接口 |
| 库存预警通知 | `STOCK_ALERT` 从事件注册表、标签、占位符说明和初始规则中删除。历史日志保留为只读记录，不能重发 |
| 经营分析 | 去掉采购与库存视图、供应商筛选和导出列 |
| 健康检查 | `/api/health/ready` 不再比对物料库存汇总，响应中没有 `inventory` 字段 |
| 权限 | 删除 `purchase:manage`、`warehouse:manage`、`party:manage`、`bom:manage` |
| 随之没有调用方的模块 | `lib/daily-document-number.ts`、`lib/unit-quantity-totals.ts`、`lib/cron/host-schedule.ts`、`lib/admin/action-helpers.ts` 的 `mapStockWriteConflict`、`lib/product.ts` 的 `categoryChainLabelMap`、`lib/database-errors.ts` 的两个事务冲突判断函数 |

新增：纸张编辑页的「供应状态」区域提供标记缺货和恢复供应的开关（`setPaperOutOfStockAction`，权限 `material:manage`），纸张列表显示缺货徽标。

### 保留

- 物料目录 `/owner/materials` 与纸张页 `/owner/rules/papers`。物料表单只维护编码、名称、分类、规格、单位。
- `lib/bom/blank-target-migration.ts` 及其单元测试：`deploy/update.sh` 的部署检查通过 `scripts/lib/blank-price-policy-preflight.ts` 使用它。
- 数据库表、字段和已有数据。`prisma/schema.prisma` 没有改动，没有新增迁移。[数据库说明](../../DATABASE.md)列出了没有应用入口的保留表。

### 需要知道的行为变化

- 产品结构分类停用或改挂时，不再检查它是否是空白封用料的默认分类。读取这项设置的代码只剩部署前的只读预检。
- `scripts/check-blank-migration-tests.mjs` 要求实际执行的数据库套件由三个减为两个。去掉的 `lib/bom/__tests__/blank-target-migration.postgres.test.ts` 覆盖的迁移命令 `scripts/maintenance/migrate-blank-bom-targets.ts` 已删除。
- 菜单分组「生产与采购」改名为「生产管理」，侧栏仍识别浏览器里保存的旧分组名。工单详情的「生产、用料与计件记录」改名为「生产与计件记录」。
- 生产环境在下次部署前仍运行旧版本，上述页面和历史财务看板照常可用。服务器上历史财务看板的数据目录不在本次改动范围内。

### 第二批检查结果

本机没有 PostgreSQL。以下命令在最终提交上运行。

- `pnpm typecheck`、`pnpm lint`、`pnpm check:architecture`、`pnpm check:docs`、`pnpm test:backup`、`pnpm check:dead-code --check`、`pnpm exec prisma validate` 通过。未使用代码基线移除 55 条已消除的候选，界面数值格式基线移除 1 条，文档漂移基线登记 3 条 2026-08-24 审查记录里的旧文件引用。
- `pnpm test run --maxWorkers=4`：739 个文件、9,254 项通过，660 项跳过，31 个文件、77 项失败。失败项都在连接数据库时报错，其中 29 个是数据库套件，另外两个是 `lib/__tests__/database-session.test.ts` 和 `app/(admin)/__tests__/agent-bill-return-scope.test.tsx`。
- `pnpm test:browser`：99 个文件、1,332 项通过。
- `pnpm build` 成功，路由表中没有已删除的页面和接口。

未检查：数据库用例、覆盖率门禁、端到端测试、九视口门禁、打印像素基线。端到端用例已按现行界面改写：删除 9 个只覆盖已删除功能的文件，改写 `paper-material-maintenance`、`smoke`、`master-data-flow`、`analytics`、`interaction-discoverability`、通知相关用例和 `tests/visual/admin-responsive.spec.ts`。这些改写没有运行过，按钮文字与提示语取自组件源码，需要 PR 的 CI 验证。
