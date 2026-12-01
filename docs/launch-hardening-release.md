# Launch hardening: review and controlled rollout

Base: production `71e022f`. This work is local only. No score, badge, profile,
room history or progression row is rewritten. Championship, Artist Challenge,
Shareable Challenges and discovery artwork stay off.

## Roster privacy

`20261130_public_arena_room_summary.sql` adds a bounded waiting-room projection:
album, capacity, count, host display label, guest marker and the viewer's own
membership boolean. It returns no roster, member ID, invite code, or score.
Active public rooms are visible through this projection only to current
participants or the host so they can resume a link. Expired waiting rooms and
private rooms never appear. Private code lookup remains an intentionally small
invitation preview, not proof of membership.

`20261201_restrict_arena_rosters.sql` grants full roster reads only to the host
and participants who have not left or forfeited, plus each caller's own row.
It also restricts private room snapshots for former participants. A definer
predicate avoids policy recursion, binds to the caller, and has an empty
search path. Restrictive SELECT policies also constrain legacy permissive
policies. The existing membership helper now answers only for the caller's own
identity. Nothing changes about join/leave authorization, scoring, media
delivery, QR generation, Stage Mode or the public profile history. Review
Realtime delivery and reconnect in both modes before production approval.

### Rollout and rollback

1. Before any production write, freeze the reviewed release tree, verify the
   protected backup and exact SQL hashes, and rerun the read-only catalog
   preflight. Confirm Vercel production deploy and rollback access and record
   the active deployment alias. The previously recorded reference is
   `dpl_Ab8i9e3MsVEy4f2MHNJQBRBuQ99w` (`71e022f`); the Vercel connector refused
   team access on the final recheck, so verify this reference again in the
   team dashboard before proceeding. Stop on any unexpected drift.
2. With explicit approval, apply **only** the additive summary migration.
   Verify that old clients can still join and that the public summary omits
   private rosters. Deploy the matching summary-aware frontend only after
   that check, with all four off switches unchanged. Verify public and private
   Friends and Party modes, invitations, polling and reconnect on the new
   build before proceeding.
3. With explicit approval, drain active rooms, use the existing maintenance
   gate during the permission change, and ask stale tabs to refresh. Apply
   the roster restriction in its own transaction. Verify anonymous, registered
   and guest access, including QR and private invites, and compare protected
   data from the same maintenance window. Keep gameplay paused on unexpected
   errors; reopen after the frontend, RPC and Realtime smoke checks pass.
4. **Before** restriction, the old frontend remains a rollback candidate;
   leave the harmless additive summary installed. **After** restriction, keep
   the policy and summary in place. Roll forward or deploy a known
   summary-aware recovery build; the old frontend may render incomplete
   occupancy. Do not restore broad roster access to fix a display issue.
   The Vercel rollback does not roll back the database.

## Solo score trust review

Existing Solo and overall boards retain every entry. The Solo results screen
identifies browser-reported results as unverified, the Solo/Overall tab explains
the mixed historical aggregate, and the Multiplayer tab identifies server-scored
match results. This changes presentation only; it is not a verifier.

The excluded prototype (`20261102_solo_verification_and_challenge_clock.sql`
and `prepare-verified-solo.js` in the earlier local workspace) is not part of this
release. It has good foundations: authenticated ownership, service-only
question staging, rate limits, private answer keys, server-clock answer windows,
and serialized one-answer-per-question state. It is **not ready for verified
leaderboards**: it does not produce an authoritative compatible score record,
starts clocks without confirmed media readiness, delivers identifying preview
URLs, and can award permanent badges before an integrated integrity policy is
approved. Keep it disabled. Before a separate pilot, require approved media,
bounded authenticated preparation, a signed or database-backed result
provenance contract, retry/abandon handling, idempotent finalization, and tests
for isolation from existing scores, achievements and Daily Goals. Never
retroactively reclassify old scores as verified or delete them.

## Analytics

The live audit found a release probe but no gameplay sample in the selected
project. That confirms connectivity for the probe, not browser delivery. The
production capture endpoint is the documented PostHog route. The client
previously silently skipped a host with a trailing slash and marked an event
deduplicated even if an HTTP or network failure prevented delivery. The local
fix normalizes the allowlisted host, keeps duplicate sends from racing, and
remembers only accepted deliveries. Analytics remains asynchronous and off
until consent, with DNT, GPC, test identity and bot exclusions unchanged.
The PostHog US ingest preflight returned HTTP 200 with the expected origin and
headers during this review. No production event was submitted; the absence of
live gameplay events is not diagnosed to a single root cause.

The isolated test uses a mock ingest and explicitly tagged loopback events
(`environment=test`), not the production PostHog dataset. Do not call these
real retention or conversion observations. Before release, verify the actual
project token match by comparing fingerprints without printing tokens, the
ingest host, and the deployed feature flag. In an explicitly approved isolated
project, follow consent -> transport response -> ingestion -> dashboard. Test
visit, selected album, quiz start/finish, share source and opt-out. If only a
shared project is available, first approve and verify exclusion rules; use
dedicated `stanzer_qa_*` names with a test marker and a separate QA insight,
not fake gameplay events. Genuine dashboards must require
`environment=production` and exclude QA, release probes and test identities.
Preserve opt-in; do not switch off browser privacy to increase counts.

## Private checkpoint destination

The reviewed prototype branch is local at `37217fd`. `uddy-oz/tracktest` is
public and must never receive it. GitHub shows the newly created
`uddy-oz/stanzer-private-development` as private and empty, with no repository
webhooks. The production Vercel project's connected repo is still
`uddy-oz/tracktest`, and none of the projects visible in the Vercel team
overview is linked to the backup repo. GitHub confirms the Vercel installation
has **All repositories** access, including the backup destination. No scope
was changed, and no Git ref was pushed. Do not upload until the destination
is outside Vercel's access without changing production's effective permissions.
Then push only the reviewed ref and confirm its exact remote SHA.
In the meantime, the complete history for `37217fd` is in a verified offline
Git bundle in the protected local backup folder `checkpoint-37217fd`.
A fresh, bare Git repository restored that exact commit and passed
`git fsck --full --strict` with no configured remotes. The private remote
backup is tracked separately and is not a deployment dependency.

## Fresh production backup and restore drill

- Confirm the StanZer project, approved schema scope, credential owner, RPO
  and RTO. Reuse the secure hidden **local** database prompt. Never copy
  passwords or service keys into chat, repo files, arguments or logs.
- Before mutation, write an access-controlled archive outside Git, with
  roles/ACL evidence, application data and schema, managed schema
  customizations, and an applied SQL manifest. Save SHA-256 plus a table of
  contents and timestamps. Verify an approved encrypted off-device copy;
  protect real player data. Supabase Storage objects and external settings
  need independent verification when present.
- Restore into a fresh network-isolated database, not the running development
  database and never production. Match Postgres major version, extensions,
  managed schemas and roles as needed. Compare counts and fingerprints,
  effective grants and RLS, Auth and Realtime; rehearse both migrations and
  the maintenance/cutover process there. Record restore time and gaps. Do not
  reopen production after an incompatible migration until the correct app and
  data are verified. A Vercel rollback does not reverse database SQL.

## Local verification and open gates

- The two SQL changes ran only on the loopback test stack. Friends passed 13/13,
  including registered and guest nonmember denial, private admission/rejoin,
  public counts, full and expired invites, and a live local Realtime check
  proving an enrolled guest receives a private update while a nonmember does not.
- The isolated consent-to-ingest test passed with mocked accept and reject
  responses, payload validation, withdrawal, and exclusion checks. No test
  event was added to PostHog.
- File-name and high-confidence credential pattern scans of main and the
  prototype checkpoint found only the tracked environment template by name
  and no matching secrets. A history pattern scan found no candidates.
  This is a targeted scan, not proof of universal absence.
- Local UI preview: [Leaderboard](http://127.0.0.1:4205/leaderboard). Browser
  automation was unavailable for screenshot comparison. Confirm both themes,
  phone layouts, and the Party Stage/QR flow on actual devices before release.
- The existing PostHog project received six synthetic observations through
  the reviewed consent and transport code: start, completion, rematch, copy
  share, audio success and audio failure. The sent and stored event names use
  `stanzer_qa_`, and the rows also carry `environment=release_qa` and a random
  run ID. They contain no real players, albums, URLs, or room identifiers.
  The unshared [StanZer Release QA dashboard](https://us.posthog.com/project/763557/dashboard/2435468)
  filters on both the name prefix and the environment marker. Its saved
  receipt query returned the same batch. No billing changes or production
  insight edits were made.
- All 22 preexisting saved insights across both dashboards were checked.
  Each uses explicit product, pageview, screen, or autocapture selectors;
  none uses an all-events series or selects the QA namespace. Raw project
  activity still shows the QA rows by design. New genuine-player metrics
  must use explicit event names and should require `environment=production`.
  The hosted drill proves delivery for this synthetic path, not collection
  in a deployed player's browser.

## November 30, 2026 rehearsal

The freshly captured archive `release-20261130-221729` matched its recorded
SHA-256 (`65ff9a194ff4b292dbeef8c7bdd5b6168a344bd36f19c4b8fe7db8ae3714d4b4`).
The recovery utility restored the application, Auth, ownership and relevant
grants into a fresh database in the dedicated PostgreSQL 17 container with
networking disabled and no published ports. Managed Supabase internals and
Storage object bytes are outside this rehearsal. No shared local roles were
rewritten.

The archive and both SQL file SHA-256 values were rechecked against this
rehearsal before release review.
The final [read-only catalog check](../supabase/tests/roster_release_preflight.sql)
matched the restored baseline on all ten result fields. It covered seven
tables and ten relevant function definitions, including ownership, effective
permissions, Arena indexes and the Realtime publication. Live production
had neither privacy migration installed when checked. The re-rehearsal
preserved all 45 historical fingerprints through both migrations and all
seven SQL suites. This is a preservation test on the restored snapshot,
not a comparison of live player counts over time.

1. `20261130_public_arena_room_summary.sql`:
   `3dbea920c4ce0f78db3affbf9594b9927e6fe7f4a39c8174b5d30a8a57d22260`.
   Committed. Existing roster reads and the additive summary coexist.
2. The compatible frontend builds locally and uses the summary for discovery.
   The production swap was not executed or assumed.
3. `20261201_restrict_arena_rosters.sql`:
   `dbf5578671bfcbd002788a5cd0bfd79548bc20eb3891240c44a314598f73fd75`.
   Committed. Both restrictive policies are installed and the Realtime
   publication still includes rooms and memberships.

All 45 original table fingerprints stayed unchanged through both migrations
and seven SQL suites. The separate loopback Supabase simulation passed 13
Friends cases on rerun, 11 Arena lifecycle cases and the maintenance suite.
The first Friends pass missed a Realtime event for an enrolled guest after a
local restart. A focused retry and full rerun passed. Deliberate cold
Realtime restarts failed subscription in three direct trials while private
room REST checks passed. The diagnostic guest socket reported
`CHANNEL_ERROR: transport failure`, and local Kong returned HTTP 502 after
upstream Realtime connection refusals. This establishes the local cold
transport failure, not the cause of a missed event after an already-joined
channel or any hosted service failure.

The client now serializes reads with one trailing refresh, retains one room
subscription through live phase changes, and reconciles on subscription,
network recovery, and foregrounding. Active gameplay keeps its 1-second
fallback; healthy waiting rooms poll every 4 seconds and idle hidden tabs
do not poll. A transient error preserves the current view. A successful
read showing no accessible room or no live membership clears the stale room
and its local references. The app no longer publishes player IDs to Realtime
Presence; it uses the database-backed presence status instead.

Two isolated Chromium QA runs used a registered host and guest in separate
contexts for both public and private lobbies. They confirmed roster convergence
while sockets were refused, one live channel per tab after release of the
fault, recovery after network interruption and refresh, and room exit on
foregrounding after a guest left elsewhere. The browser socket fault and
visibility transition are simulated; actual gateway startup was diagnosed
separately using service logs.
One earlier raw Friends integration run missed the first member change
after subscribing; the serial rerun passed 13/13. Keep that failure visible:
the browser checks prove convergence even when Realtime misses events,
not that the upstream transport delivers every message.

### Cold-start and stale-tab release gates

1. Before the rollout, start the isolated Realtime service cold. Keep a
   registered host, an enrolled guest, and an unrelated browser open. Change
   readiness immediately after admission and record time to subscription,
   change delivery and initial REST/poll convergence. The first guest must
   converge without rejoining; the unrelated browser must see no private
   room data. Repeat after the service is warm to distinguish an early
   subscription error from a policy regression.
2. Keep a tab on the old bundle through the additive phase and the frontend
   switch. Check public occupancy and legitimate joining. After restriction,
   verify its direct roster reads return no other players' private rows;
   refresh to the summary-aware bundle if old occupancy is incomplete.
   In a current member tab, leave the room without closing its socket,
   make a peer readiness change, and check that peer updates stop until a
   legitimate rejoin. Repeat after backgrounding and restoring the tab.
   Check convergence on polling without a live socket and verify the stale
   screen exits on explicit membership loss. Drain old client sessions and
   refresh the bundle before final restriction, since older clients still
   contain the previous Presence publisher.
3. Use two devices to check QR/deep-link launch, Stage Mode playback, and
   reconnect before reopening both Friends and Party modes. Stop if an
   unauthorized session receives any private data, or if a member cannot
   converge to the server roster after transport recovery. Roll forward to
   a summary-aware build rather than widening roster access for old tabs.
