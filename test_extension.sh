#!/usr/bin/env bash
#
# test_extension - self-check for extension.ts's session lifecycle.
#
# Usage: ./test_extension.sh
# Needs node >= 22.18, which imports .ts directly by stripping types.
#
# The obsidian-mcp server is replaced by a fake (OBSIDIAN_MCP_ROOT) that logs
# each call, waits FAKE_DELAY_MS, then prints an index line. Pi's stale ctx is
# replaced by one whose hasUI getter throws once the session has ended, as
# pi's does after reload or session replacement.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

mkdir -p "$tmp/dist"
cat >"$tmp/dist/index.js" <<'EOF'
const { appendFileSync } = require("node:fs");
appendFileSync(process.env.FAKE_CALLS, process.argv.slice(2).join(" ") + "\n");
setTimeout(() => console.log("[obsidian-mcp] indexed 3 chunks"), Number(process.env.FAKE_DELAY_MS || 0));
EOF
echo '{"type":"commonjs"}' >"$tmp/dist/package.json"

mkdir -p "$tmp/home" "$tmp/vault/sub" "$tmp/vault-sibling" "$tmp/outside"
ln -s "$tmp/vault/sub" "$tmp/outside/link"

HOME="$tmp/home" OBSIDIAN_VAULT_PATH="$tmp/vault" OUTSIDE="$tmp/outside" LINK="$tmp/outside/link" \
  OBSIDIAN_MCP_ROOT="$tmp" FAKE_CALLS="$tmp/calls" node --input-type=module - "$here/extension.ts" <<'EOF'
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { mock } from "node:test";
import { pathToFileURL } from "node:url";

const { default: extension } = await import(pathToFileURL(process.argv[2]).href);
const calls = process.env.FAKE_CALLS;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const errors = [];
process.on("unhandledRejection", (e) => errors.push(e));

// One extension instance with a fake pi and a ctx that goes stale on shutdown.
function load() {
  const handlers = {};
  extension({ on: (name, fn) => { handlers[name] = fn; } });
  const s = { stale: false, notes: [] };
  s.ctx = {
    get hasUI() { if (s.stale) throw new Error("ctx is stale"); return true; },
    ui: { notify: (msg) => { if (s.stale) throw new Error("ctx is stale"); s.notes.push(msg); } },
  };
  s.fire = (name, event = {}) => handlers[name]?.(event, s.ctx);
  s.shutdown = async () => { await s.fire("session_shutdown", { reason: "new" }); s.stale = true; };
  return s;
}

// Start the session with timers mocked, so the 30s start-up delay can be skipped.
async function start(s, beforeDelay = async () => {}) {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await s.fire("session_start", { reason: "startup" });
    await beforeDelay();
    mock.timers.tick(30_000);
  } finally {
    mock.timers.reset();
  }
}

const indexCalls = () => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : []);

let failed = 0;
async function check(name, fn) {
  rmSync(calls, { force: true });
  errors.length = 0;
  process.env.FAKE_DELAY_MS = "0";
  try {
    await fn();
    assert.deepEqual(errors.map(String), [], "unhandled rejection");
    console.log(`ok - ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL - ${name}: ${e.message.split("\n")[0]} ${JSON.stringify(e.actual ?? "")}`);
  }
}

await check("no shutdown: start-up reindex notifies once", async () => {
  const s = load();
  await start(s);
  await sleep(1500);
  assert.equal(indexCalls().length, 1);
  assert.deepEqual(s.notes, ["[obsidian-mcp] indexed 3 chunks"]);
});

await check("shutdown before the delay: reindex never runs", async () => {
  const s = load();
  await start(s, () => s.shutdown());
  await sleep(1500);
  assert.deepEqual(indexCalls(), []);
});

await check("shutdown while reindexing: ctx is never read", async () => {
  process.env.FAKE_DELAY_MS = "800";
  const s = load();
  await start(s);
  await sleep(300);
  await s.shutdown();
  await sleep(1500);
  assert.equal(indexCalls().length, 1, "the running reindex is left to finish");
  assert.deepEqual(s.notes, []);
});

await check("shutdown twice: no error", async () => {
  const s = load();
  await start(s, async () => { await s.shutdown(); await s.shutdown(); });
});

// Direct file writes into the vault are blocked, with a reason naming the tools to use, and
// logged. Reads and writes elsewhere pass. The vault is $OBSIDIAN_VAULT_PATH; a symlink into it
// still counts.
const vault = process.env.OBSIDIAN_VAULT_PATH;
const writesLog = join(homedir(), ".pi", "agent", "vault-writes.jsonl");
const writes = () => (existsSync(writesLog) ? readFileSync(writesLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);

await check("direct writes into the vault are blocked and logged", async () => {
  const s = load();
  s.ctx.cwd = process.env.OUTSIDE;
  s.ctx.sessionManager = { getSessionId: () => "s9" };
  const call = (toolName, input) => s.fire("tool_call", { toolName, input });
  const w = await call("write", { path: join(vault, "working/x/a.md"), content: "x" });
  assert.equal(w?.block, true);
  assert.match(w.reason, /obsidian_deliver/);
  assert.match(w.reason, /obsidian_replace_section/);
  assert.equal((await call("edit", { path: join(process.env.LINK, "b.md") }))?.block, true);
  // a case-insensitive volume (macOS default) reaches the same folder through another spelling
  const upper = join(dirname(vault), basename(vault).toUpperCase());
  if (existsSync(upper)) assert.equal((await call("write", { path: join(upper, "SUB", "e.md"), content: "x" }))?.block, true, "case variant");
  assert.equal(await call("write", { path: "notes.md", content: "x" }), undefined);
  assert.equal(await call("read", { path: join(vault, "c.md") }), undefined);
  assert.equal(await call("write", { path: join(vault, "../vault-sibling/d.md") }), undefined);
  assert.deepEqual(writes().map((w) => [w.session_id, w.tool, w.path]), [
    ["s9", "write", "working/x/a.md"],
    ["s9", "edit", "sub/b.md"],
    ...(existsSync(upper) ? [["s9", "write", "sub/e.md"]] : []),
  ]);
});

// ---- vault.ts: paths, note content, link, and the deliver sequence ----
const v = await import(pathToFileURL(process.argv[2].replace(/extension\.ts$/, "vault.ts")).href);

await check("deliver paths", async () => {
  assert.equal(v.deliverPath("plan", "pi", "Extension Roadmap: Q1!", "2026-12-03"), "working/pi/extension-roadmap-q1-2026-12-03.md");
  for (const [kind, project, title] of [["plan", "../x", "t"], ["plan", "a/b", "t"], ["plan", "", "t"], ["plan", "engram", "t"], ["memo", "pi", "t"], ["plan", "pi", "!!!"]]) {
    assert.throws(() => v.deliverPath(kind, project, title, "2026-12-03"), undefined, `${kind} ${project} ${title}`);
  }
});

await check("note content and link", async () => {
  assert.equal(v.noteContent({ kind: "research", project: "pi", title: "A: b", body: "Body.", refs: ["x", "y"] }, "2026-12-03"),
    "---\ntype: research\nstatus: active\nproject: pi\ncreated: 2026-12-03\n---\n\n# A: b\n\nBody.\n\n## Links\n\n- [[x]]\n- [[y]]\n");
  assert.equal(v.noteContent({ kind: "plan", project: "pi", title: "T", body: "B" }, "2026-12-03").endsWith("# T\n\nB\n"), true);
  assert.equal(v.obsidianUri("/Users/me/Documents/second_brain", "working/pi/a b.md"),
    "obsidian://open?vault=second_brain&file=working%2Fpi%2Fa%20b");
});

await check("deliver: create, index, read back", async () => {
  const calls = [];
  const run = async (tool, args) => {
    calls.push([tool, args.file_path]);
    if (tool === "obsidian_read_note") return { ok: true, out: "---\n...\n# T\n\nB\n" };
    return { ok: true, out: "ok" };
  };
  const r = await v.deliver({ kind: "plan", project: "pi", title: "T", body: "B" }, { run, vault: "/v/second_brain", date: "2026-12-03" });
  assert.deepEqual(calls, [["obsidian_create_note", "working/pi/t-2026-12-03.md"], ["obsidian_rag_index", "working/pi/t-2026-12-03.md"], ["obsidian_read_note", "working/pi/t-2026-12-03.md"]]);
  assert.deepEqual(r, { path: "working/pi/t-2026-12-03.md", uri: "obsidian://open?vault=second_brain&file=working%2Fpi%2Ft-2026-12-03", indexed: true, verified: true });
});

await check("deliver: an existing note is not overwritten and nothing else runs", async () => {
  const calls = [];
  const run = async (tool) => { calls.push(tool); return { ok: false, out: "Note already exists: working/pi/t-2026-12-03.md" }; };
  await assert.rejects(v.deliver({ kind: "plan", project: "pi", title: "T", body: "B" }, { run, vault: "/v/x", date: "2026-12-03" }), /already exists/);
  assert.deepEqual(calls, ["obsidian_create_note"]);
});

await check("deliver: an index failure is reported apart from the write", async () => {
  const run = async (tool) => (tool === "obsidian_rag_index" ? { ok: false, out: "lancedb locked" } : { ok: true, out: "# T" });
  const r = await v.deliver({ kind: "plan", project: "pi", title: "T", body: "B" }, { run, vault: "/v/x", date: "2026-12-03" });
  assert.equal(r.indexed, false);
  assert.equal(r.verified, true);
});

if (failed) {
  console.log(`extension: ${failed} failed`);
  process.exit(1);
}
console.log("extension: ok");
EOF
