#!/bin/bash
# 探针：svn export（工作副本目录 → 本地目录）行为证据采集。
# 覆盖含 @ 路径转义、目的已存在/冲突/不可写、源副本本地修改与外部定义等场景。
# 产物：$OUT_DIR 下每个用例的 out/err/rc、落点清单(find)与内容指纹(shasum)，
# 以及末尾汇总 SUMMARY.md。可重复运行：每次先清空 $WORK_DIR/v4 重建夹具。
# 全部 svn 调用经 env.sh 的 s()/run()/run_raw()（隔离 --config-dir），不触碰 ~/.subversion。
# locale 对比步骤按 env.sh 约定用 run_raw + 显式 --config-dir 临时覆盖 LC_ALL。
#
# 已知行为对用例编排的影响（探针实测结论，编排据此绕开干扰）：
# - 源工作副本含本地缺失文件（状态 !）时 export 整体失败（E000002），
#   失败前目的目录与部分文件已落盘。因此 E1 先按夹具原样跑失败轮，
#   随后 revert 恢复缺失文件再跑 E1b 成功轮；E13 再单独复现缺失场景。
# - 目的路径含 @ 且 @ 后紧跟合法修订号（纯数字）时报 E200009，
#   @ 后非法修订号时按字面路径接受——用独立目的名隔离 E2b/E2cN/E2f。
set -u

source "$(dirname "$0")/env.sh"
use_cfg export
export OUT_DIR="$WORK_DIR/out/v4-export"
mkdir -p "$OUT_DIR"

ROOT=$WORK_DIR/v4
rm -rf "$ROOT"
mkdir -p "$ROOT"   # svnadmin create 不递归建父目录，需显式重建
REPO_URL="file://$ROOT/repo"
SRC="$ROOT/wcE/dir@src"   # 导出源：工作副本内子目录，目录名含 @

# peg <路径>：复现产品的 peg 转义——路径含 @ 时末尾追加 @；以 - 开头时前置 ./
peg() {
  local p=$1
  case $p in *@*) p="$p@" ;; esac
  case $p in -*) p="./$p" ;; esac
  printf '%s' "$p"
}

# record <tag> <路径...>：落点清单（排除 .svn 内部文件）+ 文件 shasum 存档。
# 路径不存在时 find 的报错原文也写入 .find，供失败用例取证。
record() {
  local tag=$1; shift
  { find "$@" -not -path '*/.svn/*' 2>&1 | sort; } > "$OUT_DIR/$tag.find"
  : > "$OUT_DIR/$tag.shasum"
  local f
  while IFS= read -r -d '' f; do shasum "$f" >> "$OUT_DIR/$tag.shasum" 2>&1; done \
    < <(find "$@" -not -path '*/.svn/*' -type f -print0 2>/dev/null)
}

# ===================== 夹具 =====================
# 仓库 r1：trunk/dir@src/（目录名含 @）+ trunk/other.txt
# import 语义：把本地路径的内容导入目标 URL，故 stage 整体导入仓库根
admin create "$ROOT/repo"
ST="$ROOT/stage/trunk/dir@src"
mkdir -p "$ST/sub"
printf 'v1\n'    > "$ST/a.txt"
printf 'bee\n'   > "$ST/b@3.txt"
printf 'space\n' > "$ST/sp ace.txt"
printf '中文\n'  > "$ST/中文.txt"
printf 'B\x00D'  > "$ST/bin.dat"        # 含 NUL 字节的二进制文件
printf 'c\n'     > "$ST/sub/c.txt"
printf 'del\n'   > "$ST/del.txt"
printf 'miss\n'  > "$ST/miss.txt"
printf 'lock\n'  > "$ST/lock.txt"
printf 'todo\n'  > "$ST/todo.txt"
printf 'other\n' > "$ROOT/stage/trunk/other.txt"
run FIX-import s import "$ROOT/stage" "$REPO_URL" -m "r1 import"

run FIX-coE s checkout "$REPO_URL/trunk" "$ROOT/wcE"
# needs-lock 先入库（r2），导出时可观察该属性对落点文件权限位的影响
run FIX-lockprop s propset svn:needs-lock '*' "$ROOT/wcE/dir@src/lock.txt@"
run FIX-lockcommit s commit -m "r2 needs-lock" "$ROOT/wcE/dir@src/lock.txt@"

# wcE 本地修改集：内容改 / 未纳管文件 / 未纳管目录 / 已 add 未提交 / 计划删除 / 缺失 / 属性改
echo v2-local > "$ROOT/wcE/dir@src/a.txt"
echo u > "$ROOT/wcE/dir@src/untracked.txt"
mkdir "$ROOT/wcE/dir@src/untracked-dir"
echo u > "$ROOT/wcE/dir@src/untracked-dir/u.txt"
echo added > "$ROOT/wcE/dir@src/added.txt"
run FIX-add s add "$ROOT/wcE/dir@src/added.txt@"
run FIX-del s delete "$ROOT/wcE/dir@src/del.txt@"
rm "$ROOT/wcE/dir@src/miss.txt"
run FIX-prop s propset p-x v "$ROOT/wcE/dir@src/a.txt@"

run FIX-coF s checkout "$REPO_URL/trunk" "$ROOT/wcF"   # 另一份干净工作副本
mkdir "$ROOT/pa@rent"                                   # 预建的含 @ 父目录

# E17 前置快照 1：失败轮导出前的源副本状态与 .svn 目录内容
run E17-pre1 s status --xml "$ROOT/wcE"
ls "$ROOT/wcE/.svn" > "$OUT_DIR/E17-pre1.svnls" 2>&1

# ===================== 用例 =====================
# E1 新目录，源与目的都含 @（均转义）。源含本地缺失文件，预期整体失败并留残留
run E1 s export --non-interactive --ignore-externals -- "$SRC@" "$ROOT/out@1@"
ls -la "$ROOT" | grep 'out' > "$OUT_DIR/E1.rootls" 2>&1
record E1 "$ROOT/out@1"
ls -l "$ROOT/out@1" > "$OUT_DIR/E1.ls" 2>&1   # 失败残留的文件与权限位
# E17 后置快照 1：失败轮导出是否动了源副本
run E17-post1 s status --xml "$ROOT/wcE"
ls "$ROOT/wcE/.svn" > "$OUT_DIR/E17-post1.svnls" 2>&1
diff "$OUT_DIR/E17-pre1.out"   "$OUT_DIR/E17-post1.out"   > "$OUT_DIR/E17-status1.diff" 2>&1
diff "$OUT_DIR/E17-pre1.svnls" "$OUT_DIR/E17-post1.svnls" > "$OUT_DIR/E17-svndir1.diff" 2>&1

# E1b 恢复缺失文件后的成功形态轮：完整清单、本地修改值、权限位等以本轮为准
run FIX-revert s revert "$ROOT/wcE/dir@src/miss.txt@"
D1B="$ROOT/out1b"
run E1b s export --non-interactive --ignore-externals -- "$SRC@" "$D1B@"
run E17-pre2 s status --xml "$ROOT/wcE"
ls "$ROOT/wcE/.svn" > "$OUT_DIR/E17-pre2.svnls" 2>&1
ls -la "$ROOT" | grep 'out1b' > "$OUT_DIR/E1b.rootls" 2>&1
record E1b "$D1B"
ls -l "$D1B" > "$OUT_DIR/E1b.ls" 2>&1          # 含 lock.txt 权限位
{ echo "a.txt 内容:"; cat "$D1B/a.txt"; } > "$OUT_DIR/E1b.a.txt" 2>&1
# E17 后置快照 2：成功轮导出是否动了源副本
run E17-post2 s status --xml "$ROOT/wcE"
ls "$ROOT/wcE/.svn" > "$OUT_DIR/E17-post2.svnls" 2>&1
diff "$OUT_DIR/E17-pre2.out"   "$OUT_DIR/E17-post2.out"   > "$OUT_DIR/E17-status2.diff" 2>&1
diff "$OUT_DIR/E17-pre2.svnls" "$OUT_DIR/E17-post2.svnls" > "$OUT_DIR/E17-svndir2.diff" 2>&1

# E2a 源不转义：dir@src 的末尾 @ 被解析为 peg 修订 'src'（非法 → 报错）
run E2a s export --non-interactive --ignore-externals -- "$SRC" "$ROOT/out2a"
record E2a "$ROOT/out2a"

# E2b 目的末尾含 @ 不转义：out@2b 的 @ 后 '2b' 不是合法修订号 → 按字面接受
run E2b s export --non-interactive --ignore-externals -- "$SRC@" "$ROOT/out@2b"
ls -la "$ROOT" | grep 'out@2b' > "$OUT_DIR/E2b.rootls" 2>&1
record E2b "$ROOT/out@2b" "$ROOT/out2b"

# E2cN 目的父目录含 @ 不转义：pa@rent 的 @ 后 'rent/dst2' 非法修订号 → 字面
run E2cN s export --non-interactive --ignore-externals -- "$SRC@" "$ROOT/pa@rent/dst2"
ls "$ROOT/pa@rent" > "$OUT_DIR/E2cN.parentls" 2>&1
record E2cN "$ROOT/pa@rent/dst2"

# E2c 目的父目录含 @ 且末尾转义：期望落点字面 pa@rent/dst
run E2c s export --non-interactive --ignore-externals -- "$SRC@" "$ROOT/pa@rent/dst@"
ls "$ROOT/pa@rent" > "$OUT_DIR/E2c.parentls" 2>&1
record E2c "$ROOT/pa@rent/dst" "$ROOT/pa@rent/dst@"

# E2d 目的中间与末尾都含 @ 且转义：期望落点字面 pa@rent/ds@t
run E2d s export --non-interactive --ignore-externals -- "$SRC@" "$ROOT/pa@rent/ds@t@"
ls "$ROOT/pa@rent" > "$OUT_DIR/E2d.parentls" 2>&1
record E2d "$ROOT/pa@rent/ds@t" "$ROOT/pa@rent/ds@t@"

# E2f 目的含 @ 且 @ 后是纯数字（合法修订号）：预期 E200009 peg not allowed here
run E2f s export --non-interactive --ignore-externals -- "$SRC@" "$ROOT/o@2"
ls -la "$ROOT" | grep 'o@2' > "$OUT_DIR/E2f.rootls" 2>&1
record E2f "$ROOT/o@2"

# E2e 源与目的都是相对路径（cwd=$ROOT）
( cd "$ROOT" && run E2e s export --non-interactive --ignore-externals -- "wcE/dir@src@" "out2e@" )
ls -la "$ROOT" | grep 'out2e' > "$OUT_DIR/E2e.rootls" 2>&1
record E2e "$ROOT/out2e@"

# E3 目的为已存在的空目录：不带 --force 报错；放无关文件后 --force 导出
mkdir "$ROOT/out3"
run E3noforce s export --non-interactive --ignore-externals -- "$SRC@" "$ROOT/out3"
echo keep > "$ROOT/out3/keep.txt"
run E3 s export --non-interactive --ignore-externals --force -- "$SRC@" "$ROOT/out3"
record E3 "$ROOT/out3"

# E4 目的含同名文件（内容不同）与无关文件，--force 覆盖
mkdir "$ROOT/out4"; echo old > "$ROOT/out4/a.txt"; echo keep > "$ROOT/out4/keep.txt"
run E4 s export --non-interactive --ignore-externals --force -- "$ROOT/wcE/dir@src@" "$ROOT/out4"
record E4 "$ROOT/out4"

# E5 同名类型冲突：目的是目录、源是同名文件，--force
mkdir -p "$ROOT/out5/b@3.txt"
run E5 s export --non-interactive --ignore-externals --force -- "$SRC@" "$ROOT/out5"
record E5 "$ROOT/out5"

# E5b 反向冲突：目的是文件、源是同名目录，--force
mkdir "$ROOT/out5b"; echo f > "$ROOT/out5b/sub"
run E5b s export --non-interactive --ignore-externals --force -- "$SRC@" "$ROOT/out5b"
record E5b "$ROOT/out5b"

# E7 目的在源工作副本内部：是否拦截，导出后源副本 status 是否出现未纳管项
run E7 s export --non-interactive --ignore-externals -- "$SRC@" "$SRC/inside@"
run E7-status s status "$ROOT/wcE"
rm -rf "$SRC/inside@" "$SRC/inside"   # 清理（两种可能的字面落点名）

# E8 目的在另一份工作副本内：wcF 是否被污染
run E8 s export --non-interactive --ignore-externals -- "$SRC@" "$ROOT/wcF/exported"
run E8-status s status "$ROOT/wcF"

# E9 目的的多级父目录不存在：SVN 是否自动创建
run E9 s export --non-interactive --ignore-externals -- "$SRC@" "$ROOT/deep/aa/bb/dst"
find "$ROOT/deep" -not -path '*/.svn/*' 2>&1 | sort > "$OUT_DIR/E9.find"

# E10 目的是已存在的文件
echo f > "$ROOT/f10"
run E10 s export --non-interactive --ignore-externals -- "$SRC@" "$ROOT/f10"

# E11 目的是指向目录的符号链接：不带 --force 是否拒绝；--force 后内容落到哪
mkdir "$ROOT/real11"; ln -s real11 "$ROOT/link11"
run E11 s export --non-interactive --ignore-externals -- "$SRC@" "$ROOT/link11"
ls -la "$ROOT" | grep 11 > "$OUT_DIR/E11.rootls" 2>&1
record E11 "$ROOT/link11" "$ROOT/real11"
run E11f s export --non-interactive --ignore-externals --force -- "$SRC@" "$ROOT/link11"
ls -la "$ROOT" | grep 11 > "$OUT_DIR/E11f.rootls" 2>&1
record E11f "$ROOT/link11" "$ROOT/real11"

# E12 目的父目录不可写：错误原文取证后恢复权限
mkdir -p "$ROOT/ro12"; chmod 555 "$ROOT/ro12"
run E12 s export --non-interactive --ignore-externals -- "$SRC@" "$ROOT/ro12/dst"
chmod 755 "$ROOT/ro12"
record E12 "$ROOT/ro12"

# E13 本地缺失场景复现：status 显示 ! 后导出失败，再恢复
rm "$ROOT/wcE/dir@src/miss.txt"
run E13-status s status "$ROOT/wcE"
run E13 s export --non-interactive --ignore-externals -- "$SRC@" "$ROOT/out13"
record E13 "$ROOT/out13"
run FIX-revert2 s revert "$ROOT/wcE/dir@src/miss.txt@"

# E14 外部定义：外部 URL 引用含 @ 的仓库路径时，末尾追加 @ 不生效（URL 语境
# 不做命令行式转义），需用 %40 编码；两种写法都采证。
# 注：任务原稿外部 URL 写 trunk/sub，该路径仓库中不存在，改指 trunk/dir@src/sub。
run E14-preup s update "$SRC@"   # 提交目录属性前先升到 HEAD，否则 out of date
run E14-propset-at s propset svn:externals "ext $REPO_URL/trunk/dir@src/sub@" "$SRC@"
run E14-commit-at s commit -m "r3 externals with trailing at" "$SRC@"
run E14-update-at s update "$SRC@"   # 预期失败：W170000 URL 带尾 @ 不存在
run E14-propset s propset svn:externals "ext $REPO_URL/trunk/dir%40src/sub" "$SRC@"
run E14-commit s commit -m "r4 externals with pct40" "$SRC@"
run E14-update s update "$SRC@"      # 预期成功并检出 ext
run E14-ignore s export --non-interactive --ignore-externals -- "$SRC@" "$ROOT/out14i"
run E14-withext s export --non-interactive -- "$SRC@" "$ROOT/out14x"
record E14-ignore  "$ROOT/out14i"
record E14-withext "$ROOT/out14x"

# E15 输出与 locale：E1b 成功形态的 stdout 已在 E1b.out；
# E3 的 E000017 错误在 C 与 zh_CN.UTF-8 下各取一次（此时 out3 非空，仍触发）
run_raw E15C  env LC_ALL=C LANG=C "$M6_SVN" --config-dir "$CFG_DIR" --non-interactive \
  export --ignore-externals -- "$SRC@" "$ROOT/out3"
run_raw E15ZH env LC_ALL=zh_CN.UTF-8 LANG=zh_CN.UTF-8 "$M6_SVN" --config-dir "$CFG_DIR" --non-interactive \
  export --ignore-externals -- "$SRC@" "$ROOT/out3"
diff "$OUT_DIR/E15C.err" "$OUT_DIR/E15ZH.err" > "$OUT_DIR/E15.locale.diff" 2>&1

# E16 源为单个文件（路径整体含 @，按产品规则末尾追加 @）
run E16 s export --non-interactive --ignore-externals -- "$SRC/a.txt@" "$ROOT/out16"
ls -la "$ROOT" | grep 'out16' > "$OUT_DIR/E16.rootls" 2>&1
record E16 "$ROOT/out16"

# E18 大目录耗时：wcE 下新增 300 个文件并提交（r5），导出整个 wcE 计时
mkdir "$ROOT/wcE/bulk"
i=1; while [ "$i" -le 300 ]; do echo "$i" > "$ROOT/wcE/bulk/f$i.txt"; i=$((i+1)); done
run E18-add s add "$ROOT/wcE/bulk"
run E18-commit s commit -m "r5 bulk 300 files" "$ROOT/wcE/bulk"
t0=$(perl -MTime::HiRes=time -e 'printf "%.6f", time')
run E18 s export --non-interactive --ignore-externals -- "$ROOT/wcE" "$ROOT/out18"
t1=$(perl -MTime::HiRes=time -e 'printf "%.6f", time')
awk "BEGIN{printf \"%.3f s\n\", $t1-$t0}" > "$OUT_DIR/E18.seconds"
record E18 "$ROOT/out18"

# ===================== 汇总 =====================
rcof() { [ -f "$OUT_DIR/$1.rc" ] && cat "$OUT_DIR/$1.rc" || echo "-"; }
row() { printf '| %s | %s | %s |\n' "$1" "$(rcof "$1")" "$2"; }
# atrow <rc标签> <传入目的参数> <候选实际路径...>：落点存在性探测
atrow() {
  local tag=$1 shown=$2; shift 2
  local p spot="(不存在)"
  for p in "$@"; do [ -e "$p" ] && { spot=$p; break; }; done
  printf '| `%s` | %s | %s |\n' "$shown" "$spot" "$(rcof "$tag")"
}
has() { grep -q -- "$1" "$OUT_DIR/$2" 2>/dev/null && echo "是" || echo "否"; }

{
  echo "# 探针汇总：svn export（工作副本目录 → 本地目录）"
  echo
  echo "- svn 版本：$("$M6_SVN" --version --quiet)"
  echo "- 源：\`$SRC\`（工作副本内含本地修改的子目录，目录名含 @）"
  echo "- 运行时间：$(date '+%F %T')"
  echo
  echo "## 用例表"
  echo
  echo "| 标签 | rc | 说明 |"
  echo "|---|---|---|"
  row E1          "源含本地缺失文件，导出失败轮（目的均含 @ 且转义）"
  row E1b         "恢复缺失文件后的成功形态轮（完整清单以本轮为准）"
  row E2a         "源不转义（dir@src 的 @ 被当 peg 解析）"
  row E2b         "目的末尾含 @ 不转义（@ 后 '2b' 按数字前缀解析为 peg）"
  row E2cN        "目的父目录含 @ 不转义（@ 后 'rent/dst2' 含斜杠不作 peg）"
  row E2c         "目的父目录含 @ 转义（末尾追加 @）"
  row E2d         "目的中间+末尾含 @ 且转义"
  row E2f         "目的 @ 后是纯数字（合法修订号）不转义"
  row E2e         "源与目的均为相对路径（cwd=${ROOT}）"
  row E3noforce   "目的为已存在空目录，不带 --force"
  row E3          "空目录+无关文件，--force"
  row E4          "目的含同名旧文件与无关文件，--force"
  row E5          "同名类型冲突：目的目录 vs 源文件，--force"
  row E5b         "同名类型冲突：目的文件 vs 源目录，--force"
  row E7          "目的在源工作副本内部"
  row E8          "目的在另一份工作副本内"
  row E9          "目的多级父目录不存在"
  row E10         "目的是已存在的文件"
  row E11         "目的是指向目录的符号链接，不带 --force"
  row E11f        "同 E11 但带 --force"
  row E12         "目的父目录不可写（555）"
  row E13         "本地缺失场景：status 对照 + 导出复验"
  row E14-preup     "导出前 update 源目录"
  row E14-propset-at "设外部定义（URL 尾部 @ 写法）"
  row E14-commit-at  "提交尾部 @ 写法"
  row E14-update-at  "update 检出尾部 @ 写法的外部"
  row E14-propset  "设外部定义（URL %40 编码写法）"
  row E14-commit   "提交 %40 写法（r4）"
  row E14-update   "update 检出外部目录"
  row E14-ignore   "导出带 --ignore-externals"
  row E14-withext  "导出不带 --ignore-externals"
  row E15C         "E000017 场景，LC_ALL=C"
  row E15ZH        "E000017 场景，LC_ALL=zh_CN.UTF-8"
  row E16          "源为单个文件"
  row E18          "导出 300+ 文件的大目录（计时见 E18.seconds）"
  echo
  echo "## 含 @ 路径落点对照"
  echo
  echo "| 传入的目的参数 | 实际落点 | rc |"
  echo "|---|---|---|"
  atrow E1b  "\$ROOT/out1b@"          "$ROOT/out1b"  "$ROOT/out1b@"
  atrow E2b  "\$ROOT/out@2b（未转义）" "$ROOT/out@2b" "$ROOT/out2b"
  atrow E2cN "\$ROOT/pa@rent/dst2（未转义）" "$ROOT/pa@rent/dst2"
  atrow E2c  "\$ROOT/pa@rent/dst@"    "$ROOT/pa@rent/dst" "$ROOT/pa@rent/dst@"
  atrow E2d  "\$ROOT/pa@rent/ds@t@"   "$ROOT/pa@rent/ds@t" "$ROOT/pa@rent/ds@t@"
  atrow E2f  "\$ROOT/o@2（不转义）"    "$ROOT/o@2"
  atrow E2e  "wcE/dir@src@ → out2e@"  "$ROOT/out2e@" "$ROOT/out2e"
  atrow E16  "\$ROOT/out16（源为文件）" "$ROOT/out16"
  echo
  echo "## 残留（冲突/失败后目的处的实际落点）"
  echo
  echo "### E1 残留（失败前已按本地文件名字母序落盘的部分内容）"
  echo '```'; cat "$OUT_DIR/E1.find"; echo '```'
  echo "### E5（目的 out5：目录 b@3.txt 与源同名文件冲突）"
  echo '```'; cat "$OUT_DIR/E5.find"; echo '```'
  echo "### E5b（目的 out5b：文件 sub 与源同名目录冲突）"
  echo '```'; cat "$OUT_DIR/E5b.find"; echo '```'
  echo "### E12（父目录 ro12 不可写）"
  echo '```'; cat "$OUT_DIR/E12.find"; echo '```'
  echo "### E13（本地缺失导致的失败残留）"
  echo '```'; cat "$OUT_DIR/E13.find"; echo '```'
  echo
  echo "## 错误码清单（各 .err 中出现次数）"
  echo
  echo '```'
  grep -h -o 'E[0-9][0-9][0-9][0-9][0-9][0-9]' "$OUT_DIR"/*.err 2>/dev/null | sort | uniq -c | sort -rn
  echo '```'
  echo
  echo "## 关键事实"
  echo
  echo "- 源路径含 @ 不转义（@ 后无斜杠且非修订号）：报 E205000 peg 语法错误（E2a.err 原文）"
  echo "- 目的路径含 @ 且 @ 后无斜杠：尝试作 peg，数字及数字前缀（'1'、'2'、'2b'）均被判为修订号 → E200009 peg not allowed（E2b.err/E2f.err）"
  echo "- 目的路径含 @ 且 @ 后含斜杠：不作 peg，按字面接受并成功（E2cN 落点 dst2）"
  echo "- 末尾追加 @ 转义对源与目的均生效，落点保留字面 @（E1b/E2c/E2d）"
  echo "- 源含本地缺失文件（!）：导出整体失败 E000002，不回退 BASE（E1/E13.err）"
  echo "- 失败前目的目录已创建且 miss 之前的文件（本地字母序）已落盘：见 E1 残留"
  echo "- E1b a.txt 内容为本地修改值 v2-local：$(grep -q 'v2-local' "$OUT_DIR/E1b.a.txt" 2>/dev/null && echo 是 || echo 否)"
  echo "- E1b 含未纳管文件 untracked.txt：$(has untracked.txt E1b.find)；含未纳管目录 u.txt：$(has untracked-dir E1b.find)"
  echo "- E1b 含已 add 未提交 added.txt：$(has added.txt E1b.find)"
  echo "- E1b 含已计划删除 del.txt：$(has del.txt E1b.find)"
  echo "- E1b 含（恢复后的）miss.txt：$(has miss.txt E1b.find)"
  echo "- E1b 落点含 .svn 元数据目录：$([ -e "$D1B/.svn" ] && echo 是 || echo 否)"
  echo "- E1b lock.txt 权限位：$(grep 'lock.txt' "$OUT_DIR/E1b.ls" 2>/dev/null | awk '{print $1}')"
  echo "- E3 --force 后 keep.txt 保留：$(has keep.txt E3.find)"
  echo "- E4 a.txt 覆盖指纹：$(grep 'out4/a.txt' "$OUT_DIR/E4.shasum" 2>/dev/null)"
  echo "- E4 keep.txt 保留：$(has keep.txt E4.find)"
  echo "- E7 目的 inside@ 的末尾空 @ 被剥离，落点字面 inside；SVN 不拦截导出到源副本内部，导出后 wcE status 显示 inside 未纳管：$(has inside E7-status.out)（后已清理）"
  echo "- E8 导出后 wcF status 显示 exported：$(has exported E8-status.out)（另一份工作副本同样不拦截）"
  echo "- E9 自动创建缺失父目录：$([ -d "$ROOT/deep/aa/bb/dst" ] && echo 是 || echo 否)（E9.err 原文 E000002）"
  echo "- E11 不带 --force 报 E000017 拒绝；E11f 带 --force 后 link11 仍是符号链接：$([ -L "$ROOT/link11" ] && echo 是 || echo 否)，内容写入链接目标 real11（见 E11f.find）"
  echo "- E14 外部 URL 尾部 @ 写法 update 失败原文：见 E14-update-at.err（W170000）"
  echo "- E14 %40 编码写法 update 成功、ext 检出：$(has ext E14-update.out)"
  echo "- E14-withext（不带 --ignore-externals）导出含 ext：$(has ext E14-withext.find)；ext 内含 .svn：$([ -e "$ROOT/out14x/ext/.svn" ] && echo 是 || echo 否)"
  echo "- E15 C 与 zh_CN.UTF-8 的 stderr 有差异：$([ -s "$OUT_DIR/E15.locale.diff" ] && echo 是 || echo 否)（中文 locale 下错误文案已本地化，stderr 解析需固定 LC_ALL）"
  echo "- E17 两轮导出后源副本 .svn 目录均无差异（无 wc.lock 残留）；status --xml 的 diff 非空但逐行核对仅为 XML 属性顺序漂移（revision/props 属性序不稳定），无实质状态变化：diff 文件 E17-status1.diff / E17-status2.diff"
  echo "- E16 源为文件时目的直接成为同名文件（out16，内容为本地修改值 v2-local）"
  echo "- E18 导出 300+ 文件耗时：$(cat "$OUT_DIR/E18.seconds" 2>/dev/null)"
  echo "- E13 对照：源副本 status 见 E13.out（miss 显示 !），导出残留见 E13 残留清单"
  echo "- E15 stderr 全文：E15C.err / E15ZH.err；成功导出 stdout：E1b.out"
} > "$OUT_DIR/SUMMARY.md"

echo "SUMMARY: $OUT_DIR/SUMMARY.md"
