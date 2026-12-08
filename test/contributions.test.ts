/**
 * package.json 贡献点与 i18n 命令标签的一致性：
 * 菜单/命令面板标题（package.json）与占位提示所用标签（host/i18n）
 * 两处维护，用此测试防止漂移。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_HISTORY_PAGE_SIZE, HISTORY_PAGE_SIZES } from '../src/core/history';
import { strings } from '../src/host/i18n';
import { BROWSE_TEXT_DEFAULTS } from '../src/host/panel/browseModel';
import { CONFLICT_BATCH_TEXT_DEFAULTS } from '../src/host/panel/conflictBatchModel';
import { CONFLICT_TEXT_DEFAULTS } from '../src/host/panel/conflictModel';
import { HISTORY_TEXT_DEFAULTS } from '../src/host/panel/historyModel';
import { SNAPSHOT_TEXT_DEFAULTS } from '../src/host/panel/snapshotModel';

interface Manifest {
  activationEvents?: string[];
  contributes: {
    commands: Array<{ command: string; title: string; category?: string }>;
    submenus?: Array<{ id: string; label: string }>;
    menus?: Record<string, Array<{ command: string; group?: string; when?: string }>>;
    configuration?: {
      properties: Record<string, { type?: string; enum?: unknown[]; default?: unknown; description?: string }>;
    };
  };
}

const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as Manifest & { name: string };

describe('贡献点与 i18n 命令标签一致性', () => {
  it('当前清单确为 svn-anywhere（防止 cwd 偏离导致读错 package.json）', () => {
    expect(pkg.name).toBe('svn-anywhere');
  });

  it('每条 i18n 命令标签都有对应贡献点且标题一致', () => {
    for (const [key, title] of Object.entries(strings.command)) {
      const found = pkg.contributes.commands.find((c) => c.command === `svnAnywhere.${key}`);
      expect(found, `贡献点缺少命令 svnAnywhere.${key}`).toBeDefined();
      expect(found?.title, `svnAnywhere.${key} 标题与 i18n 不一致`).toBe(title);
    }
  });

  it('每条贡献点命令都有 i18n 标签', () => {
    for (const c of pkg.contributes.commands) {
      const key = c.command.replace('svnAnywhere.', '');
      expect((strings.command as Record<string, string>)[key], `i18n 缺少 ${c.command} 标签`).toBeDefined();
    }
  });

  it('子菜单与命令类别统一为 SVN Anywhere（与其他 SVN 扩展同名子菜单区分）', () => {
    expect(pkg.contributes.submenus).toEqual([{ id: 'svnAnywhere.submenu', label: 'SVN Anywhere' }]);
    for (const c of pkg.contributes.commands) {
      expect(c.category, `${c.command} 的 category 不是 SVN Anywhere`).toBe('SVN Anywhere');
    }
  });
});

describe('P5 仓库浏览器入口贡献点（M4 阶段 2）', () => {
  it('browseRepository 已登记命令、1_info 菜单、命令面板与激活事件', () => {
    const command = pkg.contributes.commands.find((c) => c.command === 'svnAnywhere.browseRepository');
    expect(command).toBeDefined();
    expect(command?.title).toBe(strings.command.browseRepository);
    expect(pkg.activationEvents).toContain('onCommand:svnAnywhere.browseRepository');
    const submenu = pkg.contributes.menus?.['svnAnywhere.submenu'] ?? [];
    const menuItem = submenu.find((item) => item.command === 'svnAnywhere.browseRepository');
    expect(menuItem, '浏览仓库应挂在 SVN 子菜单 1_info 组').toBeDefined();
    expect(menuItem?.group?.startsWith('1_info')).toBe(true);
    const palette = pkg.contributes.menus?.commandPalette ?? [];
    expect(palette.some((item) => item.command === 'svnAnywhere.browseRepository')).toBe(true);
  });
});

describe('P6 历史入口贡献点（M4 阶段 3）', () => {
  it('showHistory 已登记命令、1_info 菜单、命令面板、活动编辑器与激活事件', () => {
    const command = pkg.contributes.commands.find((c) => c.command === 'svnAnywhere.showHistory');
    expect(command).toBeDefined();
    expect(command?.title).toBe(strings.command.showHistory);
    expect(pkg.activationEvents).toContain('onCommand:svnAnywhere.showHistory');
    const submenu = pkg.contributes.menus?.['svnAnywhere.submenu'] ?? [];
    const menuItem = submenu.find((item) => item.command === 'svnAnywhere.showHistory');
    expect(menuItem, '查看历史应挂在 SVN 子菜单 1_info 组').toBeDefined();
    expect(menuItem?.group?.startsWith('1_info')).toBe(true);
    const palette = pkg.contributes.menus?.commandPalette ?? [];
    expect(palette.some((item) => item.command === 'svnAnywhere.showHistory')).toBe(true);
    const editor = pkg.contributes.menus?.['editor/context'] ?? [];
    expect(editor.some((item) => item.command === 'svnAnywhere.showHistory')).toBe(true);
  });

  it('已登记深度编辑、未完成操作恢复、复制 SVN 地址与清除本次会话凭据，共 32 条', () => {
    expect(pkg.contributes.commands).toHaveLength(32);
    expect(pkg.contributes.commands.map((entry) => entry.command)).toEqual(expect.arrayContaining([
      'svnAnywhere.editDepth',
      'svnAnywhere.recoverOperation',
      'svnAnywhere.copyRemoteUrl',
      'svnAnywhere.clearSessionCredentials',
    ]));
  });
});

describe('P7 冲突扫描入口贡献点（M4 阶段 5）', () => {
  it('scanConflicts 已登记命令、1_info 菜单、命令面板与激活事件', () => {
    const command = pkg.contributes.commands.find((c) => c.command === 'svnAnywhere.scanConflicts');
    expect(command).toBeDefined();
    expect(command?.title).toBe(strings.command.scanConflicts);
    expect(pkg.activationEvents).toContain('onCommand:svnAnywhere.scanConflicts');
    const submenu = pkg.contributes.menus?.['svnAnywhere.submenu'] ?? [];
    const menuItem = submenu.find((item) => item.command === 'svnAnywhere.scanConflicts');
    expect(menuItem, '扫描冲突应挂在 SVN 子菜单 1_info 组').toBeDefined();
    expect(menuItem?.group?.startsWith('1_info')).toBe(true);
    const palette = pkg.contributes.menus?.commandPalette ?? [];
    expect(palette.some((item) => item.command === 'svnAnywhere.scanConflicts')).toBe(true);
  });
});

describe('编辑器集成入口贡献点（M4 阶段 4）', () => {
  for (const [key, title] of [
    ['toggleQuickDiff', strings.command.toggleQuickDiff],
    ['toggleInlineBlame', strings.command.toggleInlineBlame],
  ] as const) {
    it(`${key} 已登记命令、命令面板、编辑器右键与激活事件`, () => {
      const command = pkg.contributes.commands.find((c) => c.command === `svnAnywhere.${key}`);
      expect(command).toBeDefined();
      expect(command?.title).toBe(title);
      expect(pkg.activationEvents).toContain(`onCommand:svnAnywhere.${key}`);
      const palette = pkg.contributes.menus?.commandPalette ?? [];
      expect(palette.some((item) => item.command === `svnAnywhere.${key}`)).toBe(true);
      const editor = pkg.contributes.menus?.['editor/context'] ?? [];
      expect(editor.some((item) => item.command === `svnAnywhere.${key}`)).toBe(true);
    });
  }

  it('编辑器右键菜单保留查看历史并包含两个装饰开关', () => {
    const editor = pkg.contributes.menus?.['editor/context'] ?? [];
    expect(editor.some((item) => item.command === 'svnAnywhere.showHistory')).toBe(true);
    expect(editor.some((item) => item.command === 'svnAnywhere.toggleQuickDiff')).toBe(true);
    expect(editor.some((item) => item.command === 'svnAnywhere.toggleInlineBlame')).toBe(true);
  });
});

describe('切换、导出与凭据命令贡献点', () => {
  it('switchWorkingCopy 已登记命令、4_advanced 目录菜单、命令面板与激活事件', () => {
    const command = pkg.contributes.commands.find((c) => c.command === 'svnAnywhere.switchWorkingCopy');
    expect(command).toBeDefined();
    expect(command?.title).toBe(strings.command.switchWorkingCopy);
    expect(pkg.activationEvents).toContain('onCommand:svnAnywhere.switchWorkingCopy');
    const submenu = pkg.contributes.menus?.['svnAnywhere.submenu'] ?? [];
    const menuItem = submenu.find((item) => item.command === 'svnAnywhere.switchWorkingCopy');
    expect(menuItem, '切换应挂在 SVN 子菜单 4_advanced 组').toBeDefined();
    expect(menuItem?.group).toBe('4_advanced@3');
    expect(menuItem?.when).toBe('explorerResourceIsFolder');
    const palette = pkg.contributes.menus?.commandPalette ?? [];
    expect(palette.some((item) => item.command === 'svnAnywhere.switchWorkingCopy')).toBe(true);
  });

  it('mergePreview 已登记命令、4_advanced 目录菜单、命令面板与激活事件', () => {
    const command = pkg.contributes.commands.find((c) => c.command === 'svnAnywhere.mergePreview');
    expect(command).toBeDefined();
    expect(command?.title).toBe(strings.command.mergePreview);
    expect(pkg.activationEvents).toContain('onCommand:svnAnywhere.mergePreview');
    const submenu = pkg.contributes.menus?.['svnAnywhere.submenu'] ?? [];
    const menuItem = submenu.find((item) => item.command === 'svnAnywhere.mergePreview');
    expect(menuItem, '合并预览应挂在 SVN 子菜单 4_advanced 组').toBeDefined();
    expect(menuItem?.group).toBe('4_advanced@4');
    // 合并的目标是目录：菜单项只对目录显示。
    expect(menuItem?.when).toBe('explorerResourceIsFolder');
    const palette = pkg.contributes.menus?.commandPalette ?? [];
    expect(palette.some((item) => item.command === 'svnAnywhere.mergePreview')).toBe(true);
  });

  it('exportDirectory 已登记命令、4_obtain 目录菜单、命令面板与激活事件', () => {
    const command = pkg.contributes.commands.find((c) => c.command === 'svnAnywhere.exportDirectory');
    expect(command).toBeDefined();
    expect(command?.title).toBe(strings.command.exportDirectory);
    expect(pkg.activationEvents).toContain('onCommand:svnAnywhere.exportDirectory');
    const submenu = pkg.contributes.menus?.['svnAnywhere.submenu'] ?? [];
    const menuItem = submenu.find((item) => item.command === 'svnAnywhere.exportDirectory');
    expect(menuItem, '导出目录应挂在 SVN 子菜单 4_obtain 组').toBeDefined();
    expect(menuItem?.group).toBe('4_obtain@3');
    expect(menuItem?.when).toBe('explorerResourceIsFolder');
    const palette = pkg.contributes.menus?.commandPalette ?? [];
    expect(palette.some((item) => item.command === 'svnAnywhere.exportDirectory')).toBe(true);
  });

  it('testCredentials 已登记命令、命令面板与激活事件，且无右键菜单项', () => {
    const command = pkg.contributes.commands.find((c) => c.command === 'svnAnywhere.testCredentials');
    expect(command).toBeDefined();
    expect(command?.title).toBe(strings.command.testCredentials);
    expect(pkg.activationEvents).toContain('onCommand:svnAnywhere.testCredentials');
    const palette = pkg.contributes.menus?.commandPalette ?? [];
    expect(palette.some((item) => item.command === 'svnAnywhere.testCredentials')).toBe(true);
    const submenu = pkg.contributes.menus?.['svnAnywhere.submenu'] ?? [];
    expect(submenu.some((item) => item.command === 'svnAnywhere.testCredentials')).toBe(false);
  });

  it('copyRemoteUrl 与 clearSessionCredentials 已登记命令、菜单、命令面板与激活事件', () => {
    const submenu = pkg.contributes.menus?.['svnAnywhere.submenu'] ?? [];
    const palette = pkg.contributes.menus?.commandPalette ?? [];

    const copyCmd = pkg.contributes.commands.find((c) => c.command === 'svnAnywhere.copyRemoteUrl');
    expect(copyCmd?.title).toBe(strings.command.copyRemoteUrl);
    expect(pkg.activationEvents).toContain('onCommand:svnAnywhere.copyRemoteUrl');
    const copySubmenuItem = submenu.find((item) => item.command === 'svnAnywhere.copyRemoteUrl');
    expect(copySubmenuItem?.group).toBe('1_info@3a');
    expect(palette.some((item) => item.command === 'svnAnywhere.copyRemoteUrl')).toBe(true);

    const clearCmd = pkg.contributes.commands.find((c) => c.command === 'svnAnywhere.clearSessionCredentials');
    expect(clearCmd?.title).toBe(strings.command.clearSessionCredentials);
    expect(pkg.activationEvents).toContain('onCommand:svnAnywhere.clearSessionCredentials');
    const clearSubmenuItem = submenu.find((item) => item.command === 'svnAnywhere.clearSessionCredentials');
    expect(clearSubmenuItem?.group).toBe('4_maintain@2');
    expect(palette.some((item) => item.command === 'svnAnywhere.clearSessionCredentials')).toBe(true);
  });
});

describe('属性编辑命令贡献点', () => {
  it('editProperties 已登记命令、1_info 菜单（文件与目录）、命令面板与激活事件', () => {
    const command = pkg.contributes.commands.find((c) => c.command === 'svnAnywhere.editProperties');
    expect(command).toBeDefined();
    expect(command?.title).toBe(strings.command.editProperties);
    expect(pkg.activationEvents).toContain('onCommand:svnAnywhere.editProperties');
    const submenu = pkg.contributes.menus?.['svnAnywhere.submenu'] ?? [];
    const menuItem = submenu.find((item) => item.command === 'svnAnywhere.editProperties');
    expect(menuItem, '编辑属性应挂在 SVN 子菜单 1_info 组').toBeDefined();
    expect(menuItem?.group).toBe('1_info@7');
    // 文件与目录都有属性：菜单项不附加只对目录显示的条件。
    expect(menuItem?.when).toBeUndefined();
    const palette = pkg.contributes.menus?.commandPalette ?? [];
    expect(palette.some((item) => item.command === 'svnAnywhere.editProperties')).toBe(true);
  });

  it('showLocks 已登记命令、1_info 菜单（文件与目录）、命令面板与激活事件', () => {
    const command = pkg.contributes.commands.find((c) => c.command === 'svnAnywhere.showLocks');
    expect(command).toBeDefined();
    expect(command?.title).toBe(strings.command.showLocks);
    expect(pkg.activationEvents).toContain('onCommand:svnAnywhere.showLocks');
    const submenu = pkg.contributes.menus?.['svnAnywhere.submenu'] ?? [];
    const menuItem = submenu.find((item) => item.command === 'svnAnywhere.showLocks');
    expect(menuItem, '锁定信息应挂在 SVN 子菜单 1_info 组').toBeDefined();
    expect(menuItem?.group).toBe('1_info@8');
    // 目录列直属文件、文件直接进入详情：菜单项不附加只对目录显示的条件。
    expect(menuItem?.when).toBeUndefined();
    const palette = pkg.contributes.menus?.commandPalette ?? [];
    expect(palette.some((item) => item.command === 'svnAnywhere.showLocks')).toBe(true);
  });
});

describe('配置贡献点（M4 新增 historyPageSize）', () => {
  const properties = pkg.contributes.configuration?.properties ?? {};

  it('historyPageSize 已登记且类型为 number', () => {
    const prop = properties['svnAnywhere.historyPageSize'];
    expect(prop).toBeDefined();
    expect(prop?.type).toBe('number');
  });

  it('historyPageSize 的可选值与默认值与 core/history 常量一致', () => {
    const prop = properties['svnAnywhere.historyPageSize'];
    expect(prop?.enum).toEqual([...HISTORY_PAGE_SIZES]);
    expect(prop?.default).toBe(DEFAULT_HISTORY_PAGE_SIZE);
  });

  it('所有配置项都带非空 description（设置页可读）', () => {
    for (const [key, prop] of Object.entries(properties)) {
      expect(prop.description, `${key} 缺少 description`).toBeTruthy();
    }
  });
});

/* ---------------------------------------------------------------------------
 * 面板文案单一真相源对拍：i18n 与各 *_TEXT_DEFAULTS 双份维护，
 * 同键同值；任一漂移都会让用户看到与本地默认值不同的文案（例如
 * snapshotPanel.tooLarge 丢失读取上限预算信息），视为回归。
 * ------------------------------------------------------------------------- */

describe('面板文案默认值与 i18n 同键同值对拍', () => {
  const tables: Array<[section: string, defaults: Record<string, string>]> = [
    ['historyPanel', HISTORY_TEXT_DEFAULTS as unknown as Record<string, string>],
    ['browsePanel', BROWSE_TEXT_DEFAULTS as unknown as Record<string, string>],
    ['snapshotPanel', SNAPSHOT_TEXT_DEFAULTS as unknown as Record<string, string>],
    ['conflictPanel', CONFLICT_TEXT_DEFAULTS as unknown as Record<string, string>],
    ['conflictPanel', CONFLICT_BATCH_TEXT_DEFAULTS as unknown as Record<string, string>],
  ];

  it('全部 DEFAULTS 键在对应 i18n section 存在且取值相同', () => {
    const sections = strings as unknown as Record<string, Record<string, string> | undefined>;
    for (const [sectionName, defaults] of tables) {
      const section = sections[sectionName];
      expect(section, `i18n 缺少 section：${sectionName}`).toBeDefined();
      for (const [key, value] of Object.entries(defaults)) {
        expect(section?.[key], `${sectionName}.${key} 缺失或漂移`).toBe(value);
      }
    }
  });
});
