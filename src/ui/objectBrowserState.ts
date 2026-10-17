/**
 * 对象浏览器（侧栏 WebviewView）纯逻辑：状态构建、对象过滤、连接自动命名。
 * 零 vscode 依赖——UI 渲染与单测共用（PL/SQL Developer 风格：工具栏 + Schema 下拉 +
 * 类型过滤下拉 + 搜索框 + 类型分组树，全部为视图内原生控件，不用 VS Code QuickPick）。
 */
import { DbObjectRef, OBJECT_TYPES, ObjectType } from '../driver/types';

export interface BrowserConnection {
  id: string;
  name: string;
  type: string;
  connected: boolean;
  /** 当前浏览 Schema（浏览语义：不改变会话 CURRENT_SCHEMA） */
  schema: string;
  /** 未连接列表的详情行：user@目标（服务名/TNS 别名/主机:端口/连接串） */
  detail: string;
  readOnly: boolean;
}

/** 连接详情行（登录前列表展示）：目标按寻址模式取 TNS 别名 / 连接串 / 服务名|主机:端口 */
export function connectionDetail(cfg: {
  username: string; mode: string; serviceName: string; host: string; port: number;
  tnsAlias: string; connectString: string;
}): string {
  const user = cfg.username.trim() || '—';
  if (cfg.mode === 'tns') { return `${user}@${cfg.tnsAlias.trim() || 'TNS'}`; }
  if (cfg.mode === 'connstring') {
    const cs = cfg.connectString.trim();
    return `${user}@${cs ? (cs.startsWith('(') ? '连接描述符' : cs) : '—'}`;
  }
  return `${user}@${cfg.serviceName.trim() || `${cfg.host.trim() || 'localhost'}:${cfg.port}`}`;
}

export interface BrowserState {
  connections: BrowserConnection[];
  /** 展开浏览的连接 id（活动连接） */
  activeConnectionId: string | undefined;
  schemas: string[];
  typeFilter: 'all' | ObjectType;
  searchText: string;
  /** 已加载对象：type → refs（按需加载：展开/搜索时才查库） */
  objects: Partial<Record<ObjectType, DbObjectRef[]>>;
  /** 已从库中加载过对象的类型（未加载的组显示 ⋯，展开时触发 loadType） */
  loadedTypes: ObjectType[];
  /** 活动连接全部会话的未提交更改数（提交/回滚按钮 enable 依据，F3-09） */
  pendingChanges: number;
}

export const TYPE_LABELS: Record<string, string> = {
  TABLE: 'Tables', VIEW: 'Views', 'MATERIALIZED VIEW': 'Materialized views', SEQUENCE: 'Sequences',
  PROCEDURE: 'Procedures', FUNCTION: 'Functions', PACKAGE: 'Packages', 'PACKAGE BODY': 'Package bodies',
  TRIGGER: 'Triggers', SYNONYM: 'Synonyms', TYPE: 'Types', 'TYPE BODY': 'Type bodies',
  INDEX: 'Indexes', JOB: 'Jobs', 'DB LINK': 'DB links',
};

/** 新连接留空名称时自动派生：user@service / user@host / user@连接串 */
export function deriveConnectionName(v: { username: string; serviceName: string; host: string; connectString: string; type: string }): string {
  const user = v.username.trim() || 'DB';
  const where = v.serviceName.trim() || v.host.trim() || v.connectString.trim() || 'DB';
  return `${user}@${where}`;
}

/** 过滤：类型下拉（all/指定）+ 搜索框（名称大小写不敏感包含；命中对象所在的组保留） */
export function visibleGroups(state: Pick<BrowserState, 'typeFilter' | 'searchText' | 'objects'>): Array<{ type: ObjectType; label: string; objects: DbObjectRef[] }> {
  const text = state.searchText.trim().toLowerCase();
  const types = state.typeFilter === 'all' ? OBJECT_TYPES : [state.typeFilter];
  const out: Array<{ type: ObjectType; label: string; objects: DbObjectRef[] }> = [];
  for (const t of types) {
    const refs = state.objects[t] ?? [];
    const hits = text ? refs.filter((r) => r.name.toLowerCase().includes(text)) : refs;
    if (hits.length > 0 || (!text && state.typeFilter === 'all')) {
      out.push({ type: t, label: TYPE_LABELS[t] ?? t, objects: hits });
    }
  }
  return out;
}

export function initialState(): BrowserState {
  return { connections: [], activeConnectionId: undefined, schemas: [], typeFilter: 'all', searchText: '', objects: {}, loadedTypes: [], pendingChanges: 0 };
}
