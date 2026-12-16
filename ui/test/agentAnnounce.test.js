// Agent state changes said to a screen reader (ui/src/agentAnnounce.js),
// from the shared agent read (agentStore.js / agentModel.js).
import { test, expect } from "bun:test";
import { agentTransitions, initAgentAnnounce } from "../src/agentAnnounce.js";

const card = (id, status, name = id) => ({ id, status, name });

test("the first pass only learns", () => {
  const { next, messages } = agentTransitions(null, [card("a", "waiting"), card("b", "done")]);
  expect(messages).toEqual([]);
  expect([...next]).toEqual([["a", "waiting"], ["b", "done"]]);
});

test("moving to waiting, finished or error is said; working and idle are not", () => {
  const prev = new Map([["a", "working"], ["b", "working"], ["c", "working"], ["d", "done"]]);
  const { messages } = agentTransitions(prev, [
    card("a", "waiting", "fix tests"),
    card("b", "done", "docs"),
    card("c", "error", "lint"),
    card("d", "idle"),
  ]);
  expect(messages).toEqual(["fix tests is waiting on you", "docs finished", "lint stopped with an error"]);
});

test("no change, no word; a new card is news only when it is waiting", () => {
  const prev = new Map([["a", "waiting"]]);
  expect(agentTransitions(prev, [card("a", "waiting")]).messages).toEqual([]);
  expect(agentTransitions(prev, [card("a", "waiting"), card("n", "done")]).messages).toEqual([]);
  expect(agentTransitions(prev, [card("a", "waiting"), card("n", "waiting", "new")]).messages)
    .toEqual(["new is waiting on you"]);
});

test("init: one announcement per pass, joining what changed", () => {
  let fn = null;
  const said = [];
  initAgentAnnounce({ onAgentCards: (f) => { fn = f; return () => {}; }, announce: (m) => said.push(m) });
  fn([card("a", "working"), card("b", "working")]);
  fn([card("a", "waiting", "A"), card("b", "done", "B")]);
  fn([card("a", "waiting", "A"), card("b", "done", "B")]);
  expect(said).toEqual(["A is waiting on you. B finished"]);
});
