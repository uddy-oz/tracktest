import assert from "node:assert/strict";
import { test } from "node:test";
import { createArenaRoomRefreshQueue, hasLiveArenaMembership, isLiveArenaRoom } from "../src/lib/arenaRoomRefresh.ts";

test("serializes reads, drops redundant polls and keeps one follow-up with manual feedback", async () => {
  const reads: string[] = [];
  let release!: () => void;
  const first = new Promise<void>((resolve) => { release = resolve; });
  const queue = createArenaRoomRefreshQueue(async ({ source, showMessage }) => {
    reads.push(`${source}:${showMessage}`);
    if (reads.length === 1) await first;
  });
  const inFlight = queue.request({ source: "poll", showMessage: false });
  await Promise.resolve();
  for (let i = 0; i < 8; i++) {
    assert.equal(queue.request({ source: "poll", showMessage: false }), inFlight);
  }
  void queue.request({ source: "manual", showMessage: true });
  void queue.request({ source: "realtime", showMessage: false });
  assert.deepEqual(reads, ["poll:false"]);
  release();
  await inFlight;
  assert.deepEqual(reads, ["poll:false", "realtime:true"]);
});

test("discarding a room cancels queued work and rejects further refreshes", async () => {
  let reads = 0;
  let release!: () => void;
  const first = new Promise<void>((resolve) => { release = resolve; });
  const queue = createArenaRoomRefreshQueue(async () => { reads++; await first; });
  const inFlight = queue.request({ source: "poll", showMessage: false });
  await Promise.resolve();
  void queue.request({ source: "visible", showMessage: false });
  queue.close();
  release();
  await inFlight;
  await queue.request({ source: "online", showMessage: false });
  assert.equal(reads, 1);
});

test("live membership is based on the caller's active row, not a public room header", () => {
  const member = { userId: "player", leftAt: null, resultStatus: "active" };
  assert.equal(hasLiveArenaMembership([member], "player"), true);
  assert.equal(hasLiveArenaMembership([member], "other"), false);
  assert.equal(hasLiveArenaMembership([{ ...member, leftAt: "left" }], "player"), false);
  for (const resultStatus of ["left", "cancelled", "forfeit"]) {
    assert.equal(hasLiveArenaMembership([{ ...member, resultStatus }], "player"), false);
  }
  assert.deepEqual(["waiting", "starting", "active", "finished", "cancelled"].map(isLiveArenaRoom),
    [true, true, true, false, false]);
});
