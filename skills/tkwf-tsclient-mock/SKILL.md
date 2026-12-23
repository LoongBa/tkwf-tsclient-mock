---
name: tkwf-tsclient-mock
description: 为消费项目生成和填充 mock 数据，使前端在无后端时也能运行。触发场景：新增/修改 mock 数据填充、配置 MockTransport 场景切换、生成 MockDataSpec JSON 规则。必传参数 {App}=消费项目名（如 DMP-Lite）、{Domain}=业务域名。核心纪律：表名必须与 ts-client.mock.g.ts 对齐，initialData 走 MOCK_SPEC.md §2 数据策略，scenarioOverrides 覆盖错误态/空数据，禁止手改生成文件（*.g.ts）。
---

# tkwf-tsclient-mock — mock 数据生成与填充

> **维护位置**：`_TKWF/docs/AE-Kit/skills/tkwf-tsclient-mock/` — 修改 skill 时应同步更新 AE-Kit 副本。
> 本副本随 npm 包发布（`package.json` 的 `files` 字段包含 `skills` 目录）。
>
> **v4.10.183（C-37 / mock 1.8.0）**：MockDataSpec `computed` 支持 `kind:"decimal"`（schema/TS/C# 三端一致）——TS BigInt 精确十进制与 C# `decimal` 同域（96 位尾数 MAX96、scale≤28、half-even、溢出字段无值）；操作数严格语法（trim/符号/数字/单小数点，无指数/千分位/空串）；coalesce 读字段线形态（C# `rawDecimalValues` 优先，`"2.50"` 保留）；`kind:"number"` computed 字符串操作数解析差异为已登记边界。
>
> 为消费项目生成和填充 mock 数据，使前端在无后端时也能运行。
> 输入：`ts-client.g.ts` + `ts-client.mock.g.ts` 骨架 + 领域文档；输出：`MockDataSpec JSON` + 自动生成的数据。
> 依赖 `@tkwf/tsclient-mock`（gen-mock-handlers / createMockFactory / MockTransport / generateFromSpec）。
>
> **V1.0.12（SDK 外部 IdP 登录）影响**：SDK `Transport` 接口新增**可选能力方法** `loginByExternal?`/`refreshToken?`（P3 能力即注册，null 即不支持）——**MockTransport 未实现**，mock 环境下 `Guest.loginByExternal()`/`User.refreshJwt()` 会抛 `EXTERNAL_LOGIN_FAILED`（SDK 守卫），即**外部 IdP 登录不参与 mock**（属真实 REST 通道语义，需真实认证中心）。`Operation` 新增可选 `bearerToken` 字段——mock `execute()`/`executeRawGraphQL()` 签名可忽略（结构兼容）。

## 适用场景

- 后端未实现时，前端原型/demo 需要可交互的 mock 数据
- 需要跨语言复用 mock 数据规则（TS ↔ .NET 共享同一 MockDataSpec）
- schema 变更后，同步 mock 数据以覆盖新 API
- 单测/演示需要确定性数据

## 前置条件

- [ ] `ts-client.g.ts` 已生成（消费项目运行 `npm run gen-ts-client` 或 `buildSchema.ps1 -Quick`）
- [ ] `ts-client.mock.g.ts` 已生成（消费项目运行 `npm run gen-mock` 或 `start-dev.ps1 -GenMock`）
- [ ] `src/mock/data.ts` 存在（含 `initialData` 和 `scenarioOverrides` 导出）

## 工作流

本 skill 采用**四步工作流**：从规则定义到数据生成，再到跨语言产出。

### Step 1：初始化规则文件（首次）

如果 `<项目>/.TKWF/merchant/MOCK_SPEC.md` 不存在：

1. 复制模板到 `<项目>/.TKWF/merchant/MOCK_SPEC.md`
   - 模板位置：`MOCK_SPEC.md.template`（与本 skill 同级）
   - 安装包：`<项目>/node_modules/@tkwf/tsclient-mock/skills/tkwf-tsclient-mock/MOCK_SPEC.md.template`
2. 运行 `gen-mock-handlers --input <ts-client.g.ts> --output <ts-client.mock.g.ts> --mock-spec <项目>/.TKWF/merchant/MOCK_SPEC.md` 填充映射表
3. 根据项目需求文档（Rxx）和 `DOMAIN_MAP.md` 填写数据策略（第二节）
4. 根据 `DOMAIN_MAP.md` 实体关系填写表间关系（第三节）
5. 根据 MOCK_SPEC.md 的数据策略，生成 `MockDataSpec JSON` 骨架：
   - 参考 `MOCK_DATA_SPEC.example.json` 理解格式
   - 字段策略从字段名启发式推导，后续修正

### Step 2：填写规则（编辑 MockDataSpec JSON）

1. 读 `MOCK_SPEC.md` 数据策略节 → 理解每张表的条数/约束
2. 读 `Business.md` → 理解字段业务含义和关系
3. 编辑 `MockDataSpec JSON`（如 `.tkwf/mock-data-spec.json`）：
   - 修正字段 `strategy`（faker / range / dateRange / weighted / ...）
   - 填 `distribution` / `weights`（分布）
   - 填 `relations`（FK 引用）
   - 填 `scenarios`（default / empty / minimal）——v1.4.1 起 `generateFromSpec(spec, { scenario })` 会按场景覆盖实体 count；运行时场景切换（数据+注入联动）仍用 `createScenarioContext`
   - 校验：`mock-data-spec.schema.json` 描述了 JSON Schema 约束

### Step 3：生成与验证

1. 调用 `generateFromSpec(spec)` 生成 `DatasetSeed`
2. 调用 `MockDb.buildDataset(seed)` 加载到内存数据库
3. 运行 `npm test`（确保测试通过）
4. 运行 `npm run dev:mock`（启动后登录，逐个页面检查数据渲染）
5. 检查统计值一致性：如 `paymentLogStatsDtos` 的统计值与 `paymentLogs` 明细一致

### Step 4（可选）：跨语言产出

1. 调用 `exportDatasetSeed(db, tables, path)` 导出 DatasetSeed JSON 文件
2. C# 侧调用 `DacMigrator.JsonToDatabaseAsync()` 写入 PostgreSQL（路径"转换"）
3. 或 C# 侧直接从 MockDataSpec JSON 用 Bogus 生成（路径"重新生成"）

### Step 4b（可选）：导出 seed.json（给其他项目做模式 A 交接）

填写完 `mock-data-spec.json` 并验证通过后，运行：

```bash
npx gen-seed --spec .tkwf/mock-data-spec.json --output handoff/seed.json
# --scenario minimal  可选：指定生成期场景覆盖 count
# --faker             可选：启用 faker 策略（需安装 @faker-js/faker）
```

生成的 `seed.json` 可直接给其他项目导入（见 Step 5a）。

### Step 5：接收方导入（v1.4.2）

从别的项目接收 mock 文件时，按接收物类型选择路径：

#### Step 5a：接收 DatasetSeed JSON（直接数据——推荐用于测试）

**适用**：对方只做测试，不关心生成逻辑，需要确定性数据。

**接收文件**：
- `seed.json`（DatasetSeed JSON，由 `serializeDatasetSeed` 或 `exportDatasetSeed` 产出）
- `MOCK_SPEC.md`（可选，人类可读的数据策略说明）

**导入步骤**：

```typescript
// Node 环境
import { importDatasetSeed } from "@tkwf/tsclient-mock/server";
importDatasetSeed(db, "path/to/seed.json");

// 或浏览器环境（从内嵌 TS 模块加载）
import { parseDatasetSeed } from "@tkwf/tsclient-mock";
const seed = parseDatasetSeed(jsonString);
db.buildDataset(seed, { unknownTables: "warn" });  // v1.4.2：检测表名不匹配
```

**注意**：
- `db` 必须由本项目的 `createMockDb({...})` 初始化，表名与 `ts-client.mock.g.ts` 的 handler 查询表名一致
- `unknownTables: "warn"` 暴露表名不匹配（v1.4.2 新增）——数据被注入到已声明表之外时立即提示
- MOCK_SPEC.md §1（API 映射表）是项目特定的，不能直接复用——需用本项目 `ts-client.g.ts` 重跑 `gen-mock-handlers --mock-spec`

#### Step 5b：接收 MockDataSpec JSON（规则——需重新生成）

**适用**：对方要调整条数/场景/分布，或做跨语言重新生成。

**接收文件**：
- `mock-data-spec.json`（MockDataSpec JSON，结构化规则）
- `MOCK_SPEC.md`（人类可读策略，§2-3 可移植）

**导入步骤**：

```typescript
import { parseMockDataSpec, generateFromSpec } from "@tkwf/tsclient-mock";
// Node 文件读取（浏览器用 parseMockDataSpec(jsonString) 替代）：
import { loadMockDataSpec } from "@tkwf/tsclient-mock/server";
const spec = loadMockDataSpec("path/to/mock-data-spec.json");
const seed = generateFromSpec(spec, { faker: fakerZH_CN, scenario: "default" });
db.buildDataset(seed, { unknownTables: "warn" });
```

**注意**：
- 同一 spec + 同一 seed → 确定性数据完全一致（跨项目/跨语言）
- `generateFromSpec` 使用 `faker` 策略时需要 faker 实例
- `scenario` 参数可选（v1.4.1 新增），省略时用实体默认 count

#### Step 5c：接收 MOCK_SPEC.md（仅策略文档）

**适用**：对方从零开始，只需数据策略参考。

**操作**：
1. 复制 MOCK_SPEC.md 到 `<项目>/.TKWF/merchant/MOCK_SPEC.md`（或 `src/mock/MOCK_SPEC.md`）
2. **删除 §1 映射表**（`<!-- auto-generated -->` 标记段）——本项目 API 不同，需重新生成
3. 运行 `gen-mock-handlers --mock-spec <路径>` 重新生成 §1
4. 按 §2 数据策略 + §3 表间关系编写本项目的 `MockDataSpec JSON`
5. 后续走 Step 2-3（填写规则 → 生成验证）

## 工具参考

| 工具 | 用法 | 说明 |
|------|------|------|
| `gen-mock-handlers --mock-spec` | `gen-mock-handlers -i ts-client.g.ts -o ts-client.mock.g.ts -m MOCK_SPEC.md` | 生成骨架 + 幂等更新 MOCK_SPEC 映射表。**v1.4.4**：返回数组的 API（`XxxDto[]` / `Array<XxxDto>`）自动生成 `db.query(table)`（返回数组），不再错误生成 `db.queryOne(table)`（返回单对象）；数组 mutation（如 createBatch.dtos）生成批量 `db.insert`；Connection pageInfo 用 first+1 探测计算真实 hasNextPage；标量返回（number/boolean）按语义分支处理（count 类返回行数、boolean 操作类返回 true、查询标量读 row.value）；Connection 返回 / 单实体 / mutation 行为不变。**v1.4.5（handler-kind 权威化，G16 对称根治）**：`isMutation` 改由 `ts-client.g.ts` 的 Query/Mutation const（`parsedDoc.fields`，schema 权威——与主包 SDK v1.0.11 `operationKinds` 同源）判定，不再用 args 类型名前缀启发式——Query 根 `*_Execute` 方法（如 `removeBuddy_Execute`/`createTask_Execute`）不再误生成破坏性 `db.remove`/`db.insert`；Mutation 根布尔操作类（`addBuddy`/`lockX`/`unlockX`/`resetX`）生成 `return true`（不再落 catch-all queryOne 幻影表，delete/remove 前缀保留实际写语义）；动词表统一为共享常量（`verbs.ts`） |
| `parseMockDataSpec(json)` | `parseMockDataSpec(readFileSync("spec.json", "utf-8"))` | 解析 MockDataSpec JSON（校验结构） |
| `generateFromSpec(spec)` | `generateFromSpec(spec, { faker, schemas })` | 从规则生成 DatasetSeed |
| `serializeDatasetSeed(seed)` | `serializeDatasetSeed(seed)` | 序列化 DatasetSeed 为 JSON 字符串 |
| `exportDatasetSeed(db, tables, path)` | `exportDatasetSeed(db, ["paymentLogs"], "seed.json")` | 导出 DatasetSeed 到文件（Node-only） |
| `importDatasetSeed(db, path)` | `importDatasetSeed(db, "seed.json")` | 从文件导入 DatasetSeed（Node-only） |
| `buildDataset(seed, { unknownTables })` | `db.buildDataset(seed, { unknownTables: "warn" })` | 批量导入 + 未知表名检测（v1.4.2："warn" \| "error" \| "ignore"） |
| `importDatasetSeed(db, path, options?)` | `importDatasetSeed(db, "seed.json", { unknownTables: "error" })` | 从文件导入 DatasetSeed（Node-only，v1.4.3 透传 unknownTables） |
| `gen-seed` CLI | `npx gen-seed --spec mock-data-spec.json --output seed.json` | 从 MockDataSpec JSON 生成 DatasetSeed JSON（v1.4.3） |
| `defaultSessionHandlers` | `new MockTransport({ ...defaultSessionHandlers, ...handlers })` | 内置会话 handler（登录/注册/心跳/登出，v1.4.3 补齐 loginBySms/ping/registerSecure/loginByQrCode） |
| `createMockFactory<T>()` | `createMockFactory<T>({ _types, _strategy: "realistic" })` | 类型驱动的真实感数据生成（需 faker.js） |
| `defineXxxFactory.make()` | `defineXxxFactory.make({ key: value })` | 覆盖关键字段，其余自动生成 |
| `db.registerRelation()` | `db.registerRelation(table, field, { type, targetTable, foreignKey })` | 注册外键关系，启用关联过滤 |
| `createScenarioContext` | `scenario.setScenario("error" / "loading" / "default")` | 运行时切换场景 |

## 参考文件

| 文件 | 路径 | 说明 |
|------|------|------|
| MOCK_SPEC.md.template | `skills/tkwf-tsclient-mock/MOCK_SPEC.md.template` | 人类可读数据策略模板 |
| mock-data-spec.schema.json | `skills/tkwf-tsclient-mock/mock-data-spec.schema.json` | MockDataSpec JSON Schema |
| MOCK_DATA_SPEC.example.json | `skills/tkwf-tsclient-mock/MOCK_DATA_SPEC.example.json` | 完整示例（PaymentLog + StoreInfo） |

## 常见问题

### MOCK_SPEC.md 被 gitignore

`.TKWF/{域}/` 是 xCodeGen 生成目录（gitignore）。MOCK_SPEC.md 放这里不会被 git 跟踪。如项目需要版本控制数据策略：
- 在 `.gitignore` 加例外：`!.TKWF/{域}/MOCK_SPEC.md`
- 或将手写策略移到前端项目 `src/mock/MOCK_SPEC.md`（映射表仍由 `--mock-spec` 维护）

### MockDataSpec JSON 与 MOCK_SPEC.md 的关系

两者并存，不是替代关系：MOCK_SPEC.md 面向人类阅读（数据策略叙述、最少条数、关键字段约束），MockDataSpec JSON 面向机器消费（结构化字段策略、分布、权重、关系）。变更时保持同步。

### 表名不一致

`createMockDb` 的表名由实体类型名推导（首字母小写 + 复数 `s`），如 `PaymentLog` → `paymentLogs`。填充 `data.ts` 时必须与 `ts-client.mock.g.ts` 的表名完全一致，否则 `buildDataset` 不会注入数据。

### 场景切换

- `default`：正常数据（`initialData`）
- `empty`：空表（验证空态 UI）
- `error`：注入错误（验证错误提示）
- `loading`：长延迟（验证加载状态）

### 登录数据（loginPayloads）形状必须与主包 selection 对齐

`DomainClientUser.loginAs()` / `loginBySms()` / `loginByContext()` 的 SDK selection 固定为**平铺字段**：

```
success userName displayName sessionKey accessToken refreshToken expiresAt deviceId
```

填 `initial-data.ts` 中登录相关表（如 `loginPayloads`）时，**必须使用平铺结构**，不要嵌套：

```jsonc
// ✅ 正确——平铺字段，含 success + sessionKey
{ "success": true, "sessionKey": "mock-session", "userName": "张三", "displayName": "张三" }

// ❌ 错误——嵌套 user 对象 + 缺 sessionKey，主包读不到
{ "success": true, "accessToken": "...", "user": { "uId": "MEM001", "nickname": "张三" } }
```

**为什么致命**：
- `success` 缺失 → 登录状态不更新（🔴）
- `sessionKey` 缺失 → `persist()` 走 else 分支**清空 sessionStorage** → 刷新后 restore 失败（🔴）
- `userName` / `displayName` 缺失 → 登录后为 null（🟡）

**最简单的规避**：用 `new MockTransport({ ...defaultSessionHandlers, ...handlers })`——`defaultSessionHandlers` 已返回完整平铺结构（`success: true` + `sessionKey: "mock-session"`），无需手填登录数据。

### 外部 IdP 登录（loginByExternal）不在 mock 范围（V1.0.12）

SDK v1.0.12 的 `Tkwf.Guest.loginByExternal()` / `Tkwf.User.refreshJwt()` 走**专用 REST 能力通道**（`Transport.loginByExternal?`/`refreshToken?`，仅 `RestTransport` 实现）。**MockTransport 未实现这两个可选能力方法**（P3 null = 不支持）：

- mock 环境下调用 `loginByExternal()` → SDK 抛 `EXTERNAL_LOGIN_FAILED`（"requires a REST channel"）——**这是预期行为**，不是 mock 缺陷
- 外部 IdP 登录是真实认证中心（AuthCenter + Federation）语义，mock 无法替代（涉及微信 OAuth 302 / 服务端 SealedTicket 签发链）
- 消费端开发外部 IdP 登录流程时：登录发起/回调解析可用真后端联调；页面其余部分仍可走 mock（登录后 mock sessionKey 会话照常工作）
- 如 mock 包未来要支持外部 IdP 登录 mock，需在 MockTransport 实现 `loginByExternal?`（返回 `{ accessToken, refreshToken, tokenType, expiresIn }` 平铺结构）并登记到本 skill

### ref 策略 vs belongsTo 关系：何时用哪个

| 场景 | 用 ref | 用 belongsTo relation |
|------|--------|----------------------|
| 单个 FK 字段引用父实体 ID | ✅ `ref: "StoreInfo.Uid"` | 也可用（但 ref 更简洁） |
| 多个字段需对齐同一父行（如 storeUid + storeName） | ❌ 各自独立随机，永远无法对齐 | ✅ 多条 relation 指向同一 targetEntity，轮询同步 |
| 字段值从父实体某字段取值（非 ID） | ✅ `ref: "StoreInfo.Name"` | ✅ `relation.targetField: "Name"` |

**规则**：`ref` 策略用 `random01` 独立随机取样，各自独立；`belongsTo` 用 `offset % pool.length` 轮询顺序分配，同父多字段天然对齐。

### 浏览器端如何使用 MockDataSpec

`generateFromSpec` 和 `parseMockDataSpec` 是浏览器安全的（主入口导出），但 `loadMockDataSpec`（读文件）是 Node-only（`/server` 子路径）。

**浏览器端部署步骤**：
1. 在 Node 环境（如 build 脚本）用 `loadMockDataSpec` 读取 spec JSON
2. 调用 `generateFromSpec` 生成 DatasetSeed
3. 用 `serializeDatasetSeed` 序列化为 JSON 字符串
4. 将 JSON 写入 TS 模块文件（如 `src/mock/spec-seed.g.ts`）：
   ```typescript
   // 自动生成——由 scripts/gen-mock-spec-seed.ts 生成
   import type { DatasetSeed } from "@tkwf/tsclient-mock";
   export const specSeed: DatasetSeed = { ... };
   ```
5. 浏览器端直接 `import { specSeed } from "./spec-seed.g"` 并 `db.buildDataset(specSeed)`

### 包装/分页响应（Connection）不在 MockDataSpec 范围内

`generateFromSpec` 返回平坦的 `DatasetSeed = Record<string, T[]>`，不包含分页/Connection 包装结构（如 `{ items, page, total }`）。这些包装由 `createMockDb.query()` 运行时自动组装。如果消费端需要包装表数据，需在 `data.ts` 中手写或通过 `db.query()` 组装。跨语言交换时，目标语言也需自行组装包装结构。

### 接收的 seed 导入后页面空白，无报错

大概率是 **seed 表名与 db 声明表名不匹配**——数据被注入到无人查询的表。排查：
1. 对比 seed 键名与 `createMockDb({...})` 的初始化表名（如 `PaymentLog` vs `paymentLogs`）
2. 用 `db.buildDataset(seed, { unknownTables: "warn" })`（v1.4.2）——console 会列出未声明的表名
3. 或 `unknownTables: "error"` 让不匹配直接抛错（CI 场景）