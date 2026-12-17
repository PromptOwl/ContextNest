/**
 * Tracker 0 — the `data: {select, fields?, limit?, board?}` arm of a view's
 * data block, and task fields on `list` blocks (engine view schema).
 *
 * Written blind from the approved examples (2026-12-16) and the public
 * interfaces. The binding JSON:
 *
 *   data: { binding: <vault ref>, as?: "table"|"json" }                       // unchanged arm
 *       | { select: <selector ≤1KiB>, fields?: TaskField[] (unique, ≤16),
 *           limit?: 1..500, board?: /^[A-Za-z0-9_-]{1,128}$/ }
 *   list: { select, fields?: (ListField | ListTaskField)[], limit? }
 *
 *   - `columns`, `rank_key` and `rank` without `board` fail validation;
 *   - mixing the two `data` arms fails.
 *
 * `excerpt` bringing `excerpt_truncated` with it is a projection note, tested
 * in Community (core EX-3, serving EX-3), not here (answers QE4).
 * `id` is not a TaskField: it is always present, so `fields:["id"]` fails
 * (answers QE3).
 *
 * Tests named `EX-n` cover the engine half of that example row (the server
 * half lives in contextnest-community test/tracker0/). Tests named `IF-n`
 * cover a public-interface rule that has no example row of its own.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { validateDocument, parseDocument, serializeDocument } from "../parser.js";
import { NestStorage } from "../storage.js";
import { GraphQueryEngine } from "../graph-query-engine.js";
import { VersionManager } from "../versioning.js";
import { createEngineApi, type OperationContext } from "../api/index.js";
import type { ContextNode, Frontmatter } from "../types.js";
import * as engine from "../index.js";

/**
 * VIEW_TASK_FIELDS, as the public interfaces list them. The engine exports
 * the list and Community imports it (answers QE2); this inlined copy is kept
 * as an independent check of the exported one (IF-0).
 */
const TASK_FIELDS = [
  "title",
  "body",
  "excerpt",
  "status",
  "stage",
  "columns",
  "rank_key",
  "rank",
  "assignee",
  "due",
  "priority",
  "parent",
  "tags",
  "ticket",
  "fields",
  "version",
  "updated_at",
] as const;
const BOARD_ONLY = ["columns", "rank_key", "rank"];
const LIST_TASK_FIELDS = ["excerpt", "stage", "assignee", "due", "priority", "parent", "ticket", "fields", "updated_at"];

const SELECT = "type:task + #tracker";
const HTML = { id: "h", html: { ref: "nodes/tracker/app", data_from: ["t"], write_to: ["t"] } };

function viewNode(view: unknown): ContextNode {
  const frontmatter = {
    title: "Board View",
    type: "view",
    status: "published",
    version: 2,
    tags: ["#view:app"],
    view,
  } as unknown as Frontmatter;
  return { id: "nodes/tracker/board-view", filePath: "", rawContent: "", frontmatter, body: "\nTracker.\n" };
}

/** The view V of the fixtures, with the `t` block's data replaced. */
const withData = (data: unknown) => ({ blocks: [{ id: "t", data }, HTML] });

function errorsFor(view: unknown): string {
  return validateDocument(viewNode(view))
    .errors.map((e) => `${e.field ?? ""} ${e.message}`)
    .join("\n");
}

describe("Tracker 0 — VIEW_TASK_FIELDS export", () => {
  it("IF-0 the engine exports VIEW_TASK_FIELDS: title, body, excerpt, status, stage, columns, rank_key, rank, assignee, due, priority, parent, tags, ticket, fields, version, updated_at", () => {
    const exported = (engine as Record<string, unknown>).VIEW_TASK_FIELDS;
    expect(Array.isArray(exported), "VIEW_TASK_FIELDS is exported from the engine entry").toBe(true);
    expect([...(exported as string[])]).toEqual([...TASK_FIELDS]);
  });
});

describe("Tracker 0 — data {select} arm: validation", () => {
  it('EX-1 engine: V\'s layout [{id:"t", data:{select:"type:task + #tracker"}}, {id:"h", html:{ref:"nodes/tracker/app", data_from:["t"], write_to:["t"]}}] validates', () => {
    expect(errorsFor(withData({ select: SELECT }))).toBe("");
  });

  it('EX-4 engine: the layout may set fields:["title","body"]', () => {
    expect(errorsFor(withData({ select: SELECT, fields: ["title", "body"] }))).toBe("");
  });

  it('EX-6 engine: the layout may set fields:["title","due"]', () => {
    expect(errorsFor(withData({ select: SELECT, fields: ["title", "due"] }))).toBe("");
  });

  it('EX-7 engine: the select "type:task + #nothing" validates (it parses; it just matches nothing)', () => {
    expect(errorsFor(withData({ select: "type:task + #nothing" }))).toBe("");
  });

  it('EX-14 engine: the layout may set board:"b-1", and with it columns, rank_key and rank', () => {
    expect(errorsFor(withData({ select: SELECT, board: "b-1" }))).toBe("");
    expect(errorsFor(withData({ select: SELECT, board: "b-1", fields: ["title", "columns", "rank_key", "rank"] }))).toBe("");
  });

  it("EX-17 engine: limit:2 validates", () => {
    expect(errorsFor(withData({ select: SELECT, limit: 2 }))).toBe("");
  });

  it("EX-18 engine: no limit validates (the server caps it at 500)", () => {
    expect(errorsFor(withData({ select: SELECT }))).toBe("");
  });

  it("IF-1 every VIEW_TASK_FIELDS name is accepted in fields (with board, for the board-only three)", () => {
    expect(TASK_FIELDS).toHaveLength(17);
    for (const f of TASK_FIELDS) {
      const extra = BOARD_ONLY.includes(f) ? { board: "b-1" } : {};
      expect(errorsFor(withData({ select: SELECT, fields: [f], ...extra })), f).toBe("");
    }
  });

  it("IF-2 fields is a closed set: an unknown name, a prototype key or a wrong case fails", () => {
    expect(errorsFor(withData({ select: SELECT, fields: ["title"] }))).toBe("");
    for (const f of ["author", "collaborators", "last_edit", "constructor", "__proto__", "toString", "Title"]) {
      expect(errorsFor(withData({ select: SELECT, fields: [f] })), f).not.toBe("");
    }
  });

  it("IF-3 fields must be unique: a duplicate name fails", () => {
    expect(errorsFor(withData({ select: SELECT, fields: ["title", "due"] }))).toBe("");
    expect(errorsFor(withData({ select: SELECT, fields: ["title", "title"] }))).not.toBe("");
  });

  it("IF-3b fields holds at most 16 names: 16 distinct pass, all 17 fail", () => {
    expect(errorsFor(withData({ select: SELECT, board: "b-1", fields: TASK_FIELDS.slice(0, 16) }))).toBe("");
    expect(errorsFor(withData({ select: SELECT, board: "b-1", fields: TASK_FIELDS.slice(1) }))).toBe("");
    expect(errorsFor(withData({ select: SELECT, board: "b-1", fields: [...TASK_FIELDS] }))).not.toBe("");
  });

  it('IF-3c id is not a TaskField (it is always present): fields:["id"] and fields:["title","id"] fail', () => {
    expect(errorsFor(withData({ select: SELECT, fields: ["title"] }))).toBe("");
    expect(errorsFor(withData({ select: SELECT, fields: ["id"] }))).not.toBe("");
    expect(errorsFor(withData({ select: SELECT, fields: ["title", "id"] }))).not.toBe("");
  });

  it("IF-4 columns, rank_key and rank without board fail validation", () => {
    for (const f of BOARD_ONLY) {
      expect(errorsFor(withData({ select: SELECT, board: "b-1", fields: ["title", f] })), `${f} with board`).toBe("");
      expect(errorsFor(withData({ select: SELECT, fields: ["title", f] })), f).not.toBe("");
    }
  });

  it("IF-5 mixing the two data arms fails", () => {
    expect(errorsFor(withData({ select: SELECT }))).toBe("");
    expect(errorsFor(withData({ binding: "nodes/bindings/sheet", select: SELECT }))).not.toBe("");
    expect(errorsFor(withData({ binding: "nodes/bindings/sheet", fields: ["title"] }))).not.toBe("");
    expect(errorsFor(withData({ binding: "nodes/bindings/sheet", board: "b-1" }))).not.toBe("");
    expect(errorsFor(withData({ binding: "nodes/bindings/sheet", limit: 5 }))).not.toBe("");
    expect(errorsFor(withData({ select: SELECT, as: "table" }))).not.toBe("");
  });

  it("IF-6 limit is an integer 1..500", () => {
    expect(errorsFor(withData({ select: SELECT, limit: 1 }))).toBe("");
    expect(errorsFor(withData({ select: SELECT, limit: 500 }))).toBe("");
    for (const bad of [0, 501, -1, 2.5, "2"]) {
      expect(errorsFor(withData({ select: SELECT, limit: bad })), String(bad)).not.toBe("");
    }
  });

  it("IF-7 board matches /^[A-Za-z0-9_-]{1,128}$/", () => {
    expect(errorsFor(withData({ select: SELECT, board: "b-1" }))).toBe("");
    expect(errorsFor(withData({ select: SELECT, board: "A_z-9".padEnd(128, "x") }))).toBe("");
    for (const bad of ["", "x".repeat(129), "b 1", "b/1", "../b", "https://evil.test", "b-1;drop"]) {
      expect(errorsFor(withData({ select: SELECT, board: bad })), JSON.stringify(bad)).not.toBe("");
    }
  });

  it("IF-8 the selector is at most 1 KiB and must parse", () => {
    const long = `#${"a".repeat(1100)}`;
    expect(errorsFor(withData({ select: long }))).not.toBe("");
    expect(errorsFor(withData({ select: "#tracker +" }))).toMatch(/rule 34/);
    expect(errorsFor(withData({ select: "" }))).not.toBe("");
  });

  it("IF-9 no URL or credential rides inside a select data block (strict, rule 33)", () => {
    expect(errorsFor(withData({ select: SELECT }))).toBe("");
    expect(errorsFor(withData({ select: SELECT, url: "https://evil.test" }))).not.toBe("");
    expect(errorsFor(withData({ select: SELECT, headers: { authorization: "x" } }))).not.toBe("");
  });

  it("IF-10 html write_to may name a select data block (rule 35)", () => {
    expect(errorsFor(withData({ select: SELECT }))).toBe("");
    // …and still not a non-data block.
    expect(
      errorsFor({ blocks: [{ id: "m", md: { ref: "nodes/x" } }, { id: "h", html: { ref: "nodes/tracker/app", write_to: ["m"] } }] }),
    ).toMatch(/rule 35/);
  });

  it("IF-11 regression: the unchanged binding arm still validates", () => {
    expect(errorsFor(withData({ binding: "nodes/bindings/sheet", as: "table" }))).toBe("");
    expect(errorsFor(withData({ binding: "nodes/bindings/sheet" }))).toBe("");
  });

  it("IF-12 a select data block round-trips through serialize/parse", () => {
    const view = withData({ select: SELECT, fields: ["title", "due"], limit: 50, board: "b-1" });
    const node = viewNode(view);
    const parsed = parseDocument("nodes/tracker/board-view.md", serializeDocument(node), node.id);
    expect(parsed.frontmatter.view).toEqual(view);
    expect(validateDocument(parsed).errors).toEqual([]);
  });
});

describe("Tracker 0 — list task fields", () => {
  it('EX-19 engine: a list block {select:"#tracker", fields:["title","assignee","due"]} validates', () => {
    expect(errorsFor({ blocks: [{ id: "l", list: { select: "#tracker", fields: ["title", "assignee", "due"] } }] })).toBe("");
  });

  it("IF-13 every ListTaskField name is accepted on a list block", () => {
    for (const f of LIST_TASK_FIELDS) {
      expect(errorsFor({ blocks: [{ list: { select: "#tracker", fields: ["title", f] } }] }), f).toBe("");
    }
  });

  it("IF-14 board-only and body fields are not list fields", () => {
    expect(errorsFor({ blocks: [{ list: { select: "#tracker", fields: ["title", "due"] } }] })).toBe("");
    for (const f of ["columns", "rank_key", "rank", "body"]) {
      expect(errorsFor({ blocks: [{ list: { select: "#tracker", fields: [f] } }] }), f).not.toBe("");
    }
  });
});

describe("Tracker 0 — context_create of a view with a select data block", () => {
  let ctx: OperationContext;
  let dir: string;
  const api = createEngineApi();

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "contextnest-view-task-"));
    const storage = new NestStorage(dir);
    ctx = {
      storage,
      query: new GraphQueryEngine(storage),
      versions: new VersionManager(storage),
      actor: "ed@t.test",
    };
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('EX-82 engine: context_create a view with view:{blocks:[{id:"t", data:{select:"type:task + #tracker", board:"b-1"}}, {id:"h", html:{ref:"nodes/tracker/app", data_from:["t"], write_to:["t"]}}]} is created', async () => {
    const view = {
      blocks: [
        { id: "t", data: { select: "type:task + #tracker", board: "b-1" } },
        { id: "h", html: { ref: "nodes/tracker/app", data_from: ["t"], write_to: ["t"] } },
      ],
    };
    const created = await api.run<{ id: string; version: number }>(
      "context_create",
      { title: "Board View", content: "Tracker.", type: "view", view },
      ctx,
    );
    const stored = await ctx.storage.readDocument(created.id);
    expect(stored?.frontmatter.type).toBe("view");
    expect(stored?.frontmatter.view).toEqual(view);
  });

  it("IF-15 context_create takes rank with a board and refuses rank without one", async () => {
    const make = (data: Record<string, unknown>, title: string) =>
      api.run("context_create", { title, content: "x", type: "view", view: { blocks: [{ id: "t", data }] } }, ctx);
    await expect(make({ select: "type:task", board: "b-1", fields: ["rank"] }, "Good View")).resolves.toBeTruthy();
    await expect(make({ select: "type:task", fields: ["rank"] }, "Bad View")).rejects.toThrow();
  });
});
