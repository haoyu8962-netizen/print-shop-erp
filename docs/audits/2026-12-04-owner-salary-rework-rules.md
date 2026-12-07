# 2026-12-04 业主拍板的工资与重做单规则落地

基线：`codex/functional-audit-fixes-20261203` @ `9d239ca7`（PR #1 复核提交）。分支：`codex/owner-salary-rework-rules-20261204`。

业主在 PR #1 复核后对四条待定业务规则拍板：

| # | 问题 | 拍板 | 落地 |
|---|---|---|---|
| 1 | 协作提成改为 0 元、但未标记"未实际生产"的协作者，当天是否照发 100 元保底 | 照发保底 | 维持现状，不改代码，只记录决策 |
| 2 | 师傅全天请假，管理员批量完成或确认发货代登记完成，当天是否发保底 | 不发保底，提成照结 | 见下文"规则 2" |
| 3 | 免费重做单能否取消 | 发货前管理员任何时候都能直接取消，已产生的提成保留 | 见下文"规则 3" |
| 4 | 日结已锁定后补登的协作提成怎么发 | 记为待补发，沿用补登记待补发机制 | 见下文"规则 4" |

## 规则 2：全天请假的代登记日不发日薪保底

- 判定：上海工作日不早于 `PLANNED_LEAVE_EXCLUSION.effectiveFrom`（2026-12-04），当天有全天请假（`leaveUnits >= 1` 且 `workUnits = 0`），且有效生产只来自 `ADMIN_BATCH` / `SHIPMENT_AUTO` 工单。任何真实登记或报工数量大于 0 时仍照发。
- 实现：`lib/salary/daily-minimum.ts` 新增 `dailyMinimumEligibility`，日结锁定（`lockPieceworkSettlement`）和日结预览（`getPieceworkSettlementDay`）共用。快照 `dailyMinimum` 冻结 `fullDayLeave`、`exclusion`、`excludedProductionWageIds` 与 `exclusionRule`。
- 冻结日补登记：`lateDailyMinimumEvidence` 遇到规则 2 冻结快照时，按 `FULL_DAY_LEAVE_FLOOR_INCREMENT` 计算——此前或本笔出现真实登记，保底才在补发里生效；本笔仍是代登记只补提成。
- 界面：日结页候选行、结算详情（管理端、师傅端）、师傅工资列表、批量完成确认文案、确认发货的代登记提示均说明"全天请假只计提成、不计日薪保底"。提示以代登记当时的考勤为准，最终以锁定日结时的考勤为准。
- 测试：`daily-minimum.test.ts`（100% 覆盖）、`late-daily-minimum.test.ts`、`piecework-settlement.test.ts`，以及 `planned-completion.postgres.test.ts` 三条真实库用例（批量完成、确认发货、冻结日补真实登记）。三条真实库用例在撤掉实现后失败，恢复后通过。

## 规则 3：免费重做单发货前管理员直接取消

- 入口：重做单详情"取消重做单"（仅管理员、`kind=REWORK` 且 `settlementType=NO_CHARGE`、状态为 CONFIRMED / ON_HOLD / RELEASED / FOILING / PACKING / SCHEDULING / IN_PRODUCTION / COMPLETED、没有已发货地址）。确认框列出真实影响，有前置事项时按钮禁用并说明原因。
- 命令：`lib/order/rework-cancel.ts` 的 `cancelReworkOrder`。锁顺序与取消审批一致：结算截止共享锁 → 工单级联锁 → 排序后的师傅身份锁。校验修订号、编辑版本、纸质工单版本与生产核对凭证；按 `requestKey` + 操作人幂等重放。
- 共用内核：`lib/order/cancellation-kernel.ts` 的 `closeOrderForCancellationInTx`（关单、关闭未开工任务和未结束工序、终止过期完工通知），取消审批改为调用它，原有前置检查顺序不变。
- 保留：`ProductionWage`、`ProductionReport`、`ProductionProgressReport`、考勤与已锁日结都不改；OrderLog 记录保留条数。
- 测试：`direct-cancel.test.ts`、`order-detail-timeline.test.ts`、`CancelOrderForm.test.tsx`、`actions/__tests__/order.test.ts`，以及 `dispatch-completion.postgres.test.ts` 五条真实库用例（核实后取消与幂等、包装中取消保留提成、过期凭证/普通单/非管理员拒绝、已发货拒绝、与师傅登记及重复取消并发）。取消审批原有用例（含 `requires production evidence before cancelling…`）全部通过。
- 已知缺口（未改）：取消审批路径同样不会把未结束的分档烫金工序转人工核定，另行处理。

## 规则 4：日结锁定后补登的协作提成记为待补发

- 数据：迁移 `20261204120000_production_wage_supplement` 新增只追加表 `ProductionWageSupplement`（DUE / DISMISSED）。触发器 `protect_production_wage_supplement` 校验工单已于同日完成、结算存在且与师傅和日期一致、该师傅原工资行已结算，只允许 DUE → DISMISSED；`protect_job_with_wage_supplement` 阻止有待补发的工单退出 COMPLETED。
- 基线：`lib/salary/settled-day-allocation.ts`（100% 覆盖）由原工资行、生产核对凭证和此前待补发求出已结算基线；`allocateProductionWages` 要求提交 `expectedSettledAmount`，与服务端基线不一致即提示刷新，只增不减，增加部分用 `lateDailyMinimumEvidence` 计算抵扣保底后的应补金额（合并核对凭证与此前待补发，避免重复抵扣）。
- 关闭：`closeProductionWageSupplement` 按工单级联锁、身份锁、报工日闸口、结算锁取锁后以 `updateMany`（status = DUE 且 revision 一致）关闭，写 OrderLog；并发关闭只成功一次。
- 联动：工资义务（日结页"协作提成待补发"、师傅工资页）、成本分析、"待补工资"筛选都计入 DUE 待补发；有待补发时撤销完成登记被拒。
- 界面：工单详情"生产与提成"显示待补发行与关闭表单；提成表单把已结算的人锁在基线（生产师傅只读，协作者只能增加，新选入已结算日的协作者基线为 0），核对页显示待补发增量。
- 测试：`settled-day-allocation.test.ts`、`late-daily-minimum.test.ts`、`ProductionWageForm.browser.spec.tsx`，以及 `dispatch-completion.postgres.test.ts` 新增/改写的三条真实库用例（基线过期与只增、生产师傅上调拒绝、20 → 0.00 与 130 → 30.00 的应补、裸 SQL 越权写入被触发器拒绝、撤销登记被拒、并发关闭）。三条用例在旧实现上失败。
- ~~待业主确认：锁定日生产师傅本人上调提成目前直接拒绝~~：业主同日选项 A，已在发布候选分支落地，见下文“发布候选集成与补修”。

### 对抗复核（提交前）

四个维度（金额、并发与触发器、授权与状态、界面与读路径）各一名审查者，再由独立验证者逐条反驳。确认 4 项，均先写失败用例再修：

1. 待补发表的金额约束 `expectedAmount <= commissionAmount` 与规则 2 冲突：请假冻结日补登真实协作提成时保底生效，应补可大于本笔提成，插入被拒。改为只要求非负；`planned-completion.postgres.test.ts` 新增真实库用例。
2. 无日薪保底的结算日补登记证据不记原提成，负责人基线永远"待核定"，该工单无法再登记协作提成。`lateDailyMinimumEvidence` 提前返回时补记 `lateCommissionAmount` 与 `calculation: NO_DAILY_MINIMUM`；旧证据 `{ expectedAmount, paidAmount }` 以补发额为原提成（只在没有计算口径和提成字段时回落）。
3. 只有协作者有工资行时，提成表单漏掉负责人行，服务端整单拒绝。表单始终补上负责人行（基线取已结算金额）。
4. 成本分析没有把待补发的协作提成计入人工成本。`wages` 汇总合并待补发 `commissionAmount`（只是增量，不与原工资行重复）。

驳回 1 项：重做单直接取消未复用暂停工单的原状态校验——暂停唯一写入口已保证可核实原状态，不构成错误金额或越权。

## 发布候选集成与补修（2026-12-04）

候选分支 `codex/release-candidate-20261204`（独立工作树），从发布阻断分支 `codex/release-blockers-20261204` @ `1268d415` 起步，`--no-ff` 合并本规则分支 @ `16f48c61`（合并提交 `7fec440d`，无冲突，两侧历史完整保留）。原三个分支指针与主工作区均未改动。

业主选项 A：锁定日生产师傅本人上调提成与协作者一样记待补发。补修逐项先写失败用例再修：

| # | 位置 | 改动 | 回归测试（修复前 → 后） |
|---|---|---|---|
| 1 | `lib/salary/production-wages.ts`、`ProductionWageForm.tsx` | 删除本人拦截与 TODO；本人输入下限为已结算基线 | 真实库本人上调抛“工资已结算” → 通过；组件本人 readonly → 可输入 |
| 2 | `ProductionWageForm.tsx` | `persisted` 区分库内参与人与本次新增行；新增行命中锁定日仍可改选、移除 | 下拉消失、无移除按钮 → 通过 |
| 3 | `LateWageDueNote.tsx`、`ProductionJobPanel.tsx` | WAGES_DUE 三类口径（保底抵扣 / 全天请假 / 无保底）均说明本笔提成与应补，未知显示待核定 | 新增 6 条渲染测试 |
| 4 | `lib/order/rework-cancel.ts` | 取消预览与日志计入待补发，日志另记 `retainedWageSupplements` | 预览 1 条 → 2 条，待补发原样保留 |
| 5 | `actions/order.ts` | 取消重做单后刷新两个工资页 | 断言缺 `/owner/salary/piecework` → 通过 |
| 6 | `WageSupplementCloseForm.tsx` | L2 确认层核对对象、金额与后果后才提交；回车只打开确认层；核对依据受控，失败保留 | 无确认层 → 3 条交互 + 18 条九视口明暗 axe |
| 7 | `hooks/use-mobile.ts` | 无 `window` 时返回 false | node 环境抛 ReferenceError → 通过 |

提交前对抗复核（3 个维度、8 名验证者）确认 2 项实质问题并已修复：

1. 关闭待补发表单没有自身提交按钮，回车会隐式提交、绕过确认层。改为无 submitter 的提交只打开确认层，补回车用例。
2. 经营分析成本漏计补登记负责人的原提成（只在核对凭证里，没有工资行）。此前就存在；选项 A 后待补发只记增量，会只计上调部分。成本按 `originalCommission` 补计，未知记待核、已有工资行不重复，真实库成本断言改为含负责人补登提成。

同时收紧 3 处测试：本人上调用例改为小单（原提成 200 元高于保底，未覆盖抵扣路径），断言保底生效与字面金额；表单提示按各自输入的无障碍描述断言；确认层断言金额与“待核定”。另 1 项轻微问题保留：关闭成功后工单详情重新渲染，该行改为“补发已关闭”，成功提示随表单卸载，与既有补登记据证关闭一致。

依赖核查：`cross-spawn@7.1.2` 于 2026-11-29 03:57 UTC 由长期维护者发布（7.1.0 / 7.1.1 同日先后发布，此前 7.0.6 为 2024-11），修复 GHSA-ghv9-86vm-4v8m（严重）与 GHSA-m6qr-m48x-3xhh（高），两者只影响 Windows。锁文件完整性与注册表一致；对比 7.0.6 的包内容只改 Windows 批处理转义，依赖不变，无安装钩子。生产依赖链为 `prisma → @prisma/dev → foreground-child`，其余经 eslint 开发链。`minimatch@11.0.8` 为跨主版本覆盖，`archiver@8 → readdir-glob@3`（声明 `^10.2.2`）实际解析到 11.0.8；`Minimatch` 类与选项接口未变，本地 `archiver.glob` 含 ignore 的冒烟正确，应用打包只用 `ZipArchive.append`，CDR 发布套件另行验证。结论：不回退。

2026-12-07 追记：PR #2 的 CI `static` 作业在 `pnpm audit --prod` 失败，原因是 2026-12-06 前后新公告 GHSA-3924-r96c-gp9w（低，minimatch `>=11.0.6 <=11.0.9` 共享匹配缓存的原型键绕过，修复版 11.0.10）。覆盖改为 `minimatch@>=10.0.0 <11.0.10 → 11.0.10`：11.0.10 于 2026-11-30 由同一维护者 isaacs 发布，依赖与 11.0.8 相同，锁文件只换 minimatch 版本与完整性；本地 `pnpm audit --prod` 无漏洞，`archiver.glob` 含 ignore 冒烟仍正确。

### 统一发布前验收（候选代码 `eecf6bad`）

全部在 `eecf6bad` 上串行执行，本地 PostgreSQL 16 隔离库：单测 `erp_e2e_rc1204_unit`，E2E `erp_e2e_rc1204`，空库 `erp_test_rc1204_fresh`。临时文件写在 `.review/`（`TMPDIR`、`PDF_ARTIFACT_DIR`）。

| 命令 | 结果 |
|---|---|
| `pnpm audit --prod --json`、`prisma validate`、`check:architecture`、`check:docs`、`check:dead-code --check`、`check:env`、`test:backup`、`lint`、`typecheck` | 全部通过（lint 3 条既有 warning） |
| `test:migrations:fresh` | 191 条迁移空库通过，含两条新增前向迁移 |
| `vitest run --coverage --maxWorkers=2` | 第 1 次：8994 通过、2 失败（`piecework-cancellation` 抢全局锁；`dispatch-completion` 首个用例在 5s 冷启动超时）。第 2 次只剩抢锁失败。第 3 次（加 `--coverage.reportOnFailure`）：8996 通过、0 失败、46 跳过，覆盖率门槛达标。抢锁文件单跑 24/24。 |
| `check-blank-migration-tests.mjs` | 通过 |
| `test:browser` | 通过 |
| `pnpm build` | 通过 |
| `test:release` | 665 通过、1 失败、64 跳过（跳过的是按视口分配的桌面专项）。失败用例 SALES 主题键盘切换（admin-1280x800）在新隔离库单跑 2/2 通过 |
| `test:release:durable` / `:cdr` / `test:compat` | 首轮因与 release 共用 E2E 库，前置工价被改，未执行；各自换新库重跑：4 通过、1 跳过（`pdf-direct` 需 direct 模式）/ 1 通过 / 12 通过 |
| `test:admin-ui` / `test:worker-ui` | 244 通过、1 失败、16 跳过（按视口分配）/ 18 通过。失败用例 orders 暗色（开发服务器搜索地址未及时更新）单跑 3/3 通过 |
| `audit:review-data` | 在跑完 E2E 的库上 rc=2：E2E 产生 1 条考勤不一致的已付工资。新播种库上 0 异常 |

未执行：三个按环境变量启用的专项（`piecework-cancellation-migration` 需 fresh/upgrade 夹具，`export-snapshot` 需 `first_use_ui_test_` 库，`packaging-pricing-repair` 需 `ERP_PRICING_REPAIR_DB_TEST=1`）、print-darwin 像素基线、真实 OSS、企业微信、打印与扫码。`next build` 会改写 `AGENTS.md` 中 Next 生成块的标题级别，已还原，未提交。
