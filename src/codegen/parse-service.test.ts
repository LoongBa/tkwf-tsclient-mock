import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseDoc } from "./parse-doc";
import { parseServiceMethods, entityTypeToTableName } from "./parse-service";

const fixturePath = fileURLToPath(new URL("./__fixtures__/sample.g.ts", import.meta.url));
const fixture = readFileSync(fixturePath, "utf-8");

function setup() {
  const doc = parseDoc(fixture);
  const methods = parseServiceMethods(doc);
  return { doc, methods };
}

describe("parse-service", () => {
  it("提取所有 Service 方法（含参数和返回类型）", () => {
    const { methods } = setup();
    const names = methods.map((m) => m.name);
    expect(names).toContain("paymentLog");
    expect(names).toContain("paymentLogs");
    expect(names).toContain("createPaymentLog");
    expect(names).toContain("updatePaymentLog");
    expect(names).toContain("deletePaymentLog");
    expect(names).toContain("merchant");
    expect(methods.length).toBe(6);
  });

  it("统一单 args 对象模式：参数保留原始字段名", () => {
    const { methods } = setup();
    const paymentLogs = methods.find((m) => m.name === "paymentLogs")!;
    expect(paymentLogs.params.length).toBe(1);

    // 检查 args 结构
    const argsType = paymentLogs.params[0].typeText;
    expect(argsType).toMatch(/PaymentLogsArgs/);

    // 检查 hasWhere/hasOrder/hasForwardPagination
    expect(paymentLogs.hasWhere).toBe(true);
    expect(paymentLogs.hasOrder).toBe(true);
    expect(paymentLogs.hasForwardPagination).toBe(true);
    expect(paymentLogs.hasInput).toBe(false);
  });

  it("ChainablePromise 解包：去掉包装类型", () => {
    const { methods } = setup();
    const paymentLog = methods.find((m) => m.name === "paymentLog")!;
    expect(paymentLog.unwrappedReturnType).toBe("PaymentLog");

    const paymentLogs = methods.find((m) => m.name === "paymentLogs")!;
    expect(paymentLogs.unwrappedReturnType).toBe("PaymentLogConnection");

    const deleteMethod = methods.find((m) => m.name === "deletePaymentLog")!;
    expect(deleteMethod.unwrappedReturnType).toBe("boolean");
  });

  it("Connection 别名两层跳转：得到实体类型", () => {
    const { methods } = setup();
    const paymentLogs = methods.find((m) => m.name === "paymentLogs")!;
    expect(paymentLogs.entityType).toBe("PaymentLog");

    const merchant = methods.find((m) => m.name === "merchant")!;
    expect(merchant.entityType).toBe("Merchant");
  });

  it("单实体查询的 entityType 保留原名", () => {
    const { methods } = setup();
    const paymentLog = methods.find((m) => m.name === "paymentLog")!;
    // paymentLog 返回 PaymentLog（非 Connection），所以 entityType 就是 PaymentLog
    expect(paymentLog.entityType).toBe("PaymentLog");
  });

  it("提取 mutation 的参数特征（hasInput/hasIdField）", () => {
    const { methods } = setup();
    const create = methods.find((m) => m.name === "createPaymentLog")!;
    expect(create.hasInput).toBe(true);
    expect(create.hasIdField).toBe(false);

    const update = methods.find((m) => m.name === "updatePaymentLog")!;
    expect(update.hasInput).toBe(true);
    expect(update.hasIdField).toBe(true);

    const del = methods.find((m) => m.name === "deletePaymentLog")!;
    expect(del.hasInput).toBe(false);
    expect(del.hasIdField).toBe(true);
  });

  it("entityTypeToTableName: 实体名 → 表名", () => {
    expect(entityTypeToTableName("PaymentLog")).toBe("paymentLogs");
    expect(entityTypeToTableName("Merchant")).toBe("merchants");
    expect(entityTypeToTableName("User")).toBe("users");
    expect(entityTypeToTableName("")).toBe("");
  });
});

describe("parse-service G16 权威 isMutation（v1.4.5）", () => {
  const g16Path = fileURLToPath(new URL("./__fixtures__/sample-g16.g.ts", import.meta.url));
  const g16Fixture = readFileSync(g16Path, "utf-8");

  function setupG16() {
    const doc = parseDoc(g16Fixture);
    const methods = parseServiceMethods(doc);
    return { doc, methods };
  }

  it("Query 根 *_Execute（Remove/Create 前缀）→ isMutation=false（权威覆盖启发式）", () => {
    const { methods } = setupG16();
    // removeBuddy_Execute 的 argsTypeName "RemoveBuddy_ExecuteArgs" 以 Remove 开头——启发式会误判 mutation；
    // 权威 signal（Query const）→ query → isMutation=false（G16 根治核心）
    expect(methods.find((m) => m.name === "removeBuddy_Execute")!.isMutation).toBe(false);
    expect(methods.find((m) => m.name === "createTask_Execute")!.isMutation).toBe(false);
  });

  it("Mutation 根布尔操作类（无前缀无 input）→ isMutation=true（权威）", () => {
    const { methods } = setupG16();
    // addBuddy 的 argsTypeName "AddBuddyArgs" 不以 Create/Update/Delete/Remove/Insert 开头且无 input——
    // 启发式会误判 query；权威 signal（Mutation const）→ mutation → isMutation=true
    expect(methods.find((m) => m.name === "addBuddy")!.isMutation).toBe(true);
    expect(methods.find((m) => m.name === "lockX")!.isMutation).toBe(true);
    // loginByPassword 权威 mutation + 启发式 hasInput 双确认
    expect(methods.find((m) => m.name === "loginByPassword")!.isMutation).toBe(true);
  });

  it("不在 Query/Mutation const → 回退启发式（向后兼容）", () => {
    const { methods } = setupG16();
    // helperMethod 不在 Query/Mutation const——回退启发式（HelperArgs 无前缀无 input → query）
    expect(methods.find((m) => m.name === "helperMethod")!.isMutation).toBe(false);
  });

  it("Query 根名字含 Mutation（isThereMutation）→ isMutation=false（反混淆，Oracle S4）", () => {
    const { methods } = setupG16();
    // isThereMutation 名字含 "Mutation" 但不代表在 mutation 根——权威 signal（Query const）→ query
    expect(methods.find((m) => m.name === "isThereMutation")!.isMutation).toBe(false);
  });
});