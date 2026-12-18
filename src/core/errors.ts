/**
 * SVN 错误对象与错误码识别。core 模块，不依赖 vscode。
 */
import { redactArgs } from './redact';
import type { AuthScope } from './svnCli';

/** 认证失败相关的 svn 错误码（阶段 7 补录流程的触发条件）。 */
export const AUTH_ERROR_CODES = ['E170001', 'E215004'] as const;

/** 认证失败的兜底文本（匹配不区分大小写）。 */
export const AUTH_ERROR_TEXTS = ['authorization failed', 'Authentication failed'] as const;

/**
 * 授权/权限拒绝相关的 svn 错误码：HTTP authz 拒绝为 E175013（实测
 * 实测 `E170013` + `E175013`），不得触发凭据弹窗补录。
 */
export const PERMISSION_ERROR_CODES = ['E175013'] as const;

/**
 * 连接/网络类错误码（可重试，不进入 ancestor-filter 等存在性判断）：
 * E170013 为错误链首位（仓库不可达/认证/权限/网络共用），第二级细分见
 * classifyAuthFailure；E175012 为超时（实测 `http-timeout=2` →
 * `E170013 + E175012`），E120108 为连接中断（服务端突然关闭），
 * E120171 为 SSL 通信错误（HTTPS 访问明文端口），
 * E180001/E000061 为连接拒绝/无法连接，E175002/E000104/E670003 为
 * 网络/代理类（沿用 core/checkout 的既有连接集合）。
 */
export const NETWORK_ERROR_CODES = [
  'E170013',
  'E175002',
  'E175012',
  'E180001',
  'E000061',
  'E120108',
  'E120171',
  'E000104',
  'E670003',
] as const;

/**
 * 服务器证书校验失败的错误码：E230001 为校验未通过（自签、签发者不受信等），
 * E240019 等证书解析错误归入同一类。实测证书失败的错误链首位是 E170013，
 * 与连接类失败共用，所以必须先于连接类判定。
 */
export const CERTIFICATE_ERROR_CODES = ['E230001', 'E240019'] as const;

/** 认证类失败的细分：可弹窗补录（auth）或授权拒绝（permission）。 */
export type AuthFailureKind = 'auth' | 'permission';

/** runToFile 输出超过字节上限时的固定错误码。 */
export const OUTPUT_TOO_LARGE = 'OUTPUT_TOO_LARGE';

/** 临时目录磁盘余量不足时的固定错误码。 */
export const INSUFFICIENT_DISK = 'INSUFFICIENT_DISK';

export interface SvnErrorParams {
  message: string;
  command: string[];
  cwd?: string;
  exitCode?: number;
  stderr?: string;
  code?: string;
  /** 目标凭据作用域：宿主侧错误引导（如按 scope 判断缓存凭据）需要它。 */
  authScope?: AuthScope;
}

export class SvnError extends Error {
  readonly command: string[];
  readonly cwd?: string;
  readonly exitCode?: number;
  readonly stderr: string;
  readonly code?: string;
  readonly authScope?: AuthScope;

  constructor(params: SvnErrorParams) {
    super(params.message);
    this.name = 'SvnError';
    // command 可能含 --password，构造时统一脱敏，任何打印 err.command 的路径都不会泄露。
    this.command = redactArgs(params.command);
    this.cwd = params.cwd;
    this.exitCode = params.exitCode;
    this.stderr = params.stderr ?? '';
    this.code = params.code;
    this.authScope = params.authScope;
  }
}

/** 错误展示时 stderr 保留的尾部字符数，避免超大输出撑爆提示框。 */
export const MAX_ERROR_TAIL_CHARS = 8192;

/** 只保留文本尾部，超长时加前缀省略号。 */
export function tailText(text: string, maxChars = MAX_ERROR_TAIL_CHARS): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `…（前文已截断）${text.slice(-maxChars)}`;
}

/** 从 svn 输出中提取全部 E 开头的 6 位错误码，如 `svn: E155007: ...`。 */
export function extractSvnErrorCodes(text: string): string[] {
  return [...text.matchAll(/\bE\d{6}\b/g)].map((m) => m[0]);
}

/** 判断输出是否为认证失败（错误码或兜底文本命中，文本匹配不区分大小写）。 */
export function isAuthFailure(text: string): boolean {
  const codes = extractSvnErrorCodes(text);
  if (codes.some((code) => (AUTH_ERROR_CODES as readonly string[]).includes(code))) {
    return true;
  }
  const lower = text.toLowerCase();
  return AUTH_ERROR_TEXTS.some((t) => lower.includes(t.toLowerCase()));
}

/**
 * 认证类失败细分（仅在知道目标 scheme 时启用细化规则）：
 * - 任何 scheme 下出现 E175013 都归 permission（HTTP authz 拒绝）；
 * - scheme 为 svn 时，E170001 按固定 en_US.UTF-8 消息细分（实测
 *   同一错误码同时表示两种语义）：`Authorization failed` 归 permission，
 *   `Can't get username or password` / `Authentication failed` 归 auth；
 * - 其余情况沿用 isAuthFailure：命中为 auth，未命中返回 undefined。
 *
 * 未提供 scheme 时不做文本细分（除 E175013 外），保证 M1–M3 未显式传
 * authScope 的调用点行为与既有 isAuthFailure 一致。
 */
export function classifyAuthFailure(text: string, scheme?: string): AuthFailureKind | undefined {
  const codes = extractSvnErrorCodes(text);
  if (codes.some((code) => (PERMISSION_ERROR_CODES as readonly string[]).includes(code))) {
    return 'permission';
  }
  if (scheme?.toLowerCase() === 'svn' && codes.includes('E170001') && /authorization failed/i.test(text)) {
    return 'permission';
  }
  return isAuthFailure(text) ? 'auth' : undefined;
}

/** 判断输出是否属于连接/网络类失败（按 6 位错误码，不依赖错误文本）。 */
export function isNetworkFailure(text: string): boolean {
  return extractSvnErrorCodes(text).some((code) => (NETWORK_ERROR_CODES as readonly string[]).includes(code));
}

/** 判断输出是否属于服务器证书校验失败（按 6 位错误码，不依赖错误文本）。 */
export function isCertificateFailure(text: string): boolean {
  return extractSvnErrorCodes(text).some((code) => (CERTIFICATE_ERROR_CODES as readonly string[]).includes(code));
}

/** 命令退出码非零时抛出 SvnError；错误消息与 stderr 都做尾部截断。 */
export function assertSuccess(result: {
  stdout: string;
  stderr: string;
  exitCode: number;
}, command: string[], cwd?: string): { stdout: string; stderr: string; exitCode: number } {
  if (result.exitCode !== 0) {
    throw new SvnError({
      message: tailText(result.stderr.trim() || `svn ${command[0]} 退出码 ${result.exitCode}`),
      command,
      cwd,
      exitCode: result.exitCode,
      stderr: tailText(result.stderr),
      // 主码取结构化链首（行首码）：warning 行里的文件名（如 'E155004.txt'）
      // 会先被任意位置提取命中，不能作为错误主码。
      code: extractStructuredErrorCodes(result.stderr)[0] ?? extractSvnErrorCodes(result.stderr)[0],
    });
  }
  return result;
}

/**
 * 常见 SVN 错误的语义类别（M7 阶段 3）：core 只分类，中文摘要文案由
 * host（src/host/errorGuide.ts + i18n）按类别生成，保证 core 不依赖
 * vscode、不返回叙述性文案。
 */
export type SvnErrorCategory =
  | 'locked'
  | 'outOfDate'
  | 'permission'
  | 'auth'
  | 'certificate'
  | 'timeout'
  | 'network'
  | 'notWorkingCopy'
  | 'notVersioned'
  | 'conflict'
  | 'svnmuccMissing';

export interface SvnErrorClassification {
  category: SvnErrorCategory;
  /** 归类依据的错误码；无码形态（如 svnmucc 启动 ENOENT）可缺省。 */
  code?: string;
}

/** 工作副本过期（out-of-date）：提交/合并遇远端存在更新修订。 */
export const OUT_OF_DATE_ERROR_CODES = ['E155011', 'E160028', 'E170004'] as const;

/** 工作副本残留锁。 */
export const LOCKED_ERROR_CODES = ['E155004'] as const;

/** 未解决的冲突。 */
export const CONFLICT_ERROR_CODES = ['E155015'] as const;

/** 路径不在 SVN 工作副本内。 */
export const NOT_WORKING_COPY_ERROR_CODES = ['E155007'] as const;

/** 路径未纳入版本控制或不存在。 */
export const NOT_VERSIONED_ERROR_CODES = ['E200009'] as const;

/** 结构化错误链行：行首 `svn: EXXXXXX:` 或 `EXXXXXX:` 前缀。 */
const STRUCTURED_CODE_LINE = /^\s*(?:svn: )?(E\d{6}):/;

/**
 * 只从结构化错误链取码：行首 `svn: EXXXXXX:`（或 `EXXXXXX:`）前缀，
 * 按出现顺序去重。文件名/URL 中的 E 码不在行首，天然排除（如
 * `svn: E200009: File not found: E155004.txt` 只取 E200009）。
 */
function extractStructuredErrorCodes(text: string): string[] {
  const codes: string[] = [];
  for (const match of text.matchAll(new RegExp(STRUCTURED_CODE_LINE.source, 'gm'))) {
    const code = match[1];
    if (code !== undefined && !codes.includes(code)) {
      codes.push(code);
    }
  }
  return codes;
}

/**
 * 把错误归入语义类别；未命中返回 undefined。
 * - 取码按结构化错误链出现顺序（行首码；链被截断时以不出现在非结构化
 *   行的 err.code 补入；两者皆空退回任意位置提取，覆盖普通 Error 等
 *   无结构化链形态）；归类则按类别优先级：证书 → 权限/认证 → 超时 →
 *   过期 → 锁 → 冲突 → 非工作副本 → 未纳管 → 网络。文件名/路径里的
 *   E 码不改变主码分类。
 * - 文本细分（svn:// 的 E170001 Authorization failed）按 err.authScope
 *   的 scheme 走 classifyAuthFailure，输入优先用结构化行（含码整行），
 *   无结构化行才传全文。
 * - 普通 Error 只看 message；其余输入返回 undefined。
 * 判定顺序约束：证书类先于网络类（E170013 是证书/连接失败的共用链首
 * 码）；E170013 只在所有细分码都不命中时才归 network。
 */
export function classifySvnError(err: unknown): SvnErrorClassification | undefined {
  if (!(err instanceof Error)) {
    return undefined;
  }
  const isSvnError = err instanceof SvnError;
  const code = isSvnError ? err.code : undefined;
  const rawText = isSvnError ? `${err.stderr}\n${err.message}` : err.message;
  const structuredCodes = extractStructuredErrorCodes(rawText);
  const structuredLines = rawText.split('\n').filter((line) => STRUCTURED_CODE_LINE.test(line));
  // err.code 补集守卫：code 本身可能取自文件名行（warning 提及 'E155004.txt'
  // 先命中任意位置提取）。只在它不出现在任何非结构化行时才补入——
  // tailText 截断形态下 code 不在任何行，保护仍生效。
  const nonStructuredText = rawText.split('\n')
    .filter((line) => !STRUCTURED_CODE_LINE.test(line))
    .join('\n');
  let codes: string[];
  if (structuredCodes.length > 0 || (code !== undefined && /^E\d{6}$/.test(code))) {
    const isECode = code !== undefined && /^E\d{6}$/.test(code);
    const codeSupplement = isECode
      && !structuredCodes.includes(code)
      && !nonStructuredText.includes(code)
      ? [code]
      : [];
    codes = codeSupplement.length > 0 ? [...structuredCodes, ...codeSupplement] : structuredCodes;
  } else {
    codes = extractSvnErrorCodes(rawText);
  }
  // svnmucc 缺失的实际错误形态：spawnSvn 的 child error（ENOENT），
  // message 为固定文案 `...：spawn svnmucc ENOENT`；不在 svnmucc 调用
  // 层拦截，仅在分类时按形态识别。普通 svn 缺失（spawn svn ENOENT）
  // 不命中该形态。
  if (code === 'ENOENT' && /spawn svnmucc ENOENT/.test(rawText)) {
    return { category: 'svnmuccMissing', code };
  }
  const pick = (list: readonly string[]): string | undefined => {
    for (const candidate of codes) {
      if ((list as readonly string[]).includes(candidate)) {
        return candidate;
      }
    }
    return undefined;
  };
  const certificateCode = pick(CERTIFICATE_ERROR_CODES);
  if (certificateCode !== undefined) {
    return { category: 'certificate', code: certificateCode };
  }
  // 认证/权限判定复用已解析的结构化码（不把结构化行整行传给
  // classifyAuthFailure——其任意位置提取会把行内文件名里的 E 码当主码，
  // 如 `svn: E155004: Working copy '/wc/E175013.txt' locked` 误归 permission）：
  // - 含 E175013 → permission；
  // - svn scheme 且含 E170001 且结构化行文本命中 authorization failed → permission；
  // - 含 E170001 / E215004 → auth；
  // - 仅当 codes 为空（无任何 E 码的旧路径）才保留全文文本兜底。
  const scheme = isSvnError ? err.authScope?.scheme : undefined;
  const structuredText = structuredLines.join('\n');
  const authKind: AuthFailureKind | undefined = codes.includes('E175013')
    ? 'permission'
    : scheme?.toLowerCase() === 'svn' && codes.includes('E170001') && /authorization failed/i.test(structuredText)
      ? 'permission'
      : codes.includes('E170001') || codes.includes('E215004')
        ? 'auth'
        : codes.length === 0
          ? classifyAuthFailure(rawText, scheme)
          : undefined;
  if (authKind === 'permission') {
    // svn:// 的 E170001 Authorization failed 细分为 permission 时，归类
    // 依据码是 AUTH 集合里的 E170001，其次才是 err.code。
    return { category: 'permission', code: pick(PERMISSION_ERROR_CODES) ?? pick(AUTH_ERROR_CODES) ?? code };
  }
  if (authKind === 'auth') {
    return { category: 'auth', code: pick(AUTH_ERROR_CODES) ?? code };
  }
  if (code === 'TIMEOUT' || codes.includes('E175012')) {
    return { category: 'timeout', code: pick(['E175012']) ?? code };
  }
  const outOfDateCode = pick(OUT_OF_DATE_ERROR_CODES);
  if (outOfDateCode !== undefined) {
    return { category: 'outOfDate', code: outOfDateCode };
  }
  const lockedCode = pick(LOCKED_ERROR_CODES);
  if (lockedCode !== undefined) {
    return { category: 'locked', code: lockedCode };
  }
  const conflictCode = pick(CONFLICT_ERROR_CODES);
  if (conflictCode !== undefined) {
    return { category: 'conflict', code: conflictCode };
  }
  const notWorkingCopyCode = pick(NOT_WORKING_COPY_ERROR_CODES);
  if (notWorkingCopyCode !== undefined) {
    return { category: 'notWorkingCopy', code: notWorkingCopyCode };
  }
  const notVersionedCode = pick(NOT_VERSIONED_ERROR_CODES);
  if (notVersionedCode !== undefined) {
    return { category: 'notVersioned', code: notVersionedCode };
  }
  const networkCode = pick(NETWORK_ERROR_CODES);
  if (networkCode !== undefined) {
    return { category: 'network', code: networkCode };
  }
  return undefined;
}

/**
 * 返回携带 authScope 的同类错误：非 SvnError、已携带或 scope 缺省时
 * 原样返回（保持同一性，既有 `rejects.toBe(err)` 断言不受影响）；
 * 否则按原字段重建（command 已脱敏，redactArgs 幂等）。
 */
export function withAuthScope(err: unknown, scope?: AuthScope): unknown {
  if (!(err instanceof SvnError) || err.authScope !== undefined || scope === undefined) {
    return err;
  }
  const scoped = new SvnError({
    message: err.message,
    command: err.command,
    cwd: err.cwd,
    exitCode: err.exitCode,
    stderr: err.stderr,
    code: err.code,
    authScope: scope,
  });
  // 保留原始堆栈：排查定位需要看到抛错点，而不是本重建函数。
  scoped.stack = err.stack;
  return scoped;
}
