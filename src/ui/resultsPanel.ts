/**
 * 结果面板（Webview 薄壳）：面板生命周期 + 消息协议 + 导出流程。
 * HTML/脚本生成在纯函数层 resultsGridHtml.ts（虚拟滚动网格，F2-04）；
 * 分批取数：webview fetchMore → OFFSET/FETCH 续批 → append 消息追加（不整页重建）。
 */
import * as vscode from 'vscode';
import * as path from 'path';
import { QueryResult } from '../driver/types';
import { SessionManager, SessionInfo } from '../sessions/sessionManager';
import { createWriter, ExportFormat, defaultExportOptions, columnNames } from '../core/exporters';
import { generateChangesetPreview } from '../core/changeset';
import { buildResultsHtml, toGridRows, nullishSentinel, PanelState } from './resultsGridHtml';

/** 分批取数上下文（每次 showResults/reload 后由 setPageContext 重设） */
interface PageSpec { sql: string; binds: Record<string, unknown>; pageSize: number; preferEditable?: boolean }

export class ResultsPanel {
  private static panels = new Map<string, ResultsPanel>();
  readonly panel: vscode.WebviewPanel;
  private state!: PanelState;
  private originalRows: Map<string, string[]> = new Map(); // key → 原始值（字符串化）
  private nextNewKey = 1;
  /** 续批取数：spec 常驻（reload 后沿用），pageCtx.offset 随加载进度推进 */
  private pageSpec: PageSpec | undefined;
  private pageCtx: PageSpec & { offset: number } | undefined;
  private fetching = false;

  private constructor(
    private key: string,
    private sessionId: string,
    private sessions: SessionManager,
    private resultContext: { schema?: string; table: string } | undefined,
    private reload: () => Promise<QueryResult | undefined>,
  ) {
    // 下方分栏展示（PL/SQL Developer 风格）：结果固定在 SQL 编辑器下方的编辑组。
    // ViewColumn 无 Below 符号值——先在当前组激活，再经布局命令下放（dockBelow），不抢占编辑器焦点
    const shortLabel = key.replace(/^[a-z]+:/i, '').split(/[\\/]/).pop()?.split('?')[0] || key;
    this.panel = vscode.window.createWebviewPanel(
      'sqladmin.results',
      `结果 · ${shortLabel}`,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      { enableScripts: true, retainContextWhenHidden: true },
    );
    void this.dockBelow();
    this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m));
    this.panel.onDidDispose(() => ResultsPanel.panels.delete(key));
  }

  /** 把面板下放到当前编辑组的下方分栏（已有下方组则并入堆叠），并把焦点还给上方编辑组 */
  private async dockBelow(): Promise<void> {
    try {
      if (!this.panel.active) { this.panel.reveal(); }
      await vscode.commands.executeCommand('workbench.action.moveEditorToBelowGroup');
      await vscode.commands.executeCommand('workbench.action.focusAboveGroup');
    } catch {
      /* 布局命令不可用时保持当前组（仅展示位置差异，不影响功能） */
    }
  }

  static forKey(key: string, sessionId: string, sessions: SessionManager,
    reload: () => Promise<QueryResult | undefined>): ResultsPanel {
    let p = ResultsPanel.panels.get(key);
    if (p && p.sessionId === sessionId) { p.panel.reveal(undefined, true); return p; }
    if (p) { p.panel.dispose(); }
    p = new ResultsPanel(key, sessionId, sessions, undefined, reload);
    ResultsPanel.panels.set(key, p);
    return p;
  }

  static find(key: string): ResultsPanel | undefined { return ResultsPanel.panels.get(key); }

  /** 展示一次执行的全部结果（多结果集 + 脚本日志 + DBMS_OUTPUT） */
  async showResults(results: QueryResult[], scriptLog: string[]): Promise<void> {
    const errs = results.filter((r) => r.error).map((r) => r.error);
    const first = results.find((r) => r.kind === 'SELECT' && !r.error) ?? results[0];
    this.resultContext = first?.editable ? { schema: first.editable.schema, table: first.editable.table } : undefined;
    this.setStateFromResult(first, results, scriptLog, errs[0]);
  }

  private setStateFromResult(res: QueryResult | undefined, all: QueryResult[], scriptLog: string[], lastError?: string): void {
    const cfg = vscode.workspace.getConfiguration('sqladmin');
    const nullText: string = cfg.get('results.nullText') ?? '(NULL)';
    const autoFetch: boolean = cfg.get('results.autoFetchMore') ?? true;
    const maxLoaded: number = cfg.get('results.maxLoadedRows') ?? 100000;
    const session = this.sessions.get(this.sessionId);
    const readOnlyConn = session?.driver.config.readOnly;
    this.originalRows.clear();
    let columns: PanelState['columns'] = [];
    let rows: PanelState['rows'] = [];
    let editable = false;
    let readOnlyReason: string | undefined;
    if (res && res.kind === 'SELECT' && res.columns && res.rows) {
      const rowIdCol = res.editable?.rowIdColumn;
      const rowIdIdx = rowIdCol ? res.columns.findIndex((c) => c.name === rowIdCol) : -1;
      columns = res.columns
        .map((c) => ({ name: c.name, dataType: c.dataType, numeric: /^number|binary_double|binary_float/i.test(c.dataType) }))
        .filter((_, i) => i !== rowIdIdx);
      if (!res.editable) {
        readOnlyReason = '结果非单表可定位查询（JOIN/聚合等），只读';
      } else if (readOnlyConn) {
        readOnlyReason = '只读连接（F1-06），编辑已禁用';
      } else {
        editable = true;
      }
      const conv = toGridRows(res, 0);
      rows = conv.rows;
      for (const o of conv.originals) { this.originalRows.set(o.key, o.vals); }
    }
    const dbmsOutput = all.flatMap((r) => r.dbmsOutput ?? []);
    const changes = this.safeChangeset();
    this.state = {
      title: res?.editable ? `${res.editable.schema ? res.editable.schema + '.' : ''}${res.editable.table}` : (res?.kind ?? '结果'),
      editable,
      readOnlyReason,
      columns,
      rows,
      nullText,
      truncated: !!res?.truncated,
      limitReached: rows.length >= maxLoaded,
      autoFetch,
      totalRows: res?.rowCount ?? rows.length,
      durationMs: res?.durationMs ?? 0,
      dbmsOutput,
      scriptLog,
      changesCount: changes?.size ?? 0,
      lastError: lastError ?? (res?.error),
    };
    // showResults/reload 均经此重置网格：续批 offset 从当前已加载量重新起步（pageSpec 由 setPageContext 更新）
    this.pageCtx = this.pageSpec ? { ...this.pageSpec, offset: rows.length } : undefined;
    this.render();
  }

  refreshCounts(): void {
    if (!this.state) { return; }
    this.state.changesCount = this.safeChangeset()?.size ?? 0;
    this.render();
  }

  private safeChangeset() {
    try { return this.sessions.changeset(this.sessionId, this.key); } catch { return undefined; }
  }

  private render(): void {
    const cs = this.safeChangeset();
    const summary = cs?.summary() ?? { updates: 0, inserts: 0, deletes: 0 };
    this.panel.webview.html = buildResultsHtml(this.state, summary);
  }

  /** 续批上下文：showResults 后由执行入口设置；传 undefined 清除（无 SELECT 的面板不可续批） */
  setPageContext(spec: PageSpec | undefined): void {
    this.pageSpec = spec;
    this.pageCtx = spec ? { ...spec, offset: this.state?.rows.length ?? 0 } : undefined;
  }


  private async onMessage(m: { type: string; key?: string; colIdx?: number; value?: unknown; message?: string }): Promise<void> {
    const session = this.sessions.get(this.sessionId);
    if (!session) {
      vscode.window.showErrorMessage('SQLAdmin: 会话已关闭');
      return;
    }
    const cs = this.sessions.changeset(this.sessionId, this.key);
    const ctx = this.resultContext;
    switch (m.type) {
      case 'cellEdit': {
        if (!ctx || !m.key || m.colIdx === undefined) { return; }
        const row = this.state.rows.find((r) => r.key === m.key);
        if (!row) { return; }
        const colName = this.state.columns[m.colIdx]?.name;
        if (!colName) { return; }
        if (row.isNew) {
          // 新行：值并入对应 INSERT 变更
          this.pendingNewRows ??= new Map();
          const vals = this.pendingNewRows.get(m.key) ?? {};
          vals[colName] = m.value;
          this.pendingNewRows.set(m.key, vals);
          row.cells[m.colIdx] = { v: m.value === null ? '' : String(m.value), state: 'normal', isNull: m.value === null };
          this.pushState();
          return;
        }
        const oldRaw = this.originalRows.get(m.key)?.[m.colIdx + 1]; // [0] 为 __ROWID__
        const oldVal = parseOld(oldRaw, this.state.columns[m.colIdx].numeric);
        cs.addUpdate(ctx.schema, ctx.table, m.key, colName, oldVal, m.value);
        row.cells[m.colIdx] = { v: m.value === null ? '' : String(m.value), state: 'mod', isNull: m.value === null };
        this.pushState();
        break;
      }
      case 'cellEditError':
        vscode.window.showErrorMessage(`SQLAdmin: ${m.message ?? '类型校验失败'}`);
        break;
      case 'addRow': {
        if (!ctx) { return; }
        const key = `NEW-${this.nextNewKey++}`;
        const cells = this.state.columns.map((c) => ({ v: '', state: 'normal' as const, isNull: true }));
        this.state.rows.push({ key, isNew: true, deleted: false, cells, selected: false });
        const values: Record<string, unknown> = {};
        this.state.columns.forEach((c) => { values[c.name] = null; });
        cs.addInsertWithKey(ctx.schema, ctx.table, key, values);
        // 新行的值在提交前由 cellEditOnNew 更新
        this.pendingNewRows = this.pendingNewRows ?? new Map();
        this.pendingNewRows.set(key, values);
        this.pushState();
        break;
      }
      case 'deleteRows': {
        if (!ctx) { return; }
        const targets = this.state.rows.filter((r) => r.selected && !r.deleted);
        if (targets.length === 0) { vscode.window.showInformationMessage('SQLAdmin: 请先点击选中要删除的行'); return; }
        for (const r of targets) {
          r.deleted = true;
          if (r.isNew) {
            // 删除待提交的新增行 ⇒ 撤销对应 INSERT 变更并移除本地行
            cs.addDelete(ctx.schema, ctx.table, r.key);
            this.pendingNewRows?.delete(r.key);
            this.state.rows = this.state.rows.filter((x) => x.key !== r.key);
          } else {
            cs.addDelete(ctx.schema, ctx.table, r.key);
          }
        }
        this.pushState();
        break;
      }
      case 'undoCell': {
        const sel = this.state.rows.find((r) => r.selected);
        if (!sel) { vscode.window.showInformationMessage('SQLAdmin: 请先选中包含已修改单元格的行'); return; }
        cs.undoCell(sel.key);
        const orig = this.originalRows.get(sel.key);
        if (orig) {
          sel.cells = orig
            .filter((_, i) => i !== 0)
            .map((v, i) => ({ v: v === nullishSentinel ? '' : v, state: 'normal' as const, isNull: v === nullishSentinel }));
        }
        this.pushState();
        break;
      }
      case 'preview': {
        const doc = await vscode.workspace.openTextDocument({ language: 'sqladmin-sql', content: generateChangesetPreview([...cs.all]) });
        await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true });
        break;
      }
      case 'commit': {
        if (cs.isEmpty) { return; }
        // 新行的值合并进 INSERT 变更
        this.mergeNewRowValues(cs);
        const summary = cs.summary();
        const pick = await vscode.window.showWarningMessage(
          `提交 ${cs.size} 项更改（UPDATE ${summary.updates} + INSERT ${summary.inserts} + DELETE ${summary.deletes}）并 COMMIT？`,
          { modal: true },
          '提交',
        );
        if (pick !== '提交') { return; }
        const r = await this.sessions.commit(this.sessionId);
        if (r.ok) {
          vscode.window.showInformationMessage(`SQLAdmin: ${r.message}`);
          await this.reloadAndReshow();
        } else {
          vscode.window.showErrorMessage(`SQLAdmin: ${r.message}`);
          this.pushState();
        }
        break;
      }
      case 'rollbackConfirm': {
        if (cs.isEmpty) { return; }
        const pick = await vscode.window.showWarningMessage(
          `回滚并丢弃全部 ${cs.size} 项未提交更改？`,
          { modal: true },
          '回滚',
        );
        if (pick !== '回滚') { return; }
        const r = await this.sessions.rollback(this.sessionId);
        vscode.window[r.ok ? 'showInformationMessage' : 'showErrorMessage'](`SQLAdmin: ${r.message}`);
        await this.reloadAndReshow();
        break;
      }
      case 'export':
        await this.exportFlow(session);
        break;
      case 'fetchMore':
        await this.handleFetchMore(session);
        break;
      case 'refresh':
        await this.reloadAndReshow();
        break;
    }
  }

  private pendingNewRows: Map<string, Record<string, unknown>> | undefined;

  /** 新行单元格编辑目前经由 cellEdit 到达（key 为 NEW-*），把值写入 INSERT 变更 */
  private mergeNewRowValues(cs: ReturnType<SessionManager['changeset']>): void {
    if (!this.pendingNewRows) { return; }
    for (const [key, values] of this.pendingNewRows) {
      const ins = [...cs.all].find(
        (c) => c.kind === 'insert' && (c as unknown as { __rowKey?: string }).__rowKey === key,
      ) as Extract<import('../driver/types').RowChange, { kind: 'insert' }> & { __rowKey?: string } | undefined;
      if (ins) { ins.values = { ...values }; }
    }
  }

  private async reloadAndReshow(): Promise<void> {
    this.pendingNewRows?.clear();
    this.nextNewKey = 1;
    const res = await this.reload();
    this.setStateFromResult(res, res ? [res] : [], []);
  }

  /**
   * 续批（F2-04）：OFFSET/FETCH 重查下一批并 append 追加到网格。
   * 成功与失败都必须回 append 消息——webview 的 pendingFetch 防重入依赖回包复位。
   */
  private async handleFetchMore(session: SessionInfo): Promise<void> {
    const ctx = this.pageCtx;
    if (!ctx || this.fetching) { return; }
    if (!this.state.truncated || this.state.limitReached) {
      this.panel.webview.postMessage({ type: 'append', rows: [], truncated: this.state.truncated, limitReached: this.state.limitReached });
      return;
    }
    this.fetching = true;
    try {
      const res = await session.driver.execute(ctx.sql, ctx.binds, {
        page: { offset: ctx.offset, limit: ctx.pageSize },
        ...(ctx.preferEditable !== undefined ? { preferEditable: ctx.preferEditable } : {}),
      });
      if (res.error) {
        this.state.lastError = res.error;
        this.panel.webview.postMessage({ type: 'append', rows: [], truncated: this.state.truncated, limitReached: this.state.limitReached, error: res.error });
        return;
      }
      const conv = toGridRows(res, this.state.rows.length);
      for (const o of conv.originals) { this.originalRows.set(o.key, o.vals); }
      this.state.rows.push(...conv.rows);
      ctx.offset += conv.rows.length;
      this.state.truncated = !!res.truncated;
      const maxLoaded: number = vscode.workspace.getConfiguration('sqladmin').get('results.maxLoadedRows') ?? 100000;
      this.state.limitReached = this.state.rows.length >= maxLoaded;
      this.panel.webview.postMessage({ type: 'append', rows: conv.rows, truncated: this.state.truncated, limitReached: this.state.limitReached });
    } finally {
      this.fetching = false;
    }
  }

  private async exportFlow(session: SessionInfo): Promise<void> {
    const fmtPick = await vscode.window.showQuickPick(
      [
        { label: 'CSV', value: 'csv' }, { label: 'XLSX (Excel)', value: 'xlsx' },
        { label: 'JSON', value: 'json' }, { label: 'INSERT 语句', value: 'insert' }, { label: 'HTML 报表', value: 'html' },
      ].map((x) => ({ label: x.label, description: x.value })),
      { placeHolder: '选择导出格式' },
    );
    if (!fmtPick) { return; }
    const format = (fmtPick.description ?? 'csv') as ExportFormat;
    const rangePick = await vscode.window.showQuickPick(
      [
        { label: '全部行（流式重查）', value: 'all' },
        { label: `已加载的 ${this.state.rows.length} 行`, value: 'loaded' },
      ],
      { placeHolder: '导出范围' },
    );
    if (!rangePick) { return; }
    const defaultName = `${(this.resultContext?.table ?? 'result').toLowerCase()}_${new Date().toISOString().slice(0, 10)}.${extOf(format)}`;
    const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(require('os').homedir(), defaultName)) });
    if (!target) { return; }
    const columns = this.state.columns.map((c) => c.name);
    const opts = { ...defaultExportOptions };
    const writer = createWriter(format, target.fsPath, opts, columns, this.resultContext ? `${this.resultContext.schema ? this.resultContext.schema + '.' : ''}${this.resultContext.table}` : undefined);
    await writer.writeHeader(columns);
    try {
      if (rangePick.value === 'loaded') {
        for (const r of this.state.rows.filter((x) => !x.isNew && !x.deleted)) {
          await writer.writeRow(r.cells.map((c, i) => (c.isNull ? null : (this.state.columns[i]?.numeric ? Number(c.v || 0) || null : c.v))));
        }
      } else {
        const sql = this.lastSql;
        if (!sql) { vscode.window.showErrorMessage('SQLAdmin: 无法重查（原始语句不可用）'); return; }
        const batch: number = vscode.workspace.getConfiguration('sqladmin').get('export.batchSize') ?? 5000;
        await session.driver.executeStream(sql, {}, batch, async (rows) => {
          // BLOB/RAW（fetchAsBuffer）导出为 hex 文本（CSV/JSON 等文本格式无二进制标准表示）
          for (const row of rows) {
            await writer.writeRow(row.map((v) => (typeof Buffer !== 'undefined' && Buffer.isBuffer(v) ? v.toString('hex').toUpperCase() : v)));
          }
        });
      }
      const n = await writer.close();
      const open = '打开所在位置';
      const pick = await vscode.window.showInformationMessage(`SQLAdmin: 已导出 ${n} 行 → ${path.basename(target.fsPath)}`, open);
      if (pick === open) { vscode.commands.executeCommand('revealFileInOS', target); }
    } catch (e) {
      await writer.close().catch(() => undefined);
      vscode.window.showErrorMessage(`SQLAdmin: 导出失败 ${String(e)}`);
    }
  }

  private lastSql: string | undefined;

  setReloadContext(reload: () => Promise<QueryResult | undefined>, lastSql: string): void {
    this.reload = reload;
    this.lastSql = lastSql;
  }

  private pushState(): void {
    const cs = this.safeChangeset();
    this.state.changesCount = cs?.size ?? 0;
    // 仅推送状态增量：webview 内部重渲染，避免整页重建导致排序/筛选/滚动丢失
    this.panel.webview.postMessage({ type: 'state', state: { rows: this.state.rows, changesCount: this.state.changesCount, lastError: this.state.lastError } });
  }
}

function parseOld(raw: string | undefined, numeric: boolean): unknown {
  if (raw === undefined || raw === nullishSentinel) { return null; }
  if (numeric) { const n = Number(raw); return Number.isNaN(n) ? raw : n; }
  return raw;
}

function extOf(format: ExportFormat): string {
  return format === 'xlsx' ? 'xlsx' : format === 'insert' ? 'sql' : format;
}
