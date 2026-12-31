import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  ProvisionalRender,
  ProvisionalRenderGate,
  ProvisionalWriteError,
} from "./provisional-render.ts";

function setup() {
  const events: string[] = [];
  const gate = new ProvisionalRenderGate({
    onClose: (lingers) => events.push(lingers ? "closed, lingers" : "closed"),
    onRefused: (reason) => events.push(reason),
  });
  const start = () => {
    const render = new ProvisionalRender();
    gate.add(render, () => true);
    return render;
  };
  return { events, gate, start };
}

describe("ProvisionalRenderGate", () => {
  it("lets an undecided render read", () => {
    const { events, gate, start } = setup();
    const render = start();
    assert(gate.admitsRequest("GET", render.mark));
    assert(gate.admitsRequest("HEAD", render.mark));
    assert(gate.admitsRequest("GET", null));
    assert(render.accept());
    assertEquals(events, []);
  });

  it("throws away every undecided render once one of them writes", () => {
    const { events, gate, start } = setup();
    const [writer, other, accepted] = [start(), start(), start()];
    assert(accepted.accept());
    assertEquals(gate.admitsRequest("POST", writer.mark), false);
    for (const render of [writer, other]) {
      assertEquals(render.accept(), false);
      assertEquals(render.state, "refused");
      assert(render.signal.reason instanceof ProvisionalWriteError);
    }
    assertEquals(events, ["undecided", "closed, lingers"]);
    // Only a decision that came first stands.
    assert(gate.admitsRequest("POST", accepted.mark));
  });

  it("closes every worker that had a refused render", () => {
    const [first, second] = [setup(), setup()];
    const render = first.start();
    second.gate.add(render, () => true);
    assertEquals(first.gate.admitsRequest("POST", render.mark), false);
    assertEquals(second.events, ["closed"]);
    assertEquals(second.gate.admitsRequest("POST", render.mark), false);
    assertEquals(second.gate.admitsRequest("POST", null), false);
  });

  it("says when no accepted render is left to wait for", () => {
    const { events, start } = setup();
    const [first, second] = [start(), start()];
    first.discard();
    assertEquals(events, ["closed, lingers"]);
    second.discard();
    assertEquals(events, ["closed, lingers", "closed"]);
  });

  it("lets an accepted render write while another is undecided", () => {
    for (const acceptFirst of [true, false]) {
      const { events, gate, start } = setup();
      const [first, second] = [start(), start()];
      const [accepted, undecided] = acceptFirst ? [first, second] : [second, first];
      assert(accepted.accept());
      assert(gate.admitsRequest("POST", accepted.mark));
      assert(undecided.accept());
      assertEquals(events, []);
    }
  });

  it("refuses a missing or unknown mark only while a render is undecided", () => {
    const elsewhere = new ProvisionalRender();
    for (const mark of [null, "unknown", elsewhere.mark]) {
      const { gate, start } = setup();
      assert(gate.admitsRequest("POST", mark));
      const render = start();
      assertEquals(gate.admitsRequest("POST", mark), false);
      assertEquals(render.state, "refused");
    }
    assertEquals(elsewhere.state, "undecided");
  });

  it("does not trust the mark of a render that another worker accepted", () => {
    const [one, two] = [setup(), setup()];
    const accepted = one.start();
    accepted.accept();
    const undecided = two.start();
    assertEquals(two.gate.admitsRequest("POST", accepted.mark), false);
    assertEquals(undecided.state, "refused");
  });

  it("refuses what a discarded render still sends, which ends undecided ones too", () => {
    const { events, gate, start } = setup();
    const [discarded, accepted, undecided] = [start(), start(), start()];
    accepted.accept();
    discarded.discard();
    // The undecided one can wait for what the discarded one began to load.
    assert(gate.admitsRequest("GET", discarded.mark));
    assertEquals(gate.admitsRequest("POST", discarded.mark), false);
    assertEquals(undecided.accept(), false);
    assert(undecided.refusedForOther);
    for (const ended of [discarded, undecided]) {
      assertEquals(gate.admitsRequest("GET", ended.mark), false);
    }
    assert(gate.admitsRequest("GET", accepted.mark));
    // An unmarked one could be from the discarded render.
    assertEquals(gate.admitsUnmarked(), false);
    assert(gate.admitsRequest("POST", accepted.mark));
    assertEquals(events, ["closed, lingers", "undecided", "discarded"]);
  });

  it("tells the render that sent a refused request from the others", () => {
    const { gate, start } = setup();
    const [writer, other] = [start(), start()];
    gate.admitsRequest("POST", writer.mark);
    assertEquals([writer.refusedForOther, other.refusedForOther], [false, true]);
    const unmarked = setup();
    const only = unmarked.start();
    unmarked.gate.admitsUnmarked();
    assertEquals(only.refusedForOther, false);
  });

  it("does not linger without a render that may still send", () => {
    const { events, start } = setup();
    start().discard();
    assertEquals(events, ["closed"]);
  });

  it("keeps the first decision", () => {
    const { gate, start } = setup();
    const accepted = start();
    accepted.accept();
    accepted.discard();
    assertEquals(accepted.state, "accepted");
    assertEquals(gate.closed, false);
    const discarded = start();
    discarded.discard();
    assertEquals(discarded.accept(), false);
  });

  it("remembers that a render had begun once its worker is gone", () => {
    const { gate } = setup();
    const render = new ProvisionalRender();
    assertEquals(render.begun, false);
    let running = false;
    gate.add(render, () => running);
    assertEquals(render.begun, false);
    running = true;
    gate.workerEnds();
    running = false;
    assertEquals(render.begun, true);
  });

  it("knows that a render began in any of its workers", () => {
    const first = setup().gate;
    const second = setup().gate;
    const render = new ProvisionalRender();
    let running = false;
    first.add(render, () => running);
    second.add(render, () => false);
    assertEquals(render.begun, false);
    running = true;
    first.workerEnds();
    running = false;
    assertEquals(render.begun, true);
  });

  it("counts the writes that are on their way", async () => {
    const { gate } = setup();
    const ended = Promise.withResolvers<void>();
    gate.trackWrite("GET", ended.promise);
    gate.trackWrite("POST", ended.promise);
    assertEquals(gate.activeWrites, 1);
    ended.resolve();
    await ended.promise;
    await Promise.resolve();
    assertEquals(gate.activeWrites, 0);
  });
});
