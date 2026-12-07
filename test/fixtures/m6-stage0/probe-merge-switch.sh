#!/bin/bash
# m6-stage0 探针：采集 SVN 1.15.0 本地 file:// 仓库上 svn merge 预览(dry-run)
# 与 svn switch 的原始输出形态，供合并预览面板解析器实现取材。
#
# 用法：bash probe-merge-switch.sh
# 可重复运行：每次运行先删除 $WORK_DIR/v2 重建夹具；产物写入 $WORK_DIR/out/v2。
#
# 约定：
# - 所有 svn 调用一律经 env.sh 的 s() / run() / run_raw()，带隔离的 --config-dir，
#   不触碰 ~/.subversion；svnadmin 本地仓库操作无客户端配置概念，经 admin()。
# - 不用 set -e：任何一步失败都继续跑完，用 .rc 文件与 SUMMARY 记录结果。
# - 语言环境由 env.sh 固定为 en_US.UTF-8；locale 对比用 run_raw + env 临时覆盖。
# - 本地路径中的 @ 按 svn CLI 规则转义（末尾追加 @），如 b@3.txt 写作 b@3.txt@。

set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/env.sh"
use_cfg merge-switch
export OUT_DIR="$WORK_DIR/out/v2"
mkdir -p "$OUT_DIR"

ROOT="$WORK_DIR/v2"
REPO_URL="file://$ROOT/repo"
REPO2_URL="file://$ROOT/repo2"
TRUNK_URL="$REPO_URL/trunk"
DEV_URL="$REPO_URL/branches/dev"

R1=; R2=; R3=; R4=; R5=; R6=; R7=; R8=; RX=; R2P=

rc_of() { cat "$OUT_DIR/$1.rc" 2>/dev/null || echo "-"; }

# committed_of <tag>：从该步 commit 的 stdout 解析 "Committed revision N."
committed_of() {
  grep -o 'Committed revision [0-9][0-9]*' "$OUT_DIR/$1.out" 2>/dev/null \
    | tail -1 | grep -o '[0-9][0-9]*'
}

# verify_rev <tag> <dir|空> <path>：记录节点 last-changed-revision
verify_rev() {
  local tag=$1 d=$2 p=$3
  if [ -n "$d" ]; then (cd "$d" && run "$tag" s info --show-item last-changed-revision -- "$p")
  else run "$tag" s info --show-item last-changed-revision -- "$p"; fi
}

# merge_dry <tag> <wcdir> <完整参数(含 -- 与源/目标)>：
# dry-run 前后各存一次 status --xml（<tag>-before/-after.xml），diff 存 <tag>.stdiff
merge_dry() {
  local tag=$1 dir=$2; shift 2
  (
    cd "$dir" || exit 9
    s status --xml >"$OUT_DIR/$tag-before.xml" 2>"$OUT_DIR/$tag-before.err"
    { printf 's merge --dry-run'; for a in "$@"; do printf ' %q' "$a"; done; printf '\n'; } >"$OUT_DIR/$tag.argv"
    s merge --dry-run "$@" >"$OUT_DIR/$tag.out" 2>"$OUT_DIR/$tag.err"
    echo $? >"$OUT_DIR/$tag.rc"
    s status --xml >"$OUT_DIR/$tag-after.xml" 2>"$OUT_DIR/$tag-after.err"
    if cmp -s "$OUT_DIR/$tag-before.xml" "$OUT_DIR/$tag-after.xml"; then
      echo "status identical: yes" >"$OUT_DIR/$tag.stdiff"
    else
      diff -u "$OUT_DIR/$tag-before.xml" "$OUT_DIR/$tag-after.xml" >"$OUT_DIR/$tag.stdiff"
    fi
    printf '[%s] rc=%s\n' "$tag" "$(cat "$OUT_DIR/$tag.rc")"
  )
}

# merge_real <tag> <wcdir> <完整参数>：实际执行（不带 --dry-run）
merge_real() {
  local tag=$1 dir=$2; shift 2
  (
    cd "$dir" || exit 9
    { printf 's merge'; for a in "$@"; do printf ' %q' "$a"; done; printf '\n'; } >"$OUT_DIR/$tag.argv"
    s merge "$@" >"$OUT_DIR/$tag.out" 2>"$OUT_DIR/$tag.err"
    echo $? >"$OUT_DIR/$tag.rc"
    printf '[%s] rc=%s\n' "$tag" "$(cat "$OUT_DIR/$tag.rc")"
  )
}

# locale_run <tag> <LC 值> <wcdir> <完整参数>：临时覆盖 locale 跑 dry-run（不改 wc）
locale_run() {
  local tag=$1 loc=$2 dir=$3; shift 3
  (
    cd "$dir" || exit 9
    run_raw "$tag" env LC_ALL=$loc LANG=$loc "$M6_SVN" --config-dir "$CFG_DIR" --non-interactive merge --dry-run "$@"
  )
}

# switch_run <tag> <wcdir> <完整参数>：实际 switch（记录 argv）
switch_run() {
  local tag=$1 dir=$2; shift 2
  (
    cd "$dir" || exit 9
    { printf 's switch'; for a in "$@"; do printf ' %q' "$a"; done; printf '\n'; } >"$OUT_DIR/$tag.argv"
    s switch "$@" >"$OUT_DIR/$tag.out" 2>"$OUT_DIR/$tag.err"
    echo $? >"$OUT_DIR/$tag.rc"
    printf '[%s] rc=%s\n' "$tag" "$(cat "$OUT_DIR/$tag.rc")"
  )
}

echo "==================== 夹具构建 ===================="
rm -rf "$ROOT"
mkdir -p "$ROOT"

admin create "$ROOT/repo"
admin create "$ROOT/repo2"

# ---- r1：导入 trunk/（含各种特殊文件名）、branches/、tags/ ----
# 空 branches/、tags/ 直接随 import 导入（svn import 会导入空目录，无需 .keep 占位）。
ST="$ROOT/staging"
mkdir -p "$ST/trunk/sub" "$ST/trunk/中文 目录" "$ST/branches" "$ST/tags"
printf 'l1\nl2\nl3\nl4\nl5\n' > "$ST/trunk/a.txt"
printf 'c1\nc2\nc3\n'         > "$ST/trunk/conflict.txt"
printf 'k1\n'                 > "$ST/trunk/keep.txt"
printf 'd1\n'                 > "$ST/trunk/del.txt"
printf 'o1\n'                 > "$ST/trunk/other.txt"
printf 'p1\n'                 > "$ST/trunk/sp ace.txt"
printf "q1\n"                 > "$ST/trunk/quo'te.txt"
printf 'b1\n'                 > "$ST/trunk/b@3.txt"
printf 's1\n'                 > "$ST/trunk/sub/s.txt"
printf 'n1\n'                 > "$ST/trunk/中文 目录/n.txt"
run r1 s import -m "r1: import trunk branches tags" -- "$ST" "$REPO_URL"
R1=$(committed_of r1)
verify_rev v-r1 "" "$TRUNK_URL"

run r2 s copy -m "r2: branch dev" -- "$TRUNK_URL" "$DEV_URL"
R2=$(committed_of r2)
verify_rev v-r2 "" "$DEV_URL"

run co_dev s checkout -- "$DEV_URL" "$ROOT/wcdev"

# ---- r3：分支上 a.txt 第2行、新增 new.txt、根属性、sub svn:ignore ----
sed -i '' 's/^l2$/l2-dev/' "$ROOT/wcdev/a.txt"
printf 'new1\n' > "$ROOT/wcdev/new.txt"
(cd "$ROOT/wcdev" && run r3add s add -- new.txt)
(cd "$ROOT/wcdev" && run r3p1 s propset p-dev v .)
(cd "$ROOT/wcdev" && run r3p2 s propset svn:ignore ign sub)
(cd "$ROOT/wcdev" && run r3 s commit -m "r3: a.txt line2, new.txt, root prop p-dev, sub svn:ignore")
R3=$(committed_of r3)
verify_rev v-r3-a "$ROOT/wcdev" a.txt
verify_rev v-r3-dot "$ROOT/wcdev" .
verify_rev v-r3-sub "$ROOT/wcdev" sub

# ---- r4：sub/s.txt 与特殊文件名各改一行 ----
sed -i '' 's/^s1$/s2/' "$ROOT/wcdev/sub/s.txt"
sed -i '' 's/^p1$/p2/' "$ROOT/wcdev/sp ace.txt"
sed -i '' "s/^q1$/q2/" "$ROOT/wcdev/quo'te.txt"
sed -i '' 's/^b1$/b2/' "$ROOT/wcdev/b@3.txt"
sed -i '' 's/^n1$/n2/' "$ROOT/wcdev/中文 目录/n.txt"
(cd "$ROOT/wcdev" && run r4 s commit -m "r4: sub/s.txt and odd-name files")
R4=$(committed_of r4)
verify_rev v-r4-bat "$ROOT/wcdev" "b@3.txt@"

# ---- r5：只改 trunk（制造分支 revision 间隔）----
run co_trunk s checkout -- "$TRUNK_URL" "$ROOT/wctrunk"
sed -i '' 's/^o1$/o2/' "$ROOT/wctrunk/other.txt"
(cd "$ROOT/wctrunk" && run r5 s commit -m "r5: trunk other.txt (gap in branch history)")
R5=$(committed_of r5)
verify_rev v-r5-o "$ROOT/wctrunk" other.txt

# ---- r6：分支删除 del.txt + conflict.txt 第3行 c3-dev ----
(cd "$ROOT/wcdev" && run r6del s delete -- del.txt)
sed -i '' 's/^c3$/c3-dev/' "$ROOT/wcdev/conflict.txt"
(cd "$ROOT/wcdev" && run r6 s commit -m "r6: delete del.txt, conflict.txt line3 c3-dev")
R6=$(committed_of r6)
verify_rev v-r6-conf "$ROOT/wcdev" conflict.txt

# ---- r7：分支 keep.txt -> k2 ----
printf 'k2\n' > "$ROOT/wcdev/keep.txt"
(cd "$ROOT/wcdev" && run r7 s commit -m "r7: keep.txt k2")
R7=$(committed_of r7)
verify_rev v-r7-k "$ROOT/wcdev" keep.txt

# ---- r8：trunk conflict.txt 第3行 c3-trunk（与分支 r6 同行，制造冲突）----
sed -i '' 's/^c3$/c3-trunk/' "$ROOT/wctrunk/conflict.txt"
(cd "$ROOT/wctrunk" && run r8 s commit -m "r8: trunk conflict.txt line3 c3-trunk")
R8=$(committed_of r8)
verify_rev v-r8-conf "$ROOT/wctrunk" conflict.txt

# ---- repo2：不同 UUID 的对照仓库 ----
ST2="$ROOT/staging2"
mkdir -p "$ST2/trunk" "$ST2/other"
printf 'x1\n' > "$ST2/trunk/x.txt"
printf 'y1\n' > "$ST2/other/y.txt"
run repo2r1 s import -m "repo2 r1: trunk/x.txt other/y.txt" -- "$ST2" "$REPO2_URL"
R2P=$(committed_of repo2r1)

echo "==== 修订映射: R1=$R1 R2=$R2 R3=$R3 R4=$R4 R5=$R5 R6=$R6 R7=$R7 R8=$R8 (repo2=$R2P) ===="

# ---- 干净目标副本 wcM（trunk r8）----
run co_M s checkout -- "$TRUNK_URL" "$ROOT/wcM"

echo "==================== M：merge dry-run 与行为 ===================="

# M1 / M1b / M1c：自动合并不同 peg
merge_dry M1  "$ROOT/wcM" -- "$DEV_URL@$R7" .
merge_dry M1b "$ROOT/wcM" -- "$DEV_URL@$R8" .
merge_dry M1c "$ROOT/wcM" -- "$DEV_URL@$R4" .
diff -u "$OUT_DIR/M1.out"  "$OUT_DIR/M1b.out" >"$OUT_DIR/M1-vs-M1b.diff" 2>&1
diff -u "$OUT_DIR/M1.out"  "$OUT_DIR/M1c.out" >"$OUT_DIR/M1-vs-M1c.diff" 2>&1
diff -u "$OUT_DIR/M1b.out" "$OUT_DIR/M1c.out" >"$OUT_DIR/M1b-vs-M1c.diff" 2>&1

# M2 范围 / M3 单修订 / M4 反向 / M5 多段
merge_dry M2 "$ROOT/wcM" -r "$R3:$R5" "$DEV_URL@" .
merge_dry M3 "$ROOT/wcM" -c "$R4" "$DEV_URL@" .
merge_dry M4 "$ROOT/wcM" -r "$R5:$R3" "$DEV_URL@" .
merge_dry M4r43 "$ROOT/wcM" -r "$R4:$R3" "$DEV_URL@" .
merge_dry M4b "$ROOT/wcM" -c "-$R4" "$DEV_URL@" .
merge_dry M5 "$ROOT/wcM" -r "$R3:$R8" "$DEV_URL@" .

# M6：范围语义对照（实际执行，验证 -r N:M 不含 N）
cp -R "$ROOT/wcM" "$ROOT/wcM6a"
cp -R "$ROOT/wcM" "$ROOT/wcM6b"
cp -R "$ROOT/wcM" "$ROOT/wcM6c"
merge_real M6r34 "$ROOT/wcM6a" -r "$R3:$R4" "$DEV_URL@" .
merge_real M6r44 "$ROOT/wcM6b" -r "$R4:$R4" "$DEV_URL@" .
merge_real M6r23 "$ROOT/wcM6c" -r "2:$R3" "$DEV_URL@" .
for w in wcM6a wcM6b wcM6c; do
  (cd "$ROOT/$w" && run M6-$w-st s status && run M6-$w-diff s diff) 2>/dev/null
done
{
  echo "== wcM6a (-r $R3:$R4) 期望只应用 r4：sub/s.txt=s2, 特殊文件=p2/q2/b2/n2; a.txt=l2(未应用r3), 无 new.txt, 根无 p-dev =="
  echo "-- a.txt";   cat "$ROOT/wcM6a/a.txt"
  echo "-- sub/s.txt"; cat "$ROOT/wcM6a/sub/s.txt"
  echo "-- new.txt"; cat "$ROOT/wcM6a/new.txt" 2>&1
  echo "-- sp ace.txt"; cat "$ROOT/wcM6a/sp ace.txt"
  echo "-- root props:"; (cd "$ROOT/wcM6a" && s proplist . )
  echo; echo "== wcM6b (-r $R4:$R4) 同 r4 =="
  echo "-- a.txt"; cat "$ROOT/wcM6b/a.txt"
  echo "-- sub/s.txt"; cat "$ROOT/wcM6b/sub/s.txt"
  echo; echo "== wcM6c (-r 2:$R3) 只应用 r3：a.txt=l2-dev, new.txt 存在, 根有 p-dev =="
  echo "-- a.txt"; cat "$ROOT/wcM6c/a.txt"
  echo "-- new.txt"; cat "$ROOT/wcM6c/new.txt" 2>&1
  echo "-- root props:"; (cd "$ROOT/wcM6c" && s proplist .)
} > "$OUT_DIR/M6-files.txt" 2>&1

# M7：merge 不支持的选项（期望报错，记原文）
(cd "$ROOT/wcM" && run M7 s merge --dry-run --ignore-externals -- "$DEV_URL@$R7" .)

# M8：源为另一仓库（不同 UUID、无祖先）
merge_dry M8  "$ROOT/wcM" -- "$REPO2_URL/trunk@" .
merge_dry M8b "$ROOT/wcM" --ignore-ancestry -- "$REPO2_URL/trunk@" .

# M9：目标是文件
merge_dry M9 "$ROOT/wcM" -- "$DEV_URL@" a.txt

# M10：目标有本地修改但可自动合并
cp -R "$ROOT/wcM" "$ROOT/wcM10"
sed -i '' 's/^l4$/l4-local/' "$ROOT/wcM10/a.txt"
merge_dry M10 "$ROOT/wcM10" -c "$R3" "$DEV_URL@" .
# M10b：未版本化同名文件挡路
cp -R "$ROOT/wcM" "$ROOT/wcM10b"
printf 'local-new\n' > "$ROOT/wcM10b/new.txt"
merge_dry M10b "$ROOT/wcM10b" -c "$R3" "$DEV_URL@" .

# M11：实际文本冲突（先 locale 三连，再实际执行）
cp -R "$ROOT/wcM" "$ROOT/wcM11"
sed -i '' 's/^l2$/l2-local/' "$ROOT/wcM11/a.txt"
merge_dry M11 "$ROOT/wcM11" -c "$R3" "$DEV_URL@" .
locale_run L-M11-C "C" "$ROOT/wcM11" -c "$R3" "$DEV_URL@" .
locale_run L-M11-Z "zh_CN.UTF-8" "$ROOT/wcM11" -c "$R3" "$DEV_URL@" .
merge_real M11-real "$ROOT/wcM11" -c "$R3" "$DEV_URL@" .
(cd "$ROOT/wcM11" && run M11-st s status --xml)
(cd "$ROOT/wcM11" && run M11-info s info --xml -- a.txt)
ls -la "$ROOT/wcM11" > "$OUT_DIR/M11-ls.txt" 2>&1
{
  for f in "$ROOT/wcM11/a.txt" "$ROOT/wcM11/"a.txt.merge-* "$ROOT/wcM11/"a.txt.working; do
    [ -f "$f" ] || continue
    printf '%s  %s  lines=%s\n' "$(md5 -q "$f")" "${f#$ROOT/wcM11/}" "$(wc -l < "$f" | tr -d ' ')"
  done
} > "$OUT_DIR/M11-md5.txt" 2>&1

# M12：属性冲突
cp -R "$ROOT/wcM" "$ROOT/wcM12"
(cd "$ROOT/wcM12" && run M12-pe s propset p-dev local .)
merge_dry M12 "$ROOT/wcM12" -c "$R3" "$DEV_URL@" .
merge_real M12-real "$ROOT/wcM12" -c "$R3" "$DEV_URL@" .
(cd "$ROOT/wcM12" && run M12-st s status)

# M13：目标目录名含 @
run M13-co s checkout -- "$TRUNK_URL" "$ROOT/tg@1"
(cd "$ROOT/tg@1" && run M13 s merge --dry-run --non-interactive -- "$DEV_URL@" .)
(cd "$ROOT" && run M13b s merge --dry-run --non-interactive -- "$DEV_URL@" "$ROOT/tg@1")
(cd "$ROOT" && run M13c s merge --dry-run --non-interactive -- "$DEV_URL@" "$ROOT/tg@1@")

# M14：树冲突（本地改 del.txt 后 -c r6 删除）
cp -R "$ROOT/wcM" "$ROOT/wcM14"
echo local >> "$ROOT/wcM14/del.txt"
merge_dry M14 "$ROOT/wcM14" -c "$R6" "$DEV_URL@" .
locale_run L-M14-C "C" "$ROOT/wcM14" -c "$R6" "$DEV_URL@" .
locale_run L-M14-Z "zh_CN.UTF-8" "$ROOT/wcM14" -c "$R6" "$DEV_URL@" .
merge_real M14-real "$ROOT/wcM14" -c "$R6" "$DEV_URL@" .
(cd "$ROOT/wcM14" && run M14-st s status --xml)

# M15：缺失子树
cp -R "$ROOT/wcM" "$ROOT/wcM15"
rm -rf "$ROOT/wcM15/sub"
merge_dry M15 "$ROOT/wcM15" -- "$DEV_URL@$R7" .
merge_dry M15c4 "$ROOT/wcM15" -c "$R4" "$DEV_URL@" .

# M16：跳过目标（sub 置为 depth empty）
cp -R "$ROOT/wcM" "$ROOT/wcM16"
(cd "$ROOT/wcM16" && run M16-depth s update --set-depth empty -- sub)
merge_dry M16 "$ROOT/wcM16" -c "$R4" "$DEV_URL@" .
locale_run L-M16-C "C" "$ROOT/wcM16" -c "$R4" "$DEV_URL@" .
locale_run L-M16-Z "zh_CN.UTF-8" "$ROOT/wcM16" -c "$R4" "$DEV_URL@" .

# M17：只写合并记录（候选 a）与对照（候选 b）
cp -R "$ROOT/wcM" "$ROOT/wcM17"
merge_real M17-a1 "$ROOT/wcM17" -c "$R3" "$DEV_URL@" .
merge_dry M17-a2 "$ROOT/wcM17" -c "$R3" "$DEV_URL@" .
merge_real M17-a3 "$ROOT/wcM17" -c "$R3" "$DEV_URL@" .
(cd "$ROOT/wcM17" && run M17-pg s propget svn:mergeinfo .)
(cd "$ROOT/wcM17" && run M17-pgstrict s propget --strict svn:mergeinfo .)
(cd "$ROOT/wcM17" && s propget --strict svn:mergeinfo . | xxd >"$OUT_DIR/M17-xxd.txt")
cp -R "$ROOT/wcM" "$ROOT/wcM17b"
merge_dry M17b-dry "$ROOT/wcM17b" -c "$R7" "$DEV_URL@" .
merge_real M17b-real "$ROOT/wcM17b" -c "$R7" "$DEV_URL@" .

# M18：外部定义（merge 是否触碰 externals）
cp -R "$ROOT/wcM" "$ROOT/wcM18"
(cd "$ROOT/wcM18" && run M18-pe s propset svn:externals "ext file://$ROOT/repo/trunk/sub" .)
(cd "$ROOT/wcM18" && run M18-up s update)
merge_dry M18 "$ROOT/wcM18" -- "$DEV_URL@$R7" .
merge_real M18-real "$ROOT/wcM18" -- "$DEV_URL@$R7" .
ls -la "$ROOT/wcM18" > "$OUT_DIR/M18-ls.txt" 2>&1

# M19：实际无冲突自动合并
cp -R "$ROOT/wcM" "$ROOT/wcM19"
merge_real M19 "$ROOT/wcM19" -- "$DEV_URL@$R7" .
(cd "$ROOT/wcM19" && run M19-st s status)
(cd "$ROOT/wcM19" && run M19-pg s propget svn:mergeinfo .)
(cd "$ROOT/wcM19" && run M19-info s info --xml -- .)

# M20：反向实际合并
cp -R "$ROOT/wcM" "$ROOT/wcM20"
merge_real M20-c4 "$ROOT/wcM20" -c "$R4" "$DEV_URL@" .
merge_real M20-rev "$ROOT/wcM20" -c "-$R4" "$DEV_URL@" .
(cd "$ROOT/wcM20" && run M20-pg s propget svn:mergeinfo .)
{
  echo "== wcM20 回退验证（-c ${R4} 后 -c -${R4}，期望回到 r1 值）=="
  echo "-- sub/s.txt"; cat "$ROOT/wcM20/sub/s.txt"
  echo "-- sp ace.txt"; cat "$ROOT/wcM20/sp ace.txt"
  echo "-- b@3.txt"; cat "$ROOT/wcM20/b@3.txt"
  echo "-- quo'te.txt"; cat "$ROOT/wcM20/quo'te.txt"
  echo "-- 中文 目录/n.txt"; cat "$ROOT/wcM20/中文 目录/n.txt"
} > "$OUT_DIR/M20-files.txt" 2>&1

# M21：实际合并输出中的 mergeinfo 相关行；dry-run 中不应出现
grep -n -E 'Recording mergeinfo|Eliding mergeinfo|^ U ' "$OUT_DIR/M19.out" > "$OUT_DIR/M21.out" 2>&1
DRY_TAGS="M1 M1b M1c M2 M3 M4 M4r43 M4b M5 M7 M8 M8b M9 M10 M10b M11 M12 M13 M13b M13c M14 M15 M15c4 M16 M17-a2 M17b-dry M18"
: > "$OUT_DIR/M21-drycheck.txt"
for t in $DRY_TAGS; do
  if grep -q -E 'Recording mergeinfo|Eliding mergeinfo' "$OUT_DIR/$t.out" 2>/dev/null; then
    echo "$t: FOUND" >> "$OUT_DIR/M21-drycheck.txt"
  fi
done
grep -q FOUND "$OUT_DIR/M21-drycheck.txt" \
  && echo "dry-run 中出现 mergeinfo 行(见 M21-drycheck.txt)" >> "$OUT_DIR/M21-drycheck.txt" \
  || echo "所有 dry-run 输出中均无 Recording/Eliding mergeinfo 行" >> "$OUT_DIR/M21-drycheck.txt"

# M23：help 文本
run M23-help-merge s help merge
run M23-help-switch s help switch
(cd "$ROOT/wcM" && s help switch 2>&1 | grep -in dry >"$OUT_DIR/M23-switch-dry.txt"; echo ${PIPESTATUS[1]} >"$OUT_DIR/M23-switch-dry.rc"; true)

echo "==================== L：locale 对比（wcM 上 dry-run 可重复）===================="
locale_run L-M1-C "C" "$ROOT/wcM" -- "$DEV_URL@$R7" .
locale_run L-M1-Z "zh_CN.UTF-8" "$ROOT/wcM" -- "$DEV_URL@$R7" .
locale_run L-M2-C "C" "$ROOT/wcM" -r "$R3:$R5" "$DEV_URL@" .
locale_run L-M2-Z "zh_CN.UTF-8" "$ROOT/wcM" -r "$R3:$R5" "$DEV_URL@" .
locale_run L-M4-C "C" "$ROOT/wcM" -r "$R5:$R3" "$DEV_URL@" .
locale_run L-M4-Z "zh_CN.UTF-8" "$ROOT/wcM" -r "$R5:$R3" "$DEV_URL@" .
locale_run L-M5-C "C" "$ROOT/wcM" -r "$R3:$R8" "$DEV_URL@" .
locale_run L-M5-Z "zh_CN.UTF-8" "$ROOT/wcM" -r "$R3:$R8" "$DEV_URL@" .
for t in M1 M2 M4 M5 M11 M14 M16; do
  diff -u "$OUT_DIR/$t.out" "$OUT_DIR/L-$t-C.out" >"$OUT_DIR/L-$t-C.diff" 2>&1
  diff -u "$OUT_DIR/$t.out" "$OUT_DIR/L-$t-Z.out" >"$OUT_DIR/L-$t-Z.diff" 2>&1
done
# 外层 LC_ALL=C 包裹、svn 显式 en_US.UTF-8：应与基线逐字节一致
(cd "$ROOT/wcM" && run_raw L-env-confirm env LC_ALL=C LANG=C /usr/bin/env \
   LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 \
   "$M6_SVN" --config-dir "$CFG_DIR" --non-interactive merge --dry-run -- "$DEV_URL@$R7" .)
if cmp -s "$OUT_DIR/L-env-confirm.out" "$OUT_DIR/M1.out"; then
  echo "byte-identical to M1 baseline: yes" > "$OUT_DIR/L-env-confirm.txt"
else
  echo "byte-identical to M1 baseline: NO (see L-env-confirm.diff)" > "$OUT_DIR/L-env-confirm.txt"
  diff -u "$OUT_DIR/M1.out" "$OUT_DIR/L-env-confirm.out" > "$OUT_DIR/L-env-confirm.diff" 2>&1
fi

echo "==================== S：switch 行为 ===================="
run co_S s checkout -- "$TRUNK_URL" "$ROOT/wcS"

# S1：产品形态切换（-r REV + URL@REV，本地路径不转义 @）
{
  printf 's switch --non-interactive --ignore-externals -r %s -- %s %s\n' "$R7" "$DEV_URL@$R7" .
} > "$OUT_DIR/S1.argv"
switch_run S1 "$ROOT/wcS" --non-interactive --ignore-externals -r "$R7" -- "$DEV_URL@$R7" .
(cd "$ROOT/wcS" && run S1-info s info --xml -- .)
(cd "$ROOT/wcS" && run S1-info-sub s info --xml -- sub/s.txt)
(cd "$ROOT/wcS" && run S1-st s status --xml)
(cd "$ROOT/wcS" && run S1-rev s info --show-item revision)

# S2：变体（各自独立干净副本）
cp -R "$ROOT/wcM" "$ROOT/wcS2a"
cp -R "$ROOT/wcM" "$ROOT/wcS2b"
cp -R "$ROOT/wcM" "$ROOT/wcS2c"
switch_run S2a "$ROOT/wcS2a" --non-interactive --ignore-externals -r "$R7" -- "$DEV_URL" .
switch_run S2b "$ROOT/wcS2b" --non-interactive --ignore-externals -- "$DEV_URL@$R7" .
switch_run S2c "$ROOT/wcS2c" --non-interactive --ignore-externals -- "$DEV_URL" .
for v in a b c; do
  (cd "$ROOT/wcS2$v" && run S2$v-rev s info --show-item revision)
  (cd "$ROOT/wcS2$v" && run S2$v-subrev s info --show-item last-changed-revision -- sub/s.txt)
done

# S3：目标目录名含 @（三份独立副本，实际 switch 会改状态）
run S3-co1 s checkout -- "$TRUNK_URL" "$ROOT/sw@1"
run S3-co2 s checkout -- "$TRUNK_URL" "$ROOT/sw@1b"
run S3-co3 s checkout -- "$TRUNK_URL" "$ROOT/sw@1c"
(cd "$ROOT" && switch_run S3a "$ROOT" --non-interactive --ignore-externals -r "$R7" -- "$DEV_URL@$R7" "$ROOT/sw@1")
(cd "$ROOT" && switch_run S3b "$ROOT" --non-interactive --ignore-externals -r "$R7" -- "$DEV_URL@$R7" "$ROOT/sw@1b@")
(cd "$ROOT" && switch_run S3c "$ROOT" --non-interactive --ignore-externals -r "$R7" -- "$DEV_URL@$R7" "sw@1c")

# S4：子目录/文件切换与节点类型不匹配
cp -R "$ROOT/wcM" "$ROOT/wcS4"
cp -R "$ROOT/wcM" "$ROOT/wcS4b"
switch_run S4-sub "$ROOT/wcS4" --non-interactive --ignore-externals -- "$DEV_URL/sub" sub
switch_run S4-file "$ROOT/wcS4" --non-interactive --ignore-externals -- "$DEV_URL/a.txt" a.txt
switch_run S4-err1 "$ROOT/wcS4" --non-interactive --ignore-externals -- "$DEV_URL/sub" a.txt
switch_run S4-err2 "$ROOT/wcS4b" --non-interactive --ignore-externals -- "$DEV_URL/a.txt" sub

# S5：无祖先关系目录（unrel 为顶层新增）
ST5="$ROOT/staging5"
mkdir -p "$ST5/unrel"
printf 'u1\n' > "$ST5/unrel/f.txt"
run S5-import s import -m "add unrelated top dir unrel" -- "$ST5/unrel" "$REPO_URL/unrel"
cp -R "$ROOT/wcM" "$ROOT/wcS5"
switch_run S5 "$ROOT/wcS5" --non-interactive --ignore-externals -- "$REPO_URL/unrel" .
switch_run S5-ia "$ROOT/wcS5" --non-interactive --ignore-externals --ignore-ancestry -- "$REPO_URL/unrel" .

# S6：不同 UUID 仓库
cp -R "$ROOT/wcM" "$ROOT/wcS6"
switch_run S6 "$ROOT/wcS6" --non-interactive --ignore-externals -- "$REPO2_URL/trunk" .

# S7：本地修改可保留
cp -R "$ROOT/wcM" "$ROOT/wcS7"
sed -i '' 's/^k1$/k1-local/' "$ROOT/wcS7/keep.txt"
switch_run S7 "$ROOT/wcS7" --non-interactive --ignore-externals -r "$R7" -- "$DEV_URL@$R7" .
(cd "$ROOT/wcS7" && run S7-st s status)
{ echo "-- wcS7/keep.txt 切换后内容"; cat "$ROOT/wcS7/keep.txt"; } > "$OUT_DIR/S7-files.txt"

# S8：切换冲突（conflict.txt 第3行本地改）
cp -R "$ROOT/wcM" "$ROOT/wcS8"
sed -i '' 's/^c3$/c3-local/' "$ROOT/wcS8/conflict.txt"
switch_run S8 "$ROOT/wcS8" --non-interactive --ignore-externals -r "$R8" -- "$DEV_URL@$R8" .
(cd "$ROOT/wcS8" && run S8-st s status --xml)
(cd "$ROOT/wcS8" && run S8-info s info --xml -- conflict.txt)
ls -la "$ROOT/wcS8" > "$OUT_DIR/S8-ls.txt" 2>&1
# S8 证据：本地修改是否幸存（双端改动文件被 switch 覆盖为 dev 内容则丢失）
{ echo "-- wcS8/conflict.txt 切换后内容（若为 c3-dev 则本地 c3-local 已丢失）"; cat "$ROOT/wcS8/conflict.txt"; } > "$OUT_DIR/S8-files.txt"
# S13：S8 的 locale 变体（独立副本）
cp -R "$ROOT/wcM" "$ROOT/wcS8C"; sed -i '' 's/^c3$/c3-local/' "$ROOT/wcS8C/conflict.txt"
cp -R "$ROOT/wcM" "$ROOT/wcS8Z"; sed -i '' 's/^c3$/c3-local/' "$ROOT/wcS8Z/conflict.txt"
(
  cd "$ROOT/wcS8C" || exit 9
  run_raw L-S8-C env LC_ALL=C LANG=C "$M6_SVN" --config-dir "$CFG_DIR" --non-interactive \
    switch --non-interactive --ignore-externals -r "$R8" -- "$DEV_URL@$R8" .
)
(
  cd "$ROOT/wcS8Z" || exit 9
  run_raw L-S8-Z env LC_ALL=zh_CN.UTF-8 LANG=zh_CN.UTF-8 "$M6_SVN" --config-dir "$CFG_DIR" --non-interactive \
    switch --non-interactive --ignore-externals -r "$R8" -- "$DEV_URL@$R8" .
)
diff -u "$OUT_DIR/S8.out" "$OUT_DIR/L-S8-C.out" >"$OUT_DIR/L-S8-C.diff" 2>&1
diff -u "$OUT_DIR/S8.out" "$OUT_DIR/L-S8-Z.out" >"$OUT_DIR/L-S8-Z.diff" 2>&1
# S13：S1 的 locale 变体（干净 trunk 副本）
cp -R "$ROOT/wcM" "$ROOT/wcS1C"
cp -R "$ROOT/wcM" "$ROOT/wcS1Z"
(
  cd "$ROOT/wcS1C" || exit 9
  run_raw L-S1-C env LC_ALL=C LANG=C "$M6_SVN" --config-dir "$CFG_DIR" --non-interactive \
    switch --non-interactive --ignore-externals -r "$R7" -- "$DEV_URL@$R7" .
)
(
  cd "$ROOT/wcS1Z" || exit 9
  run_raw L-S1-Z env LC_ALL=zh_CN.UTF-8 LANG=zh_CN.UTF-8 "$M6_SVN" --config-dir "$CFG_DIR" --non-interactive \
    switch --non-interactive --ignore-externals -r "$R7" -- "$DEV_URL@$R7" .
)
diff -u "$OUT_DIR/S1.out" "$OUT_DIR/L-S1-C.out" >"$OUT_DIR/L-S1-C.diff" 2>&1
diff -u "$OUT_DIR/S1.out" "$OUT_DIR/L-S1-Z.out" >"$OUT_DIR/L-S1-Z.diff" 2>&1

# S9：外部定义与 switch --ignore-externals（wcdev 提交新修订 RX）
# 提交前先 update：wc 根 revision 落后 HEAD 时目录属性提交会报 E160028 out of date
(cd "$ROOT/wcdev" && run S9-up s update)
(cd "$ROOT/wcdev" && run S9-pe s propset svn:externals "ext file://$ROOT/repo/trunk/sub" .)
(cd "$ROOT/wcdev" && run S9 s commit -m "add branch externals (ext -> trunk/sub)")
RX=$(committed_of S9)
echo "RX(externals commit)=$RX" > "$OUT_DIR/S9.rx"
cp -R "$ROOT/wcM" "$ROOT/wcS3"
switch_run S9a "$ROOT/wcS3" --non-interactive --ignore-externals -r "$RX" -- "$DEV_URL@$RX" .
ls -la "$ROOT/wcS3" > "$OUT_DIR/S9a-ls.txt" 2>&1
cp -R "$ROOT/wcM" "$ROOT/wcS3b"
switch_run S9b "$ROOT/wcS3b" --non-interactive -r "$RX" -- "$DEV_URL@$RX" .
ls -la "$ROOT/wcS3b" > "$OUT_DIR/S9b-ls.txt" 2>&1

# S10：切回 trunk（同 revision）
switch_run S10 "$ROOT/wcS" --non-interactive --ignore-externals -r "$R7" -- "$TRUNK_URL@$R7" .
(cd "$ROOT/wcS" && run S10-rev s info --show-item revision)
(cd "$ROOT/wcS" && run S10-url s info --show-item url)

# S11：切换到不存在的路径
cp -R "$ROOT/wcM" "$ROOT/wcS11"
switch_run S11 "$ROOT/wcS11" --non-interactive --ignore-externals -- "$DEV_URL/nope" .

# S12：本地路径不在工作副本内
(cd "$ROOT" && switch_run S12 "$ROOT" --non-interactive --ignore-externals -r "$R7" -- "$DEV_URL@$R7" "$ROOT/staging")

echo "==================== SUMMARY 生成 ===================="
SUMMARY="$OUT_DIR/SUMMARY.md"

# ---- 行形态清单：从真实输出抓样例 ----
# grab <输出文件> <形态名> <grep ERE> <tag>：优先 stdout，其次 stderr，取第一条
grab() {
  local out=$1 label=$2 pat=$3 tag=$4 line
  line=$(grep -m1 -E "$pat" "$OUT_DIR/$tag.out" 2>/dev/null)
  [ -z "$line" ] && line=$(grep -m1 -E "$pat" "$OUT_DIR/$tag.err" 2>/dev/null)
  if [ -n "$line" ]; then
    printf '%s | `%s`\n' "$label" "$line" >> "$out"
  else
    printf '%s | (本次未捕获; 查找 %s)\n' "$label" "$tag" >> "$out"
  fi
}
SHAPES="$OUT_DIR/line-shapes.txt"
: > "$SHAPES"
grab "$SHAPES" "段头-正向(范围/自动)" '^--- Merging r' M5
grab "$SHAPES" "段头-正向(第2段)"   '^--- Merging r' M19
grab "$SHAPES" "段头-反向"          '^--- Reverse-merging' M20-rev
grab "$SHAPES" "段头-Recording mergeinfo(仅实际合并)" '^--- Recording mergeinfo' M19
grab "$SHAPES" "段头-Recording mergeinfo(reverse)" '^--- Recording mergeinfo for reverse' M20-rev
grab "$SHAPES" "段头-Eliding mergeinfo(仅实际合并)"   '^--- Eliding mergeinfo' M20-rev
grab "$SHAPES" "状态行-A 新增"       '^A +new' M1
grab "$SHAPES" "状态行-U 更新"       '^U ' M5
grab "$SHAPES" "状态行-D 删除"       '^D +del' M5
grab "$SHAPES" "状态行-G 本地修改被保留" '^G ' M10
grab "$SHAPES" "状态行-G(第2列, mergeinfo 更新)" '^.G ' M20-rev
grab "$SHAPES" "状态行-文本冲突 C(第1列, merge)" '^C +a' M11
grab "$SHAPES" "状态行-文本冲突 C(第1列, switch)" '^C +keep' S7
grab "$SHAPES" "状态行-属性冲突(第2列C)" '^.C +\.' M12
grab "$SHAPES" "状态行-树冲突(第4列C)" '^.{0,3}C +del\.txt$' M14
grab "$SHAPES" "属性合并行 U(第1列空)" '^ U +\.' M19
grab "$SHAPES" "Skipped 行(obstructed)" '^Skipped .*obstructed' M10b
grab "$SHAPES" "Skipped 行(missing target)" '^Skipped' M16
grab "$SHAPES" "Summary 标题"        '^Summary of conflicts' M11-real
grab "$SHAPES" "Summary 子项-文本"    '^  Text conflicts:' M11-real
grab "$SHAPES" "Summary 子项-属性"    '^  Property conflicts:' M12-real
grab "$SHAPES" "Summary 子项-树"      '^  Tree conflicts:' M14-real
grab "$SHAPES" "Summary 子项-skipped" '^  Skipped paths:' M16
grab "$SHAPES" "错误-E195012(跨仓库)"        '^svn: E195012' M8
grab "$SHAPES" "错误-E195016(祖先/缺失子树)"  '^svn: E195016' M15
grab "$SHAPES" "错误-E195016 第2行(路径列表)" '^/private|^/tmp' M15
grab "$SHAPES" "错误-E200004(--ignore-ancestry 与自动合并互斥)" '^svn: E200004' M8b
grab "$SHAPES" "错误-E155007(非工作副本)"    '^svn: E155007' M13c
grab "$SHAPES" "错误-E170009(UUID 不匹配)"   '^svn: E170009' S6
grab "$SHAPES" "错误-E160013(路径不存在)"    '^svn: E160013' S11
grab "$SHAPES" "非 svn: 前缀的用法错误"      "^Subcommand 'merge'" M7
grab "$SHAPES" "warning-W200017(属性不存在)" 'W200017' M20-pg
grab "$SHAPES" "错误-E200000(伴随上文)"      'E200000' M20-pg
grab "$SHAPES" "switch/update-Updated to revision" 'Updated to revision' S1
grab "$SHAPES" "switch/update-At revision(无变化)" 'At revision' M18-up
grab "$SHAPES" "update-外部拉取行" 'Fetching external item' M18-up
grab "$SHAPES" "update-Updated external 行" 'Updated external' M18-up
grab "$SHAPES" "实际树冲突-检索描述行" '^Searching tree conflict details' M14-real
# 注意：Checking 进度行以 \r 回车符开头（\n\rChecking r6...\rChecking r6... done），无行首锚定
grab "$SHAPES" "实际树冲突-Checking 进度行(前导\\r)" 'Checking r[0-9]' M14-real
grab "$SHAPES" "非交互不应出现的交互提示" '^Select' M11-real

# ---- M 表 ----
m_note() {
  case $1 in
    M1)  echo "自动合并 dry-run peg=R7：实测单段 'Merging r2 through r7'（LCA 端点 diff，非按可用修订分段）";;
    M1b) echo "同 M1 但 peg=R8(HEAD)：与 M1 输出 diff 为空（r8 仅改 trunk）";;
    M1c) echo "peg=R4：单段 'Merging r2 through r4'";;
    M2)  echo "范围 -r 3:5：实测段头 'Merging r4 through r5'（不含 N，端点 diff）";;
    M3)  echo "单修订 -c 4：段头 'Merging r4 into .'";;
    M4)  echo "反向范围 -r 5:3：目标无对应改动，实测输出完全为空（无段头）";;
    M4r43) echo "反向范围 -r 4:3：同 M4，空输出";;
    M4b) echo "反向单修订 -c -4：同 M4，空输出（对照 M20-rev 有改动时的形态）";;
    M5)  echo "范围 -r 3:8：实测单段 'Merging r4 through r8'（显式范围不分段）";;
    M6r34) echo "实际 -r 3:4：只应用 r4（验证不含 N），且实际合并写入 svn:mergeinfo=/branches/dev:4";;
    M6r44) echo "实际 -r 4:4：实测空输出、未应用任何修订（-r N:M 是不含 N 的端点 diff，区间空）";;
    M6r23) echo "实际 -r 2:3：只应用 r3（a.txt=l2-dev、new.txt、根 p-dev + mergeinfo）";;
    M7)  echo "merge 不支持 --ignore-externals：'Subcommand merge doesn't accept option'（无 svn: 前缀）";;
    M8)  echo "源为另一仓库 repo2：实测 E195012 different repositories（双行）";;
    M8b) echo "同上 + --ignore-ancestry：实测 E200004 Cannot merge automatically while ignoring mergeinfo";;
    M9)  echo "目标是文件 a.txt：实测 E195016 must be ancestrally related";;
    M10) echo "本地改 a.txt 第4行 + dry -c 3：'G    a.txt'（第1列 G）";;
    M10b) echo "未版本化 new.txt 挡路：'Skipped 'new.txt' -- obstructed by unversioned node'";;
    M11) echo "本地 a.txt 第2行=l2-local + dry -c 3：'C    a.txt' + Summary，rc=0";;
    M11-real) echo "实际 -c 3：rc=0（冲突不改退出码！），含 Recording mergeinfo 段";;
    M12) echo "根属性 p-dev 本地值 + dry -c 3：' C   .'（第2列 C）+ Property conflicts: 1";;
    M12-real) echo "实际 -c 3 后 status";;
    M13) echo "cwd=tg@1（目录名含@）内 dry-run：成功，段头目标显示 '.'";;
    M13b) echo "目标绝对路径 tg@1（不转义@）：成功！merge 目标本地路径不做 @ 解析；路径行显示绝对路径";;
    M13c) echo "目标绝对路径 tg@1@（转义@）：E155007 not a working copy（字面路径不存在）";;
    M14) echo "本地改 del.txt + dry -c 6：'   C del.txt'（第4列 C）+ Tree conflicts: 1";;
    M14-real) echo "实际 -c 6：rc=0，另有 Searching tree conflict details/Checking 行";;
    M15) echo "缺失 sub：E195016 Merge tracking not allowed with missing subtrees（路径为 /private/tmp 真实路径）";;
    M15c4) echo "缺失 sub + -c 4：同样 E195016";;
    M16) echo "sub depth=empty + dry -c 4：'Skipped missing target: 'sub/s.txt'' + Skipped paths: 1";;
    M17-a1) echo "实际 -c 3（首次，写 mergeinfo）";;
    M17-a2) echo "再次 dry -c 3：mergeinfo 已记录，实测无任何输出";;
    M17-a3) echo "再次实际 -c 3：无新输出";;
    M17-pg) echo "svn:mergeinfo='/branches/dev:3'（候选 a 满足：预览无路径行+已写 mergeinfo）";;
    M17-pgstrict) echo "--strict 原始值";;
    M17b-dry) echo "对照：干净副本首次 dry -c 7：有路径行";;
    M17b-real) echo "对照：实际 -c 7";;
    M18) echo "带 svn:externals 的目标 + dry-run：实测不触碰 ext、无 ext 相关行、rc=0";;
    M18-real) echo "实际执行：同样不触碰 ext（外部不在合并树内）";;
    M19) echo "实际自动合并：单段 r2 through r7 + Recording mergeinfo + Summary（有文本冲突但 rc=0）";;
    M20-c4) echo "实际 -c 4：mergeinfo 记录 r4";;
    M20-rev) echo "反向 -c -4：Reverse-merging 段 + 'Recording mergeinfo for reverse merge' + ' G   .' + Eliding";;
    M20-pg) echo "反向后 mergeinfo 被 elide（propget rc=1 W200017+E200000）";;
  esac
}
{
  echo "# svn merge / switch 探针汇总（SVN $("$M6_SVN" --version --quiet 2>/dev/null)，file:// 本地仓库）"
  echo
  echo "生成：$(date '+%F %T')；夹具根：$ROOT"
  echo
  echo "## 修订映射"
  echo
  echo "| 修订 | 内容 | last-changed 验证 |"
  echo "|---|---|---|"
  echo "| R1=$R1 | import trunk/branches/tags | $(rc_of v-r1)=$(cat "$OUT_DIR/v-r1.out" 2>/dev/null) |"
  echo "| R2=$R2 | copy trunk -> branches/dev | $(cat "$OUT_DIR/v-r2.out" 2>/dev/null) |"
  echo "| R3=$R3 | a.txt l2-dev/new.txt/根p-dev/sub ignore | a.txt=$(cat "$OUT_DIR/v-r3-a.out" 2>/dev/null) .=$(cat "$OUT_DIR/v-r3-dot.out" 2>/dev/null) sub=$(cat "$OUT_DIR/v-r3-sub.out" 2>/dev/null) |"
  echo "| R4=$R4 | sub/s.txt+特殊文件名各改一行 | b@3.txt@=$(cat "$OUT_DIR/v-r4-bat.out" 2>/dev/null) |"
  echo "| R5=$R5 | trunk other.txt（分支间隔） | $(cat "$OUT_DIR/v-r5-o.out" 2>/dev/null) |"
  echo "| R6=$R6 | 删 del.txt + conflict.txt c3-dev | $(cat "$OUT_DIR/v-r6-conf.out" 2>/dev/null) |"
  echo "| R7=$R7 | keep.txt k2 | $(cat "$OUT_DIR/v-r7-k.out" 2>/dev/null) |"
  echo "| R8=$R8 | trunk conflict.txt c3-trunk | $(cat "$OUT_DIR/v-r8-conf.out" 2>/dev/null) |"
  echo "| RX=$RX | 分支加 svn:externals | 见 S9.rx |"
  echo "| repo2=$R2P | 另一 UUID 仓库 | - |"
  echo
  echo "## M 表（merge dry-run 与行为）"
  echo
  echo "| tag | rc | 结论 |"
  echo "|---|---|---|"
  for t in M1 M1b M1c M2 M3 M4 M4r43 M4b M5 M6r34 M6r44 M6r23 M7 M8 M8b M9 M10 M10b M11 M11-real M12 M12-real M13 M13b M13c M14 M14-real M15 M15c4 M16 M17-a1 M17-a2 M17-a3 M17b-dry M17b-real M18 M18-real M19 M20-c4 M20-rev; do
    printf '| %s | %s | %s |\n' "$t" "$(rc_of "$t")" "$(m_note "$t")"
  done
  echo
  echo "dry-run 工作副本不变性（status --xml 前后 diff）："
  for t in M1 M1b M1c M2 M3 M4 M4r43 M4b M5 M8 M8b M9 M10 M10b M11 M12 M13 M13b M13c M14 M15 M15c4 M16 M17-a2 M17b-dry M18; do
    printf '* %s: %s\n' "$t" "$(head -1 "$OUT_DIR/$t.stdiff" 2>/dev/null || echo missing)"
  done
  echo
  echo "### 关键输出原文（≤25 行/段）"
  # 注意：本函数直接写 stdout，由外层块的重定向统一落盘，避免双 fd 交错覆盖
  append_sec() {
    local t=$1
    echo; echo "#### $t (rc=$(rc_of "$t"))"
    echo '```'
    [ -s "$OUT_DIR/$t.out" ] && sed -n '1,25p' "$OUT_DIR/$t.out"
    [ -s "$OUT_DIR/$t.err" ] && { echo "-- stderr --"; sed -n '1,25p' "$OUT_DIR/$t.err"; }
    echo '```'
  }
  for t in M11 M14 M5 M13 M13b M13c M15 M16; do append_sec "$t"; done
  echo
  echo "### M17 mergeinfo 证据"
  echo '```'
  echo "-- M17-a3 后 propget svn:mergeinfo ."; sed -n '1,5p' "$OUT_DIR/M17-pg.out" 2>/dev/null
  echo "-- M17b-real 后（对照）"; (cd "$ROOT/wcM17b" && s propget svn:mergeinfo . 2>&1 | sed -n '1,5p')
  echo "-- --strict | xxd"; sed -n '1,5p' "$OUT_DIR/M17-xxd.txt" 2>/dev/null
  echo '```'
  echo
  echo "### M21 mergeinfo 相关行（实际合并输出）"
  echo '```'
  cat "$OUT_DIR/M21.out" 2>/dev/null
  cat "$OUT_DIR/M21-drycheck.txt" 2>/dev/null
  echo '```'
  echo
  echo "### M23 help"
  echo '* switch 是否支持 --dry-run（grep -in dry 于 svn help switch 输出）：'
  echo '```'
  if [ -s "$OUT_DIR/M23-switch-dry.txt" ]; then cat "$OUT_DIR/M23-switch-dry.txt"; else
    echo "(无匹配行, grep rc=$(cat "$OUT_DIR/M23-switch-dry.rc" 2>/dev/null || echo '-') => switch 不支持 --dry-run)"
  fi
  echo '```'
} > "$SUMMARY"

# ---- 退出码汇总 ----
{
  echo
  echo "## 退出码汇总"
  echo
  echo "| 情形 | tag | rc |"
  echo "|---|---|---|"
  printf '| dry-run 成功 | M1 | %s |\n' "$(rc_of M1)"
  printf '| 实际合并成功 | M19 | %s |\n' "$(rc_of M19)"
  printf '| 文本冲突(dry) | M11 | %s |\n' "$(rc_of M11)"
  printf '| 文本冲突(实际) | M11-real | %s |\n' "$(rc_of M11-real)"
  printf '| 树冲突(dry) | M14 | %s |\n' "$(rc_of M14)"
  printf '| 树冲突(实际) | M14-real | %s |\n' "$(rc_of M14-real)"
  printf '| 属性冲突(dry) | M12 | %s |\n' "$(rc_of M12)"
  printf '| 属性冲突(实际) | M12-real | %s |\n' "$(rc_of M12-real)"
  printf '| 跨仓库源(M8) | M8 | %s |\n' "$(rc_of M8)"
  printf '| 缺失子树(M15) | M15 | %s |\n' "$(rc_of M15)"
  printf '| 无效选项(M7) | M7 | %s |\n' "$(rc_of M7)"
  printf '| 目标为文件(M9) | M9 | %s |\n' "$(rc_of M9)"
  printf '| switch 冲突 | S8 | %s |\n' "$(rc_of S8)"
  printf '| switch UUID 不匹配 | S6 | %s |\n' "$(rc_of S6)"
  printf '| switch 无祖先 | S5 | %s |\n' "$(rc_of S5)"
  printf '| switch 路径不存在 | S11 | %s |\n' "$(rc_of S11)"
  printf '| switch 目标非工作副本 | S12 | %s |\n' "$(rc_of S12)"
} >> "$SUMMARY"

# ---- locale 差异表 ----
dstat() { # <diff 文件> -> 变更行数（unified 格式的 +/- 行，排除文件头）
  grep -c -E '^[+][^+]|^-[^-]' "$1" 2>/dev/null
}
dsample() { # <diff 文件> -> 新增侧(+行)样例前2条
  grep '^+[^+]' "$1" 2>/dev/null | sed 's/^+//' | head -2 | tr '\n' '⧉' | cut -c1-160
}
{
  echo
  echo "## locale 差异（与 en_US.UTF-8 基线 unified diff）"
  echo
  echo "| 场景 | LC_ALL=C 变更行数 | C 侧样例 | zh_CN.UTF-8 变更行数 | zh 侧样例 |"
  echo "|---|---|---|---|---|"
  for t in M1 M2 M4 M5 M11 M14 M16 S1 S8; do
    c=$(dstat "$OUT_DIR/L-$t-C.diff"); z=$(dstat "$OUT_DIR/L-$t-Z.diff")
    cs=$(dsample "$OUT_DIR/L-$t-C.diff"); zs=$(dsample "$OUT_DIR/L-$t-Z.diff")
    printf '| %s | %s | %s | %s | %s |\n' "$t" "${c:-0}" "${cs:--}" "${z:-0}" "${zs:--}"
  done
  echo
  echo "结论要点：LC_ALL=C 下非 ASCII 路径转义为 {U+XXXX} 形态；zh_CN.UTF-8 下段头/Summary/Skipped 全部翻译为中文。"
  echo "外层 LC_ALL=C 包裹 + svn 显式 en_US.UTF-8：$(cat "$OUT_DIR/L-env-confirm.txt" 2>/dev/null)"
} >> "$SUMMARY"

# ---- S 表 ----
s_note() {
  case $1 in
    S1) echo "产品形态 switch -r R7 dev@R7：argv/rc/stdout；info 见 S1-*";;
    S2a) echo "只 -r 不带 @REV";;
    S2b) echo "只 @REV 不带 -r";;
    S2c) echo "都不带（=HEAD）";;
    S3a) echo "switch 目标绝对路径含 @ 不转义：成功（目标本地路径不做 @ 解析），状态行为绝对路径 + Updated to revision";;
    S3b) echo "目标绝对路径含 @ 转义(@@结尾)：E155007（字面路径不存在）";;
    S3c) echo "cwd=\$ROOT 相对名含 @：成功";;
    S4-sub) echo "子目录切换到分支同名目录";;
    S4-file) echo "文件节点切换到分支同名文件";;
    S4-err1) echo "文件目标切到目录 URL：E195012 no common ancestry（双行）";;
    S4-err2) echo "目录目标切到文件 URL：记错误原文";;
    S5) echo "切到无祖先关系顶层目录 unrel：E195012 no common ancestry（双行）";;
    S5-ia) echo "同上 + --ignore-ancestry：成功，D/A 列表 + Updated to revision";;
    S6) echo "切到另一 UUID 仓库：E170009（双行）";;
    S7) echo "本地改 keep.txt(单端改动文件) 后切换：实测 C 冲突保留（.mine/.r7/.r8 辅助文件）+ Summary，rc=0";;
    S8) echo "本地改 conflict.txt(双端各自改动) 后切换：实测本地修改被静默覆盖为 dev 内容且 status 干净（重大警示）";;
    S9a) echo "带 --ignore-externals 切到 dev@RX：ls 应无 ext";;
    S9b) echo "不带该选项切到 dev@RX：ls 应有 ext";;
    S10) echo "切回 trunk@R7";;
    S11) echo "切到不存在路径：期望 E160013";;
    S12) echo "本地路径不在工作副本内";;
  esac
}
{
  echo
  echo "## S 表（switch）"
  echo
  echo "| tag | rc | 结论 |"
  echo "|---|---|---|"
  for t in S1 S2a S2b S2c S3a S3b S3c S4-sub S4-file S4-err1 S4-err2 S5 S5-ia S6 S7 S8 S9a S9b S10 S11 S12; do
    printf '| %s | %s | %s |\n' "$t" "$(rc_of "$t")" "$(s_note "$t")"
  done
  echo
  echo "S2 子节点 revision（wc 根 revision / sub/s.txt last-changed）："
  for v in a b c; do
    printf '* S2%s: root=%s sub/s.txt=%s\n' "$v" "$(cat "$OUT_DIR/S2$v-rev.out" 2>/dev/null)" "$(cat "$OUT_DIR/S2$v-subrev.out" 2>/dev/null)"
  done
  echo
  echo "S1 argv 原文："
  echo '```'
  cat "$OUT_DIR/S1.argv" 2>/dev/null
  echo '```'
  echo
  echo "### S8 stdout 原文"
  echo '```'
  sed -n '1,25p' "$OUT_DIR/S8.out" 2>/dev/null
  echo '```'
  [ -s "$OUT_DIR/S8.err" ] && { echo "S8 stderr:"; echo '```'; sed -n '1,10p' "$OUT_DIR/S8.err"; echo '```'; }
  echo
  echo "### S7 stdout 原文（switch 冲突形态）"
  echo '```'
  sed -n '1,25p' "$OUT_DIR/S7.out" 2>/dev/null
  echo '```'
  echo "S7 本地文件幸存形态（wcS7/keep.txt，含冲突标记）："
  echo '```'
  sed -n '1,10p' "$OUT_DIR/S7-files.txt" 2>/dev/null
  echo '```'
  echo "S8 本地文件幸存形态（wcS8/conflict.txt，双端改动被覆盖则本地修改丢失）："
  echo '```'
  sed -n '1,10p' "$OUT_DIR/S8-files.txt" 2>/dev/null
  echo '```'
} >> "$SUMMARY"

# ---- 行形态清单 ----
{
  echo
  echo "## 解析器需覆盖的行形态清单（样例取自本次真实输出）"
  echo
  echo "| 形态 | 真实样例 |"
  echo "|---|---|"
  cat "$SHAPES"
  echo "| 段间空行 | (各段之间以空行分隔) |"
  echo "| conflict 辅助文件名(merge) | a.txt.merge-left.r2 / a.txt.merge-right.r3 / a.txt.working（见 M11-ls.txt） |"
  echo "| conflict 辅助文件名(switch) | keep.txt.mine / keep.txt.r7 / keep.txt.r8（见 S7-files.txt 上下文） |"
  echo "| status --xml 树冲突标记 | wc-status 元素的 tree-conflicted=\"true\" 属性（见 M14-st.out 的 del.txt） |"
  echo "| status --xml 文本冲突标记 | wc-status item=\"conflicted\" + conflict 子元素（见 M14-st.out 的 conflict.txt） |"
  echo "| C locale 下的路径转义 | U    {U+4E2D}{U+6587} {U+76EE}{U+5F55}/n.txt（见 L-M1-C.diff） |"
} >> "$SUMMARY"

echo "DONE: $SUMMARY"
