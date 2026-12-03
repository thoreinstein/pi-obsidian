// Vault paths and note delivery, kept free of pi's runtime so they can be tested directly.
import { execFile } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

/** The vault root: $OBSIDIAN_VAULT_PATH, else vault_path in obsidian-mcp's config file. Null when neither is set. */
export function vaultRoot(): string | null {
  if (process.env.OBSIDIAN_VAULT_PATH) return process.env.OBSIDIAN_VAULT_PATH;
  const config = process.env.OBSIDIAN_MCP_CONFIG || join(homedir(), ".config", "obsidian-mcp", "config.json");
  try {
    return JSON.parse(readFileSync(config, "utf8")).vault_path || null;
  } catch {
    return null;
  }
}

/**
 * Real path of p, resolving symlinks through its nearest existing ancestor. The native realpath
 * returns the on-disk case on macOS, so another spelling of an existing folder resolves the same.
 */
function realish(p: string): string {
  let existing = p, rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(existing), ...rest);
    } catch {
      if (dirname(existing) === existing) return p;
      rest = [basename(existing), ...rest];
      existing = dirname(existing);
    }
  }
}

// macOS and Windows volumes are case-insensitive by default: compare without case there too, for
// the part of a path that does not exist yet.
const fold = (s: string) => (process.platform === "darwin" || process.platform === "win32" ? s.toLowerCase() : s);

/** Vault-relative path of p (resolved against cwd) when it lands inside the vault, else null. */
export function vaultPathOf(p: string, cwd: string, root: string): string | null {
  const real = realish(resolve(cwd, p));
  const realRoot = realish(resolve(root));
  return fold(real).startsWith(fold(realRoot) + sep) ? real.slice(realRoot.length + 1).split(sep).join("/") : null;
}

/** Note types obsidian_deliver writes. Each is a type in the vault's type vocabulary. */
export const KINDS = ["plan", "research", "summary", "review", "spec", "discovery"];

/** working/<project>/<slug>-<date>.md. Throws on an unknown kind, an unsafe project name or an empty slug. */
export function deliverPath(kind: string, project: string, title: string, date: string): string {
  if (!KINDS.includes(kind)) throw new Error(`Unknown kind "${kind}". Use one of: ${KINDS.join(", ")}`);
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(project) || project.toLowerCase() === "engram") {
    throw new Error(`Bad project "${project}": one folder name under working/, letters, digits, dot, dash or underscore`);
  }
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
  if (!slug) throw new Error(`Title "${title}" has no letters or digits to name the note with`);
  return `working/${project}/${slug}-${date}.md`;
}

export interface Delivery {
  kind: string;
  project: string;
  title: string;
  body: string;
  refs?: string[];
}

export function noteContent(d: Delivery, date: string): string {
  const links = d.refs?.length ? `\n## Links\n\n${d.refs.map((r) => `- [[${r}]]`).join("\n")}\n` : "";
  return `---\ntype: ${d.kind}\nstatus: active\nproject: ${d.project}\ncreated: ${date}\n---\n\n# ${d.title}\n\n${d.body.trim()}\n${links}`;
}

/** obsidian://open link for a vault-relative note path. */
export function obsidianUri(root: string, path: string): string {
  return `obsidian://open?vault=${encodeURIComponent(basename(root))}&file=${encodeURIComponent(path.replace(/\.md$/, ""))}`;
}

export type Run = (tool: string, args: Record<string, string>) => Promise<{ ok: boolean; out: string }>;

const serverBin = () => join(process.env.OBSIDIAN_MCP_ROOT || join(homedir(), "src/thoreinstein/obsidian-mcp"), "dist/index.js");

/**
 * One-shot obsidian-mcp CLI call. `--key=value` keeps values that start with dashes (frontmatter)
 * intact. stdin is closed at once: the CLI reads stdin for hook calls and would otherwise wait.
 */
export const runServer: Run = (tool, args) =>
  new Promise((done) => {
    const argv = [serverBin(), tool, ...Object.entries(args).map(([k, v]) => `--${k}=${v}`)];
    const child = execFile("node", argv, { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      done({ ok: !err, out: String(err ? stderr || err.message : stdout) });
    });
    child.stdin?.end();
  });

/**
 * Creates the note through the server, then indexes it and reads it back. A failed create throws
 * (an existing note is never overwritten); a failed index or read-back is reported, not thrown.
 */
export async function deliver(d: Delivery, { run, vault, date }: { run: Run; vault: string; date: string }) {
  const path = deliverPath(d.kind, d.project, d.title, date);
  const created = await run("obsidian_create_note", { file_path: path, content: noteContent(d, date) });
  if (!created.ok) throw new Error(created.out.trim() || "obsidian_create_note failed");
  const indexed = (await run("obsidian_rag_index", { file_path: path })).ok;
  const back = await run("obsidian_read_note", { file_path: path });
  return { path, uri: obsidianUri(vault, path), indexed, verified: back.ok && back.out.includes(`# ${d.title}`) };
}
