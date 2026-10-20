/**
 * Oracle 实库集成测试：验证 OracleDriver（node-oracledb thin 模式）在真实 Oracle 上的行为，
 * 断言与 VS Code 集成套件（suite.ts）互补——本文件在专用测试账号中重建种子数据。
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
import { toGridRows } from '../../src/ui/resultsGridHtml';
import { HR_SEED, sysCreateUserSql, sysGrantsSql } from '../fixtures/oracleSeed';

// oracledb 6.x 未随包发布类型声明，与 src/driver/oracleDriver.ts 一致采用 require
// eslint-disable-next-line @typescript-eslint/no-var-requires
const oracledb: any = require('oracledb');

const CONN = process.env.SQLADMIN_ORA_CONN ?? '127.0.0.1:1521/FREEPDB1';
/** 测试专用账号：与用户手工测试用的 HR 隔离，避免 DROP USER 冲突（ORA-01940） */
const TEST_USER = process.env.SQLADMIN_ORA_TESTUSER ?? 'SQLADMIN_IT';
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
      await sys.execute(`DROP USER ${TEST_USER} CASCADE`);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/ORA-01918/.test(msg)) { throw e; } // 不存在则忽略
    }
    await sys.execute(sysCreateUserSql(TEST_USER, PASSWORD));
    await sys.execute(sysGrantsSql(TEST_USER));
    await sys.close();

    // 2) 测试账号：灌入标准 HR 种子数据
    const hr = await oracledb.getConnection({ user: TEST_USER, password: PASSWORD, connectString: CONN });
    for (const stmt of HR_SEED) {
      await hr.execute(stmt, {}, { autoCommit: true });
    }
    await hr.close();

    // 3) 被测驱动（走与插件完全相同的代码路径：thin 模式 + 连接串）
    driver = new OracleDriver(newConnectionConfig({
      name: 'IT-ORA', type: 'oracle', mode: 'connstring', connectString: CONN,
      username: TEST_USER, password: PASSWORD, savePassword: false,
    }));
    await driver.connect(PASSWORD);
  });

  after(async function () {
    // 保留 HR schema 便于人工排查；下次运行 before 会 DROP 重建
    await driver?.close();
  });

  it('ORA-01 连接：currentSchema=HR，testConnection 返回版本横幅', async () => {
    assert.ok(driver.isConnected());
    assert.strictEqual(driver.currentSchema, TEST_USER);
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

    const ch: RowChange = { kind: 'update', schema: TEST_USER, table: 'EMPLOYEES', rowId, changes: { SALARY: { old: oldSalary, new: 9999 } } };
    const { applied, errors } = await driver.applyChangeset([ch]);
    assert.deepStrictEqual({ applied, errors }, { applied: 1, errors: [] });
    await driver.commit();

    const q2 = await driver.execute('SELECT * FROM EMPLOYEES WHERE EMPLOYEE_ID = 206', {}, { maxRows: 10 });
    assert.strictEqual(q2.rows![0][7], 9999, 'COMMIT 后 SALARY=9999');
  });

  it('ORA-04 ROLLBACK 丢弃未提交更改（对应 TC-04）', async () => {
    const q = await driver.execute('SELECT * FROM EMPLOYEES WHERE EMPLOYEE_ID = 100', {}, { maxRows: 10 });
    const rowId = String(q.rows![0][0]);
    const ch: RowChange = { kind: 'update', schema: TEST_USER, table: 'EMPLOYEES', rowId, changes: { SALARY: { old: 24000, new: 1 } } };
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
      kind: 'insert', schema: TEST_USER, table: 'EMPLOYEES',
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
    const del: RowChange = { kind: 'delete', schema: TEST_USER, table: 'EMPLOYEES', rowId: String(q.rows![0][0]) };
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
    assert.ok(schemas.includes(TEST_USER), 'all_users 应包含 HR');
    const tables = await driver.listObjects(TEST_USER, 'TABLE');
    assert.ok(tables.some((t) => t.name === 'EMPLOYEES'), `表列表应含 EMPLOYEES: ${tables.map((t) => t.name).join(',')}`);
    assert.ok(tables.some((t) => t.name === 'DEPARTMENTS'));

    const { columns } = await driver.describeTable(TEST_USER, 'EMPLOYEES');
    assert.strictEqual(columns.length, 9);
    const empId = columns.find((c) => c.name === 'EMPLOYEE_ID')!;
    assert.strictEqual(empId.dataType, 'NUMBER(6,0)');
    assert.strictEqual(empId.isPrimaryKey, true);
    assert.strictEqual(columns.find((c) => c.name === 'SALARY')!.comment, '月薪');

    const ddl = await driver.getDdl({ schema: TEST_USER, type: 'TABLE', name: 'EMPLOYEES' });
    assert.ok(ddl.includes(`CREATE TABLE "${TEST_USER}"."EMPLOYEES"`), `DBMS_METADATA 输出异常：${ddl.slice(0, 120)}`);
  });

  it('ORA-09 代码对象浏览：视图/过程/序列 DDL', async () => {
    const views = await driver.listObjects(TEST_USER, 'VIEW');
    assert.ok(views.some((v) => v.name === 'EMP_DETAILS_VIEW'), '视图列表应含 EMP_DETAILS_VIEW');
    const viewDdl = await driver.getDdl({ schema: TEST_USER, type: 'VIEW', name: 'EMP_DETAILS_VIEW' });
    assert.ok(viewDdl.includes(`VIEW "${TEST_USER}"."EMP_DETAILS_VIEW"`), `视图 DDL 异常：${viewDdl.slice(0, 120)}`);
    const procs = await driver.listObjects(TEST_USER, 'PROCEDURE');
    assert.ok(procs.some((p) => p.name === 'SECURE_DML'));
    assert.ok(procs.some((p) => p.name === 'ADD_JOB_HISTORY'));

    const ddl = await driver.getDdl({ schema: TEST_USER, type: 'PROCEDURE', name: 'SECURE_DML' });
    assert.ok(ddl.includes('PROCEDURE') && ddl.includes('SECURE_DML'), `过程 DDL 异常：${ddl.slice(0, 120)}`);
    const seqDdl = await driver.getDdl({ schema: TEST_USER, type: 'SEQUENCE', name: 'SEQ_EMPLOYEES' });
    assert.ok(/START WITH\s+207/i.test(seqDdl), `序列 DDL 异常：${seqDdl.slice(0, 120)}`);
  });

  it('ORA-10 DBMS_OUTPUT 自动回收（F8）', async () => {
    const r = await driver.execute("BEGIN DBMS_OUTPUT.PUT_LINE('hello sqladmin'); END;", {}, {});
    assert.ok(!r.error, r.error);
    assert.ok((r.dbmsOutput ?? []).includes('hello sqladmin'), `应回收输出：${JSON.stringify(r.dbmsOutput)}`);
  });

  it('ORA-12 PL/SQL Developer 风格分组：包体/类型体/索引 列举与 DDL', async () => {
    const pkgBodies = await driver.listObjects(TEST_USER, 'PACKAGE BODY');
    assert.ok(pkgBodies.some((o) => o.name === 'EMP_PKG'), `包体列表应含 EMP_PKG: ${pkgBodies.map((o) => o.name).join(',')}`);
    const typeBodies = await driver.listObjects(TEST_USER, 'TYPE BODY');
    assert.ok(typeBodies.some((o) => o.name === 'T_ADDRESS'), '类型体列表应含 T_ADDRESS');
    const indexes = await driver.listObjects(TEST_USER, 'INDEX');
    assert.ok(indexes.some((o) => o.name === 'IX_EMPLOYEES_DEPT'), `索引列表应含 IX_EMPLOYEES_DEPT: ${indexes.map((o) => o.name).join(',')}`);

    const ddl = await driver.getDdl({ schema: TEST_USER, type: 'PACKAGE BODY', name: 'EMP_PKG' });
    assert.ok(ddl.includes('total_salary'), `包体 DDL 应含实现体：${ddl.slice(0, 120)}`);
    const tbDdl = await driver.getDdl({ schema: TEST_USER, type: 'TYPE BODY', name: 'T_ADDRESS' });
    assert.ok(tbDdl.includes('full_address'), `类型体 DDL 应含成员函数：${tbDdl.slice(0, 120)}`);
    const idxDdl = await driver.getDdl({ schema: TEST_USER, type: 'INDEX', name: 'IX_EMPLOYEES_DEPT' });
    assert.ok(new RegExp(`CREATE +INDEX +"${TEST_USER}"\."IX_EMPLOYEES_DEPT"`, 'i').test(idxDdl), `索引 DDL 异常：${idxDdl.slice(0, 120)}`);

    // 反向：无对象的类型返回空数组（不抛错）——树上显示（无）
    const mviews = await driver.listObjects(TEST_USER, 'MATERIALIZED VIEW');
    assert.deepStrictEqual(mviews, [], '无 MV 时应为空数组');
  });

  it('ORA-13 执行计划 + 编译错误行号定位（Explain/程序窗口 SQL 链路）', async () => {
    // 执行计划：EXPLAIN PLAN + DBMS_XPLAN.DISPLAY（两步均须关闭可编辑改写——TABLE()/视图无 ROWID）
    const e = await driver.execute('EXPLAIN PLAN FOR SELECT * FROM EMPLOYEES WHERE DEPARTMENT_ID = 90', {}, { preferEditable: false });
    assert.ok(!e.error, e.error);
    const plan = await driver.execute(
      "SELECT PLAN_TABLE_OUTPUT FROM TABLE(DBMS_XPLAN.DISPLAY(NULL, NULL, 'TYPICAL'))",
      {}, { preferEditable: false, maxRows: 1000 },
    );
    assert.ok(!plan.error, plan.error);
    const planText = (plan.rows ?? []).map((r) => String(r[0] ?? '')).join('\n');
    assert.ok(/SELECT STATEMENT|TABLE ACCESS/.test(planText), `应含执行计划内容：${planText.slice(0, 120)}`);

    // 程序窗口编译失败 → user_errors 提供行号/列号（诊断标红的数据源）
    const bad = await driver.execute(
      'CREATE OR REPLACE PROCEDURE BROKEN_PROC AS BEGIN SELECT 1 FROM DUAL; END;',
      {}, { preferEditable: false },
    );
    // 注意：CREATE OR REPLACE 带编译错误在 OCI 层可能不报错（对象创建为 INVALID）——判定必须看 USER_ERRORS
    const errs = await driver.execute(
      'SELECT name, type, line, position, SUBSTR(text, 1, 400) FROM user_errors ORDER BY sequence',
      {}, { preferEditable: false, maxRows: 200 },
    );
    assert.ok(!errs.error, errs.error);
    const broken = (errs.rows ?? []).find((r) => r[0] === 'BROKEN_PROC');
    assert.ok(broken, `user_errors 应含 BROKEN_PROC：${JSON.stringify(errs.rows)}`);
    assert.ok(Number(broken![2]) >= 1, '行号有效（诊断定位依据）');
    assert.ok(String(broken![4]).trim().length > 0, '错误消息非空');
    await driver.execute('DROP PROCEDURE BROKEN_PROC', {}, {});
  });

  it('ORA-11 错误映射：ORA-00942', async () => {
    const r = await driver.execute('SELECT * FROM NO_SUCH_TABLE', {}, { maxRows: 10 });
    assert.ok(r.error, '应返回错误');
    assert.ok(/ORA-00942/.test(r.error!), `错误码不符：${r.error}`);
  });

  it('ORA-14 无状态分页：OFFSET/FETCH 翻页拼接无重复无遗漏，ROWID 定位保留可编辑（对应 TC-23）', async () => {
    // 可编辑分页：驱动注入 ORDER BY "__ROWID__"（物理序稳定），跨页拼接应还原全表
    const pages: unknown[][] = [];
    let truncated = true;
    for (let off = 0; truncated; off += 4) {
      const r = await driver.execute('SELECT * FROM EMPLOYEES', {}, { page: { offset: off, limit: 4 } });
      assert.ok(!r.error, r.error);
      assert.strictEqual(r.editable!.table, 'EMPLOYEES', '分页下 ROWID 注入仍生效（可编辑）');
      assert.strictEqual(r.columns![0].name, '__ROWID__');
      pages.push(...(r.rows ?? []));
      truncated = !!r.truncated;
    }
    assert.strictEqual(pages.length, 14, 'HR.EMPLOYEES 全表 14 行');
    const rowIds = new Set(pages.map((r) => String(r[0])));
    assert.strictEqual(rowIds.size, 14, 'ROWID 跨页无重复');
  });

  it('ORA-15 分页 truncated 精确化：limit+1 判定消除"恰好取满"误报', async () => {
    // 14 行表：offset=10 恰好剩 4 行，limit=4 取满 → 无更多行，truncated 必须 false（旧 maxRows 逻辑会误报）
    const exact = await driver.execute('SELECT * FROM EMPLOYEES', {}, { page: { offset: 10, limit: 4 } });
    assert.ok(!exact.error, exact.error);
    assert.strictEqual(exact.rows!.length, 4);
    assert.strictEqual(exact.truncated, false, '恰好取满且无更多行 → 不截断');
    const more = await driver.execute('SELECT * FROM EMPLOYEES', {}, { page: { offset: 10, limit: 3 } });
    assert.strictEqual(more.rows!.length, 3);
    assert.strictEqual(more.truncated, true, '取不满 → 截断');
  });

  it('ORA-16 复杂 SQL 分页：子查询包装执行成功、列名保留、只读；用户 ORDER BY 保留', async () => {
    const join = await driver.execute(
      'SELECT e.LAST_NAME, d.DEPARTMENT_NAME FROM EMPLOYEES e JOIN DEPARTMENTS d ON e.DEPARTMENT_ID = d.DEPARTMENT_ID',
      {}, { page: { offset: 0, limit: 5 } },
    );
    assert.ok(!join.error, join.error);
    assert.deepStrictEqual(join.columns!.map((c) => c.name), ['LAST_NAME', 'DEPARTMENT_NAME'], '包装后列名保留');
    assert.strictEqual(join.rows!.length, 5);
    assert.strictEqual(join.editable, undefined, 'JOIN 结果只读');

    const agg = await driver.execute(
      'SELECT DEPARTMENT_ID, COUNT(*) CNT FROM EMPLOYEES GROUP BY DEPARTMENT_ID',
      {}, { page: { offset: 0, limit: 2 } },
    );
    assert.ok(!agg.error, agg.error);
    assert.strictEqual(agg.rows!.length, 2);

    // 用户已有 ORDER BY：不注入 ORDER BY "__ROWID__"，排序保留在 OFFSET 之前
    const ordered = await driver.execute(
      'SELECT LAST_NAME, SALARY FROM EMPLOYEES ORDER BY SALARY DESC', {}, { page: { offset: 0, limit: 1 } },
    );
    assert.ok(!ordered.error, ordered.error);
    assert.strictEqual(ordered.rows![0][1], 'King', 'ORDER BY SALARY DESC 首行 LAST_NAME=King（[0] 为 __ROWID__）');
    assert.strictEqual(ordered.rows![0][2], 24000, 'SALARY 列（__ROWID__ 注入后第 3 列）应为最高薪 24000');
    assert.strictEqual(ordered.rows!.length, 1);
  });

  it('ORA-17 11g 拦截：serverMajor<12 时 page 请求返回定向指引而非裸 ORA-00933', async () => {
    const d = driver as unknown as { serverMajor: number };
    const real = d.serverMajor;
    d.serverMajor = 11; // 测试 hack：模拟 thick 连 11g（探测值不可用真库复现）
    try {
      const r = await driver.execute('SELECT * FROM EMPLOYEES', {}, { page: { offset: 0, limit: 10 } });
      assert.ok(r.error, '应返回错误');
      assert.ok(/12c\+/.test(r.error!), `应含版本指引：${r.error}`);
      // 非 page 路径不受版本拦截影响
      const plain = await driver.execute('SELECT COUNT(*) FROM EMPLOYEES', {}, { maxRows: 10 });
      assert.ok(!plain.error, plain.error);
    } finally {
      d.serverMajor = real;
    }
  });

  /* ---------------- LOB（CLOB/BLOB）取回与导出 + 压力 ---------------- */

  /** 含 LOB 列的表（ORA-18..21 共用；幂等重建，ORA-21 用毕清理） */
  async function rebuildLobTable(): Promise<void> {
    const c = await oracledb.getConnection({ user: TEST_USER, password: PASSWORD, connectString: CONN });
    try {
      try { await c.execute('DROP TABLE IT_LOB_T'); } catch (e) { if (!/ORA-00942/.test(String((e as Error).message))) { throw e; } }
      await c.execute('CREATE TABLE IT_LOB_T (id NUMBER PRIMARY KEY, txt CLOB, pic BLOB)');
      await c.execute("INSERT INTO IT_LOB_T VALUES (1, :t, :p)", {
        t: 'x'.repeat(3000), p: Buffer.from([0xde, 0xad, 0xbe, 0xef]),
      }, { autoCommit: true });
      await c.execute('INSERT INTO IT_LOB_T VALUES (2, :t, :p)', { t: '短文本', p: Buffer.alloc(0) }, { autoCommit: true });
      await c.execute('INSERT INTO IT_LOB_T VALUES (3, :t, :p)', { t: null, p: Buffer.alloc(1024, 0xab) }, { autoCommit: true });
    } finally {
      await c.close();
    }
  }

  it('ORA-18 CLOB/BLOB 取回：fetchAsString/fetchAsBuffer 生效（webview 可序列化）+ 网格 hex/截断', async () => {
    await rebuildLobTable();
    const r = await driver.execute('SELECT * FROM IT_LOB_T ORDER BY ID', {}, { page: { offset: 0, limit: 10 } });
    assert.ok(!r.error, r.error);
    // 驱动层：CLOB 已是 string、BLOB 已是 Buffer（不再是 Lob 流对象）
    assert.strictEqual(typeof r.rows![0][2], 'string', 'CLOB → string');
    assert.strictEqual((r.rows![0][2] as string).length, 3000);
    assert.ok(Buffer.isBuffer(r.rows![0][3]), 'BLOB → Buffer');
    assert.strictEqual((r.rows![0][3] as Buffer).toString('hex').toUpperCase(), 'DEADBEEF');
    // 网格层（toGridRows，__ROWID__ 已过滤：cells = [ID, TXT, PIC]）：hex 预览 + 超长截断
    const cells = toGridRows(r, 0).rows;
    assert.ok(cells[0].cells[1].v.includes(`…(共 3000 字符)`));
    assert.strictEqual(cells[0].cells[1].v.length < 3000, true, 'CLOB 截断为预览长度');
    assert.strictEqual(cells[0].cells[2].v, 'DEADBEEF(BLOB 4 字节)');
    assert.ok(cells[2].cells[2].v.includes('BLOB 共 1024 字节'));
    assert.strictEqual(cells[2].cells[1].isNull, true, 'CLOB NULL 列');
  });

  it('ORA-19 executeStream 导出：含 LOB 表全量流式取回（CLOB string / BLOB Buffer）', async () => {
    let clobCount = 0; let blobCount = 0; let total = 0;
    const n = await driver.executeStream('SELECT * FROM IT_LOB_T ORDER BY ID', {}, 2, async (rows) => {
      for (const row of rows) {
        total++;
        // executeStream 不注入 __ROWID__：[ID, TXT, PIC]；NULL 也是合法取回（可序列化）
        if (row[1] === null || typeof row[1] === 'string') { clobCount++; }
        if (row[2] === null || Buffer.isBuffer(row[2])) { blobCount++; }
      }
    });
    assert.strictEqual(n, 3);
    assert.strictEqual(total, 3);
    assert.strictEqual(clobCount, 3, 'CLOB 全部为 string（可被导出 writer 处理）');
    assert.strictEqual(blobCount, 3, 'BLOB 全部为 Buffer（exportFlow 已转 hex）');
  });

  it('ORA-20 分页压力：5 万行表造数 + 深翻页（OFFSET 4.5 万）正确且每页耗时可接受', async () => {
    const c = await oracledb.getConnection({ user: TEST_USER, password: PASSWORD, connectString: CONN });
    try {
      try { await c.execute('DROP TABLE IT_BIG_T'); } catch (e) { if (!/ORA-00942/.test(String((e as Error).message))) { throw e; } }
      await c.execute('CREATE TABLE IT_BIG_T (id NUMBER PRIMARY KEY, pad VARCHAR2(100))');
      const t0 = Date.now();
      for (let base = 0; base < 50000; base += 10000) {
        const binds = Array.from({ length: 10000 }, (_, i) => [base + i + 1, `ROW-${String(base + i + 1).padStart(6, '0')}-${'x'.repeat(80)}`]);
        await c.executeMany('INSERT INTO IT_BIG_T VALUES (:1, :2)', binds);
      }
      await c.commit();
      console.log(`[ORA-20] 5 万行造数 ${Date.now() - t0}ms`);
    } finally {
      await c.close().catch(() => undefined);
    }
    try {
      for (const [offset, expectFirst] of [[0, 1], [15000, 15001], [45000, 45001]] as const) {
        const q0 = Date.now();
        const r = await driver.execute('SELECT ID, PAD FROM IT_BIG_T ORDER BY ID', {}, { page: { offset, limit: 5000 } });
        const dt = Date.now() - q0;
        console.log(`[ORA-20] offset=${offset} → ${r.rows!.length} 行 ${dt}ms`);
        assert.ok(!r.error, r.error);
        assert.strictEqual(r.rows!.length, 5000);
        // 简单单表 → ROWID 注入：[0]=__ROWID__, [1]=ID(number), [2]=PAD
        assert.strictEqual(r.rows![0][1], expectFirst, `深翻页首行 ID 应为 ${expectFirst}`);
        assert.strictEqual(r.rows![0][2], `ROW-${String(expectFirst).padStart(6, '0')}-${'x'.repeat(80)}`);
        assert.strictEqual(dt < 20000, true, `单页耗时异常：${dt}ms`);
      }
      // 末页取不满 → truncated=false（45500 起 5 万 - 45500 = 4500 行）
      const last = await driver.execute('SELECT ID, PAD FROM IT_BIG_T ORDER BY ID', {}, { page: { offset: 45500, limit: 5000 } });
      assert.strictEqual(last.rows!.length, 4500);
      assert.strictEqual(last.truncated, false);
    } finally {
      const c2 = await oracledb.getConnection({ user: TEST_USER, password: PASSWORD, connectString: CONN });
      await c2.execute('DROP TABLE IT_BIG_T');
      await c2.close();
    }
  });

  it('ORA-21 LOB 压力：500 行 × 8KB CLOB + 2KB BLOB 全量取回，内容正确且耗时可接受', async () => {
    const c = await oracledb.getConnection({ user: TEST_USER, password: PASSWORD, connectString: CONN });
    try {
      await c.execute('DELETE IT_LOB_T');
      const txt8k = 'A'.repeat(8192);
      const pic2k = Buffer.alloc(2048, 0x5a);
      const binds = Array.from({ length: 500 }, (_, i) => [100 + i, txt8k, pic2k]);
      await c.executeMany('INSERT INTO IT_LOB_T VALUES (:1, :2, :3)', binds);
      await c.commit();
    } finally {
      await c.close().catch(() => undefined);
    }
    try {
      const memBefore = Math.round(process.memoryUsage().heapUsed / 1048576);
      const t0 = Date.now();
      const r = await driver.execute('SELECT * FROM IT_LOB_T ORDER BY ID', {}, { maxRows: 1000 });
      const dt = Date.now() - t0;
      const memAfter = Math.round(process.memoryUsage().heapUsed / 1048576);
      console.log(`[ORA-21] 500 行 LOB（8KB CLOB + 2KB BLOB/行）取回 ${dt}ms，heap ${memBefore}→${memAfter}MB`);
      assert.ok(!r.error, r.error);
      assert.strictEqual(r.rows!.length, 500);
      assert.strictEqual((r.rows![0][2] as string).length, 8192, 'CLOB 全长取回（截断仅发生在显示层）');
      assert.ok(Buffer.isBuffer(r.rows![0][3]) && (r.rows![0][3] as Buffer).length === 2048);
      assert.strictEqual((r.rows![499][2] as string).length, 8192, '末行 CLOB 完整');
      assert.strictEqual(dt < 60000, true, `LOB 批量取回耗时异常：${dt}ms`);
    } finally {
      const c2 = await oracledb.getConnection({ user: TEST_USER, password: PASSWORD, connectString: CONN });
      await c2.execute('DROP TABLE IT_LOB_T');
      await c2.close();
    }
  });
});
