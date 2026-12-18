/**
 * 常见 SVN 错误的中文摘要与弹窗文本生成（M7 阶段 3）。host 模块。
 * core/errors 的 classifySvnError 只做语义分类，面向用户的中文摘要、
 * 「摘要 + 原始错误」弹窗文本统一在此生成；输出频道仍完整写入原始
 * stderr（F70），本模块只服务弹窗与按钮文案。
 */
import { SvnError, classifySvnError } from '../core/errors';
import { format, strings } from './i18n';

/** 弹窗原始错误首行的最大长度：与命令统一错误收口的历史口径一致。 */
const ORIGINAL_LINE_MAX_CHARS = 300;

/** 取消息首行做摘要，超长时截短加省略号。 */
export function errorSummary(message: string): string {
  const first = message.split('\n')[0]?.trim() ?? '';
  return first.length > ORIGINAL_LINE_MAX_CHARS ? `${first.slice(0, ORIGINAL_LINE_MAX_CHARS)}…` : first;
}

/**
 * 可分类错误的中文摘要；未命中（含非 Error 输入）返回 undefined。
 * `{code}` 占位在码缺省时不能出现空括号，这里按「（）」去掉。
 */
export function describeSvnError(err: unknown): string | undefined {
  const classified = classifySvnError(err);
  if (classified === undefined) {
    return undefined;
  }
  const code = classified.code ?? '';
  const text = format(strings.error.summaries[classified.category], { code });
  return code === '' ? text.replace(/（\s*）/g, '') : text;
}

/**
 * 弹窗文本：SvnError 且可分类时为「中文摘要 + 原始错误首行」两行；
 * 其余（未分类或非 SvnError）保持既有单行 message。
 */
export function failureText(err: unknown): string {
  if (!(err instanceof SvnError) || classifySvnError(err) === undefined) {
    return err instanceof Error ? err.message : String(err);
  }
  const summary = describeSvnError(err);
  if (summary === undefined) {
    return err.message;
  }
  return `${summary}\n${format(strings.error.originalLine, { message: errorSummary(err.message) })}`;
}

/**
 * 面板横幅 detail：可分类 SvnError 为「摘要行 + 完整原始 message（可
 * 多行）」。message 本身已由 tailText 限长，不再做首行 300 字截断——
 * E170013 + E175013 这类多行 stderr 的后续链行必须保留（面板命令不写
 * stderr 到 Output，横幅是唯一出口）；其余原样返回 message。
 * 弹窗与 Toast 的首行截断版本仍用 failureText。
 */
export function failureDetail(err: unknown): string {
  if (!(err instanceof SvnError) || classifySvnError(err) === undefined) {
    return err instanceof Error ? err.message : String(err);
  }
  const summary = describeSvnError(err);
  if (summary === undefined) {
    return err.message;
  }
  return `${summary}\n${format(strings.error.originalLine, { message: err.message })}`;
}
