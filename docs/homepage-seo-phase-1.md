# Homepage SEO: Phase 1 review

This first section records the approved local prototype on the mobile-onboarding worktree. The hosted candidate is isolated on the production baseline and preserves its original intro copy, font loading, and signed-in progression layout. The measurements and lint counts below are not hosted candidate results.

## Implementation

The public catalog build hook also prepares the homepage. It replaces the empty root in the built `index.html` with a small public document containing the existing tagline, quiz introduction, native search form, and real links to Single Player, Multiplayer, the leaderboard, and the catalog. The form uses the same query and discovery parameters as the interactive home search. The visible tagline and intro are shared with React. The static document is replaced when React mounts, not rendered as a second or hidden copy.

`app-shell.html` is emitted from the same transformed template before the homepage is injected. Existing SPA paths still use that shell, including deep links with query parameters and auth callbacks. The catalog templates, 121-entry sitemap, robots rules, and catalog 404s are unchanged. The only Vercel routing change is to select the appropriate built HTML document, not to redirect a URL.

The homepage has the approved title and description, a self-canonical, Open Graph and Twitter cards pointing to the existing StanZer social PNG, the existing favicon, and WebSite and Organization structured data. Organization uses the official wordmark; no external profiles are asserted. Personalized sections, theme, auth state, and PostHog events still load through the existing client. No new packages or server runtime.

## Response evidence

| Request | Before | After |
| --- | --- | --- |
| `/` | `<title>StanZer</title>`, empty root, no canonical or H1 | Approved title and description, `https://stanzer.app/` canonical, one visible H1, real internal links, social cards and structured data |
| `/?utm_source=reddit` | Empty root | Same homepage HTML and clean canonical; no redirect or parameter removal |
| `/play?album_id=123`, `/auth`, invite URL | App shell | Generic app shell; no homepage canonical or structured data |
| Artist and album pages | Catalog HTML and individual canonicals | Same catalog HTML and canonicals |
| Missing artist | Catalog 404 | Catalog 404 |

JavaScript is still required to play a quiz, authenticate, and render live Daily Picks and profile data. The fallback is a usable public entry point, not a second implementation of the product. A cached session, auth callback or saved theme still resolves in the React app; short visual differences during startup are possible. Local browser QA cannot establish Google's selected canonical, search position or social platform cache behavior.

## Local verification

- Chrome, JavaScript disabled: 360, 390, 430 and 1440px wide. Verified single heading, no overflow or header overlap, usable catalog links and native search submission. The first review found wrapped links outside the mobile header; the final build keeps one header link and both hero actions.
- Chrome, JavaScript enabled: 390 and 1440px in dark and light themes. Verified a single live hero, no duplicate fallback, navigation into Solo and Multiplayer, and no horizontal overflow. A disposable isolated Supabase account signed in, refreshed and loaded its personalized career panel. The initial HTML contained none of the fixture's private values. The fixture was removed.
- Raw responses: all 121 sitemap URLs returned 200. All 118 catalog documents matched the baseline apart from build asset hashes. Sitemap identical; missing catalog URL returned a noindex 404. Favicon, wordmark and social PNG returned 200.
- TypeScript and production build passed. Lint reported no errors and 24 existing warnings. 183 targeted regression checks passed, including isolated analytics-consent coverage, plus Arena SQL guards. The broad database-only suite was not rerun with fixture credentials; its maintenance entry requires a disposable database and authorized role.

Five alternating cold runs per build at 390px, same Chromium, loopback, 150 ms latency, 1.5 Mbps down, external requests blocked. The comparison isolates the signed-out page; the after build pointed at isolated Supabase and those requests were blocked equally in the benchmark. No field or ranking claim:

| Median / size | Before | After |
| --- | ---: | ---: |
| H1 present in DOM | 1,639 ms | 258 ms |
| First Contentful Paint | 1,820 ms | 1,168 ms |
| Homepage HTML, gzip | 744 B | 1,551 B |
| Entry JavaScript, gzip | 71,618 B | 71,630 B |

## Rollback

Revert only the Phase 1 changes to the HTML template, Vite and Vercel route configuration, shared homepage copy and fallback styles, and remove the Phase 1 helper and test. Rebuild and verify that `/` again serves the generic SPA shell while valid catalog URLs, a missing artist, invitations and auth links behave as before. Preserve the separate mobile onboarding work in the same working tree. If this is later deployed and needs reversal, restore the preceding verified Vercel deployment; no database action is required.

## Phase 2 proposal (not implemented)

| Route class | Proposed treatment |
| --- | --- |
| Public landing pages: `/`, catalog indexes and entries, clean `/play` and `/multiplayer` | Consolidate on the apex HTTPS host. Explicit self-canonicals and useful public HTML for intentionally indexed landing pages. Keep the clean URLs in the sitemap. |
| Album-entry and shared-score variants on `/play` | Preserve exact edition, attribution and share context. Use the clean landing canonical for equivalent album-entry views; use response `noindex` for genuinely personalized result invitations rather than indexing their parameters. Never strip the values from interactive navigation. |
| Invites, challenge stubs, sign-in/signup/recovery, settings and account-private views | Exclude from sitemap and return `X-Robots-Tag: noindex` on HTML responses. Review existing crawl disallows so Google can actually see noindex where appropriate. Leave authentication, RLS and disabled features intact. |
| Public leaderboard and public `/profile/:username` | Decide indexing policy separately. Default to noindex on player profiles until privacy and opt-out expectations are approved. Do not change public app access. |
| Legacy `/arena`, verified legacy public host and URL aliases | Keep the existing HTTPS/www redirects. Add a single permanent redirect from the known legacy host only after testing callbacks and preview domains. Preserve path and query (including album IDs, invite and campaign parameters); test auth fragments in a real browser. No blanket host redirects. |
| Unknown app paths and missing catalog entries | After inventorying supported routes and aliases, replace the catch-all success with real 404 responses. Keep valid invite, callback and account routes functional and preserve the existing catalog 404. |

Roll out Phase 2 in reviewable steps: inventory Search Console duplicates and auth return URLs, add route classification tests, deploy metadata and response-header changes separately from host redirects, then verify representative URLs using Search Console URL Inspection. Monitor branded/nonbranded clicks, impressions, CTR, position and duplicate exclusions over comparable complete windows. Do not bulk request indexation.
