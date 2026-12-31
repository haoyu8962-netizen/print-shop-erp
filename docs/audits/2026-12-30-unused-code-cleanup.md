# 未使用代码清理

基于 `main` 的 `4548586e`。删除的代码没有页面、定时任务或脚本调用。页面、现有接口的行为、数据库结构和业务规则不变。

## 已删除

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

## 检查结果

分支 `codex/dead-code-cleanup-20261230`，本机没有 PostgreSQL。

- `pnpm typecheck`、`pnpm lint`、`pnpm check:architecture`、`pnpm check:docs`、`pnpm test:backup`、`pnpm check:dead-code --check` 通过。未使用代码基线移除 5 条已消除的候选。
- `pnpm exec vitest run --coverage --maxWorkers=4`：9,649 项通过，734 项跳过，82 项失败。失败的 82 项都在连接数据库时报错，分布在 34 个文件。覆盖率门禁因此没有得出结果。
- `pnpm test:browser`：103 个文件、1,344 项通过。
- `pnpm build` 成功，路由表中 `/api/owner/agent-bills` 下只有两个导出接口。

未检查：数据库用例、覆盖率门禁、端到端测试、九视口门禁。这些由 PR 的 CI 运行。
