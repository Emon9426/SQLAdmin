/** Command 窗口 SQL*Plus 命令解析测试（DESC/EXEC 翻译 + DESC 输出格式） */
import * as assert from 'assert';
import { splitCommandBuffer, describeTableText } from '../../src/core/sqlplus';
import { ColumnMeta } from '../../src/driver/types';

describe('sqlplus · Command 窗口命令解析', () => {
  it('DESC 各写法解析：desc/describe、带/不带 owner', () => {
    const cmds = splitCommandBuffer('DESC EMPLOYEES;\ndescribe HR.DEPARTMENTS\nDESCRIBE JOBS');
    assert.deepStrictEqual(cmds, [
      { kind: 'describe', object: 'EMPLOYEES' },
      { kind: 'describe', owner: 'HR', object: 'DEPARTMENTS' },
      { kind: 'describe', object: 'JOBS' },
    ]);
  });

  it('EXEC 包装：EXEC/EXECUTE 语句去分号后翻译为 PL/SQL 块', () => {
    const cmds = splitCommandBuffer('EXEC DBMS_OUTPUT.PUT_LINE(\'hi\');\nexecute pkg.proc(1)');
    assert.deepStrictEqual(cmds, [
      { kind: 'exec', stmt: "DBMS_OUTPUT.PUT_LINE('hi')" },
      { kind: 'exec', stmt: 'pkg.proc(1)' },
    ]);
  });

  it('普通 SQL 原样保留（含 PL/SQL 块整体，结尾分号由切分器剥离）', () => {
    const cmds = splitCommandBuffer('SELECT * FROM EMPLOYEES;\nBEGIN NULL; END;');
    assert.deepStrictEqual(cmds, [
      { kind: 'sql', sql: 'SELECT * FROM EMPLOYEES' },
      { kind: 'sql', sql: 'BEGIN NULL; END' },
    ]);
  });

  it('注释/空语句跳过；混合缓冲顺序保持', () => {
    const cmds = splitCommandBuffer('-- 注释\n\nDESC REGIONS\n-- 另一段\nSELECT 1 FROM DUAL;');
    assert.deepStrictEqual(cmds.map((c) => c.kind), ['describe', 'sql']);
  });

  it('describeTableText：SQL*Plus 风格三列表（名称/是否为空/类型）', () => {
    const cols: ColumnMeta[] = [
      { name: 'EMPLOYEE_ID', dataType: 'NUMBER(6,0)', nullable: false, isPrimaryKey: true },
      { name: 'LAST_NAME', dataType: 'VARCHAR2(25)', nullable: false },
      { name: 'SALARY', dataType: 'NUMBER(8,2)', nullable: true },
    ];
    const text = describeTableText('HR.EMPLOYEES', cols);
    assert.ok(text.includes('DESC HR.EMPLOYEES'));
    assert.ok(text.includes('EMPLOYEE_ID'));
    assert.ok(text.includes('NOT NULL'));
    assert.ok(text.includes('VARCHAR2(25)'));
    assert.ok(text.includes('NUMBER(8,2)'));
    const lines = text.split('\n');
    assert.strictEqual(lines.length, 6, 'DESC 行 + 表头 + 分隔线 + 3 列 = 6 行');
  });
});
