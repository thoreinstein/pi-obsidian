// @ts-nocheck -- Pi provides this API only when loading extensions.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { deliver, KINDS, runServer, vaultRoot } from "./vault.ts";

// obsidian_deliver: one tool for putting a plan, research or report where the user reads it.
// Kept apart from extension.ts because it needs typebox, which only pi provides; the logic it
// calls lives in vault.ts and is tested there.

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "obsidian_deliver",
    label: "Deliver to Obsidian",
    description: "Save a plan, research, summary, review, spec or discovery note to the Obsidian vault at "
      + "working/<project>/<title-slug>-<date>.md, with frontmatter filled in, and return its obsidian:// link. "
      + "Never overwrites an existing note.",
    promptSnippet: "Save a plan, report or research note to the Obsidian vault and get its link",
    promptGuidelines: [
      "Use obsidian_deliver for plans, research and reports the user should read in Obsidian, then lead the reply with the obsidian:// link it returns instead of repeating the note in chat.",
    ],
    parameters: Type.Object({
      kind: Type.Union(KINDS.map((k) => Type.Literal(k))),
      project: Type.String({ description: "Folder under working/, e.g. pi or dotfiles-nix" }),
      title: Type.String(),
      body: Type.String({ description: "Markdown body, without frontmatter or the title heading" }),
      refs: Type.Optional(Type.Array(Type.String(), { description: "Note names to link under ## Links" })),
    }),
    async execute(_toolCallId, params) {
      const vault = vaultRoot();
      if (!vault) throw new Error("No vault configured: set OBSIDIAN_VAULT_PATH or vault_path in ~/.config/obsidian-mcp/config.json");
      const r = await deliver(params, { run: runServer, vault, date: new Date().toLocaleDateString("en-CA") });
      const notes = [
        !r.indexed && "Indexing failed; the next session start reindexes the vault.",
        !r.verified && "Read-back did not find the title; open the note to check it.",
      ].filter(Boolean);
      return { content: [{ type: "text", text: [`Saved ${r.path}`, r.uri, ...notes].join("\n") }], details: r };
    },
  });
}
