'use strict';
/**
 * 领域检查：属性编辑面板在真实宿主中的完整读写链路。
 *
 * 通过面板编程驱动钩子发送与真实视图完全相同的意图消息（协议校验、
 * 会话校验、放行表、条目能力校验、控制器全链路），再用 svn 命令对照
 * 磁盘上的真实字节。意图 kind、表单字段 id 与状态行 id 都来自源码：
 * - 意图：newProperty / selectProperty{id} / syncInput / saveProperty /
 *   deleteProperty（src/host/panel/protocol.ts 的意图白名单）；
 * - 字段：prop-name / prop-value（src/host/panel/propertyModel.ts 的
 *   PROPERTY_NAME_FIELD_ID / PROPERTY_VALUE_FIELD_ID）；
 * - 行 id 即属性名（propertyModel.ts 的 propertyTableOf）；
 * - 确认按钮文案写死自 src/host/i18n.ts 的 propertyPanel.deleteConfirmButton
 *   （「删除属性」）与 propertyPanel.toggleOffConfirmButton（「关闭并删除」）。
 *
 * 换行口径：新增属性的值按草稿文本原样 UTF-8 编码写入（propertyModel.ts 的
 * pendingActionOf），svn 属性值不经换行转换，propget --strict 输出即精确字节。
 */
module.exports = async function (ctx) {
  const { vscode, registry, fixture } = ctx;
  const PANEL = 'properties';
  const NAME_FIELD = 'prop-name';
  const VALUE_FIELD = 'prop-value';
  const DELETE_BUTTON = '删除属性';
  const TOGGLE_OFF_BUTTON = '关闭并删除';
  const trunk = fixture.trunkA;
  const send = (intent) => ctx.panel.send(PANEL, intent);
  const waitPanel = (predicate, message, timeoutMs) => ctx.panel.wait(PANEL, predicate, message, timeoutMs);
  const rowsOf = () => {
    const state = ctx.panel.state(PANEL);
    return ((state && state.table && state.table.rows) ?? []).map((row) => row.id);
  };
  const rowIds = (rows) => rows.join('、');

  /* ---- 打开面板：以目录为入口 ---- */
  await vscode.commands.executeCommand('svnAnywhere.editProperties', vscode.Uri.file(trunk));
  await waitPanel((state) => !!state && state.busy === false && !!state.table, '属性面板没有加载完成');
  ctx.check(ctx.api.panelIds().includes(PANEL), `panelIds 未包含属性面板（实际：${ctx.api.panelIds().join('、')}）`);
  const tabTitle = () => vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .map((tab) => tab.label)
    .find((label) => label.includes('属性'));
  ctx.check(tabTitle() !== undefined, `没有出现标题含「属性」的面板标签（当前标签：${vscode.window.tabGroups.all.flatMap((group) => group.tabs).map((tab) => tab.label).join('、')}）`);
  ctx.step('属性面板从命令入口打开并完成加载', `panelId=${PANEL}，属性行=${rowIds(rowsOf())}`);

  /* ---- 新增自定义属性：多行、中文、尾随空行 ---- */
  const value = '第一行\nsecond\n\n';
  await send({ kind: 'newProperty' });
  await send({ kind: 'syncInput', fieldId: NAME_FIELD, value: 'p-accept' });
  await send({ kind: 'syncInput', fieldId: VALUE_FIELD, value });
  await send({ kind: 'saveProperty' });
  await waitPanel(
    (state) => !!state && state.busy === false && (state.table.rows ?? []).some((row) => row.id === 'p-accept'),
    '保存后属性列表没有出现 p-accept',
  );
  const savedState = ctx.panel.state(PANEL);
  const savedBanner = (savedState.banners ?? []).filter((banner) => banner.level === 'error').map((banner) => banner.detail);
  ctx.check(savedBanner.length === 0, `保存出现错误横幅：${savedBanner.join('；')}`);
  ctx.step('新增多行属性 p-accept 并保存', `属性行=${rowIds(rowsOf())}`);

  const got = ctx.svn(['propget', '--strict', 'p-accept', '--', trunk]);
  ctx.check(got.rc === 0, `svn propget p-accept 失败：rc=${got.rc} stderr=${got.stderr.trim()}`);
  ctx.check(
    got.stdout === value,
    `属性值字节不一致：期望 ${JSON.stringify(value)}，实际 ${JSON.stringify(got.stdout)}`,
  );
  ctx.step('p-accept 与 svn propget --strict 字节一致（多行/中文/尾随空行）', JSON.stringify(got.stdout));

  /* ---- 改成空值：面板仍列出该属性 ---- */
  await send({ kind: 'selectProperty', id: 'p-accept' });
  await send({ kind: 'syncInput', fieldId: VALUE_FIELD, value: '' });
  await send({ kind: 'saveProperty' });
  await waitPanel(
    (state) => !!state && state.busy === false && (state.table.rows ?? []).some((row) => row.id === 'p-accept'),
    '空值保存后属性列表丢失 p-accept',
  );
  const gotEmpty = ctx.svn(['propget', '--strict', 'p-accept', '--', trunk]);
  ctx.check(
    gotEmpty.rc === 0 && gotEmpty.stdout === '',
    `空值写入后 propget 异常：rc=${gotEmpty.rc} stdout=${JSON.stringify(gotEmpty.stdout)}`,
  );
  ctx.check(rowsOf().includes('p-accept'), `面板没有列出空值属性（行：${rowIds(rowsOf())}）`);
  ctx.step('p-accept 改为空值后面板仍列出该属性', JSON.stringify(gotEmpty.stdout));

  /* ---- 删除：面板删除后磁盘上也不存在 ---- */
  ctx.window.clear();
  ctx.window.enqueue({ item: DELETE_BUTTON });
  await send({ kind: 'selectProperty', id: 'p-accept' });
  await send({ kind: 'deleteProperty' });
  await waitPanel(
    (state) => !!state && state.busy === false && !(state.table.rows ?? []).some((row) => row.id === 'p-accept'),
    '删除后属性列表仍包含 p-accept',
  );
  const listXml = ctx.svn(['proplist', '--xml', '--verbose', '--depth', 'empty', '--', trunk]);
  ctx.check(listXml.rc === 0, `svn proplist 失败：rc=${listXml.rc} stderr=${listXml.stderr.trim()}`);
  ctx.check(!listXml.stdout.includes('p-accept'), `磁盘属性列表仍包含 p-accept：${listXml.stdout.trim()}`);
  ctx.step('删除 p-accept 后磁盘属性列表不再包含它', `交互=${ctx.window.describe().join('；')}`);
  ctx.window.clear();

  /* ---- 开关属性 svn:needs-lock：关闭等同删除 ---- */
  const needLock = `${trunk}/need-lock.txt`;
  await vscode.commands.executeCommand('svnAnywhere.editProperties', vscode.Uri.file(needLock));
  await waitPanel(
    (state) => !!state && state.busy === false && (state.table.rows ?? []).some((row) => row.id === 'svn:needs-lock'),
    '切换到 need-lock.txt 后属性列表没有出现 svn:needs-lock',
  );
  ctx.window.clear();
  ctx.window.enqueue({ item: TOGGLE_OFF_BUTTON });
  await send({ kind: 'selectProperty', id: 'svn:needs-lock' });
  await send({ kind: 'syncInput', fieldId: VALUE_FIELD, value: 'false' });
  await send({ kind: 'saveProperty' });
  await waitPanel(
    (state) => !!state && state.busy === false && !(state.table.rows ?? []).some((row) => row.id === 'svn:needs-lock'),
    '关闭开关后属性列表仍包含 svn:needs-lock',
  );
  const gotOff = ctx.svn(['propget', '--strict', 'svn:needs-lock', '--', needLock]);
  ctx.check(
    gotOff.rc !== 0 || gotOff.stdout === '',
    `关闭开关后 svn:needs-lock 仍可读到：rc=${gotOff.rc} stdout=${JSON.stringify(gotOff.stdout)}`,
  );
  const listOff = ctx.svn(['proplist', '--xml', '--verbose', '--depth', 'empty', '--', needLock]);
  ctx.check(!listOff.stdout.includes('svn:needs-lock'), `磁盘属性列表仍包含 svn:needs-lock：${listOff.stdout.trim()}`);
  ctx.step('关闭 svn:needs-lock 开关等同删除属性', `交互=${ctx.window.describe().join('；')}`);
  ctx.window.clear();

  /* ---- 开关属性重新开启：读取到 * ---- */
  await send({ kind: 'newProperty' });
  await send({ kind: 'syncInput', fieldId: NAME_FIELD, value: 'svn:needs-lock' });
  await send({ kind: 'syncInput', fieldId: VALUE_FIELD, value: 'true' });
  await send({ kind: 'saveProperty' });
  await waitPanel(
    (state) => !!state && state.busy === false && (state.table.rows ?? []).some((row) => row.id === 'svn:needs-lock'),
    '重新开启后属性列表没有出现 svn:needs-lock',
  );
  const gotOn = ctx.svn(['propget', '--strict', 'svn:needs-lock', '--', needLock]);
  ctx.check(
    gotOn.rc === 0 && gotOn.stdout === '*',
    `重新开启后 svn:needs-lock 的值不是 *：rc=${gotOn.rc} stdout=${JSON.stringify(gotOn.stdout)}`,
  );
  ctx.step('重新开启 svn:needs-lock 后读取到 *', JSON.stringify(gotOn.stdout));

  /* ---- 文件入口：面板显示的是该文件的属性 ---- */
  const fileTarget = `${trunk}/a.txt`;
  await vscode.commands.executeCommand('svnAnywhere.editProperties', vscode.Uri.file(fileTarget));
  await waitPanel(
    (state) => !!state && state.busy === false && (state.table.rows ?? []).some((row) => row.id === 'svn:eol-style'),
    '切换到 a.txt 后属性列表没有出现该文件的 svn:eol-style',
  );
  const fileState = ctx.panel.state(PANEL);
  ctx.check(
    typeof fileState.targetLabel === 'string' && fileState.targetLabel.includes('a.txt'),
    `面板目标标签没有指向 a.txt：${fileState.targetLabel}`,
  );
  ctx.step('以文件入口打开面板显示该文件的属性', `targetLabel=${fileState.targetLabel} 行=${rowIds(rowsOf())}`);

  /* ---- 全程无残留操作记录 ---- */
  const records = await registry.loadAllRecords();
  ctx.check(
    Array.isArray(records) && records.length === 0,
    `属性写入后操作记录有残留：${JSON.stringify((records ?? []).map((record) => ({
      id: record.operationId,
      kind: record.kind,
      phase: record.phase,
    })))}`,
  );
  ctx.step('属性写入全部按完成结算，操作记录无残留', 'loadAllRecords 为空');
};
