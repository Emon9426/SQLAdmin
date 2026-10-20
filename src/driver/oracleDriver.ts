/**
 * Oracle 驱动（node-oracledb）：thin 模式默认免客户端（12.1+），thick 可选（11.2+）。
 * 依赖为运行时懒加载（oracledb 仅在实际连接 Oracle 时 require）。
 */
import {
  ConnectionConfig, IDbDriver, DriverCapabilities, QueryResult, ExecuteOptions,
  RowChange, DbObjectRef, ObjectType, ColumnMeta, ConnectTestResult, StatementKind,
} from './types';
import { generateDml } from '../core/changeset';
import { splitSql } from '../core/splitter';
import { loadTnsAliases, normalizeDescriptorHosts, toIpv4Loopback } from '../core/tns';

/* eslint-disable @typescript-eslint/no-explicit-any */
type OracleDB = any;
type OracleConnection = any;

let oracledbModule: OracleDB | undefined;
let thickInited = false;

/** 由扩展激活时根据设置调用（sqladmin.oracle.mode / clientLibDir） */
export function configureOracleMode(mode: 'thin' | 'thick', libDir?: string): void {
  configuredMode = mode;
  configuredLibDir = libDir;
}
let configuredMode: 'thin' | 'thick' = 'thin';
let configuredLibDir: string | undefined;

/** 由扩展激活时根据设置调用（sqladmin.tns.customPath）：连接未单独指定 tnsFile 时的兜底路径 */
export function configureTnsCustomPath(customPath: string): void {
  tnsCustomPath = customPath;
}
let tnsCustomPath = '';

function loadOracledb(): OracleDB {
  if (!oracledbModule) {
    oracledbModule = require('oracledb');
    // LOB 列不再以 Lob 流对象返回（webview postMessage 无法序列化）：
    // CLOB/NCLOB → string；BLOB → Buffer（展示层转 hex 预览）。全局属性对 execute/executeStream 一并生效
    oracledbModule.fetchAsString = [oracledbModule.CLOB, oracledbModule.NCLOB];
    oracledbModule.fetchAsBuffer = [oracledbModule.BLOB];
  }
  if (configuredMode === 'thick' && !thickInited) {
    oracledbModule.initOracleClient(configuredLibDir ? { libDir: configuredLibDir } : undefined);
    thickInited = true;
  }
  return oracledbModule;
}

const CAPS: DriverCapabilities = {
  editableResults: true,
  supportsDbmsOutput: true,
  supportsExplainPlan: true,
  supportsDebug: false, // M4 交付（需求 F6）
  dialect: 'oracle',
};

/**
 * 解析最终交给 node-oracledb 的 connectString：
 * - basic：host 中 localhost 归一化为 127.0.0.1（Windows 上 Node 优先解析 IPv6 ::1，而监听器常仅监听 IPv4）；
 * - tns：自行定位并解析 tnsnames.ora，把别名展开为完整描述符（thin 模式默认找不到 tnsnames.ora → NJS-516）；
 * - connstring：Easy Connect / 描述符中的 localhost 同样归一化。
 */
export async function resolveConnectString(cfg: ConnectionConfig): Promise<string> {
  if (cfg.mode === 'connstring') {
    const s = cfg.connectString.trim();
    if (!s) { throw new Error('ORA-12154: 连接串为空——请填写 host:port/service 或完整连接描述符'); }
    return normalizeDescriptorHosts(s.replace(/^localhost(\s*[:/])/i, '127.0.0.1$1'));
  }
  if (cfg.mode === 'tns') {
    const alias = cfg.tnsAlias.trim();
    if (!alias) { throw new Error('ORA-12154: TNS 别名为空——请在连接配置中填写 tnsnames.ora 中的别名'); }
    const tns = loadTnsAliases(cfg.tnsFile || tnsCustomPath);
    if (tns.error && tns.entries.length === 0) {
      throw new Error(`ORA-12154: ${tns.error}，无法解析 TNS 别名 "${alias}"`);
    }
    const wanted = alias.toUpperCase();
    const entry = tns.entries.find((e) => e.aliases.some((a) => a.toUpperCase() === wanted));
    if (!entry) {
      const available = [...new Set(tns.entries.flatMap((e) => e.aliases))].slice(0, 12).join(', ');
      throw new Error(`ORA-12154: tnsnames.ora（${tns.file}）中未找到别名 "${alias}"${available ? `——可用别名：${available}` : ''}`);
    }
    return normalizeDescriptorHosts(entry.description);
  }
  return `${toIpv4Loopback(cfg.host)}:${cfg.port}/${cfg.serviceName}`;
}

/**
 * 服务名误填为 TNS 别名时的定向提示：监听器返回 NJS-518/ORA-12514 且该"服务名"
 * 恰为 tnsnames.ora 别名（如 ORCLLOCAL），提示切换寻址模式。
 */
function withServiceHint(cfg: ConnectionConfig, message: string): string {
  if (cfg.mode !== 'basic' || !/NJS-518|ORA-12514/.test(message)) { return message; }
  const svc = cfg.serviceName.trim().toUpperCase();
  if (!svc) { return message; }
  try {
    const tns = loadTnsAliases(cfg.tnsFile || tnsCustomPath);
    if (tns.entries.some((e) => e.aliases.some((a) => a.toUpperCase() === svc))) {
      return `${message}\n提示："${cfg.serviceName}" 是 tnsnames.ora 中的 TNS 别名而非数据库服务名——请把寻址模式改为「TNS 别名」再试`;
    }
  } catch {
    /* 提示失败不影响原错误 */
  }
  return message;
}

/** 判断 SELECT 是否为「简单单表查询」→ 可编辑（F3-10） */
export function isSimpleTableSelect(sql: string): { schema?: string; table: string } | undefined {
  const body = sql.replace(/\s+/g, ' ').trim().replace(/;+\s*$/, '');
  const lower = body.toLowerCase();
  // 多表/聚合/集合运算/层次查询/聚合函数不可编辑
  if (/\bjoin\b|\bunion\b|\bminus\b|\bintersect\b|\bgroup\s+by\b|\bdistinct\b|\bconnect\s+by\b|\bstart\s+with\b/.test(lower)) {
    return undefined;
  }
  if (/\b(count|sum|avg|min|max|listagg|median|stddev|variance|row_number|rank|dense_rank|lag|lead)\s*\(/.test(lower)) {
    return undefined;
  }
  // 别名位置使用负向前瞻，避免把 WHERE/ORDER 等关键字误当表别名
  const m = body.match(/^select\s+([\s\S]+?)\s+from\s+([A-Za-z"][\w$#."]*)\s*(?:((?!where\b|order\b|group\b|for\b|union\b|minus\b|intersect\b|join\b|connect\b|start\b)[A-Za-z_][\w$#]*)\s*)?([\s\S]*)$/i);
  if (!m) { return undefined; }
  const target = m[2];
  const parts = target.split('.');
  if (parts.length > 2) { return undefined; }
  const bare = parts[parts.length - 1].replace(/"/g, '');
  if (!/^[A-Za-z_][\w$#]*$/.test(bare)) { return undefined; }
  const schema = parts.length === 2 ? parts[0].replace(/"/g, '') : undefined;
  return { schema, table: bare.toUpperCase() };
}

/**
 * 把简单单表 SELECT 改写为带 ROWID 投影的可编辑查询：
 *   SELECT <alias>.ROWID AS "__ROWID__", <原列清单> FROM <target> <alias> <rest>
 * 别名沿用原语句的表别名；无别名时注入 sqladmin_t。
 * 列清单为 * / t.* 时改写为 <alias>.*。
 */
export function rewriteEditableSelect(sql: string, defaultSchema: string): { sql: string; editable: { schema: string; table: string; rowIdColumn: string } } | undefined {
  const simple = isSimpleTableSelect(sql);
  if (!simple) { return undefined; }
  const body = sql.trim().replace(/;+\s*$/, '');
  const m = body.match(/^select\s+([\s\S]+?)\s+from\s+([A-Za-z"][\w$#."]*)\s*(?:((?!where\b|order\b|group\b|for\b|union\b|minus\b|intersect\b|join\b|connect\b|start\b)[A-Za-z_][\w$#]*)\s*)?([\s\S]*)$/i);
  if (!m) { return undefined; }
  const [, collist, target, aliasRaw, rest] = m;
  const alias = aliasRaw;
  const al = alias ?? 'sqladmin_t';
  // 列清单若为裸 * 或 原别名.*，改写为 <al>.*
  const newCollist = collist.replace(/^\*$/i, `${al}.*`)
    .replace(new RegExp(`^${alias ?? '\\u0000'}\\.\\*$`, 'i'), `${al}.*`);
  const rewritten = `SELECT ${al}.ROWID AS "__ROWID__", ${newCollist} FROM ${target} ${alias ?? al}${rest ? ' ' + rest.trim() : ''}`.replace(/\s+/g, ' ');
  return {
    sql: rewritten,
    editable: { schema: simple.schema ?? defaultSchema, table: simple.table, rowIdColumn: '__ROWID__' },
  };
}

/**
 * 无状态分页改写（F2-04 大表分批取数）：OFFSET/FETCH 每批一条新查询，不占游标。
 * - 可编辑（简单单表）：先注入 __ROWID__ 投影；无顶层 ORDER BY 时补 ORDER BY "__ROWID__"
 *   （ROWID 即物理序，稳定且通常免额外排序）；
 * - 只读（JOIN/聚合等）：SELECT * FROM (<sql>) 包装（列名与投影原样保留），翻页稳定性依赖服务端行序；
 * - 已有顶层 ORDER BY：原样保留排序，仅追加 OFFSET。
 *   （ORDER BY 检测为宽松正则，子查询内 ORDER BY 的误判会退化为"依赖服务端行序"，与只读分支一致）
 * 注：OFFSET/FETCH 需 Oracle 12c+（execute 内按 serverMajor 拦截）。
 */
export function buildPagedSql(
  sql: string, defaultSchema: string, offset: number, limit: number, preferEditable = true,
): { sql: string; binds: Record<string, number>; editable?: { schema: string; table: string; rowIdColumn: string } } {
  const body = sql.trim().replace(/;+\s*$/, '');
  const rewritten = preferEditable ? rewriteEditableSelect(body, defaultSchema) : undefined;
  let result = rewritten ? rewritten.sql : body;
  if (!/\border\s+by\b/i.test(body)) {
    result = rewritten ? `${result} ORDER BY "__ROWID__"` : `SELECT * FROM (${result}) sqladmin_page`;
  }
  result += ` OFFSET :sqladmin_off ROWS FETCH NEXT :sqladmin_lim ROWS ONLY`;
  // 注：bind 名不可以下划线开头——node-oracledb thin 的占位符扫描器不识别 :__xxx（NJS-098）
  return { sql: result, binds: { sqladmin_off: offset, sqladmin_lim: limit }, editable: rewritten?.editable };
}

export class OracleDriver implements IDbDriver {
  readonly capabilities = CAPS;
  readonly config: ConnectionConfig;
  currentSchema = '';
  private conn: OracleConnection | undefined;
  /** 服务器主版本（connect 时探测；V$VERSION 不可读时按 19 乐观处理）——用于拦截 11g 的分页请求 */
  private serverMajor = 19;

  constructor(cfg: ConnectionConfig) {
    this.config = cfg;
  }

  private async ensureConnected(): Promise<OracleConnection> {
    if (this.conn) { return this.conn; }
    throw new Error('ORA-03114: 未连接到 Oracle');
  }

  async connect(password?: string): Promise<void> {
    const oracledb = loadOracledb();
    const pwd = password ?? this.config.password;
    if (!pwd) { throw new Error('未提供密码（请编辑连接并填写密码）'); }
    const opts: Record<string, unknown> = {
      user: this.config.username,
      password: pwd,
      connectString: await resolveConnectString(this.config),
    };
    if (this.config.role === 'sysdba') { opts.privilege = oracledb.SYSDBA; }
    else if (this.config.role === 'sysoper') { opts.privilege = oracledb.SYSOPER; }
    try {
      this.conn = await oracledb.getConnection(opts);
    } catch (e: any) {
      throw new Error(withServiceHint(this.config, e.message ?? String(e)));
    }
    const schemaRes = await this.conn.execute('SELECT SYS_CONTEXT(\'USERENV\', \'CURRENT_SCHEMA\') FROM DUAL', [], { outFormat: oracledb.OUT_FORMAT_ARRAY });
    this.currentSchema = String(schemaRes.rows[0][0]).toUpperCase();
    try {
      const ver = await this.conn.execute(
        'SELECT REGEXP_SUBSTR(BANNER, \'\\d+\', 1, 1) FROM V$VERSION WHERE ROWNUM = 1', [],
        { outFormat: oracledb.OUT_FORMAT_ARRAY },
      );
      this.serverMajor = parseInt(String(ver.rows[0]?.[0] ?? ''), 10) || 19;
    } catch { /* V$VERSION 无权限等：不阻断连接，按 12c+ 处理 */ }
    await this.conn.execute('BEGIN DBMS_OUTPUT.ENABLE(NULL); END;', [], {});
  }

  async testConnection(password?: string): Promise<ConnectTestResult> {
    try {
      const oracledb = loadOracledb();
      const pwd = password ?? this.config.password;
      if (!pwd) { return { ok: false, detail: '未提供密码' }; }
      const conn = await oracledb.getConnection({
        user: this.config.username,
        password: pwd,
        connectString: await resolveConnectString(this.config),
      });
      const v = await conn.execute('SELECT BANNER FROM V$VERSION WHERE ROWNUM = 1', [], { outFormat: oracledb.OUT_FORMAT_ARRAY });
      await conn.close();
      return { ok: true, detail: String(v.rows[0]?.[0] ?? '连接成功') };
    } catch (e: any) {
      return { ok: false, detail: withServiceHint(this.config, `${e.message ?? String(e)}`) };
    }
  }

  async close(): Promise<void> {
    if (this.conn) {
      // 带未提交事务的断开：服务端自动回滚（F3-09 默认回滚策略）
      try { await this.conn.close({ dropSession: false }); } catch { /* 会话级错误忽略 */ }
      this.conn = undefined;
    }
  }

  isConnected(): boolean { return !!this.conn; }

  async execute(sql: string, binds: Record<string, unknown>, opts: ExecuteOptions = {}): Promise<QueryResult> {
    const t0 = Date.now();
    const oracledb = loadOracledb();
    const conn = this.conn;
    if (!conn) { return { sql, kind: 'OTHER', durationMs: 0, error: 'ORA-03114: 未连接' }; }
    const kind = this.classify(sql);
    // 无状态分页（F2-04）：仅 SELECT 生效；11g 无 OFFSET/FETCH，提前拦截给出定向指引
    const page = kind === 'SELECT' ? opts.page : undefined;
    if (page && this.serverMajor < 12) {
      return {
        sql, kind, durationMs: 0,
        error: `ORA-00933: 续批分页需 Oracle 12c+（当前 ${this.serverMajor}）——请用结果面板「导出 → 全部行」获取全量`,
      };
    }
    try {
      let execSql = sql;
      let execBinds = binds ?? {};
      let editable: QueryResult['editable'];
      if (page) {
        // FETCH NEXT 在服务端限行，探测行需在 SQL 里就多取 1（lim = limit+1），客户端再截回 limit
        const paged = buildPagedSql(sql, this.currentSchema, page.offset, page.limit + 1,
          opts.preferEditable !== false && this.capabilities.editableResults);
        execSql = paged.sql;
        editable = paged.editable;
        execBinds = { ...execBinds, ...paged.binds };
      } else if (kind === 'SELECT' && opts.preferEditable !== false && this.capabilities.editableResults) {
        const rewritten = rewriteEditableSelect(sql, this.currentSchema);
        if (rewritten) {
          execSql = rewritten.sql;
          editable = rewritten.editable;
        }
      }
      // 分页路径按探测窗口取行（limit+2 ≥ 服务端返回的 limit+1），截回 limit 并精确判定截断
      const maxRows = kind === 'SELECT' ? (page ? page.limit + 2 : (opts.maxRows ?? 500)) : undefined;
      const res = await conn.execute(execSql, execBinds, {
        outFormat: oracledb.OUT_FORMAT_ARRAY,
        autoCommit: false,
        ...(maxRows !== undefined ? { maxRows } : {}),
      });
      const durationMs = Date.now() - t0;
      const out = await this.collectOutput();
      if (kind === 'SELECT') {
        const columns: ColumnMeta[] = (res.metaData ?? []).map((m: any) => ({
          name: m.name,
          dataType: m.dbTypeCanonical ?? String(m.dbTypeName ?? ''),
          nullable: m.nullable ?? true,
        }));
        let rows: unknown[][] = res.rows ?? [];
        let truncated: boolean | undefined;
        if (page) {
          truncated = rows.length > page.limit;
          if (truncated) { rows = rows.slice(0, page.limit); }
        } else {
          // 注：truncated 为近似值（恰好等于 maxRows 且无更多行时会误报），
          // UI 提示“导出全部行可获取全量”在两种情况下都是正确建议
          truncated = rows.length >= (opts.maxRows ?? 500);
        }
        return {
          sql, kind, durationMs, columns, rows,
          rowCount: rows.length,
          truncated,
          editable, dbmsOutput: out,
        };
      }
      return {
        sql, kind, durationMs, affectedRows: res.rowsAffected, dbmsOutput: out,
        message: `${res.rowsAffected ?? 0} 行受影响`,
      };
    } catch (e: any) {
      return { sql, kind, durationMs: Date.now() - t0, error: `${e.message ?? String(e)}` };
    }
  }

  async executeStream(sql: string, binds: Record<string, unknown>, batchSize: number, onRows: (rows: unknown[][]) => Promise<void>): Promise<number> {
    const oracledb = loadOracledb();
    const conn = this.conn;
    if (!conn) { throw new Error('ORA-03114: 未连接'); }
    // 流式导出不做 ROWID 注入
    const res = await conn.execute(sql, binds ?? {}, {
      outFormat: oracledb.OUT_FORMAT_ARRAY,
      resultSet: true,
      autoCommit: false,
    });
    const rs = res.resultSet;
    let total = 0;
    try {
      for (;;) {
        const rows = await rs.getRows(batchSize);
        if (!rows || rows.length === 0) { break; }
        await onRows(rows);
        total += rows.length;
        if (rows.length < batchSize) { break; }
      }
    } finally {
      await rs.close();
    }
    return total;
  }

  async cancel(): Promise<void> {
    if (this.conn) { await this.conn.break(); }
  }

  async applyChangeset(changes: RowChange[]): Promise<{ applied: number; errors: string[] }> {
    const conn = this.conn;
    if (!conn) { throw new Error('ORA-03114: 未连接'); }
    const errors: string[] = [];
    let applied = 0;
    for (const c of changes) {
      const { sql, binds } = generateDml(c);
      try {
        await conn.execute(sql, binds, { autoCommit: false });
        applied++;
      } catch (e: any) {
        errors.push(`${c.kind.toUpperCase()} ${c.table}: ${e.message ?? String(e)}`);
      }
    }
    return { applied, errors };
  }

  async commit(): Promise<void> { if (this.conn) { await this.conn.commit(); } }
  async rollback(): Promise<void> { if (this.conn) { await this.conn.rollback(); } }

  async listSchemas(): Promise<string[]> {
    const r = await this.execute(
      `SELECT username FROM all_users ORDER BY username`, {}, { maxRows: 5000, preferEditable: false },
    );
    return (r.rows ?? []).map((row) => String(row[0]));
  }

  async listObjects(schema: string, type: ObjectType): Promise<DbObjectRef[]> {
    const oracleType = type === 'MATERIALIZED VIEW' ? 'MATERIALIZED VIEW' : type;
    const r = await this.execute(
      `SELECT object_name FROM all_objects
        WHERE owner = :owner AND object_type = :otype AND generated = 'N' AND status != 'INVALID'
        ORDER BY object_name`,
      { owner: schema.toUpperCase(), otype: oracleType },
      { maxRows: 50000, preferEditable: false },
    );
    return (r.rows ?? []).map((row) => ({ schema: schema.toUpperCase(), type, name: String(row[0]) }));
  }

  async describeTable(schema: string, table: string): Promise<{ columns: ColumnMeta[]; ddl: string }> {
    const r = await this.execute(
      `SELECT c.column_name, c.data_type, c.data_length, c.data_precision, c.data_scale,
              c.nullable, c.data_default, cc.comments,
              CASE WHEN pk.column_name IS NOT NULL THEN 1 ELSE 0 END AS is_pk
         FROM all_tab_columns c
         LEFT JOIN all_col_comments cc
           ON cc.owner = c.owner AND cc.table_name = c.table_name AND cc.column_name = c.column_name
         LEFT JOIN (
              SELECT acc.owner, acc.table_name, acc.column_name
                FROM all_constraints ac
                JOIN all_cons_columns acc ON acc.constraint_name = ac.constraint_name AND acc.owner = ac.owner
               WHERE ac.constraint_type = 'P' AND ac.owner = :owner AND ac.table_name = :tname
         ) pk ON pk.owner = c.owner AND pk.table_name = c.table_name AND pk.column_name = c.column_name
        WHERE c.owner = :owner AND c.table_name = :tname
        ORDER BY c.column_id`,
      { owner: schema.toUpperCase(), tname: table.toUpperCase() },
      { maxRows: 2000, preferEditable: false },
    );
    if (r.error) { throw new Error(r.error); }
    const columns: ColumnMeta[] = (r.rows ?? []).map((row) => ({
      name: String(row[0]),
      dataType: formatType(String(row[1]), row[2] as number, row[3] as number, row[4] as number),
      nullable: row[5] === 'Y',
      defaultValue: row[6] ? String(row[6]).trim() : undefined,
      comment: row[7] ? String(row[7]) : undefined,
      isPrimaryKey: Number(row[8]) === 1,
    }));
    const ddl = await this.getDdl({ schema, type: 'TABLE', name: table });
    return { columns, ddl };
  }

  async getDdl(ref: DbObjectRef): Promise<string> {
    const typeMap: Record<string, string> = {
      // VIEW 必须映射为 'VIEW'：DBMS_METADATA.GET_DDL('TABLE', 视图) 会报 ORA-31608
      TABLE: 'TABLE', VIEW: 'VIEW', 'MATERIALIZED VIEW': 'MATERIALIZED_VIEW', SEQUENCE: 'SEQUENCE',
      PROCEDURE: 'PROCEDURE', FUNCTION: 'FUNCTION', PACKAGE: 'PACKAGE', TRIGGER: 'TRIGGER',
      SYNONYM: 'SYNONYM', TYPE: 'TYPE', JOB: 'PROCOBJ', 'DB LINK': 'DB_LINK',
      'PACKAGE BODY': 'PACKAGE_BODY', 'TYPE BODY': 'TYPE_BODY', INDEX: 'INDEX',
    };
    const r = await this.execute(
      `SELECT DBMS_METADATA.GET_DDL(:otype, :oname, :owner) FROM DUAL`,
      { otype: typeMap[ref.type] ?? 'TABLE', oname: ref.name.toUpperCase(), owner: ref.schema.toUpperCase() },
      { maxRows: 10, preferEditable: false },
    );
    if (r.error) { throw new Error(r.error); }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const lob: any = (r.rows ?? [])[0]?.[0];
    if (lob && typeof lob === 'object' && typeof lob.getData === 'function') {
      return (await lob.getData()).toString('utf8');
    }
    return String(lob ?? '');
  }

  async collectOutput(): Promise<string[]> {
    const conn = this.conn;
    if (!conn) { return []; }
    const lines: string[] = [];
    try {
      // GET_LINES 的 VARRAY 绑定 thin 模式不支持（ORA-06550），改用 GET_LINE 标量循环
      for (;;) {
        const r = await conn.execute('BEGIN DBMS_OUTPUT.GET_LINE(:line, :status); END;', {
          line: { dir: oracledbModule!.BIND_OUT, type: oracledbModule!.STRING, maxSize: 32767 },
          status: { dir: oracledbModule!.BIND_OUT, type: oracledbModule!.NUMBER },
        }, {});
        if (Number(r.outBinds.status) === 1) { break; } // 1 = 无更多行
        lines.push(String(r.outBinds.line));
        if (lines.length >= 500) { break; } // 防御性上限
      }
    } catch {
      /* DBMS_OUTPUT 不可用时静默 */
    }
    return lines;
  }

  private classify(sql: string): StatementKind {
    const first = splitSql(sql)[0]?.text ?? sql;
    const s = first.trim().replace(/;+\s*$/, '');
    if (/^select\b/i.test(s)) { return 'SELECT'; }
    if (/^(insert|update|delete|merge)\b/i.test(s)) { return 'DML'; }
    if (/^commit\b/i.test(s)) { return 'COMMIT'; }
    if (/^rollback\b/i.test(s)) { return 'ROLLBACK'; }
    if (/^(declare|begin)\b/i.test(s)) { return 'PLSQL'; }
    if (/^create\s+(or\s+replace\s+)?(procedure|function|package|trigger|type|view)\b/i.test(s)) { return 'PLSQL'; }
    if (/^(create|alter|drop|truncate|grant|revoke|comment)\b/i.test(s)) { return 'DDL'; }
    return 'OTHER';
  }
}

function formatType(t: string, length?: number, precision?: number, scale?: number): string {
  if (/^(VARCHAR2|NVARCHAR2|CHAR|NCHAR|RAW)$/.test(t)) { return `${t}(${length ?? 0})`; }
  if (/^NUMBER$/.test(t)) {
    if (precision === null && scale === null) { return 'NUMBER'; }
    if (scale === 0 && precision !== null) { return `NUMBER(${precision},0)`; }
    if (precision !== null) { return `NUMBER(${precision ?? 38},${scale ?? 0})`; }
    return 'NUMBER';
  }
  return t;
}
