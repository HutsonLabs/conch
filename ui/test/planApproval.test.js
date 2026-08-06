// Pins the plan-approval response builders (ui/src/planApproval.js) against
// the 2.1.223 wire contract (docs/claude-2.1.223-protocol-notes.md §2). The
// three buttons' payloads and mode switches are exact — the CLI acts on them
// verbatim.
import { test, expect } from "bun:test";
import {
  planAnswer,
  planModeFor,
  KEEP_PLANNING_MSG,
  REJECT_PREFIX,
} from "../src/planApproval.js";

const input = { plan: "# The plan\n\n1. do things" };

test("auto-accept allows with the original input and empty updatedPermissions", () => {
  expect(planAnswer("auto", input)).toEqual({
    behavior: "allow",
    updatedInput: input,
    updatedPermissions: [],
  });
});

test("manual approve allows with a session-scoped setMode default permission", () => {
  expect(planAnswer("manual", input)).toEqual({
    behavior: "allow",
    updatedInput: input,
    updatedPermissions: [{ type: "setMode", mode: "default", destination: "session" }],
  });
});

test("keep planning without feedback denies with the stock message and interrupt:true", () => {
  expect(planAnswer("deny", input)).toEqual({
    behavior: "deny",
    message: KEEP_PLANNING_MSG,
    interrupt: true,
  });
  // Whitespace-only feedback is no feedback.
  expect(planAnswer("deny", input, "   \n").interrupt).toBe(true);
});

test("keep planning with feedback denies with prefix + feedback and interrupt:false", () => {
  const r = planAnswer("deny", input, "  cover the SSH case too  ");
  expect(r.behavior).toBe("deny");
  expect(r.interrupt).toBe(false);
  expect(r.message).toBe(`${REJECT_PREFIX}\n\ncover the SSH case too`);
});

test("a missing input still yields an object updatedInput", () => {
  expect(planAnswer("auto", undefined).updatedInput).toEqual({});
  expect(planAnswer("manual", null).updatedInput).toEqual({});
});

test("the accepting buttons switch modes first; rejecting switches nothing", () => {
  expect(planModeFor("auto")).toBe("acceptEdits");
  expect(planModeFor("manual")).toBe("default");
  expect(planModeFor("deny")).toBeNull();
});
