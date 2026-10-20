/**
 * SQLAdmin 扩展入口：注册驱动、命令、树视图、Webview、提供者、状态栏。
 */
import * as vscode from 'vscode';
import { ConnectionConfig, newConnectionConfig, ConnectionType, DbObjectRef } from './driver/types';
import { registerDriver } from './driver/registry';
import { OracleDriver, configureOracleMode, configureTnsCustomPath } from './driver/oracleDriver';
import { ConnectionStore } from './ui/connectionStore';
import { SessionManager, SessionInfo } from './sessions/sessionManager';
import { ObjectBrowserView } from './ui/objectBrowserView';
import { ResultsPanel } from './ui/resultsPanel';
import { DdlContentProvider, DDL_SCHEME, ddlUri } from './ui/ddlProvider';
import { StatusBar } from './ui/statusbar';
import { ConnectionForm } from './ui/connectionForm';
import { WindowKind, windowKindForUri, WINDOW_TEMPLATES } from './ui/windowKinds';
import { deriveConnectionName } from './ui/objectBrowserState';
import { CompletionProvider, SqlFormatProvider } from './providers/sqlProviders';
import { RunLensProvider, RUN_LENS_COMMAND, runLensKindFactory } from './providers/runLens';
import { splitSql, statementAt, extractBinds } from './core/splitter';
import { splitCommandBuffer, describeTableText } from './core/sqlplus';

export async function activate(context: vscode.ExtensionContext) {
  const output = vscode.window.createOutputChannel('SQLAdmin');
  context.subscriptions.push(output);
  output.appendLine(`SQLAdmin ${require('../package.json').version} 激活`);

  // 驱动注册（F7-01）
  registerDriver('oracle', (cfg) => new OracleDriver(cfg));
  registerDriver('postgres', () => {
    throw new Error('PostgreSQL 支持预留中（计划 v1.0，M5）——当前版本提供 Oracle 连接');
  });
  const oracleCfg = vscode.workspace.getConfiguration('sqladmin.oracle');
  configureOracleMode(
    oracleCfg.get('mode') === 'thick' ? 'thick' : 'thin',
    oracleCfg.get('clientLibDir') || undefined,
  );
  configureTnsCustomPath(vscode.workspace.getConfiguration('sqladmin.tns').get('customPath') ?? '');

  const store = new ConnectionStore(context);
  const sessions = new SessionManager(store);
  const objectBrowser = new ObjectBrowserView(store, sessions, {
    connect: async (cfg) => ensureSession(sessions, cfg, undefined),
    newWindow: (kind) => executeNewWindow(kind),
  });
  context.subscriptions.push(vscode.window.registerWebviewViewProvider(ObjectBrowserView.viewId, objectBrowser));
  /** 兼容既有调用点：tree.refresh() 转发到对象浏览器刷新 */
  const tree = { refresh: () => objectBrowser.refresh() };

  /** 新建窗口的会话解析：对象浏览器活动连接 → 任一已连接 → 引导建连接（全程无 QuickPick） */
  const sessionForNewWindow = (): SessionInfo | undefined => {
    const session = objectBrowser.activeSession() ?? sessions.all()[0];
    if (!session) {
      vscode.window.showInformationMessage('SQLAdmin: 请先连接数据库（对象浏览器中选择连接并「连接」，或先创建连接）');
      void vscode.commands.executeCommand('sqladmin.addConnection');
      return undefined;
    }
    return session;
  };
  const executeNewWindow = (kind: WindowKind) => {
    const session = sessionForNewWindow();
    if (!session) { return undefined; }
    return openTypedWindowWith(kind, session);
  };
  gStore = store;
  gTree = tree;
  gBrowser = objectBrowser;
  const statusBar = new StatusBar(sessions);
  const completion = new CompletionProvider(sessions);
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(DDL_SCHEME, new DdlContentProvider(sessions)),
    statusBar,
    vscode.languages.registerCompletionItemProvider(['sqladmin-sql', 'sql'], completion, '.', ' '),
    vscode.languages.registerDocumentFormattingEditProvider(['sqladmin-sql', 'sql'], new SqlFormatProvider()),
    vscode.languages.registerDocumentRangeFormattingEditProvider(['sqladmin-sql', 'sql'], new SqlFormatProvider()),
  );

  sessions.onSessionLost(({ session, reason }) => {
    vscode.window.showErrorMessage(`SQLAdmin: 连接 ${session.connectionName} 发生错误（${reason}），会话已按默认策略回滚并关闭。`);
  });

  const D = vscode.commands.registerCommand;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const reg = (id: string, fn: (...args: any[]) => unknown) => context.subscriptions.push(D(id, fn));

  /* ---------------- 连接管理（F1） ---------------- */

  reg('sqladmin.addConnection', () => ConnectionForm.open(store, tree));
  reg('sqladmin.editConnection', (node) => {
    const cfg = node?.kind === 'connection' ? node.cfg : undefined;
    if (cfg) { ConnectionForm.open(store, tree, cfg); }
    return undefined;
  });
  reg('sqladmin.duplicateConnection', async (node) => {
    if (node?.kind !== 'connection') { return; }
    const copy = newConnectionConfig({ ...node.cfg, id: undefined as unknown as string, name: `${node.cfg.name} (副本)` });
    copy.id = undefined as unknown as string;
    await store.save({ ...copy, id: `${copy.name}-${Date.now().toString(36)}` });
    tree.refresh();
  });
  reg('sqladmin.removeConnection', async (node) => {
    const cfg = node?.kind === 'connection' ? node.cfg : (await pickConnection(store));
    if (!cfg) { return; }
    const pick = await vscode.window.showWarningMessage(`删除连接「${cfg.name}」？（不删除数据库对象）`, { modal: true }, '删除');
    if (pick !== '删除') { return; }
    for (const s of sessions.sessionsOfConnection(cfg.id)) { await sessions.closeSession(s.id, { silentRollback: true }); }
    await store.remove(cfg.id);
    tree.refresh();
  });
  reg('sqladmin.connect', async (node) => {
    const cfg = node?.kind === 'connection' ? node.cfg : (await pickConnection(store));
    if (!cfg) { return; }
    await ensureSession(sessions, cfg, tree);
    tree.refresh();
  });
  reg('sqladmin.disconnect', async (node) => {
    const cfg = node?.kind === 'connection' ? node.cfg : (await pickConnection(store));
    if (!cfg) { return; }
    const list = sessions.sessionsOfConnection(cfg.id);
    if (list.length === 0) { vscode.window.showInformationMessage('SQLAdmin: 该连接当前无活动会话'); return; }
    const pending = list.reduce((n, s) => n + sessions.totalPending(s), 0);
    if (pending > 0) {
      const pick = await vscode.window.showWarningMessage(
        `断开 ${cfg.name}：${pending} 项未提交更改将按默认策略回滚（ROLLBACK）丢弃。`,
        { modal: true }, '回滚并断开', '取消');
      if (pick !== '回滚并断开') { return; }
    }
    for (const s of list) { await sessions.closeSession(s.id); }
    tree.refresh();
  });

  /* ---------------- 工作台与执行（F2） ---------------- */

  reg('sqladmin.newWorksheet', async () => {
    const session = sessionForNewWindow();
    if (!session) { return; }
    const doc = await vscode.workspace.openTextDocument({ language: 'sqladmin-sql', content: '-- SQLAdmin 工作台 · Ctrl+Enter 执行当前语句 / Ctrl+Shift+Enter 执行脚本\n' });
    const editor = await vscode.window.showTextDocument(doc, { preview: false });
    sessions.bindEditor(session.id, doc.uri.toString());
    editor.edit((eb) => { eb.insert(new vscode.Position(1, 0), 'SELECT * FROM EMPLOYEES;\n'); });
    output.appendLine(`新建工作台 ${doc.uri.toString()} → 会话 ${session.id}`);
  });

  const windowKinds = new Map<string, WindowKind>();
  const compileDiags = vscode.languages.createDiagnosticCollection('sqladmin-compile');
  context.subscriptions.push(compileDiags);
  // 行号区执行镜头（SQL 窗口/.sql 文件：▶ 执行 / ▶▶ 执行全部）
  context.subscriptions.push(vscode.languages.registerCodeLensProvider(
    'sqladmin-sql', new RunLensProvider(runLensKindFactory(windowKinds)),
  ));
  const openTypedWindowWith = async (kind: WindowKind, session: SessionInfo) => {
    const doc = await vscode.workspace.openTextDocument({ language: 'sqladmin-sql', content: WINDOW_TEMPLATES[kind] });
    await vscode.window.showTextDocument(doc, { preview: false });
    windowKinds.set(doc.uri.toString(), kind);
    sessions.bindEditor(session.id, doc.uri.toString());
    output.appendLine(`新建${kind} 窗口 ${doc.uri.toString()} → 会话 ${session.id}`);
    return doc;
  };
  reg('sqladmin.newTestWindow', () => executeNewWindow('test'));
  reg('sqladmin.newExplainWindow', () => executeNewWindow('explain'));
  reg('sqladmin.newProgramWindow', () => executeNewWindow('program'));

  reg('sqladmin.runStatement', () => runInEditor(sessions, output, 'statement', windowKinds, compileDiags));
  reg('sqladmin.runScript', () => runInEditor(sessions, output, 'script', windowKinds, compileDiags));
  // 行号区执行镜头的内部命令：对指定编辑器执行单条语句（stmtText 省略 = 整篇脚本）；返回执行摘要
  reg(RUN_LENS_COMMAND, async (uriStr: string, stmtText?: string): Promise<{ executed: number; errors: string[] } | { executed: 0; errors: string[]; reason: string }> => {
    let editor = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uriStr);
    if (!editor) {
      // 布局变动瞬间（结果面板 dockBelow 移动编辑组）编辑器可能暂不在 visibleTextEditors：文档仍开着则重新显示
      const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uriStr);
      if (doc) { editor = await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Active, preserveFocus: false }); }
    }
    if (!editor) { return { executed: 0, errors: [], reason: 'editor-not-found' }; }
    const session = sessions.active(uriStr) ?? gBrowser?.activeSession() ?? sessions.all()[0];
    if (!session) { return { executed: 0, errors: [], reason: 'no-session' }; }
    let statements: Array<{ text: string; startOffset: number }>;
    if (stmtText === undefined) {
      statements = splitSql(editor.document.getText())
        .filter((s) => s.text.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim().length > 0);
      if (statements.length === 0) { return { executed: 0, errors: [], reason: 'no-statements' }; }
    } else {
      statements = [{ text: stmtText, startOffset: 0 }];
    }
    const summary = { executed: 0, errors: [] as string[] };
    await runSqlStatements(editor, session, sessions, output, statements, summary);
    return summary;
  });

  /* ---------------- 事务（F3-09） ---------------- */

  reg('sqladmin.commitTransaction', async () => {
    const s = await pickActiveSession(sessions);
    if (!s) { return; }
    const pending = sessions.totalPending(s);
    if (pending === 0) {
      vscode.window.showInformationMessage('SQLAdmin: 无未提交更改（提交/回滚仅在存在数据变更时可用）');
      return;
    }
    const pick = await vscode.window.showWarningMessage(`提交 ${pending} 项更改并 COMMIT？`, { modal: true }, '提交');
    if (pick !== '提交') { return; }
    const r = await sessions.commit(s.id);
    vscode.window[r.ok ? 'showInformationMessage' : 'showErrorMessage'](`SQLAdmin: ${r.message}`);
    refreshAllResults(sessions);
  });
  reg('sqladmin.rollbackTransaction', async () => {
    const s = await pickActiveSession(sessions);
    if (!s) { return; }
    const pending = sessions.totalPending(s);
    if (pending === 0) {
      vscode.window.showInformationMessage('SQLAdmin: 无未提交更改');
      return;
    }
    const pick = await vscode.window.showWarningMessage(`回滚并丢弃全部 ${pending} 项未提交更改？`, { modal: true }, '回滚');
    if (pick !== '回滚') { return; }
    const r = await sessions.rollback(s.id);
    vscode.window[r.ok ? 'showInformationMessage' : 'showErrorMessage'](`SQLAdmin: ${r.message}`);
    refreshAllResults(sessions);
  });
  reg('sqladmin.previewChanges', async () => {
    const s = await pickActiveSession(sessions);
    if (!s) { return; }
    const { generateChangesetPreview } = await import('./core/changeset');
    const preview = generateChangesetPreview([...s.changesets.values()].flatMap((c) => [...c.all]));
    if (preview === '-- 无待提交更改') {
      vscode.window.showInformationMessage('SQLAdmin: 无待提交更改');
      return;
    }
    const doc = await vscode.workspace.openTextDocument({ language: 'sqladmin-sql', content: preview });
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true });
  });
  reg('sqladmin.discardAllChanges', async () => {
    const s = await pickActiveSession(sessions);
    if (!s) { return; }
    const r = await sessions.rollback(s.id);
    vscode.window[r.ok ? 'showInformationMessage' : 'showErrorMessage'](`SQLAdmin: ${r.message}`);
    refreshAllResults(sessions);
  });
  reg('sqladmin.exportResults', () => vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup'));

  /* ---------------- 对象浏览器（F5） ---------------- */

  reg('sqladmin.openTableData', async (node) => {
    const ref: DbObjectRef | undefined = node?.kind === 'object' ? node.ref : undefined;
    if (!ref) { return; }
    const session = sessions.sessionsOfConnection(node.connectionId)[0];
    if (!session) { vscode.window.showErrorMessage('SQLAdmin: 会话已断开'); return; }
    const sql = `SELECT * FROM ${ref.schema}.${ref.name}`;
    const pageSize = fetchRows();
    const reload = async () => session.driver.execute(sql, {}, { page: { offset: 0, limit: pageSize } });
    const res = await reload();
    const panelKey = `data:${ref.schema}.${ref.name}`;
    const panel = ResultsPanel.forKey(panelKey, session.id, sessions, reload);
    panel.setReloadContext(reload, sql);
    panel.setPageContext({ sql, binds: {}, pageSize });
    await panel.showResults([res], []);
  });
  reg('sqladmin.viewDdl', async (node) => {
    const ref: DbObjectRef | undefined = node?.kind === 'object' ? node.ref : undefined;
    if (!ref) { return; }
    const session = sessions.sessionsOfConnection(node.connectionId)[0];
    if (!session) { vscode.window.showErrorMessage('SQLAdmin: 会话已断开'); return; }
    const uri = ddlUri(session.id, ref);
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: true });
  });
  reg('sqladmin.generateSelect', async (node) => {
    const ref: DbObjectRef | undefined = node?.kind === 'object' ? node.ref : undefined;
    if (!ref) { return; }
    const session = sessions.sessionsOfConnection(node.connectionId)[0];
    if (!session) { return; }
    const { columns } = await session.driver.describeTable(ref.schema, ref.name);
    const cols = columns.map((c) => `  ${c.name.toLowerCase()}`).join(',\n');
    const doc = await vscode.workspace.openTextDocument({
      language: 'sqladmin-sql',
      content: `SELECT\n${cols}\n  FROM ${ref.schema}.${ref.name.toLowerCase()}\n WHERE 1 = 1;\n`,
    });
    await vscode.window.showTextDocument(doc, { preview: false });
  });
  reg('sqladmin.generateInsert', async (node) => {
    const ref: DbObjectRef | undefined = node?.kind === 'object' ? node.ref : undefined;
    if (!ref) { return; }
    const session = sessions.sessionsOfConnection(node.connectionId)[0];
    if (!session) { return; }
    const { columns } = await session.driver.describeTable(ref.schema, ref.name);
    const cols = columns.map((c) => c.name.toLowerCase()).join(', ');
    const vals = columns.map((c) => `:${c.name.toLowerCase().replace(/_(.)/g, (_m, g) => g.toUpperCase())}`).join(', ');
    const binds = columns.map((c) => `  ${(c.name.toLowerCase().replace(/_(.)/g, (_m, g) => g.toUpperCase()))} ${c.dataType}${c.nullable ? '' : ' NOT NULL'}`).join('\n');
    const doc = await vscode.workspace.openTextDocument({
      language: 'sqladmin-sql',
      content: `INSERT INTO ${ref.schema}.${ref.name.toLowerCase()} (${cols})\nVALUES (${vals});\n\n/* 绑定变量：\n${binds}\n*/\n`,
    });
    await vscode.window.showTextDocument(doc, { preview: false });
  });
  reg('sqladmin.refreshTree', () => { completion.invalidate(); tree.refresh(); });
  reg('sqladmin.showOutputChannel', () => output.show());

  // 测试/演示 API（集成测试使用）
  const api = {
    sessions, store, tree, output, windowKinds, objectBrowser,
    openTypedWindowWith,
    createSessionFor: async (cfg: ConnectionConfig) => ensureSession(sessions, cfg, tree),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (module.exports as any).sqladminApi = api;
  return api;
}

export function deactivate(): void {
  /* 会话清理由各 driver close 处理 */
}

/* ======================= 辅助函数 ======================= */

let gStore: ConnectionStore;
let gTree: { refresh(): void };
let gBrowser: { activeSession(): SessionInfo | undefined } | undefined;

function fetchRows(): number {
  return vscode.workspace.getConfiguration('sqladmin').get('defaultFetchRows') ?? 500;
}

async function pickConnection(store: ConnectionStore): Promise<ConnectionConfig | undefined> {
  const all = await store.list();
  if (all.length === 0) {
    vscode.window.showInformationMessage('SQLAdmin: 尚无保存的连接，请先新建连接');
    await vscode.commands.executeCommand('sqladmin.addConnection');
    return undefined;
  }
  const picks = all.map((c) => ({ label: c.name, description: c.type, cfg: c }));
  const sel = await vscode.window.showQuickPick(picks, { placeHolder: '选择连接' });
  return sel?.cfg;
}

async function ensureSession(sessions: SessionManager, cfg: ConnectionConfig, tree: { refresh(): void } | undefined) {
  const existing = sessions.sessionsOfConnection(cfg.id);
  if (existing.length > 0) { return existing[0]; }
  try {
    const s = await sessions.openSession(cfg);
    (tree ?? gTree)?.refresh();
    return s;
  } catch (e) {
    vscode.window.showErrorMessage(`SQLAdmin: 连接失败 ${cfg.name} — ${String(e)}`);
    gTree?.refresh();
    return undefined;
  }
}

/** 取执行文本：有非空选区时仅取选中部分（选区执行），否则整篇 */
function executableText(editor: vscode.TextEditor): { text: string; baseOffset: number } {
  if (editor.selection && !editor.selection.isEmpty) {
    return { text: editor.document.getText(editor.selection), baseOffset: editor.document.offsetAt(editor.selection.start) };
  }
  return { text: editor.document.getText(), baseOffset: 0 };
}

/** Test/Debug 窗口语义：执行 PL/SQL 块（有选区时仅执行选中块），:绑定变量 询问值，DBMS_OUTPUT 随结果面板回收 */
async function runTestWindow(editor: vscode.TextEditor, session: SessionInfo, sessions: SessionManager, output: vscode.OutputChannel): Promise<void> {
  const text = executableText(editor).text.trim();
  if (!text) { vscode.window.showInformationMessage('SQLAdmin: Test 窗口为空（或未选中代码）'); return; }
  const binds = extractBinds(text);
  const values: Record<string, unknown> = {};
  const cached = bindValueCache.get(session.id) ?? {};
  for (const b of binds) {
    const input = await vscode.window.showInputBox({ prompt: `Test 窗口绑定变量 :${b}`, value: String(cached[b] ?? ''), ignoreFocusOut: true });
    if (input === undefined) { vscode.window.showInformationMessage('SQLAdmin: 已取消执行（绑定变量未赋值）'); return; }
    values[b] = input === '' ? null : (isNaN(Number(input)) ? input : Number(input));
  }
  if (binds.length > 0) { bindValueCache.set(session.id, { ...cached, ...values }); }
  const t0 = Date.now();
  const res = await session.driver.execute(text, values, { maxRows: fetchRows() });
  const logs: string[] = [];
  if (res.error) {
    logs.push(`✗ ${res.error}`);
    if (isConnectionError(res.error)) { await sessions.handleConnectionError(session.id, res.error); }
  } else {
    logs.push(`✓ PL/SQL 块执行完成 · ${res.durationMs} ms`);
  }
  if (res.dbmsOutput?.length) { logs.push(...res.dbmsOutput.map((l: string) => `DBMS_OUTPUT: ${l}`)); }
  output.appendLine(`[${session.connectionName}] TEST ${res.error ? '✗' : '✓'} (${Date.now() - t0}ms)`);
  const panel = ResultsPanel.forKey(editor.document.uri.toString(), session.id, sessions, async () => undefined);
  panel.setReloadContext(async () => undefined, '');
  await panel.showResults([], logs);
}

/** Command 窗口语义：SQL*Plus 风格整缓冲执行——DESC/EXEC 命令翻译，其余语句顺序执行（有选区时仅执行选中部分） */
async function runCommandWindow(editor: vscode.TextEditor, session: SessionInfo, sessions: SessionManager, output: vscode.OutputChannel): Promise<void> {
  const text = executableText(editor).text;
  const cmds = splitCommandBuffer(text);
  if (cmds.length === 0) { vscode.window.showInformationMessage('SQLAdmin: Command 窗口为空（或仅注释）'); return; }
  const logs: string[] = [];
  const results: import('./driver/types').QueryResult[] = [];
  let cancelled = false;
  let lastSelectCtx: { sql: string; binds: Record<string, unknown> } | undefined;
  for (const c of cmds) {
    if (cancelled) { break; }
    if (c.kind === 'describe') {
      try {
        const target = (c.owner ? `${c.owner}.` : '') + c.object;
        const { columns } = await session.driver.describeTable(c.owner ?? session.driver.currentSchema, c.object);
        logs.push(describeTableText(target, columns));
      } catch (e: any) {
        logs.push(`✗ DESC 失败: ${e.message ?? String(e)}`);
      }
      continue;
    }
    const stmt = c.kind === 'exec' ? `BEGIN\n  ${c.stmt};\nEND;` : c.sql;
    // 绑定变量（与 SQL/Test 窗口同缓存）
    const binds = extractBinds(stmt);
    const values: Record<string, unknown> = {};
    const cached = bindValueCache.get(session.id) ?? {};
    for (const b of binds) {
      const input = await vscode.window.showInputBox({ prompt: `Command 窗口绑定变量 :${b}`, value: String(cached[b] ?? ''), ignoreFocusOut: true });
      if (input === undefined) { logs.push(`✗ 已取消（:${b} 未赋值）`); cancelled = true; break; }
      values[b] = input === '' ? null : (isNaN(Number(input)) ? input : Number(input));
    }
    if (binds.length > 0 && !cancelled) { bindValueCache.set(session.id, { ...cached, ...values }); }
    if (cancelled) { break; }
    const res = await session.driver.execute(stmt, values, { page: { offset: 0, limit: fetchRows() } });
    results.push(res);
    if (res.error) {
      logs.push(`✗ ${res.error}`);
      if (isConnectionError(res.error)) {
        await sessions.handleConnectionError(session.id, res.error);
        break;
      }
    } else if (res.kind === 'SELECT') {
      lastSelectCtx = { sql: stmt, binds: values };
      logs.push(`✓ ${res.kind} · ${res.rows?.length ?? 0} 行 · ${res.durationMs} ms`);
    } else {
      logs.push(`✓ ${res.kind} · ${res.message ?? ''} · ${res.durationMs} ms`);
    }
    if (res.dbmsOutput?.length) { logs.push(...res.dbmsOutput.map((l: string) => `DBMS_OUTPUT: ${l}`)); }
  }
  output.appendLine(`[${session.connectionName}] COMMAND ${logs.length} 条输出（${editor.document.uri.toString()}）`);
  const panel = ResultsPanel.forKey(editor.document.uri.toString(), session.id, sessions, async () => undefined);
  panel.setReloadContext(async () => undefined, '');
  panel.setPageContext(lastSelectCtx
    ? { sql: lastSelectCtx.sql, binds: lastSelectCtx.binds, pageSize: fetchRows() }
    : undefined);
  await panel.showResults(results, logs);
}

/** 执行计划窗口：EXPLAIN PLAN + DBMS_XPLAN，只读文档并排展示（估算计划） */
async function runExplainWindow(editor: vscode.TextEditor, session: SessionInfo, output: vscode.OutputChannel): Promise<void> {
  if (!session.driver.capabilities.supportsExplainPlan) {
    vscode.window.showInformationMessage('SQLAdmin: 当前驱动不支持执行计划——请使用 Oracle 连接');
    return;
  }
  const doc = editor.document;
  const text = doc.getText();
  const stmt = (editor.selection && !editor.selection.isEmpty)
    ? doc.getText(editor.selection)
    : statementAt(text, doc.offsetAt(editor.selection.active))?.text;
  if (!stmt) { vscode.window.showInformationMessage('SQLAdmin: 光标处未找到语句'); return; }
  const clean = stmt.trim().replace(/;+\s*$/, '');
  const explain = await session.driver.execute(`EXPLAIN PLAN FOR ${clean}`, {}, { preferEditable: false });
  if (explain.error) { vscode.window.showErrorMessage(`SQLAdmin: ${explain.error}`); return; }
  const plan = await session.driver.execute(
    `SELECT PLAN_TABLE_OUTPUT FROM TABLE(DBMS_XPLAN.DISPLAY(NULL, NULL, 'TYPICAL'))`,
    {}, { preferEditable: false, maxRows: 1000 },
  );
  if (plan.error) { vscode.window.showErrorMessage(`SQLAdmin: ${plan.error}`); return; }
  const planText = (plan.rows ?? []).map((r) => String(r[0] ?? '')).join('\n');
  const content = `-- 执行计划（EXPLAIN PLAN · 优化器估算，非实际运行统计）\n-- 语句: ${clean.replace(/\s+/g, ' ').slice(0, 160)}\n\n${planText}\n`;
  const show = await vscode.workspace.openTextDocument({ language: 'sqladmin-sql', content });
  await vscode.window.showTextDocument(show, { viewColumn: vscode.ViewColumn.Beside, preview: true });
  output.appendLine(`[${session.connectionName}] EXPLAIN PLAN ✓ (${(plan.rows ?? []).length} 行计划)`);
}

/** 程序窗口：整文件编译（CREATE OR REPLACE...），失败按 USER_ERRORS 行号标红诊断 */
async function runProgramWindow(editor: vscode.TextEditor, session: SessionInfo, output: vscode.OutputChannel,
  compileDiags?: vscode.DiagnosticCollection): Promise<void> {
  const doc = editor.document;
  const text = doc.getText().trim();
  if (!text) { vscode.window.showInformationMessage('SQLAdmin: 程序窗口为空'); return; }
  const res = await session.driver.execute(text, {}, { preferEditable: false });
  const uri = doc.uri;
  const fileName = uri.path.split('/').pop() ?? uri.toString();
  // 注意：带编译错误的 CREATE OR REPLACE 在 OCI 层可能"成功"（对象 INVALID、错误仅在 USER_ERRORS），
  // 因此无论 execute 是否报错都必须查 USER_ERRORS 判定编译结果
  const errs = await session.driver.execute(
    `SELECT name, type, line, position, SUBSTR(text, 1, 400) FROM user_errors ORDER BY sequence`,
    {}, { preferEditable: false, maxRows: 200 },
  );
  const errRows = (errs.rows ?? []) as unknown[][];
  if (!res.error && errRows.length === 0) {
    compileDiags?.set(uri, []);
    const okLogs = [`✓ 编译成功（${fileName}） · ${res.durationMs} ms`];
    if (res.dbmsOutput?.length) { okLogs.push(...res.dbmsOutput.map((l) => `DBMS_OUTPUT: ${l}`)); }
    output.appendLine(`[${session.connectionName}] COMPILE ✓ ${fileName}`);
    vscode.window.showInformationMessage(`SQLAdmin: ✓ 编译成功（${fileName}）`);
    return;
  }
  // 失败：USER_ERRORS 提供行/列号（诊断标红数据源）
  const diags: vscode.Diagnostic[] = [];
  const logs: string[] = res.error ? [`✗ ${res.error}`] : ['✗ 编译错误（对象状态 INVALID）'];
  if (!errs.error) {
    for (const row of errRows) {
      const [name, type, line, pos, msg] = row as [string, string, number, number, string];
      const message = String(msg ?? '').trim();
      logs.push(`${type} ${name} · 第 ${line} 行第 ${pos} 列: ${message}`);
      const l = Math.min(Math.max(0, Number(line) - 1), doc.lineCount - 1);
      const c = Math.max(0, Number(pos) - 1);
      const lineText = doc.lineAt(l).text;
      diags.push(new vscode.Diagnostic(
        new vscode.Range(l, Math.min(c, lineText.length), l, Math.max(c + 1, lineText.length)),
        message, vscode.DiagnosticSeverity.Error,
      ));
    }
  }
  compileDiags?.set(uri, diags);
  output.appendLine(`[${session.connectionName}] COMPILE ✗ ${fileName}（${diags.length} 处错误）`);
  for (const l of logs) { output.appendLine(`  ${l}`); }
  vscode.window.showErrorMessage(`SQLAdmin: 编译失败（${diags.length} 处错误，已按行号标红——查看「问题」面板或编辑器红色波浪线）`);
}

async function pickActiveSession(sessions: SessionManager) {
  const key = vscode.window.activeTextEditor?.document.uri.toString();
  const active = sessions.active(key) ?? gBrowser?.activeSession() ?? sessions.all()[0];
  if (active) { return active; }
  vscode.window.showInformationMessage('SQLAdmin: 无可用数据库连接——请先在对象浏览器中连接，或创建新连接');
  void vscode.commands.executeCommand('sqladmin.addConnection');
  return undefined;
}

const bindValueCache = new Map<string, Record<string, unknown>>();

/** 连接类错误（会话不可用）：ORA-03113/03114 断连、超时、TNS 丢失等 */
function isConnectionError(message: string): boolean {
  return /ORA-(0311[0-9]|1254[0-9]|1257[0-9]|12170|28547)|NJS-\d+|connection\s+(terminat|closed|reset)|not\s+connected/i.test(message);
}

async function runInEditor(sessions: SessionManager, output: vscode.OutputChannel, mode: 'statement' | 'script',
  windowKinds?: ReadonlyMap<string, WindowKind>, compileDiags?: vscode.DiagnosticCollection): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) { vscode.window.showInformationMessage('SQLAdmin: 请先打开 SQL 窗口/文件'); return; }
  const session = await pickActiveSession(sessions);
  if (!session) { return; }
  const doc = editor.document;
  const text = doc.getText();
  const panelKey = doc.uri.toString();
  const kind = windowKindForUri(panelKey, windowKinds);
  if (kind === 'test' || kind === 'debug') { return runTestWindow(editor, session, sessions, output); }
  if (kind === 'command') { return runCommandWindow(editor, session, sessions, output); }
  if (kind === 'explain') { return runExplainWindow(editor, session, output); }
  if (kind === 'program') { return runProgramWindow(editor, session, output, compileDiags); }

  let statements: { text: string; startOffset: number }[];
  let baseOffset = 0; // 选区执行时语句偏移相对选区起点，行号需加上起点换算
  if (mode === 'statement') {
    if (editor.selection && !editor.selection.isEmpty) {
      // 选区执行：只执行选中代码
      statements = [{ text: doc.getText(editor.selection), startOffset: 0 }];
      baseOffset = doc.offsetAt(editor.selection.start);
    } else {
      const offset = doc.offsetAt(editor.selection.active);
      const stmt = statementAt(text, offset);
      if (!stmt) { vscode.window.showInformationMessage('SQLAdmin: 光标处未找到可执行的语句'); return; }
      statements = [stmt];
    }
  } else {
    // 脚本执行：有选区时仅按脚本语义执行选中部分
    const scriptText = (editor.selection && !editor.selection.isEmpty) ? doc.getText(editor.selection) : text;
    if (editor.selection && !editor.selection.isEmpty) { baseOffset = doc.offsetAt(editor.selection.start); }
    statements = splitSql(scriptText).filter((s) => s.text.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim().length > 0);
    if (statements.length === 0) { vscode.window.showInformationMessage('SQLAdmin: 未发现可执行语句'); return; }
  }
  return runSqlStatements(editor, session, sessions, output, statements.map((s) => ({ ...s, startOffset: baseOffset + s.startOffset })));
}

/**
 * 语句执行核心：绑定变量询问 → 顺序执行 → 结果面板（下方分栏）展示。
 * 供 runInEditor（语句/脚本/选区）与行号区执行镜头（runStatementIn）复用；
 * statements 的 startOffset 须为文档绝对偏移（供行号提示）。
 */
async function runSqlStatements(editor: vscode.TextEditor, session: SessionInfo, sessions: SessionManager, output: vscode.OutputChannel,
  statements: Array<{ text: string; startOffset: number }>, summary?: { executed: number; errors: string[] }): Promise<void> {
  const text = editor.document.getText();
  const panelKey = editor.document.uri.toString();
  const driver = session.driver;
  const maxRows = fetchRows();
  const results: import('./driver/types').QueryResult[] = [];
  const logs: string[] = [];
  let stopOnError = true;
  let lastSelectCtx: { sql: string; binds: Record<string, unknown> } | undefined;

  for (const stmt of statements) {
    const lineNo = text.slice(0, stmt.startOffset).split('\n').length;
    const t0 = Date.now();
    // 绑定变量（F2-08）
    const binds = extractBinds(stmt.text);
    const values: Record<string, unknown> = {};
    const cached = bindValueCache.get(session.id) ?? {};
    for (const b of binds) {
      const input = await vscode.window.showInputBox({
        prompt: `绑定变量 :${b}（语句第 ${lineNo} 行）`,
        value: String(cached[b] ?? ''),
        ignoreFocusOut: true,
      });
      if (input === undefined) { logs.push(`✗ 已取消（:${b} 未赋值）`); return; }
      values[b] = input === '' ? null : (isNaN(Number(input)) ? input : Number(input));
    }
    if (binds.length > 0) { bindValueCache.set(session.id, { ...cached, ...values }); }

    const res = await driver.execute(stmt.text, values, { page: { offset: 0, limit: maxRows } });
    results.push(res);
    if (res.error) {
      logs.push(`✗ 语句 ${logs.length + 1} (第 ${lineNo} 行): ${res.error}`);
      if (isConnectionError(res.error)) {
        // 连接类错误：会话不可用，按默认策略回滚未提交更改并关闭（F3-09）
        logs.push('⚠ 连接错误：未提交更改已按默认策略回滚，会话已关闭');
        await sessions.handleConnectionError(session.id, res.error);
        break;
      }
      if (stopOnError) { break; }
    } else if (res.kind === 'SELECT') {
      lastSelectCtx = { sql: stmt.text, binds: values };
      logs.push(`✓ 语句 ${logs.length + 1} (第 ${lineNo} 行): ${res.kind} · ${res.rows?.length ?? 0} 行 · ${res.durationMs} ms`);
    } else {
      logs.push(`✓ 语句 ${logs.length + 1} (第 ${lineNo} 行): ${res.kind} · ${res.message ?? ''} · ${res.durationMs} ms`);
    }
    if (res.dbmsOutput?.length) { logs.push(...res.dbmsOutput.map((l: string) => `DBMS_OUTPUT: ${l}`)); }
    output.appendLine(`[${session.connectionName}] ${res.error ? '✗' : '✓'} ${stmt.text.slice(0, 80)} (${Date.now() - t0}ms)`);
  }

  // 重跑/续批均带原绑定变量（此前重跑丢失 binds）
  const reloadFn = async () => {
    if (!lastSelectCtx) { return undefined; }
    return driver.execute(lastSelectCtx.sql, lastSelectCtx.binds, { page: { offset: 0, limit: maxRows } });
  };
  if (summary) {
    summary.executed = results.filter((r) => !r.error).length;
    summary.errors = results.filter((r) => r.error).map((r) => r.error ?? 'unknown');
  }
  const panel = ResultsPanel.forKey(panelKey, session.id, sessions, reloadFn);
  panel.setReloadContext(reloadFn, lastSelectCtx?.sql ?? '');
  panel.setPageContext(lastSelectCtx
    ? { sql: lastSelectCtx.sql, binds: lastSelectCtx.binds, pageSize: maxRows }
    : undefined);
  await panel.showResults(results, logs);
  const errs = results.filter((r) => r.error);
  if (errs.length > 0) {
    vscode.window.showErrorMessage(`SQLAdmin: ${errs[0].error}`);
  }
}

function refreshAllResults(sessions: SessionManager): void {
  for (const s of sessions.all()) {
    for (const [key] of s.changesets) {
      ResultsPanel.find(key)?.refreshCounts();
    }
  }
}

/* ---------------- 连接向导（F1-01/03/05） ---------------- */


