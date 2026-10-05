import type { ParsedDoc, ParsedProperty } from "./parse-doc.js";
import { DERIVE_ENTITY_VERBS } from "./verbs.js";

/**
 * 解析后的 Service 方法信息。
 */
export interface ServiceMethod {
  /** 方法名（对应 field 名） */
  name: string;
  /** 参数（统一单 args 对象） */
  params: ParsedProperty[];
  /** 原始返回类型文本 */
  returnTypeText: string;
  /** 解包后的返回类型名（去掉 ChainablePromise） */
  unwrappedReturnType: string;
  /** 返回类型是否为数组（XxxDto[] / Array<XxxDto>） */
  isArrayReturn: boolean;
  /** 返回类型是否为标量（number / boolean）——查询标量需提取值、操作标量返回成功标志 */
  isScalarReturn: boolean;
  /** 是否为 mutation（args 以 Create/Update/Delete/Remove/Insert 开头或含 input 字段） */
  isMutation: boolean;
  /** args 接口中的数组类型字段（如 createBatch.dtos: Array<XxxInput>），无则 undefined */
  listInputField?: { name: string; elementType: string };
  /** 实体类型名（从 Connection 别名解包后） */
  entityType: string;
  /** 参数是否含 last/before */
  hasReversePagination: boolean;
  /** 参数是否含 input 字段 */
  hasInput: boolean;
  /** 参数是否含 where 字段 */
  hasWhere: boolean;
  /** 参数是否含 order 字段 */
  hasOrder: boolean;
  /** 参数是否含 first/after */
  hasForwardPagination: boolean;
  /** 参数是否含 id 字段 */
  hasIdField: boolean;
  /** 嵌套 id 访问表达式（remove/delete 类：args 为 { request?: XxxReqDtoInput } 包裹，id 在嵌套 DTO 内时推导 `vars?.request?.xxxId`） */
  nestedIdExpr?: string;
}

/**
 * 解析 Service 方法：
 * 1. 从 ParsedDoc 中找到所有 Service 接口（含方法签名的 interface）
 * 2. 提取每个方法 → 方法名、参数、返回类型
 * 3. 解包 ChainablePromise<T> → T
 * 4. 解析 XxxConnection 别名 → 实体类型
 */
export function parseServiceMethods(parsedDoc: ParsedDoc): ServiceMethod[] {
  // v1.4.5：权威 query/mutation 分类（Query/Mutation const，schema 权威——对齐 SDK operationKinds 同源数据）
  const fieldTypeMap = new Map(parsedDoc.fields.map((f) => [f.name, f.type] as const));
  const typeAliasMap = new Map(
    parsedDoc.typeAliases.map((a) => [a.name, a.typeText]),
  );
  const interfaceMap = new Map(
    parsedDoc.interfaces.map((i) => [i.name, i]),
  );

  const methods: ServiceMethod[] = [];
  const seen = new Set<string>();

  for (const iface of parsedDoc.interfaces) {
    if (!iface.isService) continue;
    for (const method of iface.methods) {
      if (seen.has(method.name)) continue;
      seen.add(method.name);

      const unwrappedReturnType = unwrapChainablePromise(method.returnTypeText);
      const isArrayReturn = isArrayType(unwrappedReturnType);
      // v1.4.4：标量返回（number/boolean，非数组）——查询标量提取行值、操作标量返回成功标志
      const normalizedReturn = stripNullable(unwrappedReturnType);
      const isScalarReturn = !isArrayReturn && (normalizedReturn === "number" || normalizedReturn === "boolean");
      let entityType = resolveEntityType(unwrappedReturnType, typeAliasMap);

      // 若返回类型不是实体（如 mutation 返回 boolean），从方法名推导实体类型
      // 例如 deletePaymentLog → PaymentLog
      if (isPrimitiveType(entityType)) {
        const derived = deriveEntityFromMethodName(method.name);
        if (derived) entityType = derived;
      }

      const argsProp = method.params[0];
      const argsTypeName = argsProp ? resolveTypeName(argsProp.typeText) : undefined;
      const argsInterface = argsTypeName ? interfaceMap.get(argsTypeName) : undefined;

      const hasInput = argsInterface
        ? argsInterface.properties.some((p) => p.name === "input")
        : false;
      const hasWhere = argsInterface
        ? argsInterface.properties.some((p) => p.name === "where")
        : false;
      const hasOrder = argsInterface
        ? argsInterface.properties.some((p) => p.name === "order")
        : false;
      const hasFirst = argsInterface
        ? argsInterface.properties.some((p) => p.name === "first")
        : false;
      const hasAfter = argsInterface
        ? argsInterface.properties.some((p) => p.name === "after")
        : false;
      const hasLast = argsInterface
        ? argsInterface.properties.some((p) => p.name === "last")
        : false;
      const hasBefore = argsInterface
        ? argsInterface.properties.some((p) => p.name === "before")
        : false;
      const hasIdField = argsInterface
        ? argsInterface.properties.some((p) => p.name === "id")
        : false;
      // v1.4.5：isMutation 由 parsedDoc.fields 权威判定（G16 根治，v1.4.5）；未覆盖字段回退启发式
      // 权威信号优先（P2 唯一权威源）：显式 'mutation' → true；显式 'query' → false（G16 根治——
      // 即使 args 前缀像 mutation，Query 根方法也不得生成破坏性写）；
      // 字段未在 Query/Mutation const（罕见）→ 回退启发式
      const kind = fieldTypeMap.get(method.name); // 'query' | 'mutation' | undefined
      const isMutation = kind === "mutation"
        || (kind === undefined && (
          argsTypeName?.startsWith("Create")
          || argsTypeName?.startsWith("Update")
          || argsTypeName?.startsWith("Delete")
          || argsTypeName?.startsWith("Remove")
          || argsTypeName?.startsWith("Insert")
          || hasInput
        ));
      // v1.4.4：检测 args 接口中的数组类型字段（批量输入，如 createBatch.dtos: Array<XxxInput>）
      // 仅当"数组返回 + mutation"时提取（批量 insert 场景）——query 数组返回（如 saveLotteryPrizes）
      // 走 db.query 分支不需要 listInputField，提取会造成未使用 import（TS6196）
      const listInputField = isArrayReturn && isMutation && argsInterface
        ? extractListInputField(argsInterface.properties)
        : undefined;
      // remove/delete 类：args 无顶层 id 时，尝试从 request/input 包裹 DTO 推导 id 字段
      // （如 RemoveBuddy_ExecuteArgs = { request?: RemoveBuddyReqDtoInput }，其内含 buddyId）
      const nestedIdExpr = (isMutation && !hasIdField && argsInterface)
        ? inferNestedIdExpr(argsInterface, interfaceMap)
        : undefined;

      methods.push({
        name: method.name,
        params: method.params,
        returnTypeText: method.returnTypeText,
        unwrappedReturnType,
        isArrayReturn,
        isScalarReturn,
        isMutation,
        listInputField,
        entityType,
        hasReversePagination: hasLast || hasBefore,
        hasInput,
        hasWhere,
        hasOrder,
        hasForwardPagination: hasFirst || hasAfter,
        hasIdField,
        nestedIdExpr,
      });
    }
  }

  return methods;
}

/**
 * 从类型文本中提取类型名（如 `PaymentLogArgs` → `"PaymentLogArgs"`，
 * `PaymentLogArgs | CreatePaymentLogInput` → `"PaymentLogArgs"`）。
 */
function resolveTypeName(typeText: string): string {
  // 联合类型 → 取第一个
  const first = typeText.split("|").map((s) => s.trim())[0];
  if (first) return first;
  return typeText;
}

/**
 * 解包 `ChainablePromise<T>` → `T`。
 * 也处理 `Promise<T>`。
 */
function unwrapChainablePromise(typeText: string): string {
  const match = typeText.match(/^(ChainablePromise|Promise)<(.+)>$/);
  if (match) {
    return match[2].trim();
  }
  return typeText.trim();
}

/**
 * 剥离尾部可空联合（` | null` / ` | undefined`），如 `TrendPointDto[] | null` → `TrendPointDto[]`。
 * 用于数组判定与实体类型解析前的规范化（v1.4.4 防御性增强）。
 */
function stripNullable(typeText: string): string {
  return typeText.replace(/\s*\|\s*(null|undefined)\s*$/, "");
}

/**
 * 判断返回类型是否为数组（`XxxDto[]` 或 `Array<XxxDto>`）。
 * 基于解包后的类型文本字面形态判定；先剥离可空后缀。
 * `PagedResultOfXxx` / `XxxConnection` / 联合类型（`A | B`）均不匹配 → false。
 */
function isArrayType(typeText: string): boolean {
  const normalized = stripNullable(typeText);
  return /^(Array<.+>|.+\[\])$/.test(normalized);
}

/**
 * 从 args 接口 properties 中提取第一个数组类型字段（批量输入）。
 * 匹配 `Array<Xxx>` / `Xxx[]` 形态，返回字段名与元素类型；无则 undefined。
 * 例：`dtos?: Array<PaymentLogDtoInput>` → `{ name: "dtos", elementType: "PaymentLogDtoInput" }`
 */
function extractListInputField(properties: ParsedProperty[]): { name: string; elementType: string } | undefined {
  for (const prop of properties) {
    const clean = stripNullable(prop.typeText.trim());
    // Array<Xxx> 或 Xxx[]（Xxx 为简单标识符，排除 Record<string,...> 等泛型对象）
    const arrayMatch = clean.match(/^Array<(\w+)>$/) ?? clean.match(/^(\w+)\[\]$/);
    if (arrayMatch) {
      return { name: prop.name, elementType: arrayMatch[1] };
    }
  }
  return undefined;
}

/**
 * 解析实体类型：
 * 1. 先剥离可空后缀（`XxxDto[] | null` → `XxxDto[]`）与数组包装（`Xxx[]` / `Array<Xxx>`），取元素类型
 * 2. 如果类型名是 type alias（如 `XxxConnection = Connection<Xxx, XxxEdge>`），取第一个类型参数
 * 3. 否则原样返回
 */
function resolveEntityType(typeName: string, typeAliasMap: Map<string, string>): string {
  // 剥离可空后缀：TrendPointDto[] | null → TrendPointDto[]
  const clean = stripNullable(typeName);
  // 剥离数组包装：TrendPointDto[] → TrendPointDto；Array<TrendPointDto> → TrendPointDto
  const arrayMatch = clean.match(/^(?:Array<)?(\w+)(?:>|\[\])?$/);
  const baseName = arrayMatch ? arrayMatch[1] : clean;

  const alias = typeAliasMap.get(baseName);
  if (!alias) return baseName;

  // 从 Connection<Xxx, XxxEdge> 提取第一个类型参数
  const connMatch = alias.match(/^Connection<(\w+)/);
  if (connMatch) {
    return connMatch[1];
  }
  return baseName;
}

/**
 * 从 args 接口推导嵌套 id 字段的访问表达式。
 *
 * 适用场景：remove/delete 类 mutation 的 args 为包裹结构
 * （如 `RemoveBuddy_ExecuteArgs = { request?: RemoveBuddyReqDtoInput }`，
 * `RemoveBuddyReqDtoInput = { buddyId: string }`），顶层无 `id` 字段，
 * 需从 request/input 包裹的 DTO 中找出 id 类字段（`id` 或 `xxxId`/`xxxUid`）。
 *
 * 返回表达式如 `vars?.request?.buddyId`；找不到则 undefined（由调用方回退 `vars?.id`）。
 */
function inferNestedIdExpr(
  argsInterface: { properties: ParsedProperty[] },
  interfaceMap: Map<string, { properties: ParsedProperty[] }>,
): string | undefined {
  // 包裹字段名称候选：request（后端 DTO）→ input → 其他
  const WRAPPER_CANDIDATES = ["request", "input"];
  for (const wrap of WRAPPER_CANDIDATES) {
    const prop = argsInterface.properties.find((p) => p.name === wrap);
    if (!prop) continue;
    const wrapTypeName = resolveTypeName(prop.typeText);
    const wrapIface = interfaceMap.get(wrapTypeName);
    if (!wrapIface) continue;

    // 在包裹 DTO 中按优先级找 id 字段：精确 `id` → `xxxId` → `xxxUid`
    const idField = wrapIface.properties.find((p) => p.name === "id")
      ?? wrapIface.properties.find((p) => /Id$/.test(p.name) && p.name !== "isIdField")
      ?? wrapIface.properties.find((p) => /Uid$/.test(p.name));
    if (idField) {
      return `vars?.${wrap}?.${idField.name}`;
    }
  }
  return undefined;
}

export { entityTypeToTableName } from "./parse-doc.js";

const PRIMITIVE_TYPES = new Set(["boolean", "string", "number", "long", "int", "void", "Date"]);

function isPrimitiveType(typeName: string): boolean {
  return PRIMITIVE_TYPES.has(typeName);
}

/**
 * 从 mutation 方法名推导实体类型。
 * 例如 deletePaymentLog → PaymentLog，createOrder → Order。
 */
function deriveEntityFromMethodName(methodName: string): string {
  for (const verb of DERIVE_ENTITY_VERBS) {
    if (methodName.toLowerCase().startsWith(verb) && methodName.length > verb.length) {
      const rest = methodName.slice(verb.length);
      // 首字母大写，得到实体类型名
      return rest.charAt(0).toUpperCase() + rest.slice(1);
    }
  }
  // 无动词前缀时，尝试整体按首字母大写（如 paymentLog → PaymentLog）
  return methodName.charAt(0).toUpperCase() + methodName.slice(1);
}