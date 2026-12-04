/**
 * PO-1560 — one plugin source builds both Claude Code editions.
 *
 * `plugins/claude-code/` is the source. The build makes two outputs from it:
 *   - `directory`: the hookless edition for the Claude plugin directory, the
 *     source tree as it is.
 *   - `full`: the same tree plus the hooks, `core/` from `plugins/shared/core/`,
 *     the settings and `/contextnest:config` from `plugins/editions/claude-code-full/`.
 * Every test name carries the example id from the ticket. No subprocess, no
 * files written: the build is checked in memory.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, rmSync, statSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildEditions, checkEdition, hookScript, EDITIONS } from "../../scripts/plugin-editions.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const text = (files: Map<string, Buffer>, rel: string) => files.get(rel)!.toString("utf-8").replace(/\r\n/g, "\n");
const json = (files: Map<string, Buffer>, rel: string) => JSON.parse(text(files, rel));

// What the hooked 0.8.x plugin declared. Full-edition users must keep these.
const HOOK_EVENTS = ["PostToolUse", "SessionStart", "Stop", "UserPromptSubmit"];
const SETTINGS = ["auto_capture", "capture_mode", "ctx_command", "retrieval_mode", "unclear_nest", "vault"];

describe("plugin editions", () => {
  const built: Record<string, Map<string, Buffer>> = buildEditions(repo);

  it("EX-1: the build makes two outputs, full with hooks and hookless with none", () => {
    expect(Object.keys(built).sort()).toEqual(["directory", "full"]);
    expect(EDITIONS).toEqual(["directory", "full"]);
    expect(built.full.has("hooks/hooks.json")).toBe(true);
    expect([...built.directory.keys()].some((f) => f.startsWith("hooks/"))).toBe(false);
    for (const name of EDITIONS) expect(checkEdition(name, built[name])).toEqual([]);
  });

  it("EX-2: the hookless output has no hooks folder, no hook entry and no background run", () => {
    const files = [...built.directory.keys()];
    expect(files.filter((f) => /^(hooks|core)\//.test(f))).toEqual([]);
    const manifest = json(built.directory, ".claude-plugin/plugin.json");
    expect(manifest.hooks).toBeUndefined();
    expect(manifest.userConfig).toBeUndefined();
    expect(files).not.toContain("commands/config.md");
    expect(files.filter((f) => f.endsWith(".js"))).toEqual([]);
  });

  it("EX-3: the hookless output is the source tree, byte for byte", () => {
    for (const [rel, bytes] of built.directory) {
      expect(bytes.equals(readFileSync(join(repo, "plugins", "claude-code", rel))), rel).toBe(true);
    }
    expect(built.directory.has(".claude-plugin/plugin.json")).toBe(true);
    expect(built.directory.has("skills/check-notes/SKILL.md")).toBe(true);
  });

  it("EX-4: a fix to the recall skill reaches both outputs", () => {
    const recall = "skills/recall/SKILL.md";
    expect(built.full.get(recall)!.equals(built.directory.get(recall)!)).toBe(true);
    // Every file the two share is the same file, except the manifest and the
    // files the full edition's text rules change.
    const edition = JSON.parse(readFileSync(join(repo, "plugins", "editions", "claude-code-full", "edition.json"), "utf-8"));
    const changed = new Set([".claude-plugin/plugin.json", ...edition.replace.map((r: any) => r.file)]);
    for (const [rel, bytes] of built.full) {
      if (!built.directory.has(rel) || changed.has(rel)) continue;
      expect(bytes.equals(built.directory.get(rel)!), rel).toBe(true);
    }
  });

  it("EX-5: a hook added to the shared source fails the hookless check", () => {
    const planted = new Map(built.directory);
    planted.set("hooks/hooks.json", Buffer.from('{"hooks":{}}'));
    expect(checkEdition("directory", planted).join("\n")).toMatch(/hooks\/hooks\.json/);

    const manifestHook = new Map(built.directory);
    const manifest = json(built.directory, ".claude-plugin/plugin.json");
    manifestHook.set(".claude-plugin/plugin.json", Buffer.from(JSON.stringify({ ...manifest, hooks: "./x.json" })));
    expect(checkEdition("directory", manifestHook).join("\n")).toMatch(/hooks/);

    const core = new Map(built.directory);
    core.set("core/retrieve.js", Buffer.from("export {}"));
    expect(checkEdition("directory", core).join("\n")).toMatch(/core\/retrieve\.js/);
  });

  it("EX-6: the full output keeps the hooks and settings of the hooked 0.8.x plugin", () => {
    const hooks = json(built.full, "hooks/hooks.json").hooks;
    expect(Object.keys(hooks).sort()).toEqual(HOOK_EVENTS);
    const manifest = json(built.full, ".claude-plugin/plugin.json");
    expect(Object.keys(manifest.userConfig).sort()).toEqual(SETTINGS);
    expect(manifest.name).toBe(json(built.directory, ".claude-plugin/plugin.json").name);
    expect(manifest.version).toBe(json(built.directory, ".claude-plugin/plugin.json").version);
    expect(built.full.has("commands/config.md")).toBe(true);
    // Every hook command runs a script that the output ships.
    for (const entries of Object.values<any>(hooks)) {
      for (const entry of entries) {
        for (const hook of entry.hooks) {
          const script = hookScript(hook.command);
          expect(script, hook.command).toBeTruthy();
          expect(built.full.has(script!), script).toBe(true);
        }
      }
    }
  });

  it("EX-6: the full output's core is plugins/shared/core, and every import resolves inside the output", () => {
    const core = [...built.full.keys()].filter((f) => f.startsWith("core/"));
    expect(core.length).toBeGreaterThan(0);
    for (const rel of core) {
      expect(built.full.get(rel)!.equals(readFileSync(join(repo, "plugins", "shared", rel))), rel).toBe(true);
      for (const [, spec] of text(built.full, rel).matchAll(/from\s+["'](\.[^"']+)["']/g)) {
        expect(built.full.has(join("core", spec).replace(/\\/g, "/")), `${rel} -> ${spec}`).toBe(true);
      }
    }
  });

  it("EX-6: the full output drops the skills that stand in for the hooks, so nothing runs twice", () => {
    expect(built.full.has("skills/check-notes/SKILL.md")).toBe(false);
    expect(built.full.has("skills/keep-notes/SKILL.md")).toBe(false);
    expect(built.full.has("skills/recall/SKILL.md")).toBe(true);
  });

  it("EX-7: the hookless output asks for no setting that the directory plugin did not", () => {
    const manifest = json(built.directory, ".claude-plugin/plugin.json");
    expect(manifest.userConfig).toBeUndefined();
    expect(manifest.mcpServers).toBeUndefined();
  });

  it("EX-6: the full output does not name the skills it drops", () => {
    for (const rel of ["README.md", "agents/contextnest-capture.md", "agents/contextnest-retriever.md"]) {
      expect(text(built.full, rel), rel).not.toMatch(/check-notes|keep-notes/);
    }
    const planted = new Map(built.full);
    planted.set("README.md", Buffer.from("Use the keep-notes skill."));
    expect(checkEdition("full", planted).join("\n")).toMatch(/README\.md names the keep-notes skill/);
  });

  it("hookScript reads quoted paths with spaces and unquoted paths", () => {
    expect(hookScript('node "${CLAUDE_PLUGIN_ROOT}/core/retrieve.js"')).toBe("core/retrieve.js");
    expect(hookScript('node "${CLAUDE_PLUGIN_ROOT}/my dir/x.js" --flag')).toBe("my dir/x.js");
    expect(hookScript("node ${CLAUDE_PLUGIN_ROOT}/core/x.js --flag")).toBe("core/x.js");
    expect(hookScript("node ./x.js")).toBeUndefined();
  });

  it("the check rejects an output that is not a valid plugin", () => {
    const broken = new Map(built.full);
    broken.set(".claude-plugin/plugin.json", Buffer.from("{ not json"));
    expect(checkEdition("full", broken).length).toBeGreaterThan(0);

    const missingScript = new Map(built.full);
    missingScript.delete("core/retrieve.js");
    expect(checkEdition("full", missingScript).join("\n")).toMatch(/core\/retrieve\.js/);

    const noFrontmatter = new Map(built.directory);
    noFrontmatter.set("skills/recall/SKILL.md", Buffer.from("no frontmatter"));
    expect(checkEdition("directory", noFrontmatter).join("\n")).toMatch(/skills\/recall\/SKILL\.md/);
  });
});

// The command-line path: it writes what the in-memory build holds. The output
// goes under the repo's git-ignored dist/, never the OS temp folder.
describe("plugin editions CLI", () => {
  const script = join(repo, "scripts", "plugin-editions.mjs");
  const out = join(repo, "dist", `editions-test-${process.pid}`);

  it("EX-1: --out writes both editions, equal to the in-memory build", () => {
    try {
      execFileSync(process.execPath, [script, "--out", out], { encoding: "utf-8" });
      const built: Record<string, Map<string, Buffer>> = buildEditions(repo);
      for (const name of EDITIONS) {
        for (const [rel, bytes] of built[name]) {
          expect(readFileSync(join(out, name, rel)).equals(bytes), `${name}/${rel}`).toBe(true);
        }
      }
      if (process.platform !== "win32") {
        for (const name of EDITIONS) expect(statSync(join(out, name, "bin", "ctx")).mode & 0o111).not.toBe(0);
      }
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("--check validates and writes nothing", () => {
    const r = spawnSync(process.execPath, [script, "--check", "--out", out], { encoding: "utf-8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/plugin editions OK/);
    expect(() => statSync(out)).toThrow();
  });

  it("--out with no directory prints usage and exits 1", () => {
    const r = spawnSync(process.execPath, [script, "--out"], { encoding: "utf-8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/usage:/);
  });
});
