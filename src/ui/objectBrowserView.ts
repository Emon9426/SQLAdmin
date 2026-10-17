/**
 * 对象浏览器侧栏（WebviewView，PL/SQL Developer 风格布局）：
 * 工具栏（刷新 + 四类窗口入口）/ 连接选择 / Schema 下拉 + 类型过滤 + 搜索 / 类型分组对象树。
 * 所有选择均为视图内原生控件（无 QuickPick）；对象按 连接|Schema|类型 缓存，刷新重建。
 */
import * as vscode from 'vscode';
import { DbObjectRef, OBJECT_TYPES, ObjectType, ConnectionConfig } from '../driver/types';
import { ConnectionStore } from './connectionStore';
import { SessionManager, SessionInfo } from '../sessions/sessionManager';
import { BrowserState, initialState, connectionDetail } from './objectBrowserState';
import { buildObjectBrowserHtml } from './objectBrowserHtml';
import { ConnectionForm } from './connectionForm';

export interface ObjectBrowserHosts {
  connect: (cfg: ConnectionConfig) => Promise<SessionInfo | undefined>;
  newWindow: (kind: 'sql' | 'test' | 'explain' | 'program') => unknown;
}

export class ObjectBrowserView implements vscode.WebviewViewProvider {
  static readonly viewId = 'sqladmin.objectBrowser';
  private view?: vscode.WebviewView;
  private state: BrowserState = initialState();
  /** 浏览 Schema（每连接；浏览语义，不改会话 CURRENT_SCHEMA） */
  private readonly browseSchema = new Map<string, string>();
  private readonly objectCache = new Map<string, DbObjectRef[]>();
  private readonly schemaCache = new Map<string, string[]>();
  private updateSeq = 0;

  constructor(private store: ConnectionStore, private sessions: SessionManager, private hosts: ObjectBrowserHosts) {
    sessions.onDidChange(() => { void this.update(); });
  }

  /** 活动连接的会话（工具栏新建窗口用） */
  activeSession(): SessionInfo | undefined {
    const active = this.state.activeConnectionId;
    if (active) {
      const s = this.sessions.sessionsOfConnection(active)[0];
      if (s) { return s; }
    }
    return this.sessions.all()[0];
  }

  currentState(): BrowserState { return this.state; }

  refresh(): void { void this.update(true); }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = buildObjectBrowserHtml(initialState(), Math.random().toString(36).slice(2));
    view.webview.onDidReceiveMessage((m) => { void this.onMessage(m); });
    void this.update(true);
  }

  private postBusy(text: string): void {
    void this.view?.webview.postMessage({ kind: 'busy', text });
  }

  private async onMessage(m: { kind: string; connId?: string; schema?: string; window?: string; connectionId?: string; ref?: DbObjectRef }): Promise<void> {
    if (m.kind === 'activate' && m.connId) {
      this.state.activeConnectionId = m.connId;
      await this.update();
    } else if (m.kind === 'connect' && m.connId) {
      const cfg = await this.store.get(m.connId);
      if (!cfg) { return; }
      this.postBusy(`连接 ${cfg.name}…`);
      await this.hosts.connect(cfg);
      this.state.activeConnectionId = m.connId;
      await this.update(true);
    } else if (m.kind === 'disconnect' && m.connId) {
      for (const s of this.sessions.sessionsOfConnection(m.connId)) {
        await this.sessions.closeSession(s.id, { silentRollback: true });
      }
      await this.update();
    } else if (m.kind === 'newConnection') {
      // 主编辑区打开连接表单（保存后经 tree.refresh 回刷本视图）
      ConnectionForm.open(this.store, { refresh: () => this.refresh() });
    } else if (m.kind === 'editConnection' && m.connId) {
      const cfg = await this.store.get(m.connId);
      if (cfg) { ConnectionForm.open(this.store, { refresh: () => this.refresh() }, cfg); }
    } else if (m.kind === 'removeConnection' && m.connId) {
      const cfg = await this.store.get(m.connId);
      if (!cfg) { return; }
      const pick = await vscode.window.showWarningMessage(`删除连接「${cfg.name}」？（不删除数据库对象）`, { modal: true }, '删除');
      if (pick !== '删除') { return; }
      for (const s of this.sessions.sessionsOfConnection(cfg.id)) { await this.sessions.closeSession(s.id, { silentRollback: true }); }
      await this.store.remove(cfg.id);
      await this.update(true);
    } else if (m.kind === 'setSchema' && m.schema && this.state.activeConnectionId) {
      this.browseSchema.set(this.state.activeConnectionId, m.schema);
      await this.update(true);
    } else if (m.kind === 'refresh') {
      await this.update(true);
    } else if (m.kind === 'newWindow' && m.window) {
      await this.hosts.newWindow(m.window as 'sql' | 'test' | 'explain' | 'program');
    } else if (m.kind === 'openObject' && m.ref) {
      // 复用现有命令处理（node 形状与原树节点一致）
      const node = { kind: 'object' as const, connectionId: m.connectionId ?? this.state.activeConnectionId ?? '', ref: m.ref };
      await vscode.commands.executeCommand(m.ref.type === 'TABLE' ? 'sqladmin.openTableData' : 'sqladmin.viewDdl', node);
    }
  }

  private async update(invalidate = false): Promise<void> {
    const seq = ++this.updateSeq;
    const conns = await this.store.list();
    const state: BrowserState = { ...this.state, connections: conns.map((cfg) => ({
      id: cfg.id, name: cfg.name, type: cfg.type,
      connected: this.sessions.sessionsOfConnection(cfg.id).length > 0,
      schema: this.browseSchema.get(cfg.id)
        ?? this.sessions.sessionsOfConnection(cfg.id)[0]?.driver.currentSchema ?? '',
      detail: connectionDetail(cfg), readOnly: cfg.readOnly,
    })) };
    // 活动连接：优先既有选择 → 第一个已连接 → 第一个
    const valid = state.connections.find((c) => c.id === state.activeConnectionId);
    if (!valid) { state.activeConnectionId = (state.connections.find((c) => c.connected) ?? state.connections[0])?.id; }
    const activeId = state.activeConnectionId;
    const active = state.connections.find((c) => c.id === activeId && c.connected);
    if (active) {
      const session = this.sessions.sessionsOfConnection(active.id)[0];
      if (session) {
        try {
          const schemaKey = `${active.id}|session-schemas`;
          if (invalidate) { this.schemaCache.delete(schemaKey); }
          let schemas = this.schemaCache.get(schemaKey);
          if (!schemas) { schemas = await session.driver.listSchemas(); this.schemaCache.set(schemaKey, schemas); }
          const browse = this.browseSchema.get(active.id) ?? session.driver.currentSchema;
          this.browseSchema.set(active.id, browse);
          state.schemas = schemas;
          state.objects = await this.loadObjects(session, active.id, browse, invalidate);
        } catch (e) {
          state.objects = {};
          state.schemas = [active.schema || '—'];
        }
      }
    } else {
      state.schemas = [];
      state.objects = {};
    }
    if (seq !== this.updateSeq) { return; } // 过期更新丢弃
    this.state = state;
    void this.view?.webview.postMessage({ kind: 'state', state });
  }

  private async loadObjects(session: SessionInfo, connId: string, schema: string, invalidate: boolean): Promise<Partial<Record<ObjectType, DbObjectRef[]>>> {
    if (invalidate) {
      for (const t of OBJECT_TYPES) { this.objectCache.delete(`${connId}|${schema}|${t}`); }
    }
    const out: Partial<Record<ObjectType, DbObjectRef[]>> = {};
    await Promise.all(OBJECT_TYPES.map(async (t) => {
      const key = `${connId}|${schema}|${t}`;
      let refs: DbObjectRef[] | undefined = this.objectCache.get(key);
      if (!refs) {
        try {
          refs = await session.driver.listObjects(schema, t);
        } catch { refs = []; }
        this.objectCache.set(key, refs);
      }
      out[t] = refs;
    }));
    return out;
  }
}
