// Pure logic for MCP elicitation forms and request_user_dialog cards
// (docs/claude-2.1.223-protocol-notes.md §9). No DOM: elicitCard.js renders
// what these return, and ui/test/elicitProto.test.js pins the contract.

/// The request_user_dialog kinds term.hut can actually render, advertised via
/// initialize `supportedDialogKinds`. Matches the official VS Code extension's
/// set exactly; `mcp_url_elicitation` is deliberately absent — url-mode input
/// arrives on the `elicitation` subtype, which the panel answers directly.
export const SUPPORTED_DIALOG_KINDS = [
  "refusal_fallback_prompt",
  "fable_overage_consent_prompt",
];

// One requested_schema property → one form field, or null when the property
// uses a shape we can't render (the whole form falls back to auto-decline
// then — a half-collectable form would send the server a lie).
function fieldModel(key, prop) {
  if (!prop || typeof prop !== "object") return null;
  const base = {
    key,
    title: prop.title || key,
    description: prop.description ?? "",
    required: false, // stamped by buildFormModel
    default: prop.default,
  };
  // Enum variants first: they carry type:"string" too, so they must win.
  if (Array.isArray(prop.enum)) {
    return {
      ...base,
      kind: "enum",
      options: prop.enum.map((v, i) => ({
        value: String(v),
        label: String(prop.enumNames?.[i] ?? v),
      })),
    };
  }
  if (Array.isArray(prop.oneOf)) {
    const options = prop.oneOf.map((o) =>
      o && typeof o === "object" && "const" in o
        ? { value: String(o.const), label: String(o.title ?? o.const) }
        : null);
    if (options.some((o) => o == null)) return null;
    return { ...base, kind: "enum", options };
  }
  switch (prop.type) {
    case "string":
      return {
        ...base,
        kind: "string",
        minLength: prop.minLength,
        maxLength: prop.maxLength,
        format: prop.format,
      };
    case "number":
    case "integer":
      return {
        ...base,
        kind: prop.type,
        minimum: prop.minimum,
        maximum: prop.maximum,
      };
    case "boolean":
      return { ...base, kind: "boolean" };
    case "array": {
      // Multi-select: items constrained to a string enum or {const,title} set.
      const items = prop.items;
      let options = null;
      if (Array.isArray(items?.enum)) {
        options = items.enum.map((v) => ({ value: String(v), label: String(v) }));
      } else if (Array.isArray(items?.anyOf)) {
        options = items.anyOf.map((o) =>
          o && typeof o === "object" && "const" in o
            ? { value: String(o.const), label: String(o.title ?? o.const) }
            : null);
        if (options.some((o) => o == null)) return null;
      }
      if (!options) return null;
      return {
        ...base,
        kind: "multiselect",
        options,
        minItems: prop.minItems,
        maxItems: prop.maxItems,
      };
    }
  }
  return null;
}

/// requested_schema → { fields:[...] }, or null when the schema is missing,
/// malformed, or uses shapes we can't collect — the caller auto-declines then.
/// Field order follows the schema's property order (MCP servers author forms
/// top-to-bottom).
export function buildFormModel(schema) {
  if (!schema || typeof schema !== "object") return null;
  if (schema.type !== "object" || !schema.properties || typeof schema.properties !== "object") {
    return null;
  }
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const fields = [];
  for (const [key, prop] of Object.entries(schema.properties)) {
    const f = fieldModel(key, prop);
    if (!f) return null;
    f.required = required.has(key);
    fields.push(f);
  }
  if (!fields.length) return null;
  return { fields };
}

/// Seed values for a fresh form: schema defaults where given, else the empty
/// value for the field kind (boolean false, multiselect [], text "").
export function initialFormValues(fields) {
  const values = {};
  for (const f of fields) {
    if (f.default !== undefined) {
      values[f.key] = f.kind === "multiselect" && !Array.isArray(f.default)
        ? []
        : f.default;
    } else if (f.kind === "boolean") values[f.key] = false;
    else if (f.kind === "multiselect") values[f.key] = [];
    else values[f.key] = "";
  }
  return values;
}

const blank = (v) => v == null || v === "" || (Array.isArray(v) && !v.length);

/// Validate raw form values (strings from inputs, arrays from checkbox groups,
/// booleans from toggles) against the fields. Returns { ok, errors } with one
/// message per offending key; a blank optional field is fine.
export function validateFormValues(fields, values) {
  const errors = {};
  for (const f of fields) {
    const v = values[f.key];
    if (blank(v)) {
      if (f.required && f.kind !== "boolean") errors[f.key] = "required";
      continue;
    }
    if (f.kind === "number" || f.kind === "integer") {
      const n = Number(v);
      if (!Number.isFinite(n)) errors[f.key] = "not a number";
      else if (f.kind === "integer" && !Number.isInteger(n)) errors[f.key] = "must be an integer";
      else if (f.minimum != null && n < f.minimum) errors[f.key] = `min ${f.minimum}`;
      else if (f.maximum != null && n > f.maximum) errors[f.key] = `max ${f.maximum}`;
    } else if (f.kind === "string") {
      const s = String(v);
      if (f.minLength != null && s.length < f.minLength) errors[f.key] = `min length ${f.minLength}`;
      else if (f.maxLength != null && s.length > f.maxLength) errors[f.key] = `max length ${f.maxLength}`;
    } else if (f.kind === "multiselect") {
      const a = Array.isArray(v) ? v : [v];
      if (f.minItems != null && a.length < f.minItems) errors[f.key] = `pick at least ${f.minItems}`;
      else if (f.maxItems != null && a.length > f.maxItems) errors[f.key] = `pick at most ${f.maxItems}`;
    }
  }
  return { ok: Object.keys(errors).length === 0, errors };
}

/// Raw form values → the accept response's `content` record, typed per the
/// schema (numbers as numbers, booleans as booleans, multiselects as string
/// arrays). Blank optional fields are omitted, not sent as "".
export function buildAcceptContent(fields, values) {
  const content = {};
  for (const f of fields) {
    const v = values[f.key];
    if (f.kind === "boolean") {
      content[f.key] = v === true || v === "true";
      continue;
    }
    if (blank(v)) continue;
    if (f.kind === "number" || f.kind === "integer") content[f.key] = Number(v);
    else if (f.kind === "multiselect") content[f.key] = (Array.isArray(v) ? v : [v]).map(String);
    else content[f.key] = String(v);
  }
  return content;
}

/// A request_user_dialog kind+payload → a renderable card model
/// { title, body, note?, options:[{label, result, primary?}] }, or null for a
/// kind we don't render (the caller answers {behavior:"cancelled"} then).
/// `result` is the inner value for {behavior:"completed", result}; a null
/// result means the button cancels instead. Shapes per notes §9.1.
export function dialogModel(kind, payload = {}) {
  switch (kind) {
    case "refusal_fallback_prompt": {
      const fallback = payload.fallbackModel || "a fallback model";
      return {
        title: "Session paused",
        body:
          payload.guidanceText ||
          `${payload.originalModel || "The model"} declined to continue this response. ` +
          `You can retry on ${fallback}, or edit your prompt and try again.`,
        options: [
          { label: `Retry on ${fallback}`, result: "retry_fallback", primary: true },
          { label: "Edit prompt", result: "edit_prompt" },
          { label: "Dismiss", result: null },
        ],
      };
    }
    case "fable_overage_consent_prompt": {
      const cents = payload.balanceCents;
      const balance =
        typeof cents === "number"
          ? ` Balance: ${(cents / 100).toFixed(2)} ${payload.currency ?? "USD"}.`
          : "";
      return {
        title: "Continue with Fable?",
        body:
          `You've reached your included usage for Fable. Continue on usage credits, ` +
          `or switch to the default model.${balance}`,
        options: [
          { label: "Continue on credits", result: "consent", primary: true },
          { label: "Switch model", result: "switch_default" },
          { label: "Dismiss", result: null },
        ],
      };
    }
  }
  return null;
}
