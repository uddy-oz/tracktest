import { catalogOrigin } from "../src/lib/publicCatalog.ts";
import { homeIntro, homeTagline } from "../src/lib/homeCopy.ts";

const url = `${catalogOrigin}/`;
const title = "StanZer | Music Quiz & Multiplayer Song Guessing Game";
const description = `${homeTagline} Guess songs from your favourite artists and albums, challenge your friends, earn badges and climb the leaderboards. Play StanZer online.`;
const image = `${url}catalog-social.png`;
const organization = `${url}#organization`;
const schema = {
  "@context": "https://schema.org",
  "@graph": [
    { "@type": "WebSite", "@id": `${url}#website`, url, name: "StanZer", publisher: { "@id": organization } },
    { "@type": "Organization", "@id": organization, url, name: "StanZer", logo: `${url}stanzer-wordmark-light.svg` },
  ],
};
const escapedTitle = title.replaceAll("&", "&amp;");

const head = `<title>${escapedTitle}</title>
    <meta name="description" content="${description}" />
    <link rel="canonical" href="${url}" />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="StanZer" />
    <meta property="og:url" content="${url}" />
    <meta property="og:title" content="${escapedTitle}" />
    <meta property="og:description" content="${description}" />
    <meta property="og:image" content="${image}" />
    <meta property="og:image:alt" content="StanZer music quiz" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${escapedTitle}" />
    <meta name="twitter:description" content="${description}" />
    <meta name="twitter:image" content="${image}" />
    <meta name="twitter:image:alt" content="StanZer music quiz" />
    <script type="application/ld+json">${JSON.stringify(schema).replaceAll("<", "\\u003c")}</script>`;

// React replaces this public shell at mount. Nothing below depends on a player session.
const body = `<div class="prerender-home">
    <nav class="navbar" aria-label="Primary navigation">
      <div class="nav-shell">
        <a class="stanzer-brand" href="/" aria-label="StanZer home"><img class="stanzer-nav-logo" src="/stanzer-wordmark-dark.svg" width="995" height="334" alt="StanZer" /></a>
        <div class="prerender-home-links"><a href="/leaderboard">Leaderboard</a></div>
      </div>
    </nav>
    <main class="home-dashboard">
      <section class="home-hero-panel home-discovery-intro">
        <div>
          <p class="eyebrow">StanZer</p>
          <h1>${homeTagline}</h1>
          <p>${homeIntro}</p>
          <form class="home-discovery-search" role="search" action="/play" method="get">
            <input type="search" name="album" aria-label="Search albums or artists" placeholder="Album or artist" minlength="2" maxlength="240" required />
            <input type="hidden" name="discovery" value="home_search" />
            <button type="submit">Search</button>
          </form>
          <div class="hero-buttons">
            <a class="primary-button home-decision-button home-decision-solo" href="/play"><strong>Start Single Player</strong></a>
            <a class="secondary-button home-decision-button home-decision-multiplayer" href="/multiplayer"><strong>Enter Multiplayer</strong></a>
          </div>
        </div>
      </section>
      <nav class="prerender-home-links" aria-label="Music discovery"><a href="/albums">Explore Albums</a><a href="/artists">Explore Artists</a></nav>
    </main>
  </div>`;

export function isHomeRequest(request: string | undefined) {
  return request?.split("?")[0] === "/";
}

export function renderPublicHome(template: string) {
  return template
    .replace(/<!-- public-home-head-start -->[\s\S]*?<!-- public-home-head-end -->/, () => head)
    .replace("<!-- public-home-body -->", () => body);
}
