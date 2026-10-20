/** 无状态分页 SQL 改写（buildPagedSql，F2-04 大表分批取数）单元测试 */
import * as assert from 'assert';
import { buildPagedSql } from '../../src/driver/oracleDriver';

describe('paging · 分页改写（纯函数）', () => {
  it('简单单表：注入 __ROWID__ + ORDER BY "__ROWID__" + OFFSET/FETCH，editable 带定位', () => {
    const r = buildPagedSql('SELECT * FROM HR.EMPLOYEES', 'HR', 500, 500);
    assert.strictEqual(
      r.sql,
      'SELECT sqladmin_t.ROWID AS "__ROWID__", sqladmin_t.* FROM HR.EMPLOYEES sqladmin_t ORDER BY "__ROWID__"'
      + ' OFFSET :sqladmin_off ROWS FETCH NEXT :sqladmin_lim ROWS ONLY',
    );
    assert.deepStrictEqual(r.binds, { sqladmin_off: 500, sqladmin_lim: 500 });
    assert.deepStrictEqual(r.editable, { schema: 'HR', table: 'EMPLOYEES', rowIdColumn: '__ROWID__' });
  });

  it('带 WHERE 的简单查询：WHERE 保留在排序之前', () => {
    const r = buildPagedSql('SELECT * FROM EMPLOYEES WHERE DEPARTMENT_ID = :dep', 'HR', 0, 200);
    assert.ok(r.sql.includes('WHERE DEPARTMENT_ID = :dep'));
    assert.ok(r.sql.indexOf('WHERE DEPARTMENT_ID = :dep') < r.sql.indexOf('ORDER BY "__ROWID__"'));
    assert.ok(r.sql.endsWith('OFFSET :sqladmin_off ROWS FETCH NEXT :sqladmin_lim ROWS ONLY'));
    assert.strictEqual(r.editable?.table, 'EMPLOYEES');
    // 用户 binds 由驱动层合并，改写函数只产出分页 binds
    assert.deepStrictEqual(Object.keys(r.binds), ['sqladmin_off', 'sqladmin_lim']);
  });

  it('已有顶层 ORDER BY：保留原排序，不追加 ORDER BY "__ROWID__"，ROWID 注入仍生效', () => {
    const r = buildPagedSql('SELECT LAST_NAME FROM EMPLOYEES e ORDER BY SALARY DESC', 'HR', 100, 50);
    assert.ok(r.sql.includes('ORDER BY SALARY DESC OFFSET'));
    assert.ok(!r.sql.includes('ORDER BY "__ROWID__"'));
    assert.ok(r.sql.startsWith('SELECT e.ROWID AS "__ROWID__", LAST_NAME FROM EMPLOYEES e'));
    assert.deepStrictEqual(r.binds, { sqladmin_off: 100, sqladmin_lim: 50 });
  });

  it('复杂 SQL（JOIN/聚合）：子查询包装、无 ROWID、不可编辑', () => {
    const join = buildPagedSql(
      'SELECT e.LAST_NAME, d.DEPARTMENT_NAME FROM EMPLOYEES e JOIN DEPARTMENTS d ON e.DEPARTMENT_ID = d.DEPARTMENT_ID',
      'HR', 0, 500,
    );
    assert.ok(join.sql.startsWith('SELECT * FROM (SELECT e.LAST_NAME, d.DEPARTMENT_NAME FROM'));
    assert.ok(join.sql.includes(') sqladmin_page OFFSET :sqladmin_off ROWS FETCH NEXT :sqladmin_lim ROWS ONLY'));
    assert.strictEqual(join.editable, undefined);

    const agg = buildPagedSql('SELECT COUNT(*) FROM EMPLOYEES', 'HR', 0, 10);
    assert.ok(agg.sql.startsWith('SELECT * FROM (SELECT COUNT(*) FROM EMPLOYEES) sqladmin_page'));
    assert.strictEqual(agg.editable, undefined);
  });

  it('preferEditable=false：简单表也走子查询包装（无 ROWID 注入）', () => {
    const r = buildPagedSql('SELECT * FROM EMPLOYEES', 'HR', 0, 100, false);
    assert.ok(r.sql.startsWith('SELECT * FROM (SELECT * FROM EMPLOYEES) sqladmin_page'));
    assert.strictEqual(r.editable, undefined);
  });

  it('尾部分号被剥离，不破坏 OFFSET 追加', () => {
    const r = buildPagedSql('SELECT * FROM EMPLOYEES;', 'HR', 0, 100);
    assert.ok(!r.sql.includes(';'));
    assert.ok(r.sql.endsWith('ROWS ONLY'));
  });
});
