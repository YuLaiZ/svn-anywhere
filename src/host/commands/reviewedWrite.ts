/**
 * 按回读结算的写命令共用的登记与结算。host 模块。
 *
 * 这些命令都显式绑定租约派发，并按回读结果结算：
 * - 命令成功：按完成结算；
 * - 命令以非零退出码结束、回读确认目标未变化（或服务端已明确拒绝、提交不可能
 *   生效）：按未生效结算，记录移除、写入限制解除，错误原样呈现；
 * - 回读确认目标已经变化（部分生效），或回读自身失败：结果未知，记录转入
 *   unknown 并保持写入限制，由「查看与恢复未完成操作」核对。
 *
 * 与日常命令的差别：日常命令对命令级失败一律转 unknown，见 dailyCommon.ts
 * 的 executeRecordedWrite。
 */
import * as vscode from 'vscode';
import { SvnError } from '../../core/errors';
import { getOperationRegistry, type BeginOperationParams } from '../../core/operations';
import { format, strings } from '../i18n';

/** 进程没有启动起来的错误码：目标不可能被改动。 */
const NOT_DISPATCHED = new Set(['ENOENT', 'EACCES', 'SPAWN_ERROR']);

/**
 * 登记一个按回读结算的写操作：同一资源上有在途或受限操作时拒绝并提示。通过后返回
 * 操作 ID，该操作的租约随后可经 RunOptions.leaseOperationId 交给子进程。
 */
export async function beginRecordedWrite(params: BeginOperationParams): Promise<string | undefined> {
  const registry = getOperationRegistry();
  await registry.refreshWorkspace(params.lockKey ?? params.wcRoot);
  const begin = await registry.begin(params);
  if (!begin.ok) {
    const heldPhase = begin.reason === 'busy' ? begin.heldBy.phase : begin.reason;
    void vscode.window.showWarningMessage(format(strings.panel.operationHeldBusy, { phase: heldPhase }));
    return undefined;
  }
  return begin.operationId;
}

export interface ReviewedWrite<T> {
  /** 派发命令并返回结果。 */
  run: () => Promise<T>;
  /** 结果是否表示命令成功。 */
  succeeded: (result: T) => boolean;
  /**
   * 命令失败后回读目标现状：changed 表示目标已经变化。收到失败的结果，调用方
   * 可以据此认定服务器已明确拒绝、提交不可能生效，直接返回 unchanged 而跳过回读
   * （没有凭据缓存时回读只会再次认证失败）。
   */
  review: (result: T) => Promise<'unchanged' | 'changed'>;
  /** 把失败的结果转成要呈现的错误。 */
  failure: (result: T) => Error;
}

/**
 * 标记派发、执行、按回读结算。调用点必须已经经 beginRecordedWrite 取得
 * 操作 ID，并以 leaseOperationId 绑定该操作的租约派发命令。
 */
export async function executeReviewedWrite<T>(operationId: string, write: ReviewedWrite<T>): Promise<T> {
  const registry = getOperationRegistry();
  const dispatched = await registry.markPhase(operationId, 'running');
  if (!dispatched.ok) throw new Error('无法记录 SVN 操作的派发状态');
  let result: T;
  try {
    result = await write.run();
  } catch (error) {
    // 进程没有启动起来时目标不可能被改动；超时、取消等一律按结果未知处理。
    if (error instanceof SvnError && error.code !== undefined && NOT_DISPATCHED.has(error.code)) {
      await registry.finalizeOperation(operationId, 'failed-unconfirmed');
    } else {
      await registry.markPhase(operationId, 'unknown');
    }
    throw error;
  }
  if (write.succeeded(result)) {
    await registry.finalizeOperation(operationId, 'done');
    return result;
  }
  const state = await write.review(result).catch(() => 'unknown' as const);
  if (state === 'unchanged') {
    await registry.finalizeOperation(operationId, 'failed-unconfirmed');
  } else {
    await registry.markPhase(operationId, 'unknown');
  }
  throw write.failure(result);
}
