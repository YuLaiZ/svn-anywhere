#!/bin/bash
# 探针：采集 svn 1.15.0 本地 file:// 仓库的属性 XML 输出形态与文件锁令牌形态。
# 产物全部落在 $OUT_DIR（$WORK_DIR/out/v1）：每步的 out/err/rc 文件 + bytes/ 字节对照
# + SUMMARY.md 汇总。供属性编辑面板与文件锁面板的解析实现取材。
# 约束：所有 svn 调用经 s()（隔离 --config-dir），svnadmin 经 admin()，不触碰 ~/.subversion。
# 不用 set -e：每步经 run() 独立记录退出码，失败不中断后续步骤。
source "$(dirname "$0")/env.sh"
use_cfg props-locks
export OUT_DIR="$WORK_DIR/out/v1"
ROOT=$WORK_DIR/v1
mkdir -p "$OUT_DIR"

# 汇总暂存：每个分段的小表先累积到临时文件，末尾拼进 SUMMARY.md
SUMA=$WORK_DIR/sum-A.txt; SUMB=$WORK_DIR/sum-B.txt; SUMC=$WORK_DIR/sum-C.txt
SUMD=$WORK_DIR/sum-D.txt; SUME=$WORK_DIR/sum-E.txt
: > "$SUMA"; : > "$SUMB"; : > "$SUMC"; : > "$SUMD"; : > "$SUME"

err1() { head -n1 "$OUT_DIR/$1.err" 2>/dev/null; } # stderr 首行
rc_of() { cat "$OUT_DIR/$1.rc" 2>/dev/null || echo '?'; }

# note <汇总文件> <tag> <说明>：记录 tag + rc + stderr 首行 + 说明
note() {
  printf '| %s | %s | %s | %s |\n' "$2" "$(rc_of "$2")" "$(err1 "$2")" "$3" >> "$1"
}

# prop_bytes <tag> <属性名> <printf格式串> <目标路径>
# 用 printf 把格式串渲染成字节精确的临时文件，经 s propset -F 写入属性，
# 并把字节副本留存到 OUT_DIR/bytes/<属性名>.bin 供读回比对。
prop_bytes() {
  local tag=$1 name=$2 fmt=$3 target=$4 sep=${5:-}
  local tf="$WORK_DIR/tmp-p-$tag.bin"
  printf "$fmt" > "$tf"
  mkdir -p "$OUT_DIR/bytes"
  cp "$tf" "$OUT_DIR/bytes/$name.bin"
  if [ "$sep" = dash ]; then
    run "$tag" s propset -F "$tf" -- "$name" "$target"
  else
    run "$tag" s propset -F "$tf" "$name" "$target"
  fi
  note "$SUMA" "$tag" "$name"
}

# c_note <tag> <说明>：proplist 样例的汇总行（rc + property 条目数 + target path）
c_note() {
  local tag=$1 desc=$2
  local paths ents
  paths=$(grep -o 'path="[^"]*"' "$OUT_DIR/$tag.out" 2>/dev/null | head -4 | tr '\n' ' ')
  ents=$(grep -c '<property' "$OUT_DIR/$tag.out" 2>/dev/null)
  printf '| %s | %s | %s | %s | %s |\n' "$tag" "$(rc_of "$tag")" "${ents:-0}" "${paths:--}" "$desc" >> "$SUMC"
}

# e_note <tag> <说明>：锁步骤的汇总行（rc + stderr 首行 + token 前 8 位 + 说明）
e_note() {
  local tag=$1 desc=$2 tok
  tok=$(grep -o '<token>opaquelocktoken:[^<]*' "$OUT_DIR/$tag.out" 2>/dev/null | head -1 | sed 's/.*opaquelocktoken:\(.\{8\}\).*/\1/')
  printf '| %s | %s | %s | %s | %s |\n' "$tag" "$(rc_of "$tag")" "$(err1 "$tag")" "${tok:--}" "$desc" >> "$SUME"
}

# ===== 夹具准备 =====
rm -rf "$ROOT"
mkdir -p "$ROOT/imp/trunk/docs" "$ROOT/imp/trunk/中文 目录"
printf 'l1\nl2\nl3\n' > "$ROOT/imp/trunk/a.txt"
printf 'l1\nl2\nl3\n' > "$ROOT/imp/trunk/conflict.txt"
printf 'l1\nl2\nl3\n' > "$ROOT/imp/trunk/del.txt"
printf 'l1\nl2\nl3\n' > "$ROOT/imp/trunk/miss.txt"
printf 'l1\nl2\nl3\n' > "$ROOT/imp/trunk/rep.txt"
printf '\x00\x01\xff\xfe' > "$ROOT/imp/trunk/bin.dat"
printf 'd\n' > "$ROOT/imp/trunk/docs/d.txt"
printf 'b\n' > "$ROOT/imp/trunk/docs/b@3.txt"
printf 's\n' > "$ROOT/imp/trunk/sp ace.txt"
printf 'q\n' > "$ROOT/imp/trunk/quo'te.txt"
printf 'n\n' > "$ROOT/imp/trunk/中文 目录/n.txt"
run FIX-admin admin create "$ROOT/repo"
run FIX-import s import -m init "$ROOT/imp" "file://$ROOT/repo"
run FIX-coA s checkout "file://$ROOT/repo/trunk" "$ROOT/wcA"
run FIX-coB s checkout "file://$ROOT/repo/trunk" "$ROOT/wcB"
WC_A=$ROOT/wcA; WC_B=$ROOT/wcB; URL="file://$ROOT/repo/trunk"
T_A="$WC_A/a.txt"

# ===== A. 属性字节样例（设置在 wcA 的 a.txt；bin.dat / docs/d.txt 单独处理）=====
prop_bytes A-multi   p-multi   'l1\nl2 中文\nl3\n' "$T_A"
prop_bytes A-crlf    p-crlf    'l1\r\nl2\r\n' "$T_A"
prop_bytes A-cr      p-cr      'a\rb' "$T_A"
prop_bytes A-empty   p-empty   '' "$T_A"
prop_bytes A-nl      p-nl      '\n' "$T_A"
prop_bytes A-cronly  p-cronly  '\r' "$T_A"
prop_bytes A-space   p-space   ' ' "$T_A"
prop_bytes A-ws      p-ws      '  lead\ntrail  \n\n\n' "$T_A"
prop_bytes A-tab     p-tab     'a\tb' "$T_A"
prop_bytes A-xml     p-xml     '<tag attr="x"> & '\''text'\'' ]]>\n' "$T_A"
prop_bytes A-esc     p-esc     'a\x1bb\n' "$T_A"
prop_bytes A-vt      p-vt      'a\x0b\x0c\n' "$T_A"
prop_bytes A-del     p-del     'a\x7fb\n' "$T_A"
prop_bytes A-gbk     p-gbk     '\xd6\xd0\xce\xc4' "$T_A"
prop_bytes A-nul     p-nul     'a\x00b' "$T_A"
prop_bytes A-utf8    p-utf8    'emoji \xf0\x9f\x98\x80 \xc3\xbc\n' "$T_A"
prop_bytes A-bom     p-bom     '\xef\xbb\xbftext' "$T_A"
prop_bytes A-nel     p-nel     'a\xc2\x85b\xe2\x80\xa8c\n' "$T_A"
prop_bytes A-fffe    p-fffe    'a\xef\xbf\xbeb\xef\xbf\xbf\n' "$T_A"
prop_bytes A-cname   '中文.名:x' 'v\n' "$T_A"
prop_bytes A-dashname -lead    'v\n' "$T_A" dash
run A-needslock s propset svn:needs-lock on "$T_A"
note "$SUMA" A-needslock 'svn:needs-lock=on'
run A-executable s propset svn:executable '' "$WC_A/bin.dat"
note "$SUMA" A-executable 'svn:executable=空值'
run A-eolstyle s propset svn:eol-style native "$WC_A/docs/d.txt"
note "$SUMA" A-eolstyle 'svn:eol-style=native'
run A-mimetype s propset svn:mime-type application/octet-stream "$WC_A/bin.dat"
note "$SUMA" A-mimetype 'svn:mime-type=application/octet-stream'
run A-needslockbin s propset svn:needs-lock on "$WC_A/bin.dat"
note "$SUMA" A-needslockbin 'svn:needs-lock=on bin.dat'

# ===== B. 拒绝与边界样例 =====
run B-R1 s propset 'has space' v "$T_A";              note "$SUMB" B-R1 '属性名含空格'
run B-R2 s propset svn:eol-style bogus "$T_A";        note "$SUMB" B-R2 'eol-style 非法取值'
run B-R3 s propset '' v "$T_A";                       note "$SUMB" B-R3 '属性名为空串'
run B-R4 s propset svn:needs-lock '' "$WC_A/docs/d.txt"; note "$SUMB" B-R4 'needs-lock 空值'
(cd "$WC_A" && run B-R4get s propget --strict svn:needs-lock docs/d.txt); note "$SUMB" B-R4get 'needs-lock 空值读回'
run B-R5 s propset svn:executable yes "$WC_A/docs/d.txt"; note "$SUMB" B-R5 'executable 非空值'
run B-R6 s propset svn:ignore x "$T_A";               note "$SUMB" B-R6 '目录属性设在文件上'
run B-R7 s propset svn:mergeinfo '/trunk:1' "$T_A";   note "$SUMB" B-R7 'mergeinfo 设在普通文件'
run B-R8a s propset p-new '' "$T_A";                  note "$SUMB" B-R8a '首次设空值'
run B-R8b s propset p-new '' "$T_A";                  note "$SUMB" B-R8b '重复设空值'

# ===== C. proplist 读取形态 =====
(cd "$WC_A" && run P1 s proplist --xml --verbose --depth empty -- a.txt);        c_note P1 '主样例:相对路径'
(cd "$WORK_DIR" && run P2 s proplist --xml --verbose --depth empty -- "$WC_A/a.txt"); c_note P2 '绝对路径 cwd=WORK_DIR'
(cd "$WORK_DIR" && run P3 s proplist --xml --verbose --depth empty -- v1/wcA/a.txt); c_note P3 '相对路径 cwd=WORK_DIR'
(cd "$WC_A" && run P4 s proplist --xml --verbose --depth empty -- 'docs/b@3.txt@'); c_note P4 '含@文件已转义'
(cd "$WC_A" && run P5 s proplist --xml --verbose --depth empty -- 'docs/b@3.txt');  c_note P5 '含@文件未转义(期望报错)'
(cd "$WC_A" && run P6 s proplist --xml --verbose --depth empty -- docs);           c_note P6 '目录自身'
(cd "$WC_A" && run P7 s proplist --xml --verbose --depth empty -- .);              c_note P7 '目标为点'
(cd "$WC_A" && run P7r s proplist --xml --verbose --depth empty -- ./);            c_note P7r '目标为点斜杠(形态对照)'
run P8 s proplist --xml --verbose --depth empty -- "$WC_A";                        c_note P8 '副本根绝对路径'
run P9 s proplist --xml --verbose --depth empty -- "$WC_A/nonexistent.txt";        c_note P9 '不存在路径'
run P10 s proplist --xml --verbose --depth empty -- "$WC_A/a.txt" "$WC_A/docs";    c_note P10 '两个 target'
(cd "$WC_A" && run P11 s proplist --xml --verbose --depth files -- docs);          c_note P11 'depth=files 对目录'
run P12 s proplist --xml --verbose --depth empty -- "$WC_A/sp ace.txt";            c_note P12 '含空格路径'
run P13 s proplist --xml --verbose --depth empty -- "$WC_A/quo'te.txt";            c_note P13 '含单引号路径'
ln -s "$WC_A" "$ROOT/linkA"
run P14 s proplist --xml --verbose --depth empty -- "$ROOT/linkA/a.txt";           c_note P14 '经符号链接'
run P15 s proplist --xml --verbose --depth empty -- "$WC_A/Docs";                  c_note P15 '大小写变体(macOS 不区分)'
run P16 s propget --xml p-multi "$WC_A/a.txt";                                     c_note P16 'propget --xml'
(cd "$WC_A" && run P17 s propget --strict p-multi a.txt);                          c_note P17 'propget --strict'

# P18 读回对照：对 A 表全部属性 propget --strict 存盘并 cmp
mkdir -p "$OUT_DIR/bytes"
PB="$OUT_DIR/prop-bytes.txt"
echo '属性名 | 写入字节 | 读回字节 | 一致' > "$PB"
readback() { # readback <属性名> [需要--]
  local name=$1
  local rb="$OUT_DIR/bytes/readback-$name.bin"
  if [ "${2:-}" = dash ]; then (cd "$WC_A" && s propget --strict -- "$name" a.txt > "$rb" 2>/dev/null)
  else (cd "$WC_A" && s propget --strict "$name" a.txt > "$rb" 2>/dev/null); fi
  local w r m=no
  w=$(wc -c < "$OUT_DIR/bytes/$name.bin" | tr -d ' ')
  r=$(wc -c < "$rb" | tr -d ' ')
  cmp -s "$OUT_DIR/bytes/$name.bin" "$rb" && m=yes
  printf '%s | %s | %s | %s\n' "$name" "$w" "$r" "$m" >> "$PB"
}
for n in p-multi p-crlf p-cr p-empty p-nl p-cronly p-space p-ws p-tab p-xml p-esc \
         p-vt p-del p-gbk p-nul p-utf8 p-bom p-nel p-fffe; do readback "$n"; done
readback '中文.名:x'
readback -lead dash

# P19 提交属性后改 p-multi 不提交，看 proplist 显示 WC 当前值
run P19-commit s commit -m props "$WC_A"
printf 'changed\n' > "$WORK_DIR/tmp-p-changed.bin"
run P19-set s propset -F "$WORK_DIR/tmp-p-changed.bin" p-multi "$T_A"
(cd "$WC_A" && run P19 s proplist --xml --verbose --depth empty -- a.txt); c_note P19 '提交后改值未提交'
# P20 propdel 空值属性
run P20-del s propdel p-empty "$T_A"
(cd "$WC_A" && run P20 s proplist --xml --verbose --depth empty -- a.txt); c_note P20 '删除 p-empty 后'
# P21 locale 对比
(cd "$WC_A" && run_raw P21C env LC_ALL=C LANG=C "$M6_SVN" --config-dir "$CFG_DIR" --non-interactive proplist --xml --verbose --depth empty -- a.txt)
(cd "$WC_A" && run_raw P21Z env LC_ALL=zh_CN.UTF-8 LANG=zh_CN.UTF-8 "$M6_SVN" --config-dir "$CFG_DIR" --non-interactive proplist --xml --verbose --depth empty -- a.txt)
diff "$OUT_DIR/P1.out" "$OUT_DIR/P21C.out" > "$OUT_DIR/P21C.diff" 2>&1
diff "$OUT_DIR/P1.out" "$OUT_DIR/P21Z.out" > "$OUT_DIR/P21Z.diff" 2>&1
c_note P21C 'locale=C vs P1'; c_note P21Z 'locale=zh_CN vs P1'
# P22 propinfo 是否存在
run P22 s help propinfo
if [ "$(rc_of P22)" = 0 ]; then run P22x s propinfo --xml p-multi "$T_A"; fi
# P23 未纳管文件 / P24 本地缺失文件
echo x > "$WC_A/untracked.txt"
run P23 s proplist --xml --verbose --depth empty -- "$WC_A/untracked.txt"; c_note P23 '未纳管文件'
rm -f "$WC_A/miss.txt"
run P24 s proplist --xml --verbose --depth empty -- "$WC_A/miss.txt";      c_note P24 '本地缺失'
# P25 输出尾部字节
(cd "$WC_A" && s proplist --xml --verbose --depth empty -- a.txt | tail -c 20 | xxd > "$OUT_DIR/P25-tail.xxd" 2>&1)

# ===== D. 异常状态 + info --xml --depth files =====
echo new > "$WC_A/added.txt"; run D-add s add "$WC_A/added.txt"; note "$SUMD" D-add '计划新增 added.txt'
run D-del s delete "$WC_A/del.txt"; note "$SUMD" D-del '计划删除 del.txt'
run D-rep1 s delete "$WC_A/rep.txt"
printf 'r' > "$WC_A/rep.txt"
run D-rep2 s add "$WC_A/rep.txt"
if [ "$(rc_of D-rep2)" != 0 ]; then run D-rep2f s add --force "$WC_A/rep.txt"; fi
note "$SUMD" D-rep2 'replace rep.txt(失败则看 D-rep2f)'
mkdir -p "$WC_A/newdir"; echo x > "$WC_A/newdir/f.txt"
run D-adddir s add "$WC_A/newdir"; note "$SUMD" D-adddir '计划新增目录 newdir'
chmod u+w "$WC_A/a.txt" # needs-lock 文件在 WC 中只读，本地编辑前先解除只读位
printf 'mod\n' >> "$WC_A/a.txt"
run D-propdir s propset p-local v "$WC_A/docs"; note "$SUMD" D-propdir '目录本地属性 docs'
(cd "$WC_A" && run I1 s info --xml --depth files -- .);        c_note I1 '主样例:depth files 点目标'
run I2 s info --xml --depth files -- "$WC_A";                  c_note I2 'depth files 绝对路径'
(cd "$WC_A" && run I3 s info --xml --depth files -- docs);     c_note I3 'depth files docs'
run I4 s info --xml --depth empty -- "$WC_A/miss.txt";         c_note I4 '本地缺失'
run I5 s info --xml --depth empty -- "$WC_A/added.txt";        c_note I5 '计划新增'
run I6 s info --xml --depth empty -- "$WC_A/del.txt";          c_note I6 '计划删除'
run I7 s info --xml --depth empty -- "$WC_A/untracked.txt";    c_note I7 '未纳管'
mkdir -p "$WC_A/at@dir"; echo x > "$WC_A/at@dir/f.txt"
(cd "$WC_A" && run D-iat s add "$WC_A/at@dir@")
(cd "$WC_A" && run I8 s info --xml --depth files -- 'at@dir@'); c_note I8 '含@目录已转义'
(cd "$WC_A" && run_raw I9C env LC_ALL=C LANG=C "$M6_SVN" --config-dir "$CFG_DIR" --non-interactive info --xml --depth files -- .)
(cd "$WC_A" && run_raw I9Z env LC_ALL=zh_CN.UTF-8 LANG=zh_CN.UTF-8 "$M6_SVN" --config-dir "$CFG_DIR" --non-interactive info --xml --depth files -- .)
diff "$OUT_DIR/I1.out" "$OUT_DIR/I9C.out" > "$OUT_DIR/I9C.diff" 2>&1
diff "$OUT_DIR/I1.out" "$OUT_DIR/I9Z.out" > "$OUT_DIR/I9Z.diff" 2>&1
c_note I9C 'info locale=C vs I1'; c_note I9Z 'info locale=zh_CN vs I1'

# ===== E. 锁令牌样例 =====
# lock 要求 WC 基线为最新版本：属性提交后 HEAD 前移，先同步两份检出
run E0-upA s update "$WC_A"; e_note E0-upA 'wcA 同步到 HEAD'
run E0-upB s update "$WC_B"; e_note E0-upB 'wcB 同步到 HEAD'
(cd "$WC_A" && run K1 s lock -m "first lock" a.txt);           e_note K1 'needs-lock 文件首次加锁'
ls -l "$WC_A/a.txt" > "$OUT_DIR/K1-ls.out" 2>&1                # 加锁后文件权限(是否变可写)
run K2 s info --xml -- "$WC_A/a.txt";                          e_note K2 '本地 info(含 token)'
run K3 s info --xml -- "$URL/a.txt@";                          e_note K3 '远端 info'
(cd "$WC_B" && run K4 s lock --force -m stolen a.txt);         e_note K4 'wcB 强制抢锁'
run K5 s info --xml -- "$WC_A/a.txt";                          e_note K5 '抢锁后 wcA 本地令牌'
run K6 s info --xml -- "$WC_B/a.txt";                          e_note K6 'wcB 本地令牌'
run K7 s info --xml -- "$URL/a.txt@";                          e_note K7 '抢锁后远端'
(cd "$WC_A" && run K8 s status --xml --verbose a.txt);         e_note K8 'status 单文件失效标记'
run K8b s status --xml "$WC_A";                                e_note K8b 'status 整棵树'
(cd "$WC_A" && run K9 s unlock a.txt);                         e_note K9 '旧令牌普通解锁(期望失败)'
(cd "$WC_A" && run K10 s unlock --force a.txt);                e_note K10 '强制解锁'
run K11 s info --xml -- "$URL/a.txt@";                         e_note K11 '解锁后远端(应无锁)'
run K12 s info --xml -- "$WC_A/a.txt";                         e_note K12 '强制解锁后本地令牌是否残留'
(cd "$WC_A" && run K13 s lock -m at 'docs/b@3.txt@');          e_note K13 '含@文件转义加锁'
(cd "$WC_A" && run K14 s lock -m at2 'docs/b@3.txt');          e_note K14 '含@文件未转义(@3 视为 peg)'
(cd "$WC_A" && run K15 s unlock 'docs/b@3.txt@');              e_note K15 '含@文件解锁'
(cd "$WC_A" && run K16 s lock docs);                           e_note K16 '目录加锁(期望报错)'
(cd "$WC_A" && run K17 s lock added.txt);                      e_note K17 '未提交新增加锁'
(cd "$WC_A" && run K18 s lock del.txt);                        e_note K18 '计划删除加锁'
run K18r s info --xml -- "$URL/del.txt@";                      e_note K18r 'del 远端'
(cd "$WC_A" && run K18u s unlock del.txt);                     e_note K18u 'del 解锁'
(cd "$WC_A" && run K19 s lock miss.txt);                       e_note K19 '本地缺失加锁'
run K19r s info --xml -- "$URL/miss.txt@";                     e_note K19r 'miss 远端'
(cd "$WC_A" && run K19u s unlock miss.txt);                    e_note K19u 'miss 解锁(清除本地令牌常因文件缺失失败)'
run K19cln s cleanup "$WC_A"; e_note K19cln '恢复 work queue 以继续后续采样'
(cd "$WC_A" && run K20 s lock rep.txt);                        e_note K20 'replace 状态加锁'
(cd "$WC_A" && run K20u s unlock rep.txt);                     e_note K20u 'rep 解锁'
(cd "$WC_A" && run K21 s lock untracked.txt);                  e_note K21 '未纳管加锁'
(cd "$WC_B" && run K22a s lock -m kb bin.dat);                 e_note K22a 'wcB 先锁 bin.dat'
(cd "$WC_A" && run K22b s lock -m ka bin.dat);                 e_note K22b 'wcA 后锁(期望报错)'
(cd "$WC_B" && run K22c s unlock bin.dat);                     e_note K22c 'wcB 解锁'
(cd "$WC_A" && run K23 s lock -m "$(printf 'l1\nl2')" docs/d.txt); e_note K23 '多行备注加锁'
run K23r s info --xml -- "$URL/docs/d.txt@";                   e_note K23r 'comment 换行的远端形态'
(cd "$WC_A" && run K23u s unlock docs/d.txt);                  e_note K23u 'd.txt 解锁以继续 K24'
(cd "$WC_A" && run K24 s lock -m '<b>&"'\''</b>' docs/d.txt)
e_note K24 '备注含 XML 特殊字符'
run K24r s info --xml -- "$URL/docs/d.txt@";                   e_note K24r 'comment 转义的远端形态'
(cd "$WC_A" && run K24u s unlock docs/d.txt);                  e_note K24u 'd.txt 解锁'
(cd "$WC_A" && run K25a s lock -m ka bin.dat);                 e_note K25a 'wcA 普通锁 bin.dat'
(cd "$WC_B" && run K25b s unlock --force bin.dat);             e_note K25b 'wcB 强制解锁他人锁'
run K26 s info --xml -- "$URL/bin.dat@";                       e_note K26 '强制解锁后远端'
(cd "$WC_A" && run_raw K27C env LC_ALL=C LANG=C "$M6_SVN" --config-dir "$CFG_DIR" --non-interactive lock -m c 'sp ace.txt'); e_note K27C 'lock stdout locale=C'
(cd "$WC_A" && run K27u1 s unlock 'sp ace.txt')
(cd "$WC_A" && run_raw K27Z env LC_ALL=zh_CN.UTF-8 LANG=zh_CN.UTF-8 "$M6_SVN" --config-dir "$CFG_DIR" --non-interactive lock -m zh 'sp ace.txt'); e_note K27Z 'lock stdout locale=zh_CN'
(cd "$WC_A" && run K27u2 s unlock 'sp ace.txt')
run K28 s info --xml --depth files -- "$WC_A";                 c_note K28 '综合样例:列表状态+锁'

# ===== 汇总 SUMMARY.md =====
{
  echo '# M6 stage0 探针：属性 XML + 文件锁令牌（svn 1.15.0, file://）'
  echo
  echo "- svn: $($M6_SVN --version | head -1)"
  echo "- 仓库: $ROOT/repo，检出 wcA / wcB，URL=$URL"
  echo
  echo '## A. 属性写入（rc / stderr 首行 / 属性名）'
  echo '| tag | rc | stderr 首行 | 属性名 |'; echo '|---|---|---|---|'; cat "$SUMA"
  echo
  echo '## B. 拒绝与边界（rc / stderr 首行 / 说明）'
  echo '| tag | rc | stderr 首行 | 说明 |'; echo '|---|---|---|---|'; cat "$SUMB"
  echo
  echo '## C. proplist/propget 读取形态（rc / property 条目数 / target path / 说明）'
  echo '| tag | rc | 条目 | target path | 说明 |'; echo '|---|---|---|---|---|'; cat "$SUMC"
  echo
  echo '## P18 属性字节写读对照'
  cat "$PB"
  echo
  echo '## D. info --xml 异常状态（rc / stderr 首行 / 说明）'
  echo '| tag | rc | stderr 首行 | 说明 |'; echo '|---|---|---|---|'; cat "$SUMD"
  echo
  echo '### I1 条目明细（entry 起始标签，标签跨多行已折叠为单行）'
  tr '\n' ' ' < "$OUT_DIR/I1.out" | grep -o '<entry[^>]*>' | sed 's/<entry/\n<entry/' | sed 's/^/    /'
  echo
  echo '## E. 锁（rc / stderr 首行 / token 前 8 位 / 说明）'
  echo '| tag | rc | stderr 首行 | token | 说明 |'; echo '|---|---|---|---|---|'; cat "$SUME"
} > "$OUT_DIR/SUMMARY.md"
rm -f "$SUMA" "$SUMB" "$SUMC" "$SUMD" "$SUME"
echo "DONE: $OUT_DIR/SUMMARY.md"
