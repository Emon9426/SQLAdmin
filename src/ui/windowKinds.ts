/**
 * 窗口类型体系（PL/SQL Developer 风格）：SQL / Test / Debug / Command / 执行计划 / 程序 六类窗口。
 * 纯函数、零 vscode 依赖——由 extension.ts 的命令创建窗口时注册内存映射，
 * 磁盘文件按后缀推断（PL/SQL Developer 惯例：程序对象后缀 → 程序窗口语义，运行=编译）。
 */

export type WindowKind = 'sql' | 'test' | 'debug' | 'command' | 'explain' | 'program';

/** 新建窗口入口的选项顺序与标签（侧栏「新建窗口」下拉，PL/SQL Developer 六类） */
export const NEW_WINDOW_OPTIONS: ReadonlyArray<{ kind: WindowKind; label: string }> = [
  { kind: 'sql', label: 'SQL 窗口' },
  { kind: 'test', label: 'Test 窗口' },
  { kind: 'debug', label: 'Debug 窗口' },
  { kind: 'command', label: 'Command 窗口' },
  { kind: 'explain', label: '执行计划窗口' },
  { kind: 'program', label: '程序窗口' },
];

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
  sql: `-- SQLAdmin SQL 窗口 · Ctrl+Enter 执行当前语句 / Ctrl+Shift+Enter 执行脚本；有选区时仅执行选中代码
-- 行号区「▶ 执行」可点击执行单条语句；结果显示在窗口下方分栏
SELECT * FROM EMPLOYEES;
`,
  test: `-- SQLAdmin Test 窗口 · 执行 PL/SQL 块（Ctrl+Enter）：支持 :绑定变量（执行时询问），DBMS_OUTPUT 自动回收
-- 有选区时仅执行选中的代码块；断点/单步调试属 M4 路线图，当前为「运行」语义
DECLARE
  v_count NUMBER;
BEGIN
  SELECT COUNT(*) INTO v_count FROM EMPLOYEES;
  DBMS_OUTPUT.PUT_LINE('EMPLOYEES 行数: ' || v_count);
END;
`,
  debug: `-- SQLAdmin Debug 窗口 · 调用要调试的存储过程/函数（支持 :绑定变量，DBMS_OUTPUT 自动回收）
-- 有选区时仅执行选中的代码块；断点/单步调试属 M4 路线图：当前为「运行」语义
DECLARE
  v_result NUMBER;
BEGIN
  v_result := 1 + 1; -- 替换为要调试的过程/函数调用
  DBMS_OUTPUT.PUT_LINE('result = ' || v_result);
END;
`,
  command: `-- SQLAdmin Command 窗口 · SQL*Plus 风格：Ctrl+Enter / 「执行」按钮运行整个缓冲（有选区时仅执行选中部分）
-- 支持命令：DESC[RIBE] <[模式.]表>、EXEC[UTE] <语句>；其余语句按顺序执行
DESC EMPLOYEES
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
