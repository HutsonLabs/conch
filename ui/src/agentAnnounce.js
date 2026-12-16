// Agent state changes, said out loud. The Sessions view, the tab icons and
// the notch show an agent coming to wait on you or finishing; a screen reader
// user sees none of them. Every pass of the shared agent read (agentStore.js)
// is compared with the last, and a card that has just moved to waiting,
// finished or error is announced through a11y.js's polite live region —
// nothing else: no sound, no OS notification (noFleetNotify.test.js).
//
// Pure apart from `initAgentAnnounce`, which takes its two seams so bun can
// drive it without the store's IO.

/// What a card moving into a status says; statuses absent here are quiet.
const SAY = {
  waiting: (n) => `${n} is waiting on you`,
  done: (n) => `${n} finished`,
  error: (n) => `${n} stopped with an error`,
};

/// The announcements for one pass: `prev` is the last pass's Map id → status
/// (null before the first pass, which only learns: an app opening onto three
/// waiting agents has nothing that *changed*). Returns the next map and the
/// messages, in the cards' order.
export function agentTransitions(prev, cards) {
  const next = new Map();
  const messages = [];
  for (const c of cards ?? []) {
    if (!c?.id) continue;
    next.set(c.id, c.status);
    if (!prev) continue;
    const was = prev.get(c.id);
    if (was === c.status) continue;
    // A card first seen already finished is a dead agent turning up in the
    // listing, not one that just finished; a new card waiting is news.
    if (was === undefined && c.status !== "waiting") continue;
    const say = SAY[c.status];
    if (say) messages.push(say(c.name || "An agent"));
  }
  return { next, messages };
}

/// Subscribe to the agent read and announce what changed. Several changes in
/// one pass are one announcement: the live region speaks the last thing set.
export function initAgentAnnounce({ onAgentCards, announce }) {
  let prev = null;
  return onAgentCards((cards) => {
    const { next, messages } = agentTransitions(prev, cards);
    prev = next;
    if (messages.length) announce(messages.join(". "));
  });
}
