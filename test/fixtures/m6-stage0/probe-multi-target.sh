#!/bin/bash
# m6-stage0 补充探针：svn proplist --xml --verbose 一次传入多个目标时的输出形态。
# 属性编辑面板按「target 不超过一个」严格解析，多目标是拒绝样例；属性主探针的
# 第 P10 步虽然传了两个路径，但第二个目标没有属性，实际只输出了 1 个 target。
#
# 用法：bash probe-multi-target.sh
# 可重复运行：每次先删除 $WORK_DIR/v1x 重建夹具；产物写入 $WORK_DIR/out/v1x。
#
# 约定同 probe-props-locks.sh：svn 调用一律经 env.sh 的 s()，带隔离的 --config-dir，
# 不触碰 ~/.subversion；svnadmin 本地仓库操作经 admin()。

set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/env.sh"
use_cfg props-multi
export OUT_DIR="$WORK_DIR/out/v1x"
mkdir -p "$OUT_DIR"

ROOT="$WORK_DIR/v1x"
REPO_URL="file://$ROOT/repo"
rm -rf "$ROOT"
mkdir -p "$ROOT/seed/docs" "$ROOT/seed/empty"
printf 'hello\n' > "$ROOT/seed/a.txt"
printf 'doc\n' > "$ROOT/seed/docs/d.txt"

admin create "$ROOT/repo"
run seed-import s import -q -m "r1: skeleton" "$ROOT/seed" "$REPO_URL"
run P10b-co s checkout -q "$REPO_URL" "$ROOT/wc"
run P10b-set-file s propset -q p-file v-file -- "$ROOT/wc/a.txt"
run P10b-set-dir s propset -q p-dir v-dir -- "$ROOT/wc/docs"

# 两个目标都有属性：输出两个 target（绝对路径形态）
run P10b-both s proplist --xml --verbose --depth empty -- "$ROOT/wc/a.txt" "$ROOT/wc/docs"
# 产品形态：以工作副本根为工作目录传相对路径，path 原样回显相对路径
(cd "$ROOT/wc" && run P10b-rel s proplist --xml --verbose --depth empty -- a.txt docs)
# 第二个目标没有属性：只输出有属性的那个
(cd "$ROOT/wc" && run P10b-second-empty s proplist --xml --verbose --depth empty -- a.txt empty)
# 第一个目标没有属性：同样只输出一个 target
(cd "$ROOT/wc" && run P10b-first-empty s proplist --xml --verbose --depth empty -- empty a.txt)
# 同一目标传入两次：target 的数量随传入次数
(cd "$ROOT/wc" && run P10b-dup s proplist --xml --verbose --depth empty -- a.txt a.txt)
# 多个目标里有一个不存在
(cd "$ROOT/wc" && run P10b-missing s proplist --xml --verbose --depth empty -- a.txt no-such-file)
# 单个有属性的目标，作为严格解析的通过样例
(cd "$ROOT/wc" && run P10b-single s proplist --xml --verbose --depth empty -- a.txt)

for tag in P10b-both P10b-rel P10b-second-empty P10b-first-empty P10b-dup P10b-missing P10b-single; do
  both "$tag"
done
echo "--- target 数量"
for tag in P10b-both P10b-rel P10b-second-empty P10b-first-empty P10b-dup P10b-single; do
  printf '%s targets=%s\n' "$tag" "$(grep -c '<target' "$OUT_DIR/$tag.out")"
done
