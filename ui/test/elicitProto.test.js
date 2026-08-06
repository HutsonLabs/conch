// Pins the pure elicitation/dialog builders (ui/src/elicitProto.js) against
// the MCP elicitation schema and request_user_dialog kinds the 2.1.223 CLI
// bundles (docs/claude-2.1.223-protocol-notes.md §9). The rule that matters:
// a schema we can't fully collect yields null — the caller auto-declines —
// never a half-rendered form.
import { test, expect } from "bun:test";
import {
  SUPPORTED_DIALOG_KINDS,
  buildFormModel,
  initialFormValues,
  validateFormValues,
  buildAcceptContent,
  dialogModel,
} from "../src/elicitProto.js";

// --- buildFormModel ---------------------------------------------------------

test("form model covers string, number, integer, boolean with required markers", () => {
  const m = buildFormModel({
    type: "object",
    properties: {
      name: { type: "string", title: "Your name", description: "as registered", minLength: 2 },
      age: { type: "integer", minimum: 0, maximum: 150 },
      score: { type: "number" },
      subscribe: { type: "boolean", default: true },
    },
    required: ["name", "age"],
  });
  expect(m.fields.map((f) => [f.key, f.kind, f.required])).toEqual([
    ["name", "string", true],
    ["age", "integer", true],
    ["score", "number", false],
    ["subscribe", "boolean", false],
  ]);
  expect(m.fields[0].title).toBe("Your name");
  expect(m.fields[1].minimum).toBe(0);
  // Untitled fields fall back to the key.
  expect(m.fields[2].title).toBe("score");
});

test("enum fields: bare enum, enumNames labels, and oneOf const/title", () => {
  const m = buildFormModel({
    type: "object",
    properties: {
      color: { type: "string", enum: ["r", "g"], enumNames: ["Red", "Green"] },
      size: { type: "string", oneOf: [{ const: "s", title: "Small" }, { const: "l", title: "Large" }] },
    },
  });
  expect(m.fields[0].kind).toBe("enum");
  expect(m.fields[0].options).toEqual([
    { value: "r", label: "Red" },
    { value: "g", label: "Green" },
  ]);
  expect(m.fields[1].options).toEqual([
    { value: "s", label: "Small" },
    { value: "l", label: "Large" },
  ]);
});

test("multi-select arrays: items.enum and items.anyOf const/title", () => {
  const m = buildFormModel({
    type: "object",
    properties: {
      tags: { type: "array", items: { type: "string", enum: ["a", "b"] }, minItems: 1 },
      picks: { type: "array", items: { anyOf: [{ const: "x", title: "Ex" }] } },
    },
  });
  expect(m.fields[0].kind).toBe("multiselect");
  expect(m.fields[0].minItems).toBe(1);
  expect(m.fields[1].options).toEqual([{ value: "x", label: "Ex" }]);
});

test("unsupported shapes yield null (auto-decline), never a partial form", () => {
  expect(buildFormModel(undefined)).toBeNull();
  expect(buildFormModel({ type: "object" })).toBeNull(); // no properties
  expect(buildFormModel({ type: "object", properties: {} })).toBeNull(); // empty
  // One bad field poisons the whole form — a silently dropped field would
  // send the server an incomplete answer it has no way to detect.
  expect(buildFormModel({
    type: "object",
    properties: { ok: { type: "string" }, bad: { type: "object" } },
  })).toBeNull();
  // Free-form arrays (no enum/anyOf constraint) are not collectable.
  expect(buildFormModel({
    type: "object",
    properties: { xs: { type: "array", items: { type: "string" } } },
  })).toBeNull();
});

// --- initialFormValues / validateFormValues ---------------------------------

const fields = (schema) => buildFormModel(schema).fields;

test("initial values seed schema defaults and empty per-kind values", () => {
  const f = fields({
    type: "object",
    properties: {
      a: { type: "string", default: "hi" },
      b: { type: "boolean" },
      c: { type: "array", items: { type: "string", enum: ["x"] } },
      d: { type: "number" },
    },
  });
  expect(initialFormValues(f)).toEqual({ a: "hi", b: false, c: [], d: "" });
});

test("validation: required, numeric bounds, integer-ness, string lengths, item counts", () => {
  const f = fields({
    type: "object",
    properties: {
      name: { type: "string", minLength: 3 },
      age: { type: "integer", minimum: 18, maximum: 99 },
      tags: { type: "array", items: { type: "string", enum: ["a", "b"] }, minItems: 1 },
    },
    required: ["name", "age"],
  });
  expect(validateFormValues(f, { name: "", age: "", tags: [] }).errors).toEqual({
    name: "required",
    age: "required",
    // tags is optional: an empty multiselect is fine even with minItems.
  });
  expect(validateFormValues(f, { name: "ab", age: "17.5", tags: ["a"] }).errors).toEqual({
    name: "min length 3",
    age: "must be an integer",
  });
  expect(validateFormValues(f, { name: "abc", age: "200", tags: [] }).errors).toEqual({
    age: "max 99",
  });
  const ok = validateFormValues(f, { name: "abc", age: "42", tags: ["a"] });
  expect(ok.ok).toBe(true);
  expect(ok.errors).toEqual({});
});

// --- buildAcceptContent -----------------------------------------------------

test("accept content is typed per schema and omits blank optionals", () => {
  const f = fields({
    type: "object",
    properties: {
      name: { type: "string" },
      note: { type: "string" },
      age: { type: "integer" },
      pct: { type: "number" },
      yes: { type: "boolean" },
      tags: { type: "array", items: { type: "string", enum: ["a", "b"] } },
    },
  });
  const content = buildAcceptContent(f, {
    name: "hut", note: "", age: "42", pct: "1.5", yes: true, tags: ["b"],
  });
  expect(content).toEqual({ name: "hut", age: 42, pct: 1.5, yes: true, tags: ["b"] });
  // Booleans always land (false is an answer, not an omission).
  expect(buildAcceptContent(f, { yes: false })).toEqual({ yes: false });
});

// --- dialogModel / SUPPORTED_DIALOG_KINDS -----------------------------------

test("advertised kinds match the official extension's set exactly", () => {
  expect(SUPPORTED_DIALOG_KINDS).toEqual([
    "refusal_fallback_prompt",
    "fable_overage_consent_prompt",
  ]);
  // Every advertised kind must render — declaring a kind without a card would
  // park a dialog nothing can answer.
  for (const kind of SUPPORTED_DIALOG_KINDS) {
    expect(dialogModel(kind, {})).not.toBeNull();
  }
});

test("refusal_fallback_prompt: result values and cancel option per the wire enum", () => {
  const m = dialogModel("refusal_fallback_prompt", {
    originalModel: "fable", fallbackModel: "sonnet", guidanceText: "Try again.",
  });
  expect(m.body).toBe("Try again.");
  expect(m.options.map((o) => o.result)).toEqual(["retry_fallback", "edit_prompt", null]);
  expect(m.options[0].label).toContain("sonnet");
});

test("fable_overage_consent_prompt: consent / switch_default / cancel, with balance", () => {
  const m = dialogModel("fable_overage_consent_prompt", {
    overagesEnabled: true, balanceCents: 1234, currency: "USD",
  });
  expect(m.options.map((o) => o.result)).toEqual(["consent", "switch_default", null]);
  expect(m.body).toContain("12.34 USD");
  // Absent balance doesn't invent one.
  expect(dialogModel("fable_overage_consent_prompt", {}).body).not.toContain("Balance");
});

test("unknown kinds (incl. mcp_url_elicitation) yield null — cancelled fallback", () => {
  expect(dialogModel("mcp_url_elicitation", {})).toBeNull();
  expect(dialogModel("something_new", {})).toBeNull();
  expect(dialogModel(undefined, {})).toBeNull();
});
