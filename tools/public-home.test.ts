import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { homeIntro, homeTagline } from "../src/lib/homeCopy.ts";
import { isHomeRequest, renderPublicHome } from "./public-home-html.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const template = read("../index.html");
const html = renderPublicHome(template);

test("the homepage has crawlable public content and functional GET navigation", () => {
  assert.equal((html.match(/<h1>/g) ?? []).length, 1);
  assert.ok(html.includes(`<h1>${homeTagline}</h1>`));
  assert.ok(html.includes(`<p>${homeIntro}</p>`));
  for (const path of ["/play", "/multiplayer", "/artists", "/albums"]) {
    assert.ok(html.includes(`href="${path}"`), path);
  }
  assert.match(html, /action="\/play" method="get"/);
  assert.match(html, /name="album"/);
  assert.match(html, /name="discovery" value="home_search"/);
  assert.doesNotMatch(html, /Player Career|Recent Results|access_token/);
});

test("homepage search, social and schema metadata agree with the canonical", () => {
  assert.equal((html.match(/<title>/g) ?? []).length, 1);
  assert.match(html, /<title>StanZer \| Music Quiz &amp; Multiplayer Song Guessing Game<\/title>/);
  assert.match(html, /content="Prove you're a superfan\. Guess songs from your favourite artists and albums, challenge your friends, earn badges and climb the leaderboards\. Play StanZer online\."/);
  assert.match(html, /rel="canonical" href="https:\/\/stanzer\.app\/"/);
  assert.match(html, /property="og:url" content="https:\/\/stanzer\.app\/"/);
  assert.match(html, /name="twitter:card" content="summary_large_image"/);
  assert.equal((html.match(/https:\/\/stanzer\.app\/catalog-social\.png/g) ?? []).length, 2);
  const json = html.match(/<script type="application\/ld\+json">(.*?)<\/script>/)?.[1];
  assert.ok(json);
  const graph = JSON.parse(json)["@graph"];
  assert.deepEqual(graph.map((item: Record<string, string>) => item["@type"]), ["WebSite", "Organization"]);
  assert.ok(graph.every((item: Record<string, string>) => item.url === "https://stanzer.app/" && item.name === "StanZer"));
  assert.ok(read("../public/stanzer-wordmark-light.svg").startsWith("<svg"));
});

test("only the root gets the homepage document; deep links retain the existing app shell", () => {
  assert.ok(isHomeRequest("/?utm_source=reddit"));
  for (const path of ["/index.html", "/play?album_id=123", "/multiplayer/invite/TEST", "/auth", "/artists/"]) {
    assert.equal(isHomeRequest(path), false, path);
  }
  assert.doesNotMatch(template, /rel="canonical"|application\/ld\+json|<h1>/);
  const { routes } = JSON.parse(read("../vercel.json"));
  assert.deepEqual(routes.find((route: { src?: string }) => route.src === "/"), { src: "/", dest: "/index.html" });
  assert.deepEqual(routes.at(-1), { src: "/.*", dest: "/app-shell.html" });
});
