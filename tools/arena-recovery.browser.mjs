import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createClient } from "@supabase/supabase-js";

const { LOCAL_URL, LOCAL_ANON, LOCAL_SERVICE, ARENA_BROWSER_URL, PLAYWRIGHT_ENTRY, CHROME_PATH } = process.env;
assert.equal(LOCAL_URL, "http://127.0.0.1:54321");
assert.equal(new URL(ARENA_BROWSER_URL).hostname, "127.0.0.1");
assert.ok(LOCAL_ANON && LOCAL_SERVICE && PLAYWRIGHT_ENTRY && CHROME_PATH);
const { chromium } = await import(pathToFileURL(PLAYWRIGHT_ENTRY).href);
const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
const client = (key) => createClient(LOCAL_URL, key, { auth: { persistSession: false, autoRefreshToken: false } });
const admin = client(LOCAL_SERVICE);
const users = [];
const contexts = [];
const authKey = "sb-127-auth-token";

async function value(result) {
  const { data, error } = await result;
  assert.ifError(error);
  return data;
}

async function actor(label, guest) {
  const app = client(LOCAL_ANON);
  let login;
  if (guest) {
    login = await value(app.auth.signInAnonymously({
      options: { data: { guest_name: label, guest_name_source: "player" } },
    }));
  } else {
    const email = `lobby-recovery-${randomUUID()}@example.test`;
    const password = `Recovery-${randomUUID()}-9a!`;
    await value(admin.auth.admin.createUser({ email, password, email_confirm: true }));
    login = await value(app.auth.signInWithPassword({ email, password }));
  }
  users.push(login.user.id);
  if (!guest) await value(admin.from("profiles").insert({
    id: login.user.id, display_name: label, username: `qa_${login.user.id.slice(0, 8)}`,
  }));
  return { app, guest, login, label };
}

async function openLobby(identity) {
  const context = await browser.newContext();
  contexts.push(context);
  let blockSocket = true;
  let refusedSockets = 0;
  const joinedTopics = new Set();
  const joinedSockets = new Set();
  await context.routeWebSocket("**/realtime/v1/websocket**", (ws) => {
    if (blockSocket) {
      refusedSockets++;
      void ws.close({ code: 1013, reason: "Local QA cold transport" });
    } else {
      ws.connectToServer();
    }
  });
  await context.addInitScript(({ origin, key, session, guest }) => {
    if (location.origin !== origin) return;
    const storage = guest ? sessionStorage : localStorage;
    if (!storage.getItem(key)) storage.setItem(key, JSON.stringify(session));
  }, { origin: ARENA_BROWSER_URL, key: authKey, session: identity.login.session, guest: identity.guest });
  const page = await context.newPage();
  page.on("websocket", (ws) => {
    if (!ws.url().startsWith("ws://127.0.0.1:54321/realtime/")) return;
    ws.on("close", () => joinedSockets.delete(ws));
    ws.on("framereceived", ({ payload }) => {
      try {
        const frame = JSON.parse(payload.toString());
        const [joinRef, ref, topic, event, data] = Array.isArray(frame)
          ? frame : [frame.join_ref, frame.ref, frame.topic, frame.event, frame.payload];
        if (joinRef && ref === joinRef && topic?.includes("arena-game-") && event === "phx_reply" && data?.status === "ok") {
          joinedTopics.add(topic);
          joinedSockets.add(ws);
        }
      } catch { /* no client metadata is logged */ }
    });
  });
  await page.goto(`${ARENA_BROWSER_URL}/multiplayer`, { waitUntil: "domcontentloaded" });
  return { page, context, openSocket: () => { blockSocket = false; },
    joins: () => joinedTopics.size, liveSockets: () => joinedSockets.size, refusals: () => refusedSockets };
}

async function until(check, label, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error(label);
}

const setGuestReady = (actor, room, ready) => value(actor.app.rpc("set_arena_lobby_ready", {
  target_room_id: room.id, target_ready: ready,
}));
const guestCard = (browserSession, label) => browserSession.page.locator(".duel-player-card").filter({
  has: browserSession.page.getByText(label, { exact: true }),
});
const expectReady = async (session, label, ready) => {
  try {
    await guestCard(session, label).getByText(ready ? "READY" : "NOT READY", { exact: true }).waitFor({ timeout: 12000 });
  } catch (error) {
    const visible = await session.page.locator("h1, h2, .lobby-player-status, .arena-message").allTextContents();
    throw new Error(`Expected lobby roster status. Visible headings and status: ${visible.join(" | ")}`, { cause: error });
  }
};

try {
  for (const privateRoom of [true, false]) {
    const host = await actor("Recovery Host", false);
    const guest = await actor("Recovery Guest", true);
    const id = await value(host.app.rpc("create_friends_room", {
      selected_album_id: "itunes:US:123", selected_album_name: "Synthetic recovery fixture",
      selected_artist_name: "Synthetic QA", selected_artwork_url: null, room_is_private: privateRoom,
      player_display_name: host.label, player_username: null,
    }));
    const room = await value(host.app.from("arena_rooms").select("id,invite_code").eq("id", id).single());
    const join = () => value(privateRoom
      ? guest.app.rpc("join_arena_room_by_invite", {
        target_invite_code: room.invite_code, player_display_name: guest.label, player_username: null,
      })
      : guest.app.rpc("join_public_arena_room", {
        target_room_id: id, player_display_name: guest.label, player_username: null,
      }));
    await join();
    const [h, g] = await Promise.all([openLobby(host), openLobby(guest)]);
    await Promise.all([expectReady(h, guest.label, false), expectReady(g, guest.label, false)]);
    await until(() => h.refusals() > 0 && g.refusals() > 0, "Expected a cold socket refusal in each independent session");
    await setGuestReady(guest, room, true);
    await Promise.all([expectReady(h, guest.label, true), expectReady(g, guest.label, true)]);
    assert.equal(h.joins() + g.joins(), 0, "Roster must recover without a WebSocket");

    h.openSocket();
    g.openSocket();
    await until(() => h.joins() >= 1 && g.joins() >= 1, "Both lobby subscriptions must recover");
    for (const session of [h, g]) {
      assert.equal(session.joins(), 1, "Only one room channel may join before navigation");
      assert.equal(session.liveSockets(), 1, "Only one socket may deliver room events");
    }

    await h.context.setOffline(true);
    await setGuestReady(guest, room, false);
    await expectReady(g, guest.label, false);
    await expectReady(h, guest.label, true);
    await h.context.setOffline(false);
    await expectReady(h, guest.label, false);
    await g.page.reload({ waitUntil: "domcontentloaded" });
    await expectReady(g, guest.label, false);

    // Headless tabs do not consistently fire lifecycle events when focus changes.
    await g.page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await h.page.bringToFront();
    await value(guest.app.rpc("leave_arena_room", { target_room_id: id }));
    await g.page.bringToFront();
    await g.page.evaluate(() => {
      Reflect.deleteProperty(document, "hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await g.page.getByText("You are no longer in this room.", { exact: true }).first().waitFor({ timeout: 12000 });
    await guestCard(g, host.label).waitFor({ state: "hidden" });
    await guestCard(h, guest.label).waitFor({ state: "hidden" });
    await value(host.app.rpc("end_arena_room", { target_room_id: id }));
    await Promise.all([h.context.close(), g.context.close()]);
    console.log(`PASS ${privateRoom ? "private" : "public"} lobby: cold polling, rejoin, network, refresh and stale foreground exit`);
  }
} finally {
  await Promise.all(contexts.map(context => context.close()));
  await browser.close();
  for (const user of users) await admin.auth.admin.deleteUser(user);
}
