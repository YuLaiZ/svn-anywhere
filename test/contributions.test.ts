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
    menus?: Record<string, Array<{ command?: string; submenu?: string; group?: string; when?: string }>>;
    keybindings?: unknown[];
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
    expect(pkg.contributes.submenus).toEqual([
      { id: 'svnAnywhere.submenu', label: 'SVN Anywhere' },
      { id: 'svnAnywhere.moreSubmenu', label: '更多操作' },
    ]);
    for (const c of pkg.contributes.commands) {
      expect(c.category, `${c.command} 的 category 不是 SVN Anywhere`).toBe('SVN Anywhere');
    }
  });
});

describe('命令与菜单覆盖', () => {
  const menus = pkg.contributes.menus ?? {};
  const first = menus['svnAnywhere.submenu'] ?? [];
  const more = menus['svnAnywhere.moreSubmenu'] ?? [];
  const ids = (entries: string) => entries.split(' ').map((name) => `svnAnywhere.${name}`);
  const entries = (group: string, names: string, directories: string[] = []) =>
    ids(names).map((command, i) => ({
      command,
      group: `${group}@${i + 1}`,
      ...(directories.includes(command) ? { when: 'explorerResourceIsFolder' } : {}),
    }));

  it('资源管理器菜单保留高频命令顺序，并把更多操作放在底部', () => {
    expect(menus['explorer/context']).toEqual([
      { submenu: 'svnAnywhere.submenu', when: 'resourceScheme == file', group: '4_svn' },
    ]);
    expect(first).toEqual([
      ...entries('1_sync', 'update commit'),
      ...entries('2_inspect', 'copyRemoteUrl showHistory browseRepository scanConflicts showStatus'),
      ...entries('3_daily', 'add revert delete'),
      { submenu: 'svnAnywhere.moreSubmenu', group: '9_more' },
    ]);
  });

  it('更多操作依次分组，四个目录命令保留可见条件', () => {
    expect(more).toEqual([
      ...entries('1_sync', 'updateToRevision switchWorkingCopy mergePreview editDepth', ids('switchWorkingCopy mergePreview editDepth')),
      ...entries('2_properties', 'editProperties showLocks editIgnore'),
      ...entries('3_maintenance', 'cleanup relocate move refreshStatus recoverOperation'),
      ...entries('4_obtain', 'checkout importLocal exportDirectory diskUsage', ids('exportDirectory')),
      ...entries('5_tools', 'showRemoteInfo testCredentials clearSessionCredentials revealInFinder showOutput'),
    ]);
  });

  it('33 个命令均可激活并在命令面板搜索，右键菜单无遗漏或重复', () => {
    const commands = pkg.contributes.commands.map((item) => item.command);
    expect(new Set(commands).size).toBe(33);
    expect(commands).toHaveLength(33);
    expect(menus.commandPalette).toHaveLength(33);
    expect(menus.commandPalette).toEqual(expect.arrayContaining(commands.map((command) => ({ command }))));
    expect([...pkg.activationEvents ?? []].sort()).toEqual(
      ['onStartupFinished', ...commands.map((command) => `onCommand:${command}`)].sort(),
    );
    const editor = menus['editor/context'] ?? [];
    expect(editor).toEqual([
      { command: 'svnAnywhere.showHistory', when: 'resourceScheme == file', group: 'navigation@100' },
      { command: 'svnAnywhere.toggleQuickDiff', when: 'resourceScheme == file', group: 'navigation@101' },
      { command: 'svnAnywhere.toggleInlineBlame', when: 'resourceScheme == file', group: 'navigation@102' },
    ]);
    const explorerCommands = [...first, ...more].flatMap((item) => item.command ? [item.command] : []);
    expect(explorerCommands.sort()).toEqual(
      commands.filter((command) => !ids('toggleQuickDiff toggleInlineBlame').includes(command)).sort(),
    );
    expect(pkg.contributes.keybindings).toBeUndefined();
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
