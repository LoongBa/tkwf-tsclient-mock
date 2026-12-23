/**
 * mock 数据规范（MockDataSpec）运行时。
 *
 * - `parseMockDataSpec(json)`：解析并校验 JSON 字符串 → `MockDataSpec`，非法输入抛出描述性错误
 * - `generateFromSpec(spec, options?)`：将规范转换为确定性数据集（`DatasetSeed`）
 *
 * 生成管线：
 * 1. 按 relation（belongsTo）对实体做拓扑排序（Kahn 算法），确保父实体先于子实体生成；
 * 2. 每个实体按字段规则构建 `_generators`（`GeneratorConfig`），交由 `createMockFactory` 生成 N 条；
 * 3. `ref` / relation 策略引用父实体已生成的 id / 标量字段池；
 * 4. relation 填充 FK 字段 → computed 求值（可引用 FK 字段）→ nullable 权重置空（v1.4.1 顺序修正）。
 */

import type { GeneratorConfig, GeneratorContext, MockFieldSchema } from "./factory.js";
import { createMockFactory } from "./factory.js";
import type { DatasetSeed } from "./mock-db.js";
import {
  decimalAdd,
  decimalDivide,
  decimalIsZero,
  decimalMultiply,
  decimalSubtract,
  decimalZero,
  formatDecimal,
  parseDecimalInput,
} from "./decimal-math.js";

// ── 类型定义 ──

export interface MockDataSpec {
  $schema?: string;
  version: 1;
  locale?: string;
  seed?: number;
  entities: Record<string, MockEntitySpec>;
  scenarios?: Record<string, MockScenarioDef>;
}

export interface MockEntitySpec {
  count: number;
  strict?: boolean;
  fields: Record<string, MockFieldRule>;
  relations?: MockRelationDef[];
}

export interface MockFieldRule {
  kind: "string" | "number" | "decimal" | "boolean" | "date" | "enum";
  strategy: string;
  distribution?: "uniform" | "weighted" | "gaussian" | "cyclic";
  weights?: number[];
  nullable?: { weight: number };
  validation?: MockValidation;
  start?: number;
  ref?: string;
  fakerMethod?: string;
  min?: number;
  max?: number;
  between?: [string, string];
  pattern?: string;
  value?: unknown;
  samples?: unknown[];
  values?: (string | number)[];
  compute?: MockComputeExpr;
}

export interface MockComputeExpr {
  op: "add" | "subtract" | "multiply" | "divide" | "coalesce";
  operands: { field?: string; literal?: number | string; expr?: MockComputeExpr }[];
}

export interface MockRelationDef {
  type: "belongsTo";
  field: string;
  targetEntity: string;
  targetField: string;
  generate?: boolean;
}

export interface MockScenarioDef {
  [entityName: string]: { count: number };
}

export interface MockValidation {
  regex?: string;
  unique?: boolean;
  notEmpty?: boolean;
  min?: number;
  max?: number;
}

// ── 常量 ──

const FIELD_KINDS = ["string", "number", "decimal", "boolean", "date", "enum"] as const;
const DISTRIBUTIONS = ["uniform", "weighted", "gaussian", "cyclic"] as const;
const ARITHMETIC_OPS = ["add", "subtract", "multiply", "divide"] as const;

/** v4.10.181+ (MockDataSpec 对称): schema allOf 的已知 strategy kind 约束（C# validator 同源；未知/遗留 strategy 仍按 kind 分派，登记边界）。 */
const STRATEGY_KINDS: Record<string, readonly string[]> = {
  dateRange: ["date"],
  range: ["number", "decimal"],
  sequence: ["number", "decimal"],
  increment: ["number", "decimal"],
  sequential: ["number", "decimal"],
  enum: ["enum"],
  faker: ["string"],
  pattern: ["string"],
  uuid: ["string"],
  ref: ["string", "number"],
  computed: ["string", "number", "decimal"],
};

// ── parseMockDataSpec ──

/** 解析并校验 mock 数据规范 JSON */
export function parseMockDataSpec(json: string): MockDataSpec {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error("[tsclient-mock] parseMockDataSpec: 无效的 JSON 字符串。");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("[tsclient-mock] parseMockDataSpec: 规范顶层必须是对象。");
  }
  const spec = raw as Record<string, unknown>;

  if (spec.version !== 1) {
    throw new Error(`[tsclient-mock] parseMockDataSpec: 仅支持 version=1，收到版本：${String(spec.version)}。`);
  }
  if (spec.seed !== undefined && typeof spec.seed !== "number") {
    throw new Error("[tsclient-mock] parseMockDataSpec: seed 必须是数字。");
  }
  if (spec.locale !== undefined && typeof spec.locale !== "string") {
    throw new Error("[tsclient-mock] parseMockDataSpec: locale 必须是字符串。");
  }

  if (typeof spec.entities !== "object" || spec.entities === null || Array.isArray(spec.entities)) {
    throw new Error("[tsclient-mock] parseMockDataSpec: 缺少 entities 对象。");
  }
  const entities = spec.entities as Record<string, unknown>;
  if (Object.keys(entities).length === 0) {
    throw new Error("[tsclient-mock] parseMockDataSpec: entities 不能为空对象。");
  }
  for (const [entityName, entityRaw] of Object.entries(entities)) {
    validateEntity(entityName, entityRaw);
  }

  validateScenarios(spec.scenarios, new Set(Object.keys(entities)));

  return spec as unknown as MockDataSpec;
}

function validateScenarios(scenariosRaw: unknown, entityNames: Set<string>): void {
  if (scenariosRaw === undefined) return;
  if (typeof scenariosRaw !== "object" || scenariosRaw === null || Array.isArray(scenariosRaw)) {
    throw new Error("[tsclient-mock] parseMockDataSpec: scenarios 必须是对象。");
  }
  for (const [scenarioName, defRaw] of Object.entries(scenariosRaw as Record<string, unknown>)) {
    if (typeof defRaw !== "object" || defRaw === null || Array.isArray(defRaw)) {
      throw new Error(`[tsclient-mock] parseMockDataSpec: 场景 "${scenarioName}" 必须是对象。`);
    }
    for (const [entityName, countRaw] of Object.entries(defRaw as Record<string, unknown>)) {
      if (!entityNames.has(entityName)) {
        throw new Error(
          `[tsclient-mock] parseMockDataSpec: 场景 "${scenarioName}" 引用了未定义的实体 "${entityName}"。`,
        );
      }
      const counts = countRaw as { count?: unknown } | null;
      if (counts === null || typeof counts !== "object" || typeof counts.count !== "number" || counts.count < 0) {
        throw new Error(`[tsclient-mock] parseMockDataSpec: 场景 "${scenarioName}" 中实体 "${entityName}" 缺少合法的 count（非负数字）。`);
      }
    }
  }
}

function validateEntity(entityName: string, entityRaw: unknown): void {
  if (typeof entityRaw !== "object" || entityRaw === null || Array.isArray(entityRaw)) {
    throw new Error(`[tsclient-mock] parseMockDataSpec: 实体 "${entityName}" 必须是对象。`);
  }
  const entity = entityRaw as Record<string, unknown>;
  if (typeof entity.count !== "number" || !Number.isFinite(entity.count) || entity.count < 0) {
    throw new Error(`[tsclient-mock] parseMockDataSpec: 实体 "${entityName}" 缺少合法的 count（非负数字）。`);
  }
  if (typeof entity.fields !== "object" || entity.fields === null || Array.isArray(entity.fields)) {
    throw new Error(`[tsclient-mock] parseMockDataSpec: 实体 "${entityName}" 缺少 fields 对象。`);
  }
  for (const [fieldName, fieldRaw] of Object.entries(entity.fields as Record<string, unknown>)) {
    validateFieldRule(entityName, fieldName, fieldRaw);
  }
  if (entity.relations !== undefined) {
    if (!Array.isArray(entity.relations)) {
      throw new Error(`[tsclient-mock] parseMockDataSpec: 实体 "${entityName}" 的 relations 必须是数组。`);
    }
    for (const relationRaw of entity.relations) {
      if (typeof relationRaw !== "object" || relationRaw === null || Array.isArray(relationRaw)) {
        throw new Error(`[tsclient-mock] parseMockDataSpec: 实体 "${entityName}" 的 relations 包含非法项。`);
      }
      const relation = relationRaw as Record<string, unknown>;
      if (typeof relation.field !== "string" || typeof relation.targetEntity !== "string") {
        throw new Error(`[tsclient-mock] parseMockDataSpec: 实体 "${entityName}" 的 relation 必须包含 field 与 targetEntity（字符串）。`);
      }
    }
  }
}

function validateFieldRule(entityName: string, fieldName: string, fieldRaw: unknown): void {
  if (typeof fieldRaw !== "object" || fieldRaw === null || Array.isArray(fieldRaw)) {
    throw new Error(`[tsclient-mock] parseMockDataSpec: 实体 "${entityName}" 字段 "${fieldName}" 必须是对象。`);
  }
  const rule = fieldRaw as Record<string, unknown>;
  const kind = rule.kind;
  if (typeof kind !== "string" || !FIELD_KINDS.includes(kind as (typeof FIELD_KINDS)[number])) {
    throw new Error(`[tsclient-mock] parseMockDataSpec: 实体 "${entityName}" 字段 "${fieldName}" 缺少合法 kind（string|number|decimal|boolean|date|enum）。`);
  }
  if (typeof rule.strategy !== "string") {
    throw new Error(`[tsclient-mock] parseMockDataSpec: 实体 "${entityName}" 字段 "${fieldName}" 缺少 strategy（字符串）。`);
  }
  const expectedKinds = Object.prototype.hasOwnProperty.call(STRATEGY_KINDS, rule.strategy)
    ? STRATEGY_KINDS[rule.strategy]
    : undefined;
  if (rule.kind === "decimal" && expectedKinds !== undefined && !expectedKinds.includes(rule.kind)) {
    throw new Error(
      `[tsclient-mock] parseMockDataSpec: 实体 "${entityName}" 字段 "${fieldName}" 使用 strategy=${rule.strategy} 时 kind 必须为 ${expectedKinds.join("|")}。`,
    );
  }
  if (rule.kind === "decimal" && rule.strategy === "range") {
    for (const [bound, boundValue] of [["min", rule.min], ["max", rule.max]] as const) {
      if (boundValue !== undefined && (typeof boundValue !== "number" || !Number.isInteger(boundValue) || !Number.isSafeInteger(boundValue) || boundValue < -2147483648 || boundValue > 2147483647)) {
        throw new Error(
          `[tsclient-mock] parseMockDataSpec: 实体 "${entityName}" 字段 "${fieldName}" 的 ${bound} 必须是 int32 范围内的整数（kind=decimal strategy=range）。`,
        );
      }
    }
  }
  if (rule.distribution !== undefined) {
    const distribution = rule.distribution;
    if (typeof distribution !== "string" || !DISTRIBUTIONS.includes(distribution as (typeof DISTRIBUTIONS)[number])) {
      throw new Error(`[tsclient-mock] parseMockDataSpec: 实体 "${entityName}" 字段 "${fieldName}" 的 distribution 非法。`);
    }
  }
  if (rule.weights !== undefined) {
    if (!Array.isArray(rule.weights) || rule.weights.some((w) => typeof w !== "number")) {
      throw new Error(`[tsclient-mock] parseMockDataSpec: 实体 "${entityName}" 字段 "${fieldName}" 的 weights 必须是数字数组。`);
    }
  }
}

// ── generateFromSpec ──

export interface GenerateFromSpecOptions {
  /** 外部注入的 faker 实例（结构：faker[module][method]） */
  faker?: Record<string, unknown>;
  /** 实体名 → MockFieldSchema 记录（交由工厂做类型驱动兜底生成） */
  schemas?: Record<string, Record<string, unknown>>;
  /** 场景名：覆盖 spec.scenarios[scenario] 中声明的实体 count（v1.4.1 新增） */
  scenario?: string;
}

/** 解析场景覆盖：scenario → 实体名 → count；未提及的实体保持默认 count */
function resolveScenarioCounts(
  spec: MockDataSpec,
  scenarioName: string | undefined,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [name, entity] of Object.entries(spec.entities)) {
    counts.set(name, entity.count);
  }
  if (scenarioName === undefined) return counts;
  const scenario = spec.scenarios?.[scenarioName];
  if (scenario === undefined) {
    const available = Object.keys(spec.scenarios ?? {}).join(", ");
    throw new Error(
      `[tsclient-mock] generateFromSpec: 未知场景 "${scenarioName}"。`
      + (available.length > 0 ? ` 可用场景：${available}。` : " 该 spec 未定义任何场景。"),
    );
  }
  for (const [entityName, def] of Object.entries(scenario)) {
    counts.set(entityName, def.count); // 已由 parse 校验保证 entityName 存在
  }
  return counts;
}

/** 将 mock 数据规范转换为确定性数据集 */
export function generateFromSpec(
  spec: MockDataSpec,
  options?: GenerateFromSpecOptions,
): DatasetSeed {
  const seed = spec.seed ?? 42;
  const order = topologicalSortEntityNames(spec);
  const entityCounts = resolveScenarioCounts(spec, options?.scenario);

  const idPool = new Map<string, (string | number)[]>(); // 实体/字段 → 标量值池（ref / relation 引用）
  const result: DatasetSeed = {};

  for (let index = 0; index < order.length; index++) {
    const entityName = order[index];
    const entity = spec.entities[entityName];
    const count = entityCounts.get(entityName) ?? entity.count;

    const generators = buildGenerators(entityName, entity, options, idPool);
    const strategy = options?.faker !== undefined ? ("realistic" as const) : ("minimal" as const);
    const factoryOptions = {
      _types: buildTypeHints(entityName, entity, options?.schemas),
      _seed: seed + index + 1,
      _maxDepth: 3,
      _strategy: strategy,
      ...(options?.faker ? { _faker: options.faker } : {}),
      ...(generators !== undefined ? { _generators: generators } : {}),
    };
    const factory = createMockFactory<Record<string, unknown>>(factoryOptions);

    const items = factory.makeN(count) as Record<string, unknown>[];

    applyRelations(entityName, entity, items, idPool);   // ① FK 填充（先）
    applyComputed(entity, items);                     // ② computed（可引用 FK 字段）
    applyNullable(entityName, entity, items);            // ③ nullable（最后，computed 结果与 FK 字段均可置空）
    collectIds(entityName, items, idPool);               // ④ 池收集（含 computed 结果）

    result[entityName] = items;
  }
  return result;
}

// ── 拓扑排序（Kahn 算法） ──

/** belongsTo 关系 → 父实体先于子实体生成 */
function topologicalSortEntityNames(spec: MockDataSpec): string[] {
  const entityNames = Object.keys(spec.entities);
  const graph = new Map<string, Set<string>>(); // 父实体 → 依赖它的子实体
  const indegree = new Map<string, number>();

  for (const name of entityNames) {
    graph.set(name, new Set());
    indegree.set(name, 0);
  }

  for (const name of entityNames) {
    const knownDeps = new Set<string>();
    for (const relation of spec.entities[name].relations ?? []) {
      if (relation.type !== "belongsTo") continue;
      if (relation.targetEntity && spec.entities[relation.targetEntity] !== undefined) {
        knownDeps.add(relation.targetEntity);
      }
    }
    for (const dep of knownDeps) {
      graph.get(dep)?.add(name);
      indegree.set(name, (indegree.get(name) ?? 0) + 1);
    }
  }

  const queue = entityNames.filter((name) => (indegree.get(name) ?? 0) === 0);
  const ordered: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    ordered.push(current);
    for (const child of graph.get(current) ?? []) {
      const next = (indegree.get(child) ?? 0) - 1;
      indegree.set(child, next);
      if (next === 0) queue.push(child);
    }
  }
  // 环 / 缺失依赖时兜底：保持声明的原始顺序
  for (const name of entityNames) {
    if (!ordered.includes(name)) ordered.push(name);
  }
  return ordered;
}

// ── 生成器构建 ──

type Generator = (ctx: GeneratorContext) => unknown;

function buildGenerators(
  entityName: string,
  entity: MockEntitySpec,
  options: GenerateFromSpecOptions | undefined,
  idPool: Map<string, (string | number)[]>,
): Record<string, GeneratorConfig> | undefined {
  const generators: Record<string, GeneratorConfig> = {};
  let added = 0;
  for (const [field, rule] of Object.entries(entity.fields)) {
    const resolver = buildFieldResolver(entityName, field, rule, options, idPool);
    if (resolver === undefined) continue; // computed 字段交由后处理
    generators[field] = { generator: resolver };
    added++;
  }
  return added > 0 ? generators : undefined;
}

type BuildResult = Generator | undefined;

function buildFieldResolver(
  entityName: string,
  field: string,
  rule: MockFieldRule,
  options: GenerateFromSpecOptions | undefined,
  idPool: Map<string, (string | number)[]>,
): BuildResult {
  if (rule.compute !== undefined) return undefined; // computed → 后处理

  // 1. 固定值（strategy: "fixed" 或显式 value）
  if (rule.value !== undefined || rule.strategy === "fixed") {
    const fixed = decimalStringIfNeeded(rule, rule.value);
    return () => fixed;
  }

  // 2. ref 策略：引用父实体数据池
  const refTarget = parseRefTarget(rule.ref);
  if (rule.strategy === "ref" || refTarget !== undefined) {
    return createRefGenerator(entityName, field, idPool, refTarget);
  }

  // 3. 序列（sequence / increment，或 number + start）
  if (isSequenceStrategy(rule)) {
    return createSequenceGenerator(rule);
  }

  // 4. 样本/枚举池：samples / values / enum kind
  if (rule.samples !== undefined || rule.values !== undefined || rule.kind === "enum") {
    return createPickerGenerator(field, rule);
  }

  // 5. 按 kind 分派默认生成
  switch (rule.kind) {
    case "boolean":
      return (ctx) => random01(ctx) < 0.5;
    case "number":
      return createNumberGenerator(field, rule);
    case "date":
      return createDateGenerator(field, rule);
    case "string":
      return createStringGenerator(field, rule, options?.faker);
    case "decimal":
      return createDecimalGenerator(rule);
  }
  return undefined;
}

/** v4.10.181+ (MockDataSpec 对称): decimal 线形态为字符串，数值样本/固定值统一转十进制文本 */
function decimalStringIfNeeded(rule: MockFieldRule, value: unknown): unknown {
  if (rule.kind === "decimal" && typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("[tsclient-mock] generateFromSpec: kind=decimal 的数值必须是有限数字或十进制字符串。");
    }
    // v4.10.183 (C8): 复用 formatDecimal，消 String(1e-7) → "1e-7" vs C# "0.0000001" 分叉。
    const parsed = parseDecimalInput(value);
    return parsed === undefined ? String(value) : formatDecimal(parsed);
  }
  return value;
}

function createDecimalGenerator(rule: MockFieldRule): Generator {
  const lo = Math.trunc(rule.min ?? 0);
  const hi = Math.trunc(rule.max ?? 100);
  const lower = Math.min(lo, hi);
  const span = Math.abs(hi - lo);
  return (ctx) => String(lower + Math.floor(random01(ctx) * (span + 1)));
}

function isSequenceStrategy(rule: MockFieldRule): boolean {
  if (rule.strategy === "sequence" || rule.strategy === "increment" || rule.strategy === "sequential") {
    return true;
  }
  return rule.kind === "number"
    && rule.start !== undefined
    && rule.min === undefined
    && rule.max === undefined
    && rule.distribution === undefined;
}

function parseRefTarget(ref: string | undefined): { entity: string; field: string } | undefined {
  if (ref === undefined || ref === "") return undefined;
  const parts = ref.split(".");
  if (parts.length === 1) return { entity: parts[0], field: "id" };
  return { entity: parts[0], field: parts.slice(1).join(".") };
}

function createRefGenerator(
  entityName: string,
  field: string,
  idPool: Map<string, (string | number)[]>,
  target: { entity: string; field: string } | undefined,
): Generator {
  const refInfo = target ?? { entity: "", field: "id" };
  let warned = false;
  return (ctx) => {
    const pool = getFieldPool(idPool, refInfo.entity, refInfo.field);
    if (pool !== undefined && pool.length > 0) {
      return pool[Math.floor(random01(ctx) * pool.length)];
    }
    if (!warned) {
      warned = true;
      console.warn(
        `[tsclient-mock] 字段 "${field}"（实体 "${entityName}"）引用目标 "${refInfo.entity}.${refInfo.field}"`
        + " 的数据池为空，回退为占位引用。",
      );
    }
    return `mock-${ctx.state.idCounter++}`;
  };
}

function createSequenceGenerator(rule: MockFieldRule): Generator {
  let n = rule.start ?? 1;
  return () => {
    const value = n;
    n += 1;
    if (rule.kind === "string") return `seq-${value}`;
    if (rule.kind === "decimal") return String(value);
    return value;
  };
}

/** 从枚举/样本池选择（uniform / weighted / cyclic；gaussian 降级为 uniform） */
function createPickerGenerator(
  field: string,
  rule: MockFieldRule,
): Generator {
  const pool = (rule.samples !== undefined && rule.samples.length > 0)
    ? rule.samples
    : (rule.values ?? []);
  const weights = normalizeWeights(rule.weights, pool.length);
  const distribution = rule.distribution ?? (weights !== undefined ? "weighted" : "uniform");
  let cycleIndex = 0;
  let gaussianWarned = false;

  const emptyFallback = (): unknown => (rule.kind === "number" ? 0 : rule.kind === "decimal" ? "0" : "ACTIVE");

  return (ctx) => {
    if (distribution === "cyclic") {
      if (pool.length === 0) return emptyFallback();
      const value = pool[cycleIndex % pool.length];
      cycleIndex += 1;
      return decimalStringIfNeeded(rule, value);
    }
    if (distribution === "gaussian") {
      if (!gaussianWarned) {
        gaussianWarned = true;
        console.warn(`[tsclient-mock] 字段 "${field}" distribution=gaussian 暂不支持，降级为 uniform。`);
      }
    }
    if (pool.length === 0) return emptyFallback();
    if (distribution === "weighted" && weights !== undefined) {
      return decimalStringIfNeeded(rule, pool[weightedIndex(weights, random01(ctx))]);
    }
    return decimalStringIfNeeded(rule, pool[Math.floor(random01(ctx) * pool.length)]);
  };
}

function createNumberGenerator(field: string, rule: MockFieldRule): Generator {
  const distribution = rule.distribution ?? "uniform";
  if (distribution === "gaussian") {
    console.warn(`[tsclient-mock] 字段 "${field}" distribution=gaussian 暂不支持，降级为 uniform。`);
  }
  if (distribution === "weighted") {
    console.warn(`[tsclient-mock] 字段 "${field}" 为 number 且无 values 样本，weighted 分布降级为 uniform。`);
  }
  const lo = rule.min ?? 0;
  const hi = rule.max ?? 100;
  const lower = Math.min(lo, hi);
  const span = Math.abs(hi - lo);
  return (ctx) => lower + Math.floor(random01(ctx) * (span + 1));
}

function createDateGenerator(field: string, rule: MockFieldRule): Generator {
  if (rule.between !== undefined) {
    const from = parseDateTime(rule.between[0]);
    const to = parseDateTime(rule.between[1]);
    if (from !== undefined && to !== undefined && to.getTime() >= from.getTime()) {
      return (ctx) => new Date(from.getTime() + random01(ctx) * (to.getTime() - from.getTime()));
    }
    console.warn(`[tsclient-mock] 字段 "${field}" 的 between 区间非法（${rule.between[0]} ~ ${rule.between[1]}），回退为逐条递增。`);
  }
  return (ctx) => new Date(ctx.dateBase.getTime() + ctx.state.counter * 1000);
}

function createStringGenerator(
  field: string,
  rule: MockFieldRule,
  faker: Record<string, unknown> | undefined,
): Generator {
  const fakerPath = rule.fakerMethod ?? (rule.strategy.includes(".") ? rule.strategy : undefined);
  if (fakerPath !== undefined && faker !== undefined) {
    const segments = fakerPath.split(".");
    return (ctx) => {
      const value = callFakerMethod(faker, segments);
      if (value !== undefined && value !== null) return value;
      return fallbackString(ctx, field, rule);
    };
  }
  if (rule.pattern !== undefined) {
    return (ctx) => patternedString(ctx, rule.pattern ?? "");
  }
  return (ctx) => fallbackString(ctx, field, rule);
}

// ── 辅助：随机 / 权重 / faker ──

function random01(ctx: GeneratorContext): number {
  ctx.state.seed = (Math.imul(ctx.state.seed, 1664525) + 1013904223) >>> 0;
  return ctx.state.seed / 0x100000000;
}

function normalizeWeights(weights: number[] | undefined, length: number): number[] | undefined {
  if (weights === undefined || weights.length === 0 || length === 0) return undefined;
  const normalized = weights.slice(0, length).map((w) => (Number.isFinite(w) && w >= 0 ? w : 0));
  const sum = normalized.reduce((a, b) => a + b, 0);
  if (sum <= 0) return undefined;
  return normalized.map((w) => w / sum);
}

function weightedIndex(weights: number[], random: number): number {
  let acc = 0;
  for (let i = 0; i < weights.length; i++) {
    acc += weights[i];
    if (random <= acc) return i;
  }
  return weights.length - 1;
}

function callFakerMethod(faker: Record<string, unknown>, segments: string[]): unknown {
  let current: unknown = faker;
  for (const segment of segments) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  if (typeof current !== "function") return undefined;
  const raw = current();
  if (typeof raw === "string" || typeof raw === "number") return raw;
  return raw !== undefined && raw !== null ? String(raw) : undefined;
}

function fallbackString(ctx: GeneratorContext, field: string, rule: MockFieldRule): string {
  const pool = rule.samples ?? rule.values;
  if (pool !== undefined && pool.length > 0) return String(pool[0]);
  if (rule.pattern !== undefined && rule.pattern !== "") return patternedString(ctx, rule.pattern);
  return `mock-${field}`;
}

/** 轻量 pattern 填充：#=数字 X=大写字母 x=小写字母，其余字符原样保留。使用确定性 LCG，同 seed 可复现。 */
function patternedString(ctx: GeneratorContext, pattern: string): string {
  const upper = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const lower = upper.toLowerCase();
  let output = "";
  for (const char of pattern) {
    if (char === "#") output += Math.floor(random01(ctx) * 10);
    else if (char === "X") output += upper[Math.floor(random01(ctx) * upper.length)];
    else if (char === "x") output += lower[Math.floor(random01(ctx) * lower.length)];
    else output += char;
  }
  return output;
}

// ── 类型提示（_types） ──

/** 仅当存在 schema 覆盖时才回退工厂启发式；否则由规则派生 MockFieldSchema */
function buildTypeHints(
  entityName: string,
  entity: MockEntitySpec,
  schemas: Record<string, Record<string, unknown>> | undefined,
): Record<string, MockFieldSchema> | undefined {
  const hints: Record<string, MockFieldSchema> = {};
  const external = schemas?.[entityName];
  if (external !== undefined) {
    for (const [name, schemaRaw] of Object.entries(external)) {
      if (isFieldSchemaLike(schemaRaw)) hints[name] = schemaRaw;
    }
  }
  for (const [field, rule] of Object.entries(entity.fields)) {
    hints[field] = ruleToSchema(rule);
  }
  // v4.10.183 (C-37/C5): decimal computed 字段由 applyComputed 写入，不参与工厂预生成
  // （否则计算无值/溢出时会残留工厂默认值，与 C# 语义分叉）；number/string 保持原行为。
  for (const [field, rule] of Object.entries(entity.fields)) {
    if (rule.kind === "decimal" && rule.compute !== undefined) delete hints[field];
  }
  return Object.keys(hints).length > 0 ? hints : undefined;
}

function ruleToSchema(rule: MockFieldRule): MockFieldSchema {
  const schema: MockFieldSchema = { kind: rule.kind };
  if (rule.kind === "enum") {
    const enumValues = rule.values ?? rule.samples;
    if (enumValues !== undefined && enumValues.length > 0) {
      schema.enumValues = enumValues as (string | number)[];
    }
  }
  return schema;
}

function isFieldSchemaLike(value: unknown): value is MockFieldSchema {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const kind = (value as { kind?: unknown }).kind;
  return typeof kind === "string";
}

// ── 后处理：computed / nullable / relation / id 池 ──

/** computed：引用同一实体内的其他字段计算（含 relation 填充的 FK 字段） */
function applyComputed(entity: MockEntitySpec, items: Record<string, unknown>[]): void {
  for (const item of items) {
    for (const [field, rule] of Object.entries(entity.fields)) {
      if (rule.compute !== undefined) {
        const value = rule.kind === "decimal"
          ? evaluateComputeDecimal(rule.compute, item)
          : evaluateCompute(rule.compute, item);
        if (value !== undefined) item[field] = value;
      }
    }
  }
}

/** nullable：按权重（确定性随机）将字段置 null */
function applyNullable(entityName: string, entity: MockEntitySpec, items: Record<string, unknown>[]): void {
  for (const item of items) {
    for (const [field, rule] of Object.entries(entity.fields)) {
      const weight = rule.nullable?.weight;
      if (typeof weight === "number") {
        const state = { s: hashString(`${entityName}\u0000${field}\u0000${itemIndexKey(item)}`) };
        if (lcgNext(state) < weight) item[field] = null;
      }
    }
  }
}

function itemIndexKey(item: Record<string, unknown>): string {
  const id = item.id ?? item.Id;
  if (typeof id === "string" || typeof id === "number") return String(id);
  return JSON.stringify(item) ?? "";
}

function evaluateCompute(expr: MockComputeExpr, record: Record<string, unknown>): unknown {
  if (ARITHMETIC_OPS.includes(expr.op as (typeof ARITHMETIC_OPS)[number])) {
    let result = 0;
    let started = false;
    for (const operand of expr.operands) {
      const raw = resolveOperand(operand, record, expr.op);
      if (raw === undefined) continue;
      const num = Number(raw);
      if (Number.isNaN(num)) continue;
      if (expr.op === "add") {
        result += num;
      } else if (expr.op === "subtract") {
        result = started ? result - num : num;
      } else if (expr.op === "multiply") {
        result = started ? result * num : num;
      } else if (num !== 0) {
        result = started ? result / num : num;
      }
      started = true;
    }
    return started ? result : undefined;
  }
  // coalesce：返回第一个非 null/undefined 操作数
  if (expr.op === "coalesce") {
    for (const operand of expr.operands) {
      const value = resolveOperand(operand, record, "coalesce");
      if (value !== undefined && value !== null) return value;
    }
    return undefined;
  }
  return undefined;
}

function resolveOperand(
  operand: MockComputeExpr["operands"][number],
  record: Record<string, unknown>,
  op: MockComputeExpr["op"],
): unknown {
  if (operand.literal !== undefined) return operand.literal;
  if (operand.expr !== undefined) return evaluateCompute(operand.expr, record);
  if (operand.field !== undefined) {
    const value = record[operand.field];
    if (value === undefined) return undefined;
    if ((ARITHMETIC_OPS as readonly string[]).includes(op)) {
      const num = Number(value);
      return Number.isNaN(num) ? undefined : num;
    }
    return value;
  }
  return undefined;
}

/**
 * v4.10.183 (C-37): kind:"decimal" computed 精确十进制求值（BigInt；与 .NET decimal 同域/同精度）。
 * 返回规范十进制文本或 undefined（无值/溢出）。
 */
function evaluateComputeDecimal(expr: MockComputeExpr, record: Record<string, unknown>): unknown {
  if (ARITHMETIC_OPS.includes(expr.op as (typeof ARITHMETIC_OPS)[number])) {
    let result = decimalZero();
    let started = false;
    for (const operand of expr.operands) {
      const raw = resolveOperandDecimal(operand, record);
      if (raw === undefined || raw === null) continue;
      const num = parseDecimalInput(raw);
      if (num === undefined) continue;
      if (expr.op === "add") {
        const next = decimalAdd(result, num);
        if (next === undefined) return undefined;
        result = next;
      } else if (expr.op === "subtract") {
        if (started) {
          const next = decimalSubtract(result, num);
          if (next === undefined) return undefined;
          result = next;
        } else {
          result = num;
        }
      } else if (expr.op === "multiply") {
        if (started) {
          const next = decimalMultiply(result, num);
          if (next === undefined) return undefined;
          result = next;
        } else {
          result = num;
        }
      } else if (!decimalIsZero(num)) {
        if (started) {
          const next = decimalDivide(result, num);
          if (next === undefined) return undefined;
          result = next;
        } else {
          result = num;
        }
      }
      started = true;
    }
    return started ? formatDecimal(result) : undefined;
  }
  // coalesce：返回首个非 null/undefined 操作数；number 规范文本、string 原样保留（对齐 C# wire 语义）
  if (expr.op === "coalesce") {
    for (const operand of expr.operands) {
      const value = resolveOperandDecimal(operand, record);
      if (value !== undefined && value !== null) {
        if (typeof value === "number") {
          const parsed = parseDecimalInput(value);
          if (parsed === undefined) continue; // C5/MINOR-4: 超域数值字面量视为无值，继续下一操作数
          return formatDecimal(parsed);
        }
        return value;
      }
    }
    return undefined;
  }
  return undefined;
}

function resolveOperandDecimal(
  operand: MockComputeExpr["operands"][number],
  record: Record<string, unknown>,
): unknown {
  if (operand.literal !== undefined) return operand.literal;
  if (operand.expr !== undefined) return evaluateComputeDecimal(operand.expr, record);
  if (operand.field !== undefined) return record[operand.field];
  return undefined;
}

/** relation（belongsTo）：将子实体的 FK 字段指向父实体数据池成员 */
function applyRelations(
  entityName: string,
  entity: MockEntitySpec,
  items: Record<string, unknown>[],
  idPool: Map<string, (string | number)[]>,
): void {
  for (const relation of entity.relations ?? []) {
    if (relation.type !== "belongsTo") continue;
    const pool = getFieldPool(idPool, relation.targetEntity, relation.targetField);
    if (pool === undefined || pool.length === 0) {
      console.warn(
        `[tsclient-mock] 实体 "${entityName}" 的关系 "${relation.field}"`
        + ` 引用 "${relation.targetEntity}.${relation.targetField}" 的数据池为空，跳过 FK 填充。`,
      );
      continue;
    }
    let offset = 0;
    for (const item of items) {
      item[relation.field] = pool[offset % pool.length];
      offset += 1;
    }
  }
}

/** 收集实体的标量字段值，供 ref / relation 引用（id 别名 id/Id 入主池） */
function collectIds(
  entityName: string,
  items: Record<string, unknown>[],
  idPool: Map<string, (string | number)[]>,
): void {
  const idOwner = idPool.get(entityName);
  const mainPool = idOwner !== undefined ? idOwner : [];
  for (const item of items) {
    const id = item.id ?? item.Id;
    if (typeof id === "string" || typeof id === "number") mainPool.push(id);
    for (const [field, value] of Object.entries(item)) {
      if (typeof value !== "string" && typeof value !== "number") continue;
      pushPool(idPool, `${entityName}.${field}`, value);
    }
  }
  if (mainPool.length > 0) idPool.set(entityName, mainPool);
}

function getFieldPool(
  idPool: Map<string, (string | number)[]>,
  targetEntity: string,
  targetField: string | undefined,
): (string | number)[] | undefined {
  if (targetEntity === "") return undefined;
  if (targetField === undefined || targetField === "id" || targetField === "Id") {
    return idPool.get(targetEntity);
  }
  return idPool.get(`${targetEntity}.${targetField}`) ?? idPool.get(targetEntity);
}

function pushPool(idPool: Map<string, (string | number)[]>, key: string, value: string | number): void {
  const existing = idPool.get(key);
  if (existing !== undefined) {
    existing.push(value);
  } else {
    idPool.set(key, [value]);
  }
}

// ── 辅助：日期 / 哈希（确定性随机） ──

function parseDateTime(input: string): Date | undefined {
  const parsed = new Date(input);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function hashString(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function lcgNext(state: { s: number }): number {
  state.s = (Math.imul(state.s, 1664525) + 1013904223) >>> 0;
  return state.s / 0x100000000;
}

// ── DatasetSeed 序列化（浏览器安全，无 Node 依赖） ──

/**
 * Serialize a DatasetSeed to a JSON string.
 * Browser-safe — no Node.js runtime dependencies.
 */
export function serializeDatasetSeed(
  seed: DatasetSeed,
  options?: { pretty?: boolean },
): string {
  const pretty = options?.pretty ?? true;
  return pretty ? JSON.stringify(seed, null, 2) : JSON.stringify(seed);
}

/**
 * Parse a JSON string into a DatasetSeed.
 * Validates the structure is Record<string, Record<string, unknown>[]>.
 * Browser-safe — no Node.js runtime dependencies.
 */
export function parseDatasetSeed(json: string): DatasetSeed {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error("Invalid JSON: unable to parse input");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Invalid DatasetSeed: expected a non-null object");
  }
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!Array.isArray(value)) {
      throw new Error(`Invalid DatasetSeed: value for key "${key}" is not an array`);
    }
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        throw new Error(`Invalid DatasetSeed: item at "${key}[${i}]" is not a record`);
      }
    }
  }
  return parsed as DatasetSeed;
}