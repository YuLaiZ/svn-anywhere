import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { svnEnv } from '../src/core/svnCli';

// 集成测试会直接调用 svn；统一继承产品子进程的环境，避免宿主 locale
// 改变日志、info 字段与路径编码，导致与真实命令层不同源的误报。
Object.assign(process.env, svnEnv());

// svn 用户配置目录随 HOME 定位。把 HOME 指向临时目录：测试进程与被测
// 代码派生的 svn 子进程都继承它，不读写真实的 ~/.subversion（认证缓存、
// 服务器配置与忽略规则）。预置的 [auth] 节关闭凭据缓存与任何钥匙串
// 写入；没有 [miscellany] 节时 svn 对忽略规则使用内置默认集，与配置
// 文件不存在的行为一致。
const isolatedHome = mkdtempSync(join(tmpdir(), 'svn-anywhere-test-home-'));
mkdirSync(join(isolatedHome, '.subversion'), { recursive: true });
writeFileSync(join(isolatedHome, '.subversion', 'config'), [
  '[auth]',
  'store-auth-creds = no',
  'store-passwords = no',
  'password-stores =',
  'store-plaintext-passwords = no',
  '',
].join('\n'), 'utf8');
process.env.HOME = isolatedHome;

const removeIsolatedHome = (): void => {
  rmSync(isolatedHome, { recursive: true, force: true });
};
// 本测试文件结束即清理；进程被直接结束时兜底再清一次。
afterAll(removeIsolatedHome);
process.on('exit', removeIsolatedHome);
