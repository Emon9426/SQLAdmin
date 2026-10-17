/**
 * Command 窗口（SQL*Plus 风格）命令解析：纯函数、零 vscode 依赖。
 * DESC/EXEC 为行导向命令（换行即结束、分号可选）；其余行累积后复用
 * splitSql（分号切分 + PL/SQL 块感知）按普通 SQL 执行。
 */
import { splitSql } from './splitter';
import { ColumnMeta } from '../driver/types';

export type CommandStmt =
  | { kind: 'describe'; owner?: string; object: string }
  | { kind: 'exec'; stmt: string }
  | { kind: 'sql'; sql: string };

/** 解析 Command 窗口缓冲：DESC[RIBE] / EXEC[UTE] 单行命令识别，其余按 SQL 语句切分 */
export function splitCommandBuffer(text: string): CommandStmt[] {
  const out: CommandStmt[] = [];
  const sqlLines: string[] = [];
  const flushSql = () => {
    if (!sqlLines.length) { return; }
    for (const s of splitSql(sqlLines.join('\n'))) {
      const bare = s.text
        .replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim();
      if (bare) { out.push({ kind: 'sql', sql: s.text }); } // 纯注释片段跳过
    }
    sqlLines.length = 0;
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const d = line.match(/^desc(ribe)?\s+([A-Za-z_][\w$#]*(?:\.[A-Za-z_][\w$#]*)?)\s*;?$/i);
    if (d) {
      flushSql();
      const parts = d[2].split('.');
      out.push(parts.length === 2
        ? { kind: 'describe', owner: parts[0], object: parts[1] }
        : { kind: 'describe', object: parts[0] });
      continue;
    }
    const x = line.match(/^exec(ute)?\s+(.+?)\s*;?$/i);
    if (x) {
      flushSql();
      out.push({ kind: 'exec', stmt: x[2].trim() });
      continue;
    }
    sqlLines.push(raw);
  }
  flushSql();
  return out;
}

/** SQL*Plus DESC 输出风格：名称 / 是否为空? / 类型 三列表 */
export function describeTableText(target: string, columns: ColumnMeta[]): string {
  const nameW = Math.max(...columns.map((c) => c.name.length), 8);
  const typeW = Math.max(...columns.map((c) => c.dataType.length), 6);
  const head = `${'名称'.padEnd(nameW)}  是否为空?  类型`.padEnd(nameW + typeW + 12);
  const sep = '-'.repeat(nameW + 2 + 10 + 2 + typeW);
  const rows = columns.map((c) =>
    `${c.name.padEnd(nameW)}  ${c.nullable ? '         ' : 'NOT NULL '}  ${c.dataType}`,
  );
  return [`DESC ${target}`, head, sep, ...rows].join('\n');
}
