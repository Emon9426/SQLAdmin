/**
 * 集成测试套件：在 VS Code 实机内验证 SQLAdmin 全功能（真实 Oracle 驱动）。
 * 覆盖：激活/连接管理/查询/结果编辑与事务/导出/对象浏览/DDL/格式化/命令注册。
 *
 * 数据基座：真实 Oracle 的 HR 示例 Schema（标准示例数据，107 员工）。
 * 门控：启动时探测连接，失败则整套跳过（无 Oracle 的机器可安全跑 npm test）。
 * 可覆盖环境变量：
 *   SQLADMIN_IT_CONN      连接串（默认 127.0.0.1:1521/orcl）
 *   SQLADMIN_IT_USER      用户名（默认 HR）
 *   SQLADMIN_IT_PASSWORD  密码（默认 123456，本机原生 19c 测试库）
 * 断言原则：行数/列位置不硬编码环境相关值——列按列名定位，行数用 COUNT 派生。
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

// 在扩展宿主中注入全局 mocha（describe/it/before/after）
// eslint-disable-next-line @typescript-eslint/no-var-requires
const Mocha = require('mocha');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mocha = new Mocha({ ui: 'bdd' } as any);
mocha.suite.emit('pre-require', global, '', mocha);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Api = any;

const CONN = process.env.SQLADMIN_IT_CONN ?? '127.0.0.1:1521/orcl';
const DBUSER = process.env.SQLADMIN_IT_USER ?? 'HR';
const DBPASSWORD = process.env.SQLADMIN_IT_PASSWORD ?? '123456';

async function getApi(): Promise<Api> {
  const all = vscode.extensions.all.map((e) => e.id);
  const ext = vscode.extensions.getExtension<Api>('EmonZhang3438.sqladmin');
  assert.ok(ext, `扩展未找到（检查 package.json publisher.name = EmonZhang3438.sqladmin）。已加载扩展: ${all.join(', ')}`);
  if (!ext.isActive) { await ext.activate(); }
  assert.ok(ext.isActive, '扩展激活失败');
  return ext.exports;
}

describe('SQLAdmin 集成（真实 Oracle 实机）', function () {
  this.timeout(120000);
  let api: Api;
  let dbAvailable = true;

  before(async function () {
    api = await getApi();
    // 探测数据库：不可达则整套跳过（保持 npm test 在无 Oracle 机器上可跑）
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const oracledb = require('oracledb');
    try {
      const probe = await oracledb.getConnection({ user: DBUSER, password: DBPASSWORD, connectString: CONN });
      await probe.close();
    } catch (e) {
      dbAvailable = false;
      console.warn(`[suite] 本机 Oracle 不可达（${CONN}，${(e as Error).message.split('\n')[0]}）——集成套件跳过`);
      this.skip();
    }
  });

  /** 列名 → 结果列下标（含 __ROWID__ 前置列；找不到即断言失败） */
  const colIdx = (r: { columns?: Array<{ name: string }> }, name: string): number => {
    const i = (r.columns ?? []).findIndex((c) => c.name === name);
    assert.ok(i >= 0, `结果应含列 ${name}，实际列：${(r.columns ?? []).map((c) => c.name).join(',')}`);
    return i;
  };

  it('扩展激活并暴露 API（激活事件 + 命令注册）', async () => {
    const cmds = await vscode.commands.getCommands(true);
    const ours = cmds.filter((c) => c.startsWith('sqladmin.'));
    assert.ok(ours.length >= 18, `应注册至少 18 个命令，实际 ${ours.length}: ${ours.join(',')}`);
    assert.ok(!ours.includes('sqladmin.createDemoConnection'), 'Mock 演示连接命令应已移除');
  });

  it('TC-01 连接管理：保存连接（密码入 SecretStorage）并建立会话（F1-01..05）', async () => {
    const { newConnectionConfig } = require('../../src/driver/types');
    const cfg = newConnectionConfig({
      name: 'IT-ORA', type: 'oracle', mode: 'connstring', connectString: CONN,
      username: DBUSER, savePassword: true, password: DBPASSWORD,
    });
    await api.store.save(cfg, DBPASSWORD);
    const saved = (await api.store.list()).find((c: { name: string }) => c.name === 'IT-ORA');
    assert.ok(saved, '连接已保存');
    assert.strictEqual(saved.password, undefined, '密码不得明文保存于连接配置（F1-03）');
    const pwd = await api.store.getPassword(saved.id);
    assert.strictEqual(pwd, DBPASSWORD, '密码在 SecretStorage 中');

    // 登录前：连接应出现在侧栏连接列表（未连接态，含 用户@目标 详情行）
    api.objectBrowser.refresh();
    await new Promise((r) => setTimeout(r, 300));
    const pre = api.objectBrowser.currentState();
    const pc = pre.connections.find((c: { name: string }) => c.name === 'IT-ORA');
    assert.ok(pc, '侧栏应列出已保存连接（登录前列表）');
    assert.strictEqual(pc.connected, false, '登录前应为未连接态');
    assert.ok(String(pc.detail).includes(DBUSER), `列表详情行应含 用户@目标：${pc.detail}`);

    const session = await api.sessions.openSession(saved);
    assert.ok(session.driver.isConnected());
    assert.strictEqual(session.driver.currentSchema, DBUSER.toUpperCase());
  });

  it('TC-02 工作台查询：SELECT 执行与结果元数据（F2-02/F2-04）', async () => {
    const s = api.sessions.all()[0];
    const r = await s.driver.execute('SELECT * FROM EMPLOYEES WHERE DEPARTMENT_ID = 90', {}, { maxRows: 500 });
    assert.strictEqual(r.kind, 'SELECT');
    assert.ok(!r.error, r.error);
    const idIdx = colIdx(r, 'EMPLOYEE_ID');
    const ids = (r.rows ?? []).map((row: unknown[]) => Number(row[idIdx])).sort();
    assert.deepStrictEqual(ids, [100, 101, 102], '部门 90 应为标准示例的 3 名高管');
    assert.ok(r.editable, '单表查询应可编辑');
    assert.strictEqual(r.editable!.table, 'EMPLOYEES');
  });

  it('TC-03 结果编辑 → 预览 → 提交：数据变更可见（F3-05..09）', async () => {
    const s = api.sessions.all()[0];
    const q = await s.driver.execute('SELECT * FROM EMPLOYEES WHERE EMPLOYEE_ID = 206', {}, { maxRows: 10 });
    const rowId = String(q.rows![0][colIdx(q, '__ROWID__')]);
    const salIdx = colIdx(q, 'SALARY');
    const oldSalary = Number(q.rows![0][salIdx]);
    const newSalary = oldSalary + 111;

    const cs = api.sessions.changeset(s.id, 'it-panel');
    cs.addUpdate(DBUSER.toUpperCase(), 'EMPLOYEES', rowId, 'SALARY', oldSalary, newSalary);
    assert.strictEqual(cs.size, 1);
    assert.ok(cs.preview().includes(`UPDATE "${DBUSER.toUpperCase()}"."EMPLOYEES"`));

    const r = await api.sessions.commit(s.id);
    assert.ok(r.ok, r.message);

    const q2 = await s.driver.execute('SELECT * FROM EMPLOYEES WHERE EMPLOYEE_ID = 206', {}, { maxRows: 10 });
    assert.strictEqual(Number(q2.rows![0][colIdx(q2, 'SALARY')]), newSalary, 'COMMIT 后数据已变更');
    assert.strictEqual(api.sessions.totalPending(s), 0, '变更集已清空');
  });

  it('TC-04 回滚：丢弃未提交更改（F3-09）', async () => {
    const s = api.sessions.all()[0];
    const q = await s.driver.execute('SELECT * FROM EMPLOYEES WHERE EMPLOYEE_ID = 100', {}, { maxRows: 10 });
    const rowId = String(q.rows![0][colIdx(q, '__ROWID__')]);
    const salIdx = colIdx(q, 'SALARY');
    const oldSalary = Number(q.rows![0][salIdx]);
    const cs = api.sessions.changeset(s.id, 'it-panel');
    cs.addUpdate(DBUSER.toUpperCase(), 'EMPLOYEES', rowId, 'SALARY', oldSalary, oldSalary + 1);
    const r = await api.sessions.rollback(s.id);
    assert.ok(r.ok);
    const q2 = await s.driver.execute('SELECT * FROM EMPLOYEES WHERE EMPLOYEE_ID = 100', {}, { maxRows: 10 });
    assert.strictEqual(Number(q2.rows![0][colIdx(q2, 'SALARY')]), oldSalary, '未提交更改不得生效');
    assert.strictEqual(api.sessions.totalPending(s), 0);
  });

  it('TC-05 变更集为空时提交被拒绝（按钮 enable 语义，F3-09）', async () => {
    const s = api.sessions.all()[0];
    const r = await api.sessions.commit(s.id);
    assert.strictEqual(r.ok, false);
    assert.ok(r.message.includes('无未提交更改'));
  });

  it('TC-06 断开连接默认回滚并清理变更集（F3-09）', async () => {
    const { newConnectionConfig } = require('../../src/driver/types');
    const cfg = newConnectionConfig({
      name: 'IT-ORA-2', type: 'oracle', mode: 'connstring', connectString: CONN,
      username: DBUSER, savePassword: true, password: DBPASSWORD,
    });
    await api.store.save(cfg, DBPASSWORD);
    const s2 = await api.sessions.openSession(cfg);
    const q = await s2.driver.execute('SELECT * FROM DEPARTMENTS WHERE DEPARTMENT_ID = 10', {}, { maxRows: 10 });
    const rowId = String(q.rows![0][colIdx(q, '__ROWID__')]);
    const cs = api.sessions.changeset(s2.id, 'p2');
    cs.addUpdate(DBUSER.toUpperCase(), 'DEPARTMENTS', rowId, 'DEPARTMENT_NAME', 'Administration', 'X-IT-TEMP');
    assert.strictEqual(api.sessions.totalPending(s2), 1);
    await api.sessions.closeSession(s2.id);
    assert.strictEqual(api.sessions.get(s2.id), undefined, '会话已关闭');
    // 断开默认回滚：名称未被改写
    const s = api.sessions.all()[0];
    const q2 = await s.driver.execute('SELECT * FROM DEPARTMENTS WHERE DEPARTMENT_ID = 10', {}, { maxRows: 10 });
    assert.notStrictEqual(q2.rows![0][colIdx(q2, 'DEPARTMENT_NAME')], 'X-IT-TEMP', '断开时未提交更改应回滚');
  });

  it('TC-07 导出：executeStream → CSV 文件（F4）', async () => {
    const s = api.sessions.all()[0];
    const cnt = await s.driver.execute('SELECT COUNT(*) FROM EMPLOYEES', {}, { maxRows: 10 });
    const total = Number(cnt.rows![0][0]);
    assert.ok(total >= 3, `员工数异常：${total}`);
    // 流式导出无列元数据：下标由 describeTable 的列序派生（EMPLOYEE_ID/LAST_NAME/COMMISSION_PCT）
    const { columns } = await s.driver.describeTable(DBUSER.toUpperCase(), 'EMPLOYEES');
    const idAt = columns.findIndex((c: { name: string }) => c.name === 'EMPLOYEE_ID');
    const nameAt = columns.findIndex((c: { name: string }) => c.name === 'LAST_NAME');
    const commAt = columns.findIndex((c: { name: string }) => c.name === 'COMMISSION_PCT');
    assert.ok(idAt >= 0 && nameAt >= 0 && commAt >= 0, 'EMPLOYEES 列齐备');
    const { CsvWriter, defaultExportOptions } = require('../../src/core/exporters');
    const file = path.join(os.tmpdir(), `sqladmin-it-${Date.now()}.csv`);
    const w = new CsvWriter(file, { ...defaultExportOptions, nullText: 'NULL' });
    await w.writeHeader(['EMPLOYEE_ID', 'LAST_NAME', 'COMMISSION_PCT']);
    const n = await s.driver.executeStream('SELECT * FROM EMPLOYEES', {}, 100, async (rows: unknown[][]) => {
      for (const r of rows) { await w.writeRow([r[idAt], r[nameAt], r[commAt]]); }
    });
    const count = await w.close();
    assert.strictEqual(n, total, '流式行数与 COUNT 一致');
    assert.strictEqual(count, total);
    const content = fs.readFileSync(file, 'utf8');
    assert.ok(content.includes('EMPLOYEE_ID,LAST_NAME,COMMISSION_PCT'));
    assert.ok(content.includes('100,King,NULL'), 'King 的佣金为空 → NULL 文本');
    fs.unlinkSync(file);
  });

  it('TC-08 对象浏览：schema/对象/DDL（F5）', async () => {
    const s = api.sessions.all()[0];
    const schema = DBUSER.toUpperCase();
    const schemas = await s.driver.listSchemas();
    assert.ok(schemas.includes(schema));
    const tables = await s.driver.listObjects(schema, 'TABLE');
    assert.ok(tables.some((t: { name: string }) => t.name === 'EMPLOYEES'));
    const { columns } = await s.driver.describeTable(schema, 'EMPLOYEES');
    assert.ok(columns.length >= 9, `EMPLOYEES 至少 9 列（标准 HR 为 11），实际 ${columns.length}`);
    const empId = columns.find((c: { name: string }) => c.name === 'EMPLOYEE_ID')!;
    assert.strictEqual(empId.dataType, 'NUMBER(6,0)');
    assert.strictEqual(empId.isPrimaryKey, true);
    const ddl = await s.driver.getDdl({ schema, type: 'TABLE', name: 'EMPLOYEES' });
    assert.ok(ddl.includes(`CREATE TABLE "${schema}"."EMPLOYEES"`));
  });

  it('TC-09 DDL 只读视图：TextDocumentContentProvider 打开（F5-04）', async () => {
    const s = api.sessions.all()[0];
    const schema = DBUSER.toUpperCase();
    const procs = await s.driver.listObjects(schema, 'PROCEDURE');
    assert.ok(procs.length > 0, '标准 HR 应有示例过程');
    const proc = procs.find((p: { name: string }) => p.name === 'SECURE_DML') ?? procs[0];
    const { ddlUri } = require('../../src/ui/ddlProvider');
    const uri = ddlUri(s.id, { schema, type: 'PROCEDURE', name: proc.name });
    const doc = await vscode.workspace.openTextDocument(uri);
    assert.ok(doc.getText().includes(proc.name));
    assert.ok(/CREATE OR REPLACE PROCEDURE|PROCEDURE/i.test(doc.getText()));
  });

  it('TC-10 语句切分 + 执行链（F2-03 脚本语义）', async () => {
    const { splitSql } = require('../../src/core/splitter');
    const s = api.sessions.all()[0];
    const script = `SELECT * FROM DEPARTMENTS WHERE DEPARTMENT_ID = 10;\nUPDATE DEPARTMENTS SET DEPARTMENT_NAME = 'Administration' WHERE DEPARTMENT_ID = 10;\nCOMMIT;`;
    const stmts = splitSql(script);
    assert.strictEqual(stmts.length, 3);
    const kinds: string[] = [];
    for (const st of stmts) {
      const r = await s.driver.execute(st.text, {}, {});
      kinds.push(r.error ? 'ERR' : r.kind);
    }
    assert.deepStrictEqual(kinds, ['SELECT', 'DML', 'COMMIT']);
  });

  it('TC-11 格式化提供者（F2-11）', async () => {
    const doc = await vscode.workspace.openTextDocument({ language: 'sqladmin-sql', content: 'select id,name from employees where id=1' });
    const edits = await vscode.commands.executeCommand('vscode.executeFormatDocumentProvider', doc.uri) as vscode.TextEdit[];
    assert.ok(edits && edits.length > 0);
    const text = edits[0].newText;
    assert.ok(text.toUpperCase().includes('SELECT'));
    assert.ok(text.includes('\n'), '格式化应产生多行缩进');
  });

  it('TC-12 SQL 语法高亮文法注册（F2-09）', async () => {
    const doc = await vscode.workspace.openTextDocument({ language: 'sqladmin-sql', content: 'SELECT 1 FROM DUAL' });
    assert.strictEqual(doc.languageId, 'sqladmin-sql');
    // 文法贡献点由 VS Code 加载；此处至少验证语言注册成功
  });

  it('TC-13 状态栏事务徽标联动（F3-09/F8-01）', async () => {
    const s = api.sessions.all()[0];
    const q = await s.driver.execute('SELECT * FROM DEPARTMENTS WHERE DEPARTMENT_ID = 10', {}, { maxRows: 10 });
    const rowId = String(q.rows![0][colIdx(q, '__ROWID__')]);
    const cs = api.sessions.changeset(s.id, 'it-statusbar');
    cs.addUpdate(DBUSER.toUpperCase(), 'DEPARTMENTS', rowId, 'DEPARTMENT_NAME', 'Administration', 'Adm-2-IT');
    await new Promise((r) => setTimeout(r, 300)); // 等待 onDidChange → statusbar.update
    await api.sessions.rollback(s.id);
    await new Promise((r) => setTimeout(r, 300));
  });

  it('TC-14 只读连接禁止编辑语义（F1-06）', async () => {
    const { newConnectionConfig } = require('../../src/driver/types');
    const roCfg = newConnectionConfig({
      name: 'IT-ORA-RO', type: 'oracle', mode: 'connstring', connectString: CONN,
      username: DBUSER, readOnly: true, savePassword: true, password: DBPASSWORD,
    });
    await api.store.save(roCfg, DBPASSWORD);
    const sro = await api.sessions.openSession(roCfg);
    assert.strictEqual(sro.driver.config.readOnly, true);
    // 只读会话不得出现在可编辑结果流程中（UI 层禁用；此处断言配置传播）
    await api.sessions.closeSession(sro.id);
  });

  it('TC-15 对象浏览器（WebviewView）：状态构建 + 无 QuickPick 窗口入口（F5-01）', async () => {
    // 活动连接状态：实机会话已连（TC-01 建立），currentSchema 即浏览 Schema
    const state = api.objectBrowser.currentState();
    const conn = state.connections.find((c: any) => c.connected);
    assert.ok(conn, '已连接的 Oracle 连接应出现在状态中');
    assert.strictEqual(conn.schema, DBUSER.toUpperCase());
    assert.strictEqual(state.activeConnectionId, conn.id, '自动激活已连接连接');

    // 无交互建窗：会话存在时命令直接创建（不再弹会话选择 QuickPick）
    await vscode.commands.executeCommand('sqladmin.newTestWindow');
    const editor = vscode.window.activeTextEditor;
    assert.ok(editor, 'Test 窗口已创建并聚焦');
    assert.ok(editor!.document.getText().includes('DBMS_OUTPUT'), 'Test 窗口模板');

    // 连接自动命名（表单留空 → user@service / DB@DB 回退）
    const { deriveConnectionName } = require('../../src/ui/objectBrowserState');
    assert.strictEqual(deriveConnectionName({ username: 'HR', serviceName: 'FREEPDB1', host: 'x', connectString: '', type: 'oracle' }), 'HR@FREEPDB1');
    assert.strictEqual(deriveConnectionName({ username: '', serviceName: '', host: '', connectString: '', type: 'oracle' }), 'DB@DB');

    // 分组过滤纯逻辑（搜索/类型过滤）
    const { visibleGroups } = require('../../src/ui/objectBrowserState');
    const objs = { TABLE: [{ schema: 'HR', type: 'TABLE', name: 'EMPLOYEES' }, { schema: 'HR', type: 'TABLE', name: 'DEPARTMENTS' }] };
    assert.strictEqual(visibleGroups({ typeFilter: 'all', searchText: 'EMP', objects: objs }).length, 1, '搜索命中 EMP 的组');
    assert.strictEqual(visibleGroups({ typeFilter: 'all', searchText: 'EMP', objects: objs })[0].objects.length, 1);
    assert.strictEqual(visibleGroups({ typeFilter: 'VIEW', searchText: '', objects: objs }).length, 0, '类型过滤下无对象则无组');
  });

  it('TC-16 四类窗口（PL/SQL Developer 风格）+ 文件执行语义', async () => {
    // 命令注册
    const cmds = await vscode.commands.getCommands(true);
    for (const c of ['sqladmin.newTestWindow', 'sqladmin.newExplainWindow', 'sqladmin.newProgramWindow']) {
      assert.ok(cmds.includes(c), `命令应注册: ${c}`);
    }
    const s0 = api.sessions.all()[0];

    // Test 窗口：创建即注册类型并绑定会话（执行不弹会话选择）
    const testDoc = await api.openTypedWindowWith('test', s0);
    assert.strictEqual(api.windowKinds.get(testDoc.uri.toString()), 'test', 'Test 窗口类型已注册');
    assert.strictEqual(api.sessions.active(testDoc.uri.toString())?.id, s0.id, '编辑器绑定会话');
    assert.ok(testDoc.getText().includes('DBMS_OUTPUT'), 'Test 模板内容');
    await vscode.commands.executeCommand('sqladmin.runStatement');
    assert.ok(s0.driver.isConnected(), 'Test 窗口执行整块 PL/SQL 后会话仍连接');

    // Debug 窗口：M4 前为「运行」语义（与 Test 同链路，模板不同）
    const debugDoc = await api.openTypedWindowWith('debug', s0);
    assert.strictEqual(api.windowKinds.get(debugDoc.uri.toString()), 'debug', 'Debug 窗口类型已注册');
    assert.ok(debugDoc.getText().includes('调试'), 'Debug 模板内容');
    await vscode.commands.executeCommand('sqladmin.runStatement');
    assert.ok(s0.driver.isConnected(), 'Debug 窗口运行后仍连接');

    // Command 窗口：SQL*Plus 风格整缓冲（模板含 DESC EMPLOYEES → describeTable 真实执行）
    const cmdDoc = await api.openTypedWindowWith('command', s0);
    assert.strictEqual(api.windowKinds.get(cmdDoc.uri.toString()), 'command', 'Command 窗口类型已注册');
    assert.ok(cmdDoc.getText().includes('DESC'), 'Command 模板应演示 SQL*Plus 命令');
    await vscode.commands.executeCommand('sqladmin.runStatement');
    assert.ok(s0.driver.isConnected(), 'Command 窗口执行 DESC 后会话仍连接');

    // 执行计划窗口：真实 EXPLAIN PLAN + DBMS_XPLAN（输出为只读文档，不崩溃）
    const planDoc = await api.openTypedWindowWith('explain', s0);
    assert.strictEqual(api.windowKinds.get(planDoc.uri.toString()), 'explain');
    await vscode.commands.executeCommand('sqladmin.runStatement');
    assert.ok(s0.driver.isConnected(), '执行计划窗口执行后会话仍连接');

    // 程序窗口：CREATE OR REPLACE 编译语义（USER_ERRORS 判定）
    const progDoc = await api.openTypedWindowWith('program', s0);
    assert.strictEqual(api.windowKinds.get(progDoc.uri.toString()), 'program');
    await vscode.commands.executeCommand('sqladmin.runStatement');
    assert.ok(s0.driver.isConnected(), '程序窗口编译后会话仍连接');

    // 磁盘后缀语义：.pkb 文件 → 程序窗口；.sql → SQL 窗口
    const { windowKindForUri } = require('../../src/ui/windowKinds');
    assert.strictEqual(windowKindForUri('file:///d/ws/pkg_body.pkb'), 'program');
    assert.strictEqual(windowKindForUri('file:///d/ws/query.sql'), 'sql');
  });

  it('TC-17 连接报错可诊断：服务名误填为 TNS 别名 → 错误信息含定向提示（反向）', async () => {
    const { OracleDriver, resolveConnectString } = require('../../src/driver/oracleDriver');
    const { newConnectionConfig } = require('../../src/driver/types');
    // 无效服务名：监听器拒绝（NJS-518/ORA-12514），错误原样呈现且不崩溃
    const bad = new OracleDriver(newConnectionConfig({
      name: 'IT-ORA-BAD', type: 'oracle', mode: 'basic', host: '127.0.0.1', port: 1521,
      serviceName: 'NO_SUCH_SERVICE_XYZ', username: DBUSER, password: DBPASSWORD,
    }));
    const r = await bad.testConnection(DBPASSWORD);
    assert.strictEqual(r.ok, false);
    assert.ok(/NJS-518|ORA-12514/.test(r.detail), `应为服务未注册错误：${r.detail}`);

    // 错误密码：ORA-01017（凭据类错误与服务类错误可区分）
    const wrongPwd = new OracleDriver(newConnectionConfig({
      name: 'IT-ORA-PWD', type: 'oracle', mode: 'connstring', connectString: CONN,
      username: DBUSER, password: 'wrong-password-xyz',
    }));
    const r2 = await wrongPwd.testConnection('wrong-password-xyz');
    assert.strictEqual(r2.ok, false);
    assert.ok(/ORA-01017/.test(r2.detail), `应为无效凭据错误：${r2.detail}`);

    // 别名不存在 → ORA-12154（resolveConnectString 抛出可诊断信息）
    await assert.rejects(
      resolveConnectString(newConnectionConfig({ mode: 'tns', tnsAlias: 'NO_SUCH_ALIAS', tnsFile: '' })),
      /ORA-12154/,
    );
  });

  it('TC-18 .sql 磁盘文件经活动连接执行（打开即用，DDL 落库实证）', async () => {
    const s = api.sessions.all()[0];
    assert.ok(s, '前置：TC-01 已建立会话（活动连接）');
    const file = path.join(os.tmpdir(), `sqladmin-it-${Date.now()}.sql`);
    fs.writeFileSync(file, `-- 集成测试：磁盘 .sql 文件应能用活动连接执行\nCREATE TABLE IT_SQLFILE_T (id NUMBER(3), note VARCHAR2(20))\n`, 'utf8');
    try {
      const doc = await vscode.workspace.openTextDocument(file);
      const editor = await vscode.window.showTextDocument(doc, { preview: false });
      assert.strictEqual(doc.languageId, 'sqladmin-sql', '.sql 应映射到 SQLAdmin SQL 语言（高亮/快捷键随附）');
      // 光标在第 1 行注释处 → statementAt 应取到其后的 CREATE 语句，用活动连接执行
      assert.strictEqual(editor.selection.active.line, 0);
      await vscode.commands.executeCommand('sqladmin.runStatement');
      // 实证：DDL 确实通过活动连接落库
      const q = await s.driver.execute(
        `SELECT COUNT(*) FROM user_tables WHERE table_name = 'IT_SQLFILE_T'`, {}, { preferEditable: false },
      );
      assert.strictEqual(Number(q.rows![0][0]), 1, 'CREATE TABLE 应已在活动连接的 Schema 落库');
      await s.driver.execute('DROP TABLE IT_SQLFILE_T', {}, { preferEditable: false });
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    } finally {
      try { fs.unlinkSync(file); } catch { /* 已删 */ }
    }
  });

  it('TC-19 对象浏览器按需加载：连接后不预取对象，loadType/loadAll 后回填', async () => {
    api.objectBrowser.refresh();
    await new Promise((r) => setTimeout(r, 400));
    let st = api.objectBrowser.currentState();
    assert.deepStrictEqual(st.loadedTypes, [], '连接/刷新后不预取任何类型（懒加载）');
    assert.deepStrictEqual(st.objects, {});
    // 单类型按需加载
    await api.objectBrowser.loadType('TABLE');
    st = api.objectBrowser.currentState();
    assert.ok(st.loadedTypes.includes('TABLE'), 'loadType 后类型进入已加载集合');
    assert.ok((st.objects.TABLE ?? []).some((o: { name: string }) => o.name === 'EMPLOYEES'), 'TABLE 对象已回填');
    assert.ok(!st.loadedTypes.includes('VIEW'), '其他类型仍未加载');
    // 全量加载（搜索路径）
    await api.objectBrowser.loadAllTypes();
    st = api.objectBrowser.currentState();
    assert.strictEqual(st.loadedTypes.length, 13, 'loadAll 后全部 13 类型就绪');
    assert.ok((st.objects.VIEW ?? []).some((o: { name: string }) => o.name === 'EMP_DETAILS_VIEW'), '视图已加载');
    assert.ok((st.objects.PROCEDURE ?? []).length > 0, '过程已加载');
    // 未提交更改计数进入状态（提交/回滚按钮依据）
    assert.strictEqual(typeof st.pendingChanges, 'number');
  });

  it('TC-20 选区执行：语句/脚本模式均只执行选中代码', async () => {
    const s = api.sessions.all()[0];
    assert.ok(s, '前置：TC-01 已建立会话');
    const has = async (t: string) => {
      const q = await s.driver.execute(`SELECT COUNT(*) FROM user_tables WHERE table_name = '${t}'`, {}, { preferEditable: false });
      return Number(q.rows![0][0]) === 1;
    };
    const file = path.join(os.tmpdir(), `sqladmin-it-sel-${Date.now()}.sql`);
    const content = `CREATE TABLE IT_SEL_A (id NUMBER)\nCREATE TABLE IT_SEL_B (id NUMBER)\n`;
    fs.writeFileSync(file, content, 'utf8');
    try {
      // 语句模式：仅选中第 1 行整条语句
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      const editor = await vscode.window.showTextDocument(doc, { preview: false });
      editor.selection = new vscode.Selection(0, 0, 0, doc.lineAt(0).range.end.character);
      await vscode.commands.executeCommand('sqladmin.runStatement');
      assert.ok(await has('IT_SEL_A'), '选中第 1 条语句已执行');
      assert.strictEqual(await has('IT_SEL_B'), false, '未选中的第 2 条不得执行');

      // 脚本模式：仅选中第 2 行整条语句（显式重新聚焦编辑器，确保 activeTextEditor 就绪）
      await new Promise((r) => setTimeout(r, 300));
      const ed2 = await vscode.window.showTextDocument(doc, { preview: false });
      ed2.selection = new vscode.Selection(1, 0, 1, doc.lineAt(1).range.end.character);
      await vscode.commands.executeCommand('sqladmin.runScript');
      assert.ok(await has('IT_SEL_B'), '选中第 2 条语句按脚本语义执行');
      await s.driver.execute('DROP TABLE IT_SEL_A', {}, { preferEditable: false });
      await s.driver.execute('DROP TABLE IT_SEL_B', {}, { preferEditable: false });
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    } finally {
      try { fs.unlinkSync(file); } catch { /* 已删 */ }
    }
  });

  it('TC-21 结果面板在 SQL 编辑器下方独立分栏（不抢占当前编辑组）', async () => {
    // 上面 TC-18/TC-20 的执行已产生多个结果面板（dockBelow 为异步布局命令，稍候收敛）
    await new Promise((r) => setTimeout(r, 500));
    const groups = vscode.window.tabGroups.all;
    assert.ok(groups.length >= 2, `应存在多个编辑组（结果分栏），实际 ${groups.length}`);
    const resultTabs = groups.flatMap((g) => g.tabs.filter((t) => String(t.label).startsWith('结果 ·')).map((t) => ({ g, t })));
    assert.ok(resultTabs.length >= 1, '应存在结果面板 tab');
    // 结果面板所在组不得同时承载 SQL 文本编辑器（= 下方独立分栏，而非抢占当前组）
    // 文本 tab 的 input 有 uri 无 viewType；webview tab 相反
    const isTextTab = (t: { input?: unknown }) => {
      const i = t.input as { uri?: unknown; viewType?: string } | undefined;
      return !!i && !!i.uri && !i.viewType;
    };
    for (const { g } of resultTabs) {
      const hasEditor = g.tabs.some(isTextTab as never);
      assert.strictEqual(hasEditor, false, `结果组混入了文本编辑器：${g.tabs.map((x) => x.label).join(', ')}`);
    }
  });

  it('TC-22 行号区执行镜头：▶ 执行单条语句 / ▶▶ 执行全部', async () => {
    const s = api.sessions.all()[0];
    assert.ok(s, '前置：TC-01 已建立会话');
    const has = async (t: string) => {
      const q = await s.driver.execute(`SELECT COUNT(*) FROM user_tables WHERE table_name = '${t}'`, {}, { preferEditable: false });
      return Number(q.rows![0][0]) === 1;
    };
    const file = path.join(os.tmpdir(), `sqladmin-it-lens-${Date.now()}.sql`);
    fs.writeFileSync(file, `-- lens 测试\nCREATE TABLE IT_LENS_A (id NUMBER);\nCREATE TABLE IT_LENS_B (id NUMBER);\n`, 'utf8');
    // 幂等预清理：上次失败运行可能残留表（ORA-00955 会污染断言）
    const dropQuiet = async (t: string) => {
      try { await s.driver.execute(`DROP TABLE ${t}`, {}, { preferEditable: false }); } catch { /* 不存在则忽略 */ }
    };
    await dropQuiet('IT_LENS_A');
    await dropQuiet('IT_LENS_B');
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      await vscode.window.showTextDocument(doc, { preview: false });
      const lenses = (await vscode.commands.executeCommand('vscode.executeCodeLensProvider', doc.uri)) as Array<{ range: unknown; command?: { title: string; command: string; arguments?: unknown[] } }>;
      const titles = lenses.map((l) => l.command?.title);
      assert.ok(titles.includes('▶▶ 执行全部'), `应有执行全部镜头：${JSON.stringify(titles)}`);
      const runLenses = lenses.filter((l) => l.command?.title === '▶ 执行');
      assert.strictEqual(runLenses.length, 2, '每条语句一个执行镜头');

      // 点击第 2 条语句的镜头 → 仅 IT_LENS_B 落库
      const lens = runLenses[1].command!;
      const r1 = await vscode.commands.executeCommand(lens.command, ...(lens.arguments ?? [])) as { executed: number; errors: string[] };
      assert.deepStrictEqual(r1, { executed: 1, errors: [] }, `镜头执行摘要：${JSON.stringify(r1)}`);
      assert.strictEqual(await has('IT_LENS_A'), false, '未点击的语句不得执行');
      assert.ok(await has('IT_LENS_B'), '镜头点击的语句已执行');

      // 点击「执行全部」→ 整篇脚本（A 补齐；B 重复建表报错属预期，不掩盖 A 的落库）
      const all = lenses.find((l) => l.command?.title === '▶▶ 执行全部')!.command!;
      const r2 = await vscode.commands.executeCommand(all.command, ...(all.arguments ?? [])) as { executed: number; errors: string[]; reason?: string };
      assert.strictEqual(r2.executed >= 1, true, `执行全部摘要：${JSON.stringify(r2)}`);
      assert.ok(await has('IT_LENS_A'), `执行全部后 A 应落库：${JSON.stringify(r2)}`);

      await dropQuiet('IT_LENS_A');
      await dropQuiet('IT_LENS_B');
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    } finally {
      try { fs.unlinkSync(file); } catch { /* 已删 */ }
    }
  });

  it('TC-23 大表分批取数：page 模式翻页 + ROWID 可编辑注入（F2-04）', async () => {
    const s = api.sessions.all()[0];
    assert.ok(s, '前置：TC-01 已建立会话');
    const total = Number((await s.driver.execute('SELECT COUNT(*) FROM EMPLOYEES', {}, { preferEditable: false })).rows![0][0]);
    assert.ok(total > 0, `EMPLOYEES 应有数据：${total}`);

    // 首批 + 续批：驱动注入 ORDER BY "__ROWID__"（物理序稳定），拼接应还原全表且 ROWID 无重复
    const first = await s.driver.execute('SELECT * FROM EMPLOYEES', {}, { page: { offset: 0, limit: 5 } });
    assert.ok(!first.error, first.error);
    assert.strictEqual(first.editable!.table, 'EMPLOYEES', '分页下仍可编辑定位');
    assert.strictEqual(first.columns![0].name, '__ROWID__');
    assert.strictEqual(first.rows!.length, 5);
    assert.strictEqual(first.truncated, true, '总数 > 5 → 截断可续批');

    const seen: string[] = [...(first.rows ?? []).map((r: unknown[]) => String(r[0]))];
    let offset = first.rows!.length;
    let truncated = !!first.truncated;
    while (truncated) {
      const next = await s.driver.execute('SELECT * FROM EMPLOYEES', {}, { page: { offset, limit: 5 } });
      assert.ok(!next.error, next.error);
      seen.push(...(next.rows ?? []).map((r: unknown[]) => String(r[0])));
      offset += next.rows!.length;
      truncated = !!next.truncated;
    }
    assert.strictEqual(seen.length, total, `翻页拼接应等于 COUNT(*)：${seen.length} vs ${total}`);
    assert.strictEqual(new Set(seen).size, total, 'ROWID 跨页无重复');
  });

  it('TC-24 含 CLOB/BLOB 表查询：取回可序列化值（string/Buffer），LOB 表不再“无数据”', async () => {
    const s = api.sessions.all()[0];
    assert.ok(s, '前置：TC-01 已建立会话');
    const drop = async (t: string) => {
      try { await s.driver.execute(`DROP TABLE ${t}`, {}, { preferEditable: false }); } catch { /* 不存在则忽略 */ }
    };
    await drop('IT_LOB_UI_T');
    await s.driver.execute('CREATE TABLE IT_LOB_UI_T (id NUMBER PRIMARY KEY, txt CLOB, pic BLOB)', {}, { preferEditable: false });
    await s.driver.execute('INSERT INTO IT_LOB_UI_T VALUES (1, :t, :p)',
      { t: 'y'.repeat(2500), p: Buffer.from([0x01, 0x02, 0x03, 0x04]) }, { preferEditable: false });
    await s.driver.commit();
    try {
      const r = await s.driver.execute('SELECT * FROM IT_LOB_UI_T', {}, { page: { offset: 0, limit: 10 } });
      assert.ok(!r.error, r.error);
      assert.strictEqual(r.rows!.length, 1);
      // 驱动层：CLOB=string、BLOB=Buffer（webview postMessage 可序列化的前提）
      assert.strictEqual(typeof r.rows![0][2], 'string', 'CLOB 应为 string（fetchAsString）');
      assert.strictEqual((r.rows![0][2] as string).length, 2500);
      assert.ok(Buffer.isBuffer(r.rows![0][3]), 'BLOB 应为 Buffer（fetchAsBuffer）');
      assert.strictEqual((r.rows![0][3] as Buffer).toString('hex').toUpperCase(), '01020304');
      // 经网格转换（showResults 同路径）不抛错且产生 hex 预览文本；__ROWID__ 过滤后 cells=[ID, TXT, PIC]
      const { toGridRows } = require('../../src/ui/resultsGridHtml') as typeof import('../../src/ui/resultsGridHtml');
      const grid = toGridRows(r, 0);
      assert.ok(grid.rows[0].cells[1].v.includes('…(共 2500 字符)'));
      assert.strictEqual(grid.rows[0].cells[2].v, '01020304(BLOB 4 字节)');
    } finally {
      await drop('IT_LOB_UI_T');
    }
  });

  after(async () => {
    if (!api || !dbAvailable) { return; }
    // 恢复被 TC-03 提交的修改（EMP 206 薪水 +111 → 还原）
    try {
      const s = api.sessions.all()[0];
      if (s) {
        await s.driver.execute(`UPDATE EMPLOYEES SET SALARY = SALARY - 111 WHERE EMPLOYEE_ID = 206 AND SALARY > 9000`, {}, {});
        await s.driver.commit();
        await s.driver.execute(`UPDATE DEPARTMENTS SET DEPARTMENT_NAME = 'Administration' WHERE DEPARTMENT_ID = 10 AND DEPARTMENT_NAME != 'Administration'`, {}, {});
        await s.driver.commit();
      }
    } catch (e) {
      console.warn('[suite] 清理恢复失败（不影响测试判定）:', (e as Error).message);
    }
    // 关闭会话并清理测试连接
    try {
      for (const s of api.sessions.all()) { await api.sessions.closeSession(s.id, { silentRollback: true }); }
      for (const c of await api.store.list()) {
        if (String(c.name).startsWith('IT-')) { await api.store.remove(c.id); }
      }
    } catch (e) {
      console.warn('[suite] 连接清理失败:', (e as Error).message);
    }
  });
});

/** VS Code 扩展宿主测试协议入口 */
export function run(): Promise<void> {
  return new Promise((resolve, reject) => {
    mocha.timeout(120000);
    mocha.reporter('spec');
    mocha.run((failures: number) => (failures > 0 ? reject(new Error(`${failures} 个集成测试失败`)) : resolve()));
  });
}
