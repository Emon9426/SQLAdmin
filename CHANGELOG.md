# Changelog

所有显著变更记录于此。格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本遵循 [Semantic Versioning](https://semver.org/spec/v2.0.0.html)。

## [0.12.0] - 2026-10-20

### 新增

- **CLOB/BLOB 列支持（含 LOB 的表此前完全取不回数据）**：驱动全局 `fetchAsString: [CLOB, NCLOB]` + `fetchAsBuffer: [BLOB]`（node-oracledb 全局属性，对 execute 与 executeStream 一并生效）——LOB 不再以流对象返回，webview postMessage 可正常序列化
- **BLOB/RAW 十六进制预览**：网格展示前 256 字节大写 hex + 总字节数标注（`DEADBEEF…(BLOB 共 1024 字节)`，空 BLOB 显示 `(空 BLOB)`）；超长 CLOB/VARCHAR 截断为前 2000 字符 + `…(共 N 字符)` 标注（全量经导出获取）；未覆盖复杂类型（如 BFILE）显示类型名而非 `[object Object]`
- **LOB 压力验证**（test:oracle）：5 万行表深翻页（OFFSET 4.5 万）每页 60–92ms；500 行 × (8KB CLOB + 2KB BLOB) 全量取回 47ms、堆内存平稳

### 变更

- 二进制列（BLOB/RAW/BFILE）双击不进入编辑（hex 文本编辑无意义且无法写回）；CLOB 列仍可编辑（字符串 UPDATE 隐式转换）
- 流式导出「全部行」：BLOB/RAW 行值导出为 hex 文本（CSV/JSON 等文本格式无二进制标准表示）
- 镜头命令 `runStatementIn` 的编辑器查找增加 textDocuments 兜底：结果面板 dockBelow 移动编辑组的布局瞬间不再报 `editor-not-found`（TC-22 偶发抖动根治）

### 测试

- 单测 117（新增 3：toGridRows LOB 转换/截断/hex、jsdom 二进制列编辑拦截与 CLOB 可编辑、5 万行压力冒烟）；实库新增 ORA-18..21（CLOB/BLOB 取回 + 网格 hex、executeStream LOB 导出、5 万行分页压力、500 行 LOB 压力）；集成新增 TC-24（含 LOB 表查询端到端——驱动层 string/Buffer + 网格层 hex/截断）；117 单测 + 21 实库 + 25 集成全绿

## [0.11.0] - 2026-10-20

### 新增

- **大表分批取数 + 虚拟滚动网格（F2-04）**：结果网格不再一次性取全量——首屏按 `sqladmin.defaultFetchRows` 拉取首批，滚动接近底部自动续批（OFFSET/FETCH 无状态分页，不占游标）；自研虚拟滚动（固定行高 26px + 可视窗口渲染 + spacer 撑高），10 万行已加载滚动 DOM 恒定为窗口大小；底部 footer「⬇ 继续获取」手动兜底 + 「已达加载上限」提示（上限 `sqladmin.results.maxLoadedRows`，默认 10 万，全量走流式导出）；续批下 ROWID 注入仍生效（简单单表结果可继续编辑）
- 驱动分页原语：`ExecuteOptions.page: { offset, limit }`（Oracle 12c+ OFFSET/FETCH；服务端多取 1 行精确判定 truncated，消除"恰好取满"误报；11g 返回定向指引）；复杂 SQL（JOIN/聚合）经子查询包装分页，列名与只读语义保留
- 新设置：`sqladmin.results.maxLoadedRows`（默认 100000）、`sqladmin.results.autoFetchMore`（默认 true）

### 变更

- **结果面板 webview 抽出纯函数层 `resultsGridHtml.ts`**（零 vscode 依赖，与 objectBrowserHtml 同规范），ResultsPanel 薄壳化；这是 jsdom 真渲染测试的前提（此前结果面板无任何测试）
- SQL 窗口/表数据/Command 窗口的执行入口统一走分页模式；**重跑与续批现携带原绑定变量**（此前 reload 丢失 binds）
- 修复：筛选输入后输入框被重建清空、取消编辑后 input 残留、append 错误不显示错误条、`state` 增量消息丢失滚动位置

### 测试

- 单测 114（新增 20：paging·分页改写纯函数 6 + resultsGrid·jsdom 实执行 14——虚拟化 DOM 行数恒定、触底续批与防重入、上限停止、排序/筛选/编辑回归、1 万行冒烟；清除 out/ 中引用已删 Mock 驱动的 17 个陈旧产物）；实库 ORA-14..17（分页拼接无重复遗漏、truncated 精确化、复杂 SQL 包装、11g 拦截）；集成新增 TC-23（page 模式翻页 + ROWID 可编辑端到端）；114 单测 + 17 实库 + 24 集成全绿

## [0.10.0] - 2026-10-17

### 新增

- **行号区执行镜头（CodeLens）**：SQL 窗口与 .sql 文件的行号区显示「▶ 执行」（每条语句一个，PL/SQL 块整体一个）+ 首行「▶▶ 执行全部」，点击即执行并在下方分栏显示结果；整块语义窗口（Test/Debug/Command/执行计划/程序）不提供镜头（执行语义不同）；语句定位纯函数 runLensCore 独立单测
- 内部命令 `sqladmin.runStatementIn`（镜头执行入口）返回执行摘要（executed/errors），便于诊断

### 测试

- 单测 111（镜头定位纯函数）+ 集成 23（TC-22：镜头点击 DDL 落库实证——单条镜头只执行该语句、「执行全部」整篇执行；TC-18/20/22 补幂等预清理防残留表污染）全绿

## [0.9.0] - 2026-10-17

### 新增

- **结果面板下方分栏**：执行结果显示在 SQL 编辑器**下方**的独立编辑组（PL/SQL Developer 风格；此前抢占当前编辑组）；每个编辑器/文件独立结果 tab 堆叠在下方组，执行后焦点保持在 SQL 编辑器（ViewColumn 无 Below 符号值，经 moveEditorToBelowGroup + focusAboveGroup 布局命令实现）
- **选区执行全面支持**：有非空选区时——SQL 窗口 Ctrl+Enter 仅执行选中语句、Ctrl+Shift+Enter 仅按脚本语义执行选中部分；Test/Debug 窗口仅执行选中代码块；Command 窗口仅执行选中缓冲（选区相对偏移换算行号）

### 测试

- 集成新增 TC-20（两条 DDL 选一条执行、另一条不得落库：语句+脚本双模式实证）、TC-21（结果 tab 位于不含文本编辑器的下方独立组）；22 集成 + 107 单测全绿

## [0.8.0] - 2026-10-17

### 新增

- **侧栏工具栏改版（PL/SQL Developer 风格）**：新建窗口下拉（SQL / Test / Debug / Command / 执行计划 / 程序六类）＋ 执行（作用于聚焦的 SQL 窗口或 .sql 文件）＋ 提交/回滚（显示未提交数、无更改时禁用，F3-09）＋ 断开 ＋ 刷新
- **Debug 窗口**：调试对象调用的运行语义（:绑定变量 + DBMS_OUTPUT；断点/单步属 M4 路线图）
- **Command 窗口（SQL*Plus 风格）**：`DESC[RIBE]`、`EXEC[UTE]` 命令翻译 + 整缓冲顺序执行，输出进结果面板日志区（core/sqlplus 纯函数解析）

### 变更

- **对象树两级懒加载**：登录后默认全部折叠、不预取对象（此前连接即并发查全部 13 类）；展开某类型才查库（loadType），搜索时自动全量加载（loadAll）并即时过滤、命中组自动展开；未加载分组计数显示 ⋯
- `.sql` 文件语言映射为 SQLAdmin SQL（高亮/快捷键随附），打开后经活动连接直接执行（TC-18 DDL 落库实证）

### 测试

- 单测 107（sqlplus 命令解析、懒加载树/工具栏 jsdom 实执行、六类窗口模板）+ 集成 20（TC-16 增 Debug/Command 实机执行、TC-18 .sql 文件、TC-19 懒加载）全绿

## [0.7.0] - 2026-10-17

### 新增

- **登录前连接列表**：未连接任何数据库时，左侧对象浏览器列出全部已保存连接——名称、用户@目标详情（服务名/TNS 别名/主机:端口/连接串按寻址模式取值）、只读锁标、连接状态点；点击行即登录，行内「连接 / 编辑 / 删除」按钮（删除有确认）；顶部「＋ 新建连接」
- **连接编辑入口回归主页面**：列表或连接行的「编辑」在主编辑区打开连接表单（补上 v0.5.0 移除树视图后缺失的编辑/删除入口）；已连接态连接行新增 ✎ 编辑 / ＋ 新建

### 测试

- 单测 98（登录前列表渲染与行内动作消息 jsdom 实执行、connectionDetail 纯函数）+ 集成 18（TC-01 增登录前列表状态断言）全绿

## [0.6.0] - 2026-10-17

### 变更

- **移除 Mock 演示库**：删除 `sqladmin.createDemoConnection` 命令、Mock 驱动、表单 Mock 类型入口与欢迎页演示链接；连接类型仅保留 Oracle（PostgreSQL 仍为 v1.0 预留）

### 修复

- **Oracle 连接 `NJS-503 ... ECONNREFUSED ::1:1521`**：Windows 上 Node 将 `localhost` 解析为 IPv6 `::1`，而 Oracle 监听器常仅监听 IPv4 回环——基本/连接串/描述符三种形态中的 `localhost` 现统一归一化为 `127.0.0.1`
- **TNS 别名连接失败（NJS-516）**：thin 模式默认找不到 `tnsnames.ora`——驱动现自行定位（新增扫描 Oracle 安装目录 `C:\Oracle\*`、`C:\app\*\product\*\dbhome_1` 等 OFA 布局）并把别名展开为完整连接描述符
- **服务名误填为 TNS 别名（NJS-518/ORA-12514）**：错误信息追加定向提示（改用「TNS 别名」模式）

### 测试

- 集成套件由 Mock 驱动改为**真实 Oracle**（默认 `127.0.0.1:1521/orcl` HR，环境变量可覆盖；不可达时自动跳过）；新增 TC-17 连接错误可诊断性用例；单测 94 + 集成 18 全绿

## [0.1.0] - 2026-09-29

首个发布（对应需求文档 M0–M3 范围）。

### 新增

- **连接管理（F1）**：Oracle（thin 默认/thick 可选）与 Mock 演示连接；基本 / TNS 别名（本机 tnsnames.ora 自动解析）/ 连接串三种寻址；密码 SecretStorage 保存；只读连接；SYSDBA/SYSOPER
- **SQL 工作台（F2）**：Ctrl+Enter 当前语句 / Ctrl+Shift+Enter 脚本执行；PL/SQL 块感知语句切分；绑定变量提示；DBMS_OUTPUT 回收；SQL/PLSQL 语法高亮文法；补全（关键字/表/列）；格式化（sql-formatter plsql 方言）
- **结果网格与编辑（F3）**：单元格编辑（类型校验）、行增删、待提交变更集与 DML 预览；提交/回滚仅在变更集非空时可用；连接断开/错误默认回滚；单表可编辑性判定（JOIN/聚合只读）
- **导出（F4）**：CSV / XLSX / JSON / INSERT / HTML；已加载行与全量流式两种范围
- **对象浏览器（F5）**：Schema → 表/视图/过程/函数/包/触发器/序列/同义词/类型；表数据打开（可编辑）；DDL 只读视图；SELECT/INSERT 骨架生成
- **驱动抽象（F7 预留）**：IDbDriver 接口 + PostgreSQL 注册位
- **测试**：59 单元测试 + 15 VS Code 集成测试（@vscode/test-electron，Mock 驱动实机）

### 已知限制

- PL/SQL 调试（F6）计划 M4 交付
- PostgreSQL 驱动（F7-03）计划 v1.0（M5）交付
- 实际执行计划（F2-12 实际计划部分）依赖数据库权限，暂只提供预估计划的接口位
