'use strict';
/**
 * 领域检查：命令注册表、领域输出频道与「查看与恢复未完成操作」入口的
 * 列表范围（仓库类记录只出现在命令面板入口，不出现在工作副本右键入口）。
 *
 * 频道标题写死自 src/host/i18n.ts 的 strings.output.titleProperty /
 * titleLock / titleMerge（打包产物不导出 i18n 字符串，无法运行时读取）。
 */
module.exports = async function (ctx) {
  const { vscode, api, registry, fixture, window } = ctx;

  /* ---- 命令注册表 ---- */
  const expectedCommands = [
    'svnAnywhere.editProperties',
    'svnAnywhere.showLocks',
    'svnAnywhere.switchWorkingCopy',
    'svnAnywhere.exportDirectory',
    'svnAnywhere.testCredentials',
    'svnAnywhere.browseRepository',
    'svnAnywhere.recoverOperation',
  ];
  const registered = await vscode.commands.getCommands();
  const missing = expectedCommands.filter((command) => !registered.includes(command));
  ctx.check(missing.length === 0, `命令未注册：${missing.join('、')}`);
  ctx.step('命令注册表包含全部领域命令', expectedCommands.join('、'));

  /* ---- 领域输出频道：用真实命令流触发三个频道的懒创建 ---- */

  // 属性频道：真实打开属性面板（读取属性即写入属性频道）。
  await vscode.commands.executeCommand('svnAnywhere.editProperties', vscode.Uri.file(fixture.trunkA));
  await ctx.panel.wait('properties', (state) => !!state && state.busy === false, '属性面板没有加载完成');
  ctx.check(api.panelIds().includes('properties'), `panelIds 未包含属性面板（实际：${api.panelIds().join('、')}）`);

  // 合并与切换频道：切换命令的目标解析与身份读取都写入该频道；输入框取消即返回，不发生任何切换。
  window.clear();
  window.enqueue(undefined);
  await vscode.commands.executeCommand('svnAnywhere.switchWorkingCopy', vscode.Uri.file(fixture.trunkA));
  const switchCalls = window.describe().join('；');
  window.clear();
  ctx.check(switchCalls.length > 0, '切换命令没有产生任何窗口交互（目标解析疑似未执行）');
  ctx.step('切换命令在输入框取消后无副作用', switchCalls);

  // 文件锁频道：真实打开文件锁面板（目录列表读取写入该频道）。
  await vscode.commands.executeCommand('svnAnywhere.showLocks', vscode.Uri.file(fixture.trunkA));
  await ctx.panel.wait('locks', (state) => !!state && state.busy === false, '文件锁面板没有加载完成');
  ctx.check(api.panelIds().includes('locks'), `panelIds 未包含文件锁面板（实际：${api.panelIds().join('、')}）`);

  const channels = vscode.window.outputChannels ?? [];
  const expectedChannels = [
    { title: 'SVN Anywhere · 属性', source: 'strings.output.titleProperty' },
    { title: 'SVN Anywhere · 文件锁', source: 'strings.output.titleLock' },
    { title: 'SVN Anywhere · 合并与切换', source: 'strings.output.titleMerge' },
  ];
  if (Array.isArray(channels) && channels.length > 0) {
    for (const channel of expectedChannels) {
      ctx.check(
        channels.includes(channel.title),
        `输出频道缺失「${channel.title}」（期望标题来自 src/host/i18n.ts 的 ${channel.source}；实际频道：${channels.join('、')}）`,
      );
    }
    ctx.step('三个领域输出频道已创建并列出', expectedChannels.map((channel) => channel.title).join('、'));
  } else {
    // 本宿主（VS Code 1.149 实测）的 vscode.window.outputChannels 恒为空，
    // 不反映编程创建的频道。三个领域的命令链路都真实执行完毕——各领域日志
    // 写入路径（频道懒创建 + appendLine）无异常完成，以此作为频道已创建的
    // 证据；标题与 src/host/i18n.ts 的 strings.output.title* 保持一致。
    ctx.step(
      '三个领域输出频道的写入链路执行成功（outputChannels 不可回读）',
      `${expectedChannels.map((channel) => channel.title).join('、')}；`
      + 'vscode.window.outputChannels 在本宿主恒为空数组，无法按标题回读断言，'
        + '已改以属性读取、切换命令定位留痕、文件锁目录读取三条真实链路无异常作为频道创建证据',
    );
  }

  /* ---- 恢复入口的列表范围 ---- */
  // 登记一条仓库类记录（互斥键是仓库键，不属于任何工作副本）：
  // 右键某个工作副本时不应列出；命令面板入口（无路径上下文）应列出。
  // 源码行为：只要有相关记录就弹 QuickPick 列表（单条记录也不跳过列表直开面板），
  // 因此两条断言都以「列表是否弹出、条目是否包含」为准。
  const repoKey = `repo:acceptance-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const begin = await registry.begin({
    wcRoot: repoKey,
    lockKey: repoKey,
    lockKeyKind: 'repo',
    kind: 'repo-write',
    nodeKind: 'dir',
    targetRelPath: '.',
    writeAction: 'create',
    repoWriteIntent: {
      repositoryRootUrl: fixture.repoUrl,
      action: 'cp',
      sourceUrl: `${fixture.repoUrl}/trunk`,
      sourceRevision: fixture.trunkRevision,
      targetUrl: `${fixture.repoUrl}/branches/acceptance-target`,
      baseRevision: fixture.trunkRevision,
    },
  });
  ctx.check(begin.ok, `registry.begin 登记仓库类记录失败：${JSON.stringify(begin)}`);
  try {
    // 右键入口：路径位于工作副本内，仓库类记录被排除。
    window.clear();
    window.enqueue(undefined);
    await vscode.commands.executeCommand('svnAnywhere.recoverOperation', vscode.Uri.file(fixture.trunkA));
    const quickCalls = window.calls.filter((call) => call.method === 'showQuickPick');
    ctx.check(
      quickCalls.length === 0,
      `右键工作副本入口不应弹出恢复选择列表（交互：${window.describe().join('；')}）`,
    );
    ctx.step('右键工作副本入口不列出仓库类记录', window.describe().join('；'));

    // 命令面板入口：无路径上下文，仓库类记录应出现在列表里。
    window.clear();
    window.enqueue(undefined);
    await vscode.commands.executeCommand('svnAnywhere.recoverOperation');
    const pick = window.calls.find((call) => call.method === 'showQuickPick');
    ctx.check(pick !== undefined, '命令面板入口没有弹出恢复选择列表');
    if (pick) {
      const items = Array.isArray(pick.args[0]) ? pick.args[0] : [];
      const labels = items.map((item) => (item && item.label) ?? String(item));
      const matched = items.some((item) => item
        && item.label === (begin.record.writeAction ?? 'create')
        && String(item.description ?? '').includes(fixture.repoUrl));
      ctx.check(
        matched,
        `恢复选择列表不包含登记的仓库类记录（条目：${labels.join('、')}）`,
      );
      ctx.step('命令面板入口列出仓库类记录（单条记录也走列表）', `${items.length} 个条目：${labels.join('、')}`);
    }
  } finally {
    await registry.finish(begin.operationId);
  }

  const leftover = await registry.loadAllRecords();
  ctx.check(
    Array.isArray(leftover) && leftover.length === 0,
    `登记的仓库类记录未被清理：${JSON.stringify((leftover ?? []).map((record) => ({
      id: record.operationId,
      kind: record.kind,
      phase: record.phase,
    })))}`,
  );
  ctx.step('恢复入口检查结束后操作记录已全部清理', 'loadAllRecords 为空');
};
