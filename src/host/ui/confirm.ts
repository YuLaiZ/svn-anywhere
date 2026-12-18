/**
 * 模态确认对话框。host/ui 模块。
 * 破坏性或耗时操作执行前统一走这里；只有点击确认按钮才继续。
 */
import * as vscode from 'vscode';
import { logLine, showOutput, type OutputKind } from '../output';

/**
 * 弹模态确认框，返回用户是否点击了确认按钮。
 * 关闭对话框（Esc）与点击取消都视为未确认。
 */
export async function confirmModal(message: string, confirmLabel: string): Promise<boolean> {
  const picked = await vscode.window.showWarningMessage(message, { modal: true }, confirmLabel);
  return picked === confirmLabel;
}

/** 长清单可退回输出频道核对，查看清单本身不授权写入。 */
export async function confirmPaths(summary: string, paths: string[], confirmLabel: string, kind: OutputKind = 'other'): Promise<boolean> {
  const list = paths.map((path) => `· ${path}`).join('\n');
  if (list.length <= 140 && list.split('\n').length <= 4) {
    return confirmModal([summary, list].filter(Boolean).join('\n'), confirmLabel);
  }
  const inspect = '查看清单并返回';
  const choice = await vscode.window.showWarningMessage(summary, { modal: true }, confirmLabel, inspect);
  if (choice === inspect) {
    logLine(summary + '\n' + list, kind);
    showOutput(false, kind);
  }
  return choice === confirmLabel;
}
