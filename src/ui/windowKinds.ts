/**
 * 窗口类型体系（PL/SQL Developer 风格）：SQL 窗口 / Test 窗口 / 执行计划窗口 / 程序窗口。
 * 纯函数、零 vscode 依赖——由 extension.ts 的命令创建窗口时注册内存映射，
 * 磁盘文件按后缀推断（PL/SQL Developer 惯例：程序对象后缀 → 程序窗口语义，运行=编译）。
 */

export type WindowKind = 'sql' | 'test' | 'explain' | 'program';

/** PL/SQL Developer 程序窗口后缀：过程/函数/包说明/包体/触发器/类型/类型体/视图/序列等 */
export const PROGRAM_EXTENSIONS: readonly string[] = [
  '.prc', '.fnc', '.pkh', '.pkb', '.trg', '.typ', '.tyb', '.tps', '.tpb', '.vw', '.seq', '.spb', '.sps',
];

/** 所有应识别为 SQLAdmin SQL 的文件后缀（package.json languages.extensions 同步维护） */
export const SQL_FILE_EXTENSIONS: readonly string[] = ['.sql', ...PROGRAM_EXTENSIONS];

/** 由窗口类型推断执行语义（runStatement/runScript 分派依据） */
export function windowKindForUri(uri: string, registered?: ReadonlyMap<string, WindowKind>): WindowKind {
  const reg = registered?.get(uri);
  if (reg) { return reg; }
  const lower = uri.toLowerCase();
  const ext = lower.slice(lower.lastIndexOf('.'));
  if (PROGRAM_EXTENSIONS.includes(ext)) { return 'program'; }
  return 'sql';
}

/** 各窗口新建时的模板内容（首行标记亦作为注册表丢失时的兜底识别） */
export const WINDOW_TEMPLATES: Record<WindowKind, string> = {
  sql: '-- SQLAdmin SQL 窗口 · Ctrl+Enter 执行当前语句 / Ctrl+Shift+Enter 执行脚本\nSELECT * FROM EMPLOYEES;\n',
  test: `-- SQLAdmin Test 窗口 · 整块执行 PL/SQL（Ctrl+Enter）：支持 :绑定变量（执行时询问），DBMS_OUTPUT 自动回收
-- 断点/单步调试属 M4 路线图；当前为「运行」语义
DECLARE
  v_count NUMBER;
BEGIN
  SELECT COUNT(*) INTO v_count FROM EMPLOYEES;
  DBMS_OUTPUT.PUT_LINE('EMPLOYEES 行数: ' || v_count);
END;
`,
  explain: `-- SQLAdmin 执行计划窗口 · Ctrl+Enter 对当前语句生成执行计划（EXPLAIN PLAN + DBMS_XPLAN）
SELECT * FROM EMPLOYEES WHERE DEPARTMENT_ID = 90;
`,
  program: `-- SQLAdmin 程序窗口 · Ctrl+Enter 编译整个文件（CREATE OR REPLACE ...）
-- 编译错误将按 USER_ERRORS 的行号/列号标红到编辑器
CREATE OR REPLACE PROCEDURE MY_PROC (p_dept IN NUMBER) AS
  v_count NUMBER;
BEGIN
  SELECT COUNT(*) INTO v_count FROM EMPLOYEES WHERE DEPARTMENT_ID = p_dept;
  DBMS_OUTPUT.PUT_LINE('count=' || v_count);
END MY_PROC;
`,
};
