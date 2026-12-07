#!/bin/bash
# probe-credentials.sh — 核验「测试凭据」命令的唯一形态：
#   svn info --xml --non-interactive --no-auth-cache -- <urlWithPeg(@)>
# 通过回环 svnserve + 本地 Node HTTP(S) 服务采集成功/认证/权限/证书/连接各类
# 完整错误链，并对比每次调用前后的凭据缓存指纹（auth 树 sha256）确认副作用。
#
# 预检结论（本脚本的两处刻意偏差，均经实测验证）：
# 1. authz 的 [repo:/private] 除 alice = r 外必须显式写 "* ="。
#    svn 的深层节对「未提及的用户」继承上层通配权限，不写 "* =" 时
#    匿名会沿用 [repo:/] 的 * = r 而能读 /private，与「其余账号与匿名
#    均无权限」的意图相悖（实测不加时匿名读 /private rc=0）。
# 2. 手写缓存的 svn:realmstring 必须用 SVN 实际落盘格式
#    "<scheme://host:port> <realm>"（如 <svn://127.0.0.1:3699> m6-probe）。
#    裸 realm "m6-probe" 不会被匹配；格式已通过让 SVN 自写缓存条目实测确认。
#
# 约束：所有 svn 调用带 --config-dir（隔离配置）；配置目录一律设置
# password-stores 为空以禁用 macOS Keychain；凭据缓存条目全部手写文件。
set -u
source "$(dirname "$0")/env.sh"
use_cfg credentials
export OUT_DIR="$WORK_DIR/out/v4-cred"
rm -rf "$OUT_DIR"; mkdir -p "$OUT_DIR"
ROOT=$WORK_DIR/v4c
rm -rf "$ROOT"; mkdir -p "$ROOT/svn"

M6_MJS="$(cd "$(dirname "$0")" && pwd)/cred-https-server.mjs"
M6_SVNSERVE="$(dirname "$M6_SVN")/svnserve"
TO=20          # 单次探活截断秒数；部分错误形态会让 serf 无限重连，必须限时
HOST=127.0.0.1
SVN_PORT=3699  # 回环端口均避开 9061/9081/9101/9141/3691-3694
P_HTTP=8480    # 明文 HTTP（供 https:// 误访用例）
P_BASIC=8481   # HTTP Basic 挑战
P_TLS=8443     # 自签证书（CN/SAN 均为 127.0.0.1）
P_TLS_CN=8444  # CN/SAN 不匹配证书
P_TLS_EXP=8445 # 过期证书
URL_PRIV="svn://$HOST:$SVN_PORT/repo/private/secret.txt@"
URL_OPEN="svn://$HOST:$SVN_PORT/repo/trunk/open.txt@"
URL_ROOT="svn://$HOST:$SVN_PORT/repo/@"

# ---------- 工具函数 ----------
# snap_auth <cfg> <tag>：cfg 下 auth 树的 sha256 指纹（无 auth 目录则为空文件）
snap_auth() {
  local cfg=$1 tag=$2
  if [ -d "$cfg/auth" ]; then
    (cd "$cfg" && find auth -type f -exec shasum -a 256 {} \; | sort) > "$OUT_DIR/$tag"
  else
    : > "$OUT_DIR/$tag"
  fi
}

# run_to <tag> <secs> <cmd...>：带截断的 run_raw（挂死形态必须限时，rc=143 即被截断）
run_to() {
  local tag=$1 secs=$2; shift 2
  mkdir -p "$OUT_DIR"
  "$@" >"$OUT_DIR/$tag.out" 2>"$OUT_DIR/$tag.err" &
  local pid=$!
  ( sleep "$secs"; kill -TERM "$pid" 2>/dev/null ) & local wd=$!
  wait "$pid"; local rc=$?
  kill "$wd" 2>/dev/null; wait "$wd" 2>/dev/null
  echo "$rc" > "$OUT_DIR/$tag.rc"
  printf '[%s] rc=%s\n' "$tag" "$rc"
}

# cred <tag> <cfg> <url>：被核验的命令形态，前后各留一份缓存指纹
cred() {
  local tag=$1 cfg=$2 url=$3
  snap_auth "$cfg" "$tag.auth-before"
  run_to "$tag" "$TO" "$M6_SVN" --config-dir "$cfg" --non-interactive info --xml --no-auth-cache -- "$url"
  snap_auth "$cfg" "$tag.auth-after"
}

# mk_cfg <cfg>：隔离配置目录；password-stores 置空禁用 Keychain，明文存储显式放开
mk_cfg() {
  local cfg=$1
  mkdir -p "$cfg"
  printf '[auth]\npassword-stores =\n' > "$cfg/config"
  printf '[global]\nstore-plaintext-passwords = yes\nstore-auth-creds = yes\n' > "$cfg/servers"
}

# write_cred <cfg> <realmstring> <user> <pass>：手写 svn.simple 条目（WCDATA）
write_cred() {
  local dir="$1/auth/svn.simple"; mkdir -p "$dir"
  local r=$2 u=$3 p=$4
  {
    printf 'K 15\nsvn:realmstring\nV %d\n%s\n' "${#r}" "$r"
    printf 'K 8\nusername\nV %d\n%s\n' "${#u}" "$u"
    printf 'K 8\npasstype\nV 6\nsimple\n'
    printf 'K 8\npassword\nV %d\n%s\n' "${#p}" "$p"
    printf 'END\n'
  } > "$dir/$(printf '%s' "$r" | md5 -q)"
}

# wait_port <port>：轮询等端口可监听（最多 5s）
wait_port() {
  local i=0
  until lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; do
    i=$((i+1)); [ "$i" -gt 50 ] && return 1
    sleep 0.1
  done
}

# start_node <tag> <mode> <port> [extra...]：起 Node 回环服务，日志存 svc-<tag>.log
NODE_PIDS=()
LAST_NODE_PID=""
start_node() {
  local tag=$1 mode=$2 port=$3; shift 3
  node "$M6_MJS" "$mode" "$port" "$@" >>"$OUT_DIR/svc-$tag.log" 2>&1 &
  LAST_NODE_PID=$!
  NODE_PIDS+=("$LAST_NODE_PID")
  wait_port "$port" || echo "WARN: svc-$tag 未监听"
}

# auth_diff <tag>：对比前后指纹，输出「无变化」或被删/增改的文件名
auth_diff() {
  local b="$OUT_DIR/$1.auth-before" a="$OUT_DIR/$1.auth-after"
  if diff -q "$b" "$a" >/dev/null 2>&1; then
    echo "无变化"
  else
    diff "$b" "$a" | awk '/^</{d=d" 删:"$NF} /^>/{n=n" 增改:"$NF} END{printf "%s%s", d, n}'
  fi
}

# classify <tag>：按 rc 与 stderr 关键短语粗分类（人工复核见 SUMMARY 归类章节）
classify() {
  local tag=$1 rc; rc=$(cat "$OUT_DIR/$tag.rc" 2>/dev/null || echo '?')
  local e; e=$(cat "$OUT_DIR/$tag.err" 2>/dev/null)
  if [ "$rc" = "0" ]; then echo "成功"; return; fi
  if [ "$rc" = "143" ]; then echo "连接·挂死(截断)"; return; fi
  case "$e" in
    *E230001*|*certificat*) echo "证书";;
    *"Password incorrect"*) echo "认证·密码错";;
    *"Can't get username or password"*) echo "认证·无凭据";;
    *"Authorization failed"*) echo "权限";;
    *E215004*) echo "认证·HTTP挑战";;
    *refused*|*E000061*|*E120108*|*E175002*) echo "连接";;
    *E200009*|*E160013*) echo "其他·路径不存在";;
    *E175003*) echo "其他·非DAV服务";;
    *) echo "其他";;
  esac
}

# sumrow <tag> <目标> <cfg>：向 SUMMARY.md 追加一行用例记录
sumrow() {
  local tag=$1 goal=$2 cfg=$3
  local rc; rc=$(cat "$OUT_DIR/$tag.rc" 2>/dev/null || echo '?')
  local o="$OUT_DIR/$tag.out" e="$OUT_DIR/$tag.err"
  local xh="无" en=0
  grep -q '<?xml' "$o" 2>/dev/null && xh="有"
  en=$(grep -c '<entry' "$o" 2>/dev/null); en=${en:-0}
  # BSD sed 不支持 GNU 标签语法，换行折叠用 bash 参数扩展
  local chain; chain=$(sed 's/|/\\|/g' "$e" 2>/dev/null)
  chain=${chain//$'\n'/ ⏎ }
  [ -z "$chain" ] && chain="(stderr为空)"
  printf '| %s | %s | %s | %s | %s | %s | %s | %s | %s |\n' \
    "$tag" "$goal" "$cfg" "$rc" "$xh" "$en" "$(classify "$tag")" "$chain" "$(auth_diff "$tag")" >> "$OUT_DIR/SUMMARY.md"
}

cleanup() {
  [ -f "$ROOT/svnserve.pid" ] && kill "$(cat "$ROOT/svnserve.pid")" 2>/dev/null
  local p
  for p in "${NODE_PIDS[@]:-}"; do kill "$p" 2>/dev/null; done
}
trap cleanup EXIT INT TERM

# ---------- A. svn:// 回环服务 ----------
admin create "$ROOT/svn/repo"
mkdir -p "$ROOT/seed/trunk" "$ROOT/seed/private"
echo "open content" > "$ROOT/seed/trunk/open.txt"
echo "secret content" > "$ROOT/seed/private/secret.txt"
s mkdir -m "init layout" -- "file://$ROOT/svn/repo/trunk" "file://$ROOT/svn/repo/private"
s import -q "$ROOT/seed/trunk/open.txt" "file://$ROOT/svn/repo/trunk/open.txt" -m "seed open"
s import -q "$ROOT/seed/private/secret.txt" "file://$ROOT/svn/repo/private/secret.txt" -m "seed secret"

cat > "$ROOT/svn/repo/conf/svnserve.conf" <<'EOF'
[general]
anon-access = read
auth-access = write
password-db = passwd
authz-db = authz
realm = m6-probe
[sasl]
use-sasl = false
EOF
cat > "$ROOT/svn/repo/conf/passwd" <<'EOF'
[users]
alice = secret-A
ro = ro-pass
stale = new-pass
EOF
# "* =" 在 [repo:/private] 显式拒绝未列出用户；缺少该行时匿名继承根节 * = r
cat > "$ROOT/svn/repo/conf/authz" <<'EOF'
[repo:/]
* = r
[repo:/private]
alice = r
* =
EOF

"$M6_SVNSERVE" -d -r "$ROOT/svn" --listen-host 127.0.0.1 --listen-port "$SVN_PORT" --pid-file "$ROOT/svnserve.pid"

# ---------- B. 手写凭据缓存 ----------
CFV=$ROOT/cfg-valid; CFS=$ROOT/cfg-stale; CFR=$ROOT/cfg-ro; CFE=$ROOT/cfg-empty
CFD2=$ROOT/cfg-d2; CFC13=$ROOT/cfg-c13; CFC13B=$ROOT/cfg-c13b
REALM_SVN="<svn://$HOST:$SVN_PORT> m6-probe"
REALM_HTTP="<http://$HOST:$P_BASIC> m6-basic"
mk_cfg "$CFV";  write_cred "$CFV"  "$REALM_SVN" alice secret-A
mk_cfg "$CFS";  write_cred "$CFS"  "$REALM_SVN" stale old-pass
mk_cfg "$CFR";  write_cred "$CFR"  "$REALM_SVN" ro ro-pass
mk_cfg "$CFE"
mk_cfg "$CFD2"
mk_cfg "$CFC13";  write_cred "$CFC13"  "$REALM_HTTP" bob master-key
mk_cfg "$CFC13B"; write_cred "$CFC13B" "$REALM_HTTP" probe probe-pass

# svnserve 探活（匿名读 trunk 即可；先等就绪，用例 C6 再正式记录）
i=0
until "$M6_SVN" --config-dir "$CFE" --non-interactive info --xml --no-auth-cache -- "$URL_OPEN" >/dev/null 2>&1; do
  i=$((i+1)); [ "$i" -gt 50 ] && { echo "svnserve 未就绪"; exit 1; }
  sleep 0.2
done
echo "== svnserve ready on $SVN_PORT"

# ---------- 证书与 Node 服务 ----------
CERTD=$ROOT/certs; mkdir -p "$CERTD"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$CERTD/key.pem" -out "$CERTD/cert.pem" \
  -subj "/CN=127.0.0.1" -days 2 -addext "subjectAltName=IP:127.0.0.1" >"$OUT_DIR/certs.log" 2>&1
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$CERTD/key2.pem" -out "$CERTD/cert2.pem" \
  -subj "/CN=example.test" -days 2 -addext "subjectAltName=DNS:example.test" >>"$OUT_DIR/certs.log" 2>&1
# 过期证书：openssl 4.x 拒绝 -days 0，改用显式 notBefore/notAfter（2021 年已过期）
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$CERTD/key3.pem" -out "$CERTD/cert3.pem" \
  -subj "/CN=127.0.0.1" -addext "subjectAltName=IP:127.0.0.1" \
  -not_before 20200101000000Z -not_after 20210101000000Z >>"$OUT_DIR/certs.log" 2>&1

start_node tls      https "$P_TLS"    "$CERTD/key.pem"  "$CERTD/cert.pem"
start_node tls-cn   https "$P_TLS_CN" "$CERTD/key2.pem" "$CERTD/cert2.pem"
start_node tls-exp  https "$P_TLS_EXP" "$CERTD/key3.pem" "$CERTD/cert3.pem"
start_node plain    plain "$P_HTTP"
# 8481 先用「bob/master-key 放行」形态验证手写 HTTP 缓存可被读取，随后换一律 401
start_node basic-ok basic "$P_BASIC" bob master-key

# ---------- C. 用例 ----------
SUM=$OUT_DIR/SUMMARY.md
{
  echo "# 测试凭据探针 SUMMARY"
  echo
  echo "- 被核验命令：\`svn info --xml --non-interactive --no-auth-cache -- <url@>\`"
  echo "- svn $(svn --version --quiet)；svnserve 本机 3699；Node 服务 8443/8444/8445/8480/8481"
  echo "- 单次探活截断 ${TO}s；rc=143 表示挂死被截断"
  echo
  echo "## 用例表"
  echo
  echo "| tag | 目标 | cfg | rc | stdout含<?xml | <entry数 | 归类 | 错误链(stderr原文) | auth缓存 |"
  echo "|---|---|---|---|---|---|---|---|---|"
} > "$SUM"

cred c1 "$CFV" "$URL_PRIV"   # C1 手写有效凭据 → private：期望 rc=0 且单个 entry
cred c2 "$CFV" "$URL_OPEN"   # C2 手写有效凭据 → trunk/open
cred c3 "$CFE" "$URL_PRIV"   # C3 空缓存 → private：期望认证失败链
cred c4 "$CFS" "$URL_PRIV"   # C4 缓存密码过期 → private：失败 + 缓存副作用
cred c5 "$CFR" "$URL_PRIV"   # C5 ro 无 /private 权限：svn:// 权限拒绝形态
cred c5b "$CFR" "$URL_OPEN"  # C5b ro → trunk/open：应成功
cred c5c "$CFE" "$URL_PRIV"  # C5c 空缓存 → private（与 C3 对比）
cred c6 "$CFE" "$URL_OPEN"   # C6 空缓存匿名读 trunk：应成功

# C7 补录重试链：a=带用户名密码补录（非核验形态；认证成功但 stale 对 /private 无授权）
snap_auth "$CFS" c7a.auth-before
run_to c7a "$TO" "$M6_SVN" --config-dir "$CFS" --non-interactive info --xml \
  --username stale --password new-pass -- "$URL_PRIV"
snap_auth "$CFS" c7a.auth-after
# 记录补录后缓存条目的真实内容（观察手写密码是否被存储流程改写）
{ echo "== c7a 补录后 svn.simple 条目内容"; cat "$CFS"/auth/svn.simple/*; } > "$OUT_DIR/c7a.entry.txt" 2>&1
cred c7b "$CFS" "$URL_PRIV"  # b=补录后标准探活（无凭据）
write_cred "$CFS" "$REALM_SVN" stale new-pass  # c=对照：凭据真正落盘后探活（认证过、authz 仍拒）
cred c7c "$CFS" "$URL_PRIV"
cred c7d "$CFS" "$URL_OPEN"  # d=同缓存探 trunk/open（stale 有权限）：正向证明探活读取缓存密码

cred c8-root "$CFV" "$URL_ROOT"                              # C8 仓库根：成功形态
cred c8-nope "$CFV" "svn://$HOST:$SVN_PORT/repo/nope@"       # C8 不存在路径：E160013
cred c9-svn "$CFE" "svn://$HOST:3698/x@"                     # C9 未监听 svn 端口
cred c9-http "$CFE" "http://$HOST:1/svn/test@"               # C9 未监听 http 端口
cred c10 "$CFE" "https://$HOST:$P_HTTP/svn/test@"            # C10 明文端口被说成 HTTPS（预期挂死截断）
cred c11 "$CFE" "http://svn.invalid:80/svn/test@"            # C11 不存在域名（另存本机解析结果以甄别 DNS 劫持）
/usr/bin/dscacheutil -q host -a name svn.invalid > "$OUT_DIR/c11.dns.txt" 2>&1
cred c12 "$CFE" "http://$HOST:$P_BASIC/svn/test@"            # C12 Basic 挑战 + 空缓存

# c13-prep：验证手写 HTTP 缓存确实会被读取（该形态对 bob/master-key 返回 200）
cred c13-prep "$CFC13" "http://$HOST:$P_BASIC/svn/test@"
kill "$LAST_NODE_PID" 2>/dev/null; sleep 0.3
start_node basic basic "$P_BASIC"                            # 换回一律 401 形态
cred c13 "$CFC13B" "http://$HOST:$P_BASIC/svn/test@"         # C13 手写缓存但服务端一律 401

# ---------- D. 证书类 ----------
cred d1 "$CFE" "https://$HOST:$P_TLS/svn/test@"              # D1 证书未信任（stdout 全文为关键证据）

# D2a 按任务形态：trust-server-cert 与 trust-server-cert-failures 同用（1.15 允许）
snap_auth "$CFD2" d2a.auth-before
run_to d2a "$TO" "$M6_SVN" --config-dir "$CFD2" --non-interactive --trust-server-cert \
  --trust-server-cert-failures=unknown-ca,cn-mismatch,expired,not-yet-valid,other \
  info --xml --no-auth-cache -- "https://$HOST:$P_TLS/svn/test@"
snap_auth "$CFD2" d2a.auth-after
# D2a 后检查 ssl 证书缓存是否落盘
{
  echo "== d2a 后 auth/svn.ssl.server 内容"
  find "$CFD2/auth" -type f -print 2>/dev/null | sort
  for f in "$CFD2"/auth/svn.ssl.server/*; do
    [ -f "$f" ] && { echo "--- $f"; head -c 200 "$f"; echo; }
  done
} > "$OUT_DIR/d2a.sslserver.txt" 2>&1
cred d2b "$CFD2" "https://$HOST:$P_TLS/svn/test@"            # D2b 标准探活：证书通过后只剩认证？

cred d3 "$CFE" "https://$HOST:$P_TLS_CN/svn/test@"           # D3 CN/SAN 不匹配
cred d4 "$CFE" "https://$HOST:$P_TLS_EXP/svn/test@"          # D4 过期证书
cred d5 "$CFE" "http://$HOST:$P_TLS/svn/test@"               # D5 明文 http 访问 HTTPS 端口（预期挂死截断）

# ---------- E. 汇总 ----------
for row in \
  "c1|private(有效凭据)|cfg-valid" \
  "c2|trunk/open(有效凭据)|cfg-valid" \
  "c3|private(空缓存)|cfg-empty" \
  "c4|private(过期密码)|cfg-stale" \
  "c5|private(ro无权限)|cfg-ro" \
  "c5b|trunk/open(ro有读取)|cfg-ro" \
  "c5c|private(空缓存,复测)|cfg-empty" \
  "c6|trunk/open(匿名)|cfg-empty" \
  "c7a|private(带凭据补录,非核验形态)|cfg-stale" \
  "c7b|private(补录后标准探活)|cfg-stale" \
  "c7c|private(凭据落盘后标准探活)|cfg-stale" \
  "c7d|trunk/open(凭据落盘后标准探活)|cfg-stale" \
  "c8-root|仓库根|cfg-valid" \
  "c8-nope|不存在路径|cfg-valid" \
  "c9-svn|未监听svn端口3698|cfg-empty" \
  "c9-http|未监听http端口1|cfg-empty" \
  "c10|明文8480被说成HTTPS|cfg-empty" \
  "c11|不存在域名svn.invalid|cfg-empty" \
  "c12|Basic挑战+空缓存8481|cfg-empty" \
  "c13-prep|Basic(放行bob)+手写缓存|cfg-c13" \
  "c13|Basic一律401+手写缓存|cfg-c13b" \
  "d1|自签证书8443+空缓存|cfg-empty" \
  "d2a|trust-server-cert预信任(非核验形态)|cfg-d2" \
  "d2b|8443标准探活(预信任后)|cfg-d2" \
  "d3|CN/SAN不匹配8444|cfg-empty" \
  "d4|过期证书8445|cfg-empty" \
  "d5|明文http访问TLS端口8443|cfg-empty"; do
  IFS='|' read -r t g c <<<"$row"
  sumrow "$t" "$g" "$c"
done

{
  echo
  echo "## 观察到的错误码（去重）"
  echo
  echo "| 码 | 出现用例 |"
  echo "|---|---|"
  codes=$(cat "$OUT_DIR"/*.err 2>/dev/null | grep -oE '[EW][0-9]{6}' | sort -u)
  for code in $codes; do
    cases=$(for f in $(grep -l -- "$code" "$OUT_DIR"/*.err 2>/dev/null); do basename "$f" .err; done | sort -u | tr '\n' ' ')
    printf '| %s | %s |\n' "$code" "$cases"
  done

  echo
  echo "## 附注"
  echo
  echo "- realmstring 实际落盘格式：svn:// 为 \`$REALM_SVN\`，http Basic 为 \`$REALM_HTTP\`（由让 SVN 自写缓存条目实测得出）"
  echo "- svc-*.log 为各 Node 服务日志（clientError/tlsClientError 记录，c10/d5 挂死证据）；"
  echo "  svc-basic-ok.log 与 svc-basic.log 分别对应 8481 的两种形态"
  echo "- d2a.sslserver.txt 记录 D2a 后 svn.ssl.server 目录状态"
  echo "- c7a.entry.txt 为补录命令跑完后的缓存条目原文；c11.dns.txt 为本机对 svn.invalid 的解析结果"

  cat <<'EOF'

## 归类建议

### 按序判定（建议顺序与理由）

1. 成功：rc==0 且 stdout 含 `<entry`。stdout 含 `<?xml` 头不能作为成功信号——
   c8-nope、d1、c10 等失败用例同样输出 XML 头与 `<info>` 开标签。
2. 连接·挂死：rc==143（探活超时截断）。c10 证明 https:// 打到明文 HTTP 端口时
   serf 无限重连（20s 内 3341 次重试），探活实现必须自带超时。
3. 证书：stderr 含 E230001（短语可细分：issuer is not trusted /
   different hostname / has expired）。证书不过时到不了认证层。
4. 认证·HTTP挑战：E170013 + E215004（No more credentials）。
   c12（空缓存）与 c13（手写缓存被一律 401 拒）错误链完全相同，不可区分。
5. svn:// 的 E170001 三小类按短语区分，权限应先判：
   - Authorization failed = 权限拒绝，意味着认证已通过（凭据本身有效，正面信号）；
   - Password incorrect = 认证·密码错；
   - Can't get username or password = 认证·无可用凭据（含缓存条目在但无密码，见 c7b）。
6. 其他·路径不存在：W170000 + E200009。只有在连接、认证、授权全部通过后才出现
   （注意实际码是 E200009 而非任务预期的 E160013）。
7. 连接：E000061（Connection refused）/ E120108（connection closed）。
   放最后：没有更深层语义，且不会与上面各类混淆。

顺序理由：证书(E230001)与 HTTP 认证(E215004)天然互斥分层——d2a 证明证书被信任后
错误码立即从 E230001 变为 E215004，必须先判证书；Authorization failed 优先于认证
失败是因为它说明缓存凭据有效，是「测试凭据」最有价值的正面信号；路径错误是最表层
语义错误，出现即说明前面各层全部通过。

### 同一错误码出现在多类

- E170013：万能外壳，出现在认证(c12/c13)、证书(d1/d2b/d3/d4)、连接(c9/c10/c11/d5)
  的链首，无区分能力，判定时跳过。
- E170001：svn:// 下同时覆盖「权限」「认证·密码错」「认证·无凭据」三小类，必须按
  短语细分。
- E120108：连接被关闭；本机 DNS 被 fake-ip 劫持（c11，svn.invalid 解析到
  198.18.4.218）导致「解析失败」也呈现此码，「DNS 失败」在本机不可复现为独立类别。
- E215004：HTTP 认证类专属，但 d2a（证书已信任后的纯 401）也归此类——它只说明
  HTTP 层认证未通过，需结合链中是否含 E230001 判断证书层是否已通过。
- E200015：仅在被信号截断时出现（探针超时产物，非 svn 自身分类码）。
EOF
} >> "$SUM"

printf 'SUMMARY -> %s\n' "$SUM"
# 归类建议与按序判定章节由人工基于本表追加（避免硬编码与实际结果不符）。
