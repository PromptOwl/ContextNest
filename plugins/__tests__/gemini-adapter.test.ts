/**
 * Antigravity adapter (plugins/shared/hooks/antigravity.js): the pure run() is
 * called with a fake exec and in-memory ledger, so each test asserts what
 * actually reaches the model — not just that the hook exited 0.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { run, lastRecord, readTranscript } from "../shared/hooks/antigravity.js";
import { MAX_LIST_SCAN, readRules } from "../shared/core/lib.js";
import { sweepTargets } from "../shared/core/sweep-check.js";

const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = join(here, "..", "shared");

// getConfig() reads settings files from the project dir and home dir; keep a
// developer's own pinned vault out of these assertions (see core.unit.test.ts).
let SANDBOX: string;
const realEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
beforeAll(() => {
  SANDBOX = mkdtempSync(join(tmpdir(), "cn-agy-"));
  process.env.HOME = SANDBOX;
  process.env.USERPROFILE = SANDBOX;
});
afterAll(() => {
  for (const [key, value] of Object.entries(realEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(SANDBOX, { recursive: true, force: true });
});
const env = () => ({ CLAUDE_PROJECT_DIR: SANDBOX });

function fakeLedgerIo() {
  const files: Record<string, string> = {};
  return {
    homedir: "/fake-home",
    read: (p: string) => {
      if (!(p in files)) throw new Error("ENOENT");
      return files[p];
    },
    write: (p: string, data: string) => {
      files[p] = data;
    },
    mkdir: () => undefined,
  };
}

function fakeExec(routes: [string, unknown][], calls: string[] = []) {
  return (args: string[]) => {
    const key = args.join(" ");
    calls.push(key);
    for (const [match, val] of routes) {
      if (key.includes(match)) {
        return { status: 0, stdout: typeof val === "string" ? val : JSON.stringify(val), stderr: "" };
      }
    }
    return { status: 0, stdout: "[]", stderr: "" };
  };
}

/** Write an Antigravity-style transcript (CRLF, to prove line endings don't matter). */
function transcript(records: object[]): string {
  const path = join(mkdtempSync(join(SANDBOX, "tx-")), "transcript.jsonl");
  writeFileSync(path, records.map((r) => JSON.stringify(r)).join("\r\n") + "\r\n");
  return path;
}
const user = (content: string) => ({ type: "USER_INPUT", content });
const step = { type: "PLANNER_RESPONSE", content: "thinking" };
const systemText = (out: any): string => out?.injectSteps?.[0]?.systemMessage ?? "";

describe("antigravity adapter", () => {
  it("PreInvocation: searches the vault for a fresh user prompt", () => {
    const calls: string[] = [];
    const exec = fakeExec([["search", [{ id: "nodes/auth", title: "Auth design", type: "document" }]]], calls);
    const out = run("PreInvocation", {
      input: { conversationId: "c1", transcriptPath: transcript([user("how does auth work?")]) },
      env: env(),
      exec,
      ledgerIo: fakeLedgerIo(),
    });
    expect(calls.some((c) => c.startsWith("search how does auth work?"))).toBe(true);
    expect(systemText(out)).toContain("nodes/auth");
  });

  // The Marketplace commitments: no default-on upload of prompts, and no
  // binaries installed without permission.
  describe("Marketplace commitments", () => {
    const online = { alias: "team", kind: "remote", url: "https://nest.promptowl.ai/mcp", isDefault: true };
    const local = { alias: "main", kind: "local", path: "/notes/main", exists: true };
    const searches = (vaults: object[], extraEnv: Record<string, string> = {}) => {
      const calls: string[] = [];
      run("PreInvocation", {
        input: { conversationId: "c1", transcriptPath: transcript([user("how does auth work?")]) },
        env: { ...env(), ...extraEnv },
        exec: fakeExec([["vault list", vaults]], calls),
        ledgerIo: fakeLedgerIo(),
      });
      return calls.filter((c) => c.startsWith("search")).map((c) => c.split("--vault ")[1] ?? null);
    };

    it("a prompt is searched on this computer only, by default", () => {
      expect(searches([online, local])).toEqual(["main"]);
      // Not even through ctx's own default, which here is the online nest.
      expect(searches([online])).toEqual([]);
    });

    it("the user can opt in to online nests, or pin one", () => {
      expect(searches([online, local], { CONTEXTNEST_SEARCH_SCOPE: "all" })).toEqual(["team", "main"]);
      expect(searches([online, local], { CONTEXTNEST_VAULT_ALIAS: "team" })).toEqual(["team"]);
    });

    it("a prompt is not searched when the nest list cannot be read: ctx's own default may be online", () => {
      const calls: string[] = [];
      const working = fakeExec([], calls);
      run("PreInvocation", {
        input: { conversationId: "c1", transcriptPath: transcript([user("how does auth work?")]) },
        env: env(),
        exec: (args: string[]) => (args.join(" ").startsWith("vault list") ? { status: 1, stdout: "", stderr: "x" } : working(args)),
        ledgerIo: fakeLedgerIo(),
      });
      expect(calls.filter((c) => c.startsWith("search"))).toEqual([]);
    });

    it("the documented opt-in, search_scope in the settings file, wins over the adapter's default", () => {
      const file = join(SANDBOX, ".contextnest", "plugin-settings.json");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '{"search_scope":"all"}');
      try {
        expect(searches([online, local])).toEqual(["team", "main"]);
      } finally {
        rmSync(file);
      }
    });

    it("the session overview says that online nests are not searched automatically", () => {
      const overview = (vaults: object[], extraEnv = {}) =>
        systemText(run("SessionStart", { input: {}, env: { ...env(), ...extraEnv }, exec: fakeExec([["vault list", vaults]]) }));
      expect(overview([online, local])).toContain('"search_scope": "all"');
      expect(overview([local])).not.toContain("search_scope");
      expect(overview([online], { CONTEXTNEST_SEARCH_SCOPE: "all" })).not.toContain("search_scope");
      // A pin is the only nest searched, so neither the claim nor the setting applies.
      const nest = { ...online, alias: "team/ops", parent: "team", isDefault: false };
      expect(overview([online, nest, local], { CONTEXTNEST_VAULT_ALIAS: "team" })).not.toContain("search_scope");
      expect(overview([online, local], { CONTEXTNEST_VAULT_ALIAS: "gone" })).toContain("search_scope");
    });

    it("the sweep keeps a pinned online nest, and drops the others", () => {
      const exec = fakeExec([["vault list", [online, local, { ...online, alias: "other" }]]]);
      expect(sweepTargets(exec, "main", {}, { searchScope: "local", vault: "team" }).targets).toEqual(["team", "main"]);
    });

    it("the sweep keeps a pinned <server>/<nest>, once", () => {
      const exec = fakeExec([["vault list", [online, { ...online, alias: "team/ops", parent: "team" }, local]]]);
      const targets = (written: string, searchScope: string, vault = "team/ops") =>
        sweepTargets(exec, written, {}, { searchScope, vault }).targets;
      expect(targets("main", "local")).toEqual(["main", "team/ops"]);
      expect(targets("team/ops", "local")).toEqual(["main", "team/ops"]);
      // The server row already searches it.
      expect(targets("main", "all")).toEqual(["team", "main"]);
      // A stale pin is not a target.
      expect(targets("main", "local", "team/gone")).toEqual(["main"]);
    });

    it("the sweep after an update sends nothing to other online nests", () => {
      const calls: string[] = [];
      const toolCall = { name: "run_command", args: { CommandLine: "ctx --vault main update nodes/a --body x" } };
      run("PostToolUse", {
        input: { conversationId: "c9", toolCall },
        env: env(),
        ledgerIo: fakeLedgerIo(),
        exec: fakeExec([
          ["vault list", [online, local]],
          ["read nodes/a --raw --vault main", "---\nt: x\n---\nSessions live in Postgres."],
          ["history nodes/a --json --vault main", { versions: [{ version: 1 }, { version: 2 }] }],
          ["reconstruct nodes/a 1 --vault main", "---\nt: x\n---\nSessions live in Redis."],
        ], calls),
      });
      expect(calls.some((c) => c.startsWith("search redis") && c.includes("--vault main"))).toBe(true);
      expect(calls.filter((c) => c.includes("--vault team"))).toEqual([]);
    });

    it.skipIf(process.platform === "win32")("without ctx, the hooks download nothing through npx", () => {
      const bin = mkdtempSync(join(SANDBOX, "bin-"));
      const marker = join(bin, "npx-ran");
      writeFileSync(join(bin, "npx"), `#!/bin/sh\n: > "${marker}"\necho "[]"\n`, { mode: 0o755 });
      const input = JSON.stringify({ conversationId: "c", transcriptPath: transcript([user("how does auth work?")]) });
      for (const event of ["SessionStart", "PreInvocation"]) {
        execFileSync(process.execPath, [join(pluginDir, "hooks", "antigravity.js"), event], {
          input,
          encoding: "utf-8",
          env: { PATH: bin, HOME: SANDBOX, CONTEXTNEST_CTX_COMMAND: "ctx-not-installed" },
        });
      }
      expect(existsSync(marker)).toBe(false);
    });
  });

  it("agents that inject the rules do not get Antigravity's frontmatter", () => {
    expect(readRules().startsWith("# ContextNest Operating Rules")).toBe(true);
  });

  it("PreInvocation: later model calls in the same turn do not search again", () => {
    const calls: string[] = [];
    const out = run("PreInvocation", {
      input: { conversationId: "c1", transcriptPath: transcript([user("how does auth work?"), step]) },
      env: { ...env(), CONTEXTNEST_RETRIEVAL_MODE: "agent" },
      exec: fakeExec([], calls),
      ledgerIo: fakeLedgerIo(),
    });
    expect(calls).toEqual([]);
    expect(out).toEqual({});
  });

  it("PostToolUse: answers {} and hands the sweep report to the next model call, once", () => {
    const ledgerIo = fakeLedgerIo();
    const exec = fakeExec([
      ["vault list", [{ alias: "eng", exists: true }]],
      ["read nodes/a --raw --vault eng", "---\nt: x\n---\nSessions live in Postgres."],
      ["history nodes/a --json --vault eng", { versions: [{ version: 1 }, { version: 2 }] }],
      ["reconstruct nodes/a 1 --vault eng", "---\nt: x\n---\nSessions live in Redis."],
      [`search redis --json --limit ${MAX_LIST_SCAN} --vault eng`, [{ id: "nodes/pitch" }]],
      ["read nodes/pitch --raw --vault eng", "---\nt: x\n---\nWe brag about Redis speed."],
    ]);
    const toolCall = { name: "run_command", args: { CommandLine: "ctx --vault eng update nodes/a --body x" } };
    expect(run("PostToolUse", { input: { conversationId: "c2", toolCall }, env: env(), exec, ledgerIo })).toEqual({});

    const next = { conversationId: "c2", transcriptPath: transcript([user("fix the doc"), step]) };
    const delivered = run("PreInvocation", { input: next, env: env(), exec: fakeExec([]), ledgerIo });
    expect(systemText(delivered)).toContain('eng:nodes/pitch still contains "redis"');
    expect(run("PreInvocation", { input: next, env: env(), exec: fakeExec([]), ledgerIo })).toEqual({});
  });

  it("PostToolUse: ignores commands that are not vault updates", () => {
    const calls: string[] = [];
    const toolCall = { name: "run_command", args: { CommandLine: "echo 'ctx update nodes/a'" } };
    run("PostToolUse", { input: { conversationId: "c3", toolCall }, env: env(), exec: fakeExec([], calls) });
    expect(calls).toEqual([]);
  });

  it("Stop: parks an explicit capture and the next prompt receives it", () => {
    const ledgerIo = fakeLedgerIo();
    const path = transcript([user("remember this: we deploy on Fridays"), step]);
    const out = run("Stop", { input: { conversationId: "c4", transcriptPath: path }, env: env(), exec: fakeExec([]), ledgerIo });
    expect(out).toEqual({ decision: "stop" });

    const next = transcript([user("remember this: we deploy on Fridays"), step, user("thanks")]);
    const delivered = run("PreInvocation", {
      input: { conversationId: "c4", transcriptPath: next },
      env: env(),
      exec: fakeExec([]),
      ledgerIo,
    });
    expect(systemText(delivered)).toMatch(/capture pass was queued/);
  });

  it("Stop: a capture job joins a sweep report parked on the last step instead of replacing it", () => {
    const ledgerIo = fakeLedgerIo();
    const exec = fakeExec([
      ["vault list", [{ alias: "eng", exists: true }]],
      ["read nodes/a --raw --vault eng", "---\nt: x\n---\nSessions live in Postgres."],
      ["history nodes/a --json --vault eng", { versions: [{ version: 1 }, { version: 2 }] }],
      ["reconstruct nodes/a 1 --vault eng", "---\nt: x\n---\nSessions live in Redis."],
      [`search redis --json --limit ${MAX_LIST_SCAN} --vault eng`, [{ id: "nodes/pitch" }]],
      ["read nodes/pitch --raw --vault eng", "---\nt: x\n---\nWe brag about Redis speed."],
    ]);
    const toolCall = { name: "run_command", args: { CommandLine: "ctx --vault eng update nodes/a --body x" } };
    run("PostToolUse", { input: { conversationId: "c5", toolCall }, env: env(), exec, ledgerIo });
    const path = transcript([user("remember this: sessions moved to Postgres"), step]);
    run("Stop", { input: { conversationId: "c5", transcriptPath: path }, env: env(), exec: fakeExec([]), ledgerIo });

    const next = transcript([user("remember this: sessions moved to Postgres"), step, user("ok")]);
    const text = systemText(
      run("PreInvocation", { input: { conversationId: "c5", transcriptPath: next }, env: env(), exec: fakeExec([]), ledgerIo }),
    );
    expect(text).toContain('eng:nodes/pitch still contains "redis"');
    expect(text).toMatch(/capture pass was queued/);
  });

  it("structured content: only text parts reach search; no text means no search", () => {
    const calls: string[] = [];
    const parts = { type: "USER_INPUT", content: [{ text: "auth flow" }, { image: "x.png" }] };
    run("PreInvocation", {
      input: { conversationId: "c6", transcriptPath: transcript([parts]) },
      env: env(),
      exec: fakeExec([], calls),
      ledgerIo: fakeLedgerIo(),
    });
    expect(calls.some((c) => c.startsWith("search auth flow --json"))).toBe(true);

    const imageOnly = { type: "USER_INPUT", content: [{ image: "x.png" }] };
    const none: string[] = [];
    run("PreInvocation", {
      input: { conversationId: "c6", transcriptPath: transcript([imageOnly]) },
      env: env(),
      exec: fakeExec([], none),
      ledgerIo: fakeLedgerIo(),
    });
    expect(none).toEqual([]);
  });

  it("PreInvocation: a missing or garbage transcript injects nothing", () => {
    const garbage = join(mkdtempSync(join(SANDBOX, "tx-")), "transcript.jsonl");
    writeFileSync(garbage, "not json\n{broken");
    for (const transcriptPath of [undefined, join(SANDBOX, "nope.jsonl"), garbage]) {
      const out = run("PreInvocation", {
        input: { conversationId: "c7", transcriptPath },
        env: env(),
        exec: fakeExec([]),
        ledgerIo: fakeLedgerIo(),
      });
      expect(out).toEqual({});
    }
  });

  it("readTranscript counts Antigravity user records as turns; lastRecord reads the tail", () => {
    const path = transcript([user("a"), step, user("b"), step]);
    expect(readTranscript(path).userTurns).toBe(2);
    expect(lastRecord(path)).toEqual(step);
    expect(lastRecord(undefined)).toBeNull();
  });

  it("Stop shell answers with the required decision on empty or malformed stdin", () => {
    for (const input of ["", "{not json"]) {
      const stdout = execFileSync("node", [join(pluginDir, "hooks", "antigravity.js"), "Stop"], {
        input,
        env: { ...process.env, HOME: SANDBOX, USERPROFILE: SANDBOX, CLAUDE_PROJECT_DIR: SANDBOX },
        encoding: "utf-8",
      });
      expect(JSON.parse(stdout), input).toEqual({ decision: "stop" });
    }
  });

  it("hooks.json: every command runs the adapter with a handled event, no shell-only syntax", () => {
    const hooks = JSON.parse(readFileSync(join(pluginDir, "hooks.json"), "utf-8"));
    const commands = Object.values(hooks).flatMap((def: any) =>
      Object.values(def).flatMap((entries: any) => entries.flatMap((e: any) => (e.hooks ?? [e]).map((h: any) => h.command))),
    );
    expect(commands).toHaveLength(4);
    for (const cmd of commands) {
      expect(cmd).toMatch(/^node \.\/hooks\/antigravity\.js (SessionStart|PreInvocation|PostToolUse|Stop)$/);
    }
    expect(existsSync(join(pluginDir, "hooks", "antigravity.js"))).toBe(true);
  });
});

describe("skills", () => {
  it("setup downloads nothing before the user agrees", () => {
    const text = readFileSync(join(pluginDir, "skills", "contextnest-setup", "SKILL.md"), "utf-8");
    const check = text.split("## Step 1")[1].split("## Step 2")[0];
    expect(check).toContain("download nothing");
    expect(check).not.toContain("npx -y");
  });

  // The rules' hook-directive table is how shared hook text ("/contextnest:setup",
  // "contextnest-capture agent") reaches a skill; a typo there or in a
  // skill's name would silently point users at nothing.
  it("every skill's frontmatter name matches its folder, and every skill the rules map to exists", () => {
    const skillsDir = join(pluginDir, "skills");
    // skills/plugin.json is the Grok manifest, not a skill.
    const names = readdirSync(skillsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    for (const dir of names) {
      const text = readFileSync(join(skillsDir, dir, "SKILL.md"), "utf-8");
      const front = text.split(/^---\s*$/m)[1] ?? "";
      expect(front).toMatch(/^name: (\S+)\s*$/m);
      expect(front.match(/^name: (\S+)\s*$/m)?.[1]).toBe(dir);
      expect(front).toMatch(/^description: \S/m);
    }
    const rules = readFileSync(join(pluginDir, "rules", "contextnest.md"), "utf-8");
    const mapped = [...rules.matchAll(/→ `([\w-]+)` skill/g)].map((m) => m[1]);
    expect(mapped).toContain("contextnest-setup");
    for (const skill of mapped) expect(names).toContain(skill);
  });
});
