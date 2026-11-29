/**
 * 窗口类型体系（PL/SQL Developer 风格四窗口）单元测试：
 * 后缀推断、注册表优先级、模板完整性。
 */
import * as assert from 'assert';
import { windowKindForUri, WINDOW_TEMPLATES, PROGRAM_EXTENSIONS, SQL_FILE_EXTENSIONS, WindowKind, NEW_WINDOW_OPTIONS } from '../../src/ui/windowKinds';

describe('windowKinds · 窗口类型体系', () => {
  it('PL/SQL Developer 程序后缀 → 程序窗口（编译语义）', () => {
    for (const ext of ['.prc', '.fnc', '.pkh', '.pkb', '.trg', '.typ', '.tyb', '.vw']) {
      assert.strictEqual(windowKindForUri(`file:///d/ws/MY_OBJ${ext}`), 'program', `${ext} 应为程序窗口`);
    }
  });

  it('.sql 与未知后缀 → SQL 窗口（默认执行语义）；大小写不敏感', () => {
    assert.strictEqual(windowKindForUri('file:///d/ws/query.sql'), 'sql');
    assert.strictEqual(windowKindForUri('file:///d/ws/README.MD'), 'sql');
    assert.strictEqual(windowKindForUri('file:///d/ws/noext'), 'sql');
    assert.strictEqual(windowKindForUri('file:///d/ws/SPEC.PKB'), 'program', '大写后缀同样识别');
  });

  it('注册表（命令创建的窗口）优先于后缀推断', () => {
    const reg = new Map<string, WindowKind>([['untitled:Untitled-5', 'test']]);
    assert.strictEqual(windowKindForUri('untitled:Untitled-5', reg), 'test');
    assert.strictEqual(windowKindForUri('file:///d/ws/a.sql', reg), 'sql', '未注册回落后缀');
    assert.strictEqual(windowKindForUri('file:///d/ws/a.sql'), 'sql', '无注册表亦回落');
  });

  it('六类窗口模板齐备且含各自语义标记', () => {
    assert.ok(WINDOW_TEMPLATES.sql.includes('Ctrl+Enter'));
    assert.ok(WINDOW_TEMPLATES.test.includes('DBMS_OUTPUT'), 'Test 模板应演示 DBMS_OUTPUT');
    assert.ok(WINDOW_TEMPLATES.test.includes('DECLARE'), 'Test 模板应为 PL/SQL 块');
    assert.ok(WINDOW_TEMPLATES.debug.includes('调试'), 'Debug 模板应说明调试语义（M4 路线图）');
    assert.ok(WINDOW_TEMPLATES.debug.includes('DECLARE'), 'Debug 模板应为 PL/SQL 块');
    assert.ok(WINDOW_TEMPLATES.command.includes('DESC'), 'Command 模板应演示 SQL*Plus 命令');
    assert.ok(WINDOW_TEMPLATES.explain.includes('执行计划'), '执行计划模板应有说明');
    assert.ok(WINDOW_TEMPLATES.program.includes('CREATE OR REPLACE'), '程序模板应为编译单元');
    assert.ok(WINDOW_TEMPLATES.program.includes('USER_ERRORS'), '程序模板应说明错误定位');
  });

  it('NEW_WINDOW_OPTIONS：六类窗口按 PL/SQL Developer 顺序排列', () => {
    assert.deepStrictEqual(
      NEW_WINDOW_OPTIONS.map((o) => o.kind),
      ['sql', 'test', 'debug', 'command', 'explain', 'program'],
    );
    for (const o of NEW_WINDOW_OPTIONS) { assert.ok(o.label.includes('窗口')); }
  });

  it('SQL_FILE_EXTENSIONS 覆盖 .sql + 全部程序后缀且无重复', () => {
    assert.ok(SQL_FILE_EXTENSIONS.includes('.sql'));
    for (const e of PROGRAM_EXTENSIONS) { assert.ok(SQL_FILE_EXTENSIONS.includes(e), `缺 ${e}`); }
    assert.strictEqual(new Set(SQL_FILE_EXTENSIONS).size, SQL_FILE_EXTENSIONS.length);
  });
});
