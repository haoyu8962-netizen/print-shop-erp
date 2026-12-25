# 2026-12-25 工单履约、日薪和月账集成验证

## PR #4 复核

本次从 `e245c1f3` 开始复核，沿用下文的 macOS、Node.js、PostgreSQL 和模拟服务配置。数据库只含本次生成的数据，分组之间使用不同副本。

- 旧重做单维护共检查 23 个场景。原版在其中 10 个场景会把资料冲突或分货不完整的工单判为可修复，并实际写入完工状态。修复后 23 个场景均通过，包括合法多地址分货。独立执行 [维护命令](../部署指南.md) 核对预检、应用和重复执行。主票地址冲突时工单保持原值，修正测试数据后只写入一次状态记录，修订号增加一次。数量核对复用已读取的明细，按款式编号记录余量，逐行校验，时间随款式数和分货明细数线性增长。
- 报工与手工核定工资的顺序测试只核对目标连接。使用额外连接持有后续锁，原断言两项均失败，目标连接断言两项均通过。另在测试副本中模拟两种提前持锁，两个新断言均能发现顺序错误。生产锁顺序保持原样。
- 按原提交的静态检查报告限定四条依赖关系。通过 `pnpm install --frozen-lockfile --prefer-offline` 及实际加载路径核对 Prisma 使用的 mysql2 3.25.0、@prisma/dev 使用的 Hono 4.13.26、Recharts 使用的 es-toolkit 1.53.1 和企业微信 SDK 使用的 Axios 1.22.0。校验直接依赖的导入和生产构建，未向企业微信发送消息。
- Gemini 4 Neon 针对 `e245c1f3` 提出，仅登记不良或返工时也须核对雇佣日期。通过真实登录和提交复现，离职账号提交 5 件不良品后，原版写入 1 条报工和 1 条认领，进度步骤进入 `IN_PROGRESS`。新构建的同一用例显示雇佣期提示，报工和认领均为 0，工单保持 `RELEASED`，步骤保持 `PENDING`。入职前、离职后及等待期间跨上海午夜的 3 个单元测试断言也从失败变为通过。
- 在独立数据库上验证入职日与离职日为同一天。日薪锁定后仅登记返工可以成功，不形成日薪依据，追加合格产量仍被拒绝。相同请求再次提交只返回原报工，已锁定结算保持原值。认领时间由数据库触发器单独生成，按工单、进度步骤、报工人及记录顺序核对。

### 验证范围

- 代码候选为 `93e26a435d899ca7cba4a363cd24ab48a41e27a9`。按下文相同命令执行全量 Vitest 和覆盖率检查，10434 项通过、46 项跳过、0 项失败。语句 89.46%、分支 84.98%、函数 94.88%、行 91.45%。迁移用例执行检查通过。首审期间缺少数据库配置的 `production-readiness.test.ts` 已在隔离库上通过 25 项。
- 升级依赖后重验 201 条空库迁移、从第 167 条升级的工资历史、备份 23 项及专用数据库用例 5 项。装盒价格用例首次未准备触感盒订单，执行下文的触感盒建单流程后，在该库的独立副本上通过。另 41 项仍属于停用的旧账单实现。
- `pnpm typecheck`、`pnpm lint`、`pnpm check:architecture`、`pnpm check:dead-code --check`、`pnpm check:docs`、`pnpm exec tsx scripts/e2e-release-build.ts`、`pnpm check:pdf`、`git diff --check` 通过。Lint 保留 3 条原有警告。构建保留工单和月账导出模块动态读取目录的 2 条提示。
- 在 `93e26a43` 上复验 `pnpm test:browser --no-file-parallelism`，101 个文件共 1327 项通过。
- 以 `e245c1f3` 加依赖及并发断言变更执行原分组中的工资、外协与采购 24 项，销售与样品 21 项，管理端九视口 45 项，装盒 1 项，打印 38 项，库存 8 项。兼容性检查 `E2E_PREBUILT=1 pnpm test:compat --update-snapshots=none --retries=0 --trace=off` 另有 12 项通过。包含旧单维护修复的构建执行投产及发货 29 项和月账 23 项。发货登记重复 2 项。原分组共 187 项不同的用例与浏览器项目组合。
- 包含非计件报工修复的生产构建执行以下命令，15 项均通过，包含 1 项新增的离职报工用例。同一构建又通过 12 项跨浏览器检查和 38 项 macOS 27 打印检查。加上前述分组，按 Playwright 用例编号和浏览器项目去重后共 200 项通过，0 失败、0 跳过。该数字涵盖不同阶段的构建，不代表全量端到端测试或生产环境验收。

```sh
E2E_PREBUILT=1 pnpm test:release tests/e2e/production-operation.spec.ts tests/e2e/non-piecework-minimum.spec.ts tests/e2e/daily-minimum.spec.ts tests/e2e/daily-salary-cron.spec.ts tests/e2e/piecework-settlement-lock.spec.ts tests/e2e/piecework-settlement-batch-count.spec.ts tests/e2e/piecework-settlement-count.spec.ts --project=chromium --update-snapshots=none --retries=0 --trace=off
```

## 原提交 `e245c1f3` 的集成范围

候选为 `codex/erp-fixes-20261225` 上包含本记录的提交。验证基于 `main` 的 `a2fbd902b9b1dc9758142bef6c74227454067020` 加本批改动。核对的来源提交为 `3c4d4e68`、`a0b6bdeb`、`06ce2a5c`、`f7396cc2`、`ab260d8c`、`83bcefac`。主分支已包含的业务修复沿用现行实现。原分支的评审只适用于原提交。

## 业务边界与回归

- 重做工单和配送记录逐项共用主票资料，新运单号留空。不包装的款式记零袋。没有内部步骤时由完工服务检查外协和待办。历史工单维护默认只读，仅对具备首版投产依据的指定工单开放操作，见[部署指南](../部署指南.md)。没有执行生产维护。
- 外协单补价后仍核对建单金额。缺少建单审计的历史记录以单次数据库查询还原，覆盖未报价、零元、改价时间倒序和反复改回原价。发货通知按主票读取运单号。上述履约测试在修复前出现 23 项失败，修复后相关 48 个文件共 750 项通过。
- 日薪核对跨日冲正指向的原报工。非计件进度登记合格数量时校验雇佣区间及日结状态。日薪预览按人员一次分组，批量结算按人员去重。实际参加生产的零元协作者保留保底资格，按 [SPEC §K.1](../../SPEC-v1.2.md) 和[业主决定](2026-12-04-owner-salary-rework-rules.md)处理。冲正和进度两组回归修复前分别有 2 项、5 项失败，修复后通过。
- 月账归集复用工单编号集合，检查跨账期抵扣、补收、账单更新后再次确认、金额上限与导出重发。采购及调拨核对入库上限、撤回收货、跨日流水和原子写入。保留主分支现有金额精度、历史快照和人员权限检查。
- [SPEC §3.4、§3.4.1](../../SPEC-v1.2.md) 的整单同时发货、可重做来源及初始状态描述早于逐票发货、已结算工单可重做与自动投产决定，参照 [DECISIONS](../../DECISIONS.md) 和 [重做来源规则](../../lib/order/rework-eligibility.ts)。本批沿用这三项现行规则。

## 验证条件与结果

2026-12-25 UTC，macOS 27.2、Node.js 24.24.0、pnpm 10.33.1、Next.js 16.4.6。专用 PostgreSQL 16 实例仅监听本机。使用空库迁移、测试种子及各分组独立的数据库副本，写入前核对数据库名。生产构建通过 `next start` 启动，通知和 CDR 使用模拟服务，后台任务以 inline 模式运行。未验证生产、真实群消息、CDR 转换、durable worker 或实体打印。

| 命令 | 本地结果 |
|---|---|
| `pnpm exec prisma validate`、`pnpm test:migrations:fresh`、`pnpm db:seed`、`pnpm test:e2e:prepare` | 通过，空库应用 201 条迁移，后置检查通过 |
| `pnpm typecheck`、`pnpm check:architecture`、`pnpm check:dead-code --check` | 通过，架构检查覆盖 1323 个模块、5539 条内部依赖 |
| `pnpm lint` | 0 个错误，3 条原有警告，涉及 `actions/__tests__/order.test.ts`、`app/global-error.tsx`、`components/business/order/OrderCreatedSuccessView.tsx` |
| `pnpm test:backup`、`pnpm audit:review-data` | 备份测试 23 项通过，隔离库数据检查未发现异常，样本不代表线上数据 |
| `pnpm exec vitest run --coverage --maxWorkers=2 --reporter=default --reporter=json --outputFile=.review/unit-tests.json`、`node scripts/check-blank-migration-tests.mjs` | 10420 通过、46 跳过、0 失败。语句 89.45%、分支 84.97%、函数 94.88%、行 91.45%。覆盖率与迁移检查通过 |
| `pnpm test:browser --no-file-parallelism` | 101 个文件，1327 项通过 |
| `pnpm exec tsx scripts/e2e-release-build.ts`、`pnpm check:pdf` | 生产构建及中文 PDF 检查通过，PDF 使用本机 Playwright Chromium |

46 项中，`lib/__tests__/bill.test.ts` 的 41 项属于已停用的三组旧实现。其余 5 项均以专用前置条件单独执行通过，不计入上述 10420 项。

- `pnpm exec vitest run lib/order/__tests__/export-snapshot.integration.test.ts` 使用名称以 `first_use_ui_test_` 开头的隔离库，2 项通过。
- `ERP_PRICING_REPAIR_DB_TEST=1 pnpm exec vitest run lib/order/__tests__/packaging-pricing-repair.postgres.test.ts` 在准备好装盒数据的库上通过 1 项。
- `pnpm exec vitest run lib/salary/__tests__/piecework-cancellation-migration.postgres.test.ts` 分别设置 `E2E_PIECEWORK_MIGRATION_FIXTURE=fresh` 和 `upgrade`，各执行 1 项。前者使用未写入种子的迁移后空库。后者在第 167 条迁移后写入六版统一与个人工价、一笔报工和一笔已锁定结算，再以 `pnpm exec prisma migrate deploy` 升级至第 201 条。取消两条中间预约后，历史报工、结算与明细、工价规则和后续版本保持原值。

## Chromium 分组

每组使用同一生产构建和 `E2E_PREBUILT=1`，共 187 项不同的用例与浏览器项目组合通过，0 失败、0 跳过。下列为实际选择范围，未运行完整 E2E。工资另行复验 6 项，月账导出另行连续执行 4 次，均不重复计数。

```sh
# 24 项通过
pnpm test:release tests/e2e/outsource-flow.spec.ts tests/e2e/shipment-registration.spec.ts tests/e2e/purchase-flow.spec.ts tests/e2e/daily-minimum.spec.ts tests/e2e/non-piecework-minimum.spec.ts tests/e2e/piecework-settlement-lock.spec.ts tests/e2e/warehouse-maintenance.spec.ts tests/e2e/daily-salary-cron.spec.ts tests/e2e/piecework-settlement-batch-count.spec.ts tests/e2e/piecework-settlement-count.spec.ts --project=chromium --update-snapshots=none --retries=0 --trace=off
# 21 项通过
pnpm test:release tests/e2e/owner-dashboard.spec.ts tests/e2e/sales-functional-review.spec.ts tests/e2e/sales-overview-export.spec.ts tests/e2e/blank-price-only.spec.ts tests/e2e/sample-orders.spec.ts --project=chromium -g '工作台重点记录|管理员确认月账单后销售|销售总览联动列表|销售总览九视口|blank-price-only.spec.ts|sample-orders.spec.ts' --update-snapshots=none --retries=0 --trace=off
# 25 项通过
pnpm test:release tests/e2e/inventory-flow.spec.ts tests/e2e/inventory-count-batches.spec.ts tests/e2e/order-shipment-activity.spec.ts tests/e2e/shipment-freight.spec.ts tests/e2e/unbilled-order-label.spec.ts tests/e2e/simple-production-packing-status.spec.ts tests/e2e/material-detail-stock-consistency.spec.ts --project=chromium --update-snapshots=none --retries=0 --trace=off
# 45 项通过
pnpm test:release tests/e2e/admin-shell-navigation.spec.ts '--project=admin-*' -g '主题和账号菜单支持键盘|200% 字体：|鼠标切换主题后按 Escape' --update-snapshots=none --retries=0 --trace=off
# 19 项通过
pnpm test:release tests/e2e/bill-adjustment.spec.ts tests/e2e/bill-flow.spec.ts tests/e2e/bill-workspace.spec.ts --project=chromium --update-snapshots=none --retries=0 --trace=off
# 1 项通过
pnpm test:release tests/e2e/order-packaging-types.spec.ts --project=chromium -g 'owner: 触感盒' --update-snapshots=none --retries=0 --trace=off
# 38 项通过
pnpm test:release tests/visual/order-print.spec.ts --project=chromium --update-snapshots=none --retries=0 --trace=off
# 10 项通过
pnpm test:release tests/e2e/role-changed-allocation.spec.ts tests/e2e/order-production-readiness.spec.ts tests/e2e/production-batch-complete.spec.ts tests/e2e/production-operation.spec.ts tests/e2e/production-wage-limit.spec.ts --project=chromium --update-snapshots=none --retries=0 --trace=off
# 4 项通过
pnpm test:release tests/e2e/agent-bill-export-retry.spec.ts tests/e2e/bill-account-identity.spec.ts tests/e2e/bill-archive.spec.ts tests/e2e/order-board-billing-stats.spec.ts --project=chromium --update-snapshots=none --retries=0 --trace=off
```

管理端主题专项覆盖 320×568、375×667、390×844、393×852、430×932、768×1024、1024×768、1280×800、1920×1080，检查菜单键盘操作、焦点恢复和 200% 字体。未更改页面或打印模板。

## 失败复现和复验

- 装盒测试发布并停用的预约版本与迁移原版具有相同的加工费来源。主分支和候选都能复现按日期选错版本。按迁移指定的编号核对原版后，在原失败库、新建库和全量测试中均通过，当前生效版本仍单独校验。
- 配置 `PUPPETEER_EXECUTABLE_PATH` 指向测试使用的 Chromium 后 PDF 通过。工资发放等待主区域显示发放时间，月账图表展开后等待主题绘制结束再运行可访问性检查。保留金额、发放状态和可访问性断言。
- 月账导出中断后，数据库记录先变为就绪，浏览器仍在加载中断页。主分支和候选各连续复现 4 次刷新失败。等待页面加载完成后重发原表单，连续 4 次和分组复验均通过，仍校验请求标识及唯一导出记录。
- macOS 27.2 上使用未修改的主分支对比 macOS 26 基线，25 项通过，13 张图各有 19–55 个像素不同。按业主确认新增的 13 张 macOS 27 基线逐一与该主分支在本机的输出作字节比较，全部相同。与原分支的 27 版相比，只有 `order-print-three-items` 因主分支 `4b93f82d` 的分地址数量变化而不同。保留全部 macOS 26 基线和严格比较。候选在 27.2 上 38 项全部通过，26 由 Darwin 工作流检查，本机未执行。
