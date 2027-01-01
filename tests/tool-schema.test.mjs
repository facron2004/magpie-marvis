// tests/tool-schema.test.mjs —— Marvis 工具 schema 兼容
//
// 实测：DSH 的 bash 工具 parameters 省略了 type:"object"，Marvis 直接 400
// invalid parameter；补上后 57 个工具 + reasoning_effort + 流式全部 200。

import test from "node:test"
import assert from "node:assert/strict"

import { withObjectType, normalizeTools } from "../src/marvis/tool-schema.mjs"

const BASH = {
  type: "function",
  function: {
    name: "bash",
    description: "run",
    parameters: {
      additionalProperties: false,
      properties: {
        command: { type: "string" },
        description: { type: "string" },
        idle_seconds: { maximum: 900, minimum: 1, type: "integer" },
      },
      required: ["command", "description"],
    },
  },
}

test("缺少 type 的 parameters 补成 object，且不动 additionalProperties", () => {
  const out = withObjectType(BASH.function.parameters)
  assert.equal(out.type, "object")
  assert.equal(out.additionalProperties, false)
  assert.deepEqual(out.required, ["command", "description"])
  assert.equal(out.properties.command.type, "string")
})

test("递归补嵌套 object", () => {
  const schema = {
    properties: {
      opts: { properties: { level: { type: "integer" } } },
      list: { type: "array", items: { properties: { x: { type: "string" } } } },
    },
  }
  const out = withObjectType(schema)
  assert.equal(out.type, "object")
  assert.equal(out.properties.opts.type, "object")
  assert.equal(out.properties.list.items.type, "object")
})

test("已经有 type 时原样返回（同一引用）", () => {
  const schema = { type: "object", properties: { a: { type: "string" } } }
  assert.equal(withObjectType(schema), schema)
})

test("normalizeTools：只改需要改的工具，返回新数组", () => {
  const typed = { type: "function", function: { name: "x", parameters: { type: "object", properties: {} } } }
  const out = normalizeTools([BASH, typed])
  assert.notEqual(out, undefined)
  assert.equal(out[0].function.parameters.type, "object")
  assert.equal(out[1], typed, "已合规的工具保持原对象")
})

test("normalizeTools：全部合规时返回原数组", () => {
  const tools = [{ type: "function", function: { name: "x", parameters: { type: "object", properties: {} } } }]
  assert.equal(normalizeTools(tools), tools)
  assert.equal(normalizeTools(undefined), undefined)
})

// —— 第二类 3000101：\p{…} / \P{…} 正则 ——
// 现场：BaoCut 的 mcp__baocut__skills_read 在 properties.id.pattern 里用了
// ^[\p{Ll}\p{Lo}…]+$，marvis/deepseek-v4-1-flash-261017（main-auto）整轮 400。

const UNICODE_PATTERN = "^[\\p{Ll}\\p{Lo}\\p{Lm}\\p{M}\\p{Nd}]+(?:-[\\p{Ll}\\p{Lo}]+)*$"

test("删掉含 \\p{…} 的 pattern，其余字段原样保留", () => {
  const schema = {
    type: "object",
    properties: {
      id: { type: "string", maxLength: 64, pattern: UNICODE_PATTERN, description: "id" },
      path: { type: "string", pattern: "^[a-z0-9/._-]+$", minLength: 1 },
    },
    required: ["id"],
    additionalProperties: false,
  }
  const out = withObjectType(schema)
  assert.equal("pattern" in out.properties.id, false)
  assert.equal(out.properties.id.maxLength, 64)
  assert.equal(out.properties.id.description, "id")
  assert.equal(out.properties.path.pattern, "^[a-z0-9/._-]+$", "ASCII 正则不动")
  assert.deepEqual(out.required, ["id"])
  assert.equal(out.additionalProperties, false)
})

test("删 \\P{…}，也删嵌套数组里的 \\p{…}", () => {
  const schema = {
    type: "object",
    properties: {
      a: { type: "string", pattern: "\\P{L}+" },
      b: { type: "array", items: { type: "string", pattern: "^\\p{Lu}$" } },
    },
  }
  const out = withObjectType(schema)
  assert.equal("pattern" in out.properties.a, false)
  assert.equal("pattern" in out.properties.b.items, false)
})

test("没有 \\p{…} 的 pattern 原样返回（同一引用）", () => {
  const schema = { type: "object", properties: { a: { type: "string", pattern: "^a+$" } } }
  assert.equal(withObjectType(schema), schema)
})

test("normalizeTools：支持 anthropic 的 input_schema", () => {
  const tools = [{
    name: "mcp__baocut__skills_read",
    description: "read a skill",
    input_schema: {
      type: "object",
      properties: { id: { type: "string", pattern: UNICODE_PATTERN } },
      required: ["id"],
      additionalProperties: false,
    },
  }]
  const out = normalizeTools(tools)
  assert.notEqual(out, tools)
  assert.equal("pattern" in out[0].input_schema.properties.id, false)
  assert.deepEqual(out[0].input_schema.required, ["id"])
})

test("normalizeTools：支持 responses 的平铺 parameters", () => {
  const tools = [{ type: "function", name: "x", parameters: { properties: { id: { type: "string", pattern: "\\p{L}" } } } }]
  const out = normalizeTools(tools)
  assert.notEqual(out, tools)
  assert.equal(out[0].parameters.type, "object")
  assert.equal("pattern" in out[0].parameters.properties.id, false)
})

// —— 第三类 3000101：schema 容器里的 \p{…} pattern ——
// 现场（2026-12-12，zcode 约 44 个工具）：pattern 藏在 $defs 里，前两层清洗覆盖
// 不到，整轮 400；同样的 pattern 放到 properties 顶层则 200。

test("$defs 里的 \\p{…} pattern 被删掉", () => {
  const schema = {
    type: "object",
    properties: { id: { $ref: "#/$defs/Id" } },
    $defs: {
      Id: { type: "string", pattern: UNICODE_PATTERN, maxLength: 64, description: "id" },
      Path: { type: "string", pattern: "^[a-z0-9/._-]+$", minLength: 1 },
    },
    required: ["id"],
    additionalProperties: false,
  }
  const out = withObjectType(schema)
  assert.equal("pattern" in out.$defs.Id, false)
  assert.equal(out.$defs.Id.maxLength, 64)
  assert.equal(out.$defs.Id.description, "id")
  assert.equal(out.$defs.Path.pattern, "^[a-z0-9/._-]+$", "ASCII 正则不动")
})

test("$defs 里缺 type 的对象 schema 补成 object", () => {
  const schema = {
    properties: { filter: { $ref: "#/$defs/Filter" } },
    $defs: {
      Filter: {
        properties: { level: { type: "integer" } },
        required: ["level"],
        additionalProperties: false,
      },
    },
  }
  const out = withObjectType(schema)
  assert.equal(out.type, "object")
  assert.equal(out.$defs.Filter.type, "object")
  assert.equal(out.$defs.Filter.additionalProperties, false)
  assert.deepEqual(out.$defs.Filter.required, ["level"])
})

test("$defs 修复不影响其余字段（字节不变）", () => {
  const other = { type: "string", pattern: "^ok$", enum: ["a", "b"] }
  const schema = {
    type: "object",
    description: "keep me",
    properties: { x: { type: "string", pattern: "^x$" } },
    $defs: {
      Bad: { type: "string", pattern: "\\p{L}+" },
      Other: other,
    },
    required: ["x"],
    additionalProperties: false,
  }
  const before = {
    description: JSON.stringify(schema.description),
    properties: JSON.stringify(schema.properties),
    required: JSON.stringify(schema.required),
    additionalProperties: JSON.stringify(schema.additionalProperties),
    other: JSON.stringify(schema.$defs.Other),
  }
  const out = withObjectType(schema)
  assert.equal("pattern" in out.$defs.Bad, false)
  assert.equal(JSON.stringify(out.description), before.description)
  assert.equal(JSON.stringify(out.properties), before.properties)
  assert.equal(JSON.stringify(out.required), before.required)
  assert.equal(JSON.stringify(out.additionalProperties), before.additionalProperties)
  assert.equal(JSON.stringify(out.$defs.Other), before.other)
  assert.equal(out.$defs.Other, other, "未改动的子 schema 保持同一引用")
})

test("definitions / dependentSchemas / contains / propertyNames / unevaluated* 一并递归", () => {
  const schema = {
    type: "object",
    definitions: { A: { type: "string", pattern: "\\p{L}+" } },
    dependentSchemas: {
      b: { properties: { c: { type: "string", pattern: "\\P{N}" } } },
    },
    contains: { type: "string", pattern: "^\\p{Lu}$" },
    propertyNames: { type: "string", pattern: "^\\p{Ll}" },
    unevaluatedProperties: false,
    unevaluatedItems: { type: "string", pattern: "\\p{Nd}+" },
  }
  const out = withObjectType(schema)
  assert.equal("pattern" in out.definitions.A, false)
  assert.equal(out.dependentSchemas.b.type, "object")
  assert.equal("pattern" in out.dependentSchemas.b.properties.c, false)
  assert.equal("pattern" in out.contains, false)
  assert.equal("pattern" in out.propertyNames, false)
  assert.equal(out.unevaluatedProperties, false)
  assert.equal("pattern" in out.unevaluatedItems, false)
})

test("normalizeTools：chat parameters 的 $defs 也会清洗", () => {
  const tool = {
    type: "function",
    function: {
      name: "mcp__demo__lookup",
      description: "lookup",
      parameters: {
        type: "object",
        properties: { id: { $ref: "#/$defs/Id" } },
        $defs: { Id: { type: "string", pattern: UNICODE_PATTERN } },
        required: ["id"],
      },
    },
  }
  const out = normalizeTools([tool])
  assert.notEqual(out, [tool])
  assert.equal("pattern" in out[0].function.parameters.$defs.Id, false)
  assert.deepEqual(out[0].function.parameters.required, ["id"])
})
