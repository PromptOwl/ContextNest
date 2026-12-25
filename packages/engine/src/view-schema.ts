/**
 * The `view` frontmatter block (§1.12, §13.5 rules 32–36).
 *
 * Kept out of schemas.ts only because it needs the selector parser to check
 * `select` strings (rule 34); schemas.ts imports it like any other block.
 *
 * Strict at every level, unlike the source and pdf blocks: those parse files
 * already on disk and tolerate extra keys, but the point of a view block is
 * that nothing executable rides inside it. An unknown key is how a `url`,
 * `headers` or `token` would get in, so unknown keys are refused, and every
 * field that names something to fetch must be a vault reference (rule 33).
 * Live data reaches a view only through a binding NODE the `data`/`metric`
 * block names — governed on its own — never through the view itself.
 */

import { z } from "zod";
import { parseSelector } from "./selector/parser.js";
import type { ViewMeta } from "./types.js";

export const VIEW_BLOCK_KINDS = [
  "md",
  "list",
  "summary",
  "html",
  "table",
  "kpi",
  "chart",
  "callout",
  "metric",
  "data",
] as const;

export const VIEW_RENDER_MODES = ["live-approved", "pinned"] as const;
export const VIEW_AUDIENCES = ["human", "agent"] as const;
export const VIEW_LAYOUTS = ["stack", "grid"] as const;
/** What a `list` block may show per member — a closed set, like every other field here. */
export const VIEW_LIST_FIELDS = ["id", "title", "version", "status", "tags"] as const;
/**
 * What a task-bound `data` block (`{select, fields?}`) may ask for per task.
 * `id` is not in it: every row carries its id. The host projects each name.
 */
export const VIEW_TASK_FIELDS = [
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
/** Task fields that only mean something on a board, so they need `board`. */
export const VIEW_TASK_BOARD_FIELDS = ["columns", "rank_key", "rank"] as const;
/** Task fields a `list` block may add to {@link VIEW_LIST_FIELDS}: no board, no full body. */
export const VIEW_LIST_TASK_FIELDS = [
  "excerpt",
  "stage",
  "assignee",
  "due",
  "priority",
  "parent",
  "ticket",
  "fields",
  "updated_at",
] as const;
/** The longest `select` a task-bound `data` block takes. */
export const VIEW_TASK_SELECT_MAX = 1024;
/** The most fields a task-bound `data` block may name. */
export const VIEW_TASK_FIELDS_MAX = 16;

/** A block id: what `from` / `data_from` / `write_to` point at. */
const BLOCK_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

/**
 * True when `ref` names something inside this vault: a node path
 * (`nodes/finance/arr`) or a `contextnest://` URI. Anything carrying another
 * scheme (`https:`, `javascript:`, `data:`), a scheme-relative `//host`, an
 * absolute or Windows path, or a `..` segment is not. Nor is a URI suffix:
 * `@N` is a CHECKPOINT pin in §4 and `#section` an anchor — a view pins a
 * node's version through the block's own `version` field instead.
 */
export function isVaultRef(ref: string): boolean {
  const path = ref.startsWith("contextnest://") ? ref.slice("contextnest://".length) : ref;
  if (path.length === 0) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path)) return false;
  if (path.startsWith("/") || path.includes("\\") || path.includes("@") || path.includes("#")) return false;
  return !path.split("/").some((seg) => seg === "" || seg === ".." || seg === ".");
}

const vaultRef = (field: string) =>
  z
    .string()
    .min(1)
    .refine(
      isVaultRef,
      `${field} must be a vault reference (a node path or contextnest:// URI, no @pin or #anchor — pin with \`version\`), not a URL (§13 rule 33)`,
    );

const selector = z
  .string()
  .min(1)
  .superRefine((value, ctx) => {
    try {
      parseSelector(value);
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `select is not a valid selector: ${(err as Error).message} (§13 rule 34)`,
      });
    }
  });

const closedEnum = <T extends readonly [string, ...string[]]>(values: T, label: string) =>
  z.enum(values as unknown as [string, ...string[]], {
    errorMap: () => ({ message: `${label} entries must be one of ${values.join(", ")} (§13 rule 33)` }),
  });

const LIST_FIELD_NAMES = [...VIEW_LIST_FIELDS, ...VIEW_LIST_TASK_FIELDS] as const;

/** `data` bound to a vault binding node: rows from a table or JSON. */
const dataBindingSchema = z.object({ binding: vaultRef("data.binding"), as: z.enum(["table", "json"]).optional() }).strict();

/** `data` bound to the tasks a selector matches; the host reads them for the viewer. */
const dataSelectSchema = z
  .object({
    select: selector.refine((v) => v.length <= VIEW_TASK_SELECT_MAX, {
      message: `data.select is at most ${VIEW_TASK_SELECT_MAX} characters`,
    }),
    fields: z
      .array(closedEnum(VIEW_TASK_FIELDS, "data.fields"))
      .max(VIEW_TASK_FIELDS_MAX)
      .refine((f) => new Set(f).size === f.length, { message: "data.fields entries must be unique" })
      .optional(),
    limit: z.number().int().min(1).max(500).optional(),
    board: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,128}$/, "data.board must be a board id (1 to 128 letters, digits, _ or -)")
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.board !== undefined) return;
    for (const f of data.fields ?? []) {
      if ((VIEW_TASK_BOARD_FIELDS as readonly string[]).includes(f)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `data.fields "${f}" needs a board`, path: ["fields"] });
      }
    }
  });

/**
 * One of the two `data` arms, chosen by `select`: a block that names `select`
 * is task-bound and may carry nothing of the binding arm, and the reverse. A
 * real union, so a JSON Schema of the view (MCP tool inputs) shows both arms;
 * a refusal reports the issues of the arm the block chose, not the union's,
 * each behind its field name (the union's own path stops at `data`).
 */
const dataSchema = z.union([dataSelectSchema, dataBindingSchema], {
  errorMap: (issue, ctx) => {
    if (issue.code !== z.ZodIssueCode.invalid_union) return { message: ctx.defaultError };
    const value = ctx.data as unknown;
    const isSelect = typeof value === "object" && value !== null && "select" in value;
    const arm = issue.unionErrors[isSelect ? 0 : 1];
    if (!arm) return { message: ctx.defaultError };
    const named = arm.issues.map((i) => [...i.path.slice(issue.path.length), i.message].join(": "));
    return { message: named.join("; ") };
  },
});

const blockRef = z.string().regex(BLOCK_ID_PATTERN, "must name a block id");

const KIND_SCHEMAS: Record<(typeof VIEW_BLOCK_KINDS)[number], z.ZodTypeAny> = {
  md: z.object({ ref: vaultRef("md.ref"), version: z.number().int().min(1).optional() }).strict(),
  list: z
    .object({
      select: selector,
      fields: z.array(closedEnum(LIST_FIELD_NAMES, "list.fields")).optional(),
      limit: z.number().int().min(1).max(500).optional(),
    })
    .strict(),
  summary: z
    .object({
      select: selector,
      style: z.enum(["brief", "detailed"]).optional(),
      max_nodes: z.number().int().min(1).max(200).optional(),
    })
    .strict(),
  html: z
    .object({ ref: vaultRef("html.ref"), data_from: z.array(blockRef).optional(), write_to: z.array(blockRef).optional() })
    .strict(),
  table: z.object({ from: blockRef, title: z.string().optional() }).strict(),
  kpi: z.object({ from: blockRef, title: z.string().optional() }).strict(),
  chart: z.object({ from: blockRef, title: z.string().optional() }).strict(),
  callout: z.object({ text: z.string().min(1), tone: z.enum(["info", "warning"]).optional() }).strict(),
  metric: z.object({ ref: vaultRef("metric.ref") }).strict(),
  data: dataSchema,
};

/** The one kind a block declares, or null when it declares none or several. */
export function blockKind(block: Record<string, unknown>): (typeof VIEW_BLOCK_KINDS)[number] | null {
  const keys = Object.keys(block).filter((k) => k !== "id");
  if (keys.length !== 1) return null;
  return (VIEW_BLOCK_KINDS as readonly string[]).includes(keys[0])
    ? (keys[0] as (typeof VIEW_BLOCK_KINDS)[number])
    : null;
}

// Each kind is a declared (optional) property, so a JSON Schema of the view
// (MCP tool inputs) shows every kind's shape; the refinement below keeps the
// one-kind rule.
const kindProperties = Object.fromEntries(
  VIEW_BLOCK_KINDS.map((k) => [k, KIND_SCHEMAS[k].optional()]),
) as z.ZodRawShape;

const blockSchema = z
  .object({
    id: z.string().regex(BLOCK_ID_PATTERN, "block id must start with a letter (letters, digits, _ or -)").optional(),
    ...kindProperties,
  })
  .catchall(z.unknown())
  .superRefine((block, ctx) => {
    const kind = blockKind(block);
    if (!kind) {
      const keys = Object.keys(block).filter((k) => k !== "id");
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          `a block declares exactly one kind (one of ${VIEW_BLOCK_KINDS.join(", ")}), ` +
          `got ${keys.length ? keys.map((k) => JSON.stringify(k)).join(", ") : "none"} (§13 rule 32)`,
      });
    }
  });

/** Block ids a block reads from: `table`/`kpi`/`chart` `from`, `html` `data_from`. */
function readsFrom(block: Record<string, unknown>): string[] {
  const kind = blockKind(block);
  const opts = (kind ? block[kind] : undefined) as Record<string, unknown> | undefined;
  if (!opts) return [];
  if (typeof opts.from === "string") return [opts.from];
  if (Array.isArray(opts.data_from)) return opts.data_from.filter((v): v is string => typeof v === "string");
  return [];
}

// Typed to ViewMeta: blocks are checked kind-by-kind in a refinement, so the
// inferred shape would be a loose record and nothing downstream could use it.
export const viewMetaSchema: z.ZodType<ViewMeta, z.ZodTypeDef, unknown> = z
  .object({
    render: z.enum(VIEW_RENDER_MODES).optional(),
    audience: z.array(z.enum(VIEW_AUDIENCES)).min(1).optional(),
    layout: z.enum(VIEW_LAYOUTS).optional(),
    blocks: z
      .array(blockSchema)
      .describe(
        "Ordered blocks. Each is an object with an optional `id` and exactly ONE kind: " +
          "{md:{ref,version?}} a node's body · {list:{select,fields?,limit?}} nodes matching a selector · " +
          "{summary:{select,style?:brief|detailed,max_nodes?}} · {html:{ref,data_from?:[blockId],write_to?:[blockId]}} an artifact node ·" +
          "{table|kpi|chart:{from:blockId,title?}} · {callout:{text,tone?:info|warning}} · {metric:{ref}} · " +
          "{data:{binding,as?:table|json}} rows from a binding node · " +
          "{data:{select,fields?,limit?:1-500,board?}} the tasks a selector matches, read as the viewer " +
          `(fields: ${VIEW_TASK_FIELDS.join("|")}; columns/rank_key/rank need board). ` +
          "ref/binding are node paths or contextnest:// URIs, never URLs; " +
          "from/data_from name an EARLIER block's id; write_to names EARLIER data blocks the artifact may write rows back to. Example: " +
          '[{"md":{"ref":"nodes/finance/commentary"}},{"id":"metrics","list":{"select":"#board-metric"}},{"table":{"from":"metrics"}}]',
      ),
  })
  .strict()
  .superRefine((view, ctx) => {
    // Rule 32: at least one block.
    if (view.blocks.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "a view must have at least one block (§13 rule 32)",
        path: ["blocks"],
      });
    }
    // Rule 36: a pinned view replays exactly, so every md block names its version.
    if (view.render === "pinned") {
      view.blocks.forEach((block, i) => {
        const md = block.md as { version?: unknown } | undefined;
        if (md && md.version === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `block ${i} is an md block without a version, and render is "pinned" (§13 rule 36)`,
            path: ["blocks", i, "md", "version"],
          });
        }
      });
    }
    // Rule 35: ids unique, and a block reads only from blocks BEFORE it — which
    // also rules out cycles without a graph walk. An html block's `write_to`
    // follows the same order and must name a `data` block: write-back is only
    // for table-backed data. It declares intent only; the host still decides
    // on every request whether the viewer may write.
    const seen = new Map<string, ReturnType<typeof blockKind>>();
    view.blocks.forEach((block, i) => {
      for (const ref of readsFrom(block)) {
        if (!seen.has(ref)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `block ${i} reads from "${ref}", which is not the id of an earlier block (§13 rule 35)`,
            path: ["blocks", i],
          });
        }
      }
      const writeTo = (block.html as { write_to?: unknown } | undefined)?.write_to;
      for (const ref of Array.isArray(writeTo) ? writeTo : []) {
        if (typeof ref !== "string") continue;
        if (!seen.has(ref)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `block ${i} writes to "${ref}", which is not the id of an earlier block (§13 rule 35)`,
            path: ["blocks", i, "html", "write_to"],
          });
        } else if (seen.get(ref) !== "data") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `block ${i} writes to "${ref}", which is not a data block (§13 rule 35)`,
            path: ["blocks", i, "html", "write_to"],
          });
        }
      }
      if (typeof block.id === "string") {
        if (seen.has(block.id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `block id "${block.id}" is used more than once (§13 rule 35)`,
            path: ["blocks", i, "id"],
          });
        } else {
          seen.set(block.id, blockKind(block));
        }
      }
    });
  }) as unknown as z.ZodType<ViewMeta, z.ZodTypeDef, unknown>;
