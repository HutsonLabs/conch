// Pure response builders for the ExitPlanMode plan-approval card (protocol
// notes §2). No DOM, no tauri: planCard.js acts on what these return, and
// ui/test/planApproval.test.js pins the wire shapes.

/// The deny message when the user rejects the plan without typing feedback —
/// paired with interrupt:true, so the CLI stops and waits.
export const KEEP_PLANNING_MSG =
  "User chose to stay in plan mode and continue planning";

/// The standard tool-rejection prefix the extension puts in front of typed
/// feedback (paired with interrupt:false, so the feedback reaches the model).
export const REJECT_PREFIX =
  "The user doesn't want to proceed with this tool use. The tool use was " +
  "rejected (eg. if it was a file edit, the new_string was NOT written to the " +
  "file). STOP what you are doing and wait for the user to tell you how to proceed.";

/// The permission mode each accepting button switches to first, via a separate
/// set_permission_mode control_request; null for the rejecting button.
export function planModeFor(kind) {
  return kind === "auto" ? "acceptEdits" : kind === "manual" ? "default" : null;
}

/// Inner can_use_tool response payload for a plan-approval decision (before
/// the toolUseID stamp). `kind` is "auto" ("Yes, and auto-accept"), "manual"
/// ("Yes, and manually approve edits") or "deny" ("No, keep planning").
export function planAnswer(kind, input, feedback = "") {
  if (kind === "auto") {
    return { behavior: "allow", updatedInput: input ?? {}, updatedPermissions: [] };
  }
  if (kind === "manual") {
    return {
      behavior: "allow",
      updatedInput: input ?? {},
      updatedPermissions: [{ type: "setMode", mode: "default", destination: "session" }],
    };
  }
  const fb = String(feedback ?? "").trim();
  return fb
    ? { behavior: "deny", message: `${REJECT_PREFIX}\n\n${fb}`, interrupt: false }
    : { behavior: "deny", message: KEEP_PLANNING_MSG, interrupt: true };
}
