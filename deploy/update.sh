#!/usr/bin/env bash
#
# 一键更新部署（红包印刷 ERP）—— 拉新代码上线时运行这一条。
#
#   cd /var/www/print-shop-erp && ./deploy/update.sh
#
# 流程（构建完成后进入短停机窗口；数据库迁移只允许向前修复）：
#   1. git fetch，在同级的 <部署目录>.candidate 检出新版本，APP_VERSION 钉成本次 commit
#   2. 在候选目录 pnpm install（完整依赖，构建 + seed 都需要）
#   3. 在候选目录 prisma generate
#   4. 核对数据库目标，check:env 预检环境变量（抓 mock-mode 等陷阱）
#   5. 在候选目录 build（旧进程和部署目录保持原样）
#   6. 停止 Web + 轻/重 worker，阻断新旧代码并发写库
#   7. 部署目录切换到新版本，再执行 prisma migrate deploy（有新迁移才实际改库）
#   8. PM2 startOrReload（同时启动 Web + 轻/重 worker）
#   9. 健康检查探活
#
# 首次部署不要用本脚本（需先配 .env / seed / OSS CORS 等，见 docs/部署指南.md）。
# 本脚本用于「已上线后拉新版本」的日常更新。

set -euo pipefail

HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3000/api/health/ready}"
JOBS_HEALTH_URL="${JOBS_HEALTH_URL:-${HEALTH_URL%/ready}/jobs}"
# 单次就绪请求与整段就绪等待的上限；总时限与 jobs 门禁的启动观察时间一致。
DEPLOY_READY_REQUEST_SECONDS="${DEPLOY_READY_REQUEST_SECONDS:-10}"
DEPLOY_READY_MAX_SECONDS="${DEPLOY_READY_MAX_SECONDS:-120}"
WEB_APP_NAME="print-shop-erp"
LIGHT_WORKER_NAME="print-shop-erp-worker-light"
HEAVY_WORKER_NAME="print-shop-erp-worker-heavy"
DEPLOYMENT_QUIESCED=0

# 停止一个进程并复查；不能确认已停止时返回 1，原因写入 STOP_PROBLEM。
stop_and_confirm() {
  local process_name="$1"
  local stop_failed=0
  local process_pids
  pm2 stop "$process_name" >/dev/null 2>&1 || stop_failed=1
  if ! process_pids="$(pm2 pid "$process_name" 2>/dev/null)"; then
    STOP_PROBLEM="   - ${process_name}：无法查询状态"
    return 1
  fi
  if [[ "$process_pids" =~ [1-9][0-9]* ]]; then
    STOP_PROBLEM="   - ${process_name}：仍在运行（PID ${process_pids//$'\n'/ }）"
    return 1
  fi
  # 未注册的进程停止命令也会失败；仍有注册的进程可能正等待 PM2 重新启动。
  if [ "$stop_failed" = "1" ] && pm2 describe "$process_name" >/dev/null 2>&1; then
    STOP_PROBLEM="   - ${process_name}：停止命令失败，可能被 PM2 重新启动"
    return 1
  fi
}

on_exit() {
  local exit_code=$?
  trap - EXIT HUP INT TERM

  if [ "$exit_code" -ne 0 ] && [ "$DEPLOYMENT_QUIESCED" = "1" ]; then
    set +e
    local process_name
    local stopped=""
    local unconfirmed=""
    for process_name in "$WEB_APP_NAME" "$LIGHT_WORKER_NAME" "$HEAVY_WORKER_NAME"; do
      if stop_and_confirm "$process_name"; then
        stopped="${stopped:+$stopped }$process_name"
      else
        unconfirmed="$unconfirmed$STOP_PROBLEM"$'\n'
      fi
    done

    if [ -z "$unconfirmed" ]; then
      echo >&2 "❌ 发布在停机窗口内失败；Web 与两个 worker 已确认停止。"
    else
      echo >&2 "❌ 发布在停机窗口内失败；以下进程未能确认停止，可能仍在处理业务："
      printf >&2 '%s' "$unconfirmed"
      echo >&2 "   已确认停止：${stopped:-无}"
      echo >&2 "   请立即逐个执行 pm2 stop <进程名>，并用 pm2 pid <进程名> 确认没有 PID。"
    fi
    set -e
    echo >&2 "   数据库迁移可能已经提交，禁止 checkout/启动旧 commit。"
    echo >&2 "   请前向修复当前版本后重新运行 ./deploy/update.sh。"
  fi

  exit "$exit_code"
}

stop_process_if_registered() {
  local process_name="$1"
  if pm2 describe "$process_name" >/dev/null 2>&1; then
    pm2 stop "$process_name"
  else
    echo "==> PM2 进程 $process_name 未注册，按已停止处理"
  fi
}

assert_process_stopped() {
  local process_name="$1"
  local process_pids
  process_pids="$(pm2 pid "$process_name")"
  if [[ "$process_pids" =~ [1-9][0-9]* ]]; then
    echo >&2 "PM2 进程 $process_name 仍有活动 PID：$process_pids"
    return 1
  fi
}

assert_ready_limits() {
  local name
  for name in DEPLOY_READY_REQUEST_SECONDS DEPLOY_READY_MAX_SECONDS; do
    if ! [[ "${!name}" =~ ^[1-9][0-9]{0,2}$ ]] || [ "${!name}" -gt 600 ]; then
      echo >&2 "$name 必须是 1 到 600 的整数秒数"
      return 1
    fi
  done
}

# 每次请求和整段等待都有上限；连接建立后一直不返回的请求也会结束并重试。
wait_until_ready() {
  local deadline=$((SECONDS + DEPLOY_READY_MAX_SECONDS))
  local remaining
  local limit
  while remaining=$((deadline - SECONDS)); [ "$remaining" -gt 0 ]; do
    limit=$((remaining < DEPLOY_READY_REQUEST_SECONDS ? remaining : DEPLOY_READY_REQUEST_SECONDS))
    if curl -fsS --max-time "$limit" "$HEALTH_URL" >/dev/null 2>&1; then return 0; fi
    remaining=$((deadline - SECONDS))
    if [ "$remaining" -gt 0 ]; then sleep "$((remaining < 2 ? remaining : 2))"; fi
  done
  echo >&2 "应用在 ${DEPLOY_READY_MAX_SECONDS} 秒内未就绪：$HEALTH_URL"
  return 1
}

assert_web_loopback_binding() {
  if ! command -v ss >/dev/null 2>&1; then
    echo >&2 "未找到 ss，无法验收 Web 是否仅监听回环地址"
    return 1
  fi

  local listeners
  listeners="$(ss -H -ltn 'sport = :3000' | awk '{print $4}')"
  if [ "$listeners" != "127.0.0.1:3000" ]; then
    echo >&2 "Web :3000 必须且只能监听 127.0.0.1，实际监听：${listeners:-(无)}"
    echo >&2 "拒绝发布：非回环监听会让客户端绕过 Nginx 登录/PDF 限流。"
    return 1
  fi
}

assert_deploy_jobs_gate() {
  # One tested monotonic-clock policy owns startup, heartbeat-expiry recovery,
  # and the hard deadline. Environment overrides are read by the same runner.
  # A nonzero result still reaches on_exit while DEPLOYMENT_QUIESCED remains 1.
  node scripts/deploy-jobs-gate.mjs --wait "$JOBS_HEALTH_URL"
}

# 停机前确认部署目录能够直接前进到新版本，避免停机后才发现改动冲突。
assert_live_tree_can_advance() {
  local changed
  # 部署路径在 ecosystem 配置里按机器修改；其他改动不会进入候选目录的构建。
  changed="$(git status --porcelain --untracked-files=no | grep -v ' deploy/ecosystem\.config\.cjs$' || true)"
  if [ -n "$changed" ]; then
    echo >&2 "部署目录有未提交的代码改动，新版本不会包含这些改动，停止发布："
    echo >&2 "$changed"
    return 1
  fi
  if ! git merge-base --is-ancestor HEAD "$APP_VERSION"; then
    echo >&2 "部署目录的提交不在上游分支中，不能直接更新到 $NEW_COMMIT"
    return 1
  fi
  if ! git read-tree -n -m -u HEAD "$APP_VERSION"; then
    echo >&2 "部署目录的本地文件与新版本冲突，请先处理上面列出的文件"
    return 1
  fi
}

# 检查切换后 PM2 实际加载的配置：本机修改过的文件会原样保留，未修改时换成新版本的文件。
assert_pm2_config_loads() {
  local config=deploy/ecosystem.config.cjs
  local effective="$PROJECT_DIR/$config"
  if git -C "$PROJECT_DIR" show "HEAD:$config" | cmp -s - "$effective"; then
    effective="$CANDIDATE_DIR/$config"
  fi
  if ! node --check "$effective"; then
    echo >&2 "PM2 配置无法加载：${effective}。请修正后重新发布（尚未进入停机窗口）"
    return 1
  fi
}

prepare_candidate() {
  local env_file
  git worktree prune
  if [ -e "$CANDIDATE_DIR" ] && ! git worktree remove --force "$CANDIDATE_DIR"; then
    echo >&2 "$CANDIDATE_DIR 已存在且不是本脚本建立的候选目录，请确认内容并移走后重试"
    return 1
  fi
  git worktree add --quiet --detach "$CANDIDATE_DIR" "$APP_VERSION"
  # 构建和预检读取与线上相同的环境文件。
  for env_file in .env .env.local .env.production .env.production.local; do
    if [ -f "$PROJECT_DIR/$env_file" ]; then
      ln -s "$PROJECT_DIR/$env_file" "$CANDIDATE_DIR/$env_file"
    fi
  done
}

# 只在三个进程都停止后调用。旧文件先移入候选目录，发布成功后一起删除。
switch_to_candidate() {
  local artifact
  mkdir "$CANDIDATE_DIR/.replaced"
  git merge --ff-only --quiet "$APP_VERSION"
  for artifact in node_modules generated .next; do
    if [ -e "$artifact" ] || [ -L "$artifact" ]; then
      mv "$artifact" "$CANDIDATE_DIR/.replaced/$artifact"
    fi
    mv "$CANDIDATE_DIR/$artifact" "$artifact"
  done
}

trap on_exit EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

assert_ready_limits
cd "$(dirname "$0")/.."   # 切到项目根
PROJECT_DIR="$(pwd -P)"
# 与部署目录同级，保证切换时只是改名；不能放在部署目录内，否则会被构建扫描。
CANDIDATE_DIR="$PROJECT_DIR.candidate"
echo "==> 部署目录：$PROJECT_DIR"

PREV_COMMIT="$(git rev-parse --short HEAD)"
echo "==> 当前版本：$PREV_COMMIT"

echo "==> [1/9] 获取新代码并准备候选目录：$CANDIDATE_DIR"
git fetch --quiet
APP_VERSION="$(git rev-parse '@{upstream}')"
if git merge-base --is-ancestor "$APP_VERSION" HEAD; then
  APP_VERSION="$(git rev-parse HEAD)"
fi
NEW_COMMIT="$(git rev-parse --short "$APP_VERSION")"
if [ "$PREV_COMMIT" = "$NEW_COMMIT" ]; then
  echo "==> 代码无更新（仍是 ${PREV_COMMIT}）。如只想重启：pm2 startOrReload deploy/ecosystem.config.cjs --update-env"
fi

# 发布版本钉成本次 commit，由 deploy/ecosystem.config.cjs 的 env 读取并经
# startOrReload 交给 Web 与两个 worker（进程环境优先于 .env；ecosystem 重载
# 不会自动带上 shell 变量）。jobs 门禁只认与 Web 同版本的 worker 心跳：
# 旧 worker 被 SIGKILL 留下的新鲜心跳行版本不同，新 worker 启动即崩溃时
# 门禁报 version-mismatch 拦住发布，而不是被旧行放行。
export APP_VERSION
echo "==> 发布版本（APP_VERSION）：$APP_VERSION"
assert_live_tree_can_advance
prepare_candidate

# 停机前的安装、预检和构建都在候选目录执行，运行中的进程仍使用部署目录的完整旧版本。
cd "$CANDIDATE_DIR"

echo "==> [2/9] 安装依赖"
CI=true pnpm install --frozen-lockfile

echo "==> [3/9] 生成 Prisma Client"   # 预检脚本会引用生成文件
pnpm exec prisma generate

echo "==> [4/9] 环境变量预检"
if ! command -v pm2 >/dev/null 2>&1; then
  echo >&2 "未找到 pm2，停止发布（尚未进入停机窗口）"
  exit 1
fi
# Prisma 命令默认只读 .env，Web 与 worker 还会读取 .env.production 等文件。
# 这里按运行进程的规则确定唯一地址并核对 PM2 记录，后续预检和迁移都显式使用它。
RELEASE_DATABASE_URL="$(pm2 jlist | NODE_ENV=production node scripts/deploy-database-target.mjs \
  "$WEB_APP_NAME" "$LIGHT_WORKER_NAME" "$HEAVY_WORKER_NAME")"
DATABASE_URL="$RELEASE_DATABASE_URL" NODE_ENV=production node scripts/check-env.mjs
# Validate changed timing overrides/URL while the previous release is online.
node scripts/deploy-jobs-gate.mjs --check-config "$JOBS_HEALTH_URL"
assert_pm2_config_loads
# Fail while the old release is still online if this one-time cutover was not
# completed through its explicit target/preflight/locking entry point.
DATABASE_URL="$RELEASE_DATABASE_URL" pnpm exec tsx scripts/maintenance/deploy-blank-price-migrations.ts --check-applied

echo "==> [5/9] 构建生产包"
pnpm build
for artifact in node_modules generated .next; do
  if [ ! -d "$artifact" ]; then
    echo >&2 "候选目录缺少 ${artifact}，停止发布（尚未进入停机窗口）"
    exit 1
  fi
done
cd "$PROJECT_DIR"
# 构建耗时较长，停机前再次确认部署目录未被改动、本机的 PM2 配置仍可加载。
assert_live_tree_can_advance
assert_pm2_config_loads

echo "==> [6/9] 停止 Web 与 worker，进入数据库迁移窗口"
DEPLOYMENT_QUIESCED=1
stop_process_if_registered "$WEB_APP_NAME"
stop_process_if_registered "$LIGHT_WORKER_NAME"
stop_process_if_registered "$HEAVY_WORKER_NAME"
assert_process_stopped "$WEB_APP_NAME"
assert_process_stopped "$LIGHT_WORKER_NAME"
assert_process_stopped "$HEAVY_WORKER_NAME"

echo "==> [7/9] 切换到新版本并执行数据库迁移（migrate deploy，无新迁移则 no-op）"
switch_to_candidate
DATABASE_URL="$RELEASE_DATABASE_URL" pnpm exec prisma migrate deploy

echo "==> [8/9] 启动新版本 Web 与 worker"
# 不把数据库地址写进 PM2 记录，运行进程始终以环境文件为准。
env -u DATABASE_URL pm2 startOrReload deploy/ecosystem.config.cjs --update-env

echo "==> [9/9] 等待应用就绪并探活…"
ok=0
if wait_until_ready; then ok=1; fi

if [ "$ok" = "1" ]; then
  assert_web_loopback_binding
  assert_deploy_jobs_gate
  DEPLOYMENT_QUIESCED=0
  echo "✅ 部署成功：$PREV_COMMIT → ${NEW_COMMIT}，就绪与通知门禁通过。"
  if ! git worktree remove --force "$CANDIDATE_DIR"; then
    echo >&2 "提示：未能删除 ${CANDIDATE_DIR}（其中是旧版本的依赖和构建文件），不影响本次发布，可手动删除。"
  fi
else
  echo >&2 "❌ 健康检查未通过。查日志：pm2 logs print-shop-erp --lines 50"
  false
fi
