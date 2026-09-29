/**
 * Oracle 实库集成测试：验证 OracleDriver（node-oracledb thin 模式）在真实 Oracle 上的行为，
 * 断言与 Mock 集成套件（suite.ts）对齐——种子数据与 Mock HR 库一一对应。
 *
 * 门控：默认跳过；设置 SQLADMIN_ORA_ENABLED=1（或显式提供 SQLADMIN_ORA_CONN）后启用。
 * 运行：SQLADMIN_ORA_ENABLED=1 npm run test:oracle
 *
 * 可覆盖环境变量：
 *   SQLADMIN_ORA_CONN          连接串（默认 127.0.0.1:1521/FREEPDB1）
 *   SQLADMIN_ORA_PASSWORD      HR 用户密码（默认 SqlAdmin123，与容器 ORACLE_PWD 一致）
 *   SQLADMIN_ORA_SYS_PASSWORD  SYSTEM 密码（默认同 HR）
 *
 * 前置：本地 oracle-free 容器已就绪（见 README「本地 Oracle 测试环境」）：
 *   docker run -d --name oracle-free -p 1521:1521 -e ORACLE_PWD=SqlAdmin123 \
 *     -v oracle-free-data:/opt/oracle/oradata container-registry.oracle.com/database/free:23.5
 */
import * as assert from 'assert';
import { OracleDriver } from '../../src/driver/oracleDriver';
import { newConnectionConfig, RowChange } from '../../src/driver/types';
import { HR_SEED, sysCreateUserSql, SYS_GRANTS } from '../fixtures/oracleSeed';

// oracledb 6.x 未随包发布类型声明，与 src/driver/oracleDriver.ts 一致采用 require
// eslint-disable-next-line @typescript-eslint/no-var-requires
const oracledb: any = require('oracledb');

const CONN = process.env.SQLADMIN_ORA_CONN ?? '127.0.0.1:1521/FREEPDB1';
const PASSWORD = process.env.SQLADMIN_ORA_PASSWORD ?? 'SqlAdmin123';
const SYS_PASSWORD = process.env.SQLADMIN_ORA_SYS_PASSWORD ?? PASSWORD;
const ENABLED = process.env.SQLADMIN_ORA_ENABLED === '1' || process.env.SQLADMIN_ORA_CONN !== undefined;

(ENABLED ? describe : describe.skip)('SQLAdmin Oracle 实库集成（FREEPDB1 / HR）', function () {
  this.timeout(180000);
  let driver: OracleDriver;

  before(async function () {
    // 1) SYSTEM：重建 HR 用户（幂等）
    const sys = await oracledb.getConnection({ user: 'system', password: SYS_PASSWORD, connectString: CONN });
    try {
      await sys.execute('DROP USER HR CASCADE');
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/ORA-01918/.test(msg)) { throw e; } // 不存在则忽略
    }
    await sys.execute(sysCreateUserSql(PASSWORD));
    await sys.execute(SYS_GRANTS);
    await sys.close();

    // 2) HR：灌入与 Mock 对齐的种子数据
    const hr = await oracledb.getConnection({ user: 'HR', password: PASSWORD, connectString: CONN });
    for (const stmt of HR_SEED) {
      await hr.execute(stmt, {}, { autoCommit: true });
    }
    await hr.close();

    // 3) 被测驱动（走与插件完全相同的代码路径：thin 模式 + 连接串）
    driver = new OracleDriver(newConnectionConfig({
      name: 'IT-ORA', type: 'oracle', mode: 'connstring', connectString: CONN,
      username: 'HR', password: PASSWORD, savePassword: false,
    }));
    await driver.connect(PASSWORD);
  });

  after(async function () {
    // 保留 HR schema 便于人工排查；下次运行 before 会 DROP 重建
    await driver?.close();
  });

  it('ORA-01 连接：currentSchema=HR，testConnection 返回版本横幅', async () => {
    assert.ok(driver.isConnected());
    assert.strictEqual(driver.currentSchema, 'HR');
    const t = await driver.testConnection(PASSWORD);
    assert.ok(t.ok, t.detail);
    assert.ok(/Oracle/i.test(t.detail), `横幅应含 Oracle：${t.detail}`);
  });

  it('ORA-02 可编辑 SELECT：ROWID 注入投影（对应 TC-02）', async () => {
    const r = await driver.execute('SELECT * FROM EMPLOYEES WHERE DEPARTMENT_ID = 90', {}, { maxRows: 500 });
    assert.strictEqual(r.kind, 'SELECT');
    assert.ok(!r.error, r.error);
    assert.strictEqual(r.rows!.length, 3, '部门 90 应有 3 人');
    assert.strictEqual(r.editable!.table, 'EMPLOYEES');
    assert.strictEqual(r.columns![0].name, '__ROWID__');
    assert.strictEqual(r.columns!.length, 10, '__ROWID__ + 9 列');
    assert.strictEqual(typeof r.rows![0][0], 'string', '首列为 ROWID 字符串');
  });

  it('ORA-03 结果编辑 → applyChangeset → COMMIT 生效（对应 TC-03）', async () => {
    const q = await driver.execute('SELECT * FROM EMPLOYEES WHERE EMPLOYEE_ID = 206', {}, { maxRows: 10 });
    const rowId = String(q.rows![0][0]);
    const oldSalary = q.rows![0][7]; // __ROWID__ 之后的第 7 列 = SALARY（与 Mock 布局一致）
    assert.strictEqual(oldSalary, 8300);

    const ch: RowChange = { kind: 'update', schema: 'HR', table: 'EMPLOYEES', rowId, changes: { SALARY: { old: oldSalary, new: 9999 } } };
    const { applied, errors } = await driver.applyChangeset([ch]);
    assert.deepStrictEqual({ applied, errors }, { applied: 1, errors: [] });
    await driver.commit();

    const q2 = await driver.execute('SELECT * FROM EMPLOYEES WHERE EMPLOYEE_ID = 206', {}, { maxRows: 10 });
    assert.strictEqual(q2.rows![0][7], 9999, 'COMMIT 后 SALARY=9999');
  });

  it('ORA-04 ROLLBACK 丢弃未提交更改（对应 TC-04）', async () => {
    const q = await driver.execute('SELECT * FROM EMPLOYEES WHERE EMPLOYEE_ID = 100', {}, { maxRows: 10 });
    const rowId = String(q.rows![0][0]);
    const ch: RowChange = { kind: 'update', schema: 'HR', table: 'EMPLOYEES', rowId, changes: { SALARY: { old: 24000, new: 1 } } };
    await driver.applyChangeset([ch]);
    await driver.rollback();
    const q2 = await driver.execute('SELECT * FROM EMPLOYEES WHERE EMPLOYEE_ID = 100', {}, { maxRows: 10 });
    assert.strictEqual(q2.rows![0][7], 24000, '回滚后 SALARY 不变');
  });

  it('ORA-05 直接 DML：affectedRows 与回滚（对应 TC-10 片段）', async () => {
    const r = await driver.execute("UPDATE DEPARTMENTS SET DEPARTMENT_NAME = 'Adm-2' WHERE DEPARTMENT_ID = 10", {}, {});
    assert.strictEqual(r.kind, 'DML');
    assert.strictEqual(r.affectedRows, 1);
    await driver.rollback();
    const q = await driver.execute('SELECT * FROM DEPARTMENTS WHERE DEPARTMENT_ID = 10', {}, { maxRows: 10 });
    assert.strictEqual(q.rows![0][2], 'Administration', '回滚后名称还原');
  });

  it('ORA-06 变更集 INSERT → COMMIT → DELETE 往返', async () => {
    const ins: RowChange = {
      kind: 'insert', schema: 'HR', table: 'EMPLOYEES',
      values: {
        EMPLOYEE_ID: 207, FIRST_NAME: 'Test', LAST_NAME: 'User', EMAIL: 'TUSER',
        HIRE_DATE: new Date('2008-01-01T00:00:00Z'), JOB_ID: 'IT_PROG', SALARY: 5000, DEPARTMENT_ID: 60,
      },
    };
    const applied = await driver.applyChangeset([ins]);
    assert.deepStrictEqual(applied, { applied: 1, errors: [] });
    await driver.commit();

    let r = await driver.execute('SELECT COUNT(*) FROM EMPLOYEES WHERE EMPLOYEE_ID = 207', {}, { maxRows: 10 });
    assert.strictEqual(r.rows![0][0], 1, 'INSERT 提交后可查到');

    const q = await driver.execute('SELECT * FROM EMPLOYEES WHERE EMPLOYEE_ID = 207', {}, { maxRows: 10 });
    const del: RowChange = { kind: 'delete', schema: 'HR', table: 'EMPLOYEES', rowId: String(q.rows![0][0]) };
    await driver.applyChangeset([del]);
    await driver.commit();
    r = await driver.execute('SELECT COUNT(*) FROM EMPLOYEES WHERE EMPLOYEE_ID = 207', {}, { maxRows: 10 });
    assert.strictEqual(r.rows![0][0], 0, 'DELETE 提交后删除');
  });

  it('ORA-07 executeStream：流式导出 14 行、无 ROWID 注入（对应 TC-07）', async () => {
    let width = -1;
    const n = await driver.executeStream('SELECT * FROM EMPLOYEES', {}, 5, async (rows) => {
      if (width < 0) { width = rows[0].length; }
    });
    assert.strictEqual(n, 14);
    assert.strictEqual(width, 9, '流式导出不注入 __ROWID__，保持 9 列');
  });

  it('ORA-08 元数据：schema/对象/列描述/表 DDL（对应 TC-08）', async () => {
    const schemas = await driver.listSchemas();
    assert.ok(schemas.includes('HR'), 'all_users 应包含 HR');
    const tables = await driver.listObjects('HR', 'TABLE');
    assert.ok(tables.some((t) => t.name === 'EMPLOYEES'), `表列表应含 EMPLOYEES: ${tables.map((t) => t.name).join(',')}`);
    assert.ok(tables.some((t) => t.name === 'DEPARTMENTS'));

    const { columns } = await driver.describeTable('HR', 'EMPLOYEES');
    assert.strictEqual(columns.length, 9);
    const empId = columns.find((c) => c.name === 'EMPLOYEE_ID')!;
    assert.strictEqual(empId.dataType, 'NUMBER(6,0)');
    assert.strictEqual(empId.isPrimaryKey, true);
    assert.strictEqual(columns.find((c) => c.name === 'SALARY')!.comment, '月薪');

    const ddl = await driver.getDdl({ schema: 'HR', type: 'TABLE', name: 'EMPLOYEES' });
    assert.ok(ddl.includes('CREATE TABLE "HR"."EMPLOYEES"'), `DBMS_METADATA 输出异常：${ddl.slice(0, 120)}`);
  });

  it('ORA-09 代码对象浏览：视图/过程/序列 DDL', async () => {
    const views = await driver.listObjects('HR', 'VIEW');
    assert.ok(views.some((v) => v.name === 'EMP_DETAILS_VIEW'), '视图列表应含 EMP_DETAILS_VIEW');
    const viewDdl = await driver.getDdl({ schema: 'HR', type: 'VIEW', name: 'EMP_DETAILS_VIEW' });
    assert.ok(/CREATE (OR REPLACE )?(FORCE )?(EDITIONABLE )?VIEW "HR"\."EMP_DETAILS_VIEW"/i.test(viewDdl), `视图 DDL 异常：${viewDdl.slice(0, 120)}`);
    const procs = await driver.listObjects('HR', 'PROCEDURE');
    assert.ok(procs.some((p) => p.name === 'SECURE_DML'));
    assert.ok(procs.some((p) => p.name === 'ADD_JOB_HISTORY'));

    const ddl = await driver.getDdl({ schema: 'HR', type: 'PROCEDURE', name: 'SECURE_DML' });
    assert.ok(ddl.includes('PROCEDURE') && ddl.includes('SECURE_DML'), `过程 DDL 异常：${ddl.slice(0, 120)}`);
    const seqDdl = await driver.getDdl({ schema: 'HR', type: 'SEQUENCE', name: 'SEQ_EMPLOYEES' });
    assert.ok(/START WITH\s+207/i.test(seqDdl), `序列 DDL 异常：${seqDdl.slice(0, 120)}`);
  });

  it('ORA-10 DBMS_OUTPUT 自动回收（F8）', async () => {
    const r = await driver.execute("BEGIN DBMS_OUTPUT.PUT_LINE('hello sqladmin'); END;", {}, {});
    assert.ok(!r.error, r.error);
    assert.ok((r.dbmsOutput ?? []).includes('hello sqladmin'), `应回收输出：${JSON.stringify(r.dbmsOutput)}`);
  });

  it('ORA-11 错误映射：ORA-00942', async () => {
    const r = await driver.execute('SELECT * FROM NO_SUCH_TABLE', {}, { maxRows: 10 });
    assert.ok(r.error, '应返回错误');
    assert.ok(/ORA-00942/.test(r.error!), `错误码不符：${r.error}`);
  });
});
