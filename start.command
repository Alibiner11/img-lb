#!/usr/bin/env bash

set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$PROJECT_ROOT"

if ! command -v npm >/dev/null 2>&1; then
  echo "未找到 npm。请先安装 Node.js（LTS 版本）后再运行此脚本。"
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "首次启动：正在安装前端依赖…"
  npm install
fi

DEV_PORT=1420

project_vite_pid() {
  local pid="$1"
  local command

  command="$(ps -p "$pid" -o command= 2>/dev/null || true)"
  [[ "$command" == *"$PROJECT_ROOT/node_modules/.bin/vite"* ]]
}

project_tauri_is_ancestor() {
  local pid="$1"
  local parent command

  while [ "$pid" -gt 1 ] 2>/dev/null; do
    command="$(ps -p "$pid" -o command= 2>/dev/null || true)"
    if [[ "$command" == *"$PROJECT_ROOT/node_modules/.bin/tauri dev"* ]]; then
      return 0
    fi

    parent="$(ps -p "$pid" -o ppid= 2>/dev/null | tr -d ' ' || true)"
    [ -n "$parent" ] && [ "$parent" != "$pid" ] || break
    pid="$parent"
  done

  return 1
}

wait_for_port_to_close() {
  local attempts=0

  while lsof -nP -iTCP:"$DEV_PORT" -sTCP:LISTEN >/dev/null 2>&1; do
    attempts=$((attempts + 1))
    if [ "$attempts" -ge 50 ]; then
      return 1
    fi
    sleep 0.1
  done
}

# Tauri starts Vite through beforeDevCommand. A second click must not try to
# start another Vite on the same fixed port while this project's app is open.
listeners="$(lsof -nP -t -iTCP:"$DEV_PORT" -sTCP:LISTEN 2>/dev/null || true)"
if [ -n "$listeners" ]; then
  while IFS= read -r pid; do
    [ -n "$pid" ] || continue

    if ! project_vite_pid "$pid"; then
      echo "无法启动：端口 ${DEV_PORT} 正被其他程序（PID ${pid}）占用。"
      echo "请先关闭该程序后，再点击此启动脚本。"
      exit 1
    fi

    if project_tauri_is_ancestor "$pid"; then
      echo "Canvas Lab 已在运行中（开发服务器端口 ${DEV_PORT}）。"
      echo "已保留现有窗口；无需重复启动。"
      exit 0
    fi

    echo "检测到本项目遗留的 Vite 开发服务器（PID ${pid}），正在安全关闭…"
    kill "$pid"
  done <<< "$listeners"

  if ! wait_for_port_to_close; then
    echo "遗留开发服务器未能在 5 秒内关闭；为避免影响其他进程，已停止启动。"
    exit 1
  fi
fi

echo "正在启动 Canvas Lab 桌面开发环境…"
exec npm run tauri dev
