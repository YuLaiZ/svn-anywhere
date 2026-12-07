'use strict';
/**
 * 领域检查：文件锁面板在真实宿主中的查看、加锁、解锁、夺锁、强制解锁与
 * 失败归类（目录入口与文件入口、两份副本互操作、确认期间锁被改变、状态
 * 异常条目、基线落后、关闭后重开）。
 *
 * 驱动方式：面板编程驱动钩子发送与真实视图完全相同的意图消息（协议校验、
 * 会话校验、放行表、行能力校验、控制器全链路）；夺锁与强制解锁的宿主模态
 * 确认由窗口桩按队列应答。每个操作的结果同时对照面板状态与 svn 实况：
 * 远端 `svn info --xml <URL>@` 的 lock、副本内 `svn info --xml` 的本地令牌、
 * 磁盘可写性。意图 kind、字段 id、行 id 与状态文案都来自源码：
 * - 意图：selectLockFile{id} / queryLock{id} / lockFile / unlockFile /
 *   stealLock / forceUnlock / syncInput（src/host/panel/protocol.ts 的意图
 *   白名单）。queryLock 在协议里携带行 id（视图从详情按钮的 data-item-id
 *   取当前选中行），不带 id 的消息会被协议校验拒绝；
 * - 字段：lock-comment（src/host/panel/lockModel.ts 的 LOCK_COMMENT_FIELD_ID）；
 * - 行 id 即 SVN 回显的直属文件名（lockModel.ts 的 lockTableOf）；
 * - 文案写死自 src/host/i18n.ts 的 strings.lockPanel.*（打包产物不导出
 *   i18n 字符串，无法运行时读取）。
 *
 * file:// 夹具下锁的持有人是当前系统用户名，本模块不硬编码：一律从远端
 * `svn info --xml` 读出后与面板详情、模态确认消息对照。
 *
 * 只读账号场景（HTTPv2 与 svn://）：以可写账号检出矩阵仓库 trunk，并在隔离
 * HOME 里预置只读账号的明文缓存，让面板发起的每条命令都直接通过认证，从而
 * 把「服务器拒绝锁操作」与「没有凭据」区分开。服务端的回应随访问协议不同：
 * HTTPv2 是 W160039 警告加 E200009，面板归类为「没有执行该锁操作的权限」；
 * svn:// 是单行 E170001（与密码错误同码），面板不弹补录、按原始错误呈现。
 *
 * 无凭据缓存场景（HTTPv2）：同样以可写账号检出矩阵仓库 trunk，但隔离 HOME 里
 * 不预置任何凭据，面板发起的每条远端命令都会先认证失败并各弹一次补录——
 * 选中后的远端锁读取一次，加锁与解锁各三次（派发前读取、锁命令、成功后的
 * 重读）；本地命令（目录入口、本地令牌）不联网、不弹。场景按这些调用点核
 * 对补录恰好弹出，用可写账号应答后重试成功，并核对补录的凭据没有落盘。
 *
 * 锁动作结束后的忙碌态：写命令在途时面板 busy=true，动作结束必须回到
 * false（会话相位 saving 恢复为 ready），否则面板不能再操作。本模块在每个
 * 锁动作后检查这一点；没有恢复时记为失败，并关闭面板标签（关闭即丢弃
 * 会话）让后面的检查照常执行，全部失败在模块末尾统一抛出。
 */
module.exports = async function (ctx) {
  const { vscode, api, registry, fixture, window } = ctx;
  const fs = require('node:fs');
  const path = require('node:path');

  const PANEL = 'locks';
  const COMMENT_FIELD = 'lock-comment';
  const CONFIRM_BUTTON = '确认执行';
  /** 远端状态单元格与详情「远端状态」的文案（strings.lockPanel.remote*）。 */
  const REMOTE = {
    pending: '待查询',
    localPending: '本地有锁，待核实',
    querying: '查询中',
    notCommitted: '尚未提交',
    own: '本副本持锁',
    other: '其他副本持锁',
    unlocked: '未锁定',
  };
  /** 本地令牌列的文案（strings.lockPanel.localTokenNone / localTokenYes）。 */
  const TOKEN = { none: '无', yes: '有' };
  const NOTICE = { locked: '已加锁。', unlocked: '已解锁。', queried: '已查询远端锁。' };
  const ERROR_TITLE_WRITE = '锁操作失败';
  const LOCK_CHANGED_TITLE = '锁状态已变化';
  const STALE_BASE_HINT = '先更新';
  const LOCAL_TOKEN_STALE_MARK = '失效';
  const FORBIDDEN_ACCOUNT_WORDING = '当前账号';
  const SWITCH_REJECTED_MARK = '已拒绝切换';
  /** 详情键值段的条目名（strings.lockPanel.detail*）。 */
  const KV = {
    url: 'URL',
    owner: '持有人',
    created: '创建时间',
    comment: '备注',
    localToken: '本地令牌',
    remote: '远端状态',
  };
  /** 夹具 trunk 根目录的直属已纳管文件（按名称排序）。 */
  const FILES = ['a.txt', 'b@3.txt', 'del.txt', 'keep.txt', 'need-lock.txt'];
  const NEED_LOCK = 'need-lock.txt';
  const KEEP = 'keep.txt';
  const DEL = 'del.txt';
  const ADDED = 'pending-add.txt';
  const trunkA = fixture.trunkA;
  const trunkB = fixture.trunkB;

  /** 锁动作结束后没有回到非忙碌的动作（延后到模块末尾汇总抛出）。 */
  const stuckActions = [];
  let stuckEvidence = '';

  /* ------------------------------ 面板读取辅助 ------------------------------ */

  const send = (intent) => ctx.panel.send(PANEL, intent);
  const state = () => ctx.panel.state(PANEL);
  const rowsOf = (s) => ((s && s.table && s.table.rows) || []);
  const rowIds = (s) => rowsOf(s).map((row) => row.id).join('、');
  /** 读取一行；行不存在即判失败（调用处都处于「该行应当在列表里」的断言语境）。 */
  const rowOf = (id) => {
    const row = rowsOf(state()).find((item) => item.id === id);
    ctx.check(!!row, `面板列表里没有 ${id} 这一行：${rowIds(state())}`);
    return row;
  };
  const sectionsOf = (s, kind) => (((s && s.detail && s.detail.sections) || []).filter((section) => section.kind === kind));
  const kvEntries = (s = state()) => {
    const section = sectionsOf(s, 'kv')[0];
    return section ? section.entries : [];
  };
  const kvValue = (label, s = state()) => {
    const hit = kvEntries(s).find((entry) => entry.label === label);
    return hit ? hit.value : undefined;
  };
  const actionIds = (s = state()) => sectionsOf(s, 'actions')
    .reduce((ids, section) => ids.concat(section.actions.map((action) => action.id)), []);
  const bannerOf = (id, s = state()) => ((s && s.banners) || []).find((banner) => banner.id === id);
  const noticeTitle = (s) => (bannerOf('notice', s) || {}).title;
  const errorDetail = (s = state()) => {
    const banner = bannerOf('error', s);
    return banner ? String(banner.detail) : '';
  };
  const warningCalls = () => window.calls.filter((call) => call.method === 'showWarningMessage');
  const describeState = (s) => JSON.stringify({
    busy: s && s.busy,
    targetLabel: s && s.targetLabel,
    rows: rowsOf(s).map((row) => `${row.id}${row.selected ? '*' : ''}=${row.cells.localToken}/${row.cells.remote}`),
    actions: actionIds(s),
    banners: ((s && s.banners) || []).map((banner) => `${banner.id}:${banner.title}`),
  });

  /** 面板快照属于当前会话、已加载完成，且目标标签指向给定副本。 */
  function loadedFor(wc) {
    const inspection = api.inspectPanel(PANEL);
    const s = inspection && inspection.state;
    if (!s || s.sessionId !== inspection.sessionId || s.busy !== false || !s.table) {
      return false;
    }
    const label = String(s.targetLabel);
    const name = path.basename(wc);
    if (!label.includes(name)) {
      return false;
    }
    // 另一副本的目录名以本副本目录名为前缀时 includes 会误判，需要排除。
    const other = path.basename(wc === trunkA ? trunkB : trunkA);
    return other.length <= name.length || !label.includes(other);
  }

  /** 等待面板满足条件；超时时带上面板实况与窗口交互，便于定位动作停在哪一步。 */
  async function waitState(predicate, message) {
    try {
      await ctx.panel.wait(PANEL, predicate, message);
    } catch (err) {
      const s = state();
      const reason = err instanceof Error ? err.message.split('（panelId=')[0] : String(err);
      throw new Error(`${reason}；面板=${describeState(s)}；错误横幅=${JSON.stringify(errorDetail(s))}`
        + `；窗口交互=${window.describe().join('；')}`);
    }
  }

  /** 用「锁定信息」命令打开（或切换到）一个目标，并等待加载完成。 */
  async function open(targetPath, wc, what) {
    await vscode.commands.executeCommand('svnAnywhere.showLocks', vscode.Uri.file(targetPath));
    await waitState(() => loadedFor(wc), `${what}：文件锁面板没有完成加载`);
  }

  /** 选中一行并等它的远端锁查询结束。 */
  async function select(id) {
    await send({ kind: 'selectLockFile', id });
    await waitState((s) => {
      const row = rowsOf(s).find((item) => item.id === id);
      return !!row && row.selected === true && row.cells.remote !== REMOTE.querying;
    }, `选中 ${id} 后远端锁查询没有结束`);
  }

  /**
   * 对指定行重新查询远端锁（详情区「查询远端锁」按钮，带选中行的 id）。
   * queryLock 只改该行的查询结果，不改变选中行。
   */
  async function requery(id) {
    await send({ kind: 'queryLock', id });
    await waitState((s) => {
      const row = rowsOf(s).find((item) => item.id === id);
      return !!row && row.cells.remote !== REMOTE.querying && noticeTitle(s) === NOTICE.queried;
    }, `重新查询 ${id} 的远端锁没有结束`);
  }

  /**
   * 发出一个锁动作并等控制器处理完（注入的消息与真实视图走同一条入站
   * 处理，处理完即兑现）。返回在途期间是否观察到 busy=true：写命令在子进程
   * 运行期间面板为 busy，本机 file:// 命令很快，属尽力捕获，只写入检查明细。
   */
  async function act(kind) {
    let done = false;
    let failure;
    const running = send({ kind }).then(
      () => { done = true; },
      (err) => { done = true; failure = err; },
    );
    let sawBusy = false;
    for (let tick = 0; tick < 600 && !done; tick += 1) {
      const s = state();
      if (s && s.busy === true) {
        sawBusy = true;
        break;
      }
      await ctx.delay(5);
    }
    await running;
    if (failure) {
      throw failure;
    }
    return sawBusy ? '在途 busy=true 已观察到' : '在途 busy 未捕获（本机命令过快）';
  }

  /** 等成功提示出现（锁动作结束的最后一帧）。 */
  async function waitNotice(title, message) {
    await waitState((s) => !!s && noticeTitle(s) === title, message);
  }

  /** 等错误横幅出现且面板不再忙碌（失败分支把相位恢复为 ready）。 */
  async function waitError(message) {
    await waitState((s) => !!s && s.busy === false && !!bannerOf('error', s), message);
  }

  /**
   * 锁动作结束后调用：面板必须回到非忙碌。没有恢复时面板停在忙碌态——
   * 写意图被放行表拒绝、同目标重入不重读、切换目标被拒绝，只有关闭标签
   * （丢弃会话）才能继续。这里记下失败、取一次后果证据并关闭标签，让后面
   * 的检查照常执行；失败在模块末尾统一抛出。
   */
  async function settle(what) {
    const s = state();
    if (s && s.busy === false) {
      ctx.step(`${what}后面板回到非忙碌`, describeState(s));
      return;
    }
    stuckActions.push(what);
    if (stuckActions.length === 1) {
      stuckEvidence = await probeStuckPanel();
    }
    await ctx.closePanels();
    await ctx.until(
      () => ctx.panel.state(PANEL) === undefined && !api.panelIds().includes(PANEL),
      `${what}后关闭停在忙碌态的面板标签没有生效`,
    );
  }

  /**
   * 面板停在忙碌态时的后果证据（只取一次，只记录观察到的现象、不抛错）：
   * 在卡住的面板上发一次解锁意图，再执行一次切换到另一副本的打开命令。
   */
  async function probeStuckPanel() {
    const before = describeState(state());
    const url = kvValue(KV.url);
    window.clear();
    window.enqueue(undefined);
    await send({ kind: 'unlockFile' });
    const unchanged = describeState(state()) === before;
    const lockKept = remoteLock(url).lock !== undefined;
    await vscode.commands.executeCommand('svnAnywhere.showLocks', vscode.Uri.file(trunkB));
    const calls = warningCalls();
    const rejected = calls.length === 1 && String(calls[0].args[0]).includes(SWITCH_REJECTED_MARK);
    const targetKept = String(state() && state().targetLabel) === JSON.parse(before).targetLabel;
    return '卡住期间的实际表现：'
      + `发出解锁意图后面板${unchanged ? '没有任何变化' : '发生了变化'}、远端锁${lockKept ? '仍在' : '已不在'}；`
      + `执行打开另一副本的命令${rejected ? `被拒绝（提示「${String(calls[0].args[0]).trim()}」）` : '没有被拒绝'}，`
      + `面板目标${targetKept ? '未变' : '已变'}；随后只能关闭标签重开`;
  }

  function stuckSummary() {
    return '锁动作结束后面板仍是忙碌态（busy=true：动作已经结束，但面板没有回到可操作状态），'
      + `共 ${stuckActions.length} 次：${stuckActions.join('、')}。${stuckEvidence}`
      + '。本模块为继续后面的检查已逐次关闭标签重开。';
  }

  /* ------------------------------ svn 实况辅助 ------------------------------ */

  function escapePeg(name) {
    return name.includes('@') ? `${name}@` : name;
  }

  function decodeXml(text) {
    return text
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
  }

  /** 从 `svn info --xml` 的输出里取 <lock> 段；无锁时 lock 为 undefined。 */
  function parseRemoteLock(xml) {
    const block = /<lock>([\s\S]*?)<\/lock>/.exec(xml);
    if (!block) {
      return { lock: undefined };
    }
    const field = (name) => {
      const hit = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(block[1]);
      return hit ? decodeXml(hit[1]) : undefined;
    };
    return {
      lock: { token: field('token'), owner: field('owner'), created: field('created'), comment: field('comment') },
    };
  }

  /** 仓库侧锁：`svn info --xml -- <URL>@`（补空 peg）；无锁时 lock 为 undefined。 */
  function remoteLock(url) {
    const out = ctx.svn(['info', '--xml', '--', `${url}@`]);
    ctx.check(out.rc === 0, `svn info --xml ${url}@ 失败：rc=${out.rc} stderr=${out.stderr.trim()}`);
    return parseRemoteLock(out.stdout);
  }

  /** 副本内记录的本地锁令牌（`svn info --xml -- <文件>`）；没有则 undefined。 */
  function localToken(wc, name) {
    const out = ctx.svn(['info', '--xml', '--', escapePeg(name)], { cwd: wc });
    ctx.check(out.rc === 0, `svn info --xml ${name} 失败：rc=${out.rc} stderr=${out.stderr.trim()}`);
    const hit = /<lock>[\s\S]*?<token>([\s\S]*?)<\/token>/.exec(out.stdout);
    return hit ? decodeXml(hit[1]) : undefined;
  }

  function urlOf(wc, name) {
    const out = ctx.svn(['info', '--show-item', 'url', '--', escapePeg(name)], { cwd: wc });
    ctx.check(out.rc === 0 && out.stdout.trim() !== '', `读取 ${name} 的 URL 失败：rc=${out.rc} stderr=${out.stderr.trim()}`);
    return out.stdout.trim();
  }

  function writable(file) {
    try {
      fs.accessSync(file, fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }

  /** 确认消息应含文件路径与持有人，且为模态。 */
  function checkConfirm(what, owner) {
    const calls = warningCalls();
    ctx.check(calls.length === 1, `${what}应恰好弹出一次模态确认（实际 ${calls.length} 次；交互：${window.describe().join('；')}）`);
    const [message, options] = calls[0].args;
    ctx.check(!!options && options.modal === true, `${what}的确认不是模态：${JSON.stringify(options)}`);
    ctx.check(typeof message === 'string' && message.includes(NEED_LOCK), `${what}的确认消息没有包含文件路径：${JSON.stringify(message)}`);
    ctx.check(typeof message === 'string' && message.includes(owner), `${what}的确认消息没有包含原持有人 ${owner}：${JSON.stringify(message)}`);
    return String(message).split('\n')[0];
  }

  async function assertNoRecords(what) {
    const records = await registry.loadAllRecords();
    ctx.check(
      Array.isArray(records) && records.length === 0,
      `${what}后操作记录有残留：${JSON.stringify((records || []).map((record) => ({
        id: record.operationId,
        kind: record.kind,
        phase: record.phase,
      })))}`,
    );
  }

  async function runChecks() {
    /* ================= 1. 目录入口 ================= */

    await open(trunkA, trunkA, '目录入口打开 trunkA');
    ctx.check(api.panelIds().includes(PANEL), `panelIds 未包含文件锁面板（实际：${api.panelIds().join('、')}）`);
    const listed = rowsOf(state()).map((row) => row.id);
    ctx.check(
      JSON.stringify(listed.slice().sort()) === JSON.stringify(FILES),
      `目录入口的直属文件行与预期不一致：${rowIds(state())}`,
    );
    ctx.step('目录入口只列出直属已纳管文件（不含子目录与未纳管文件）', `行=${rowIds(state())}`);

    const beforeSelect = state();
    ctx.check(
      rowsOf(beforeSelect).length > 0 && rowsOf(beforeSelect).every((row) => row.selected === false),
      `刚打开的目录入口不应有选中行：${describeState(beforeSelect)}`,
    );
    ctx.check(
      rowsOf(beforeSelect).every((row) => row.cells.remote === REMOTE.pending),
      `未选中时远端状态应全部为「${REMOTE.pending}」：${describeState(beforeSelect)}`,
    );
    ctx.check(
      rowsOf(beforeSelect).every((row) => row.cells.localToken === TOKEN.none),
      `未选中时本地令牌应全部为「${TOKEN.none}」：${describeState(beforeSelect)}`,
    );
    ctx.step('未选中的行远端状态为待查询、本地令牌为无', '选中查询之前不判定归属');

    await select(NEED_LOCK);
    const selectedRow = rowOf(NEED_LOCK);
    ctx.check(selectedRow.cells.remote === REMOTE.unlocked, `选中后远端状态应为「${REMOTE.unlocked}」：${describeState(state())}`);
    ctx.check(selectedRow.cells.localToken === TOKEN.none, `选中后本地令牌应为「${TOKEN.none}」：${describeState(state())}`);
    const unlockedActions = actionIds();
    ctx.check(unlockedActions.includes('lockFile'), `未锁定的文件应提供 lockFile：${unlockedActions.join('、')}`);
    ctx.check(
      !unlockedActions.includes('unlockFile') && !unlockedActions.includes('stealLock') && !unlockedActions.includes('forceUnlock'),
      `未锁定的文件不应提供解锁类动作：${unlockedActions.join('、')}`,
    );
    ctx.step('选中后查询远端锁：显示未锁定并提供锁定文件', `动作=${unlockedActions.join('、')}`);

    /* ================= 2. 加锁 ================= */

    const needLockFile = path.join(trunkA, NEED_LOCK);
    const needLockUrl = urlOf(trunkA, NEED_LOCK);
    ctx.check(!writable(needLockFile), '加锁前 need-lock.txt 应因 svn:needs-lock 只读');
    const comment = '验收备注：目录入口加锁 & 中文';
    await send({ kind: 'syncInput', fieldId: COMMENT_FIELD, value: comment });
    window.clear();
    const lockBusy = await act('lockFile');
    await waitNotice(NOTICE.locked, `加锁后没有出现「${NOTICE.locked}」横幅`);
    ctx.check(errorDetail() === '', `加锁出现错误横幅：${errorDetail()}`);
    ctx.check(window.calls.length === 0, `普通加锁不应有窗口交互：${window.describe().join('、')}`);
    ctx.check(writable(needLockFile), '加锁后 need-lock.txt 仍不可写');

    const lockedRow = rowOf(NEED_LOCK);
    ctx.check(lockedRow.cells.remote === REMOTE.own, `加锁后远端状态应为「${REMOTE.own}」：${describeState(state())}`);
    ctx.check(lockedRow.cells.localToken === TOKEN.yes, `加锁后本地令牌应为「${TOKEN.yes}」：${describeState(state())}`);
    ctx.step('经面板加锁：提示已加锁，显示本副本持锁与本地令牌为有；加锁前只读、加锁后可写', lockBusy);

    const lockFirst = remoteLock(needLockUrl).lock;
    ctx.check(!!lockFirst && typeof lockFirst.token === 'string' && lockFirst.token !== '', `远端 XML 没有锁令牌：${JSON.stringify(lockFirst)}`);
    ctx.check(!!lockFirst.owner && lockFirst.owner !== '', `远端 XML 没有持有人：${JSON.stringify(lockFirst)}`);
    ctx.check(!!lockFirst.created && lockFirst.created !== '', `远端 XML 没有创建时间：${JSON.stringify(lockFirst)}`);
    ctx.check(lockFirst.comment === comment, `远端备注与输入不一致：期望 ${JSON.stringify(comment)}，实际 ${JSON.stringify(lockFirst.comment)}`);
    ctx.step('远端 XML 的锁含令牌、持有人、创建时间，备注与输入一致', `持有人=${lockFirst.owner}`);
    const owner = lockFirst.owner;

    const localFirst = localToken(trunkA, NEED_LOCK);
    ctx.check(localFirst === lockFirst.token, `本地令牌与远端令牌不一致：本地=${localFirst} 远端=${lockFirst.token}`);
    ctx.step('本副本的本地令牌与远端令牌一致', lockFirst.token);

    const detailUrlFromDir = kvValue(KV.url);
    ctx.check(detailUrlFromDir === needLockUrl, `详情 URL 与 svn 读到的不一致：面板=${detailUrlFromDir} svn=${needLockUrl}`);
    ctx.check(kvValue(KV.owner) === owner, `详情持有人不一致：${kvValue(KV.owner)}`);
    ctx.check(kvValue(KV.comment) === comment, `详情备注不一致：${JSON.stringify(kvValue(KV.comment))}`);
    ctx.check(kvValue(KV.created) === lockFirst.created, `详情创建时间不一致：${kvValue(KV.created)}`);
    const detailToken = String(kvValue(KV.localToken));
    ctx.check(detailToken.includes(lockFirst.token) && !detailToken.includes(LOCAL_TOKEN_STALE_MARK), `详情本地令牌应为持锁形态：${detailToken}`);
    ctx.step('加锁后详情展示 URL、持有人、创建时间、备注与本地令牌', `持有人=${owner} 备注=${JSON.stringify(comment)}`);
    await settle('经面板加锁');

    /* ================= 3. 文件入口 ================= */

    await open(needLockFile, trunkA, '文件入口打开 need-lock.txt');
    const fileState = state();
    const fileRows = rowsOf(fileState);
    ctx.check(
      fileRows.length === 1 && fileRows[0].id === NEED_LOCK,
      `文件入口应只有 ${NEED_LOCK} 一行：${rowIds(fileState)}`,
    );
    ctx.check(fileRows[0].selected === true, `文件入口应自动选中该文件：${describeState(fileState)}`);
    ctx.check(fileRows[0].cells.remote === REMOTE.own, `文件入口自动查询后应为「${REMOTE.own}」：${describeState(fileState)}`);
    ctx.step('文件入口只有一条并自动查询为本副本持锁', describeState(fileState));
    ctx.check(String(fileState.targetLabel).includes(NEED_LOCK), `文件入口的目标标签没有包含文件名：${fileState.targetLabel}`);
    ctx.check(kvValue(KV.url) === detailUrlFromDir, `文件入口的详情 URL 与目录入口不一致：${kvValue(KV.url)} ≠ ${detailUrlFromDir}`);
    ctx.step('文件入口的目标标签含文件名，详情 URL 与目录入口一致', `targetLabel=${fileState.targetLabel}`);

    /* ================= 4. 夺锁 ================= */

    await open(trunkB, trunkB, '切换到 trunkB');
    await select(NEED_LOCK);
    const otherRow = rowOf(NEED_LOCK);
    ctx.check(otherRow.cells.remote === REMOTE.other, `另一副本应显示「${REMOTE.other}」：${describeState(state())}`);
    ctx.check(otherRow.cells.localToken === TOKEN.none, `另一副本的本地令牌应为「${TOKEN.none}」：${describeState(state())}`);
    ctx.check(kvValue(KV.owner) === owner, `另一副本的详情持有人不一致：${kvValue(KV.owner)}`);
    const otherActions = actionIds();
    ctx.check(otherActions.includes('stealLock') && otherActions.includes('forceUnlock'), `他人持锁应提供夺锁与强制解锁：${otherActions.join('、')}`);
    ctx.check(!otherActions.includes('lockFile') && !otherActions.includes('unlockFile'), `他人持锁不应提供锁定文件与普通解锁：${otherActions.join('、')}`);
    ctx.step('另一副本选中该文件显示其他副本持锁与持有人，只提供夺锁与强制解锁', `动作=${otherActions.join('、')} 持有人=${owner}`);

    window.clear();
    window.enqueue({ item: CONFIRM_BUTTON });
    const stealBusy = await act('stealLock');
    await waitNotice(NOTICE.locked, `夺锁后没有出现「${NOTICE.locked}」横幅`);
    ctx.check(errorDetail() === '', `夺锁出现错误横幅：${errorDetail()}`);
    const stealTitle = checkConfirm('夺锁', owner);
    ctx.step('夺锁前弹出模态确认，消息含文件路径与原持有人', `${stealTitle}（${stealBusy}）`);

    const lockStolen = remoteLock(needLockUrl).lock;
    ctx.check(!!lockStolen && lockStolen.token !== lockFirst.token, `夺锁后远端令牌应更换：${JSON.stringify(lockStolen)}`);
    const stolenRow = rowOf(NEED_LOCK);
    ctx.check(stolenRow.cells.remote === REMOTE.own, `夺锁后应显示「${REMOTE.own}」：${describeState(state())}`);
    ctx.check(stolenRow.cells.localToken === TOKEN.yes, `夺锁后本地令牌应为「${TOKEN.yes}」：${describeState(state())}`);
    const localStolen = localToken(trunkB, NEED_LOCK);
    ctx.check(localStolen === lockStolen.token, `夺锁后本地令牌与远端新令牌不一致：本地=${localStolen} 远端=${lockStolen.token}`);
    ctx.step('夺锁后本副本持锁，本地令牌等于远端新令牌', lockStolen.token);
    await settle('夺锁');

    /* ---- 被夺锁的副本重新打开：先按本地令牌显示待核实，查询后才下结论 ---- */
    await open(trunkA, trunkA, '被夺锁后重新打开 trunkA');
    const reopened = state();
    const reopenedRow = rowOf(NEED_LOCK);
    ctx.check(reopenedRow.selected === false, `重新打开后该行不应被选中：${describeState(reopened)}`);
    ctx.check(reopenedRow.cells.remote === REMOTE.localPending, `被夺锁后重新打开应显示「${REMOTE.localPending}」：${describeState(reopened)}`);
    ctx.check(reopenedRow.cells.localToken === TOKEN.yes, `被夺锁后本地令牌列应为「${TOKEN.yes}」（残留旧令牌）：${describeState(reopened)}`);
    ctx.step('被夺锁的副本重新打开：未选中的行显示本地有锁待核实，不是其他副本持锁', describeState(reopened));

    await select(NEED_LOCK);
    const stolenFromRow = rowOf(NEED_LOCK);
    ctx.check(stolenFromRow.cells.remote === REMOTE.other, `被夺锁的副本查询后应显示「${REMOTE.other}」：${describeState(state())}`);
    ctx.check(kvValue(KV.owner) === owner, `被夺锁副本的详情持有人不一致：${kvValue(KV.owner)}`);
    const staleDetail = String(kvValue(KV.localToken));
    ctx.check(
      staleDetail.includes(lockFirst.token) && staleDetail.includes(LOCAL_TOKEN_STALE_MARK),
      `被夺锁副本的详情应注明本地令牌失效：${staleDetail}`,
    );
    const stolenFromActions = actionIds();
    ctx.check(stolenFromActions.includes('stealLock') && stolenFromActions.includes('forceUnlock'), `被夺锁副本应提供夺锁与强制解锁：${stolenFromActions.join('、')}`);
    ctx.check(!stolenFromActions.includes('unlockFile'), `被夺锁副本不应提供普通解锁：${stolenFromActions.join('、')}`);
    ctx.step('被夺锁的副本选中查询后显示其他副本持锁，本地令牌注明失效，不提供普通解锁', `动作=${stolenFromActions.join('、')}`);

    await open(trunkB, trunkB, '切回持锁的 trunkB');
    await select(NEED_LOCK);
    ctx.check(rowOf(NEED_LOCK).cells.remote === REMOTE.own, `持锁副本应显示「${REMOTE.own}」：${describeState(state())}`);
    window.clear();
    const unlockBusy = await act('unlockFile');
    await waitNotice(NOTICE.unlocked, `解锁后没有出现「${NOTICE.unlocked}」横幅`);
    ctx.check(errorDetail() === '', `解锁出现错误横幅：${errorDetail()}`);
    ctx.check(window.calls.length === 0, `普通解锁不应有窗口交互：${window.describe().join('、')}`);
    const unlockedRow = rowOf(NEED_LOCK);
    ctx.check(unlockedRow.cells.remote === REMOTE.unlocked, `解锁后应显示「${REMOTE.unlocked}」：${describeState(state())}`);
    ctx.check(unlockedRow.cells.localToken === TOKEN.none, `解锁后本地令牌应为「${TOKEN.none}」：${describeState(state())}`);
    ctx.check(remoteLock(needLockUrl).lock === undefined, '解锁后远端仍有锁');
    ctx.step('持锁副本普通解锁不经确认，显示未锁定，远端无锁', unlockBusy);
    await settle('普通解锁');

    /* ================= 5. 真实关闭面板后重开 ================= */

    // 关闭前面板必须处于打开状态（上一步的面板若因停在忙碌态已被关闭，这里重开）。
    if (!api.panelIds().includes(PANEL)) {
      await open(trunkB, trunkB, '为关闭重开的检查打开面板');
    }
    ctx.check(api.panelIds().includes(PANEL), `关闭前面板应处于打开状态（实际：${api.panelIds().join('、')}）`);
    await ctx.closePanels();
    await ctx.until(
      () => !api.panelIds().includes(PANEL) && ctx.panel.state(PANEL) === undefined,
      '关闭面板标签后文件锁面板仍然存在',
    );
    ctx.step('关闭面板标签后文件锁面板从宿主的面板注册表移除', `剩余面板=${api.panelIds().join('、') || '无'}`);
    const closedComment = '面板关闭期间由另一副本加的锁';
    const closedLock = ctx.svn(['lock', '-m', closedComment, '--', NEED_LOCK], { cwd: trunkB });
    ctx.check(closedLock.rc === 0, `关闭期间加锁失败：rc=${closedLock.rc} stderr=${closedLock.stderr.trim()}`);
    await open(trunkA, trunkA, '重开 trunkA');
    ctx.check(api.panelIds().includes(PANEL), `重开后 panelIds 未包含文件锁面板（实际：${api.panelIds().join('、')}）`);
    const afterReopen = state();
    ctx.check(rowOf(NEED_LOCK).selected === false, `重开后不应有选中行：${describeState(afterReopen)}`);
    ctx.check(rowOf(NEED_LOCK).cells.remote === REMOTE.localPending, `重开后未选中应显示「${REMOTE.localPending}」：${describeState(afterReopen)}`);
    await select(NEED_LOCK);
    ctx.check(rowOf(NEED_LOCK).cells.remote === REMOTE.other, `重开查询后应显示「${REMOTE.other}」：${describeState(state())}`);
    ctx.check(kvValue(KV.comment) === closedComment, `重开读取到的不是关闭期间的远端现状：备注=${JSON.stringify(kvValue(KV.comment))}`);
    ctx.check(kvValue(KV.owner) === owner, `重开后的详情持有人不一致：${kvValue(KV.owner)}`);
    ctx.step('真实关闭面板再重开：从远端现状重新读取（关闭期间另一副本加的锁及其备注）', JSON.stringify(closedComment));
    const closedUnlock = ctx.svn(['unlock', '--', NEED_LOCK], { cwd: trunkB });
    ctx.check(closedUnlock.rc === 0, `清理关闭期间加的锁失败：rc=${closedUnlock.rc} stderr=${closedUnlock.stderr.trim()}`);

    /* ================= 6. 强制解锁 ================= */

    await open(trunkA, trunkA, 'trunkA 加锁');
    await select(NEED_LOCK);
    ctx.check(rowOf(NEED_LOCK).cells.remote === REMOTE.unlocked, `远端无锁时应显示「${REMOTE.unlocked}」：${describeState(state())}`);
    window.clear();
    await act('lockFile');
    await waitNotice(NOTICE.locked, `trunkA 加锁后没有出现「${NOTICE.locked}」横幅`);
    const lockForced = remoteLock(needLockUrl).lock;
    ctx.check(!!lockForced && lockForced.token !== '', `trunkA 加锁后远端没有锁：${JSON.stringify(lockForced)}`);
    await settle('trunkA 加锁');

    await open(trunkB, trunkB, '切到 trunkB');
    await select(NEED_LOCK);
    ctx.check(rowOf(NEED_LOCK).cells.remote === REMOTE.other, `另一副本应显示「${REMOTE.other}」：${describeState(state())}`);
    window.clear();
    window.enqueue({ item: CONFIRM_BUTTON });
    const forceBusy = await act('forceUnlock');
    await waitNotice(NOTICE.unlocked, `强制解锁后没有出现「${NOTICE.unlocked}」横幅`);
    ctx.check(errorDetail() === '', `强制解锁出现错误横幅：${errorDetail()}`);
    const forceTitle = checkConfirm('强制解锁', owner);
    ctx.step('强制解锁前弹出模态确认，消息含文件路径与原持有人', `${forceTitle}（${forceBusy}）`);
    const forcedRow = rowOf(NEED_LOCK);
    ctx.check(forcedRow.cells.remote === REMOTE.unlocked, `强制解锁后应显示「${REMOTE.unlocked}」：${describeState(state())}`);
    ctx.check(remoteLock(needLockUrl).lock === undefined, '强制解锁后远端 XML 仍有 lock');
    ctx.step('强制解锁后显示未锁定，远端 XML 无锁', `持有人=${owner}`);
    await settle('强制解锁');

    /* ================= 7. 确认后锁被另一客户端改变 ================= */

    await open(trunkA, trunkA, 'trunkA 再次加锁');
    await select(NEED_LOCK);
    window.clear();
    await act('lockFile');
    await waitNotice(NOTICE.locked, `trunkA 再次加锁后没有出现「${NOTICE.locked}」横幅`);
    const lockBeforeReplace = remoteLock(needLockUrl).lock;
    ctx.check(!!lockBeforeReplace && lockBeforeReplace.token !== '', `trunkA 再次加锁后远端没有锁：${JSON.stringify(lockBeforeReplace)}`);
    await settle('trunkA 再次加锁');

    await open(trunkB, trunkB, '切到 trunkB');
    await select(NEED_LOCK);
    ctx.check(rowOf(NEED_LOCK).cells.remote === REMOTE.other, `另一副本应显示「${REMOTE.other}」：${describeState(state())}`);

    // 在模态确认的瞬间由另一客户端（这里直接走命令行）换掉这把锁，再确认。
    // 应答函数里只记录结果、不抛错：窗口桩内抛出的异常会被宿主的入站处理吞掉。
    const replacedComment = '确认期间被另一客户端替换的锁';
    const replaced = { method: undefined, unlockRc: undefined, lockRc: undefined, token: undefined };
    window.clear();
    window.enqueue((call) => {
      replaced.method = call.method;
      const forced = ctx.svn(['unlock', '--force', '--', NEED_LOCK], { cwd: trunkA });
      replaced.unlockRc = forced.rc;
      const relocked = ctx.svn(['lock', '-m', replacedComment, '--', NEED_LOCK], { cwd: trunkA });
      replaced.lockRc = relocked.rc;
      const probed = ctx.svn(['info', '--xml', '--', `${needLockUrl}@`]);
      const hit = /<lock>[\s\S]*?<token>([\s\S]*?)<\/token>/.exec(probed.stdout);
      replaced.token = hit ? hit[1] : undefined;
      return { item: CONFIRM_BUTTON };
    });
    await act('stealLock');
    await waitError('锁被替换后没有出现错误横幅');
    ctx.check(replaced.unlockRc === 0 && replaced.lockRc === 0, `确认期间替换锁失败：unlock rc=${replaced.unlockRc} lock rc=${replaced.lockRc}`);
    ctx.check(
      typeof replaced.token === 'string' && replaced.token !== '' && replaced.token !== lockBeforeReplace.token,
      `确认期间应换成新的远端令牌：替换前=${lockBeforeReplace.token} 替换后=${replaced.token}`,
    );
    const changedError = bannerOf('error');
    ctx.check(changedError.title === ERROR_TITLE_WRITE, `锁已变化时应归类为锁操作失败：标题=${changedError.title}`);
    ctx.check(String(changedError.detail).includes(LOCK_CHANGED_TITLE), `错误横幅没有提示「${LOCK_CHANGED_TITLE}」：${JSON.stringify(changedError.detail)}`);
    ctx.check(bannerOf('notice') === undefined, `锁已变化时不应保留成功提示：${JSON.stringify(state().banners)}`);
    ctx.check(warningCalls().length === 1, `锁被替换的场景应恰好弹出一次模态确认：${warningCalls().length}`);
    ctx.check(replaced.method === 'showWarningMessage', `锁替换应发生在模态确认的瞬间，实际被应答的窗口方法是：${replaced.method}`);
    const replacedState = state();
    ctx.check(rowOf(NEED_LOCK).cells.remote === REMOTE.other, `锁被替换后应显示「${REMOTE.other}」：${describeState(replacedState)}`);
    ctx.check(rowOf(NEED_LOCK).cells.localToken === TOKEN.none, `未派发写命令，trunkB 的本地令牌应为「${TOKEN.none}」：${describeState(replacedState)}`);
    const lockAfterReplace = remoteLock(needLockUrl).lock;
    ctx.check(!!lockAfterReplace && lockAfterReplace.token === replaced.token, `远端令牌应仍是替换后的新令牌：${JSON.stringify(lockAfterReplace)}`);
    ctx.check(!!lockAfterReplace && lockAfterReplace.comment === replacedComment, `远端备注应仍是替换时写入的：${JSON.stringify(lockAfterReplace && lockAfterReplace.comment)}`);
    ctx.check(localToken(trunkB, NEED_LOCK) === undefined, '未派发写命令，trunkB 不应持有本地令牌');
    ctx.check(localToken(trunkA, NEED_LOCK) === replaced.token, 'trunkA 应持有替换后的新令牌');
    ctx.step('确认期间锁被另一客户端替换：不派发写命令，错误横幅提示锁状态已变化', JSON.stringify(String(changedError.detail).split('\n')[0]));
    ctx.step('界面回到重新读取后的实际状态：其他副本持锁，远端仍是替换后的新令牌', describeState(replacedState));
    await assertNoRecords('锁已变化');
    ctx.check(replacedState.writeLocked !== true, '锁已变化后面板不应处于写入受限');
    ctx.step('锁已变化不进入未完成操作：操作记录无残留，面板未进入写入受限', 'loadAllRecords 为空');

    const replacedCleanup = ctx.svn(['unlock', '--', NEED_LOCK], { cwd: trunkA });
    ctx.check(replacedCleanup.rc === 0, `清理替换后的锁失败：rc=${replacedCleanup.rc} stderr=${replacedCleanup.stderr.trim()}`);
    ctx.check(remoteLock(needLockUrl).lock === undefined, '清理后远端仍有锁');

    /* ================= 8. 状态异常条目 ================= */

    const addedFile = path.join(trunkA, ADDED);
    fs.writeFileSync(addedFile, 'pending add\n');
    const addOut = ctx.svn(['add', '--', ADDED], { cwd: trunkA });
    const deleteOut = ctx.svn(['delete', '--', KEEP], { cwd: trunkA });
    ctx.check(
      addOut.rc === 0 && deleteOut.rc === 0,
      `造状态异常现场失败：add rc=${addOut.rc} delete rc=${deleteOut.rc} stderr=${addOut.stderr.trim()} ${deleteOut.stderr.trim()}`,
    );
    fs.rmSync(path.join(trunkA, DEL));
    ctx.check(!fs.existsSync(path.join(trunkA, DEL)), 'del.txt 没有被删除');

    await open(trunkA, trunkA, '重开带有状态异常条目的 trunkA');
    const abnormal = state();
    const abnormalIds = rowsOf(abnormal).map((row) => row.id).sort();
    ctx.check(JSON.stringify(abnormalIds) === JSON.stringify(FILES.concat(ADDED).sort()), `状态异常现场的行列表不符：${rowIds(abnormal)}`);
    ctx.check(rowOf(ADDED).cells.remote === REMOTE.notCommitted, `未提交新增应显示「${REMOTE.notCommitted}」：${describeState(abnormal)}`);
    ctx.check(rowOf(KEEP).cells.remote === REMOTE.pending, `已计划删除初始应为「${REMOTE.pending}」：${describeState(abnormal)}`);
    ctx.check(rowOf(DEL).cells.remote === REMOTE.pending, `本地缺失初始应为「${REMOTE.pending}」：${describeState(abnormal)}`);
    ctx.check(rowOf('a.txt').cells.remote === REMOTE.pending, `未选中的行应仍为「${REMOTE.pending}」：${describeState(abnormal)}`);
    ctx.check(rowOf(NEED_LOCK).cells.remote === REMOTE.pending, `未选中的行应仍为「${REMOTE.pending}」（上一步清理后应无本地令牌）：${describeState(abnormal)}`);
    const wholeFrame = JSON.stringify(abnormal);
    ctx.check(!wholeFrame.includes(FORBIDDEN_ACCOUNT_WORDING), '面板整帧出现了「当前账号」字样');
    ctx.step('状态异常条目：未提交新增显示尚未提交，已计划删除与本地缺失初始为待查询，未选中行均为待查询', describeState(abnormal));
    ctx.step('目录入口的整帧不含「当前账号」字样', `${wholeFrame.length} 字节`);

    await select(ADDED);
    ctx.check(rowOf(ADDED).cells.remote === REMOTE.notCommitted, `选中新增文件后应仍为「${REMOTE.notCommitted}」：${describeState(state())}`);
    ctx.check(sectionsOf(state(), 'actions').length === 0, `未提交新增的详情不应有任何锁动作：${actionIds().join('、')}`);
    ctx.check(kvValue(KV.remote) === REMOTE.notCommitted, `未提交新增的详情远端状态不符：${kvValue(KV.remote)}`);
    ctx.step('选中的未提交新增文件：详情没有任何锁动作', `详情条目=${kvEntries().map((entry) => entry.label).join('、')}`);

    for (const name of [KEEP, DEL]) {
      await select(name);
      ctx.check(rowOf(name).cells.remote === REMOTE.unlocked, `${name} 查询后应为「${REMOTE.unlocked}」：${describeState(state())}`);
      ctx.check(JSON.stringify(actionIds()) === JSON.stringify(['queryLock']), `${name} 应只提供查询远端锁：${actionIds().join('、')}`);
    }
    ctx.check(rowOf('a.txt').cells.remote === REMOTE.pending, `未选中的行应仍为「${REMOTE.pending}」：${describeState(state())}`);
    ctx.step('已计划删除与本地缺失的文件可查询为未锁定，只提供查询远端锁（没有锁定文件）', describeState(state()));

    // 面板打开之后用命令行给已计划删除的文件加锁，再在选中行上重新查询：
    // 查询只刷新远端状态、不重读本地令牌，本地令牌仍是打开时读到的空值。
    const keepUrl = urlOf(trunkA, KEEP);
    await select(KEEP);
    const cliLock = ctx.svn(['lock', '-m', '命令行给计划删除的文件加锁', '--', KEEP], { cwd: trunkA });
    ctx.check(cliLock.rc === 0, `命令行给计划删除的文件加锁失败：rc=${cliLock.rc} stderr=${cliLock.stderr.trim()}`);
    ctx.check(rowOf(KEEP).cells.remote === REMOTE.unlocked, `命令行加锁前计划删除文件应为「${REMOTE.unlocked}」：${describeState(state())}`);
    await requery(KEEP);
    const keepLocalToken = localToken(trunkA, KEEP);
    const keepStatus = ctx.svn(['status', '--', KEEP], { cwd: trunkA });
    const keepLockedRow = rowOf(KEEP);
    ctx.check(keepLockedRow.cells.remote === REMOTE.other, `命令行加锁后计划删除文件的面板状态应为「${REMOTE.other}」：${describeState(state())}`);
    ctx.check(keepLockedRow.cells.localToken === TOKEN.none, `计划删除文件的本地令牌列应为「${TOKEN.none}」：${describeState(state())}`);
    const keepLockedActions = actionIds();
    ctx.check(
      JSON.stringify(keepLockedActions) === JSON.stringify(['queryLock', 'forceUnlock']),
      `计划删除文件持锁时的动作不符：${keepLockedActions.join('、')}`,
    );
    const keepRemote = remoteLock(keepUrl).lock;
    ctx.check(!!keepRemote && keepRemote.comment === '命令行给计划删除的文件加锁', `远端锁与命令行写入的不一致：${JSON.stringify(keepRemote)}`);
    ctx.step(
      '面板打开后用命令行给已计划删除的文件加锁，再查询远端锁：本地令牌仍是打开时的空值，显示其他副本持锁，只提供查询与强制解锁',
      `svn info 回显的本地令牌=${JSON.stringify(keepLocalToken)} svn status=${keepStatus.stdout.trim()} 动作=${keepLockedActions.join('、')}`,
    );
    // 真实关闭再打开：面板重读本地令牌（计划删除节点经 svn status 补读），才认出是本副本持锁。
    await ctx.closePanels();
    await ctx.until(() => !api.panelIds().includes(PANEL) && ctx.panel.state(PANEL) === undefined, '命令行加锁后关闭面板标签没有生效');
    await open(trunkA, trunkA, '命令行加锁后重新打开 trunkA');
    await select(KEEP);
    ctx.check(rowOf(KEEP).cells.remote === REMOTE.own, `重新打开后本副本加的锁应显示「${REMOTE.own}」：${describeState(state())}`);
    ctx.check(rowOf(KEEP).cells.localToken === TOKEN.yes, `重新打开后本地令牌列应为「${TOKEN.yes}」：${describeState(state())}`);
    const reopenedActions = actionIds();
    ctx.check(
      reopenedActions.includes('unlockFile') && reopenedActions.includes('forceUnlock') && !reopenedActions.includes('lockFile') && !reopenedActions.includes('stealLock'),
      `重新打开后计划删除的持锁文件应提供解锁、不提供加锁与夺锁：${reopenedActions.join('、')}`,
    );
    ctx.step('重新打开面板后读出计划删除节点的本地令牌：显示本副本持锁并提供解锁', describeState(state()));
    const keepUnlock = ctx.svn(['unlock', '--', KEEP], { cwd: trunkA });
    ctx.check(keepUnlock.rc === 0, `解锁计划删除的文件失败：rc=${keepUnlock.rc} stderr=${keepUnlock.stderr.trim()}`);
    ctx.check(remoteLock(keepUrl).lock === undefined, '解锁后计划删除的文件远端仍有锁');

    // 还原本步的本地现场：新增文件删除，计划删除与本地缺失恢复。
    const revertOut = ctx.svn(['revert', '--', KEEP, DEL, ADDED], { cwd: trunkA });
    ctx.check(revertOut.rc === 0, `还原状态异常现场失败：rc=${revertOut.rc} stderr=${revertOut.stderr.trim()}`);
    fs.rmSync(addedFile, { force: true });
    ctx.check(
      fs.existsSync(path.join(trunkA, KEEP)) && fs.existsSync(path.join(trunkA, DEL)) && !fs.existsSync(addedFile),
      '状态异常现场没有还原干净',
    );

    /* ================= 9. 基线落后 ================= */

    fs.appendFileSync(path.join(trunkB, KEEP), 'edited by trunkB\n');
    const commitOut = ctx.svn(['commit', '-m', 'trunkB edits keep.txt', '--', KEEP], { cwd: trunkB });
    ctx.check(commitOut.rc === 0, `trunkB 提交失败：rc=${commitOut.rc} stderr=${commitOut.stderr.trim()}`);
    await open(trunkA, trunkA, '重开基线落后的 trunkA');
    await select(KEEP);
    ctx.check(rowOf(KEEP).cells.remote === REMOTE.unlocked, `加锁前应显示「${REMOTE.unlocked}」：${describeState(state())}`);
    window.clear();
    const staleBusy = await act('lockFile');
    await waitError('基线落后加锁被拒后没有出现错误横幅');
    const staleError = bannerOf('error');
    ctx.check(staleError.title === ERROR_TITLE_WRITE, `基线落后应归类为锁操作失败：标题=${staleError.title}`);
    ctx.check(String(staleError.detail).includes(STALE_BASE_HINT), `错误横幅没有提示先更新：${JSON.stringify(staleError.detail)}`);
    ctx.check(String(staleError.detail).includes('W160042'), `错误横幅没有带 SVN 警告码 W160042：${JSON.stringify(staleError.detail)}`);
    ctx.check(bannerOf('notice') === undefined, `加锁被拒后不应有成功提示：${JSON.stringify(state().banners)}`);
    ctx.check(window.calls.length === 0, `基线落后加锁不应有窗口交互：${window.describe().join('、')}`);
    ctx.step('基线落后的副本加锁被拒：横幅提示先更新并带 W160042', `${JSON.stringify(String(staleError.detail).split('\n')[0])}（${staleBusy}）`);
    const staleState = state();
    ctx.check(rowOf(KEEP).cells.remote === REMOTE.unlocked, `失败后应回到「${REMOTE.unlocked}」：${describeState(staleState)}`);
    ctx.check(remoteLock(keepUrl).lock === undefined, '基线落后加锁失败后远端不应有锁');
    ctx.check(localToken(trunkA, KEEP) === undefined, '基线落后加锁失败后本地不应有令牌');
    await assertNoRecords('基线落后加锁被拒');
    ctx.check(staleState.writeLocked !== true, '基线落后加锁被拒后面板不应处于写入受限');
    ctx.step('加锁被拒后回到未锁定：远端无锁、操作记录无残留、未进入写入受限', describeState(staleState));
    await settle('基线落后加锁被拒');

    const updateOut = ctx.svn(['update', '--', '.'], { cwd: trunkA });
    ctx.check(updateOut.rc === 0, `trunkA 更新失败：rc=${updateOut.rc} stderr=${updateOut.stderr.trim()}`);

    /* ================= 10. 本副本持锁的文件被计划删除 ================= */

    // svn info --xml 对计划删除的节点不再回显锁；面板须仍读得出本副本记录的
    // 令牌，归属才不会从「本副本持锁」错成「其他副本持锁」。
    const AT = 'b@3.txt';
    const atUrl = urlOf(trunkA, AT);
    /** 测试侧读取计划删除节点在本地记录的令牌（svn status --xml 的 wc-status/lock）。 */
    const statusToken = (wc, name) => {
      const out = ctx.svn(['status', '--xml', '--', escapePeg(name)], { cwd: wc });
      ctx.check(out.rc === 0, `svn status --xml ${name} 失败：rc=${out.rc} stderr=${out.stderr.trim()}`);
      const hit = /<wc-status[\s\S]*?<lock>[\s\S]*?<token>([\s\S]*?)<\/token>/.exec(out.stdout);
      return hit ? decodeXml(hit[1]) : undefined;
    };
    /** 真实关闭面板再打开 trunkA：面板从工作副本与远端现状重新读取。 */
    const reopenTrunkA = async (what) => {
      await ctx.closePanels();
      await ctx.until(() => !api.panelIds().includes(PANEL) && ctx.panel.state(PANEL) === undefined, `${what}：关闭面板标签没有生效`);
      await open(trunkA, trunkA, what);
    };
    await open(trunkA, trunkA, '持锁后计划删除：打开 trunkA');
    await select(AT);
    window.clear();
    await act('lockFile');
    await waitNotice(NOTICE.locked, `持锁后计划删除：加锁后没有出现「${NOTICE.locked}」横幅`);
    const atLock = remoteLock(atUrl).lock;
    ctx.check(!!atLock && atLock.token !== '', `持锁后计划删除：加锁后远端没有锁`);
    await settle('持锁后计划删除的加锁');
    const rmAt = ctx.svn(['rm', '-q', '--force', '--', `${AT}@`], { cwd: trunkA });
    ctx.check(rmAt.rc === 0, `计划删除 ${AT} 失败：rc=${rmAt.rc} stderr=${rmAt.stderr.trim()}`);
    const recordedToken = statusToken(trunkA, AT);
    ctx.check(recordedToken === atLock.token, `计划删除后本副本记录的令牌应仍是加锁时的令牌：${recordedToken} ≠ ${atLock.token}`);

    await reopenTrunkA('计划删除后重新打开 trunkA');
    const pendingRow = rowOf(AT);
    ctx.check(
      pendingRow.selected === false && pendingRow.cells.remote === REMOTE.localPending && pendingRow.cells.localToken === TOKEN.yes,
      `计划删除的持锁文件重新打开后应显示「${REMOTE.localPending}」且本地令牌为「${TOKEN.yes}」：${describeState(state())}`,
    );
    await select(AT);
    ctx.check(
      rowOf(AT).cells.remote === REMOTE.own && rowOf(AT).cells.localToken === TOKEN.yes,
      `计划删除的持锁文件查询后应显示「${REMOTE.own}」（本副本仍持有令牌）：${describeState(state())}`,
    );
    const ownTokenDetail = String(kvValue(KV.localToken));
    ctx.check(ownTokenDetail.includes(atLock.token) && !ownTokenDetail.includes(LOCAL_TOKEN_STALE_MARK), `计划删除的持锁文件详情应注明本地持有当前令牌：${ownTokenDetail}`);
    const ownActions = actionIds();
    ctx.check(
      ownActions.includes('unlockFile') && ownActions.includes('forceUnlock') && !ownActions.includes('lockFile') && !ownActions.includes('stealLock'),
      `计划删除的持锁文件应提供解锁（普通与强制）、不提供加锁与夺锁：${ownActions.join('、')}`,
    );
    ctx.step('本副本持锁的文件被计划删除：重新打开后显示本地有锁待核实，查询后是本副本持锁并提供解锁，不提供加锁', describeState(state()));
    window.clear();
    const ownUnlockBusy = await act('unlockFile');
    await waitNotice(NOTICE.unlocked, `计划删除的持锁文件解锁后没有出现「${NOTICE.unlocked}」横幅`);
    ctx.check(window.calls.length === 0, `计划删除条目的普通解锁不应有窗口交互：${window.describe().join('；')}`);
    ctx.check(remoteLock(atUrl).lock === undefined, '计划删除的持锁文件解锁后远端仍有锁');
    ctx.check(statusToken(trunkA, AT) === undefined, '计划删除的持锁文件解锁后本地仍有令牌');
    ctx.check(
      rowOf(AT).cells.remote === REMOTE.unlocked && rowOf(AT).cells.localToken === TOKEN.none && !actionIds().includes('lockFile'),
      `计划删除条目解锁后应显示「${REMOTE.unlocked}」、本地令牌为「${TOKEN.none}」且不提供加锁：${describeState(state())}`,
    );
    await settle('计划删除条目的普通解锁');
    await assertNoRecords('计划删除条目的锁操作');
    ctx.step('计划删除的持锁文件可普通解锁：远端与本地令牌都清掉，不进入未完成操作', ownUnlockBusy);

    // 被夺锁之后被计划删除：本地仍是旧令牌，查询后应显示其他副本持锁并注明失效。
    const revertAt = ctx.svn(['revert', '--', `${AT}@`], { cwd: trunkA });
    ctx.check(revertAt.rc === 0, `还原 ${AT} 失败：rc=${revertAt.rc} stderr=${revertAt.stderr.trim()}`);
    await reopenTrunkA('被夺锁后计划删除：重新打开 trunkA');
    await select(AT);
    ctx.check(rowOf(AT).cells.remote === REMOTE.unlocked, `还原后应显示「${REMOTE.unlocked}」：${describeState(state())}`);
    window.clear();
    await act('lockFile');
    await waitNotice(NOTICE.locked, `被夺锁后计划删除：加锁后没有出现「${NOTICE.locked}」横幅`);
    const beforeSteal = remoteLock(atUrl).lock;
    const stolenAt = ctx.svn(['lock', '--force', '-m', 'stolen by trunkB', '--', `${AT}@`], { cwd: trunkB });
    ctx.check(stolenAt.rc === 0, `trunkB 夺锁失败：rc=${stolenAt.rc} stderr=${stolenAt.stderr.trim()}`);
    const rmStolen = ctx.svn(['rm', '-q', '--force', '--', `${AT}@`], { cwd: trunkA });
    ctx.check(rmStolen.rc === 0, `被夺锁后计划删除 ${AT} 失败：rc=${rmStolen.rc} stderr=${rmStolen.stderr.trim()}`);
    await settle('被夺锁后计划删除前的加锁');
    await reopenTrunkA('被夺锁并计划删除后重新打开 trunkA');
    const stalePending = rowOf(AT);
    ctx.check(
      stalePending.cells.remote === REMOTE.localPending && stalePending.cells.localToken === TOKEN.yes,
      `被夺锁并计划删除后重新打开应显示「${REMOTE.localPending}」且本地令牌为「${TOKEN.yes}」（残留旧令牌）：${describeState(state())}`,
    );
    await select(AT);
    ctx.check(rowOf(AT).cells.remote === REMOTE.other, `被夺锁并计划删除后查询应显示「${REMOTE.other}」：${describeState(state())}`);
    const staleTokenDetail = String(kvValue(KV.localToken));
    ctx.check(
      staleTokenDetail.includes(beforeSteal.token) && staleTokenDetail.includes(LOCAL_TOKEN_STALE_MARK),
      `被夺锁并计划删除后详情应注明本地令牌失效：${staleTokenDetail}`,
    );
    const staleActions = actionIds();
    ctx.check(
      staleActions.includes('forceUnlock') && !staleActions.includes('unlockFile') && !staleActions.includes('stealLock') && !staleActions.includes('lockFile'),
      `被夺锁的计划删除条目应只提供查询与强制解锁：${staleActions.join('、')}`,
    );
    ctx.step('被夺锁的文件被计划删除：查询后显示其他副本持锁并注明本地令牌失效，只提供查询与强制解锁', `${describeState(state())}；本地令牌=${staleTokenDetail}`);
    // 计划删除条目上的强制解锁：清掉远端锁与本地残留的旧令牌。
    window.clear();
    window.enqueue({ item: CONFIRM_BUTTON });
    const staleForceBusy = await act('forceUnlock');
    await waitNotice(NOTICE.unlocked, `计划删除条目强制解锁后没有出现「${NOTICE.unlocked}」横幅`);
    ctx.check(warningCalls().length === 1, `计划删除条目的强制解锁应恰好弹出一次模态确认：${window.describe().join('；')}`);
    ctx.check(remoteLock(atUrl).lock === undefined, '计划删除条目强制解锁后远端仍有锁');
    ctx.check(statusToken(trunkA, AT) === undefined, '计划删除条目强制解锁后本地仍有旧令牌');
    ctx.check(
      rowOf(AT).cells.remote === REMOTE.unlocked && rowOf(AT).cells.localToken === TOKEN.none,
      `计划删除条目强制解锁后应显示「${REMOTE.unlocked}」、本地令牌为「${TOKEN.none}」：${describeState(state())}`,
    );
    await settle('计划删除条目的强制解锁');
    await assertNoRecords('计划删除条目的强制解锁');
    ctx.step('计划删除条目可强制解锁：远端锁与本地旧令牌都清掉，不进入未完成操作', staleForceBusy);
    // 清理：trunkA 还原计划删除；trunkB 里残留的失效令牌用强制解锁清掉（远端已无锁，
    // 命令以 W160040 结束，但本地令牌随之清除）。
    const revertStolen = ctx.svn(['revert', '--', `${AT}@`], { cwd: trunkA });
    ctx.check(revertStolen.rc === 0, `还原被夺锁的 ${AT} 失败：rc=${revertStolen.rc} stderr=${revertStolen.stderr.trim()}`);
    ctx.svn(['unlock', '--force', '--', `${AT}@`], { cwd: trunkB });
    ctx.check(statusToken(trunkB, AT) === undefined, `trunkB 清理后本地仍有令牌：${statusToken(trunkB, AT)}`);

    /* ================= 11. 只读账号：加锁与强制解锁被服务器拒绝 ================= */

    const { urls, accounts } = ctx;
    const roReady = [urls.restricted, urls.restrictedSvn]
      .every((url) => typeof url === 'string' && url !== '')
      && !!accounts.rw.user && !!accounts.rw.pass && !!accounts.ro.user && !!accounts.ro.pass;
    if (!roReady) {
      ctx.skip('只读账号加锁与强制解锁（HTTPv2、svn://）', '未提供 SVN_ANYWHERE_ACCEPTANCE_RESTRICTED / _RESTRICTED_SVN 地址或测试账号环境变量');
    } else {
      /** 测试侧的远端调用显式带可写账号（ctx.svn 一律 --no-auth-cache，不写凭据缓存）。 */
      const asRW = (args) => [args[0], '--username', accounts.rw.user, '--password', accounts.rw.pass, ...args.slice(1)];
      /**
       * 预置只读账号的明文缓存（文件名为认证域的 md5，内容为 svn 的
       * K n/V n 落盘格式）。认证域取自矩阵夹具的配置：HTTP 为
       * `<scheme://host:port> SVN Test`，svnserve 为 `... SVN Test Matrix`。
       */
      const writeReadOnlyCredential = (url) => {
        const simpleDir = path.join(ctx.isolatedHome, '.subversion', 'auth', 'svn.simple');
        fs.mkdirSync(simpleDir, { recursive: true });
        const match = /^(https?|svn):\/\/([^:/]+):(\d+)\//.exec(url);
        ctx.check(!!match, `只读账号场景的地址无法解析出协议、主机与端口：${url}`);
        const realm = `<${match[1]}://${match[2]}:${match[3]}> ${match[1] === 'svn' ? 'SVN Test Matrix' : 'SVN Test'}`;
        const fields = [['svn:realmstring', realm], ['username', accounts.ro.user], ['passtype', 'simple'], ['password', accounts.ro.pass]];
        const body = fields.map(([key, value]) => `K ${Buffer.byteLength(key)}\n${key}\nV ${Buffer.byteLength(value)}\n${value}\n`).join('') + 'END\n';
        const entry = path.join(simpleDir, require('node:crypto').createHash('md5').update(realm).digest('hex'));
        fs.writeFileSync(entry, body);
        return entry;
      };
      /**
       * 测试侧以可写账号读取仓库侧锁。测试侧的 svn 用独立的 --config-dir，
       * 读不到预置给扩展子进程（隔离 HOME）的只读缓存，所以显式带账号。
       */
      const rwRemoteLock = (url) => {
        const out = ctx.svn(asRW(['info', '--xml', '--', `${url}@`]));
        ctx.check(out.rc === 0, `svn info --xml ${url}@ 失败：rc=${out.rc} stderr=${out.stderr.trim()}`);
        return parseRemoteLock(out.stdout);
      };
      const roRoot = path.join(ctx.scratch, 'locks-readonly');
      fs.mkdirSync(roRoot, { recursive: true });
      const RO_FILE = 'README.md';
      for (const [label, base, dirName] of [['HTTPv2', urls.restricted, 'locks-ro-http'], ['svn://', urls.restrictedSvn, 'locks-ro-svn']]) {
        const origin = base.replace(/\/$/, '');
        const fileUrl = `${origin}/trunk/${RO_FILE}`;
        const cacheEntry = writeReadOnlyCredential(base);
        try {
          const wcDir = path.join(roRoot, dirName);
          fs.rmSync(wcDir, { recursive: true, force: true });
          const checkedOut = ctx.svn(asRW(['checkout', '--quiet', '--', `${origin}/trunk`, wcDir]));
          ctx.check(checkedOut.rc === 0, `${label} 只读场景：以可写账号检出 trunk 失败：${checkedOut.stderr.trim()}`);
          // 上一轮验收中断时可能留下远端锁：按可写账号幂等清掉。
          if (rwRemoteLock(fileUrl).lock !== undefined) {
            const cleared = ctx.svn(asRW(['unlock', '--force', '--', fileUrl]));
            ctx.check(cleared.rc === 0, `${label} 只读场景：清理上一轮留下的远端锁失败：${cleared.stderr.trim()}`);
          }
          const expectedDetail = label === 'HTTPv2' ? '当前账号没有执行该锁操作的权限。' : 'E170001: Authorization failed';
          const expectedCode = label === 'HTTPv2' ? 'W160039' : 'E170001';

          await open(wcDir, wcDir, `${label} 只读账号打开目录入口`);
          ctx.check(
            JSON.stringify(rowsOf(state()).map((row) => row.id)) === JSON.stringify([RO_FILE]),
            `${label} 只读场景：目录入口应只列出 ${RO_FILE}：${rowIds(state())}`,
          );
          await select(RO_FILE);
          ctx.check(
            rowOf(RO_FILE).cells.remote === REMOTE.unlocked && rowOf(RO_FILE).cells.localToken === TOKEN.none,
            `${label} 只读场景：选中后应显示「${REMOTE.unlocked}」且本地令牌为「${TOKEN.none}」：${describeState(state())}`,
          );

          /** 核对一次被服务器拒绝的锁动作：横幅、无补录框、界面与仓库现状、无残留记录、未受限。 */
          const checkRejected = async (what, remoteStillLocked, hasConfirm) => {
            const error = bannerOf('error');
            ctx.check(!!error && error.title === ERROR_TITLE_WRITE, `${label} ${what}被拒应归类为锁操作失败：${JSON.stringify(error)}`);
            const detail = String((error || {}).detail);
            ctx.check(detail.includes(expectedDetail), `${label} ${what}被拒的提示不符（期望含「${expectedDetail}」）：${JSON.stringify(detail)}`);
            ctx.check(detail.includes(expectedCode), `${label} ${what}被拒的提示没有带 ${expectedCode}：${JSON.stringify(detail)}`);
            // 凭据可用时服务器拒绝锁操作不会再弹补录框：除强制解锁自带的一次模态确认外不应有任何窗口交互。
            const otherCalls = window.calls.filter((call) => !(hasConfirm && call.method === 'showWarningMessage'));
            ctx.check(otherCalls.length === 0, `${label} ${what}被拒不应有凭据补录框等窗口交互：${otherCalls.map((call) => call.method).join('；') || window.describe().join('；')}`);
            ctx.check(bannerOf('notice') === undefined, `${label} ${what}被拒后不应有成功提示：${JSON.stringify(state().banners)}`);
            const snapshot = state();
            ctx.check(
              rowOf(RO_FILE).cells.remote === (remoteStillLocked ? REMOTE.other : REMOTE.unlocked),
              `${label} ${what}被拒后应回到「${remoteStillLocked ? REMOTE.other : REMOTE.unlocked}」：${describeState(snapshot)}`,
            );
            ctx.check(localToken(wcDir, RO_FILE) === undefined, `${label} ${what}被拒后本地不应有令牌`);
            const remote = rwRemoteLock(fileUrl).lock;
            ctx.check(
              remoteStillLocked ? (!!remote && remote.owner === accounts.rw.user) : remote === undefined,
              `${label} ${what}被拒后远端锁现状不符：${JSON.stringify(remote)}`,
            );
            await assertNoRecords(`${label} ${what}被拒`);
            ctx.check(snapshot.writeLocked !== true, `${label} ${what}被拒后面板不应处于写入受限`);
            return detail;
          };

          // 只读账号加锁。
          window.clear();
          const roLockBusy = await act('lockFile');
          await waitError(`${label} 只读账号加锁被拒后没有出现错误横幅`);
          const roLockDetail = await checkRejected('只读账号加锁', false);
          ctx.step(
            `${label} 下只读账号加锁被拒：${label === 'HTTPv2' ? '横幅提示没有执行该锁操作的权限并带 W160039' : '服务端以 E170001 回应，横幅为原始错误'}`,
            `${JSON.stringify(roLockDetail.split('\n')[0])}（${roLockBusy}）`,
          );
          await settle(`${label} 只读账号加锁被拒`);

          // 只读账号强制解锁：远端锁由测试侧以可写账号加上。
          const locked = ctx.svn(asRW(['lock', '-m', 'locked by writable account', '--', fileUrl]));
          ctx.check(locked.rc === 0, `${label} 只读场景：测试侧加锁失败：${locked.stderr.trim()}`);
          await requery(RO_FILE);
          ctx.check(rowOf(RO_FILE).cells.remote === REMOTE.other, `${label} 只读场景：重新查询后应显示「${REMOTE.other}」：${describeState(state())}`);
          ctx.check(kvValue(KV.owner) === accounts.rw.user, `${label} 只读场景：详情的持有人不符：${kvValue(KV.owner)}`);
          ctx.check(actionIds().includes('forceUnlock'), `${label} 只读场景：他人持锁时应提供强制解锁：${actionIds().join('、')}`);
          window.clear();
          window.enqueue({ item: CONFIRM_BUTTON });
          const roForceBusy = await act('forceUnlock');
          await waitError(`${label} 只读账号强制解锁被拒后没有出现错误横幅`);
          const forceCalls = warningCalls();
          ctx.check(forceCalls.length === 1, `${label} 只读账号强制解锁应恰好弹出一次模态确认（实际 ${forceCalls.length} 次；交互：${window.describe().join('；')}）`);
          const [forceMessage, forceOptions] = forceCalls[0] ? forceCalls[0].args : ['', {}];
          ctx.check(!!forceOptions && forceOptions.modal === true, `${label} 只读账号强制解锁的确认不是模态：${JSON.stringify(forceOptions)}`);
          ctx.check(String(forceMessage).includes(RO_FILE) && String(forceMessage).includes(accounts.rw.user), `${label} 只读账号强制解锁的确认消息没有包含文件路径与原持有人：${JSON.stringify(forceMessage)}`);
          const roForceDetail = await checkRejected('只读账号强制解锁', true, true);
          ctx.step(
            `${label} 下只读账号强制解锁被拒：确认框列出原持有人，${label === 'HTTPv2' ? '横幅提示没有执行该锁操作的权限并带 W160039' : '服务端以 E170001 回应，横幅为原始错误'}，远端锁保持`,
            `${JSON.stringify(roForceDetail.split('\n')[0])}（${roForceBusy}）`,
          );
          await settle(`${label} 只读账号强制解锁被拒`);
        } finally {
          // 远端锁与只读缓存都清掉，后续检查回到无缓存的本地夹具环境。
          if (rwRemoteLock(fileUrl).lock !== undefined) {
            const cleared = ctx.svn(asRW(['unlock', '--force', '--', fileUrl]));
            ctx.check(cleared.rc === 0, `${label} 只读场景：收尾清理远端锁失败：${cleared.stderr.trim()}`);
          }
          fs.rmSync(cacheEntry, { force: true });
        }
      }
      ctx.step('只读账号的加锁与强制解锁在 HTTPv2 与 svn:// 下都被服务器拒绝，均不进入未完成操作', '1.6 服务端的 HTTP 端口未启用路径授权（只读账号可写），不在本场景覆盖范围');
    }

    /* ============ 12. 无凭据缓存：选中查询与锁动作弹补录，带可写账号重试后成功 ============ */

    // 前提同只读账号场景，但只用到 HTTPv2 的受限仓库地址与可写账号。
    const nocacheReady = [urls.restricted]
      .every((url) => typeof url === 'string' && url !== '')
      && !!accounts.rw.user && !!accounts.rw.pass;
    if (!nocacheReady) {
      ctx.skip('无凭据缓存的选中查询与锁动作（HTTPv2）', '未提供 SVN_ANYWHERE_ACCEPTANCE_RESTRICTED 地址或可写账号环境变量');
    } else {
      /** 测试侧的远端调用显式带可写账号（ctx.svn 一律 --no-auth-cache，不写凭据缓存）。 */
      const asRW = (args) => [args[0], '--username', accounts.rw.user, '--password', accounts.rw.pass, ...args.slice(1)];
      /** 测试侧以可写账号读取仓库侧锁（测试侧的 svn 读不到扩展子进程的凭据环境，显式带账号）。 */
      const rwRemoteLock = (url) => {
        const out = ctx.svn(asRW(['info', '--xml', '--', `${url}@`]));
        ctx.check(out.rc === 0, `无凭据缓存场景：svn info --xml ${url}@ 失败：rc=${out.rc} stderr=${out.stderr.trim()}`);
        return parseRemoteLock(out.stdout);
      };
      const NOCACHE_FILE = 'README.md';
      /** 一次补录先弹的用户名输入框说明（strings.auth.usernamePrompt）。 */
      const USERNAME_PROMPT = 'SVN 认证失败，请输入用户名';
      const simpleDir = path.join(ctx.isolatedHome, '.subversion', 'auth', 'svn.simple');
      /** svn.simple 下的明文条目文件名（认证尝试会建出空目录，只统计文件）。 */
      const plainEntries = () => (fs.existsSync(simpleDir)
        ? fs.readdirSync(simpleDir).filter((name) => fs.statSync(path.join(simpleDir, name)).isFile()).sort()
        : []);
      /**
       * 受限仓库 HTTP 认证域对应的明文缓存文件：文件名是认证域字符串的 md5，
       * 认证域取自矩阵夹具的配置（`<scheme://host:port> SVN Test`）。
       */
      const cacheEntryOf = (url) => {
        const match = /^(https?|svn):\/\/([^:/]+):(\d+)\//.exec(url);
        ctx.check(!!match, `无凭据缓存场景的地址无法解析出协议、主机与端口：${url}`);
        return path.join(simpleDir, require('node:crypto').createHash('md5').update(`<${match[1]}://${match[2]}:${match[3]}> SVN Test`).digest('hex'));
      };
      /** 按顺序排入 count 次补录的应答（每次补录 = 用户名框 + 密码框）。 */
      const enqueuePrompts = (count) => {
        for (let round = 0; round < count; round += 1) {
          window.enqueue({ text: accounts.rw.user }, { text: accounts.rw.pass });
        }
      };
      /**
       * 核对该步骤的窗口交互恰好由 count 次补录组成（每次补录是用户名框与
       * 密码框两个 showInputBox，没有别的交互），返回各次补录用户名框的预填值。
       * 次数一律断言「恰好」：多弹说明有不必要的联网读取，少弹说明该调用点
       * 没有走带补录的执行（无缓存时会直接认证失败）。
       */
      const checkPrompts = (what, count) => {
        const calls = window.calls;
        ctx.check(
          calls.length === count * 2 && calls.every((call) => call.method === 'showInputBox'),
          `${what}应恰好弹出 ${count} 次凭据补录（${count * 2} 次 showInputBox），实际 ${calls.length} 次窗口调用：${window.describe().join('；')}；面板=${describeState(state())}`,
        );
        const values = [];
        for (let index = 0; index < calls.length; index += 2) {
          const usernameBox = calls[index].args[0];
          const passwordBox = calls[index + 1].args[0];
          ctx.check(
            !!usernameBox && usernameBox.prompt === USERNAME_PROMPT && usernameBox.password !== true,
            `${what}：第 ${index / 2 + 1} 次补录先弹出的不是用户名输入框：${JSON.stringify(usernameBox)}；面板=${describeState(state())}`,
          );
          ctx.check(
            !!passwordBox && passwordBox.password === true,
            `${what}：第 ${index / 2 + 1} 次补录随后弹出的不是密码输入框：${JSON.stringify(passwordBox)}；面板=${describeState(state())}`,
          );
          values.push(usernameBox.value);
        }
        return values;
      };
      /** 通过项的交互摘要（只列方法名：补录应答里带口令，不回显）。 */
      const methodTrace = () => window.calls.map((call) => call.method).join(' → ') || '（无窗口交互）';

      const origin = urls.restricted.replace(/\/$/, '');
      const fileUrl = `${origin}/trunk/${NOCACHE_FILE}`;
      const wcDir = path.join(ctx.scratch, 'locks-nocache', 'wc-nocache-http');
      fs.rmSync(wcDir, { recursive: true, force: true });
      const nocacheCheckout = ctx.svn(asRW(['checkout', '--quiet', '--', `${origin}/trunk`, wcDir]));
      ctx.check(nocacheCheckout.rc === 0, `无凭据缓存场景：以可写账号检出 trunk 失败：rc=${nocacheCheckout.rc} stderr=${nocacheCheckout.stderr.trim()}`);
      // 夹具回到原状：清掉上一轮验收中断可能留下的远端锁；同一认证域的明文缓存
      // 也兜底删掉（配置已关闭凭据缓存），保证场景确实从无缓存开始。
      if (rwRemoteLock(fileUrl).lock !== undefined) {
        const cleared = ctx.svn(asRW(['unlock', '--force', '--', fileUrl]));
        ctx.check(cleared.rc === 0, `无凭据缓存场景：清理上一轮留下的远端锁失败：${cleared.stderr.trim()}`);
      }
      fs.rmSync(cacheEntryOf(urls.restricted), { force: true });
      const entriesBefore = plainEntries();
      let promptTotal = 0;
      let stepsDone = false;
      try {
        /* ---- a. 目录入口：本地命令不联网，零窗口交互 ---- */
        window.clear();
        await open(wcDir, wcDir, '无凭据缓存打开目录入口');
        ctx.check(window.calls.length === 0, `无凭据缓存：目录入口只读本地信息，打开时不应有任何窗口交互：${window.describe().join('；')}`);
        ctx.check(
          JSON.stringify(rowsOf(state()).map((row) => row.id)) === JSON.stringify([NOCACHE_FILE]),
          `无凭据缓存场景：目录入口应只列出 ${NOCACHE_FILE}：${rowIds(state())}`,
        );
        ctx.step('无凭据缓存：目录入口只读本地信息，打开时没有窗口交互', rowIds(state()));

        /* ---- b. 选中：远端锁读取弹一次补录 ---- */
        window.clear();
        enqueuePrompts(1);
        await select(NOCACHE_FILE);
        promptTotal += 1;
        const selectValues = checkPrompts('无凭据缓存下选中查询远端锁', 1);
        ctx.check(
          selectValues[0] === '',
          `无凭据缓存：场景里的第一次补录，用户名输入框不应有预填（实际 ${JSON.stringify(selectValues[0])}）。`
          + '用户名取自扩展内存里上一次补录的输入，本领域之前若有其他场景补录过就会被预填',
        );
        const nocacheSelectedRow = rowOf(NOCACHE_FILE);
        ctx.check(
          nocacheSelectedRow.cells.remote === REMOTE.unlocked && nocacheSelectedRow.cells.localToken === TOKEN.none,
          `无凭据缓存：选中并补录后应显示「${REMOTE.unlocked}」且本地令牌为「${TOKEN.none}」：${describeState(state())}`,
        );
        ctx.step('无凭据缓存：选中后查询远端锁弹出一次补录，带可写账号重试后显示未锁定', `交互=${methodTrace()}`);

        /* ---- c. 加锁：派发前读取、加锁命令、成功后的重读各弹一次 ---- */
        const nocacheComment = '无凭据缓存：面板加锁';
        await send({ kind: 'syncInput', fieldId: COMMENT_FIELD, value: nocacheComment });
        window.clear();
        enqueuePrompts(3);
        const nocacheLockBusy = await act('lockFile');
        promptTotal += 3;
        await waitNotice(NOTICE.locked, `无凭据缓存：加锁后没有出现「${NOTICE.locked}」横幅`);
        ctx.check(errorDetail() === '', `无凭据缓存：加锁出现错误横幅：${errorDetail()}`);
        const lockValues = checkPrompts('无凭据缓存下加锁', 3);
        ctx.check(
          lockValues.every((value) => value === accounts.rw.user),
          `无凭据缓存：加锁的三次补录都在选中查询那次补录之后，用户名输入框应全部预填可写账号：${JSON.stringify(lockValues)}`,
        );
        const nocacheLockedRow = rowOf(NOCACHE_FILE);
        ctx.check(
          nocacheLockedRow.cells.remote === REMOTE.own && nocacheLockedRow.cells.localToken === TOKEN.yes,
          `无凭据缓存：加锁后应显示「${REMOTE.own}」且本地令牌为「${TOKEN.yes}」：${describeState(state())}`,
        );
        ctx.check(actionIds().includes('unlockFile'), `无凭据缓存：加锁后本副本持锁，应提供普通解锁：${actionIds().join('、')}`);
        ctx.check(kvValue(KV.owner) === accounts.rw.user, `无凭据缓存：加锁后详情的持有人不是补录的可写账号：${JSON.stringify(kvValue(KV.owner))}`);
        const nocacheLock = rwRemoteLock(fileUrl).lock;
        ctx.check(
          !!nocacheLock && typeof nocacheLock.token === 'string' && nocacheLock.token !== '' && nocacheLock.owner === accounts.rw.user,
          `无凭据缓存：加锁后远端 XML 的锁缺失，或持有人不是补录的可写账号：${JSON.stringify(nocacheLock)}`,
        );
        ctx.check(!!nocacheLock && nocacheLock.comment === nocacheComment, `无凭据缓存：远端锁的备注与输入不一致：${JSON.stringify(nocacheLock && nocacheLock.comment)}`);
        ctx.check(
          !!nocacheLock && localToken(wcDir, NOCACHE_FILE) === nocacheLock.token,
          `无凭据缓存：加锁后本地令牌与远端令牌不一致：本地=${localToken(wcDir, NOCACHE_FILE)} 远端=${nocacheLock && nocacheLock.token}`,
        );
        await assertNoRecords('无凭据缓存的加锁后');
        ctx.check(state().writeLocked !== true, '无凭据缓存：加锁后面板不应处于写入受限');
        await settle('无凭据缓存的加锁');
        ctx.step('无凭据缓存：加锁弹出三次补录（派发前读取、加锁命令、成功后重读），补录后已加锁，远端 XML 的锁由可写账号持有', `${nocacheLockBusy}；交互=${methodTrace()}`);

        /* ---- d. 普通解锁：派发前读取、解锁命令、成功后的重读各弹一次 ---- */
        window.clear();
        enqueuePrompts(3);
        const nocacheUnlockBusy = await act('unlockFile');
        promptTotal += 3;
        await waitNotice(NOTICE.unlocked, `无凭据缓存：解锁后没有出现「${NOTICE.unlocked}」横幅`);
        ctx.check(errorDetail() === '', `无凭据缓存：解锁出现错误横幅：${errorDetail()}`);
        const unlockValues = checkPrompts('无凭据缓存下普通解锁', 3);
        ctx.check(
          unlockValues.every((value) => value === accounts.rw.user),
          `无凭据缓存：解锁的三次补录，用户名输入框应全部预填可写账号：${JSON.stringify(unlockValues)}`,
        );
        const nocacheUnlockedRow = rowOf(NOCACHE_FILE);
        ctx.check(
          nocacheUnlockedRow.cells.remote === REMOTE.unlocked && nocacheUnlockedRow.cells.localToken === TOKEN.none,
          `无凭据缓存：解锁后应显示「${REMOTE.unlocked}」且本地令牌为「${TOKEN.none}」：${describeState(state())}`,
        );
        ctx.check(rwRemoteLock(fileUrl).lock === undefined, `无凭据缓存：解锁后远端仍有锁：${JSON.stringify(rwRemoteLock(fileUrl).lock)}`);
        ctx.check(localToken(wcDir, NOCACHE_FILE) === undefined, '无凭据缓存：解锁后本地仍有令牌');
        await assertNoRecords('无凭据缓存的解锁后');
        ctx.check(state().writeLocked !== true, '无凭据缓存：解锁后面板不应处于写入受限');
        await settle('无凭据缓存的解锁');
        ctx.step('无凭据缓存：普通解锁弹出三次补录（派发前读取、解锁命令、成功后重读），补录后已解锁，远端与本地令牌都清掉', `${nocacheUnlockBusy}；交互=${methodTrace()}`);
        stepsDone = true;
      } finally {
        /* ---- e. 收尾：远端锁清掉，补录的凭据没有落盘 ---- */
        if (rwRemoteLock(fileUrl).lock !== undefined) {
          const cleared = ctx.svn(asRW(['unlock', '--force', '--', fileUrl]));
          ctx.check(cleared.rc === 0, `无凭据缓存场景：收尾清理远端锁失败：${cleared.stderr.trim()}`);
        }
        const added = plainEntries().filter((name) => !entriesBefore.includes(name));
        ctx.check(
          added.length === 0,
          `无凭据缓存：补录后隔离 HOME 的 svn.simple 下新增了明文条目（配置已关闭凭据缓存）：${JSON.stringify(added)}（${simpleDir}）`,
        );
        // 步骤没有走完时保留原始失败，不登记这条通过项。
        if (stepsDone) {
          ctx.step(`无凭据缓存：选中查询、加锁、解锁共补录 ${promptTotal} 次，补录的凭据没有写进隔离 HOME 的明文缓存`, `svn.simple 条目 ${entriesBefore.length} → ${plainEntries().length}`);
        }
      }
    }

    /* ================= 13. 收尾 ================= */

    for (const name of FILES) {
      const leftover = remoteLock(urlOf(trunkA, name)).lock;
      ctx.check(leftover === undefined, `收尾后 ${name} 的远端仍有锁：${JSON.stringify(leftover)}`);
    }
    const finalStatus = ctx.svn(['status'], { cwd: trunkA });
    ctx.check(finalStatus.rc === 0, `svn status 失败：rc=${finalStatus.rc} stderr=${finalStatus.stderr.trim()}`);
    const statusLines = finalStatus.stdout.split('\n').filter((line) => line.trim() !== '').map((line) => line.replace(/\s+/g, ' ').trim());
    ctx.check(
      JSON.stringify(statusLines) === JSON.stringify(['M a.txt', '? untracked.txt']),
      `trunkA 的 svn status 不只剩夹具原有的本地修改与未纳管文件：${JSON.stringify(statusLines)}`,
    );
    await assertNoRecords('全部锁操作');
    ctx.step('收尾：夹具文件远端均无锁，本地现场已还原，操作记录无残留', `svn status=${statusLines.join('；')}`);
  }

  try {
    await runChecks();
  } catch (err) {
    // 中途失败时一并带上已记录的失败，避免先发现的缺陷被后面的异常盖住。
    if (stuckActions.length > 0) {
      throw new Error(`${err instanceof Error ? err.message : String(err)}\n${stuckSummary()}`);
    }
    throw err;
  }
  if (stuckActions.length > 0) {
    ctx.check(false, stuckSummary());
  }
};
