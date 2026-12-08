/**
 * 「清除本次会话凭据」命令：清空当前扩展宿主进程内存中缓存的 SVN 凭据，
 * 不修改磁盘上的 ~/.subversion/auth 缓存。
 */
import * as vscode from 'vscode';
import { clearSessionCredentials } from '../auth';
import { strings } from '../i18n';

export function commandClearSessionCredentials(): void {
  clearSessionCredentials();
  void vscode.window.showInformationMessage(strings.auth.sessionCredentialsCleared);
}
