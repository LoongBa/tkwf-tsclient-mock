import * as path from "node:path";
import type { ParsedDoc } from "./parse-doc.js";
import { parseDoc, entityTypeToTableName } from "./parse-doc.js";
import { parseServiceMethods, type ServiceMethod } from "./parse-service.js";
import { OP_SUCCESS_VERBS } from "./verbs.js";
import { parseDtoSchemas, extractEnumFieldNames, inferDtoRelations, type DtoSchemaMap } from "./parse-dto.js";
import * as tpl from "./templates.js";

/**
 * 生成器等价的已解析中间结果。
 */
export interface CodegenModel {
  parsedDoc: ParsedDoc;
  serviceMethods: ServiceMethod[];
  dtoSchemas: DtoSchemaMap;
}

/**
 * 解析源文件 → 中间模型。
 */
export function parseModel(source: string): CodegenModel {
  const parsedDoc = parseDoc(source);
  const serviceMethods = parseServiceMethods(parsedDoc);
  const enumFieldNames = extractEnumFieldNames(parsedDoc);
  const dtoSchemas = parseDtoSchemas(parsedDoc, enumFieldNames);
  return { parsedDoc, serviceMethods, dtoSchemas };
}

/**
 * 生成 ts-client.mock.g.ts 内容。
 *
 * @param source 源文件内容
 * @param inputPath 源文件路径（用于推导 import 相对路径）
 * @param outputPath 输出文件路径（用于推导 import 相对路径）
 */
export function generate(
  source: string,
  inputPath: string,
  outputPath: string,
  options?: { mockSpecPath?: string },
): {
  content: string;
  fieldCount: number;
  dtoCount: number;
  mockSpecContent?: string;
} {
  const model = parseModel(source);
  const { serviceMethods, dtoSchemas } = model;

  // 推导 import 相对路径：从 output 目录到 input 文件的相对路径
  const importPath = deriveImportPath(inputPath, outputPath);

  // 源文件真实导出的类型名（interface + type alias）
  const exportedNames = new Set<string>([
    ...model.parsedDoc.interfaces.map((i) => i.name),
    ...model.parsedDoc.typeAliases.map((a) => a.name),
  ]);
  const sourceHasQuery = /export\s+const\s+Query\s*=/.test(source);
  const sourceHasMutation = /export\s+const\s+Mutation\s*=/.test(source);

  // 收集源文件中的类型引用（供 import）
  const typeNames = collectTypeNames(model);
  // 真正存在于源文件导出的 → import；其余（方法名推导的实体等）→ 本地兜底别名
  const importableNames = typeNames.filter((n) => exportedNames.has(n) || (n === "Query" && sourceHasQuery) || (n === "Mutation" && sourceHasMutation));
  const fallbackNames = typeNames.filter((n) => !importableNames.includes(n));

  // 实体关联注册（v1.8.0）—— 提前计算以决定 MockDb 是否需要 import
  const relations = inferDtoRelations(model.parsedDoc, dtoSchemas);

  const lines: string[] = [];
  lines.push(tpl.header());
  lines.push(tpl.imports(importPath, importableNames, { includeMockDb: relations.length > 0 }));
  lines.push(tpl.fallbackTypeAliases(fallbackNames));

  // 表名推导：实体类型 → 表
  const tableToTypes = collectTables(serviceMethods);
  const tableInits: Record<string, string> = {};
  for (const [table, entityType] of Object.entries(tableToTypes)) {
    tableInits[table] = entityType;
  }
  // 反向索引：表 → 使用该表的 API field 列表（供 dbSkeleton 生成注释）
  const tableToFields = collectTableFields(serviceMethods);
  lines.push(tpl.dbSkeleton(tableInits, tableToFields));

  // DTO schema 常量（提前声明：XxxSchema 先于 defineXxx、先于 scenarios）
  const dtoBlocks = Object.entries(dtoSchemas).map(([name, schema]) => ({
    name,
    schema: tpl.schemaLiteral(schema, "  "),
  }));
  lines.push(tpl.dtoTypeSchemas(dtoBlocks));

  // 工厂 DSL 骨架（v1.9.0）— 引用 XxxSchema，必须在 dtoTypeSchemas 之后
  lines.push(tpl.factorySkeleton(dtoBlocks));

  // 场景数据集骨架（v2.0.0：default 调用 defineXxx.makeN() 预填充）
  const dtoNames = Object.keys(dtoSchemas);
  lines.push(tpl.scenariosSkeleton(tableInits, dtoNames, tableToFields));
  lines.push(tpl.scenarioOverridesSkeleton());

  // 运行时校验骨架（v1.4.0）
  const schemaNames = Object.keys(dtoSchemas);
  lines.push(tpl.validateZodHelpers(schemaNames));

  // 实体关联注册骨架（v1.8.0）—— 从 DTO 类型自动推断 registerRelation
  if (relations.length > 0) {
    const relationCalls = relations.map((rel) => {
      const table = entityTypeToTableName(rel.sourceDto);
      const targetTable = entityTypeToTableName(rel.targetDto);
      return `db.registerRelation("${table}", "${rel.field}", {\n    type: "${rel.type}",\n    targetTable: "${targetTable}",\n    foreignKey: "${rel.fkField}"\n  });`;
    });
    lines.push(tpl.relationSkeleton(relationCalls));
  }

  // field handlers
  lines.push("// ── field handlers（骨架：db 操作已生成，Agent 只填业务意图） ──");
  lines.push("export const handlers = {");
  for (const method of serviceMethods) {
    lines.push(renderHandler(method));
  }
  lines.push(tpl.handlersSatisfies());
  lines.push(tpl.assertAllFieldsCovered());

  const content = lines.join("\n");
  const result: {
    content: string;
    fieldCount: number;
    dtoCount: number;
    mockSpecContent?: string;
  } = {
    content,
    fieldCount: serviceMethods.length,
    dtoCount: Object.keys(dtoSchemas).length,
  };

  // v1.3.0: --mock-spec — 生成 MOCK_SPEC.md 的 API → 数据表映射表
  if (options?.mockSpecPath) {
    result.mockSpecContent = buildMockSpecMapping(model);
  }

  return result;
}

/**
 * 构建 MOCK_SPEC.md 的映射表内容（API → 数据表）。
 * 从 serviceMethods 构建 field → { type, table }，与 `// → API:` 注释同源。
 */
function buildMockSpecMapping(model: CodegenModel): string {
  // 从 parsedDoc.fields 获取 authoritative 的 field → type（query/mutation）
  const fieldTypeMap = new Map<string, "query" | "mutation">();
  for (const f of model.parsedDoc.fields) {
    fieldTypeMap.set(f.name, f.type);
  }

  const rows: Array<{ field: string; type: "query" | "mutation"; table: string }> = [];
  for (const method of model.serviceMethods) {
    const type = fieldTypeMap.get(method.name) ?? "query";
    const table = entityTypeToTableName(method.entityType);
    rows.push({ field: method.name, type, table });
  }

  const tableBody = tpl.mockSpecMappingTable(rows);
  return [
    "<!-- auto-generated: mapping-table -->",
    tableBody,
    "<!-- end-auto-generated -->",
  ].join("\n");
}

/**
 * 推导 import 相对路径：从 output 目录到 input 文件的相对路径。
 * nodenext 模块解析要求相对导入带显式扩展名（.js 指向同目录 .ts 源文件）。
 * 例如 input=src/ts-client.g.ts, output=src/ts-client.mock.g.ts → "./ts-client.g.js"
 */
function deriveImportPath(inputPath: string, outputPath: string): string {
  const outputDir = path.dirname(outputPath);
  let rel = path.relative(outputDir, inputPath);
  rel = rel.replace(/\\/g, "/");
  if (!rel.startsWith(".")) {
    rel = "./" + rel;
  }
  // 扩展名 .ts → .js（nodenext 下 ESM 相对导入必须带扩展名）
  rel = rel.replace(/\.ts$/, ".js");
  return rel;
}

/**
 * 收集生成产物中需要 import 的类型名。
 * 只收集真正的类型（args 类型、返回类型、Query/Mutation const），排除基础类型
 * 和非简单标识符（如 `Record<string, unknown>`、泛型）。
 */
function collectTypeNames(model: CodegenModel): string[] {
  const names = new Set<string>();
  // args 类型名
  for (const method of model.serviceMethods) {
    const argsProp = method.params[0];
    if (argsProp) {
      const first = argsProp.typeText.split("|")[0].trim().replace(/^\?/, "").trim();
      if (first && !isPrimitiveType(first)) names.add(first);
    }
  }
  // 返回类型名（过滤掉基础类型）
  for (const method of model.serviceMethods) {
    const rt = method.unwrappedReturnType;
    if (rt && !isPrimitiveType(rt)) names.add(rt);
  }
  // 实体类型名（dbSkeleton 的表初始化引用，如 `[] satisfies Merchant[]`）
  for (const method of model.serviceMethods) {
    const entity = method.entityType;
    if (entity && !isPrimitiveType(entity) && !entity.endsWith("Connection") && !entity.endsWith("Edge")) {
      names.add(entity);
    }
    // v1.4.4：数组输入字段的元素类型（批量 mutation 的 inputs.map 引用，如 createBatch.dtos: PaymentLogDtoInput）
    // 仅 mutation 数组返回收集——query 数组返回走 db.query 分支，不引用元素类型
    if (method.isMutation && method.isArrayReturn
      && method.listInputField?.elementType
      && !isPrimitiveType(method.listInputField.elementType)) {
      names.add(method.listInputField.elementType);
    }
  }
  // DTO schema 泛型引用的类型名（factorySkeleton 的 createMockFactory<Xxx>）
  for (const name of Object.keys(model.dtoSchemas)) {
    names.add(name);
  }
  // Query / Mutation const 类型名
  names.add("Query");
  names.add("Mutation");
  return Array.from(names).filter((n) => n.length > 0);
}

const PRIMITIVE_TYPES = new Set(["boolean", "string", "number", "long", "int", "void", "Date", "DateTime"]);

/**
 * 判断类型名是否为"基础/非导入类型"：
 * - 基础类型（string/number 等）
 * - 非简单标识符：含泛型参数（Record<string, unknown>）、联合、复合文本 → 不做 import
 */
function isPrimitiveType(typeName: string): boolean {
  if (PRIMITIVE_TYPES.has(typeName)) return true;
  // 简单标识符：/^[A-Za-z_$][\w$]*$/ → 可导入的类型名；其余（含 < > | 空格等）非导入候选
  return !/^[A-Za-z_$][\w$]*$/.test(typeName);
}

/**
 * 收集表名 → 实体类型名映射。
 * 表名从实体类型名推导（首字母小写 + 复数 s）。
 */
function collectTables(serviceMethods: ServiceMethod[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (const method of serviceMethods) {
    const entityType = method.entityType;
    if (!entityType) continue;
    const table = entityTypeToTableName(entityType);
    result[table] = entityType;
  }
  return result;
}

/**
 * 收集反向索引：表名 → 使用该表的所有 API field 名列表。
 * 供 dbSkeleton 生成注释，指示 Agent 该表的数据影响哪些 API。
 */
function collectTableFields(serviceMethods: ServiceMethod[]): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const method of serviceMethods) {
    const entityType = method.entityType;
    if (!entityType) continue;
    const table = entityTypeToTableName(entityType);
    if (!result[table]) result[table] = [];
    result[table].push(method.name);
  }
  // 排序稳定输出
  for (const fields of Object.values(result)) {
    fields.sort();
  }
  return result;
}

/**
 * 渲染单个 field 的 handler。
 */
function renderHandler(method: ServiceMethod): string {
  const fieldName = method.name;
  const argsProp = method.params[0];
  const argsTypeName = argsProp ? resolveArgsTypeName(argsProp.typeText) : undefined;
  const returnTypeName = method.unwrappedReturnType;
  const table = entityTypeToTableName(method.entityType);

  const isMutation = method.isMutation;

  if (isMutation) {
    // 认证类 mutation（login/register/logout 等返回会话/注册结果）→ 返回预置数据，不走 insert
    // 这些方法虽带 input，但语义是"换取会话/注册结果"，而非写入业务数据表
    const AUTH_RETURN_TYPES = new Set(["LoginPayload", "RegisterResult", "ChallengeResponse"]);
    if (AUTH_RETURN_TYPES.has(returnTypeName)) {
      const body = `return db.queryOne("${table}") as unknown as ${returnTypeName};`;
      return tpl.handlerBlock(fieldName, argsTypeName, returnTypeName, body, " (mutation, 认证)");
    }
    // update 类 mutation（含 input）
    if (method.name.toLowerCase().startsWith("update") && method.hasInput) {
      const idExpr = method.hasIdField ? "vars?.id" : "vars?.input?.id";
      const entity = method.entityType ?? "unknown";
      const body = [
        `return db.update<${entity}>("${table}", ${idExpr} as string | number, (vars?.input ?? {}) as Partial<${entity}>) as unknown as ${returnTypeName};`,
        tpl.idExtractionTodo(),
      ].join("\n    ");
      return tpl.handlerBlock(fieldName, argsTypeName, returnTypeName, body, " (mutation)");
    }
    // insert 类 mutation（create）
    if (method.hasInput) {
      const body = `return db.insert("${table}", vars?.input) as unknown as ${returnTypeName};`;
      return tpl.handlerBlock(fieldName, argsTypeName, returnTypeName, body, " (mutation)");
    }
    // v1.4.4 新增：批量 insert 类 mutation（数组返回 + args 数组输入，如 createBatch.dtos）
    if (method.isArrayReturn && method.listInputField) {
      const { name, elementType } = method.listInputField;
      const entity = method.entityType ?? "unknown";
      // 取值表达式：args 含 input 字段 → vars?.input?.x ?? vars?.x；否则仅 vars?.x（避免 TS2339）
      const inputExpr = method.hasInput
        ? `vars?.input?.${name} ?? vars?.${name} ?? []`
        : `vars?.${name} ?? []`;
      const body = [
        `const inputs = ${inputExpr} as ${elementType}[];`,
        `return inputs.map((d) => db.insert("${table}", d as unknown as ${entity})) as unknown as ${returnTypeName};`,
      ].join("\n    ");
      return tpl.handlerBlock(fieldName, argsTypeName, returnTypeName, body, " (mutation, 批量)");
    }
    // delete / remove 类 mutation
    if (method.name.toLowerCase().startsWith("delete") || method.name.toLowerCase().startsWith("remove")) {
      // 优先用推导的嵌套 id 表达式（request 包裹场景），回退顶层 vars?.id
      const idExpr = method.nestedIdExpr ?? "vars?.id";
      const body = `return db.remove("${table}", ${idExpr} as string | number) as unknown as ${returnTypeName};`;
      return tpl.handlerBlock(fieldName, argsTypeName, returnTypeName, body, " (mutation)");
    }
    // v1.4.5：mutation + 标量返回 → 操作成功标志（替换原 catch-all queryOne 幻影表）
    // 位置：delete/remove 细分之后、catch-all queryOne 之前（Oracle M1）——标量 delete/remove（如
    // deletePaymentLog）保留实际写语义（先经 delete 细分生成 db.remove）；addBuddy/lockX 等无 input
    // 无 delete/remove 前缀的布尔操作类才落此分支
    if (method.isScalarReturn) {
      const isOp = OP_SUCCESS_VERBS.some((v) => method.name.toLowerCase().startsWith(v));
      if (returnTypeName === "boolean" && isOp) {
        const body = `return true as ${returnTypeName}; // TODO: 操作结果按业务细化（mock 默认成功）`;
        return tpl.handlerBlock(fieldName, argsTypeName, returnTypeName, body, " (mutation, 标量)");
      }
      const fallback = returnTypeName === "boolean" ? "false" : "0";
      const body = `return ${fallback} as ${returnTypeName}; // TODO: 标量值按业务细化（mock 默认值）`;
      return tpl.handlerBlock(fieldName, argsTypeName, returnTypeName, body, " (mutation, 标量)");
    }
    // 无法归类 mutation → queryOne 兜底（v1.4.5：标量返回已不可达，仅服务于非标量无归属 mutation）
    const body = `return db.queryOne("${table}") as unknown as ${returnTypeName};`;
    return tpl.handlerBlock(fieldName, argsTypeName, returnTypeName, body, " (mutation)");
  }

  // query 处理
  const reversePaginationNote = method.hasReversePagination
    ? `\n  // ${tpl.reversePaginationTodo()}`
    : "";

  if (isConnectionReturn(returnTypeName)) {
    // Connection 返回 → db.query 结果包成 Connection 形状（nodes/totalCount/pageInfo）
    const parts: string[] = [];
    if (method.hasWhere) parts.push("vars?.where");
    if (method.hasOrder) parts.push("vars?.order");

    let body: string;
    if (method.hasForwardPagination) {
      // v1.4.7（v4.10.169 S1 审核修复）：GraphQL 可空参数（first?: number | null）归一化后再参与算术/slice，
      // 生成物必须在新 emitter 的两层可空性下通过 tsc（null 与 undefined 均视为未传）。
      const paginationPart = "(limit === undefined ? undefined : { first: limit + 1, after })";
      const allParts = [...parts, paginationPart];
      const args = allParts.length > 0 ? ", " + allParts.join(", ") : "";
      body = [
        `const limit = vars?.first ?? undefined;`,
        `const after = vars?.after ?? undefined;`,
        `const rows = db.query("${table}"${args});`,
        `const hasNextPage = limit !== undefined && rows.length > limit;`,
        `const nodes = limit === undefined ? rows : rows.slice(0, limit);`,
        `return { nodes, totalCount: rows.length, pageInfo: { hasPreviousPage: Boolean(after), hasNextPage } } as ${returnTypeName};`,
        `// pageInfo：first+1 探测，hasNextPage 准确；totalCount 为探测条数（最多 limit+1，近似）`,
      ].join("\n    ");
    } else {
      // 无分页参数的 Connection 查询 → 全量返回，pageInfo 置空（args 不含 first/after，无法探测）
      const args = parts.length > 0 ? ", " + parts.join(", ") : "";
      body = [
        `const rows = db.query("${table}"${args});`,
        `return { nodes: rows, totalCount: rows.length, pageInfo: { hasPreviousPage: false, hasNextPage: false } } as ${returnTypeName};`,
      ].join("\n    ");
    }
    return tpl.handlerBlock(fieldName, argsTypeName, returnTypeName, body, " (query)") + reversePaginationNote;
  }

  // v1.4.4 新增：数组返回 query → db.query 返回全表数组（parts 累积，where/order 并存时均透传）
  if (method.isArrayReturn) {
    const parts: string[] = [];
    if (method.hasWhere) parts.push("vars?.where");
    if (method.hasOrder) parts.push("vars?.order");
    const args = parts.length > 0 ? ", " + parts.join(", ") : "";
    const body = `return db.query("${table}"${args}) as ${returnTypeName};`;
    return tpl.handlerBlock(fieldName, argsTypeName, returnTypeName, body, " (query, 数组)");
  }

  // v1.4.4 新增：标量返回（number/boolean）→ 返回语义正确值，不再 `queryOne as 标量`（运行时会返回行对象）
  if (method.isScalarReturn) {
    // count 类 → 表行数
    if (method.name.toLowerCase().startsWith("count")) {
      const body = `return db.query("${table}").length as ${returnTypeName};`;
      return tpl.handlerBlock(fieldName, argsTypeName, returnTypeName, body, " (query, 标量-count)");
    }
    // boolean 操作类（delete/remove/change/softDelete/toggle 等）→ 操作成功 true
    // v1.4.5：动词表统一 import OP_SUCCESS_VERBS（单一事实源，补 add/lock/unlock/reset/save/upsert）
    const isOp = OP_SUCCESS_VERBS.some((v) => method.name.toLowerCase().startsWith(v));
    if (returnTypeName === "boolean" && isOp) {
      const body = `return true as ${returnTypeName}; // TODO: 操作结果按业务细化（mock 默认成功）`;
      return tpl.handlerBlock(fieldName, argsTypeName, returnTypeName, body, " (mutation, 标量)");
    }
    // 其余标量（myPoints 等）→ 读首行 value 字段（数据驱动），兜底 0/false
    const fallback = returnTypeName === "boolean" ? "false" : "0";
    const body = [
      `const row = db.queryOne("${table}") as Record<string, unknown> | undefined;`,
      `return (row?.value ?? ${fallback}) as ${returnTypeName};`,
      `// TODO: 标量字段名按业务细化（默认读 row.value；如 myPoints 数据可用 { value: 3200 }）`,
    ].join("\n    ");
    return tpl.handlerBlock(fieldName, argsTypeName, returnTypeName, body, " (query, 标量)");
  }

  // 单实体 query → db.queryOne（骨架假定存在；消费端可自行改判空逻辑）
  let body: string;
  if (method.hasWhere) {
    body = `return db.queryOne("${table}", vars?.where) as ${returnTypeName};`;
  } else if (method.hasIdField) {
    // args 无 where 但含 id（如 getById 型查询）→ 按 id 过滤
    body = `return db.queryOne("${table}", { id: vars?.id }) as ${returnTypeName};`;
  } else {
    body = `return db.queryOne("${table}") as ${returnTypeName};`;
  }
  return tpl.handlerBlock(fieldName, argsTypeName, returnTypeName, body, " (query, 单条)");
}

function resolveArgsTypeName(raw: string): string {
  const clean = raw.replace(/^\?/, "");
  const first = clean.split("|")[0].trim();
  return first.replace(/[?]/g, "").trim();
}

function isConnectionReturn(returnTypeName: string): boolean {
  return returnTypeName.endsWith("Connection");
}