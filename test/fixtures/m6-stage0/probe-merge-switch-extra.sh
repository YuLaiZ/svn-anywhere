#!/bin/bash
# 合并与切换的补充探针：依赖 probe-merge-switch.sh 已建立的夹具（$WORK_DIR/v2），
# 补主探针没有捕获到的四种输出形态。用法：先跑主探针，再跑本脚本。
source "$(dirname "$0")/env.sh"
use_cfg merge-switch
export OUT_DIR="$WORK_DIR/out/v2x"
ROOT="$WORK_DIR/v2"
REPO="file://$ROOT/repo"
DEV="$REPO/branches/dev"
mkdir -p "$OUT_DIR"
[ -d "$ROOT/wcM" ] || { echo "夹具不存在，请先运行 probe-merge-switch.sh"; exit 2; }

# X1 反向合并的预览段头：先实际合入 r4，再对同一修订做反向 dry-run。
s checkout -q "$REPO/trunk" "$ROOT/x1" && (cd "$ROOT/x1" && s merge -q --non-interactive -c 4 "$DEV@" . >/dev/null 2>&1)
(cd "$ROOT/x1" && run X1-rev-dry s merge --dry-run --non-interactive -c -4 "$DEV@" .)
(cd "$ROOT/x1" && run X1-rev-range s merge --dry-run --non-interactive -r 4:3 "$DEV@" .)

# X2 同一仓库内没有祖先关系的来源。
[ -d "$ROOT/repo/unrel" ] || s mkdir -q -m unrel "$REPO/unrel" "$REPO/unrel/u.txt" 2>/dev/null
run X2-unrel-co s checkout -q "$REPO/trunk" "$ROOT/x2"
(cd "$ROOT/x2" && run X2-unrel s merge --dry-run --non-interactive "$REPO/unrel@" .)

# X3 预览没有路径行、实际执行却写入合并记录：目标内容先做成与分支 r4 之后一致。
run X3-co s checkout -q "$REPO/trunk" "$ROOT/x3"
s export -q --force "$DEV/sub@4" "$ROOT/x3/sub" 2>/dev/null
for f in 'b@3.txt' "quo'te.txt" 'sp ace.txt'; do cp "$ROOT/x3/$f" "$ROOT/x3/$f.keep" 2>/dev/null; done
s cat -r 4 "$DEV/b@3.txt@" > "$ROOT/x3/b@3.txt"
s cat -r 4 "$DEV/quo'te.txt@" > "$ROOT/x3/quo'te.txt"
s cat -r 4 -- "$DEV/sp%20ace.txt@" > "$ROOT/x3/sp ace.txt"
(cd "$ROOT/x3" && run X3-dry s merge --dry-run --non-interactive -c 4 "$DEV@" .)
(cd "$ROOT/x3" && run X3-pre-info s propget svn:mergeinfo .)
(cd "$ROOT/x3" && run X3-real s merge --non-interactive -c 4 "$DEV@" .)
(cd "$ROOT/x3" && run X3-post-info s propget svn:mergeinfo .)

# X4 切换后工作副本各节点的 revision（不是 last-changed）。
run X4-co s checkout -q "$REPO/trunk" "$ROOT/x4"
(cd "$ROOT/x4" && run X4-switch s switch --non-interactive --ignore-externals -r 7 "$DEV@7" .)
run X4-root s info --xml "$ROOT/x4"
run X4-sub s info --xml "$ROOT/x4/sub/s.txt"
(cd "$ROOT/x4" && run X4-switch-noat s switch --non-interactive --ignore-externals "$DEV@" .)
run X4-root2 s info --xml "$ROOT/x4"
run X4-sub2 s info --xml "$ROOT/x4/sub/s.txt"

# X5 合并输出在 C locale 下与固定 en_US.UTF-8 的差异（同一命令、同一副本）。
(cd "$ROOT/wcM" && run X5-en s merge --dry-run --non-interactive "$DEV@" .)
(cd "$ROOT/wcM" && run_raw X5-c env LC_ALL=C LANG=C "$M6_SVN" --config-dir "$CFG_DIR" --non-interactive merge --dry-run "$DEV@" .)
(cd "$ROOT/wcM" && run_raw X5-zh env LC_ALL=zh_CN.UTF-8 LANG=zh_CN.UTF-8 "$M6_SVN" --config-dir "$CFG_DIR" --non-interactive merge --dry-run "$DEV@" .)
(cd "$ROOT/wcM" && run_raw X5-outer-c env LC_ALL=C LANG=C "$M6_SVN" --config-dir "$CFG_DIR" --non-interactive merge --dry-run "$DEV@" .)

# X6 加锁要求工作副本基线最新：先用远端写入让 trunk/other.txt 产生比副本更新的修订。
HEADREV=$(s info --show-item revision "$REPO@")
run X6-bump sm -m "bump other.txt" --revision "$HEADREV" propset p-bump v "$REPO/trunk/other.txt"
run X6-lock-stale s lock -m "stale" "$ROOT/wcM/other.txt"
run X6-update s update -q "$ROOT/wcM/other.txt"
run X6-lock-fresh s lock -m "fresh" "$ROOT/wcM/other.txt"
run X6-unlock s unlock "$ROOT/wcM/other.txt"

# X7 切换冲突的复现。主探针 S8 用 sed 把 conflict.txt 第 3 行的 c3 改成 c3-local，
# 但 trunk 在 r8 已把该行改成 c3-trunk，替换没有命中，副本里并没有本地修改。
# 这里按实际内容写入本地修改再切换到分支 r8：SVN 正常报冲突并保留本地修改。
cp -R "$ROOT/wcM" "$ROOT/x7"
sed -i '' 's/^c3-trunk$/c3-local/' "$ROOT/x7/conflict.txt"
(cd "$ROOT/x7" && run X7-pre-st s status -- conflict.txt)
(cd "$ROOT/x7" && run X7-switch s switch --non-interactive --ignore-externals -r 8 "$DEV@8" .)
(cd "$ROOT/x7" && run X7-st s status --xml)
(cd "$ROOT/x7" && run X7-info s info --xml -- conflict.txt)
ls -a "$ROOT/x7" > "$OUT_DIR/X7-ls.txt" 2>&1
{ echo "-- x7/conflict.txt 切换后内容（应为带冲突标记的本地修改 c3-local）"; cat "$ROOT/x7/conflict.txt"; } > "$OUT_DIR/X7-files.txt"
# X7 对照：没有本地修改时同一切换不产生冲突
cp -R "$ROOT/wcM" "$ROOT/x7clean"
(cd "$ROOT/x7clean" && run X7-clean-switch s switch --non-interactive --ignore-externals -r 8 "$DEV@8" .)

echo "--- X1-rev-dry"; both X1-rev-dry; echo "--- X1-rev-range"; both X1-rev-range
echo "--- X2-unrel"; both X2-unrel
echo "--- X3-dry"; both X3-dry; echo "--- X3-pre-info"; both X3-pre-info; echo "--- X3-real"; both X3-real; echo "--- X3-post-info"; both X3-post-info
echo "--- X4 revisions"; grep -A4 '<entry' "$OUT_DIR/X4-root.out" | grep revision; grep -B1 -A3 '<entry' "$OUT_DIR/X4-sub.out" | grep revision
grep -A4 '<entry' "$OUT_DIR/X4-root2.out" | grep revision; grep -B1 -A3 '<entry' "$OUT_DIR/X4-sub2.out" | grep revision
echo "--- X4-switch out"; cat "$OUT_DIR/X4-switch.out"; echo "--- X4-switch-noat out"; cat "$OUT_DIR/X4-switch-noat.out"
echo "--- X5 C vs en"; diff "$OUT_DIR/X5-en.out" "$OUT_DIR/X5-c.out"; echo "--- X5 zh vs en"; diff "$OUT_DIR/X5-en.out" "$OUT_DIR/X5-zh.out"; echo "--- X5 outer C vs en"; diff "$OUT_DIR/X5-en.out" "$OUT_DIR/X5-outer-c.out" && echo "(相同)"
echo "--- X6-bump"; cat "$OUT_DIR/X6-bump.out"; echo "--- X6-lock-stale"; both X6-lock-stale; echo "--- X6-lock-fresh"; both X6-lock-fresh
echo "--- M14 dry-run 是否含 Searching"; grep -c Searching "$WORK_DIR/out/v2/M14.out"
echo "--- 冲突辅助文件"; ls -a "$ROOT/wcM11" | grep -E 'conflict|a\.txt'
echo "--- X7-pre-st"; cat "$OUT_DIR/X7-pre-st.out"; echo "--- X7-switch"; both X7-switch
echo "--- X7-st"; grep -c 'conflicted' "$OUT_DIR/X7-st.out"; grep -o 'item="[a-z-]*"' "$OUT_DIR/X7-st.out" | sort | uniq -c
echo "--- X7-info"; grep -E 'item=|revision=|schedule=' "$OUT_DIR/X7-info.out"; echo "--- X7-ls"; grep conflict "$OUT_DIR/X7-ls.txt"
echo "--- X7-files"; cat "$OUT_DIR/X7-files.txt"; echo "--- X7-clean-switch"; both X7-clean-switch
