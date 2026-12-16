// A pane's input and output at the page's end (ui/src/ptyIo.js): input is
// sent in order, one write in flight, what is typed meanwhile joined into
// the next, and a refusal reported once per run of failures; output's
// base64 payload reads back as the bytes sent.
import { test, expect } from "bun:test";
import { fromBase64, makeInputQueue, outputBytes } from "../src/ptyIo.js";

/// A send whose writes the test answers one by one.
function controlled() {
  const calls = [];
  const send = (data) =>
    new Promise((resolve, reject) => calls.push({ data, resolve, reject }));
  return { calls, send };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("one write in flight; what is typed meanwhile follows it, joined and in order", async () => {
  const { calls, send } = controlled();
  const q = makeInputQueue(send);
  q.send("a");
  q.send("b");
  q.send("c");
  expect(calls.map((c) => c.data)).toEqual(["a"]);
  calls[0].resolve();
  await tick();
  expect(calls.map((c) => c.data)).toEqual(["a", "bc"]);
  q.send("d");
  calls[1].resolve();
  await tick();
  expect(calls.map((c) => c.data)).toEqual(["a", "bc", "d"]);
  calls[2].resolve();
  await q.flushed();
});

test("a slow write can never be overtaken by a later one", async () => {
  // Writes that finish in reverse order still went out in order.
  const order = [];
  const delays = { first: 30, second: 0 };
  const q = makeInputQueue((data) => new Promise((r) => setTimeout(() => { order.push(data); r(); }, delays[data] ?? 0)));
  q.send("first");
  await tick();
  q.send("second");
  await q.flushed();
  expect(order).toEqual(["first", "second"]);
});

test("a refusal is reported once per run, and the queue carries on", async () => {
  const { calls, send } = controlled();
  const errors = [];
  let recovered = 0;
  const q = makeInputQueue(send, {
    onError: (err, { first, data }) => errors.push({ err, first, data }),
    onRecover: () => recovered++,
  });
  q.send("x");
  calls[0].reject("the program in this terminal hasn't read its input for 5s");
  await tick();
  q.send("y");
  await tick();
  calls[1].reject("still stuck");
  await tick();
  expect(errors.map((e) => [e.first, e.data])).toEqual([[true, "x"], [false, "y"]]);
  expect(q.failing).toBe(true);
  q.send("z");
  await tick();
  calls[2].resolve();
  await q.flushed();
  expect(recovered).toBe(1);
  expect(q.failing).toBe(false);
  // A new run reports again.
  q.send("w");
  await tick();
  calls[3].reject("again");
  await q.flushed();
  expect(errors.at(-1).first).toBe(true);
});

test("a send that throws is a refusal, not a wedged queue", async () => {
  const errors = [];
  let n = 0;
  const q = makeInputQueue(() => { if (n++ === 0) throw new Error("boom"); }, { onError: (e) => errors.push(String(e)) });
  q.send("a");
  await q.flushed();
  q.send("b");
  await q.flushed();
  expect(errors).toEqual(["Error: boom"]);
  expect(n).toBe(2);
});

test("empty input sends nothing; flushed resolves at once when idle", async () => {
  const { calls, send } = controlled();
  const q = makeInputQueue(send);
  q.send("");
  expect(calls).toEqual([]);
  await q.flushed();
});

test("output's base64 reads back as the bytes; the old number array still reads", () => {
  const bytes = Uint8Array.from([0, 1, 127, 128, 255, 0xe2, 0x9c, 0xb3]);
  const b64 = Buffer.from(bytes).toString("base64");
  expect([...outputBytes({ gen: 1, b64 })]).toEqual([...bytes]);
  expect([...fromBase64(b64)]).toEqual([...bytes]);
  expect([...outputBytes({ gen: 1, bytes: [104, 105] })]).toEqual([104, 105]);
  expect([...outputBytes({ gen: 1 })]).toEqual([]);
  expect(outputBytes({ gen: 1, b64: "" }).length).toBe(0);
});
