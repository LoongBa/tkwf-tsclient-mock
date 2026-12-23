import { describe, expect, it } from "vitest";
import type { MockFieldSchema } from "./factory.js";
import {
  parseMockDataSpec,
  generateFromSpec,
  serializeDatasetSeed,
  parseDatasetSeed,
} from "./mock-data-spec.js";
import type { DatasetSeed } from "./mock-db.js";

// ── parseMockDataSpec ───────────────────────────────────────

describe("parseMockDataSpec", () => {
  it("parses valid JSON with version=1, entities, fields", () => {
    const spec = parseMockDataSpec(
      JSON.stringify({
        version: 1,
        entities: {
          users: {
            count: 3,
            fields: {
              name: { kind: "string", strategy: "faker" },
            },
          },
        },
      }),
    );
    expect(spec.version).toBe(1);
    expect(spec.entities).toBeDefined();
    expect(Object.keys(spec.entities)).toEqual(["users"]);
    expect(spec.entities.users.count).toBe(3);
  });

  it("throws on invalid JSON string", () => {
    expect(() => parseMockDataSpec("{ bad")).toThrow(/无效的 JSON/);
  });

  it("throws when version is missing", () => {
    expect(() =>
      parseMockDataSpec(
        JSON.stringify({
          entities: { e: { count: 1, fields: { n: { kind: "string", strategy: "faker" } } } },
        }),
      ),
    ).toThrow(/version=1/);
  });

  it("throws when entities is empty", () => {
    expect(() => parseMockDataSpec(JSON.stringify({ version: 1, entities: {} }))).toThrow(
      /entities 不能为空/,
    );
  });

  it("throws when an entity lacks count", () => {
    expect(() =>
      parseMockDataSpec(
        JSON.stringify({
          version: 1,
          entities: { e: { fields: { n: { kind: "string", strategy: "faker" } } } },
        }),
      ),
    ).toThrow(/count/);
  });

  it("throws when version is not 1", () => {
    expect(() => parseMockDataSpec(JSON.stringify({ version: 2, entities: { e: { count: 1, fields: { n: { kind: "string", strategy: "faker" } } } } }))).toThrow(/version=1/);
  });

  it("throws when entities is not an object", () => {
    expect(() => parseMockDataSpec(JSON.stringify({ version: 1, entities: "bad" }))).toThrow(/缺少 entities/);
  });

  it("throws when a field lacks strategy", () => {
    expect(() =>
      parseMockDataSpec(
        JSON.stringify({ version: 1, entities: { e: { count: 1, fields: { n: { kind: "string" } } } } }),
      ),
    ).toThrow(/strategy/);
  });

  it("throws when a field has invalid kind", () => {
    expect(() =>
      parseMockDataSpec(
        JSON.stringify({
          version: 1,
          entities: { e: { count: 1, fields: { n: { kind: "color", strategy: "faker" } } } },
        }),
      ),
    ).toThrow(/kind/);
  });

  it("accepts locale, seed, and $schema", () => {
    const spec = parseMockDataSpec(
      JSON.stringify({
        $schema: "./spec.json",
        version: 1,
        locale: "zh-CN",
        seed: 42,
        entities: {
          users: { count: 1, fields: { name: { kind: "string", strategy: "faker" } } },
        },
      }),
    );
    expect(spec.locale).toBe("zh-CN");
    expect(spec.seed).toBe(42);
    expect(spec.$schema).toBe("./spec.json");
  });

  it("v4.10.181+ rejects decimal with incompatible known strategies (schema/C# aligned)", () => {
    const invalidStrategies = ["faker", "pattern", "uuid", "dateRange", "enum", "ref"];
    for (const strategy of invalidStrategies) {
      const field: Record<string, unknown> = { kind: "decimal", strategy };
      if (strategy === "dateRange") field.between = ["2026-01-01", "2026-01-02"];
      expect(() =>
        parseMockDataSpec(
          JSON.stringify({ version: 1, entities: { e: { count: 1, fields: { n: field } } } }),
        ),
      ).toThrow(/kind 必须为/);
    }
  });

  it("v4.10.181+ rejects decimal range non-integer or out-of-int32 bounds", () => {
    for (const bound of [{ min: 1.5 }, { max: 1.5 }, { min: 2147483648 }, { max: -2147483649 }]) {
      expect(() =>
        parseMockDataSpec(
          JSON.stringify({
            version: 1,
            entities: {
              e: { count: 1, fields: { n: { kind: "decimal", strategy: "range", ...bound } } },
            },
          }),
        ),
      ).toThrow(/int32 范围内的整数/);
    }
  });

  it("v4.10.181+ ignores prototype-chain properties as strategy (decimal + constructor/toString stays lenient)", () => {
    for (const strategy of ["constructor", "toString", "__proto__"]) {
      const spec = parseMockDataSpec(
        JSON.stringify({
          version: 1,
          entities: { e: { count: 1, fields: { n: { kind: "decimal", strategy } } } },
        }),
      );
      expect(spec.entities.e.fields.n.strategy).toBe(strategy);
    }
  });
});

// ── generateFromSpec ────────────────────────────────────────

describe("generateFromSpec", () => {
  it("generates a DatasetSeed with correct count for a basic spec", () => {
    const spec = parseMockDataSpec(
      JSON.stringify({
        version: 1,
        entities: {
          users: {
            count: 5,
            fields: {
              name: { kind: "string", strategy: "faker" },
            },
          },
        },
      }),
    );
    const seed = generateFromSpec(spec);
    expect(seed.users).toHaveLength(5);
    // string field should produce a value
    for (const item of seed.users) {
      expect(typeof item.name).toBe("string");
    }
  });

  it("generates FK values for belongsTo relations", () => {
    const spec = parseMockDataSpec(
      JSON.stringify({
        version: 1,
        entities: {
          users: {
            count: 3,
            fields: {
              id: { kind: "number", strategy: "sequence", start: 1 },
              name: { kind: "string", strategy: "faker" },
            },
          },
          orders: {
            count: 4,
            fields: {
              ownerId: { kind: "number", strategy: "ref", ref: "users" },
              total: { kind: "number", strategy: "range", min: 1, max: 10 },
            },
            relations: [
              { type: "belongsTo", field: "userId", targetEntity: "users", targetField: "id" },
            ],
          },
        },
      }),
    );
    const data = generateFromSpec(spec);
    expect(data.users).toHaveLength(3);
    expect(data.orders).toHaveLength(4);
    // FK values from belongsTo should exist in the users id pool
    const userIds = data.users.map((u) => u.id);
    for (const order of data.orders) {
      expect(userIds).toContain(order.userId);
    }
    // ref strategy should also reference user ids
    for (const order of data.orders) {
      expect(userIds).toContain(order.ownerId);
    }
  });

  it("evaluates computed fields (subtract + coalesce)", () => {
    const spec = parseMockDataSpec(
      JSON.stringify({
        version: 1,
        entities: {
          invoices: {
            count: 5,
            fields: {
              totalAmount: { kind: "number", strategy: "range", min: 100, max: 500 },
              discountAmount: {
                kind: "number",
                strategy: "range",
                min: 0,
                max: 50,
              },
              netAmount: {
                kind: "number",
                strategy: "computed",
                compute: {
                  op: "subtract",
                  operands: [
                    { field: "totalAmount" },
                    {
                      expr: {
                        op: "coalesce",
                        operands: [{ field: "discountAmount" }, { literal: 0 }],
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      }),
    );
    const data = generateFromSpec(spec);
    expect(data.invoices).toHaveLength(5);
    for (const inv of data.invoices) {
      const total = inv.totalAmount as number;
      const discount = (inv.discountAmount as number) ?? 0;
      expect(inv.netAmount).toBe(total - discount);
    }
  });

  it("v4.10.183 (C-37): supports computed + decimal with exact .NET decimal semantics", () => {
    const spec = parseMockDataSpec(
      JSON.stringify({
        version: 1,
        entities: {
          calc: {
            count: 1,
            fields: {
              price: { kind: "decimal", strategy: "sample", values: ["2.50"] },
              tiny: { kind: "decimal", strategy: "constant", value: 1e-7 },
              sum01: { kind: "decimal", strategy: "computed", compute: { op: "add", operands: [{ literal: 0.1 }, { literal: 0.2 }] } },
              diff: { kind: "decimal", strategy: "computed", compute: { op: "subtract", operands: [{ literal: 5 }, { literal: 0.2 }] } },
              prod: { kind: "decimal", strategy: "computed", compute: { op: "multiply", operands: [{ literal: 0.1 }, { literal: 0.2 }] } },
              q10_4: { kind: "decimal", strategy: "computed", compute: { op: "divide", operands: [{ literal: 10 }, { literal: 4 }] } },
              q1_3: { kind: "decimal", strategy: "computed", compute: { op: "divide", operands: [{ literal: 1 }, { literal: 3 }] } },
              q2_3: { kind: "decimal", strategy: "computed", compute: { op: "divide", operands: [{ literal: 2 }, { literal: 3 }] } },
              q60_7: { kind: "decimal", strategy: "computed", compute: { op: "divide", operands: [{ literal: 60 }, { literal: 7 }] } },
              q25_3: { kind: "decimal", strategy: "computed", compute: { op: "divide", operands: [{ literal: 25 }, { literal: 3 }] } },
              q800_9: { kind: "decimal", strategy: "computed", compute: { op: "divide", operands: [{ literal: 800 }, { literal: 9 }] } },
              q22_3: { kind: "decimal", strategy: "computed", compute: { op: "divide", operands: [{ literal: 22 }, { literal: 3 }] } },
              q100_3: { kind: "decimal", strategy: "computed", compute: { op: "divide", operands: [{ literal: 100 }, { literal: 3 }] } },
              q1e28_3: { kind: "decimal", strategy: "computed", compute: { op: "divide", operands: [{ literal: 1e28 }, { literal: 3 }] } },
              q4e28_3: { kind: "decimal", strategy: "computed", compute: { op: "divide", operands: [{ literal: 4e28 }, { literal: 3 }] } },
              q1_2e28: { kind: "decimal", strategy: "computed", compute: { op: "divide", operands: [{ literal: 1 }, { literal: 2e28 }] } },
              q3_2e28: { kind: "decimal", strategy: "computed", compute: { op: "divide", operands: [{ literal: 3 }, { literal: 2e28 }] } },
              qCarry: {
                kind: "decimal",
                strategy: "computed",
                compute: { op: "divide", operands: [{ literal: "19999999999999999999999999999" }, { literal: "20000000000000000000000000000" }] },
              },
              mul9: { kind: "decimal", strategy: "computed", compute: { op: "multiply", operands: [{ literal: "0.9999999999999999999999999999" }, { literal: 9 }] } },
              mulScale: { kind: "decimal", strategy: "computed", compute: { op: "multiply", operands: [{ literal: "1.2345678901234567890123456789" }, { literal: 9 }] } },
              addScale: { kind: "decimal", strategy: "computed", compute: { op: "add", operands: [{ literal: "7922816251426433759354395033.5" }, { literal: 0.5 }] } },
              overflowAdd: { kind: "decimal", strategy: "computed", compute: { op: "add", operands: [{ literal: "79228162514264337593543950335" }, { literal: 1 }] } },
              badExp: { kind: "decimal", strategy: "computed", compute: { op: "add", operands: [{ literal: "1e-7" }] } },
              badComma: { kind: "decimal", strategy: "computed", compute: { op: "add", operands: [{ literal: "1,234.5" }] } },
              badEmpty: { kind: "decimal", strategy: "computed", compute: { op: "add", operands: [{ literal: "" }] } },
              coalesceSample: { kind: "decimal", strategy: "computed", compute: { op: "coalesce", operands: [{ field: "price" }, { literal: 0 }] } },
              coalesceZero: { kind: "decimal", strategy: "computed", compute: { op: "coalesce", operands: [{ field: "missing" }, { literal: 0 }] } },
              totalPoints: { kind: "decimal", strategy: "computed", compute: { op: "multiply", operands: [{ literal: 123 }, { literal: 0.6 }] } },
              activePoints: { kind: "decimal", strategy: "computed", compute: { op: "multiply", operands: [{ field: "totalPoints" }, { literal: 0.6 }] } },
              parseRounded: { kind: "decimal", strategy: "computed", compute: { op: "add", operands: [{ literal: "7.92281625142643375935439503451" }] } },
              mulRounded: { kind: "decimal", strategy: "computed", compute: { op: "multiply", operands: [{ literal: "1.2988223362994153703859663991" }, { literal: 6.1 }] } },
              noValueField: { kind: "decimal", strategy: "computed", compute: { op: "add", operands: [{ literal: "79228162514264337593543950335" }, { literal: 1 }] } },
              fallbackFromNoValue: { kind: "decimal", strategy: "computed", compute: { op: "coalesce", operands: [{ field: "noValueField" }, { literal: 7 }] } },
              arithFromNoValue: { kind: "decimal", strategy: "computed", compute: { op: "add", operands: [{ field: "noValueField" }, { literal: 2 }] } },
              coalesceOverflowNum: { kind: "decimal", strategy: "computed", compute: { op: "coalesce", operands: [{ literal: 1e40 }, { literal: 7 }] } },
              coalesceOverflowAll: { kind: "decimal", strategy: "computed", compute: { op: "coalesce", operands: [{ literal: 1e40 }] } },
              badDotLeading: { kind: "decimal", strategy: "computed", compute: { op: "add", operands: [{ literal: ".5" }] } },
              badPlusDotLeading: { kind: "decimal", strategy: "computed", compute: { op: "add", operands: [{ literal: "+.5" }] } },
              numberComputed: { kind: "number", strategy: "computed", compute: { op: "add", operands: [{ literal: 1 }, { literal: 2 }] } },
            },
          },
        },
      }),
    );
    const item = generateFromSpec(spec).calc[0];
    expect(item.sum01).toBe("0.3");
    expect(item.diff).toBe("4.8");
    expect(item.prod).toBe("0.02");
    expect(item.q10_4).toBe("2.5");
    expect(item.q1_3).toBe("0.3333333333333333333333333333");
    expect(item.q2_3).toBe("0.6666666666666666666666666667");
    expect(item.q60_7).toBe("8.571428571428571428571428571");
    expect(item.q25_3).toBe("8.333333333333333333333333333");
    expect(item.q800_9).toBe("88.88888888888888888888888889");
    expect(item.q22_3).toBe("7.3333333333333333333333333333");
    expect(item.q100_3).toBe("33.333333333333333333333333333");
    expect(item.q1e28_3).toBe("3333333333333333333333333333.3");
    expect(item.q4e28_3).toBe("13333333333333333333333333333");
    expect(item.q1_2e28).toBe("0");
    expect(item.q3_2e28).toBe("0.0000000000000000000000000002");
    expect(item.qCarry).toBe("1");
    expect(item.mul9).toBe("8.999999999999999999999999999");
    expect(item.mulScale).toBe("11.11111101111111110111111111");
    expect(item.addScale).toBe("7922816251426433759354395034");
    expect(item.coalesceSample).toBe("2.50");
    expect(item.coalesceZero).toBe("0");
    expect(item.totalPoints).toBe("73.8");
    expect(item.activePoints).toBe("44.28");
    expect(item.parseRounded).toBe("7.922816251426433759354395035");
    expect(item.mulRounded).toBe("7.922816251426433759354395035");
    expect(item.fallbackFromNoValue).toBe("7");
    expect(item.arithFromNoValue).toBe("2");
    expect(item.coalesceOverflowNum).toBe("7");
    expect(item.tiny).toBe("0.0000001");
    expect(typeof item.numberComputed).toBe("number");
    expect(item.numberComputed).toBe(3);
    expect(item.overflowAdd).toBeUndefined();
    expect(item.noValueField).toBeUndefined();
    expect(item.coalesceOverflowAll).toBeUndefined();
    expect(item.badExp).toBeUndefined();
    expect(item.badComma).toBeUndefined();
    expect(item.badEmpty).toBeUndefined();
    expect(item.badDotLeading).toBeUndefined();
    expect(item.badPlusDotLeading).toBeUndefined();
  });

  it("applies nullable with weight ~0.3 (25-35% null in 1000 items)", () => {
    const spec = parseMockDataSpec(
      JSON.stringify({
        version: 1,
        entities: {
          items: {
            count: 1000,
            fields: {
              id: { kind: "number", strategy: "sequence", start: 1 },
              label: { kind: "string", strategy: "faker", nullable: { weight: 0.3 } },
            },
          },
        },
      }),
    );
    const data = generateFromSpec(spec);
    const nullCount = data.items.filter((i) => i.label === null).length;
    const pct = nullCount / 1000;
    expect(pct).toBeGreaterThan(0.2);
    expect(pct).toBeLessThan(0.4);
  });

  it("produces weighted distribution matching weights", () => {
    const spec = parseMockDataSpec(
      JSON.stringify({
        version: 1,
        entities: {
          widgets: {
            count: 1000,
            fields: {
              color: {
                kind: "enum",
                strategy: "pick",
                values: ["R", "G", "B"],
                weights: [0.5, 0.3, 0.2],
              },
            },
          },
        },
      }),
    );
    const data = generateFromSpec(spec);
    // With 1000 items, the counts should roughly follow the weights
    const counts = { R: 0, G: 0, B: 0 };
    for (const w of data.widgets) {
      counts[w.color as "R" | "G" | "B"]++;
    }
    // Allow generous tolerance for deterministic LCG
    expect(counts.R).toBeGreaterThan(300);
    expect(counts.G).toBeGreaterThan(150);
    expect(counts.B).toBeGreaterThan(50);
    expect(counts.R + counts.G + counts.B).toBe(1000);
  });

  it("sequence strategy increments values by 1", () => {
    const spec = parseMockDataSpec(
      JSON.stringify({
        version: 1,
        entities: {
          counters: {
            count: 10,
            fields: {
              seq: { kind: "number", strategy: "sequence", start: 1 },
            },
          },
        },
      }),
    );
    const data = generateFromSpec(spec);
    expect(data.counters).toHaveLength(10);
    for (let i = 0; i < 10; i++) {
      expect(data.counters[i].seq).toBe(i + 1);
    }
  });

  it("v4.10.181+ supports kind decimal in MockDataSpec (range/sequence/constant/sample as decimal strings)", () => {
    const spec = parseMockDataSpec(
      JSON.stringify({
        version: 1,
        entities: {
          decimals: {
            count: 2,
            fields: {
              amount: { kind: "decimal", strategy: "range", min: 1, max: 9 },
              seq: { kind: "decimal", strategy: "sequence", start: 10 },
              fixed: { kind: "decimal", strategy: "constant", value: 12.5 },
              sample: { kind: "decimal", strategy: "sample", values: [1, "2.5"] },
            },
          },
        },
      }),
    );
    const data = generateFromSpec(spec);
    expect(data.decimals).toHaveLength(2);
    expect(data.decimals.map((item) => item.seq)).toEqual(["10", "11"]);
    for (const item of data.decimals) {
      expect(typeof item.amount).toBe("string");
      expect(item.amount).toMatch(/^[1-9]$/);
      expect(item.fixed).toBe("12.5");
      expect(["1", "2.5"]).toContain(item.sample);
    }
  });

  it("v4.10.181+ defaults decimal range to 0..100 (aligned with C#/number range)", () => {
    const spec = parseMockDataSpec(
      JSON.stringify({
        version: 1,
        entities: {
          decimals: {
            count: 20,
            fields: { amount: { kind: "decimal", strategy: "range" } },
          },
        },
      }),
    );
    const data = generateFromSpec(spec);
    const values = data.decimals.map((item) => Number(item.amount));
    expect(values.every((v) => Number.isInteger(v) && v >= 0 && v <= 100)).toBe(true);
    expect(values.some((v) => v > 0)).toBe(true);
  });

  it("v4.10.181+ throws on non-finite numeric decimal value", () => {
    const spec = parseMockDataSpec(
      JSON.stringify({
        version: 1,
        entities: {
          decimals: {
            count: 1,
            fields: { fixed: { kind: "decimal", strategy: "constant", value: 1 } },
          },
        },
      }),
    );
    spec.entities.decimals.fields.fixed.value = Number.NaN;
    expect(() => generateFromSpec(spec)).toThrow(/有限数字/);
  });

  it("falls back to factory heuristics when spec has no overrides", () => {
    // A field with only kind and strategy — factory generates default values
    const spec = parseMockDataSpec(
      JSON.stringify({
        version: 1,
        entities: {
          things: {
            count: 3,
            fields: {
              id: { kind: "number", strategy: "sequence", start: 1 },
              name: { kind: "string", strategy: "faker" },
              active: { kind: "boolean", strategy: "random" },
            },
          },
        },
      }),
    );
    const data = generateFromSpec(spec);
    expect(data.things).toHaveLength(3);
    for (const item of data.things) {
      expect(typeof item.id).toBe("number");
      expect(typeof item.name).toBe("string");
      expect(typeof item.active).toBe("boolean");
    }
  });

  it("passes _types to factory when schemas option is provided", () => {
    const spec = parseMockDataSpec(
      JSON.stringify({
        version: 1,
        entities: {
          products: {
            count: 3,
            fields: {
              sku: { kind: "string", strategy: "sequence" },
              price: { kind: "number", strategy: "range", min: 10, max: 50 },
            },
          },
        },
      }),
    );
    const schemas: Record<string, Record<string, MockFieldSchema>> = {
      products: {
        sku: { kind: "string" },
        price: { kind: "number" },
      },
    };
    const data = generateFromSpec(spec, { schemas });
    expect(data.products).toHaveLength(3);
    for (const item of data.products) {
      expect(typeof item.sku).toBe("string");
      expect(typeof item.price).toBe("number");
    }
  });

  it("is deterministic for the same seed", () => {
    const raw = JSON.stringify({
      version: 1,
      seed: 42,
      entities: {
        items: {
          count: 5,
          fields: {
            val: { kind: "number", strategy: "range", min: 0, max: 100 },
            label: { kind: "string", strategy: "faker" },
          },
        },
      },
    });
    const spec = parseMockDataSpec(raw);
    const a = generateFromSpec(spec);
    const b = generateFromSpec(spec);
    expect(a).toEqual(b);
  });

  // ── 场景化生成（v1.4.1） ─────────────────────────────────

  it("applies scenario count overrides via { scenario }", () => {
    const spec = parseMockDataSpec(
      JSON.stringify({
        version: 1,
        entities: {
          stores: {
            count: 5,
            fields: { id: { kind: "number", strategy: "sequence", start: 1 } },
          },
          logs: {
            count: 50,
            fields: { id: { kind: "number", strategy: "sequence", start: 1 } },
            relations: [
              { type: "belongsTo", field: "storeId", targetEntity: "stores", targetField: "id" },
            ],
          },
        },
        scenarios: {
          default: { stores: { count: 5 }, logs: { count: 50 } },
          minimal: { stores: { count: 1 }, logs: { count: 3 } },
          empty: { stores: { count: 0 }, logs: { count: 0 } },
        },
      }),
    );
    const data = generateFromSpec(spec, { scenario: "minimal" });
    expect(data.stores).toHaveLength(1);
    expect(data.logs).toHaveLength(3);
  });

  it("keeps default counts for entities not mentioned in the scenario (partial override)", () => {
    const spec = parseMockDataSpec(
      JSON.stringify({
        version: 1,
        entities: {
          stores: {
            count: 5,
            fields: { id: { kind: "number", strategy: "sequence", start: 1 } },
          },
          logs: {
            count: 50,
            fields: { id: { kind: "number", strategy: "sequence", start: 1 } },
          },
        },
        scenarios: {
          fewLogs: { logs: { count: 2 } },
        },
      }),
    );
    const data = generateFromSpec(spec, { scenario: "fewLogs" });
    expect(data.logs).toHaveLength(2);
    expect(data.stores).toHaveLength(5); // 未提及 → 默认 count
  });

  it("handles empty scenario (count=0) without throwing", () => {
    const spec = parseMockDataSpec(
      JSON.stringify({
        version: 1,
        entities: {
          stores: {
            count: 5,
            fields: { id: { kind: "number", strategy: "sequence", start: 1 } },
          },
          logs: {
            count: 50,
            fields: { id: { kind: "number", strategy: "sequence", start: 1 } },
            relations: [
              { type: "belongsTo", field: "storeId", targetEntity: "stores", targetField: "id" },
            ],
          },
        },
        scenarios: {
          empty: { stores: { count: 0 }, logs: { count: 0 } },
        },
      }),
    );
    const data = generateFromSpec(spec, { scenario: "empty" });
    expect(data.stores).toHaveLength(0);
    expect(data.logs).toHaveLength(0);
  });

  it("throws with available scenarios for an unknown scenario", () => {
    const spec = parseMockDataSpec(
      JSON.stringify({
        version: 1,
        entities: {
          stores: {
            count: 2,
            fields: { id: { kind: "number", strategy: "sequence", start: 1 } },
          },
        },
        scenarios: {
          default: { stores: { count: 2 } },
          minimal: { stores: { count: 1 } },
        },
      }),
    );
    expect(() => generateFromSpec(spec, { scenario: "nope" })).toThrow(/未知场景 "nope"/);
    expect(() => generateFromSpec(spec, { scenario: "nope" })).toThrow(/可用场景：default, minimal/);
  });

  it("throws when scenario is requested but spec defines none", () => {
    const spec = parseMockDataSpec(
      JSON.stringify({
        version: 1,
        entities: {
          stores: {
            count: 2,
            fields: { id: { kind: "number", strategy: "sequence", start: 1 } },
          },
        },
      }),
    );
    expect(() => generateFromSpec(spec, { scenario: "default" })).toThrow(/未定义任何场景/);
  });

  it("rejects a scenario referencing an undefined entity at parse time", () => {
    expect(() =>
      parseMockDataSpec(
        JSON.stringify({
          version: 1,
          entities: {
            stores: {
              count: 2,
              fields: { id: { kind: "number", strategy: "sequence", start: 1 } },
            },
          },
          scenarios: {
            bad: { missingEntity: { count: 1 } },
          },
        }),
      ),
    ).toThrow(/场景 "bad" 引用了未定义的实体 "missingEntity"/);
  });

  it("is deterministic for the same seed and scenario", () => {
    const raw = JSON.stringify({
      version: 1,
      seed: 7,
      entities: {
        stores: {
          count: 5,
          fields: { id: { kind: "number", strategy: "sequence", start: 1 } },
        },
        logs: {
          count: 50,
          fields: {
            id: { kind: "number", strategy: "sequence", start: 1 },
            amount: { kind: "number", strategy: "range", min: 1, max: 999 },
          },
        },
      },
      scenarios: {
        minimal: { stores: { count: 2 }, logs: { count: 4 } },
      },
    });
    const spec = parseMockDataSpec(raw);
    const a = generateFromSpec(spec, { scenario: "minimal" });
    const b = generateFromSpec(spec, { scenario: "minimal" });
    expect(a).toEqual(b);
  });

  // ── computed 管线顺序（v1.4.1） ─────────────────────────

  it("evaluates computed fields after belongsTo relations fill FK values", () => {
    const spec = parseMockDataSpec(
      JSON.stringify({
        version: 1,
        entities: {
          stores: {
            count: 3,
            fields: { id: { kind: "number", strategy: "sequence", start: 1 } },
          },
          orders: {
            count: 5,
            fields: {
              id: { kind: "number", strategy: "sequence", start: 1 },
              // constant 占位：若 computed 先于 relation 求值，将看到 -1（修复前行为）
              storeId: { kind: "number", strategy: "constant", value: -1 },
              resolvedStoreId: {
                kind: "number",
                strategy: "computed",
                compute: {
                  op: "coalesce",
                  operands: [{ field: "storeId" }, { literal: 0 }],
                },
              },
            },
            relations: [
              { type: "belongsTo", field: "storeId", targetEntity: "stores", targetField: "id" },
            ],
          },
        },
      }),
    );
    const data = generateFromSpec(spec);
    const storeIds = data.stores.map((s) => s.id);
    for (const order of data.orders) {
      expect(storeIds).toContain(order.storeId); // relation 已填充
      expect(order.resolvedStoreId).toBe(order.storeId); // computed 读到 relation 值而非 -1
    }
  });

  it("applies nullable to relation-filled fields (weight=1.0 nulls all)", () => {
    const spec = parseMockDataSpec(
      JSON.stringify({
        version: 1,
        entities: {
          stores: {
            count: 3,
            fields: { id: { kind: "number", strategy: "sequence", start: 1 } },
          },
          orders: {
            count: 5,
            fields: {
              id: { kind: "number", strategy: "sequence", start: 1 },
              storeId: {
                kind: "number",
                strategy: "constant",
                value: 0,
                nullable: { weight: 1.0 },
              },
            },
            relations: [
              { type: "belongsTo", field: "storeId", targetEntity: "stores", targetField: "id" },
            ],
          },
        },
      }),
    );
    const data = generateFromSpec(spec);
    for (const order of data.orders) {
      expect(order.storeId).toBeNull(); // nullable 在 relation 之后执行 → 置空生效
    }
  });
});

// ── serializeDatasetSeed ────────────────────────────────────

describe("serializeDatasetSeed", () => {
  const seed: DatasetSeed = {
    users: [
      { id: 1, name: "Alice" },
      { id: 2, name: "Bob" },
    ],
  };

  it("returns pretty-printed JSON by default", () => {
    const json = serializeDatasetSeed(seed);
    expect(json).toContain("\n");
    expect(json).toContain('  "id"');
  });

  it("returns compact JSON when pretty=false", () => {
    const json = serializeDatasetSeed(seed, { pretty: false });
    expect(json).not.toContain("\n");
    expect(json).toBe('{"users":[{"id":1,"name":"Alice"},{"id":2,"name":"Bob"}]}');
  });
});

// ── parseDatasetSeed ────────────────────────────────────────

describe("parseDatasetSeed", () => {
  it("parses a valid JSON DatasetSeed", () => {
    const json = JSON.stringify({
      users: [
        { id: 1, name: "Alice" },
        { id: 2, name: "Bob" },
      ],
    });
    const seed = parseDatasetSeed(json);
    expect(seed.users).toHaveLength(2);
    expect(seed.users[0].name).toBe("Alice");
  });

  it("throws on invalid JSON", () => {
    expect(() => parseDatasetSeed("{ bad")).toThrow(/Invalid JSON/);
  });

  it("throws when root is not an object", () => {
    expect(() => parseDatasetSeed("[]")).toThrow(/expected a non-null object/);
    expect(() => parseDatasetSeed("null")).toThrow(/expected a non-null object/);
  });

  it("throws when a value is not an array", () => {
    expect(() =>
      parseDatasetSeed(JSON.stringify({ users: "not-an-array" })),
    ).toThrow(/not an array/);
  });

  it("throws when an item is not a record", () => {
    expect(() => parseDatasetSeed(JSON.stringify({ users: [42] }))).toThrow(/not a record/);
  });
});

// ── Roundtrip ───────────────────────────────────────────────

describe("serializeDatasetSeed + parseDatasetSeed roundtrip", () => {
  it("produces the same structure after serialize then parse", () => {
    const original: DatasetSeed = {
      orders: [
        { id: "o1", total: 100, status: "active" },
        { id: "o2", total: 200, status: "inactive" },
      ],
    };
    const json = serializeDatasetSeed(original);
    const parsed = parseDatasetSeed(json);
    expect(parsed).toEqual(original);
  });
});