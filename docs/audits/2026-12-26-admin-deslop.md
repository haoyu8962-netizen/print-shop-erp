# 管理后台去边框与精简文案（2026-12-26）

- 任务 / 工作区：去掉管理后台多余的边框和冗余文案。分支 `codex/admin-ui-deslop-main` 从 `main` 的 `49ce1735` 开始，由本地 `codex/admin-ui-deslop` 移植，冲突处的业务代码以 `main` 为准。用户指定的 `deslop-ui` 技能在本机找不到，按本仓库 UI 规范 §3、§7、§11 执行。
- 范围：`app/(admin)`、`app/(billing)`、`components/business`、`components/ui-business`。只改展示层，没有改 action、`lib/`、schema、权限和路由。工单列表和工单详情沿用 `UI-SYSTEM.md` 已定的结构。

## 改动

- 卡内再套的带框列表改为分隔线，事实列表、折叠区和表单分组去框。涉及工单详情、改单申请、收费编辑、采购、仓库、规则中心、价目簿、薪酬规则、外协、争议处理、推送和系统设置。
- 新增 `StatGroup`：一组统计数字共用一张卡面。用于管理工作台、销售总览、销售账单、月账单、薪资、物料、仓库和 Pigsty。
- `EmptyState`、`TableEmptyState` 去掉虚线框和底色，默认空态不再写「创建后会出现在这里」。
- 月账单、薪资、考勤、CDR 的单行筛选栏去掉外层卡片。
- 删除与标题、按钮或确认框重复的说明。填写条件、阻塞原因和操作后果保留。

## 验证

隔离环境：从 `main` 移植后的完整分支，一次性 PostgreSQL 16 测试库，Playwright Chromium 开发模式；对象存储和推送未配置。

| 检查 | 结果 |
|---|---|
| `pnpm typecheck`、`pnpm lint`（含文案与令牌门禁）、`pnpm check:architecture`、`pnpm check:docs` | 通过 |
| `pnpm exec vitest run app components` | 1782 通过、9 跳过、1 失败 |
| `pnpm test:browser` | 1327 项通过 |
| `pnpm test:admin-ui`（九视口、明暗、axe） | 254 通过、16 跳过 |
| `pnpm test:worker-ui` | 18 项通过 |
| 收费编辑、管理工作台、销售总览 E2E | 6 项通过 |

- 失败的 1 条是 `agent-bill-return-scope.test.tsx` 的抵扣页返回用例，所连的库没有建表；同一环境下原始 `main` 也失败。
- `lib/` 单元测试没有在移植后的分支上跑，本次未改 `lib/`，由 CI 覆盖。
- 改前、改后截图在移植前的代码上拍摄，1280 宽 32 页，逐张看过其中一部分，另看了 375 宽的管理工作台。暗色由门禁覆盖，没有逐页人工查看。

## 未做

- 经营概览（`AnalyticsPresentation.tsx`）和月账单详情没有处理，本地另有未提交的改动涉及这些文件。
- 打印像素基线未跑，打印视图没有改动。
- 验收结论：待业主查看后确认。
