/**
 * Regression test suite for the Context Nest CLI.
 *
 * Each test spawns the compiled CLI (`dist/index.js`) as a subprocess against
 * an isolated, throwaway vault — exercising the same code path a real user
 * hits. These guard the full document lifecycle (add → read → update →
 * publish → history → reconstruct → delete), query/selector surfaces, and the
 * integrity/validation gates against silent regressions.
 *
 * All describes are tagged `[regression]` so the suite can be selected with
 * `vitest run -t regression`.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import { execFileSync, execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  appendFileSync,
  existsSync,
  rmSync,
  readdirSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

const here = dirname(fileURLToPath(import.meta.url));
const distPath = join(here, "..", "..", "dist", "index.js");

// Sandbox the central vault registry so `ctx init` (which auto-registers an
// alias non-interactively) never touches the developer's / CI runner's real
// ~/.contextnest/config.yaml. Cleared up after the whole suite.
const CONFIG_DIR = mkdtempSync(join(tmpdir(), "cn-cli-reg-cfg-"));
afterAll(() => rmSync(CONFIG_DIR, { recursive: true, force: true }));

const ENV = {
  ...process.env,
  CONTEXTNEST_NO_BROWSER: "1",
  CONTEXTNEST_CONFIG_DIR: CONFIG_DIR,
  // Neutralize any ambient selectors so resolution is deterministic.
  CONTEXTNEST_VAULT: "",
  CONTEXTNEST_VAULT_PATH: "",
  // Likewise ambient attribution — the "no client block" assertions depend on
  // nothing being supplied. Empty is falsy in buildCallClient.
  CONTEXTNEST_AGENT: "",
  CONTEXTNEST_SESSION_ID: "",
  // …and the ambient human author, so `edited_by` defaults deterministically.
  CONTEXTNEST_AUTHOR: "",
  // The manifest is a POC switch (off by default); the tests that need it
  // turn it on themselves.
  CONTEXTNEST_MANIFEST: "",
} as NodeJS.ProcessEnv;

/** Run the CLI and return stdout. Throws on a non-zero exit. */
function runCtx(cwd: string, args: string[]): string {
  return execFileSync("node", [distPath, ...args], {
    cwd,
    env: ENV,
    encoding: "utf-8",
  });
}

const execFileAsync = promisify(execFile);

/**
 * Async CLI runner — required when the test process must stay responsive
 * while the CLI runs (e.g. servicing an in-process mock HTTP server, which a
 * blocking execFileSync would starve of the event loop). Returns stdout.
 */
async function runCtxAsync(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("node", [distPath, ...args], {
    cwd,
    env: ENV,
    encoding: "utf-8",
  });
  return stdout;
}

/**
 * Run the CLI tolerating failure. Returns the exit status plus captured
 * stdout/stderr so error-path assertions don't have to wrap try/catch.
 */
function runCtxResult(
  cwd: string,
  args: string[],
): { status: number; stdout: string; stderr: string } {
  // spawnSync, not execFileSync: stderr has to come back on the SUCCESS path
  // too, since that is where the file-safety action log is written.
  const res = spawnSync("node", [distPath, ...args], {
    cwd,
    env: ENV,
    encoding: "utf-8",
  });
  return {
    status: typeof res.status === "number" ? res.status : 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

// New vaults hold add/update for review; these suites exercise the publish
// path, so they turn the gate off (review-gate.regression.test.ts covers it).
function reviewOff(cwd: string): void {
  execFileSync("node", [distPath, "config", "set", "review", "off"], { cwd, env: ENV, stdio: "ignore" });
}

function initVault(cwd: string): void {
  execFileSync(
    "node",
    [distPath, "init", "--name", "regression-vault", "--layout", "structured"],
    { cwd, env: ENV, stdio: "ignore" },
  );
  reviewOff(cwd);
}

/** Init a vault from a named starter recipe (scaffolds nodes + packs). */
function initStarter(cwd: string, recipe: string): void {
  execFileSync(
    "node",
    [distPath, "init", "--name", "starter-vault", "--starter", recipe],
    { cwd, env: ENV, stdio: "ignore" },
  );
  reviewOff(cwd);
}

interface MockServer {
  url: string;
  /** The most recently received POST body, parsed. */
  lastBody: () => unknown;
  close: () => Promise<void>;
}

/**
 * Spin up an ephemeral HTTP server that echoes a ContextNest publish response.
 * Lets `ctx push` exercise its full request/response path without a real
 * hosted engine. Listens on an OS-assigned port (0) for parallel-safe isolation.
 */
function startMockEngine(
  respond: (body: any) => Record<string, unknown>,
): Promise<MockServer> {
  return new Promise((resolve) => {
    let captured: unknown;
    const server: Server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        captured = JSON.parse(raw);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(respond(captured)));
      });
    });
    server.listen(0, () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        url: `http://localhost:${port}`,
        lastBody: () => captured,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

/**
 * Like runCtxAsync, but tolerates a non-zero exit — needed for the gated-push
 * paths that exit non-zero (rejected/expired) while an in-process mock server
 * must stay responsive (so spawnSync/runCtxResult, which blocks the event loop,
 * would deadlock the poll). Returns status + captured streams.
 */
async function runCtxAsyncResult(
  cwd: string,
  args: string[],
): Promise<{ status: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("node", [distPath, ...args], {
      cwd,
      env: ENV,
      encoding: "utf-8",
    });
    return { status: 0, stdout, stderr };
  } catch (e: any) {
    return { status: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

interface GatedServer {
  url: string;
  /** The most recently received publish (POST) body, parsed. */
  lastBody: () => unknown;
  /** How many times the pending-push poll endpoint was hit. */
  pollCount: () => number;
  close: () => Promise<void>;
}

/**
 * A mock engine that gates the push: POST /nests/:id/publish answers 202 with a
 * pending_confirmation envelope, and GET /nests/:id/pending-pushes/:pid returns
 * the next body in `pollSequence` (repeating the last), so the CLI's confirm-gate
 * polling can be driven end to end. The first terminal poll returns immediately,
 * so tests never pay the real backoff.
 */
function startGatedEngine(pollSequence: Array<Record<string, unknown>>): Promise<GatedServer> {
  const polls = [...pollSequence];
  return new Promise((resolve) => {
    let captured: unknown;
    let gets = 0;
    const server: Server = createServer((req, res) => {
      if (req.method === "POST") {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          captured = JSON.parse(raw);
          const nest = (req.url ?? "").split("/")[2] ?? "nest-1";
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              status: "pending_confirmation",
              pending_id: "pid1",
              confirm_url: `/nests/${nest}/pending-pushes/pid1/confirm`,
              poll_url: `/nests/${nest}/pending-pushes/pid1`,
              message: "This nest requires confirmation before the push is applied.",
              expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
            }),
          );
        });
        return;
      }
      // GET poll
      gets++;
      const body = polls.length > 1 ? polls.shift()! : polls[0];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    });
    server.listen(0, () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        url: `http://localhost:${port}`,
        lastBody: () => captured,
        pollCount: () => gets,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "cn-regression-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// ─── init ────────────────────────────────────────────────────────────────────

describe("[regression] ctx init", () => {
  it("scaffolds the vault config in the current directory", () => {
    const out = runCtx(tmp, [
      "init",
      "--name",
      "regression-vault",
      "--layout",
      "structured",
    ]);
    expect(out).toMatch(/Initialized structured vault/);

    const configPath = join(tmp, ".context", "config.yaml");
    expect(existsSync(configPath)).toBe(true);
    expect(readFileSync(configPath, "utf-8")).toContain("regression-vault");
  });

  it("--list-starters prints the available recipes without creating a vault", () => {
    const out = runCtx(tmp, ["init", "--list-starters"]);
    expect(out).toMatch(/Available starter recipes/);
    expect(out).toMatch(/developer/);
    expect(existsSync(join(tmp, ".context", "config.yaml"))).toBe(false);
  });

  it("--layout obsidian scaffolds a flat vault without the structured node directories", () => {
    const out = runCtx(tmp, ["init", "--name", "regression-vault", "--layout", "obsidian"]);
    expect(out).toMatch(/Initialized obsidian vault/);

    // The shared scaffold lands under either layout.
    expect(existsSync(join(tmp, ".context", "config.yaml"))).toBe(true);
    expect(existsSync(join(tmp, "CONTEXT.md"))).toBe(true);
    // Obsidian is the flat layout: none of structured's node directories are
    // created — notes live at the vault root (storage.ts detectLayout()).
    expect(existsSync(join(tmp, "nodes"))).toBe(false);
    expect(existsSync(join(tmp, "sources"))).toBe(false);
    expect(existsSync(join(tmp, "packs"))).toBe(false);
  });
});

// ─── add ─────────────────────────────────────────────────────────────────────

describe("[regression] ctx add", () => {
  beforeEach(() => initVault(tmp));

  it("creates and auto-publishes a document at checkpoint 1", () => {
    const out = runCtx(tmp, ["add", "nodes/alpha", "--title", "Alpha Doc"]);
    expect(out).toMatch(/Created and published nodes\/alpha\.md/);
    // A brand-new document's first published version is 1. `add` used to
    // pre-set version:1 in frontmatter and let publish bump it, so the doc's
    // history started at v2 with no v1 keyframe at all. Publish owns version
    // assignment (spec §6) — the shared create path enforces that.
    expect(out).toMatch(/Version: 1/);
    expect(out).toMatch(/Checkpoint: 1/);

    const onDisk = readFileSync(join(tmp, "nodes", "alpha.md"), "utf-8");
    expect(onDisk).toMatch(/title:\s*Alpha Doc/);
    expect(onDisk).toMatch(/status:\s*published/);
  });

  it("derives a title-cased title from the path when --title is omitted", () => {
    runCtx(tmp, ["add", "nodes/schema-migration"]);
    const onDisk = readFileSync(join(tmp, "nodes", "schema-migration.md"), "utf-8");
    expect(onDisk).toMatch(/title:\s*Schema Migration/);
  });

  it("normalizes comma-separated tags with a leading #", () => {
    runCtx(tmp, ["add", "nodes/tagged", "--tags", "engineering, api"]);
    const onDisk = readFileSync(join(tmp, "nodes", "tagged.md"), "utf-8");
    expect(onDisk).toMatch(/#engineering/);
    expect(onDisk).toMatch(/#api/);
  });

  it("normalizes space-separated tags (--tags '#cmd #analyze') into discrete tags", () => {
    runCtx(tmp, ["add", "nodes/space-tags", "--tags", "#cmd #analyze"]);
    const onDisk = readFileSync(join(tmp, "nodes", "space-tags.md"), "utf-8");
    expect(onDisk).toMatch(/#cmd/);
    expect(onDisk).toMatch(/#analyze/);
    expect(onDisk).not.toMatch(/#cmd #analyze/);
  });

  it("space-separated tags on add are queryable by individual tag", () => {
    runCtx(tmp, ["add", "nodes/queryable-tags", "--tags", "#alpha #beta"]);
    const matched = JSON.parse(runCtx(tmp, ["resolve", "#alpha", "--json"])).map(
      (d: { id: string }) => d.id,
    );
    expect(matched).toContain("nodes/queryable-tags");
  });

  it("scaffolds a skill block for --type skill", () => {
    runCtx(tmp, [
      "add",
      "nodes/deploy-skill",
      "--type",
      "skill",
      "--trigger",
      "when asked to deploy",
    ]);
    const onDisk = readFileSync(join(tmp, "nodes", "deploy-skill.md"), "utf-8");
    expect(onDisk).toMatch(/type:\s*skill/);
    expect(onDisk).toMatch(/trigger:\s*when asked to deploy/);
  });

  it("stores a bare slug under nodes/ instead of the vault root", () => {
    const out = runCtx(tmp, ["add", "qaish", "--title", "Qaish"]);
    expect(out).toMatch(/Created and published nodes\/qaish\.md/);
    // The file lands in nodes/, not at the vault root.
    expect(existsSync(join(tmp, "nodes", "qaish.md"))).toBe(true);
    expect(existsSync(join(tmp, "qaish.md"))).toBe(false);
  });
});

// ─── read ────────────────────────────────────────────────────────────────────

describe("[regression] ctx read", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/readme", "--title", "Read Me", "--body", "Hello body"]);
  });

  it("renders title, metadata, and body in the terminal view", () => {
    const out = runCtx(tmp, ["read", "nodes/readme"]);
    expect(out).toMatch(/Read Me/);
    expect(out).toMatch(/Hello body/);
    expect(out).toMatch(/published/);
  });

  it("--raw emits the verbatim file content including frontmatter", () => {
    const out = runCtx(tmp, ["read", "nodes/readme", "--raw"]);
    expect(out).toMatch(/^---/);
    expect(out).toMatch(/title:\s*Read Me/);
  });

  it("surfaces a failed integrity check on every view: terminal, --raw (stderr), --html (banner)", () => {
    const file = join(tmp, "nodes", "readme.md");
    writeFileSync(file, readFileSync(file, "utf-8").replace("Hello body", "Tampered body"), "utf-8");
    const warning = /⚠ Integrity check failed/;

    expect(runCtx(tmp, ["read", "nodes/readme"])).toMatch(warning);

    // --raw: stdout is still exactly the stored bytes; the warning is on stderr.
    const raw = runCtxResult(tmp, ["read", "nodes/readme", "--raw"]);
    expect(raw.status).toBe(0);
    expect(raw.stdout.trimEnd()).toBe(readFileSync(file, "utf-8").trimEnd());
    expect(raw.stderr).toMatch(warning);

    const out = join(tmp, "readme.html");
    runCtx(tmp, ["read", "nodes/readme", "--html", "--out", out]);
    const html = readFileSync(out, "utf-8");
    expect(html).toMatch(/<!-- integrity: failed \(body_drift\) -->/);
    expect(html).toMatch(/role="alert"[^>]*>⚠ Integrity check failed/);
  });

  it("an intact document prints no integrity warning on any view", () => {
    expect(runCtx(tmp, ["read", "nodes/readme"])).not.toMatch(/Integrity check failed/);
    expect(runCtxResult(tmp, ["read", "nodes/readme", "--raw"]).stderr).not.toMatch(
      /Integrity check failed/,
    );
  });

  it("accepts a path with a trailing .md extension", () => {
    const out = runCtx(tmp, ["read", "nodes/readme.md", "--raw"]);
    expect(out).toMatch(/title:\s*Read Me/);
  });

  it("reads and publishes a doc back by the same bare slug it was created with", () => {
    // Regression: `add` normalizes a bare slug into nodes/, so every other
    // command must normalize identically or the doc is unreachable by slug.
    runCtx(tmp, ["add", "qaish", "--title", "Qaish", "--body", "Bare slug body"]);
    // read by bare slug resolves (would throw DOCUMENT_NOT_FOUND pre-fix).
    const out = runCtx(tmp, ["read", "qaish"]);
    expect(out).toMatch(/Qaish/);
    expect(out).toMatch(/Bare slug body/);
    // publish by bare slug resolves too (does not error out).
    expect(() => runCtx(tmp, ["publish", "qaish"])).not.toThrow();
  });
});

describe("[regression] ctx read/history/update in an Obsidian (flat) vault", () => {
  beforeEach(() => {
    execFileSync("node", [distPath, "init", "--name", "regression-vault", "--layout", "obsidian"], {
      cwd: tmp,
      env: ENV,
      stdio: "ignore",
    });
    reviewOff(tmp);
    writeFileSync(join(tmp, "my-node.md"), "---\ntitle: My Node\n---\n\nFlat body\n", "utf-8");
    runCtx(tmp, ["index"]);
  });

  it("opens a root-level node by id, file name and URI — never re-rooted under nodes/", () => {
    // Regression (CU-wdqcq046wd): read prefixed every bare id with nodes/, so
    // every node in a flat vault was DOCUMENT_NOT_FOUND: nodes/<id>.
    for (const ref of ["my-node", "my-node.md", "contextnest://my-node"]) {
      const out = runCtx(tmp, ["read", ref]);
      expect(out).toMatch(/My Node/);
      expect(out).toMatch(/Flat body/);
    }
  });

  it("history and update reach the same root-level node", () => {
    runCtx(tmp, ["update", "my-node", "--body", "Edited body"]);
    expect(readFileSync(join(tmp, "my-node.md"), "utf-8")).toMatch(/Edited body/);
    expect(existsSync(join(tmp, "nodes"))).toBe(false);
    expect(runCtx(tmp, ["history", "my-node"])).toMatch(/my-node/);
  });

  it("delete removes the root-level node it names", () => {
    runCtx(tmp, ["delete", "my-node", "--yes"]);
    expect(existsSync(join(tmp, "my-node.md"))).toBe(false);
  });

  it("forget erases the root-level node it names, and the prompt names it", () => {
    runCtx(tmp, ["publish", "my-node", "--yes"]);
    expect(runCtx(tmp, ["forget", "my-node", "--reason", "user_request", "--yes"])).toMatch(/Forgot my-node/);
  });

  it("publish reaches the root-level node", () => {
    expect(runCtx(tmp, ["publish", "my-node", "--yes"])).toMatch(/Published my-node/);
  });

  it("an id that climbs out of the vault is still refused, and nothing outside is touched", () => {
    // normalizeDocumentId was not the traversal guard: the engine refuses it.
    const outside = join(tmp, "..", `cn-outside-${process.pid}.md`);
    writeFileSync(outside, "---\ntitle: Outside\n---\n\nkeep\n", "utf-8");
    try {
      const res = runCtxResult(tmp, ["delete", `../${basename(outside, ".md")}`, "--yes"]);
      expect(res.status).not.toBe(0);
      expect(existsSync(outside)).toBe(true);
    } finally {
      rmSync(outside, { force: true });
    }
  });
});

describe("[regression] bare id in a structured vault holding both <id>.md and nodes/<id>.md", () => {
  beforeEach(() => initVault(tmp));

  it("resolves to the root-level document, as MCP context_* clients already do", () => {
    runCtx(tmp, ["add", "nodes/twin", "--title", "Nested Twin", "--body", "nested"]);
    writeFileSync(join(tmp, "twin.md"), "---\ntitle: Root Twin\n---\n\nroot\n", "utf-8");
    runCtx(tmp, ["index"]);
    expect(runCtx(tmp, ["read", "twin"])).toMatch(/Root Twin/);
    expect(runCtx(tmp, ["read", "nodes/twin"])).toMatch(/Nested Twin/);
  });

  it("delete names the file it resolved before removing it, and leaves the other", () => {
    runCtx(tmp, ["add", "nodes/twin", "--title", "Nested Twin", "--body", "nested"]);
    writeFileSync(join(tmp, "twin.md"), "---\ntitle: Root Twin\n---\n\nroot\n", "utf-8");
    runCtx(tmp, ["index"]);
    // Resolved before the prompt: the id it names is the one deleted.
    const res = runCtxResult(tmp, ["delete", "twin", "--yes"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/Deleted twin \(Root Twin\)/);
    expect(existsSync(join(tmp, "twin.md"))).toBe(false);
    expect(existsSync(join(tmp, "nodes", "twin.md"))).toBe(true);
  });
});

// ─── list ────────────────────────────────────────────────────────────────────

describe("[regression] ctx list", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/doc-a", "--title", "Doc A", "--tags", "alpha"]);
    runCtx(tmp, ["add", "nodes/skill-b", "--title", "Skill B", "--type", "skill"]);
  });

  it("--json lists all non-rejected documents", () => {
    const parsed = JSON.parse(runCtx(tmp, ["list", "--json"]));
    const ids = parsed.map((d: { id: string }) => d.id);
    expect(ids).toContain("nodes/doc-a");
    expect(ids).toContain("nodes/skill-b");
  });

  it("--type filters by node type", () => {
    const parsed = JSON.parse(runCtx(tmp, ["list", "--type", "skill", "--json"]));
    const ids = parsed.map((d: { id: string }) => d.id);
    expect(ids).toEqual(["nodes/skill-b"]);
  });

  it("--tag filters by tag (with or without the # prefix)", () => {
    const parsed = JSON.parse(runCtx(tmp, ["list", "--tag", "alpha", "--json"]));
    const ids = parsed.map((d: { id: string }) => d.id);
    expect(ids).toEqual(["nodes/doc-a"]);
  });

  it("prints (untitled) rather than undefined for a document with no title [CU-wdqcq01c61]", () => {
    // A hand-written (or badly imported) node that never got a title. Listing
    // must still name it usefully instead of leaking `undefined`.
    writeFileSync(
      join(tmp, "nodes", "no-title.md"),
      "---\ntype: document\n---\n\nNo title here.\n",
      "utf-8",
    );
    const out = runCtx(tmp, ["list"]);
    expect(out).toContain("nodes/no-title");
    expect(out).toContain("(untitled)");
    expect(out).not.toContain("undefined");
  });
});

// ─── query ───────────────────────────────────────────────────────────────────

describe("[regression] ctx query", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/q-doc", "--title", "Query Doc"]);
  });

  it("--json returns a graph-mode result envelope", () => {
    const parsed = JSON.parse(runCtx(tmp, ["query", "type:document", "--json"]));
    expect(parsed.mode).toBe("graph");
    expect(Array.isArray(parsed.documents)).toBe(true);
    const ids = parsed.documents.map((d: { id: string }) => d.id);
    expect(ids).toContain("nodes/q-doc");
    expect(typeof parsed.hopsUsed).toBe("number");
    expect(typeof parsed.nodesTraversed).toBe("number");
  });
});

// ─── resolve ─────────────────────────────────────────────────────────────────

describe("[regression] ctx resolve", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/r-doc", "--title", "Resolve Doc"]);
  });

  it("--json returns the matched documents for a selector", () => {
    const parsed = JSON.parse(runCtx(tmp, ["resolve", "type:document", "--json"]));
    const ids = parsed.map((d: { id: string }) => d.id);
    expect(ids).toContain("nodes/r-doc");
    const match = parsed.find((d: { id: string }) => d.id === "nodes/r-doc");
    expect(match.status).toBe("published");
  });

  it("reports no matches for a selector that hits nothing", () => {
    const out = runCtx(tmp, ["resolve", "#nonexistent-tag"]);
    expect(out).toMatch(/No documents matched/);
  });
});

// ─── search ──────────────────────────────────────────────────────────────────

describe("[regression] ctx search", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/searchable", "--title", "Findable Title"]);
  });

  it("--json returns full-text matches", () => {
    const parsed = JSON.parse(runCtx(tmp, ["search", "Findable", "--json"]));
    const ids = parsed.map((d: { id: string }) => d.id);
    expect(ids).toContain("nodes/searchable");
  });

  it("finds a bare-slug node now that add stores it under nodes/", () => {
    runCtx(tmp, ["add", "qaish", "--title", "Qaish Bareslug"]);
    const parsed = JSON.parse(runCtx(tmp, ["search", "Bareslug", "--json"]));
    const ids = parsed.map((d: { id: string }) => d.id);
    expect(ids).toContain("nodes/qaish");
  });

  it("finds a root-level file added without `ctx add` (live discovery)", () => {
    // A file dropped at the vault root by hand — no `ctx add`, no re-index.
    writeFileSync(
      join(tmp, "stray.md"),
      [
        "---",
        "title: Stray Root Doc",
        "type: document",
        "status: published",
        "version: 1",
        "---",
        "",
        "# Stray Root Doc",
        "",
        "Findable even at the root.",
        "",
      ].join("\n"),
    );
    const parsed = JSON.parse(runCtx(tmp, ["search", "Stray", "--json"]));
    const ids = parsed.map((d: { id: string }) => d.id);
    expect(ids).toContain("stray");
  });
});

// CU-wdqcq01c5w: hits used to come back in id order (the evaluator dropped
// MiniSearch's score) and every hit printed, so a 673-doc vault answered
// "strategy roadmap 2026" with 607 alphabetical novel chapters.
describe("[regression] ctx search ranking and --limit", () => {
  /** Drop a document straight onto disk — discovery is live, no re-index. */
  function writeDoc(id: string, body: string, status = "published"): void {
    mkdirSync(join(tmp, dirname(id)), { recursive: true });
    writeFileSync(
      join(tmp, `${id}.md`),
      [
        "---",
        `title: ${id.split("/").pop()}`,
        "type: document",
        `status: ${status}`,
        "version: 1",
        "---",
        "",
        body,
        "",
      ].join("\n"),
    );
  }

  /** Result lines of the human listing: "  <id>: <title>". */
  function listedIds(out: string): string[] {
    return out
      .split("\n")
      .map((l) => l.match(/^\s+(nodes\/\S+):/)?.[1])
      .filter((x): x is string => Boolean(x));
  }

  beforeEach(() => {
    initVault(tmp);
  });

  it("ranks the all-terms match above the single-term match, with numeric scores", () => {
    // Ids sort the wrong way round on purpose: a-partial < m-other < z-full.
    writeDoc("nodes/z-full", "alpha beta gamma");
    writeDoc("nodes/a-partial", "alpha");
    writeDoc("nodes/m-other", "zzz");
    const parsed = JSON.parse(runCtx(tmp, ["search", "alpha beta gamma", "--json"]));
    expect(parsed.map((d: { id: string }) => d.id)).toEqual([
      "nodes/z-full",
      "nodes/a-partial",
    ]);
    expect(typeof parsed[0].score).toBe("number");
    expect(typeof parsed[1].score).toBe("number");
    expect(parsed[0].score).toBeGreaterThan(parsed[1].score);
  });

  it("does not return a draft that matches the term (published-only)", () => {
    writeDoc("nodes/z-full", "alpha beta gamma");
    writeDoc("nodes/b-draft", "alpha beta gamma", "draft");
    const parsed = JSON.parse(runCtx(tmp, ["search", "alpha", "--json"]));
    const ids = parsed.map((d: { id: string }) => d.id);
    expect(ids).toContain("nodes/z-full");
    expect(ids).not.toContain("nodes/b-draft");
  });

  describe("with 25 matching documents", () => {
    beforeEach(() => {
      for (let i = 1; i <= 25; i++) {
        writeDoc(`nodes/needle-${String(i).padStart(2, "0")}`, `needle number ${i}`);
      }
    });

    it("prints 10 by default and a footer naming the remainder", () => {
      const out = runCtx(tmp, ["search", "needle"]);
      expect(listedIds(out)).toHaveLength(10);
      expect(out).toMatch(/15 more/);
      expect(out).toMatch(/--limit/);
    });

    it("--limit 0 prints every hit and no footer", () => {
      const out = runCtx(tmp, ["search", "needle", "--limit", "0"]);
      expect(listedIds(out)).toHaveLength(25);
      expect(out).not.toMatch(/more/);
    });

    it("--json keeps stdout a clean array and puts the footer on stderr", () => {
      // The footer must never land in stdout: `ctx search --json | jq` has to
      // keep parsing when the list was cut.
      const res = runCtxResult(tmp, ["search", "needle", "--json"]);
      expect(res.status).toBe(0);
      expect(JSON.parse(res.stdout)).toHaveLength(10);
      expect(res.stdout).not.toMatch(/more/);
      expect(res.stderr).toMatch(/15 more/);
    });

    it("--limit 3 prints exactly 3 (regression)", () => {
      const out = runCtx(tmp, ["search", "needle", "--limit", "3"]);
      expect(listedIds(out)).toHaveLength(3);
      expect(out).toMatch(/22 more/);
    });
  });

  it.each(["-5", "abc", "2.5"])(
    "rejects --limit %s with a clear message and exit 1",
    (bad) => {
      // Commander hands "-5" over as the value, so without a guard a negative
      // limit silently meant "everything".
      const res = runCtxResult(tmp, ["search", "needle", "--limit", bad]);
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/--limit must be 0 or a positive integer/);
    },
  );
});

// Retrieval modes (nodes/dev/spec-retrieval-modes): `ctx embed` + `ctx search
// --mode`, end to end through the built CLI, against an in-process
// OpenAI-compatible embeddings server — no network leaves the test.
describe("[regression] ctx embed + ctx search --mode", () => {
  const CONCEPTS = [
    ["angry", "upset", "furious", "complaint"],
    ["customer", "client", "buyer", "buyers"],
    ["refund", "reimbursement", "money"],
  ];
  const vec = (t: string) => {
    const w = t.toLowerCase().split(/[^a-z]+/);
    return [...CONCEPTS.map((c) => w.filter((x) => c.includes(x)).length), 0.01];
  };
  let server: Server;
  let seen: string[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw);
        seen.push(...body.input);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: body.input.map((t: string, index: number) => ({ index, embedding: vec(t) })) }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  beforeEach(() => {
    seen = [];
    initVault(tmp);
    const port = (server.address() as AddressInfo).port;
    appendFileSync(
      join(tmp, ".context", "config.yaml"),
      `\nsearch:\n  embeddings:\n    provider: openai\n    model: stub-embed\n    base_url: http://127.0.0.1:${port}/v1\n`,
    );
    runCtx(tmp, ["add", "nodes/escalation", "--title", "Escalation policy", "--body", "When a client is furious, log a complaint."]);
    runCtx(tmp, ["add", "nodes/refunds", "--title", "Refunds", "--body", "Reimbursement goes back within 5 days."]);
  });

  it("ctx embed indexes published documents and is incremental", async () => {
    const first = JSON.parse(await runCtxAsync(tmp, ["embed", "--json"]));
    expect(first).toMatchObject({ embedded: 2, total: 2, pruned: 0 });
    expect(existsSync(join(tmp, ".context", "embeddings", ".gitignore"))).toBe(true);
    const again = JSON.parse(await runCtxAsync(tmp, ["embed", "--json"]));
    expect(again).toMatchObject({ embedded: 0, reused: 2 });
  });

  it("--mode semantic finds a paraphrase lexical search misses; --json keeps per-hit scores", async () => {
    await runCtxAsync(tmp, ["embed", "--json"]);
    const lexical = JSON.parse(await runCtxAsync(tmp, ["search", "upset buyers", "--json"]));
    expect(lexical).toEqual([]);
    const semantic = JSON.parse(await runCtxAsync(tmp, ["search", "upset buyers", "--mode", "semantic", "--json"]));
    expect(semantic[0].id).toBe("nodes/escalation");
    expect(typeof semantic[0].scores.semantic).toBe("number");
    const hybrid = JSON.parse(await runCtxAsync(tmp, ["search", "refunds", "--mode", "hybrid", "--json"]));
    expect(hybrid[0].id).toBe("nodes/refunds");
    expect(typeof hybrid[0].scores.rrf).toBe("number");
  });

  it("rejects an unknown --mode", () => {
    const res = runCtxResult(tmp, ["search", "x", "--mode", "vibes"]);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/--mode must be one of: lexical, semantic, hybrid/);
  });
});

// ─── update ──────────────────────────────────────────────────────────────────

describe("[regression] ctx update", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/mutable", "--title", "Original"]);
  });

  it("a content edit auto-publishes and bumps the version", () => {
    const out = runCtx(tmp, ["update", "nodes/mutable", "--body", "Revised body"]);
    expect(out).toMatch(/Updated and published nodes\/mutable/);
    // add landed at v1; a content update cuts v2.
    expect(out).toMatch(/Version: 2/);

    const onDisk = readFileSync(join(tmp, "nodes", "mutable.md"), "utf-8");
    expect(onDisk).toMatch(/Revised body/);
  });

  it("--body-file - takes the body from stdin, and read --body round-trips it unchanged", () => {
    const body = 'Line with "quotes", $HOME and `ticks`\r\n\nSecond paragraph';
    const pipe = (args: string[], input?: string) =>
      execFileSync("node", [distPath, ...args], { cwd: tmp, env: ENV, encoding: "utf-8", input });
    pipe(["update", "nodes/mutable", "--body-file", "-"], `${body}\n`);
    const first = pipe(["read", "nodes/mutable", "--body"]);
    expect(first).toContain('"quotes", $HOME and `ticks`');
    expect(first).toContain("Second paragraph");
    // Two read → update cycles must not grow or alter the body.
    pipe(["update", "nodes/mutable", "--body-file", "-"], first);
    pipe(["update", "nodes/mutable", "--body-file", "-"], pipe(["read", "nodes/mutable", "--body"]));
    expect(pipe(["read", "nodes/mutable", "--body"])).toBe(first);
  });

  it("refuses an empty body unless --force, and --body with --body-file", () => {
    const run = (args: string[], input?: string) =>
      spawnSync("node", [distPath, ...args], { cwd: tmp, env: ENV, encoding: "utf-8", input });
    for (const r of [
      run(["update", "nodes/mutable", "--body", ""]),
      run(["update", "nodes/mutable", "--body-file", "-"], "\n"),
    ]) {
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/empty one/);
    }
    expect(run(["update", "nodes/mutable", "--body", "x", "--body-file", "-"], "y").stderr).toMatch(/not both/);
    expect(run(["update", "nodes/mutable", "--body", "", "--force"]).status).toBe(0);
  });

  it("a title change is persisted to the frontmatter", () => {
    runCtx(tmp, ["update", "nodes/mutable", "--title", "Renamed"]);
    const onDisk = readFileSync(join(tmp, "nodes", "mutable.md"), "utf-8");
    expect(onDisk).toMatch(/title:\s*Renamed/);
  });

  it("a lifecycle-only status change does not cut a new version", () => {
    const out = runCtx(tmp, ["update", "nodes/mutable", "--status", "draft"]);
    expect(out).toMatch(/No new version cut/);
    const onDisk = readFileSync(join(tmp, "nodes", "mutable.md"), "utf-8");
    expect(onDisk).toMatch(/status:\s*draft/);
  });

  it("normalizes space-separated tags on update into discrete queryable tags", () => {
    runCtx(tmp, ["update", "nodes/mutable", "--tags", "#foo #bar"]);
    const onDisk = readFileSync(join(tmp, "nodes", "mutable.md"), "utf-8");
    expect(onDisk).toMatch(/#foo/);
    expect(onDisk).toMatch(/#bar/);
    expect(onDisk).not.toMatch(/#foo #bar/);

    const matched = JSON.parse(runCtx(tmp, ["resolve", "#foo", "--json"])).map(
      (d: { id: string }) => d.id,
    );
    expect(matched).toContain("nodes/mutable");
  });
});

// ─── publish / history / reconstruct ──────────────────────────────────────────

describe("[regression] ctx publish, history & reconstruct", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/release", "--title", "Release Doc"]);
  });

  it("publish bumps the version, advances the checkpoint, and reports a chain hash", () => {
    const out = runCtx(tmp, ["publish", "nodes/release", "-m", "second cut"]);
    expect(out).toMatch(/Published nodes\/release/);
    expect(out).toMatch(/Version: 2/);
    expect(out).toMatch(/Chain hash: sha256:/);
  });

  it("history --json records published versions with chain hashes", () => {
    runCtx(tmp, ["publish", "nodes/release", "-m", "cut"]);
    const history = JSON.parse(runCtx(tmp, ["history", "nodes/release", "--json"]));
    const versions = history.versions.map((v: { version: number }) => v.version);
    expect(versions).toContain(1);
    expect(versions).toContain(2);
    for (const v of history.versions) {
      expect(v.chain_hash).toMatch(/^sha256:/);
    }
  });

  it("reconstruct returns the serialized content for a known version", () => {
    // beforeEach leaves the doc at v1, so v2 has to be cut here. This asked for
    // v2 without publishing and passed anyway: reconstruct fell back to the
    // nearest keyframe and handed back v1, which carries the same title.
    runCtx(tmp, ["publish", "nodes/release", "-m", "cut"]);
    const content = runCtx(tmp, ["reconstruct", "nodes/release", "2"]);
    expect(content).toMatch(/title:\s*Release Doc/);
    // Assert the VERSION, not just the title — that is what tells v2 from v1.
    expect(content).toMatch(/version:\s*2/);
  });

  /** Highest checkpoint number currently sealed in the vault. */
  const latestCheckpoint = (): number =>
    JSON.parse(runCtx(tmp, ["checkpoint", "list", "--json", "-n", "1"]))[0].checkpoint;

  it("publish --all publishes every draft in one batch, under ONE checkpoint", () => {
    // Drafts written straight to disk, as a folder import leaves them —
    // `ctx add` publishes on create, so it cannot produce this state.
    for (const slug of ["draft-a", "draft-b", "draft-c"]) {
      writeFileSync(
        join(tmp, "nodes", `${slug}.md`),
        `---\ntitle: ${slug}\ntype: document\nstatus: draft\nversion: 1\n---\n\nbody\n`,
      );
    }
    const before = latestCheckpoint();

    const out = runCtx(tmp, ["publish", "--all"]);
    expect(out).toMatch(/Published 3 document\(s\)/);

    // One checkpoint for the whole batch — a publish-per-doc loop adds three.
    expect(latestCheckpoint() - before).toBe(1);
    expect(runCtx(tmp, ["read", "nodes/draft-b"])).toMatch(/status:\s*published/);
  });

  it("publish --all is a no-op when nothing is unpublished", () => {
    expect(runCtx(tmp, ["publish", "--all"])).toMatch(/Nothing to publish/);
  });

  it("publish rejects a path and --all together", () => {
    const { status, stderr } = runCtxResult(tmp, ["publish", "nodes/release", "--all"]);
    expect(status).not.toBe(0);
    expect(stderr).toMatch(/Pass a path or --all, not both/);
  });
});

// ─── delete ──────────────────────────────────────────────────────────────────

describe("[regression] ctx delete", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/disposable", "--title", "Disposable"]);
  });

  it("removes the document and its version history", () => {
    expect(existsSync(join(tmp, "nodes", "disposable.md"))).toBe(true);

    const out = runCtx(tmp, ["delete", "nodes/disposable", "--yes"]);
    expect(out).toMatch(/Deleted nodes\/disposable/);

    expect(existsSync(join(tmp, "nodes", "disposable.md"))).toBe(false);
    expect(existsSync(join(tmp, "nodes", ".versions", "disposable"))).toBe(false);
  });

  it("names the documents left linking to it, and still deletes", () => {
    writeFileSync(join(tmp, "nodes", "a.md"), "---\ntitle: A\ntype: document\n---\n\n[[Disposable]]\n", "utf-8");
    writeFileSync(join(tmp, "nodes", "c.md"), "---\ntitle: C\ntype: document\n---\n\n[[nodes/disposable]]\n", "utf-8");
    const out = runCtx(tmp, ["delete", "nodes/disposable", "--yes"]);
    expect(out).toMatch(/2 documents link here/);
    expect(out).toContain("nodes/a");
    expect(out).toContain("nodes/c");
    expect(existsSync(join(tmp, "nodes", "disposable.md"))).toBe(false);
  });

  it("warns about nothing when no document links to it", () => {
    expect(runCtx(tmp, ["delete", "nodes/disposable", "--yes"])).not.toMatch(/link here/);
  });
});

// ─── forget protocol (spec §6.3) ─────────────────────────────────────────────

describe("[regression] ctx forget", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/jane", "--title", "Jane", "--body", "Jane's record says GUAVA-ALPHA at intake."]);
    runCtx(tmp, ["update", "nodes/jane", "--body", "Jane's record says GUAVA-BETA after review."]);
    runCtx(tmp, ["update", "nodes/jane", "--body", "Jane's record, current revision."]);
  });

  const grepVault = (needle: string): string[] => {
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (readFileSync(p, "utf-8").includes(needle)) hits.push(p);
      }
    };
    walk(tmp);
    return hits;
  };

  it("refuses without --yes and without a closed reason code", () => {
    expect(runCtxResult(tmp, ["forget", "nodes/jane", "--reason", "user_request"]).status).toBe(1);
    const bad = runCtxResult(tmp, ["forget", "nodes/jane", "--reason", "she asked", "--yes"]);
    expect(bad.status).not.toBe(0);
    expect(grepVault("GUAVA-ALPHA")).not.toEqual([]);
  });

  it("node forget erases the content, leaves a stub, and verify still passes", () => {
    const out = runCtx(tmp, [
      "forget", "nodes/jane", "--reason", "user_request", "--requested-by", "jane@example.com", "--yes",
    ]);
    expect(out).toMatch(/Forgot nodes\/jane/);
    expect(grepVault("GUAVA")).toEqual([]);
    expect(runCtx(tmp, ["read", "nodes/jane"])).toMatch(/forgotten/);
    expect(runCtxResult(tmp, ["verify"]).status).toBe(0);
    expect(runCtxResult(tmp, ["reconstruct", "nodes/jane", "1"]).status).not.toBe(0);

    const log = JSON.parse(runCtx(tmp, ["forget-log", "nodes/jane", "--json"]));
    expect(log.events).toHaveLength(1);
    expect(log.events[0]).toMatchObject({ scope: "node", reason_code: "user_request", requested_by: "jane@example.com" });

    const history = JSON.parse(runCtx(tmp, ["history", "nodes/jane", "--json"]));
    expect(history.versions.filter((v: { tombstone?: boolean }) => v.tombstone)).toHaveLength(3);

    // Not in default listings; listed on request.
    expect(runCtx(tmp, ["list", "--json"])).not.toContain("nodes/jane");
    expect(runCtx(tmp, ["list", "--status", "forgotten", "--json"])).toContain("nodes/jane");
    // Cannot be edited back into existence.
    expect(runCtxResult(tmp, ["update", "nodes/jane", "--body", "again"]).status).not.toBe(0);
  });

  it("delete is logged but the path stays reusable; --purge logs nothing", () => {
    runCtx(tmp, ["delete", "nodes/jane", "--yes"]);
    expect(existsSync(join(tmp, "nodes", "jane.md"))).toBe(false);
    expect(JSON.parse(runCtx(tmp, ["forget-log", "--json"])).events[0]).toMatchObject({ mode: "delete" });
    runCtx(tmp, ["add", "nodes/jane", "--title", "Jane", "--body", "a brand new body"]);

    runCtx(tmp, ["add", "nodes/scratch", "--title", "Scratch", "--body", "scratch pad body text"]);
    runCtx(tmp, ["delete", "nodes/scratch", "--purge", "--yes"]);
    expect(JSON.parse(runCtx(tmp, ["forget-log", "--json"])).events).toHaveLength(1);
    runCtx(tmp, ["add", "nodes/scratch", "--title", "Scratch", "--body", "scratch pad body text"]);
    expect(runCtxResult(tmp, ["verify"]).status).toBe(0);
  });
});

// ─── verify (integrity) ───────────────────────────────────────────────────────

describe("[regression] ctx verify", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/sealed", "--title", "Sealed"]);
  });

  it("passes on an untampered vault and exits 0", () => {
    const res = runCtxResult(tmp, ["verify"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/All integrity checks passed/);
  });

  it("detects a tampered keyframe and exits non-zero", () => {
    appendFileSync(
      join(tmp, "nodes", ".versions", "sealed", "v1.md"),
      "\ntampered content\n",
    );
    const res = runCtxResult(tmp, ["verify"]);
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/content_hash_mismatch/);
    expect(res.stdout).toMatch(/integrity error/);
  });

  // r24 B1: the crawl now skips a document it cannot read, and ctx verify's
  // own crawl did not report the skip — so a vault whose documents could not
  // be read verified green. It names each one, and fails.
  it("names a document whose frontmatter does not parse, and exits non-zero", () => {
    const file = join(tmp, "nodes", "sealed.md");
    writeFileSync(file, readFileSync(file, "utf-8").replace(/^title: .*$/m, "title: [Sealed"));
    const res = runCtxResult(tmp, ["verify", "--json"]);
    expect(res.status).toBe(1);
    expect(JSON.parse(res.stdout).errors).toContainEqual(expect.objectContaining({ type: "unreadable_document", document: "nodes/sealed" }));
  });
});

// ─── validate ─────────────────────────────────────────────────────────────────

describe("[regression] ctx validate", () => {
  beforeEach(() => initVault(tmp));

  it("passes a well-formed document", () => {
    runCtx(tmp, ["add", "nodes/clean", "--title", "Clean Doc"]);
    const res = runCtxResult(tmp, ["validate", "nodes/clean"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/✓ nodes\/clean/);
  });

  it("flags a document missing a required field and exits non-zero", () => {
    writeFileSync(
      join(tmp, "nodes", "broken.md"),
      "---\ntype: document\n---\n\nNo title here.\n",
      "utf-8",
    );
    const res = runCtxResult(tmp, ["validate", "nodes/broken", "--json"]);
    expect(res.status).toBe(1);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.valid).toBe(false);
    expect(parsed.errors[0].errors[0].field).toBe("title");
  });

  it("flags a pack whose query won't parse, with the operator hint", () => {
    runCtx(tmp, ["add", "nodes/clean", "--title", "Clean Doc"]);
    mkdirSync(join(tmp, "packs"), { recursive: true });
    writeFileSync(
      join(tmp, "packs", "bad.yml"),
      "id: bad\nlabel: Bad\nquery: \"#a OR #b\"\n",
      "utf-8",
    );
    const res = runCtxResult(tmp, ["validate"]);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("✗ pack:bad");
    expect(res.stdout).toContain('spell OR as "|"');
  });

  it("reports a pack file that is not valid YAML or not a valid pack, and reads .yaml packs", () => {
    mkdirSync(join(tmp, "packs"), { recursive: true });
    writeFileSync(join(tmp, "packs", "broken.yml"), "id: [broken\n", "utf-8");
    writeFileSync(join(tmp, "packs", "nolabel.yml"), "id: nolabel\nquery: \"#a\"\n", "utf-8");
    writeFileSync(join(tmp, "packs", "ext.yaml"), "id: ext\nlabel: Ext\nquery: \"#a OR #b\"\n", "utf-8");
    const res = runCtxResult(tmp, ["validate"]);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("✗ packs/broken.yml");
    expect(res.stdout).toContain("invalid YAML");
    expect(res.stdout).toContain("✗ packs/nolabel.yml");
    expect(res.stdout).toContain("label");
    expect(res.stdout).toContain("✗ pack:ext");
  });

  it("passes a vault whose packs are all valid", () => {
    mkdirSync(join(tmp, "packs"), { recursive: true });
    writeFileSync(join(tmp, "packs", "ok.yml"), "id: ok\nlabel: Ok\nquery: \"#a | #b\"\n", "utf-8");
    const res = runCtxResult(tmp, ["validate"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/and [1-9]\d* packs valid/);
  });

  it("lists dangling references as warnings without failing", () => {
    writeFileSync(join(tmp, "nodes", "a.md"), "---\ntitle: A\ntype: document\n---\n\n[[Gone]]\n", "utf-8");
    const res = runCtxResult(tmp, ["validate"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/nodes\/a:6.*Gone/);

    const json = JSON.parse(runCtxResult(tmp, ["validate", "--json"]).stdout);
    expect(json.valid).toBe(true);
    expect(json.dangling).toContainEqual({ from: "nodes/a", target: "Gone", line: 6 });
  });

  it("reports no dangling references in a vault without any", () => {
    runCtx(tmp, ["add", "nodes/clean", "--title", "Clean Doc"]);
    const res = runCtxResult(tmp, ["validate"]);
    expect(res.status).toBe(0);
    expect(res.stdout).not.toMatch(/dangling/i);
  });
});

// ─── index ────────────────────────────────────────────────────────────────────

describe("[regression] ctx index", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/indexed", "--title", "Indexed"]);
  });

  it("regenerates context.yaml and a per-folder INDEX.md", () => {
    const out = runCtx(tmp, ["index"]);
    expect(out).toMatch(/Generated context\.yaml/);
    expect(existsSync(join(tmp, "context.yaml"))).toBe(true);
    expect(existsSync(join(tmp, "nodes", "INDEX.md"))).toBe(true);
  });

  // Writes keep context.yaml current from a manifest instead of a crawl, so a
  // file added by hand reaches the index through `ctx index` — and must stay
  // there through later writes, which carry the manifest the reindex wrote.
  it("with the manifest on: reconciles a hand-added document and keeps it through later writes", () => {
    ENV.CONTEXTNEST_MANIFEST = "on";
    try {
      runCtx(tmp, ["index"]); // builds the manifest
      expect(existsSync(join(tmp, ".context", "manifest", "manifest.json"))).toBe(true);
      writeFileSync(
        join(tmp, "nodes", "by-hand.md"),
        "---\ntitle: By Hand\ntype: document\nstatus: published\nversion: 1\n---\n\nAdded outside ctx.\n",
        "utf-8",
      );
      // verify names it (a warning, still a pass) until the reindex picks it up.
      const before = JSON.parse(runCtx(tmp, ["verify", "--json"]));
      expect(before.valid).toBe(true);
      expect(before.stale_index).toEqual(["nodes/by-hand"]);
      expect(runCtx(tmp, ["verify"])).toMatch(/changed outside ctx[\s\S]*nodes\/by-hand/);
      runCtx(tmp, ["index"]);
      expect(JSON.parse(runCtx(tmp, ["verify", "--json"])).stale_index).toBeUndefined();
      runCtx(tmp, ["update", "nodes/indexed", "--body", "Edited"]);
      expect(readFileSync(join(tmp, "context.yaml"), "utf-8")).toContain("nodes/by-hand");
    } finally {
      ENV.CONTEXTNEST_MANIFEST = "";
    }
  });

  it("with the manifest off (the default): no manifest files, and a hand-added file still reaches the index on the next write", () => {
    runCtx(tmp, ["index"]);
    writeFileSync(
      join(tmp, "nodes", "by-hand.md"),
      "---\ntitle: By Hand\ntype: document\nstatus: published\nversion: 1\n---\n\nAdded outside ctx.\n",
      "utf-8",
    );
    runCtx(tmp, ["update", "nodes/indexed", "--body", "Edited"]);
    expect(readFileSync(join(tmp, "context.yaml"), "utf-8")).toContain("nodes/by-hand");
    expect(existsSync(join(tmp, ".context", "manifest"))).toBe(false);
    expect(JSON.parse(runCtx(tmp, ["verify", "--json"])).stale_index).toBeUndefined();
  });

  // Parity with MCP read_index: assert the *content* of the generated index,
  // not just file existence. Catches regressions where index gen silently
  // drops published docs.
  it("context.yaml lists the published document id", () => {
    runCtx(tmp, ["index"]);
    const yaml = readFileSync(join(tmp, "context.yaml"), "utf-8");
    expect(yaml).toContain("nodes/indexed");
  });

  // [CU-wdqcq01c60] A vault authored with [[wikilinks]] used to index with
  // zero relationships, making --hops a no-op. Two docs, one wikilink: the
  // edge must land in context.yaml and the summary line must say where it
  // came from.
  it("turns a [[wikilink]] into a reference edge and reports it", () => {
    runCtx(tmp, [
      "add", "nodes/linker",
      "--title", "Linker",
      "--body", "Read [[Indexed]] and [[Nowhere To Be Found]].",
    ]);
    const out = runCtx(tmp, ["index"]);
    expect(out).toMatch(/1 relationship edges? \(1 from wikilinks, 1 unresolved\)/);
    const yaml = readFileSync(join(tmp, "context.yaml"), "utf-8");
    expect(yaml).toMatch(/from: nodes\/linker\s+to: nodes\/indexed\s+type: reference/);
  });
});

// ─── checkpoint ───────────────────────────────────────────────────────────────

describe("[regression] ctx checkpoint", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/cp-doc", "--title", "Checkpoint Doc"]);
  });

  it("list --json reports checkpoint metadata and hashes", () => {
    const parsed = JSON.parse(runCtx(tmp, ["checkpoint", "list", "--json"]));
    expect(parsed.length).toBeGreaterThanOrEqual(1);
    const first = parsed[0];
    expect(first.checkpoint).toBe(1);
    expect(first.checkpoint_hash).toMatch(/^sha256:/);
    expect(first.document_versions["nodes/cp-doc"]).toBeDefined();
  });

  it("rebuild reconstructs checkpoint history from per-document histories", () => {
    const out = runCtx(tmp, ["checkpoint", "rebuild", "--yes"]);
    expect(out).toMatch(/Rebuilt \d+ checkpoints/);
  });

  // Parity with MCP list_checkpoints "honors limit": every published mutation
  // cuts a checkpoint, so several adds give us enough history to slice. The
  // --limit (alias -n) flag must clamp the returned list.
  it("list --limit clamps the number of returned checkpoints", () => {
    runCtx(tmp, ["add", "nodes/cp-extra-1", "--title", "Extra 1"]);
    runCtx(tmp, ["add", "nodes/cp-extra-2", "--title", "Extra 2"]);
    const all = JSON.parse(runCtx(tmp, ["checkpoint", "list", "--json"]));
    expect(all.length).toBeGreaterThanOrEqual(3);

    const limited = JSON.parse(runCtx(tmp, ["checkpoint", "list", "--json", "--limit", "2"]));
    expect(limited).toHaveLength(2);
    // slice(-limit) returns the trailing checkpoints — assert ordering matches.
    expect(limited[limited.length - 1].checkpoint).toBe(all[all.length - 1].checkpoint);
  });
});

// ─── error handling ───────────────────────────────────────────────────────────

describe("[regression] error handling", () => {
  beforeEach(() => initVault(tmp));

  it("reading a non-existent document exits non-zero", () => {
    const res = runCtxResult(tmp, ["read", "nodes/does-not-exist"]);
    expect(res.status).not.toBe(0);
  });

  it("--version matches package.json", () => {
    const pkg = JSON.parse(
      readFileSync(join(here, "..", "..", "package.json"), "utf-8"),
    ) as { version: string };
    const out = runCtx(tmp, ["--version"]).trim();
    expect(out).toBe(pkg.version);
  });
});

// ─── selector operators ─────────────────────────────────────────────────────
// The atomic resolve/query tests above only exercise single-term selectors.
// These pin the composition operators (+ AND, | OR, - NOT) the query value
// proposition depends on, which were previously untested through the CLI.

describe("[regression] selector operators", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/auth", "--title", "Auth", "--tags", "security,api"]);
    runCtx(tmp, ["add", "nodes/billing", "--title", "Billing", "--tags", "payments"]);
  });

  const ids = (json: string): string[] =>
    JSON.parse(json).map((d: { id: string }) => d.id);

  it("| (OR) returns the union of both terms", () => {
    const matched = ids(runCtx(tmp, ["resolve", "#security | #payments", "--json"]));
    expect(matched).toContain("nodes/auth");
    expect(matched).toContain("nodes/billing");
  });

  it("- (NOT) excludes the negated term", () => {
    const matched = ids(runCtx(tmp, ["resolve", "type:document - #payments", "--json"]));
    expect(matched).toContain("nodes/auth");
    expect(matched).not.toContain("nodes/billing");
  });

  it("+ (AND) requires both terms", () => {
    const matched = ids(runCtx(tmp, ["resolve", "type:document + #security", "--json"]));
    expect(matched).toEqual(["nodes/auth"]);
  });

  // Regression: a `-` inside a URI path must not split the URI into URI + NOT
  // word. Pairs with the engine-level lexer test for the same fix.
  it("resolves a hyphenated URI selector end-to-end", () => {
    runCtx(tmp, ["add", "nodes/api-design", "--title", "API Design"]);
    const matched = ids(runCtx(tmp, ["resolve", "contextnest://nodes/api-design", "--json"]));
    expect(matched).toEqual(["nodes/api-design"]);
  });
});

// ─── query --full mode ──────────────────────────────────────────────────────

describe("[regression] ctx query --full", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/q-full", "--title", "Full Doc"]);
  });

  it("--full forces full-load mode in the result envelope", () => {
    const parsed = JSON.parse(runCtx(tmp, ["query", "type:document", "--full", "--json"]));
    expect(parsed.mode).toBe("full");
    const matched = parsed.documents.map((d: { id: string }) => d.id);
    expect(matched).toContain("nodes/q-full");
  });
});

// ─── query --include-drafts ─────────────────────────────────────────────────

describe("[regression] ctx query --include-drafts", () => {
  beforeEach(() => {
    initVault(tmp);
    // Published baseline.
    runCtx(tmp, ["add", "nodes/q-pub", "--title", "Published Doc"]);
    // Plant a raw draft on disk — bypasses the auto-publish that `ctx add` does.
    writeFileSync(
      join(tmp, "nodes", "q-draft.md"),
      `---\ntitle: "Draft Doc"\nstatus: draft\n---\n\nbody\n`,
      "utf-8",
    );
    runCtx(tmp, ["index"]);
  });

  it("hides drafts by default", () => {
    const parsed = JSON.parse(runCtx(tmp, ["query", "type:document", "--json"]));
    const ids = parsed.documents.map((d: { id: string }) => d.id);
    expect(ids).toContain("nodes/q-pub");
    expect(ids).not.toContain("nodes/q-draft");
  });

  it("--include-drafts surfaces draft documents alongside published", () => {
    const parsed = JSON.parse(
      runCtx(tmp, ["query", "type:document", "--include-drafts", "--json"]),
    );
    const ids = parsed.documents.map((d: { id: string }) => d.id);
    expect(ids).toContain("nodes/q-pub");
    expect(ids).toContain("nodes/q-draft");
  });
});

// ─── list --status filter ───────────────────────────────────────────────────

describe("[regression] ctx list --status", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/keep", "--title", "Keep"]);
    runCtx(tmp, ["add", "nodes/retired", "--title", "Retired"]);
    runCtx(tmp, ["update", "nodes/retired", "--status", "rejected"]);
  });

  const ids = (json: string): string[] =>
    JSON.parse(json).map((d: { id: string }) => d.id);

  it("hides rejected documents by default", () => {
    const matched = ids(runCtx(tmp, ["list", "--json"]));
    expect(matched).toContain("nodes/keep");
    expect(matched).not.toContain("nodes/retired");
  });

  it("--status rejected surfaces only the retired document", () => {
    const matched = ids(runCtx(tmp, ["list", "--status", "rejected", "--json"]));
    expect(matched).toContain("nodes/retired");
    expect(matched).not.toContain("nodes/keep");
  });
});

// ─── validate --json (valid path) ───────────────────────────────────────────

describe("[regression] ctx validate --json (valid)", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/ok", "--title", "OK"]);
  });

  it("reports valid:true with no errors for a clean vault", () => {
    const res = runCtxResult(tmp, ["validate", "--json"]);
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.valid).toBe(true);
    expect(parsed.errors).toEqual([]);
  });
});

// ─── pack operations ────────────────────────────────────────────────────────
// Packs are scaffolded by starter recipes, so this also covers that a starter
// init actually produces nodes + packs (previously only --list-starters was
// asserted).

describe("[regression] ctx pack", () => {
  beforeEach(() => initStarter(tmp, "developer"));

  // Every starter node shipped `type: context`, which is not in NODE_TYPES.
  // `init --starter` writes and publishes without validating, so the vault
  // looked fine until the user ran `ctx update` or `ctx validate` on a
  // scaffolded document. Nothing scaffolded may be born spec-invalid.
  it("init --starter produces a vault that validates clean", () => {
    const res = runCtxResult(tmp, ["validate", "--json"]);
    const report = JSON.parse(res.stdout);
    expect(report.errors).toEqual([]);
    expect(report.valid).toBe(true);
    expect(res.status).toBe(0);
  });

  it("a scaffolded document can be updated without a validation error", () => {
    const out = runCtx(tmp, [
      "update",
      "nodes/architecture/architecture-overview",
      "--tags",
      "architecture, overview",
      "--yes",
    ]);
    expect(out).toMatch(/Updated and published/);
  });

  it("init --starter scaffolds documents and at least one pack", () => {
    const docs = JSON.parse(runCtx(tmp, ["list", "--json"]));
    expect(docs.length).toBeGreaterThan(0);
    const packs = JSON.parse(runCtx(tmp, ["pack", "list", "--json"]));
    expect(packs.length).toBeGreaterThanOrEqual(1);
    expect(packs[0].id).toBeTruthy();
    expect(packs[0].label).toBeTruthy();
  });

  it("show renders a known pack's details", () => {
    const packs = JSON.parse(runCtx(tmp, ["pack", "list", "--json"]));
    const out = runCtx(tmp, ["pack", "show", packs[0].id]);
    expect(out).toContain(packs[0].label);
  });

  it("show exits non-zero for an unknown pack", () => {
    const res = runCtxResult(tmp, ["pack", "show", "no.such.pack"]);
    expect(res.status).toBe(1);
    expect(res.stdout + res.stderr).toMatch(/not found/);
  });
});

// ─── html rendering ─────────────────────────────────────────────────────────

describe("[regression] html rendering", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/page", "--title", "Page", "--body", "Hello world"]);
  });

  it("read --html --out writes a standalone HTML file", () => {
    const out = join(tmp, "page.html");
    const res = runCtx(tmp, ["read", "nodes/page", "--html", "--out", out]);
    expect(res).toMatch(/Written to/);
    expect(existsSync(out)).toBe(true);
    const html = readFileSync(out, "utf-8");
    expect(html).toMatch(/<!DOCTYPE html>/);
    expect(html).toContain("Page");
  });

  it("welcome --no-open regenerates .context/welcome.html without opening a browser", () => {
    const res = runCtx(tmp, ["welcome", "--no-open"]);
    expect(res).toMatch(/Generated welcome page/);
    expect(existsSync(join(tmp, ".context", "welcome.html"))).toBe(true);
    // The brand logo must be inlined by tsup's `dataurl` loader — only the built
    // CLI exercises that; vitest resolves the .png import through Vite instead.
    expect(readFileSync(join(tmp, ".context", "welcome.html"), "utf-8")).toContain(
      'src="data:image/png;base64,',
    );
  });
});

// ─── push ───────────────────────────────────────────────────────────────────
// Exercises the full publish request against an ephemeral mock engine — the
// command was previously untested anywhere.

describe("[regression] ctx push", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/pushable", "--title", "Pushable", "--tags", "engineering"]);
  });

  it("posts published documents and reports the server's count", async () => {
    const server = await startMockEngine((body) => ({
      published: body.documents.length,
      context_md_updated: Boolean(body.context_md),
      node_ids: body.documents.map((_: unknown, i: number) => `node-${i}`),
    }));
    try {
      const out = await runCtxAsync(tmp, [
        "push",
        "--server", server.url,
        "--nest", "nest-1",
        "--key", "cnst_testkey",
        "--yes",
      ]);
      expect(out).toMatch(/Pushed 1 document/);

      const body = server.lastBody() as { documents: Array<{ title: string; tags: string[] }> };
      expect(body.documents).toHaveLength(1);
      expect(body.documents[0].title).toBe("Pushable");
      expect(body.documents[0].tags).toContain("#engineering");
    } finally {
      await server.close();
    }
  });

  it("lists skipped and failed documents, and exits non-zero when any failed", async () => {
    const server = await startMockEngine(() => ({
      published: 0,
      context_md_updated: false,
      node_ids: [],
      skipped: ["Pushable"],
      failed: [{ title: "Broken", error: "invalid type" }],
    }));
    try {
      const res = await runCtxAsyncResult(tmp, [
        "push",
        "--server", server.url,
        "--nest", "nest-1",
        "--key", "cnst_testkey",
        "--yes",
      ]);
      expect(res.status).toBe(1);
      expect(res.stdout).toMatch(/Pushable \(already exists, not overwritten\)/);
      expect(res.stderr).toMatch(/Broken: invalid type/);
    } finally {
      await server.close();
    }
  });

  it("includes the folder for a folder-nested document, so a catalog-conformant nest can keep it out of the root", async () => {
    // "cli flattens every single write" (Misha, #engineering, 2026-09-18):
    // a document that lives under nodes/<folder>/<slug> locally must not be
    // pushed as bare title+content — the receiving nest has no way to place
    // it back under its folder without the folder segment riding along.
    runCtx(tmp, ["add", "nodes/subteam/nested-doc", "--title", "Nested Doc"]);
    const server = await startMockEngine((body) => ({
      published: body.documents.length,
      context_md_updated: Boolean(body.context_md),
      node_ids: body.documents.map((_: unknown, i: number) => `node-${i}`),
    }));
    try {
      await runCtxAsync(tmp, [
        "push",
        "--server", server.url,
        "--nest", "nest-1",
        "--key", "cnst_testkey",
        "--yes",
      ]);

      const body = server.lastBody() as {
        documents: Array<{ title: string; folder?: string }>;
      };
      const nested = body.documents.find((d) => d.title === "Nested Doc");
      expect(nested?.folder).toBe("subteam");
      // A root-level document must not gain a spurious folder.
      const root = body.documents.find((d) => d.title === "Pushable");
      expect(root?.folder).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("sends an agent's construct keys, schedule, model and description, and nothing extra for a plain document (PO-2043)", async () => {
    // AI Studio keeps agents and skills as nodes with Claude-Code frontmatter
    // (name, tools, …) plus reads/writes/drive. Before this, push sent only
    // title/content/type/tags/folder and the hosted copy lost every key.
    runCtx(tmp, ["add", "nodes/agents/clara", "-t", "agent", "--title", "Clara", "--body", "You are Clara."]);
    const file = join(tmp, "nodes", "agents", "clara.md");
    writeFileSync(
      file,
      readFileSync(file, "utf-8").replace(
        /^type: agent$/m,
        [
          "type: agent",
          "name: clara",
          "description: Chief of staff",
          "tools: [read_files, read_calendar]",
          "model: claude-sonnet-5-6",
          'schedule: "0 8 * * 1-5"',
          "reads: [me.md]",
          "writes: [me.md]",
          "drive: setup",
        ].join("\n"),
      ),
    );
    const server = await startMockEngine((body) => ({
      published: body.documents.length,
      context_md_updated: false,
      node_ids: [],
    }));
    try {
      await runCtxAsync(tmp, [
        "push", "--server", server.url, "--nest", "nest-1", "--key", "cnst_testkey", "--yes", "--include-drafts",
      ]);
      const body = server.lastBody() as { documents: Array<Record<string, unknown>> };
      const clara = body.documents.find((d) => d.title === "Clara")!;
      expect(clara.construct).toEqual({
        name: "clara",
        tools: ["read_files", "read_calendar"],
        reads: ["me.md"],
        writes: ["me.md"],
        drive: "setup",
      });
      expect(clara.model).toBe("claude-sonnet-5-6");
      expect(clara.schedule).toBe("0 8 * * 1-5");
      expect(clara.description).toBe("Chief of staff");
      const plain = body.documents.find((d) => d.title === "Pushable")!;
      expect(Object.keys(plain).sort()).toEqual(["content", "tags", "title", "type"]);
    } finally {
      await server.close();
    }
  });

  it("keeps metadata.construct on a hosted -> pull -> push round trip, and says which bad value it left out (PO-2043)", async () => {
    // A document pulled from a hosted nest carries the block under
    // metadata.construct (where the server stores it), not at the top.
    runCtx(tmp, ["add", "nodes/agents/planner", "-t", "agent", "--title", "Planner", "--body", "Plan."]);
    const file = join(tmp, "nodes", "agents", "planner.md");
    writeFileSync(
      file,
      readFileSync(file, "utf-8").replace(
        /^type: agent$/m,
        [
          "type: agent",
          "metadata:",
          "  schedule: 0 9 * * 1",
          "  model: claude-haiku-5-5",
          "  construct:",
          "    name: planner",
          "    tools:",
          "      - read_files",
          "    drive: organization",
          "    runs: 7",
        ].join("\n"),
      ),
    );
    const server = await startMockEngine((body) => ({
      published: body.documents.length,
      context_md_updated: false,
      node_ids: [],
    }));
    try {
      const res = await runCtxAsyncResult(tmp, [
        "push", "--server", server.url, "--nest", "nest-1", "--key", "cnst_testkey", "--yes", "--include-drafts",
      ]);
      const body = server.lastBody() as { documents: Array<Record<string, unknown>> };
      const planner = body.documents.find((d) => d.title === "Planner")!;
      expect(planner.construct).toEqual({ name: "planner", tools: ["read_files"], drive: "organization" });
      expect(planner.schedule).toBe("0 9 * * 1");
      expect(planner.model).toBe("claude-haiku-5-5");
      expect(res.stderr).toMatch(/nodes\/agents\/planner: runs was left out/);
    } finally {
      await server.close();
    }
  });

  it("exits non-zero when a required connection option is missing", () => {
    const res = runCtxResult(tmp, ["push", "--nest", "n", "--key", "k"]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/--server/);
  });

  it("reports a clean no-op when there is nothing to push", () => {
    // A fresh vault with the seed config doc only — no published nodes — and
    // drafts excluded by default should short-circuit before any network call.
    const empty = mkdtempSync(join(tmpdir(), "cn-push-empty-"));
    try {
      initVault(empty);
      const res = runCtxResult(empty, [
        "push",
        "--server", "http://127.0.0.1:1",
        "--nest", "nest-1",
        "--key", "cnst_testkey",
      ]);
      expect(res.status).toBe(0);
      expect(res.stdout).toMatch(/No documents to push/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  // ─── confirmation gate (202) ────────────────────────────────────────────────
  // A gated nest parks the push for a human to confirm and answers 202 instead
  // of applying. The CLI must recognize that, surface the confirm URL, and (by
  // default) poll to the decision — never misreport the pending 202 as applied.

  it("a gated push (202) polls to 'applied' and reports the confirmed count (exit 0)", async () => {
    const server = await startGatedEngine([{ status: "applied", applied_node_count: 1, decided_by: "steward@ex" }]);
    try {
      const res = await runCtxAsyncResult(tmp, [
        "push",
        "--server", server.url,
        "--nest", "nest-1",
        "--key", "cnst_testkey",
        "--yes",
      ]);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain(`Confirm in the UI: ${server.url}/nest/nest-1`);
      expect(res.stdout).toMatch(/Pushed 1 document/);
      expect(server.pollCount()).toBeGreaterThanOrEqual(1);
    } finally {
      await server.close();
    }
  });

  it("a confirmed push that created fewer than it held reports the shortfall", async () => {
    const server = await startGatedEngine([{ status: "applied", doc_count: 3, applied_node_count: 1 }]);
    try {
      const res = await runCtxAsyncResult(tmp, [
        "push",
        "--server", server.url,
        "--nest", "nest-1",
        "--key", "cnst_testkey",
        "--yes",
      ]);
      expect(res.status).toBe(0);
      expect(res.stdout).toMatch(/Pushed 1 document\b/);
      expect(res.stdout).toMatch(/2 not created/);
    } finally {
      await server.close();
    }
  });

  it("a gated push that is rejected exits non-zero and says nothing was applied", async () => {
    const server = await startGatedEngine([{ status: "rejected", decided_by: "steward@ex" }]);
    try {
      const res = await runCtxAsyncResult(tmp, [
        "push",
        "--server", server.url,
        "--nest", "nest-1",
        "--key", "cnst_testkey",
        "--yes",
      ]);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/rejected/i);
      expect(res.stdout).not.toMatch(/Pushed/);
    } finally {
      await server.close();
    }
  });

  it("--no-wait submits, prints the confirm URL, and exits 0 without polling", async () => {
    const server = await startGatedEngine([{ status: "pending" }]);
    try {
      const res = await runCtxAsyncResult(tmp, [
        "push",
        "--server", server.url,
        "--nest", "nest-1",
        "--key", "cnst_testkey",
        "--yes",
        "--no-wait",
      ]);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain(`Confirm in the UI: ${server.url}/nest/nest-1`);
      expect(res.stdout).not.toMatch(/Pushed/);
      expect(server.pollCount()).toBe(0);
    } finally {
      await server.close();
    }
  });
});

// ─── ctx query @org/pack-name — PromptOwl cloud route (QRY-05) ───────────────
// `ctx query @org/pack` leaves the local vault entirely and injects a hosted
// pack over HTTP(S). The cloud is mocked with a loopback HTTP server (plaintext
// to a loopback address is allowed without --force, per assertSafeEndpoint)
// selected with PROMPTOWL_API_URL, so the full request/response contract — the
// POST path and body, the rendered success + --json, and the quota/error
// branches — is pinned without a real hosted engine.

describe("[regression] ctx query — PromptOwl cloud pack route", () => {
  interface CloudServer {
    url: string;
    lastPath: () => string | undefined;
    lastBody: () => unknown;
    close: () => Promise<void>;
  }

  /** An ephemeral cloud stub for the `/v1/packs/:org/:pack/inject` endpoint. */
  function startMockCloud(
    reply: () => { status: number; json?: unknown; text?: string },
  ): Promise<CloudServer> {
    return new Promise((resolve) => {
      let path: string | undefined;
      let captured: unknown;
      const server: Server = createServer((req, res) => {
        path = req.url;
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          captured = raw ? JSON.parse(raw) : null;
          const r = reply();
          if (r.text !== undefined) {
            res.writeHead(r.status, { "Content-Type": "text/plain" });
            res.end(r.text);
          } else {
            res.writeHead(r.status, { "Content-Type": "application/json" });
            res.end(JSON.stringify(r.json));
          }
        });
      });
      server.listen(0, () => {
        const port = (server.address() as AddressInfo).port;
        resolve({
          url: `http://127.0.0.1:${port}`,
          lastPath: () => path,
          lastBody: () => captured,
          close: () => new Promise((rr) => server.close(() => rr())),
        });
      });
    });
  }

  /** Run the CLI with PROMPTOWL_API_URL pointed at the mock, tolerating failure. */
  async function runCloud(
    cwd: string,
    args: string[],
    apiUrl: string,
  ): Promise<{ status: number; stdout: string; stderr: string }> {
    const env = { ...ENV, PROMPTOWL_API_URL: apiUrl } as NodeJS.ProcessEnv;
    try {
      const { stdout, stderr } = await execFileAsync("node", [distPath, ...args], {
        cwd,
        env,
        encoding: "utf-8",
      });
      return { status: 0, stdout, stderr };
    } catch (e: any) {
      return { status: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  }

  it("rejects an @selector that is not @org/pack, before any network call", () => {
    // No slash → a format error up front (exit 1); nothing is fetched.
    const res = runCtxResult(tmp, ["query", "@notapack"]);
    expect(res.status).toBe(1);
    const out = res.stdout + res.stderr;
    expect(out).toMatch(/Invalid cloud pack format/);
    expect(out).toMatch(/@org\/pack-name/);
  });

  it("injects a cloud pack: POSTs the right path and body, renders docs and metering", async () => {
    const server = await startMockCloud(() => ({
      status: 200,
      json: {
        documents: [
          { id: "nodes/a", title: "Alpha", body: "A", type: "document", version: 1 },
          { id: "nodes/b", title: "Beta", body: "B", type: "document", version: 2 },
        ],
        metering: { credits_used: 2, remaining_today: 98, plan: "pro" },
      },
    }));
    try {
      const res = await runCloud(tmp, ["query", "@promptowl/my-pack"], server.url);
      expect(res.status, res.stderr).toBe(0);
      // Routing contract: the org/pack split and the `pack:` selector body.
      expect(server.lastPath()).toBe("/v1/packs/promptowl/my-pack/inject");
      expect(server.lastBody()).toEqual({ selector: "pack:my-pack", format: "markdown" });
      // Rendered surface: each document, then the metering line.
      expect(res.stdout).toMatch(/nodes\/a: Alpha/);
      expect(res.stdout).toMatch(/nodes\/b: Beta/);
      expect(res.stdout).toMatch(/2 credit\(s\) used, 98 remaining today \(pro plan\)/);
    } finally {
      await server.close();
    }
  });

  it("--json prints the raw cloud payload verbatim", async () => {
    const payload = {
      documents: [{ id: "nodes/a", title: "Alpha", body: "A", type: "document", version: 1 }],
      metering: { credits_used: 1, remaining_today: 42, plan: "free" },
    };
    const server = await startMockCloud(() => ({ status: 200, json: payload }));
    try {
      const res = await runCloud(tmp, ["query", "@promptowl/my-pack", "--json"], server.url);
      expect(res.status, res.stderr).toBe(0);
      // A "☁ Fetching…" status line precedes the JSON; parse from the first brace.
      const json = JSON.parse(res.stdout.slice(res.stdout.indexOf("{")));
      expect(json).toEqual(payload);
    } finally {
      await server.close();
    }
  });

  it("surfaces a 429 quota response with the upgrade hint and exits non-zero", async () => {
    const server = await startMockCloud(() => ({
      status: 429,
      json: { message: "Query quota exceeded for today", upgrade_url: "https://promptowl.ai/upgrade" },
    }));
    try {
      const res = await runCloud(tmp, ["query", "@promptowl/my-pack"], server.url);
      expect(res.status).toBe(1);
      const out = res.stdout + res.stderr;
      expect(out).toMatch(/Query quota exceeded for today/);
      expect(out).toMatch(/Upgrade: https:\/\/promptowl\.ai\/upgrade/);
    } finally {
      await server.close();
    }
  });

  it("reports a non-OK cloud response with its status and body, and exits non-zero", async () => {
    const server = await startMockCloud(() => ({ status: 500, text: "internal boom" }));
    try {
      const res = await runCloud(tmp, ["query", "@promptowl/my-pack"], server.url);
      expect(res.status).toBe(1);
      expect(res.stdout + res.stderr).toMatch(/Cloud query failed \(500\): internal boom/);
    } finally {
      await server.close();
    }
  });
});

// ─── end-to-end flows ───────────────────────────────────────────────────────
// Unlike the atomic command tests above, each test here runs a complete
// user journey on a SINGLE document and asserts state at every step — the
// flow-level coverage the suite previously lacked.

describe("[regression] flows", () => {
  beforeEach(() => initVault(tmp));

  it("full document lifecycle: add → read → update → history → reconstruct → delete", () => {
    // add (auto-publishes the new doc at v1)
    const added = runCtx(tmp, ["add", "nodes/lc", "--title", "Lifecycle", "--body", "first body"]);
    expect(added).toMatch(/Version: 1/);

    // read shows the current body
    expect(runCtx(tmp, ["read", "nodes/lc"])).toContain("first body");

    // a content edit auto-publishes a new version
    const updated = runCtx(tmp, ["update", "nodes/lc", "--body", "second body"]);
    expect(updated).toMatch(/Version: 2/);

    // history records both published versions with chain hashes
    const history = JSON.parse(runCtx(tmp, ["history", "nodes/lc", "--json"]));
    const versions = history.versions.map((v: { version: number }) => v.version);
    expect(versions).toEqual(expect.arrayContaining([1, 2]));

    // each version reconstructs to the body it was published with
    expect(runCtx(tmp, ["reconstruct", "nodes/lc", "1"])).toContain("first body");
    expect(runCtx(tmp, ["reconstruct", "nodes/lc", "2"])).toContain("second body");

    // delete removes the doc and its version history; reads then fail
    runCtx(tmp, ["delete", "nodes/lc", "--yes"]);
    expect(existsSync(join(tmp, "nodes", "lc.md"))).toBe(false);
    expect(existsSync(join(tmp, "nodes", ".versions", "lc"))).toBe(false);
    expect(runCtxResult(tmp, ["read", "nodes/lc"]).status).not.toBe(0);
  });

  it("deprecation hygiene: retiring a doc hides it from listings and queries but keeps it auditable", () => {
    runCtx(tmp, ["add", "nodes/soap", "--title", "SOAP Bridge", "--tags", "engineering,legacy", "--body", "deprecated"]);
    runCtx(tmp, ["add", "nodes/rest", "--title", "REST API", "--tags", "engineering"]);

    // retire the legacy doc (status change is metadata-only)
    runCtx(tmp, ["update", "nodes/soap", "--status", "rejected"]);

    const listed = JSON.parse(runCtx(tmp, ["list", "--json"])).map((d: { id: string }) => d.id);
    expect(listed).toContain("nodes/rest");
    expect(listed).not.toContain("nodes/soap");

    // it remains auditable via an explicit status filter
    const retired = JSON.parse(runCtx(tmp, ["list", "--status", "rejected", "--json"])).map((d: { id: string }) => d.id);
    expect(retired).toContain("nodes/soap");

    // an agent query for the live engineering docs excludes the retired one
    const queried = JSON.parse(runCtx(tmp, ["resolve", "#engineering", "--json"])).map((d: { id: string }) => d.id);
    expect(queried).toContain("nodes/rest");
    expect(queried).not.toContain("nodes/soap");

    // and the hash chain is still intact
    expect(runCtxResult(tmp, ["verify"]).status).toBe(0);
  });

  it("drift governance (approve): out-of-band edit → scan → stage → list → approve → clean", () => {
    runCtx(tmp, ["add", "nodes/policy", "--title", "Policy", "--body", "original"]);

    // simulate an out-of-band edit by mutating the file bytes directly
    appendFileSync(join(tmp, "nodes", "policy.md"), "\n\nout-of-band edit\n");

    // scan detects the drift and exits non-zero
    const scan = runCtxResult(tmp, ["drift", "scan", "--json"]);
    expect(scan.status).toBe(1);
    expect(JSON.parse(scan.stdout).drifted).toHaveLength(1);

    // stage it as a reviewable suggestion
    const staged = JSON.parse(runCtx(tmp, ["drift", "stage", "nodes/policy", "--json"]));
    const sid: string = staged.suggestion_id;
    expect(sid).toBeTruthy();

    // it shows up as a pending suggestion
    expect(JSON.parse(runCtx(tmp, ["drift", "list", "nodes/policy", "--json"])).count).toBe(1);

    // approving merges the edit and bumps the version
    const approved = JSON.parse(runCtx(tmp, ["drift", "approve", "nodes/policy", sid, "--json", "--yes"]));
    expect(approved.versionEntry.version).toBe(2);

    // the suggestion is archived and the vault is clean again
    expect(JSON.parse(runCtx(tmp, ["drift", "list", "nodes/policy", "--json"])).count).toBe(0);
    const rescan = runCtxResult(tmp, ["drift", "scan"]);
    expect(rescan.status).toBe(0);
    expect(rescan.stdout).toMatch(/No drift detected/);
    expect(runCtxResult(tmp, ["verify"]).status).toBe(0);
  });

  it("drift governance (reject): a rejected suggestion is archived without bumping the version", () => {
    runCtx(tmp, ["add", "nodes/policy2", "--title", "Policy Two", "--body", "original"]);
    appendFileSync(join(tmp, "nodes", "policy2.md"), "\n\nunauthorized edit\n");

    const staged = JSON.parse(runCtx(tmp, ["drift", "stage", "nodes/policy2", "--json"]));
    const sid: string = staged.suggestion_id;

    runCtx(tmp, ["drift", "reject", "nodes/policy2", sid, "--reason", "not approved", "--json"]);

    // no longer staged…
    expect(JSON.parse(runCtx(tmp, ["drift", "list", "nodes/policy2", "--json"])).count).toBe(0);

    // …and the canonical version was NOT advanced (rejection doesn't merge)
    const versions = JSON.parse(runCtx(tmp, ["history", "nodes/policy2", "--json"]))
      .versions.map((v: { version: number }) => v.version);
    expect(versions).not.toContain(3);
  });
});

// ─── add / update edge cases ────────────────────────────────────────────────
// Parity with the MCP create_document / update_document edge-case coverage:
// duplicate guard, rejected-doc edit guard, unknown-status fallback, and
// status-alias normalization on disk.

describe("[regression] add/update edge cases", () => {
  beforeEach(() => initVault(tmp));

  it("add over an existing path fails instead of silently succeeding", () => {
    runCtx(tmp, ["add", "nodes/dup", "--title", "Original"]);
    const res = runCtxResult(tmp, ["add", "nodes/dup", "--title", "Replacement"]);
    expect(res.status).not.toBe(0);
    // NOTE — divergence from MCP create_document: the CLI rewrites the file
    // template before the publish-time guard fires, so the original bytes are
    // NOT preserved. We assert only the non-zero exit, to lock the contract
    // without cementing that side-effect wart.
  });

  it("update refuses to publish a content edit on a rejected document", () => {
    runCtx(tmp, ["add", "nodes/rej", "--title", "Rejected", "--body", "original"]);
    runCtx(tmp, ["update", "nodes/rej", "--status", "rejected"]);

    const res = runCtxResult(tmp, ["update", "nodes/rej", "--body", "sneaky edit"]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/Error \[REJECTED_DOCUMENT\]/);
    // No raw stack trace leaks to end users.
    expect(res.stderr).not.toMatch(/^\s+at\s/m);
  });

  it("publish on a rejected document fails with a friendly error, no stack trace", () => {
    runCtx(tmp, ["add", "nodes/rej2", "--title", "Rejected Two", "--body", "x"]);
    runCtx(tmp, ["update", "nodes/rej2", "--status", "rejected"]);

    const res = runCtxResult(tmp, ["publish", "nodes/rej2"]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/Error \[REJECTED_DOCUMENT\]/);
    expect(res.stderr).not.toMatch(/^\s+at\s/m);
  });

  it("an invalid selector fails with a friendly error, no stack trace", () => {
    const res = runCtxResult(tmp, ["resolve", "tag:"]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/Error \[INVALID_SELECTOR\]: Invalid tag filter/);
    expect(res.stderr).not.toMatch(/^\s+at\s/m);
  });

  it("reconstruct names the missing document, not a missing version, no stack trace", () => {
    // Asking for v1 of a document that does not exist is a missing DOCUMENT.
    // Saying VERSION_NOT_FOUND sends the reader hunting through a history that
    // was never going to be there either.
    const res = runCtxResult(tmp, ["reconstruct", "nodes/never-existed", "1"]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/Error \[DOCUMENT_NOT_FOUND\]/);
    expect(res.stderr).not.toMatch(/^\s+at\s/m);
  });

  it("reconstruct reports a missing VERSION of a document that does exist", () => {
    runCtx(tmp, ["add", "nodes/only-v1", "--title", "Only V1"]);
    const res = runCtxResult(tmp, ["reconstruct", "nodes/only-v1", "99"]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/Error \[VERSION_NOT_FOUND\]/);
    expect(res.stderr).not.toMatch(/^\s+at\s/m);
  });

  it("update falls back to draft for an unknown status", () => {
    runCtx(tmp, ["add", "nodes/unk", "--title", "Unknown"]);
    runCtx(tmp, ["update", "nodes/unk", "--status", "not-a-real-status"]);
    expect(readFileSync(join(tmp, "nodes", "unk.md"), "utf-8")).toMatch(/status:\s*draft/);
  });

  it("update normalizes a status alias on disk (active → published)", () => {
    runCtx(tmp, ["add", "nodes/alias", "--title", "Aliased"]);
    runCtx(tmp, ["update", "nodes/alias", "--status", "active"]);
    expect(readFileSync(join(tmp, "nodes", "alias.md"), "utf-8")).toMatch(/status:\s*published/);
  });
});

// ─── keyframe tamper detection (cross-surface contract) ──────────────────────
// Mirrors the engine verifyVaultIntegrity and MCP verify_integrity keyframe
// tests. `ctx verify` has always caught this (it re-hashes keyframes); these
// three suites now encode the same guarantee on every surface.

describe("[regression] integrity — keyframe tamper", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/archived", "--title", "Archived", "--body", "trusted history"]);
  });

  it("ctx verify reports content_hash_mismatch when a version keyframe is tampered", () => {
    // Canonical .md and history.yaml are untouched — only a keyframe re-hash
    // can surface this corruption.
    appendFileSync(join(tmp, "nodes", ".versions", "archived", "v1.md"), "\nrewritten history\n");
    const res = runCtxResult(tmp, ["verify", "--json"]);
    expect(res.status).toBe(1);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.valid).toBe(false);
    expect(parsed.errors.map((e: { type: string }) => e.type)).toContain("content_hash_mismatch");
  });
});

// ─── file safety ─────────────────────────────────────────────────────────────
// Q2 hardening: no ctx subcommand may touch the working directory without the
// user seeing it coming (confirmation or an explicit flag), being able to
// preview it (--dry-run), and being told exactly what happened (action log).

describe("[regression] file safety", () => {
  beforeEach(() => {
    initVault(tmp);
  });

  it("prints an action log naming every file a write command touched", () => {
    const res = runCtxResult(tmp, ["add", "nodes/logged", "--title", "Logged"]);
    expect(res.status).toBe(0);
    expect(res.stderr).toMatch(/file\(s\) changed:/);
    expect(res.stderr).toContain("nodes/logged.md");
    expect(res.stderr).toContain("nodes/.versions/logged/v1.md");
    expect(res.stderr).toContain("context.yaml");
  });

  it("keeps the action log off stdout so --json output stays parseable", () => {
    runCtx(tmp, ["add", "nodes/machine", "--title", "Machine"]);
    const stdout = runCtx(tmp, ["list", "--json"]);
    expect(() => JSON.parse(stdout)).not.toThrow();
  });

  it("--dry-run reports the real file list and writes nothing", () => {
    const res = runCtxResult(tmp, ["add", "nodes/ghost", "--title", "Ghost", "--dry-run"]);
    expect(res.status).toBe(0);
    expect(res.stderr).toContain("Dry run — no files were written.");
    expect(res.stderr).toContain("+ nodes/ghost.md");
    expect(existsSync(join(tmp, "nodes", "ghost.md"))).toBe(false);
  });

  it("--dry-run leaves an existing document byte-identical", () => {
    runCtx(tmp, ["add", "nodes/keep", "--title", "Keep", "--body", "original"]);
    const docPath = join(tmp, "nodes", "keep.md");
    const before = readFileSync(docPath, "utf-8");

    runCtx(tmp, ["update", "nodes/keep", "--body", "rewritten", "--dry-run"]);
    expect(readFileSync(docPath, "utf-8")).toBe(before);
  });

  it("delete refuses non-interactively without --yes, and the document survives", () => {
    runCtx(tmp, ["add", "nodes/doomed", "--title", "Doomed"]);
    const res = runCtxResult(tmp, ["delete", "nodes/doomed"]);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/Refusing without confirmation/);
    expect(existsSync(join(tmp, "nodes", "doomed.md"))).toBe(true);

    runCtx(tmp, ["delete", "nodes/doomed", "--yes"]);
    expect(existsSync(join(tmp, "nodes", "doomed.md"))).toBe(false);
  });

  it("read --out will not clobber an existing file without --force", () => {
    runCtx(tmp, ["add", "nodes/rendered", "--title", "Rendered"]);
    const outFile = join(tmp, "render.html");
    writeFileSync(outFile, "PRE-EXISTING");

    const res = runCtxResult(tmp, ["read", "nodes/rendered", "--html", "--out", outFile]);
    expect(res.status).toBe(1);
    expect(readFileSync(outFile, "utf-8")).toBe("PRE-EXISTING");

    runCtx(tmp, ["read", "nodes/rendered", "--html", "--out", outFile, "--force"]);
    expect(readFileSync(outFile, "utf-8")).toContain("<html");
  });

  it("push refuses to send vault contents over plaintext HTTP to a remote host", () => {
    const res = runCtxResult(tmp, [
      "push",
      "--server",
      "http://vault-exfil.example.com",
      "--nest",
      "n1",
      "--key",
      "cnst_test",
    ]);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/plaintext HTTP/);
  });
});

// ─── file safety — dry-run fidelity ──────────────────────────────────────────
// The claim these guard is that --dry-run reports the REAL result. Four spots
// originally bypassed the sandbox and printed a hand-written "would ..." line,
// which could disagree with what the command actually does.

describe("[regression] file safety — dry-run fidelity", () => {
  it("vault add --dry-run fails on an alias collision, like the real command", () => {
    initVault(tmp);
    runCtx(tmp, ["vault", "add", "taken", tmp, "--yes"]);

    // Registering a DIFFERENT path under a taken alias needs --force. The dry
    // run must refuse it too, rather than promising a mapping that can't happen.
    const other = mkdtempSync(join(tmpdir(), "cn-other-vault-"));
    try {
      initVault(other);
      const dry = runCtxResult(tmp, ["vault", "add", "taken", other, "--dry-run"]);
      expect(dry.status).not.toBe(0);
      expect(dry.stdout + dry.stderr).toMatch(/already exists/);

      // And the dry run left the real registry alone.
      const list = JSON.parse(runCtx(tmp, ["vault", "list", "--json"]));
      const taken = list.find((v: { alias: string }) => v.alias === "taken");
      expect(taken.path).toBe(tmp);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("vault remove --dry-run fails for an alias that isn't registered", () => {
    initVault(tmp);
    const res = runCtxResult(tmp, ["vault", "remove", "never-registered", "--dry-run"]);
    expect(res.status).not.toBe(0);
  });

  it("vault add --dry-run does not write to the registry", () => {
    initVault(tmp);
    runCtx(tmp, ["vault", "add", "ghost-alias", tmp, "--dry-run"]);
    const list = JSON.parse(runCtx(tmp, ["vault", "list", "--json"]));
    expect(list.map((v: { alias: string }) => v.alias)).not.toContain("ghost-alias");
  });

  it("init --dry-run on an existing vault reports rewrites as modified, not created", () => {
    initVault(tmp);
    const res = runCtxResult(tmp, ["init", "--name", "again", "--yes", "--dry-run"]);
    expect(res.status).toBe(0);
    // config.yaml already exists, so re-initializing modifies it. Reporting it
    // as created would mean the sandbox never saw the existing vault.
    expect(res.stderr).toMatch(/~ \.context\/config\.yaml/);
    expect(res.stderr).not.toMatch(/\+ \.context\/config\.yaml/);
  });

  it("read --out --dry-run marks an existing target as modified, not created", () => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/previewed", "--title", "Previewed"]);
    const outFile = join(tmp, "preview.html");
    writeFileSync(outFile, "PRE-EXISTING");

    const res = runCtxResult(tmp, [
      "read", "nodes/previewed", "--html", "--out", outFile, "--force", "--dry-run",
    ]);
    expect(res.status).toBe(0);
    expect(res.stderr).toContain(`~ ${outFile}`);
    expect(readFileSync(outFile, "utf-8")).toBe("PRE-EXISTING");
  });
});

// ─── file safety — consent gate coverage ─────────────────────────────────────

describe("[regression] file safety — command coverage", () => {
  // VAULT_WRITE_COMMANDS / REGISTRY_WRITE_COMMANDS in index.ts are
  // hand-maintained. A rename that misses them costs those commands their
  // --dry-run sandbox and action log with no other symptom, so assert every
  // listed name still resolves to a real command.
  const CLASSIFIED = [
    "init", "add", "update", "delete", "forget", "publish", "index", "welcome",
    "checkpoint rebuild", "drift stage", "drift approve", "drift reject",
    "vault add", "vault describe", "vault remove", "vault default", "vault prune",
    "import pdf",
    "import jats", "import pubmed", "enrich pubtator",
  ];

  it.each(CLASSIFIED)("`ctx %s` still exists", (name) => {
    const res = runCtxResult(tmp, [...name.split(" "), "--help"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/Usage:/);
  });

  // Every destructive command must refuse without a TTY unless consent was
  // given up front. delete / vault remove are covered above; these are the
  // rest of the set the PR description calls out.
  it("checkpoint rebuild refuses without --yes", () => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/cp", "--title", "CP"]);
    const res = runCtxResult(tmp, ["checkpoint", "rebuild"]);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/Refusing without confirmation/);
  });

  it("push refuses without --yes", async () => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/sendable", "--title", "Sendable"]);
    const server = await startMockEngine(() => ({
      published: 1,
      context_md_updated: false,
      node_ids: ["n0"],
    }));
    try {
      const res = runCtxResult(tmp, [
        "push", "--server", server.url, "--nest", "n1", "--key", "cnst_k",
      ]);
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/Refusing without confirmation/);
      // Nothing reached the server.
      expect(server.lastBody()).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("drift approve refuses without --yes", () => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/policy3", "--title", "Policy", "--body", "original"]);
    appendFileSync(join(tmp, "nodes", "policy3.md"), "\n\nout-of-band edit\n");
    const staged = JSON.parse(runCtx(tmp, ["drift", "stage", "nodes/policy3", "--json"]));

    const res = runCtxResult(tmp, ["drift", "approve", "nodes/policy3", staged.suggestion_id]);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/Refusing without confirmation/);
    // The canonical document was not rewritten.
    expect(JSON.parse(runCtx(tmp, ["drift", "list", "nodes/policy3", "--json"])).count).toBe(1);
  });
});

// ─── file safety — vault layout collisions ───────────────────────────────────

describe("[regression] file safety — generic folder names in a vault", () => {
  // The prune list keeps node_modules out of the snapshot and the dry-run copy.
  // Matching those names at any depth would make real documents invisible: a
  // vault is free-form, and "build" / "out" / "target" are ordinary words.
  beforeEach(() => initVault(tmp));

  it("logs writes to a document folder whose name collides with a build dir", () => {
    const res = runCtxResult(tmp, ["add", "nodes/build/pipeline", "--title", "Pipeline"]);
    expect(res.status).toBe(0);
    expect(res.stderr).toContain("+ nodes/build/pipeline.md");
  });

  it("previews such a document against a complete sandbox copy", () => {
    runCtx(tmp, ["add", "nodes/out/formats", "--title", "Formats", "--body", "original"]);
    const res = runCtxResult(tmp, ["update", "nodes/out/formats", "--body", "revised", "--dry-run"]);
    expect(res.status).toBe(0);
    // Modified, not created — the subtree made it into the sandbox copy.
    expect(res.stderr).toContain("~ nodes/out/formats.md");
    expect(readFileSync(join(tmp, "nodes", "out", "formats.md"), "utf-8")).toContain("original");
  });
});

// ─── selector grammar: bare node ids + one grammar line ──────────────────────

describe("[regression] selector grammar — bare node ids and --help", () => {
  // The canonical line every surface renders. Imported from the built engine
  // so this test fails the moment the CLI's help text drifts from it.
  let SELECTOR_GRAMMAR: string;
  beforeEach(async () => {
    ({ SELECTOR_GRAMMAR } = await import("@promptowl/contextnest-engine"));
  });

  it.each(["query", "resolve"])("`ctx %s --help` prints the grammar line verbatim", (name) => {
    initVault(tmp);
    const res = runCtxResult(tmp, [name, "--help"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(SELECTOR_GRAMMAR);
  });

  it("`ctx init` banner prints the grammar line and no longer advertises path:/&", () => {
    // Fresh directory (re-init of an existing vault refuses without consent),
    // and a starter: the post-init banner is only printed on the starter path.
    const res = runCtxResult(tmp, ["init", "--name", "grammar-vault", "--starter", "personal"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(SELECTOR_GRAMMAR);
    expect(res.stdout).not.toContain("path:nodes");
    expect(res.stdout).not.toMatch(/\+ \(union\)/);
  });

  it("selects a single node by bare id in query and resolve", () => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/gtm/foo", "--title", "Foo", "--tags", "#strategy"]);
    runCtx(tmp, ["add", "nodes/gtm/bar", "--title", "Bar", "--tags", "#strategy"]);
    runCtx(tmp, ["publish", "--all", "--yes"]);
    runCtx(tmp, ["index", "--yes"]);

    const q = JSON.parse(runCtx(tmp, ["query", "nodes/gtm/foo", "--hops", "0", "--json"]));
    expect(q.documents.map((d: { id: string }) => d.id)).toEqual(["nodes/gtm/foo"]);

    const r = JSON.parse(runCtx(tmp, ["resolve", "nodes/gtm/foo", "--json"]));
    expect(r.map((d: { id: string }) => d.id)).toEqual(["nodes/gtm/foo"]);

    const and = JSON.parse(
      runCtx(tmp, ["query", "nodes/gtm/foo + #strategy", "--hops", "0", "--json"]),
    );
    expect(and.documents.map((d: { id: string }) => d.id)).toEqual(["nodes/gtm/foo"]);
  });

  it("a bare word without nodes/ still fails, with a did-you-mean hint", () => {
    initVault(tmp);
    const res = runCtxResult(tmp, ["query", "gtm/foo"]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/INVALID_SELECTOR/);
    expect(res.stderr).toContain('did you mean "nodes/gtm/foo"');
  });
});

// ─── Caller attribution (spec §9.4) ─────────────────────────────────────────

describe("[regression] caller attribution — --agent / --session / --client", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "cn-cli-reg-client-"));
    initVault(dir);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("records the flags on the version entry and shows them in `ctx history`", () => {
    runCtx(dir, [
      "add",
      "nodes/attributed-note",
      "--title",
      "Attributed Note",
      "--body",
      "body",
      "--agent",
      "claude-code",
      "--session",
      "sess-cli-1",
      "--client",
      "workspace=acme",
    ]);

    const history = runCtx(dir, ["history", "nodes/attributed-note", "--json"]);
    const parsed = JSON.parse(history) as {
      versions: Array<{ client?: Record<string, string> }>;
    };
    expect(parsed.versions.at(-1)!.client).toEqual({
      agent: "claude-code",
      session_id: "sess-cli-1",
      workspace: "acme",
    });

    // …and the human rendering surfaces it, distinct from the `By:` line, which
    // is the authoring identity rather than the caller.
    const rendered = runCtx(dir, ["history", "nodes/attributed-note"]);
    expect(rendered).toMatch(/Client: claude-code \(session sess-cli-1\), workspace=acme/);
  });

  it("falls back to env, and an explicit flag still wins", () => {
    const envRun = { ...ENV, CONTEXTNEST_AGENT: "env-agent", CONTEXTNEST_SESSION_ID: "sess-env" };
    execFileSync(
      "node",
      [distPath, "add", "nodes/from-env", "--title", "From Env", "--body", "body"],
      { cwd: dir, env: envRun, encoding: "utf-8" },
    );
    execFileSync(
      "node",
      [distPath, "add", "nodes/flag-wins", "--title", "Flag Wins", "--body", "body",
       "--agent", "flag-agent"],
      { cwd: dir, env: envRun, encoding: "utf-8" },
    );

    const fromEnv = JSON.parse(runCtx(dir, ["history", "nodes/from-env", "--json"]));
    expect(fromEnv.versions.at(-1).client).toEqual({
      agent: "env-agent",
      session_id: "sess-env",
    });

    const flagWins = JSON.parse(runCtx(dir, ["history", "nodes/flag-wins", "--json"]));
    // The flag overrides the agent; the session still comes from env, because
    // the fallback is per-key rather than all-or-nothing.
    expect(flagWins.versions.at(-1).client).toEqual({
      agent: "flag-agent",
      session_id: "sess-env",
    });
  });

  it("writes no client block at all when nothing is supplied", () => {
    runCtx(dir, ["add", "nodes/unattributed", "--title", "Unattributed", "--body", "body"]);
    const parsed = JSON.parse(runCtx(dir, ["history", "nodes/unattributed", "--json"]));
    expect(parsed.versions.at(-1)).not.toHaveProperty("client");
  });

  it("rejects a malformed --client pair instead of recording a broken key", () => {
    // `" =v"` has an `=` past position 0 but no key once trimmed — it used to
    // slip through and record an empty key.
    for (const pair of ["no-equals-sign", "=value", " =value"]) {
      const res = runCtxResult(dir, [
        "add",
        "nodes/bad-pair",
        "--title",
        "Bad Pair",
        "--body",
        "body",
        "--client",
        pair,
      ]);
      expect(res.status, JSON.stringify(pair)).not.toBe(0);
      expect(res.stderr).toMatch(/expected key=value/);
    }
  });

  it("attributes reads too, not only writes", () => {
    // The flags are global, so a query carries them the same way a write does.
    // Nothing is persisted for a read, so this asserts the call is accepted
    // rather than rejected as an unknown option.
    const out = runCtx(dir, [
      "query",
      "#none",
      "--agent",
      "claude-code",
      "--session",
      "sess-cli-1",
    ]);
    expect(out).toBeDefined();
  });
});

// ─── import pdf (CU-wdqcq02pmg) ──────────────────────────────────────────────

describe("[regression] ctx import pdf", () => {
  const PDF_FIXTURES = join(here, "..", "..", "..", "..", "fixtures", "pdf");
  const fixture = (name: string) => join(PDF_FIXTURES, name);

  it("imports a text PDF as a type: pdf node with its sidecar, and verify passes", () => {
    initVault(tmp);
    const out = runCtx(tmp, ["import", "pdf", fixture("report.pdf"), "--folder", "reports", "--tags", "finance"]);
    expect(out).toMatch(/nodes\/reports\/quarterly-report/);
    const md = readFileSync(join(tmp, "nodes", "reports", "quarterly-report.md"), "utf-8");
    expect(md).toMatch(/^type: pdf$/m);
    expect(md).toMatch(/file: nodes\/reports\/quarterly-report\.pdf/);
    expect(md).toContain("Revenue grew 12 percent.");
    expect(md).toContain("#finance");
    expect(readFileSync(join(tmp, "nodes", "reports", "quarterly-report.pdf"))).toEqual(
      readFileSync(fixture("report.pdf")),
    );
    const verify = runCtxResult(tmp, ["verify"]);
    expect(verify.status).toBe(0);
  });

  it("--id versions an existing pdf node; ctx verify catches a swapped sidecar", () => {
    initVault(tmp);
    runCtx(tmp, ["import", "pdf", fixture("report.pdf"), "--id", "nodes/q3"]);
    const out = runCtx(tmp, ["import", "pdf", fixture("report-v2.pdf"), "--id", "nodes/q3"]);
    expect(out).toMatch(/v2/);
    expect(readFileSync(join(tmp, "nodes", "q3.md"), "utf-8")).toContain("Revenue grew 14 percent.");

    writeFileSync(join(tmp, "nodes", "q3.pdf"), readFileSync(fixture("scanned.pdf")));
    const verify = runCtxResult(tmp, ["verify", "--json"]);
    expect(verify.status).toBe(1);
    const report = JSON.parse(verify.stdout);
    expect(report.errors.map((e: { type: string }) => e.type)).toContain("sidecar_drift");
  });

  it("imports several files in one call and reports a scanned PDF's missing text layer", () => {
    initVault(tmp);
    const out = runCtx(tmp, ["import", "pdf", fixture("report.pdf"), fixture("scanned.pdf")]);
    expect(out).toMatch(/quarterly-report/);
    expect(out).toMatch(/scanned/);
    expect(out).toMatch(/no text layer/i);
    expect(existsSync(join(tmp, "nodes", "scanned.pdf"))).toBe(true);
  });

  it("fails cleanly on a file that is not a PDF", () => {
    initVault(tmp);
    writeFileSync(join(tmp, "notes.txt"), "plain text");
    const res = runCtxResult(tmp, ["import", "pdf", join(tmp, "notes.txt")]);
    expect(res.status).not.toBe(0);
    expect(res.stderr + res.stdout).toMatch(/%PDF-/);
  });

  it("refuses to hand-edit a pdf node's body while still allowing a metadata edit", () => {
    initVault(tmp);
    runCtx(tmp, ["import", "pdf", fixture("report.pdf"), "--id", "nodes/q3"]);

    // The body is the extracted text — the binary is the source of truth, so an
    // --body edit is refused (import a new PDF version instead).
    const edit = runCtxResult(tmp, ["update", "nodes/q3", "--body", "hand edited text"]);
    expect(edit.status).not.toBe(0);
    expect(edit.stderr + edit.stdout).toMatch(/is a PDF node/);
    expect(edit.stderr + edit.stdout).toMatch(/cannot be edited directly/);
    // The refusal is before any write: the extracted text on disk is untouched.
    expect(readFileSync(join(tmp, "nodes", "q3.md"), "utf-8")).toContain("Revenue grew 12 percent.");

    // Metadata still edits — the refusal is body-specific, not a blanket lock.
    const rename = runCtxResult(tmp, ["update", "nodes/q3", "--title", "Q3 Renamed"]);
    expect(rename.status).toBe(0);
    expect(readFileSync(join(tmp, "nodes", "q3.md"), "utf-8")).toMatch(/title: Q3 Renamed/);
  });
});

// ─── ctx import jats — markdown twins that render and retrieve ───────────────

describe("[regression] import jats", () => {
  // CU-wdqcq02c6w: JATS XML → markdown twin. The twin has to come back out
  // through the surfaces an agent uses: `query` by the NLM-derived tags,
  // `read --html` with anchors/tables/sup rendered, and a second import must
  // not cut a version for unchanged XML.
  const fixture = join(here, "..", "..", "..", "engine", "src", "__tests__", "fixtures", "jats-sample.xml");

  it("imports, is idempotent, and the twin is queryable by evidence-tier tags", () => {
    initVault(tmp);
    mkdirSync(join(tmp, "in"));
    writeFileSync(join(tmp, "in", "paper.xml"), readFileSync(fixture));
    writeFileSync(join(tmp, "in", "paper-copy.xml"), readFileSync(fixture));

    const first = runCtxResult(tmp, ["import", "jats", join(tmp, "in"), "-y"]);
    expect(first.status).toBe(0);
    expect(first.stdout).toContain("nodes/papers/pmid-99900001");
    expect(first.stdout).toMatch(/Published 1 document\(s\), skipped 1/);
    expect(existsSync(join(tmp, "nodes", "papers", "pmid-99900001.md"))).toBe(true);

    const second = runCtxResult(tmp, ["import", "jats", join(tmp, "in", "paper.xml"), "-y"]);
    expect(second.status).toBe(0);
    expect(second.stdout).toMatch(/Published 0 document\(s\), skipped 1/);
    // The GLOBAL --force republishes an unchanged twin (a local --force would be shadowed by it).
    const forced = runCtxResult(tmp, ["import", "jats", join(tmp, "in", "paper.xml"), "--force"]);
    expect(forced.status).toBe(0);
    expect(forced.stdout).toMatch(/pmid-99900001 v2/);

    const srma = JSON.parse(runCtx(tmp, ["query", "#pubtype-srma", "--json"]));
    expect(srma.documents.map((d: { id: string }) => d.id)).toContain("nodes/papers/pmid-99900001");
    const year = JSON.parse(runCtx(tmp, ["query", "#year-2024 #paper", "--json"]));
    expect(year.documents.map((d: { id: string }) => d.id)).toContain("nodes/papers/pmid-99900001");
    const other = JSON.parse(runCtx(tmp, ["query", "#year-1999", "--json"]));
    expect(other.documents).toHaveLength(0);

    expect(runCtx(tmp, ["validate"])).not.toMatch(/invalid/i);
  });

  it("renders anchors, tables, sup/sub and LaTeX through read --html", () => {
    initVault(tmp);
    runCtx(tmp, ["import", "jats", fixture, "-y"]);
    const out = join(tmp, "paper.html");
    const res = runCtxResult(tmp, ["read", "nodes/papers/pmid-99900001", "--html", "--out", out]);
    expect(res.status).toBe(0);
    const html = readFileSync(out, "utf-8");
    expect(html).toContain('<p id="p_1_1">');
    expect(html).toContain("10<sup>9</sup>");
    expect(html).toContain("<td>Serum HIV | HBV</td>");
    expect(html).toContain("$p = \\frac{k}{n}$");
    expect(html).toContain('<h2 id="references">References</h2>');
  });

  it("is additive (no TTY consent needed) and honours --dry-run", () => {
    initVault(tmp);
    // Import creates, never destroys: off a TTY the command line is consent,
    // same as `ctx add`. --dry-run runs the whole flow in the sandbox.
    const dry = runCtxResult(tmp, ["import", "jats", fixture, "--dry-run"]);
    expect(dry.status).toBe(0);
    expect(dry.stdout).toMatch(/Published 1 document\(s\)/);
    expect(existsSync(join(tmp, "nodes", "papers", "pmid-99900001.md"))).toBe(false);

    const real = runCtxResult(tmp, ["import", "jats", fixture]);
    expect(real.status).toBe(0);
    expect(existsSync(join(tmp, "nodes", "papers", "pmid-99900001.md"))).toBe(true);
  });
});

// ─── ctx import pubmed / ctx enrich pubtator — end to end against an NCBI stub ─

describe("[regression] import pubmed + enrich pubtator", () => {
  // The CLI argument surface (--term, --max, --tag-limit, --api-key fallback
  // via NCBI_API_KEY) is exercised through the built binary; NCBI itself is a
  // local stub selected with CONTEXTNEST_EUTILS_BASE / CONTEXTNEST_PUBTATOR_BASE.
  const fixture = join(here, "..", "..", "..", "engine", "src", "__tests__", "fixtures", "jats-sample.xml");
  const bioc = readFileSync(join(here, "fixtures", "pubtator-30056182.json"), "utf-8");

  function startNcbiStub(): Promise<{ url: string; requests: string[]; close: () => Promise<void> }> {
    return new Promise((resolve) => {
      const requests: string[] = [];
      const jats = readFileSync(fixture, "utf-8");
      const server: Server = createServer((req, res) => {
        const url = req.url ?? "";
        requests.push(url);
        const send = (type: string, body: string) => {
          res.writeHead(200, { "Content-Type": type });
          res.end(body);
        };
        const query = decodeURIComponent(url.replace(/\+/g, " "));
        if (url.includes("/esearch.fcgi")) {
          // The import search (PubMed, restricted to PMC full text): two hits;
          // any other PubMed search (PMID lookup by DOI/PMCID): one.
          const search = query.includes('"pubmed pmc"[sb]');
          send("application/json", JSON.stringify({ esearchresult: search ? { idlist: ["99900001", "99900002"], count: "2" } : { idlist: ["30056182"], count: "1" } }));
        } else if (url.includes("/esummary.fcgi")) {
          // PMID → PMC id + MEDLINE publication types.
          const ids = (/[?&]id=([^&]*)/.exec(query)?.[1] ?? "").split(",");
          const result: Record<string, unknown> = { uids: ids };
          for (const id of ids) {
            result[id] = {
              pubtype: ["Journal Article", "Systematic Review", "Meta-Analysis"],
              articleids: id.startsWith("999") ? [{ idtype: "pmc", value: `PMC999000${id.slice(-1)}` }] : [],
            };
          }
          send("application/json", JSON.stringify({ result }));
        } else if (url.includes("/efetch.fcgi")) {
          const id = /id=(\d+)/.exec(url)?.[1] ?? "0";
          // Second article: different DOI + no PMID so enrich has to resolve it.
          const body = id === "9990002"
            ? jats.replace('<article-id pub-id-type="pmid">99900001</article-id>', "").replace("10.9999/jsg.2024.001", "10.9999/jsg.2024.002")
            : jats;
          send("application/xml", `<pmc-articleset>${body.replace(/^<\?xml[^>]*>/, "")}</pmc-articleset>`);
        } else if (url.includes("/publications/export/biocjson")) {
          send("application/json", bioc);
        } else {
          res.writeHead(404);
          res.end("no");
        }
      });
      server.listen(0, () => {
        const port = (server.address() as AddressInfo).port;
        resolve({
          url: `http://localhost:${port}`,
          requests,
          close: () => new Promise((r) => server.close(() => r())),
        });
      });
    });
  }

  it("fetches --max articles, imports them, then enriches with --tag-limit and the NCBI_API_KEY fallback", async () => {
    initVault(tmp);
    const stub = await startNcbiStub();
    const env = {
      ...ENV,
      CONTEXTNEST_EUTILS_BASE: stub.url,
      CONTEXTNEST_PUBTATOR_BASE: stub.url,
      NCBI_API_KEY: "test-key-123",
    } as NodeJS.ProcessEnv;
    const run = (args: string[]) =>
      execFileAsync("node", [distPath, ...args], { cwd: tmp, env, encoding: "utf-8" });
    try {
      const imp = await run(["import", "pubmed", "--term", "fmt[Title]", "--max", "2", "-y"]);
      expect(imp.stdout).toMatch(/2 match\(es\) in PubMed with PMC full text; fetched 2/);
      expect(imp.stdout).toMatch(/Published 2 document\(s\)/);
      expect(existsSync(join(tmp, "nodes", "papers", "pmid-99900001.md"))).toBe(true);
      expect(existsSync(join(tmp, "nodes", "papers", "doi-10-9999-jsg-2024-002.md"))).toBe(true);
      // PubMed (not PMC) is searched — PMC's esearch ignores [mh]/[pt].
      expect(stub.requests.some((u) => u.includes("esearch") && u.includes("db=pmc"))).toBe(false);
      const esearch = stub.requests.find((u) => u.includes("esearch") && u.includes("db=pubmed"))!;
      expect(esearch).toContain("retmax=4");
      expect(esearch).toContain("api_key=test-key-123");
      const twin1 = readFileSync(join(tmp, "nodes", "papers", "pmid-99900001.md"), "utf-8");
      expect(twin1).toContain("'#pubtype-systematic-review'");
      expect(twin1).toContain("publication_types:");

      // --license: both stub articles are CC BY, so cc-by-nc imports nothing.
      const nc = await run(["import", "pubmed", "--term", "fmt[Title]", "--max", "2", "--license", "cc-by-nc", "-y"]);
      expect(nc.stdout).toMatch(/skipped 2 for licence/);
      expect(nc.stdout).toMatch(/Nothing to import/);

      // Unchanged → skipped; the global --force republishes.
      const again = await run(["import", "pubmed", "--term", "fmt[Title]", "--max", "2", "-y"]);
      expect(again.stdout).toMatch(/Published 0 document\(s\), skipped 2/);
      const forced = await run(["import", "pubmed", "--term", "fmt[Title]", "--max", "2", "--force"]);
      expect(forced.stdout).toMatch(/pmid-99900001 v2/);

      // The stub only knows PMID 30056182: the DOI-only paper resolves to it
      // and is enriched; the paper carrying PMID 99900001 is reported, not lost.
      // --tag-limit 0 means "no #mesh- tags", not "use the default".
      const zero = await run(["enrich", "pubtator", "--tag-limit", "0", "-y"]);
      expect(zero.stdout).toMatch(/Enriched 1 document\(s\)/);
      expect(readFileSync(join(tmp, "nodes", "papers", "doi-10-9999-jsg-2024-002.md"), "utf-8")).not.toContain("#mesh-");

      const enr = await run(["enrich", "pubtator", "--tag-limit", "1", "--force", "-y"]);
      expect(enr.stdout).toMatch(/Enriched 1 document\(s\)/);
      expect(enr.stdout).toMatch(/pmid-99900001 \(PubTator has no record for PMID 99900001\)/);
      const twin = readFileSync(join(tmp, "nodes", "papers", "doi-10-9999-jsg-2024-002.md"), "utf-8");
      expect(twin).toContain("pmid: '30056182'");
      expect((twin.match(/#mesh-/g) ?? []).length).toBe(1);
      // The PMID lookup for the PMID-less paper went to the stub (PMCID first, DOI as fallback).
      expect(stub.requests.some((u) => u.includes("db=pubmed") && /%5B(pmcid|doi)%5D/.test(u))).toBe(true);
    } finally {
      await stub.close();
    }
  });
});

// ─── unknown command / option ────────────────────────────────────────────────
// Commander rejects an unrecognized command or option during parsing, before
// any action runs. These lock the friendly, stack-trace-free contract: a typo
// gets a one-line "unknown …" on stderr and a non-zero exit, never a dump.

describe("[regression] unknown command and option", () => {
  it("a top-level unknown command fails with a friendly error, no stack trace", () => {
    const { status, stderr } = runCtxResult(tmp, ["frobnicate"]);
    expect(status).not.toBe(0);
    expect(stderr).toMatch(/unknown command 'frobnicate'/);
    expect(stderr).not.toMatch(/\n\s+at /);
  });

  it("an unknown option on a known command is rejected before it runs", () => {
    const { status, stderr } = runCtxResult(tmp, ["list", "--bogus"]);
    expect(status).not.toBe(0);
    expect(stderr).toMatch(/unknown option '--bogus'/);
    expect(stderr).not.toMatch(/\n\s+at /);
  });
});

// ─── missing-document error hygiene ──────────────────────────────────────────
// A write/read against a path that was never created surfaces the engine's
// DOCUMENT_NOT_FOUND, names the id, exits non-zero, and never leaks a stack.
// Pairs with the "reconstruct names the missing document" case above; this
// covers the sibling delete/history/publish/update commands.

describe("[regression] missing-document error hygiene", () => {
  beforeEach(() => initVault(tmp));

  it.each<[string, string[]]>([
    ["delete", ["delete", "nodes/ghost", "--yes"]],
    ["history", ["history", "nodes/ghost"]],
    ["publish", ["publish", "nodes/ghost"]],
    ["update", ["update", "nodes/ghost", "--title", "X"]],
  ])("%s on a non-existent document fails cleanly", (_name, args) => {
    const { status, stderr } = runCtxResult(tmp, args);
    expect(status).not.toBe(0);
    expect(stderr).toMatch(/DOCUMENT_NOT_FOUND/);
    expect(stderr).toMatch(/nodes\/ghost/);
    expect(stderr).not.toMatch(/\n\s+at /);
  });
});

// ─── history --diff ──────────────────────────────────────────────────────────
// `--diff` folds each version's unified diff from the one before into the
// history render; without it the render stays a plain version list, and a
// single-version document has nothing to diff and must not choke.

describe("[regression] history --diff", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/edited", "--title", "Edited", "--body", "first body"]);
    runCtx(tmp, ["update", "nodes/edited", "--body", "second body"]);
  });

  it("includes the unified diff between successive versions", () => {
    const diffed = runCtx(tmp, ["history", "nodes/edited", "--diff"]);
    expect(diffed).toMatch(/@@/);
    expect(diffed).toMatch(/-first body/);
    expect(diffed).toMatch(/\+second body/);
    // The plain render carries no diff hunk — --diff is what turns it on.
    expect(runCtx(tmp, ["history", "nodes/edited"])).not.toMatch(/@@/);
  });

  it("renders a single-version document without a diff hunk, exit 0", () => {
    runCtx(tmp, ["add", "nodes/solo", "--title", "Solo", "--body", "only body"]);
    const { status, stdout } = runCtxResult(tmp, ["history", "nodes/solo", "--diff"]);
    expect(status).toBe(0);
    expect(stdout).toMatch(/v1/);
    expect(stdout).not.toMatch(/@@/);
  });
});

// ─── publish --author / --message ────────────────────────────────────────────
// `--author` sets the authoring identity recorded on the version entry
// (`edited_by`, surfaced as the `By:` line), distinct from the caller-attribution
// --agent/--session/--client block; `--message` becomes that version's note.

describe("[regression] publish --author / --message", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/release", "--title", "Release", "--body", "one"]);
    runCtx(tmp, ["update", "nodes/release", "--body", "two"]);
  });

  it("records the author and message on the published version", () => {
    runCtx(tmp, [
      "publish", "nodes/release",
      "--author", "alice@example.com",
      "--message", "release note",
    ]);
    const latest = JSON.parse(runCtx(tmp, ["history", "nodes/release", "--json"]))
      .versions.at(-1);
    expect(latest.edited_by).toBe("alice@example.com");
    expect(latest.note).toBe("release note");
    // The human render surfaces the same author on the By: line.
    expect(runCtx(tmp, ["history", "nodes/release"])).toMatch(/By: alice@example\.com/);
  });
});

// ─── Human author: --author / CONTEXTNEST_AUTHOR ─────────────────────────────
// The approving human goes in `edited_by` (the `By:` line); the writing agent
// goes in `client.agent`. Both are env-backed so a plugin sets them once per
// session, and one version can carry both.

describe("[regression] human author — --author / CONTEXTNEST_AUTHOR", () => {
  const latest = (path: string, env: NodeJS.ProcessEnv = ENV) =>
    JSON.parse(
      execFileSync("node", [distPath, "history", path, "--json"], { cwd: tmp, env, encoding: "utf-8" }),
    ).versions.at(-1);
  const run = (args: string[], env: NodeJS.ProcessEnv) =>
    execFileSync("node", [distPath, ...args], { cwd: tmp, env, encoding: "utf-8" });

  beforeEach(() => {
    initVault(tmp);
  });

  it("records CONTEXTNEST_AUTHOR as edited_by on `ctx update`", () => {
    const env = { ...ENV, CONTEXTNEST_AUTHOR: "misha@promptowl.ai" };
    run(["add", "nodes/authored", "--title", "Authored", "--body", "one"], env);
    expect(latest("nodes/authored").edited_by).toBe("misha@promptowl.ai");
    run(["update", "nodes/authored", "--body", "x"], env);
    const v = latest("nodes/authored");
    expect(v.version).toBe(2);
    expect(v.edited_by).toBe("misha@promptowl.ai");
    expect(runCtx(tmp, ["history", "nodes/authored"])).toMatch(/By: misha@promptowl\.ai/);
  });

  it("lets --author beat the env var, before or after the subcommand", () => {
    const env = { ...ENV, CONTEXTNEST_AUTHOR: "env@example.com" };
    run(["add", "nodes/flagged", "--title", "Flagged", "--body", "one", "--author", "flag@example.com"], env);
    expect(latest("nodes/flagged").edited_by).toBe("flag@example.com");
    run(["--author", "global@example.com", "update", "nodes/flagged", "--body", "two"], env);
    expect(latest("nodes/flagged").edited_by).toBe("global@example.com");
    run(["update", "nodes/flagged", "--body", "three", "--author", "after@example.com"], env);
    expect(latest("nodes/flagged").edited_by).toBe("after@example.com");
  });

  it("keeps cli@contextnest.local when neither the flag nor the env var is set", () => {
    runCtx(tmp, ["add", "nodes/plain", "--title", "Plain", "--body", "one"]);
    runCtx(tmp, ["update", "nodes/plain", "--body", "two"]);
    expect(latest("nodes/plain").edited_by).toBe("cli@contextnest.local");
  });

  it("makes the env var the default for `publish -a`, and -a still wins", () => {
    const env = { ...ENV, CONTEXTNEST_AUTHOR: "env@example.com" };
    runCtx(tmp, ["add", "nodes/rel", "--title", "Rel", "--body", "one"]);
    runCtx(tmp, ["update", "nodes/rel", "--body", "two"]);
    run(["publish", "nodes/rel"], env);
    expect(latest("nodes/rel").edited_by).toBe("env@example.com");
    runCtx(tmp, ["update", "nodes/rel", "--body", "three"]);
    run(["publish", "nodes/rel", "-a", "pub@example.com"], env);
    expect(latest("nodes/rel").edited_by).toBe("pub@example.com");
  });

  it("records the human author and the agent on the same version", () => {
    const env = { ...ENV, CONTEXTNEST_AUTHOR: "misha@promptowl.ai", CONTEXTNEST_AGENT: "claude-code" };
    run(["add", "nodes/both", "--title", "Both", "--body", "one"], env);
    run(["update", "nodes/both", "--body", "two"], env);
    const v = latest("nodes/both");
    expect(v.edited_by).toBe("misha@promptowl.ai");
    expect(v.client).toEqual({ agent: "claude-code" });
  });
});

// ─── selector grouping with ( ) ──────────────────────────────────────────────
// Parentheses group a sub-expression so OR can be intersected with a further
// term regardless of default operator precedence. Complements the individual
// | / - / + operator cases above.

describe("[regression] selector grouping", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/g1", "--title", "G1", "--tags", "red,big"]);
    runCtx(tmp, ["add", "nodes/g2", "--title", "G2", "--tags", "blue,big"]);
    runCtx(tmp, ["add", "nodes/g3", "--title", "G3", "--tags", "red,small"]);
  });

  const ids = (json: string): string[] =>
    JSON.parse(json).map((d: { id: string }) => d.id).sort();

  it("intersects a grouped OR with an outer AND term", () => {
    expect(ids(runCtx(tmp, ["resolve", "(#red | #blue) + #big", "--json"])))
      .toEqual(["nodes/g1", "nodes/g2"]);
    expect(ids(runCtx(tmp, ["resolve", "#red + (#big | #small)", "--json"])))
      .toEqual(["nodes/g1", "nodes/g3"]);
  });
});

// ─── read --out output-path guard ────────────────────────────────────────────
// `--out` names a file for the rendered HTML and only applies with --html.
// Without --html the CLI renders to the terminal and writes no file, rather
// than silently emitting a bare-body file the caller didn't ask for.

describe("[regression] read --out without --html", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/page", "--title", "Page", "--body", "body text"]);
  });

  it("renders to the terminal and writes no file", () => {
    const target = join(tmp, "page.html");
    const { status, stdout } = runCtxResult(tmp, ["read", "nodes/page", "--out", target]);
    expect(status).toBe(0);
    expect(stdout).toMatch(/Page/);
    expect(existsSync(target)).toBe(false);
  });
});

// ─── ctx info ────────────────────────────────────────────────────────────────
// `info` summarizes the vault: name, path, counts by type and status, tags, and
// the CONTEXT.md preamble. --json is the machine-readable form agents consume.

describe("[regression] ctx info", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, ["add", "nodes/one", "--title", "One", "--tags", "#a", "--publish"]);
  });

  it("summarizes counts, tags and name in the human view", () => {
    const out = runCtx(tmp, ["info"]);
    expect(out).toMatch(/regression-vault/);
    expect(out).toMatch(/1 node\(s\)/);
    expect(out).toMatch(/document: 1/);
    expect(out).toMatch(/published: 1/);
    expect(out).toMatch(/#a/);
  });

  it("--json reports the same summary as a structured envelope", () => {
    const json = JSON.parse(runCtx(tmp, ["info", "--json"]));
    expect(json.total).toBe(1);
    expect(json.by_type).toEqual({ document: 1 });
    expect(json.by_status).toEqual({ published: 1 });
    expect(json.tags).toEqual(["#a"]);
    expect(json.config.name).toBe("regression-vault");
    expect(typeof json.vault_path).toBe("string");
  });
});

// ─── ctx skill show / install ────────────────────────────────────────────────
// A `type: skill` node renders into an agent-harness SKILL.md. `show` prints an
// offline snapshot; `install` prints a loader that fetches the node at runtime
// and, without --write, touches nothing outside the vault. --dry-run keeps the
// external-write guard honest.

describe("[regression] ctx skill show / install", () => {
  beforeEach(() => {
    initVault(tmp);
    runCtx(tmp, [
      "add", "nodes/deploy-skill", "--type", "skill",
      "--title", "Deploy Skill", "--trigger", "when deploying",
      "--body", "Do the deploy steps.",
    ]);
  });

  it("show renders the skill node as a SKILL.md for the harness", () => {
    const out = runCtx(tmp, ["skill", "show", "nodes/deploy-skill", "--scope", "project"]);
    expect(out).toMatch(/name: deploy-skill/);
    expect(out).toMatch(/description: "when deploying"/);
    expect(out).toMatch(/Do the deploy steps\./);
    expect(out).toMatch(/skills[\\/]deploy-skill[\\/]SKILL\.md/);
  });

  it("install without --write prints a loader and writes nothing outside the vault", () => {
    const out = runCtx(tmp, ["skill", "install", "nodes/deploy-skill", "--scope", "project"]);
    expect(out).toMatch(/context_skill/);
    expect(out).toMatch(/Re-run with --write to install these files\./);
    expect(existsSync(join(tmp, ".claude"))).toBe(false);
  });

  it("install --write --dry-run reports the target without writing it", () => {
    // The dry-run report rides the file-safety action log on stderr, which is
    // what keeps it off stdout (spec: --json output stays parseable).
    const { status, stderr } = runCtxResult(tmp, [
      "skill", "install", "nodes/deploy-skill", "--scope", "project", "--write", "--dry-run",
    ]);
    expect(status).toBe(0);
    expect(stderr).toMatch(/Dry run — no files were written/);
    expect(stderr).toMatch(/skills[\\/]deploy-skill[\\/]SKILL\.md/);
    expect(existsSync(join(tmp, ".claude"))).toBe(false);
  });

  it("show on a non-existent skill id fails cleanly", () => {
    const { status, stderr } = runCtxResult(tmp, ["skill", "show", "nodes/nope", "--scope", "project"]);
    expect(status).not.toBe(0);
    expect(stderr).toMatch(/DOCUMENT_NOT_FOUND/);
    expect(stderr).not.toMatch(/\n\s+at /);
  });
});

// ─── ctx validate — circular source dependency (rule 15) ─────────────────────
// Two source nodes whose `depends_on` URIs point at each other form a cycle.
// Each node is individually well-formed, so validate surfaces only the cycle,
// names the loop, and exits non-zero.

describe("[regression] ctx validate — circular source dependency", () => {
  beforeEach(() => initVault(tmp));

  const writeSource = (id: string, tool: string, dependsOn: string): void => {
    const dir = join(tmp, dirname(id));
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(tmp, `${id}.md`),
      [
        "---",
        `title: ${id}`,
        "type: source",
        "status: published",
        "source:",
        "  transport: mcp",
        "  tools:",
        `    - ${tool}`,
        "  depends_on:",
        `    - contextnest://${dependsOn}`,
        "---",
        "",
        "Body.",
        "",
      ].join("\n"),
      "utf-8",
    );
  };

  it("names the cycle and exits non-zero", () => {
    writeSource("nodes/sources/a", "foo", "nodes/sources/b");
    writeSource("nodes/sources/b", "bar", "nodes/sources/a");

    const { status, stdout } = runCtxResult(tmp, ["validate"]);
    expect(status).not.toBe(0);
    expect(stdout).toMatch(/Circular dependency detected: nodes\/sources\/a → nodes\/sources\/b → nodes\/sources\/a/);

    const json = JSON.parse(runCtxResult(tmp, ["validate", "--json"]).stdout);
    expect(json.valid).toBe(false);
    const cycle = json.errors.find((e: { path: string }) => e.path === "sources");
    expect(cycle.errors[0].rule).toBe(15);
    expect(cycle.errors[0].message).toMatch(/Circular dependency:/);
  });
});
