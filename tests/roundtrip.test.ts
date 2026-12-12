import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { issue, preview, evidence } from "../src/office/archive.js";
import { issueKiosk, lookup, verifyKiosk } from "../src/office/kiosk.js";
import { compare } from "../src/office/compare.js";
import { framed } from "../src/ingest/records.js";
import { fixture, guide, prose, type GuideSpec } from "./fixtures.js";

// A loop walk passes the temporary market and returns to the original meeting
// point (Bridge). The same stop is revisited, so directional links are needed
// in both directions and each leg can use its own visit length.
function loopGuide(returnGate: Array<{ from: number; to: number }>): GuideSpec {
  const base = guide();
  return {
    ...base,
    stops: [
      ...base.stops,
      { stop: "Market", office: "Farm", minutes: 12, windows: [{ from: 30, to: 90 }] },
    ],
    links: [
      ...base.links,
      { from: "Market", to: "Mill", minutes: 6, windows: [{ from: 28, to: 92 }] },
      { from: "Bridge", to: "Market", minutes: 4, windows: [{ from: 25, to: 90 }] },
      { from: "Mill", to: "Bridge", minutes: 4, windows: returnGate },
    ],
    routes: [
      ...base.routes,
      { route: "Loop", language: "base", first: 25, latest: 78,
        // A few minutes at the market on the way out, a full explanation at the
        // mill, and only a short stop when the walk returns to the meeting gate.
        stops: ["Bridge", "Market", "Mill", "Bridge"],
        timings: [{ stop: "Bridge", minutes: 3 }, { stop: "Market", minutes: 4 }, { stop: "Mill", minutes: 15 }] },
    ],
  };
}

test("a loop walk returns to the meeting point with real return time and the gate material used", async t => {
  const f = await fixture();
  t.after(f.close);
  const market = prose("Market", "base", 1, "临时集市摊位与归还点。", 7);
  await f.raw("farm.wire", [f.copy.barn, market]);
  await f.json("guide.json", loopGuide([{ from: 40, to: 80 }]));
  const review = await preview(f.inputs, 20);
  const loop = review.routes.find(row => row.route === "Loop")!;
  assert.equal(loop.state, "available");
  assert.deepEqual(loop.ribbon.map(row => [row.stop, row.visit.from, row.visit.to, row.leg]), [
    ["Bridge", 25, 28, "outward"],
    ["Market", 32, 36, "outward"],
    ["Mill", 42, 57, "outward"],
    ["Bridge", 61, 64, "return"],
  ]);
  // The route-level three-minute timing overrides the stop's ten-minute default
  // when Bridge is revisited, while the mill keeps its full explanation.
  assert.equal(loop.ribbon[0].visit.to - loop.ribbon[0].visit.from, 3);
  assert.deepEqual(loop.gates.map(row => [row.from, row.to, row.window, [row.walk.from, row.walk.to]]), [
    ["Bridge", "Market", { from: 25, to: 90 }, [28, 32]],
    ["Market", "Mill", { from: 28, to: 92 }, [36, 42]],
    ["Mill", "Bridge", { from: 40, to: 80 }, [57, 61]],
  ]);

  const report = f.path("loop.json");
  const frozen = await issue(f.inputs, 20, report);
  const request = {
    format: "foldout-pickup/1", report: frozen.checksum,
    kiosks: [{ kiosk: "Desk", routes: ["Loop"], hours: { from: 15, to: 40 }, languages: ["base"] }],
  };
  await f.json("pickup.json", request);
  const cards = f.path("cards.json");
  const issued = await issueKiosk(report, f.path("pickup.json"), cards);
  assert.equal(issued.record.pending.length, 0);
  const card = issued.record.cards[0];
  assert.equal(card.returnsAt, 64);
  assert.deepEqual(card.gates.at(-1), { from: "Mill", to: "Bridge", window: { from: 40, to: 80 },
    walk: { from: 57, to: 61, wait: 0 } });
  assert.equal((await lookup(cards, "Desk", "Loop", 25)).state, "available");
  assert.equal((await verifyKiosk(report, f.path("pickup.json"), cards)).verified, true);

  // Opening material is replayable from the exact original frame bytes.
  const origin = await evidence(report, f.inputs.feeds, "Loop", "Mill");
  assert.deepEqual(Buffer.from(origin.original, "base64"), framed(f.copy.mill));
});

test("an outward-feasible loop whose return gate is closed is held for verification, not printed", async t => {
  const f = await fixture();
  t.after(f.close);
  await f.raw("farm.wire", [f.copy.barn, prose("Market", "base", 1, "临时集市。", 7)]);
  // The shared courtyard gate shuts before the return leg can reach it.
  await f.json("guide.json", loopGuide([{ from: 30, to: 45 }]));
  const review = await preview(f.inputs, 20);
  const loop = review.routes.find(row => row.route === "Loop")!;
  assert.equal(loop.state, "return_pending");
  assert.deepEqual(loop.issues, [{ stop: "Bridge", reason: "return_pending", leg: "return",
    gate: "Mill/Bridge" }]);
  assert.equal(loop.ribbon.map(row => row.leg).join(","), "outward,outward,outward");

  const report = f.path("loop-held.json");
  const frozen = await issue(f.inputs, 20, report);
  const request = {
    format: "foldout-pickup/1", report: frozen.checksum,
    kiosks: [{ kiosk: "Desk", routes: ["Loop", "English"], hours: { from: 15, to: 40 },
      languages: ["base", "en"] }],
  };
  await f.json("pickup.json", request);
  const cards = f.path("cards.json");
  const issued = await issueKiosk(report, f.path("pickup.json"), cards);
  assert.deepEqual(issued.record.pending, [{ kiosk: "Desk", route: "Loop", reason: "return_pending",
    gate: "Mill/Bridge" }]);
  assert.deepEqual(issued.record.cards.map(row => row.route), ["English"]);
  assert.equal((await lookup(cards, "Desk", "Loop", 30)).state, "not_issued");
});

test("a late short-visit opening notice with no closing byte is flagged and never silently closes a stop", async t => {
  const f = await fixture();
  t.after(f.close);
  const riverPath = f.path("river.wire");
  const good = await readFile(riverPath);
  // The notice arrived without its terminating frame byte: it cannot be read as
  // a closure, and the independent good frames still make the walk available.
  await writeFile(riverPath, Buffer.concat([good, Buffer.from([30, 123])]));
  const review = await preview(f.inputs, 20);
  assert.deepEqual(review.flagged.map(row => row.reason).filter(reason => reason === "frame:truncated"),
    ["frame:truncated"]);
  assert.deepEqual(review.routes.find(row => row.route === "English")!.state, "available");
});

test("an identical gate plate from another day cannot replay the originally issued evidence", async t => {
  const f = await fixture();
  t.after(f.close);
  const report = f.path("frozen.json");
  await issue(f.inputs, 20, report);
  const riverPath = f.path("river.wire");
  const originalBytes = await readFile(riverPath);
  // Re-registering the channel on another day changes its byte stream even when
  // the visible door labels are identical, so the frozen proof must not replay.
  await writeFile(riverPath, Buffer.concat([originalBytes, Buffer.from([10])]));
  await assert.rejects(() => evidence(report, f.inputs.feeds, "English", "Bridge"), /does not match/);
});

test("version comparison keeps outward and return visits of the same named stop apart", async t => {
  const f = await fixture();
  t.after(f.close);
  await f.raw("farm.wire", [f.copy.barn, prose("Market", "base", 1, "临时集市。", 7)]);
  await f.json("guide.json", loopGuide([{ from: 40, to: 80 }]));
  const before = f.path("loop-a.json");
  await issue(f.inputs, 20, before);
  const revised = loopGuide([{ from: 58, to: 80 }]);
  await f.json("guide.json", revised);
  const after = f.path("loop-b.json");
  await issue(f.inputs, 20, after);
  const diff = await compare(before, after);
  const loop = diff.details.find(row => row.route === "Loop")!;
  assert.equal(loop.needsReprint, true);
  // Only the return-leg Bridge changes; the outward Bridge visit is untouched.
  assert.deepEqual(loop.changes.map(row => [row.stop, row.reason]), [["Bridge", "schedule"]]);
  assert.equal(loop.changes[0].after!.leg, "return");
});
