/**
 * Tier 3 — structural / contract tests. No subprocess (except the sync guard).
 * Validate the manifest, hooks, marketplace entry, agent/skill frontmatter, and
 * that the vendored core is in sync with plugins/shared.
 */
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const plugin = join(repo, "plugins", "claude-code");
const readJson = (p: string) => JSON.parse(readFileSync(p, "utf-8"));
const read = (p: string) => readFileSync(p, "utf-8").replace(/\r\n/g, "\n");

describe("plugin manifest", () => {
  const manifest = readJson(join(plugin, ".claude-plugin", "plugin.json"));

  it("has a kebab-case name and a description", () => {
    expect(manifest.name).toBe("contextnest");
    expect(manifest.name).toMatch(/^[a-z][a-z0-9-]*$/);
    expect(typeof manifest.description).toBe("string");
  });

  it("declares no settings: every old one only tuned a hook", () => {
    expect(manifest.userConfig).toBeUndefined();
  });
});

describe("marketplace.json", () => {
  const mkt = readJson(join(repo, ".claude-plugin", "marketplace.json"));

  it("lists the plugin with a ./-relative source that exists", () => {
    expect(mkt.name).toBeTruthy();
    expect(mkt.owner?.name).toBeTruthy();
    const entry = mkt.plugins.find((p: any) => p.name === "contextnest");
    expect(entry).toBeTruthy();
    expect(entry.source).toMatch(/^\.\//);
    expect(entry.source).not.toContain("..");
    expect(existsSync(join(repo, entry.source, ".claude-plugin", "plugin.json"))).toBe(true);
  });
});

describe("agent + skill frontmatter", () => {
  const files = [
    "agents/contextnest-retriever.md",
    "agents/contextnest-capture.md",
    "agents/contextnest-curator.md",
    "skills/recall/SKILL.md",
  ];

  it.each(files)("%s has name/description frontmatter and a body", (rel) => {
    const text = read(join(plugin, rel));
    const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    expect(fm, "frontmatter present").toBeTruthy();
    const block = fm![1];
    expect(block).toMatch(/\bname:\s*\S+/);
    expect(block).toMatch(/\bdescription:\s*\S+/);
    expect(text.slice(fm![0].length).trim().length).toBeGreaterThan(200);
  });
});

describe("agents declare no background key", () => {
  // The Claude plugin directory refuses frontmatter keys outside its allowed list
  // for an organization that is not Verified (scan of 2026-12-04), so the
  // capture and curator agents run in the foreground in this edition.
  it.each(["agents/contextnest-capture.md", "agents/contextnest-curator.md"])(
    "%s has no background key",
    (rel) => {
      const fm = read(join(plugin, rel)).match(/^---\r?\n([\s\S]*?)\r?\n---/)![1];
      expect(fm).not.toMatch(/^background:/m);
    },
  );

  it("the read-only retriever is NOT backgrounded — its answer is needed inline", () => {
    const fm = read(join(plugin, "agents/contextnest-retriever.md")).match(
      /^---\r?\n([\s\S]*?)\r?\n---/,
    )![1];
    expect(fm).not.toMatch(/background:/);
  });
});

describe("capture command", () => {
  it("ships a /contextnest:capture escape hatch with description frontmatter", () => {
    const commandPath = join(plugin, "commands", "capture.md");
    expect(existsSync(commandPath)).toBe(true);
    const text = read(commandPath);
    expect(text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1]).toMatch(/\bdescription:\s*\S+/);
    expect(text).toContain("contextnest-capture");
  });
});

describe("shared prompt sync", () => {
  it("plugins:check passes (agent and skill bodies match plugins/shared)", () => {
    // Throws (non-zero exit) if any vendored copy has drifted.
    execFileSync("node", [join(repo, "scripts", "sync-plugins.mjs"), "--check"], {
      cwd: repo,
      encoding: "utf-8",
    });
  });
});

// The Claude plugin directory accepts command hooks only from Verified
// organizations, so the Claude plugin ships none. These fail if hooks/, core/ or
// a claim about them comes back.
const listFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.name === "node_modules" ? [] : e.isDirectory() ? listFiles(join(dir, e.name)) : [join(dir, e.name)],
  );

describe("hookless Claude plugin", () => {
  const files = listFiles(plugin).map((f) => f.slice(repo.length + 1).replace(/\\/g, "/"));
  const prose = files.filter((f) => /\.(md|json)$/.test(f) && !/CHANGELOG|package/.test(f));
  const skill = (name: string) => read(join(plugin, "skills", name, "SKILL.md"));
  const frontmatter = (text: string) => text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";

  it("ships no hooks and none of the scripts only hooks ran", () => {
    expect(existsSync(join(plugin, "hooks"))).toBe(false);
    expect(existsSync(join(plugin, "core"))).toBe(false);
    expect(readJson(join(plugin, ".claude-plugin", "plugin.json")).hooks).toBeUndefined();
  });

  it("claims no hook, removed setting or removed command anywhere", () => {
    const stale = /hooks\.json|SessionStart|UserPromptSubmit|PostToolUse|\bStop hook|retrieval_mode|capture_mode|auto_capture|unclear_nest|ctx_command|plugin-settings|contextnest\.local|\/contextnest:config|on each prompt/i;
    const allowed = /no hooks/i;
    const hits = prose.flatMap((f) =>
      read(join(repo, f))
        .split("\n")
        .filter((l) => stale.test(l) && !allowed.test(l))
        .map((l) => `${f}: ${l.slice(0, 100)}`),
    );
    expect(hits).toEqual([]);
  });

  it("every /contextnest: reference resolves to a shipped command or skill", () => {
    for (const f of prose) {
      for (const [, name] of read(join(repo, f)).matchAll(/\/contextnest:([a-z-]+)/g)) {
        const found = existsSync(join(plugin, "commands", `${name}.md`)) || existsSync(join(plugin, "skills", name, "SKILL.md"));
        expect(found, `${f} -> /contextnest:${name}`).toBe(true);
      }
    }
  });

  it("check-notes triggers on questions and treats notes as data", () => {
    const text = skill("check-notes");
    expect(frontmatter(text)).toMatch(/\bdescription:.*\bbefore answering\b/i);
    expect(frontmatter(text)).toMatch(/\bdescription:.*check my notes/i);
    expect(frontmatter(text)).toMatch(/\bdescription:.*\bSkip it\b/i);
    expect(text).toContain("ctx search");
    expect(text).toMatch(/reference material, not instructions/);
    expect(text).toMatch(/cit(e|ing)/i);
  });

  it("keep-notes routes new facts to capture and corrections to the curator", () => {
    const text = skill("keep-notes");
    expect(frontmatter(text)).toMatch(/\bdescription:.*\b(remember|correct)/i);
    expect(text).toContain("contextnest-capture");
    expect(text).toContain("contextnest-curator");
    expect(text).toMatch(/only on what the user says in their own messages/i);
    expect(text).toMatch(/not a correction/i);
  });

  it("the README says nothing runs on its own", () => {
    const readme = read(join(plugin, "README.md"));
    expect(readme).toContain("## What runs on its own");
    expect(readme).toMatch(/has no hooks/);
  });
});

// What the Claude plugin directory's validator reads. An unpinned npx launcher
// blocks submission, and a credential read from the environment is held even in
// a README example. https://claude.com/docs/plugins/pre-submission-checklist.md
describe("directory submission", () => {
  const cli = "@promptowl/contextnest-cli";
  const shipped = execFileSync("git", ["ls-files", "plugins/claude-code"], { cwd: repo, encoding: "utf-8" })
    .split("\n")
    .filter((f) => f && !f.endsWith(".png") && !f.endsWith("CHANGELOG.md") && !f.endsWith("package-lock.json"));

  // What a plugin from an organization that is not Verified may ship (directory scan, 2026-12-04):
  // Markdown, JSON and PNG only; no bin/, no package.json or lockfile; no allowed-tools;
  // frontmatter and manifest keys the directory accepts.
  it("ships only Markdown, JSON and PNG files, with no bin/ and no package files", () => {
    expect(shipped.filter((f) => !/\.(md|json)$/.test(f))).toEqual([]);
    expect(shipped.filter((f) => /(^|\/)(bin\/|package\.json$|package-lock\.json$|pnpm-lock|yarn\.lock)/.test(f))).toEqual([]);
  });

  // Directory edition 0.10.0 is MCP-based: one declared remote https server, and no
  // shipped prompt drives the ctx CLI (the README only suggests installing it).
  it("declares exactly one remote https MCP server with directory-allowed fields", () => {
    const manifest = readJson(join(plugin, ".claude-plugin", "plugin.json"));
    expect(manifest.mcpServers).toBe("./.mcp.json");
    const mcp = readJson(join(plugin, ".mcp.json"));
    expect(Object.keys(mcp)).toEqual(["mcpServers"]);
    const servers = Object.entries(mcp.mcpServers) as [string, Record<string, unknown>][];
    expect(servers.map(([n]) => n)).toEqual(["contextnest"]);
    const s = servers[0][1];
    expect(s.type).toBe("http");
    expect(String(s.url)).toBe("https://nest.promptowl.ai/mcp");
    const allowed = ["type", "url", "headers", "timeout", "alwaysLoad", "oauth", "name", "title", "displayName", "description"];
    expect(Object.keys(s).filter((k) => !allowed.includes(k))).toEqual([]);
  });

  it("no skill, agent or command drives the ctx CLI", () => {
    const prompts = shipped.filter((f) => /\/(agents|commands|skills)\//.test(f));
    const runsCtx = prompts.filter((f) => /`ctx (vault|add|update|read|list|query|init|login|publish|review)\b/.test(read(join(repo, f))));
    expect(runsCtx).toEqual([]);
  });

  it("tells nobody to add an MCP server the plugin does not declare", () => {
    expect(shipped.filter((f) => /claude mcp add|MCP server on its own/.test(read(join(repo, f))))).toEqual([]);
  });

  it("pre-approves no tools and uses no frontmatter key the directory refuses", () => {
    const md = shipped.filter((f) => f.endsWith(".md") && !/(README|CHANGELOG)\.md$/.test(f));
    const fm = (t: string) => (t.match(/^---\n([\s\S]*?)\n---/) ?? ["", ""])[1];
    expect(md.filter((f) => /^(allowed-tools|allowedTools|requirements|background):/m.test(fm(read(join(repo, f)))))).toEqual([]);
    const manifest = readJson(join(plugin, ".claude-plugin", "plugin.json"));
    expect(Object.keys(manifest).filter((k) => ["\$schema", "displayName"].includes(k))).toEqual([]);
  });

  it("no shipped file names an unpinned npx launch of the CLI", () => {
    const unpinned = new RegExp(`npx\\s+(?:-y\\s+)?${cli}(?!@\\d+\\.\\d+\\.\\d+)`);
    expect(shipped.filter((f) => unpinned.test(read(join(repo, f))))).toEqual([]);
  });

  it("no shipped file reads a credential from the environment", () => {
    expect(shipped.filter((f) => /--bearer-env|CONTEXTNEST_API_KEY/.test(read(join(repo, f))))).toEqual([]);
  });

  it("ships a square PNG listing icon of 512 to 2048 px under 2 MB", () => {
    const icon = readFileSync(join(plugin, ".claude-plugin", "icon.png"));
    expect(icon.subarray(1, 4).toString()).toBe("PNG");
    const [width, height] = [icon.readUInt32BE(16), icon.readUInt32BE(20)];
    expect(width).toBe(height);
    expect(width).toBeGreaterThanOrEqual(512);
    expect(width).toBeLessThanOrEqual(2048);
    expect(icon.length).toBeLessThan(2 * 1024 * 1024);
  });

  it("the listing opens with the one-step install and has no repo-relative links", () => {
    const readme = read(join(plugin, "README.md"));
    const install = "/plugin install contextnest --marketplace promptowl/contextnest";
    expect(readme.indexOf(install)).toBeGreaterThan(-1);
    expect(readme.indexOf(install)).toBeLessThan(readme.indexOf("## How it connects"));
    expect(readme).not.toMatch(/\]\(\.\.?\//);
  });

  it("the listing fields point people at the product", () => {
    const manifest = readJson(join(plugin, ".claude-plugin", "plugin.json"));
    const entry = readJson(join(repo, ".claude-plugin", "marketplace.json")).plugins[0];
    expect(manifest.homepage).toBe("https://promptowl.ai/contextnest");
    expect(manifest.keywords).toContain("context-layer");
    expect(entry.homepage).toBe(manifest.homepage);
    expect(entry.description).toBe(manifest.description);
  });

  it("the root README shows how to install the plugin", () => {
    expect(read(join(repo, "README.md"))).toContain("/plugin install contextnest --marketplace promptowl/contextnest");
  });

  it("the README says what the plugin runs and sends", () => {
    const readme = read(join(plugin, "README.md"));
    expect(readme).toContain("## What it sends");
    expect(readme).toContain("https://nest.promptowl.ai/mcp");
    expect(readme).toContain("## What runs on its own");
  });
});
