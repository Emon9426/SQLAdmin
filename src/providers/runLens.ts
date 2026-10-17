/**
 * SQL 执行 CodeLens（编辑器行号区「▶ 执行」按钮，IDEA / SQL Tools 风格）。
 * SQL 窗口与 .sql 文件：首行「▶▶ 执行全部」+ 每条语句一行「▶ 执行」；
 * 整块语义窗口（Test/Debug/Command/执行计划/程序）不提供（执行语义不同，走 Ctrl+Enter）。
 * 语句定位纯函数在 runLensCore（零 vscode 依赖，单测覆盖）。
 */
import * as vscode from 'vscode';
import { WindowKind, windowKindForUri } from '../ui/windowKinds';
import { computeStatementLenses } from './runLensCore';

export { computeStatementLenses, StatementLens } from './runLensCore';

/** 镜头执行命令（内部命令，不进命令面板）：args = [uriString, stmtText | undefined（全部）] */
export const RUN_LENS_COMMAND = 'sqladmin.runStatementIn';

export class RunLensProvider implements vscode.CodeLensProvider {
  constructor(private kindOf: (uriStr: string) => WindowKind) {}

  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    if (this.kindOf(doc.uri.toString()) !== 'sql') { return []; }
    const text = doc.getText();
    if (!text.trim()) { return []; }
    const uriStr = doc.uri.toString();
    const rangeOf = (line: number) => doc.lineAt(Math.min(line, doc.lineCount - 1)).range;
    const out: vscode.CodeLens[] = [
      new vscode.CodeLens(rangeOf(0), { title: '▶▶ 执行全部', command: RUN_LENS_COMMAND, arguments: [uriStr, undefined] }),
    ];
    for (const s of computeStatementLenses(text)) {
      out.push(new vscode.CodeLens(rangeOf(s.line), { title: '▶ 执行', command: RUN_LENS_COMMAND, arguments: [uriStr, s.text] }));
    }
    return out;
  }
}

export function runLensKindFactory(windowKinds: ReadonlyMap<string, WindowKind>): (uriStr: string) => WindowKind {
  return (uriStr) => windowKindForUri(uriStr, windowKinds);
}
