import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";

function storage() {
  const map = new Map();
  return { getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value), removeItem: key => map.delete(key) };
}

const location = { origin: "https://stanzer.app", hostname: "stanzer.app", search: "?source=score_share&utm_campaign=launch" };
const browser = { webdriver: false, doNotTrack: "0", globalPrivacyControl: false, userAgent: "Chromium" };
Object.defineProperty(globalThis, "navigator", { configurable: true, value: browser });
globalThis.window = { location, dispatchEvent: event => localEvents.push(event.detail) };
globalThis.localStorage = storage();
globalThis.sessionStorage = storage();
const localEvents = [];
const requests = [];
let reply = 200;
// Test sink only. No requests leave this process.
globalThis.fetch = async (url, init) => {
  requests.push({url, init, body: JSON.parse(init.body)});
  if (reply === "offline") throw Error("fake offline");
  return Response.json({ status: reply === 200 ? 1 : 0 }, {status: reply});
};

const src = await readFile(new URL("../src/lib/analytics.ts", import.meta.url), "utf8");
async function load(env) {
  const imports = new URL("../src/lib/albumShareId.ts", import.meta.url).href;
  const code = src.replace("./albumShareId.ts", imports).replaceAll("import.meta.env", JSON.stringify(env));
  return import("data:text/javascript," + encodeURIComponent(stripTypeScriptTypes(code)));
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test("consent, delivery, exclusions and growth dimensions end to end with an isolated ingest sink", async () => {
  const a = await load({ PROD: true, VITE_ENABLE_PRODUCT_ANALYTICS: "true",
    VITE_POSTHOG_KEY: "phc_TestFixtureOnly", VITE_POSTHOG_HOST: " https://us.i.posthog.com/ " });
  assert.equal(a.analyticsIngestUrl("https://us.i.posthog.com@invalid.test"), null);
  a.captureAnalytics("visit");
  assert.equal(requests.length, 0);
  assert.equal(a.setAnalyticsConsent(true), true);
  a.setAnalyticsIdentity("registered");
  const runId = "1d3742df-9c52-46c4-8938-b043f96807ca";
  const context = { mode: "solo", album_id: "itunes:US:123", run_id: runId, username: "must not leave", score: 1000 };
  reply = "offline";
  a.captureAnalytics("game_started", context, "start", true);
  a.captureAnalytics("game_started", context, "start", true);
  assert.equal(requests.length, 2, "in-flight duplicates are suppressed");
  await tick();
  reply = 200;
  a.captureAnalytics("game_started", context, "start", true);
  await tick();
  a.captureAnalytics("game_started", context, "start", true);
  a.captureAnalytics("game_finished", {...context, outcome:"completed"}, "finish", true);
  await tick();
  assert.deepEqual(requests.map(x=>x.body.event), ["visit","game_started","game_started","game_finished"]);
  const delivered = requests[2];
  assert.equal(delivered.url, "https://us.i.posthog.com/i/v0/e/");
  assert.equal(delivered.init.credentials, "omit");
  assert.equal(delivered.init.referrerPolicy, "no-referrer");
  assert.equal(delivered.body.properties.source, "score_share");
  assert.equal(delivered.body.properties.campaign, "launch");
  assert.equal(delivered.body.properties.player_kind, "registered");
  assert.equal(delivered.body.properties.$process_person_profile, false);
  assert.equal(delivered.body.properties.username, undefined);
  assert.equal(delivered.body.properties.score, undefined);
  a.captureAnalytics("rematch", context, "rematch", true);
  a.captureAnalytics("score_share_action", { ...context, method: "copy", invite_code: "private-code" });
  a.captureAnalytics("audio_playback", { ...context, outcome: "playing", startup_ms: 249, audio_url: "https://private.invalid/preview" });
  a.captureAnalytics("audio_playback", { ...context, outcome: "failed", startup_ms: 4200 });
  await tick();
  const gameplay = requests.slice(4).map(x => x.body);
  assert.deepEqual(gameplay.map(x => x.event), ["rematch", "score_share_action", "audio_playback", "audio_playback"]);
  assert.equal(gameplay[1].properties.method, "copy");
  assert.equal(gameplay[2].properties.startup_ms, 249);
  assert.equal(gameplay[3].properties.outcome, "failed");
  assert.ok(gameplay.every(({properties}) => !["username", "score", "invite_code", "audio_url"].some(key => key in properties)));
  for (const setting of ["globalPrivacyControl", "webdriver", "doNotTrack"]) {
    const prior = browser[setting];
    browser[setting] = setting === "doNotTrack" ? "1" : true;
    a.captureAnalytics("visit");
    browser[setting] = prior;
  }
  a.setAnalyticsIdentity("registered", true);
  a.captureAnalytics("visit");
  assert.equal(a.setAnalyticsConsent(false), false);
  a.setAnalyticsIdentity("signed_out");
  a.captureAnalytics("visit");
  assert.equal(requests.length, 8);
  assert.equal(localStorage.getItem("stanzer.analytics.browser"), null);

  location.origin = "http://127.0.0.1:4205";
  location.hostname = "127.0.0.1";
  const qa = await load({DEV:true, VITE_ANALYTICS_LOCAL_TEST:"true"});
  qa.setAnalyticsConsent(true);
  qa.captureAnalytics("game_started", context);
  assert.equal(requests.length, 8, "local QA never sends to PostHog");
  assert.equal(localEvents.length, 2);
  assert.ok(localEvents.every(x=>x.properties.environment === "test"));
  assert.equal(localEvents.filter(x=>x.properties.environment === "production").length, 0);
});
