/**
 * 真实宿主验收入口（globalThis.__svnAnywhereAcceptance）的环境变量门控。
 *
 * 扩展入口在模块顶层把验收驱动钩子挂到 globalThis，供真实 Extension Host
 * 的验收入口取用（入口文件位于扩展目录之外时，require 打包产物拿到的是
 * 另一个模块实例）。钩子暴露操作登记表与视图消息注入口，正常使用时不应
 * 出现在扩展进程的全局对象上：只有环境变量 SVN_ANYWHERE_ACCEPTANCE 非空
 * （宿主测试脚本 scripts/extension-host-test.mjs 启动时注入）才挂载。
 *
 * 模块顶层代码只在首次 import 时执行，每条用例都重新加载一份入口模块。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const ACCEPTANCE_ENV = 'SVN_ANYWHERE_ACCEPTANCE';
const ACCEPTANCE_MEMBERS = [
  'getOperationRegistry',
  'runOrThrow',
  'inspectPanel',
  'panelIds',
  'injectViewMessage',
  'window',
] as const;

type AcceptanceHooks = Record<(typeof ACCEPTANCE_MEMBERS)[number], unknown>;

function acceptanceHooks(): AcceptanceHooks | undefined {
  return (globalThis as typeof globalThis & { __svnAnywhereAcceptance?: AcceptanceHooks }).__svnAnywhereAcceptance;
}

/** 入口模块顶层只读取 window；这里不调用 activate，无需其余宿主 API。 */
const vscodeStub = { window: {} };

/** 以指定的开关取值首次加载扩展入口，返回加载后的验收钩子。 */
async function loadExtension(env: string | undefined): Promise<void> {
  vi.resetModules();
  if (env === undefined) {
    delete process.env[ACCEPTANCE_ENV];
  } else {
    process.env[ACCEPTANCE_ENV] = env;
  }
  vi.doMock('vscode', () => vscodeStub);
  await import('../src/extension');
}

describe('验收驱动钩子的环境变量门控', () => {
  const savedEnv = process.env[ACCEPTANCE_ENV];

  afterEach(() => {
    // 开关与模块注册表都不留给后续用例。
    if (savedEnv === undefined) {
      delete process.env[ACCEPTANCE_ENV];
    } else {
      process.env[ACCEPTANCE_ENV] = savedEnv;
    }
    vi.resetModules();
  });

  it('未设置 SVN_ANYWHERE_ACCEPTANCE 时不挂载 globalThis.__svnAnywhereAcceptance', async () => {
    await loadExtension(undefined);

    expect(acceptanceHooks()).toBeUndefined();
  });

  it('SVN_ANYWHERE_ACCEPTANCE 非空时挂载，且包含六个成员（window 为扩展实际使用的对象）', async () => {
    await loadExtension('1');

    const hooks = acceptanceHooks();
    expect(hooks).toBeDefined();
    expect(Object.keys(hooks ?? {}).sort()).toEqual([...ACCEPTANCE_MEMBERS].sort());
    expect(hooks?.window).toBe(vscodeStub.window);
    for (const member of ACCEPTANCE_MEMBERS.filter((name) => name !== 'window')) {
      expect(hooks?.[member], member).toBeTypeOf('function');
    }
  });
});
