// @ts-nocheck -- Pi provides this API only when loading extensions.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { vaultPathOf, vaultRoot } from "./vault.ts";

const run = promisify(execFile);

const SESSION_START_INDEX_DELAY_MS = 30_000;
const WRITES_LOG = join(homedir(), ".pi", "agent", "vault-writes.jsonl");

function serverRoot(): string {
  return (
    process.env.OBSIDIAN_MCP_ROOT ||
    join(homedir(), "src/thoreinstein/obsidian-mcp")
  );
}

function serverBin(): string {
  return join(serverRoot(), "dist/index.js");
}

/** Run a one-shot tool against the obsidian-mcp server CLI. */
async function mcp(
  tool: string,
  args: string[] = [],
  lowPriority = false,
): Promise<string | null> {
  const cmd = [serverBin(), tool, ...args];
  try {
    const { stdout, stderr } = lowPriority
      ? await run("nice", ["-n", "19", "node", ...cmd], { timeout: 600_000 })
      : await run("node", cmd, { timeout: 120_000 });
    return stdout || stderr || null;
  } catch (e: any) {
    // Exit 0 with no output is the server's silent no-op — not an error.
    const out = (e.stdout || "") + (e.stderr || "");
    if (out.includes("Blocked:")) return out;
    return null;
  }
}

function formatHookLine(out: string | null): string | undefined {
  if (!out) return undefined;
  const line = out
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("[obsidian-mcp]") || l.includes("chunks"))
    .pop();
  return line || undefined;
}

export default function (pi: ExtensionAPI) {
  // Pi tears this instance down on reload and session replacement, and its
  // ctx then throws on use. Work still pending at that point must not touch it.
  let alive = true;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;

  pi.on("session_shutdown", () => {
    alive = false;
    clearTimeout(startupTimer);
  });

  // SessionStart: report vault status, run incremental reindex for
  // edits made outside MCP tools. Delayed and niced so a large reindex
  // doesn't starve the session while it starts up. A reindex already
  // running at shutdown finishes; only its notification is dropped.
  pi.on("session_start", (_event, ctx) => {
    startupTimer = setTimeout(() => {
      void mcp("obsidian_rag_index", [], true).then((out) => {
        const line = formatHookLine(out);
        if (alive && line && ctx.hasUI) ctx.ui.notify(line, "info");
      });
    }, SESSION_START_INDEX_DELAY_MS);
    startupTimer.unref();
  });

  // Vault notes are written through the obsidian-mcp server, which validates frontmatter, keeps
  // engram/ read-only and reindexes the note. A direct file write skips all of that, so it is
  // blocked (pi sessions held 120 of them by 2026-12-03) and logged to vault-writes.jsonl.
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "write" && event.toolName !== "edit") return;
    const root = vaultRoot();
    const target = event.input?.path ?? event.input?.file_path;
    if (!root || typeof target !== "string") return;
    const rel = vaultPathOf(target, ctx.cwd ?? process.cwd(), root);
    if (rel === null) return;
    try {
      mkdirSync(dirname(WRITES_LOG), { recursive: true });
      appendFileSync(WRITES_LOG, JSON.stringify({
        timestamp: new Date().toISOString(),
        session_id: ctx.sessionManager?.getSessionId?.() ?? null,
        tool: event.toolName,
        path: rel,
      }) + "\n");
    } catch { /* the block below stands either way */ }
    return {
      block: true,
      reason: `Blocked by pi-obsidian: ${rel} is in the Obsidian vault, and vault notes are only written through `
        + "the obsidian-mcp server. Use obsidian_deliver for a new plan, report or research note; to change a note, "
        + "use obsidian_replace_section, obsidian_replace_in_note, obsidian_insert_at_heading, obsidian_append_note "
        + "or obsidian_update_frontmatter.",
    };
  });
}
