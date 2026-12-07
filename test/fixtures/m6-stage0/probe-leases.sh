#!/bin/bash
# 租约继承核验探针入口：准备隔离的 svn 配置目录与输出目录后调用 Node 主脚本。
# 用法：test/fixtures/m6-stage0/probe-leases.sh
#   （无参数）运行观察者主流程（R1-R4 全量编排）；
#   或透传子命令与参数给 probe-leases.mjs（hold-repo / host-svnmucc / host-export）。
set -euo pipefail
source "$(dirname "$0")/env.sh"
use_cfg leases
export OUT_DIR="$WORK_DIR/out/v5"
export ROOT="$WORK_DIR/v5"
export M6_SVNLOOK=${M6_SVNLOOK:-$(command -v svnlook)}
# env.sh 未定义 M6_NODE 时直接用 PATH 上的 node。
export M6_NODE=${M6_NODE:-$(command -v node)}
mkdir -p "$OUT_DIR"
exec "$M6_NODE" "$(dirname "$0")/probe-leases.mjs" "$@"
