// Which agent each shell runs, as the shared agent read (agentStore.js) last
// matched them. Two callers ask: a branch wants the Claude session in the
// focused shell (claudeBranchUi.js), and the Shell sessions panel's Stop idle
// wants to know which agents have finished (shellSessionsUi.js).
//
// Wiring it also keeps that read going in the background and hands every pass
// to auto-land (autoLandUi.js), which lands a jj workspace when the agent
// working in it goes idle. Nothing here shows, answers or ends an agent
// (noAgentControl.test.js).
import { onAgentCards, refreshAgentCards } from "./agentStore.js";
import { endable } from "./agentSessions.js";
import { sessionOnly } from "./agentModel.js";
import { noteSessionCards } from "./autoLandUi.js";

let cards = [];

/// Start the read. Called once, from main.js.
export function initShellAgents() {
  // A launch (newAgent.js) asks for a read now, not at the next pass.
  window.addEventListener("sessions-refresh", () => refreshAgentCards());
  onAgentCards((next) => {
    cards = next;
    // The sessions only: auto-land polls the detached agents itself.
    noteSessionCards(sessionOnly(next));
  });
}

/// The Claude session a terminal shows, as the last read matched it: its id
/// and directory, or null when no card for that shell knows one.
export function claudeOfShell(termId) {
  const c = cards.find((x) => x.tab?.termId === termId && x.claudeId);
  if (!c) return null;
  const { claudeId, cwd = null } = c;
  return { sessionId: claudeId, cwd };
}

/// Each agent shell's status as the last read saw it, by `hostKey|session`:
/// what Stop idle goes by.
export function agentStatuses() {
  return new Map(cards.filter(endable).map((c) => [c.id, c.status]));
}
