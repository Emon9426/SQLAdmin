/**
 * 语句镜头定位（纯函数，零 vscode 依赖）：供行号区执行镜头与单测共用。
 *
 * 行号口径：语句「代码首字符」所在行（跳过前导注释/空白）——
 * splitSql 的 startOffset 指向上一条语句的终止分号，不能直接换算行号；
 * 这里以语句代码首片段在全文中顺序搜索定位（游标推进，重复语句亦正确）。
 */
import { splitSql } from '../core/splitter';

export interface StatementLens { line: number; startOffset: number; text: string }

/** 语句文本中首个代码字符的相对下标（跳过前导空白与 -- 行注释 / 块注释） */
function codeStartIndex(stmtText: string): number {
  let i = 0;
  for (;;) {
    while (i < stmtText.length && /\s/.test(stmtText[i])) { i++; }
    if (stmtText.startsWith('--', i)) {
      const nl = stmtText.indexOf('\n', i);
      i = nl === -1 ? stmtText.length : nl + 1;
      continue;
    }
    if (stmtText.startsWith('/*', i)) {
      const end = stmtText.indexOf('*/', i);
      i = end === -1 ? stmtText.length : end + 2;
      continue;
    }
    return i;
  }
}

/** 语句镜头定位：注释/空段过滤；line 为代码首字符 0 基行号，startOffset 为其绝对偏移 */
export function computeStatementLenses(text: string): StatementLens[] {
  const stmts = splitSql(text)
    .filter((s) => s.text.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim().length > 0);
  const out: StatementLens[] = [];
  let cursor = 0;
  for (const s of stmts) {
    const rel = codeStartIndex(s.text);
    const probe = s.text.slice(rel, rel + 60);
    const abs = probe ? text.indexOf(probe, cursor) : -1;
    const start = abs >= 0 ? abs : Math.max(0, s.startOffset);
    if (abs >= 0) { cursor = abs + 1; }
    out.push({ line: text.slice(0, start).split('\n').length - 1, startOffset: start, text: s.text });
  }
  return out;
}
