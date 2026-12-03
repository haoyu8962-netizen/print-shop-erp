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
