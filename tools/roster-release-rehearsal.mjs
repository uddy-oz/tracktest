import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [container, backup] = process.argv.slice(2);
const digest = file => createHash("sha256").update(readFileSync(file)).digest("hex");
let phase = "recovery prerequisites";
const docker = (...args) => execFileSync("docker", args, { stdio: "pipe", maxBuffer: 32 * 1024 * 1024 }).toString();
const inside = (...args) => docker("exec", container, ...args);
const db = "roster_rehearsal_" + randomUUID().replaceAll("-", "").slice(0, 12);
const archive = "/tmp/" + db + ".dump";
const schemaNames = ["auth", "public", "arena_private"];
const psql = (...args) => inside("psql", "-X", "-U", "postgres", "-d", db, "-v", "ON_ERROR_STOP=1", ...args).trim();
const query = sql => psql("-Atc", sql);

try {
  assert.match(container ?? "", /^stanzer-challenge-recovery-\d+$/, "Use the dedicated rehearsal cluster");
  const target = JSON.parse(docker("inspect", container))[0];
  assert.equal(target.Config.Image, "postgres:17");
  assert.equal(target.State.Running, true);
  assert.equal(target.HostConfig.NetworkMode, "none");
  assert.equal(Object.keys(target.HostConfig.PortBindings ?? {}).length, 0);
  const file = join(backup, "stanzer-fresh.dump");
  const manifest = JSON.parse(readFileSync(join(backup, "backup-status.json"), "utf8").replace(/^\uFEFF/, ""));
  assert.equal(manifest.project, "lumpiczmiiikxsuqsvro", "Backup belongs to a different project");
  const backupSha = digest(file);
  assert.equal(backupSha, manifest.archiveSha256.toLowerCase(), "Backup checksum mismatch");
  assert.equal(manifest.rolesDumpSucceeded, true);

  phase = "restore of application objects, Auth, ACLs and relevant publication";
  docker("cp", file, container + ":" + archive);
  const toc = inside("pg_restore", "--list", archive);
  for (const item of ["TABLE DATA auth users", "TABLE DATA public profiles", "TABLE DATA public quiz_results",
    "TABLE DATA public player_achievements", "TABLE DATA public arena_rooms", "TABLE DATA public arena_room_players"]) {
    assert.ok(toc.includes(item), "Required archive object is absent: " + item);
  }
  inside("createdb", "-U", "postgres", "-T", "template0", db);
  query('create schema auth authorization supabase_admin; create schema arena_private; create schema extensions; create extension pgcrypto with schema extensions; create extension "uuid-ossp" with schema extensions; create publication supabase_realtime;');
  inside("pg_restore", "-U", "postgres", "-d", db, "--exit-on-error", ...schemaNames.map(s => "--schema=" + s), archive);
  const published = query("select tablename from pg_publication_tables where pubname='supabase_realtime'").split("\n");
  const supplementalEntries = toc.split(/\r?\n/).filter(l =>
    /;.* ACL - SCHEMA (?:auth|public|arena_private) /.test(l) ||
    (/;.* PUBLICATION TABLE public supabase_realtime arena_room(?:s|_players) /.test(l) &&
      !published.includes(l.match(/supabase_realtime (\w+)/)[1])));
  assert.ok(supplementalEntries.some(l => l.includes("ACL - SCHEMA public")));
  const list = "/tmp/" + db + "-supplemental.list";
  execFileSync("docker", ["exec", "-i", container, "sh", "-c", 'umask 077; tee "$1" >/dev/null', "sh", list],
    { input: supplementalEntries.join("\n") + "\n", stdio: ["pipe", "pipe", "pipe"] });
  inside("pg_restore", "-U", "postgres", "-d", db, "--exit-on-error", "--use-list=" + list, archive);

  phase = "baseline capture";
  const tables = query("select format('%I.%I',schemaname,tablename) from pg_tables where schemaname in ('auth','public','arena_private') order by 1").split("\n");
  assert.ok(tables.length > 30, "Incomplete recovery scope");
  const fingerprints = () => query(tables.map(table =>
    "select '" + table + "',count(*),md5(coalesce(string_agg(to_jsonb(r)::text,E'\\n' order by to_jsonb(r)::text),'')) from " + table + " r"
  ).join(";"));
  const before = fingerprints();
  assert.equal(before.split("\n").length, tables.length);
  const contract = query("select has_table_privilege('authenticated','public.arena_room_players','select'),to_regclass('arena_private.verified_solo_runs') is null");
  assert.equal(contract, "t|t");
  if (process.env.ROSTER_COMPARE_CONTRACT === "1") {
    const catalog = JSON.parse(query(readFileSync("supabase/tests/roster_release_preflight.sql", "utf8")));
    console.log("Baseline contract: " + JSON.stringify(catalog));
  }
  const apply = source => {
    const targetPath = "/tmp/" + db + "-migration.sql";
    docker("cp", source, container + ":" + targetPath);
    const sha = digest(source);
    assert.equal(inside("sha256sum", targetPath).split(/\s/)[0], sha);
    assert.match(psql("-f", targetPath), /^COMMIT$/m);
    console.log("Committed " + source + " " + sha);
  };

  phase = "additive summary before the frontend switch";
  apply("supabase/20261130_public_arena_room_summary.sql");
  assert.equal(fingerprints(), before, "History changed in stage one");
  assert.equal(query("select has_table_privilege('authenticated','public.arena_room_players','select'),has_function_privilege('anon','public.get_public_arena_room_summaries(uuid[])','execute'),has_function_privilege('authenticated','public.get_public_arena_room_summaries(uuid[])','execute')"), "t|t|t");
  console.log("PASS: old roster read contract and new bounded summary coexist.");

  phase = "direct roster restriction after the frontend switch";
  apply("supabase/20261201_restrict_arena_rosters.sql");
  assert.equal(fingerprints(), before, "History changed in stage two");
  assert.equal(query("select count(*) from pg_policies where not (permissive = 'PERMISSIVE') and policyname in ('arena_roster_members_only','arena_private_room_members_only')"), "2");
  assert.equal(query("select has_table_privilege('anon','public.arena_room_players','select'),has_function_privilege('anon','arena_private.can_read_arena_roster(uuid)','execute'),has_function_privilege('authenticated','public.get_public_arena_room_summaries(uuid[])','execute')"), "f|f|t");
  assert.equal(query("select count(*) from pg_publication_tables where pubname='supabase_realtime' and schemaname='public' and tablename in ('arena_rooms','arena_room_players')"), "2");
  for (const name of [
    "20261026_multiplayer_authority_permissions.sql", "20261026_secure_arena_questions.sql",
    "20261027_arena_active_disconnect_recovery.sql", "20261029_arena_rpc_privileges.sql",
    "20261031_arena_membership_and_match_lifecycle.sql", "20261101_persistent_achievements.sql",
    "20261102_daily_challenge_clock.sql",
  ]) {
    phase = "isolated regression " + name;
    const targetPath = "/tmp/" + db + "-regression.sql";
    docker("cp", "supabase/tests/" + name, container + ":" + targetPath);
    psql("-f", targetPath);
    console.log("PASS: " + name);
  }
  assert.equal(fingerprints(), before, "Regressions changed historical rows");
  console.log("PASS: " + tables.length + " historical table fingerprints unchanged after both exact migrations and all SQL regressions.");
  console.log("Backup SHA-256: " + backupSha + "; no ports, no external network.");
} catch (error) {
  // Do not relay pg_restore row context, dump content or database credentials.
  const stderr = String(error.stderr ?? "");
  const objectError = stderr.match(/(?:ERROR|FATAL):\s+(?:schema|role|type|relation|function|extension) "[\w. ,()-]+" (?:does not exist|already exists)/i)?.[0];
  const category = objectError ?? stderr.match(/(?:ERROR|FATAL):\s+.*\b(does not exist|already exists|permission denied|violates|syntax error)\b/i)?.[1];
  console.error("Stopped during " + phase + " (" + (category ?? (error.code === "ERR_ASSERTION" ? error.message : "command failed")) + ").");
  process.exitCode = 1;
}
