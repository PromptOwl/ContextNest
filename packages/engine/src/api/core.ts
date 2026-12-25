/**
 * `core` capability namespace — the read/query/list/create/update/search
 * operations. This is the near-total overlap set between the Community
 * `context_*` MCP tools and the OSS mcp-server (`read_document`, `resolve`,
 * `list_documents`, `create_document`, `update_document`, `search`).
 *
 * The `context_*` names are canonical (PRD §3); OSS legacy names are captured
 * as `aliases` so a binding can expose them as deprecated for the migration
 * window.
 *
 * Schemas compose the engine's existing domain schemas (`frontmatterSchema`,
 * `NODE_TYPES`, `STATUSES`, tag pattern) rather than duplicating them — one
 * source for both the on-disk format and the wire contract.
 */
import { z } from "zod";
import { SELECTOR_GRAMMAR } from "../selector/grammar.js";
import {
  NODE_TYPES,
  STATUSES,
  WRITABLE_STATUSES,
  FORGET_REASON_CODES,
  frontmatterSchema,
  pdfMetaSchema,
  sourceMetaSchema,
  tagSchema as tag,
  archivedMetaSchema,
} from "../schemas.js";
import { HARNESSES, INSTALL_MODES, INSTALL_SCOPES } from "../skills.js";
import { viewMetaSchema } from "../view-schema.js";
import { SEARCH_MODES } from "../semantic/config.js";
import { clientField, clientMetadataSchema } from "./client.js";
import type { OperationDescriptor } from "./types.js";

/**
 * Present on a served node ONLY when it failed integrity verification (live
 * body vs its checksum, or its own version chain). The node is still served;
 * `warning` is the line an agent must heed before repeating any value from it.
 */
const integrityVerdict = z.object({
  status: z.literal("failed"),
  checks: z.array(z.string()),
  warning: z.string(),
});

/**
 * Who last edited the document (spec §9.5): the newest version-history entry
 * that is an edit, read back from §6.2. `edited_by` is the human (or service
 * account) accountable for the write and always comes first; `client.agent` is
 * the agent that made the call and never stands in for the human. Entries by a
 * `system:` author (a seed snapshot, a host's auto-publish bump) are not edits
 * and are skipped.
 *
 * Present only when the HOST allows its caller to see people
 * (`OperationContext.showEditors`) — never on a caller's say-so — so a host
 * that serves public readers leaks nothing by upgrading.
 */
export const lastEditSchema = z.object({
  version: z.number().int().describe("The history entry that is the last edit"),
  edited_by: z.string().describe("The human (or service account) accountable for the edit"),
  edited_by_system: z
    .string()
    .optional()
    .describe("Display name when edited_by is a system account. Host-supplied; the engine never sets it"),
  edited_at: z.string().describe("ISO-8601 time of the edit"),
  client: clientMetadataSchema
    .optional()
    .describe("Caller metadata the write supplied (§9.4); client.agent is the agent that made the call"),
});

/** A node as returned in list/query summaries (body optional/trimmed). */
const nodeSummary = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().optional(),
  type: z.enum(NODE_TYPES).default("document"),
  status: z.enum(STATUSES).default("draft"),
  tags: z.array(tag).optional(),
  body: z.string().optional(),
  // Whole frontmatter, on request. Summaries carry the fields a browser needs;
  // a caller that renders or gates the document needs the rest (version,
  // author, timestamps, metadata) and would otherwise re-read every file.
  frontmatter: frontmatterSchema.optional(),
  // Source nodes carry their `source` block so agents can hydrate them
  // (spec §1.9, §5). Present only for type:"source".
  source: z.record(z.unknown()).optional(),
  // PDF nodes carry their `pdf` block (spec §1.11) so a listing can show the
  // page count / scan warning and link the binary without a second read.
  // Present only for type:"pdf".
  pdf: pdfMetaSchema.optional(),
  integrity: integrityVerdict.optional(),
  // Who last edited it (§9.5). context_list fills it with include_last_edit.
  last_edit: lastEditSchema.optional(),
});

/** A fully-loaded document. */
const documentPayload = z.object({
  id: z.string(),
  frontmatter: frontmatterSchema,
  integrity: integrityVerdict.optional(),
  // Who made the version served (§9.5). context_get fills it.
  last_edit: lastEditSchema.optional(),
  body: z.string(),
  /** Exact stored bytes, frontmatter block included. Only with `include_raw`. */
  raw: z.string().optional(),
  /** Only with `verify_checksum`, and only when the live bytes have drifted. */
  pendingChange: z
    .object({
      suggestion_id: z.string(),
      detected_at: z.string(),
      source: z.string(),
      proposed_hash: z.string(),
    })
    .optional(),
});

/** Address a single node by URI, id, or title — shared by get/delete/publish/versions. */
const nodeSelectorShape = {
  uri: z.string().optional().describe("Document URI, e.g. contextnest://nodes/api-design"),
  id: z
    .string()
    .optional()
    .describe(
      "Document id / path, exactly as stored (e.g. \"nodes/api-design\"). Not re-rooted — a flat-layout vault's ids carry no nodes/ prefix.",
    ),
  title: z.string().optional().describe("Document title"),
};
/**
 * Deliberately a plain object, NOT `.refine(one of uri/id/title)`.
 *
 * A refine makes the input a ZodEffects, which has no `.shape` — and an MCP
 * tool is registered from exactly that. The SDK accepts the undefined shape and
 * publishes a tool advertising NO parameters at all, so a client cannot tell
 * what to send. `resolveId` raises the same VALIDATION_FAILED at execution
 * time, which every transport surfaces identically.
 */
const nodeSelector = z.object({ ...nodeSelectorShape, ...clientField });

// ─── context_search ──────────────────────────────────────────────────────────

const searchOp: OperationDescriptor = {
  name: "context_search",
  namespace: "core",
  description:
    "Search published nodes (content, titles, tags, metadata), best match first. `mode`: lexical " +
    "(stemmed BM25 keyword search — the default), semantic (embedding similarity; finds paraphrases), or " +
    "hybrid (reciprocal-rank fusion of both, exact title/#tag matches pinned first). semantic/hybrid need " +
    "`search.embeddings` in the vault config and an index built with context_embed. `rerank` re-scores the " +
    "top hits with the configured reranker.",
  input: z.object({
    query: z.string().min(1).describe("Search terms"),
    limit: z.number().int().positive().optional().describe("Max results"),
    mode: z
      .enum(SEARCH_MODES)
      .optional()
      .describe("lexical | semantic | hybrid. Omitted: the vault's search.mode once an index exists, else lexical"),
    rerank: z.boolean().optional().describe("Re-score the top hits with the configured search.rerank model"),
    ...clientField,
  }),
  output: z.object({
    // Best hit first: documents matching every query term, then partial
    // matches, each tier by descending BM25 `score`.
    results: z.array(
      nodeSummary.extend({
        score: z.number().optional(),
        // Per-signal scores behind `score`: lexical = BM25, semantic = cosine,
        // rrf = fused, rerank = reranker relevance. Only those that applied.
        scores: z
          .object({
            lexical: z.number().optional(),
            semantic: z.number().optional(),
            rrf: z.number().optional(),
            rerank: z.number().optional(),
          })
          .optional(),
        // Passage rerank only: the best-matching ~300-token window of the node.
        passage: z.string().optional(),
      }),
    ),
    /** The mode that actually ran (a configured default falls back to lexical until an index exists). */
    mode: z.enum(SEARCH_MODES).optional(),
    /** semantic/hybrid: published nodes with no current vector (new/changed since the last context_embed). */
    embeddings_stale: z.number().int().nonnegative().optional(),
    // Every match before `limit` was applied, so a capped page never reads
    // as the whole answer and a caller can say "N more". Same name as the
    // hosted REST and MCP search responses.
    count: z.number().int().nonnegative(),
    // Deprecated alias of `count`, kept for clients of engine <= 2.9.x.
    total: z.number().int().optional(),
  }),
  errors: ["VALIDATION_FAILED"],
  aliases: ["search"],
};

// ─── context_embed ───────────────────────────────────────────────────────────

const embedOp: OperationDescriptor = {
  name: "context_embed",
  namespace: "core",
  description:
    "Build or refresh the vault's embedding index for semantic/hybrid context_search. Embeds PUBLISHED " +
    "nodes only (drafts and superseded versions never), keyed by node id + version + content hash, so only " +
    "new or changed nodes are re-embedded and unpublished ones are pruned. Uses the `search.embeddings` " +
    "provider in .context/config.yaml; the index lives in .context/embeddings/ (git-ignored, rebuildable).",
  input: z.object({
    rebuild: z.boolean().optional().describe("Discard the index and re-embed every published node"),
    ...clientField,
  }),
  output: z.object({
    provider: z.string(),
    model: z.string(),
    path: z.string().describe("Vault-relative index location"),
    total: z.number().int().describe("Vectors in the index after this run"),
    embedded: z.number().int().describe("Nodes sent to the provider this run"),
    reused: z.number().int().describe("Nodes whose vector was still current"),
    pruned: z.number().int().describe("Vectors dropped: node no longer published or gone"),
    dimensions: z.number().int(),
  }),
  errors: ["VALIDATION_FAILED", "CONFIG_ERROR"],
};

// ─── context_query ───────────────────────────────────────────────────────────

const traversal = z.object({
  mode: z.string(),
  hops_used: z.number().int(),
  nodes_traversed: z.number().int(),
});

const queryOp: OperationDescriptor = {
  name: "context_query",
  namespace: "core",
  description:
    `Run a selector query with graph traversal. Grammar: ${SELECTOR_GRAMMAR}`,
  input: z.object({
    query: z.string().min(1).describe("Selector query expression"),
    hops: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Graph traversal depth from matched nodes (default: 2)"),
    full: z
      .boolean()
      .optional()
      .describe("Force full-load mode, bypassing graph traversal"),
    include_drafts: z
      .boolean()
      .optional()
      .describe(
        "Include unpublished documents (default: published only). For authoring surfaces, where the point is to find the draft you are working on.",
      ),
    ...clientField,
  }),
  output: z.object({
    documents: z.array(nodeSummary),
    source_nodes: z.array(nodeSummary).optional(),
    traversal: traversal.optional(),
    /** Number of §9 access traces recorded by the query (consumed by `ctx query`). */
    trace_count: z.number().int().optional(),
  }),
  errors: ["VALIDATION_FAILED", "INVALID_SELECTOR", "INVALID_URI"],
  // "resolve" is the legacy OSS mcp-server tool name for THIS graph query — not
  // to be confused with the separate `context_resolve` op below (token-budgeted
  // full-content resolution).
  aliases: ["resolve"],
};

// ─── context_resolve ─────────────────────────────────────────────────────────

const resolveOp: OperationDescriptor = {
  name: "context_resolve",
  namespace: "core",
  description:
    `Full context resolution — run a selector and return complete node content within a token budget. Grammar: ${SELECTOR_GRAMMAR}`,
  input: z.object({
    selector: z.string().min(1).describe("Selector query string"),
    max_tokens: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Approximate token budget (default: 8000)"),
    hops: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Graph traversal depth (default: 2)"),
    ...clientField,
  }),
  output: z.object({
    documents: z.array(documentPayload),
    tokens_used: z.number().int().optional(),
    truncated: z.boolean().optional(),
  }),
  errors: ["VALIDATION_FAILED", "INVALID_SELECTOR", "INVALID_URI"],
};

// ─── context_get ─────────────────────────────────────────────────────────────

const getOp: OperationDescriptor = {
  name: "context_get",
  namespace: "core",
  description:
    "Get the full content of a single node by contextnest:// URI, id, or title. Where the server shows editors, " +
    "`last_edit` names who made the version served: the human, plus the agent that made the call.",
  // Plain object, no `.refine` — see the note on nodeSelector.
  input: z.object({
    ...nodeSelectorShape,
    include_raw: z
      .boolean()
      .optional()
      .describe(
        "Also return the exact stored bytes (frontmatter block included) as `raw`, for callers that render or re-serve the file verbatim.",
      ),
    verify_checksum: z
      .boolean()
      .optional()
      .describe(
        "Detect drift on read. When the live bytes no longer match the published checksum, the last-approved content is returned with `pendingChange` describing the difference, instead of the live bytes.",
      ),
    allow_rejected: z
      .boolean()
      .optional()
      .describe(
        "Return a rejected node instead of refusing. Reading one is not the same as republishing it — surfaces that let a steward see and revive retired documents set this.",
      ),
    ...clientField,
  }),
  output: documentPayload,
  errors: [
    "VALIDATION_FAILED",
    "DOCUMENT_NOT_FOUND",
    "INVALID_DOCUMENT_ID",
    "INVALID_URI",
    "REJECTED_DOCUMENT",
  ],
  aliases: ["read_document"],
};

// ─── context_list ────────────────────────────────────────────────────────────

const listOp: OperationDescriptor = {
  name: "context_list",
  namespace: "core",
  description:
    "Browse vault contents with optional folder, type, tag, status, or limit filters.",
  input: z.object({
    // An array as well as a single value: callers that browse a family of types
    // (every runnable type, say) would otherwise have to list, then re-filter.
    type: z
      .union([z.enum(NODE_TYPES), z.array(z.enum(NODE_TYPES))])
      .optional()
      .describe("Filter by node type, or by several"),
    tag: tag.optional().describe("Filter by tag (leading # optional, case-insensitive)"),
    // Accept status synonyms (spec §1.5.1 "implementations SHOULD accept
    // synonyms and normalize"); the executor normalizes before comparing.
    status: z
      .string()
      .optional()
      .describe("Filter by status (aliases normalized). Retired nodes are hidden unless asked for."),
    limit: z.number().int().positive().optional().describe("Max nodes to return"),
    // Narrows the CRAWL, not just the result. Filtering a whole-vault listing
    // down to one folder costs exactly as much as not filtering it.
    folder: z
      .string()
      .optional()
      .describe(
        'Read only this folder, as a path relative to the vault root — the id prefix ("nodes/gtm", not "gtm"). Empty string means the vault root itself.',
      ),
    recursive: z
      .boolean()
      .optional()
      .describe(
        "With `folder`: include subfolders (default true). Pass false for one level only, so nested folders are never read.",
      ),
    include_retired: z
      .boolean()
      .optional()
      .describe(
        "Keep retired nodes even with no status filter. For governed surfaces, where a rejected node is still something its stewards act on rather than one removed from the vault.",
      ),
    full: z
      .boolean()
      .optional()
      .describe(
        "Return each node's full frontmatter and body instead of a summary. For callers that go on to render or gate the documents themselves and would otherwise have to read them all again.",
      ),
    // Opt-in per call: one history read per row. Served only where the host
    // lets its caller see people; elsewhere the flag is accepted and ignored.
    include_last_edit: z
      .boolean()
      .optional()
      .describe(
        "Add `last_edit` to each row: who last edited it (the human, plus the agent that made the call) and when. Costs one history read per row. Omitted where the server does not show editors.",
      ),
    ...clientField,
  }),
  output: z.object({
    documents: z.array(nodeSummary),
  }),
  // `folder` is a free-form string to zod, so a `..` in it clears validation
  // and is rejected by the folder normalizer instead — a consumer generating
  // handling from this list has to know that code can arrive.
  errors: ["VALIDATION_FAILED", "INVALID_DOCUMENT_ID"],
  aliases: ["list_documents"],
};

// ─── context_folders ─────────────────────────────────────────────────────────

const foldersOp: OperationDescriptor = {
  name: "context_folders",
  namespace: "core",
  description:
    "List the vault's folders and their document counts, without reading any document.",
  input: z.object({
    folder: z
      .string()
      .optional()
      .describe(
        'List folders under this one, as a path relative to the vault root — the id prefix ("nodes/gtm", not "gtm"). Omit for the whole vault.',
      ),
    recursive: z
      .boolean()
      .optional()
      .describe(
        "Include nested folders (default true). Pass false for the immediate children only.",
      ),
    ...clientField,
  }),
  output: z.object({
    folders: z.array(
      z.object({
        path: z.string().describe("Path relative to the vault root"),
        count: z
          .number()
          .int()
          .describe("Documents directly in this folder, excluding its subfolders"),
      }),
    ),
  }),
  // No alias: aliases are a migration path off tool names that already
  // existed in the wild, and nothing ever called this one.
  // INVALID_DOCUMENT_ID for the same reason as context_list — see there.
  errors: ["VALIDATION_FAILED", "INVALID_DOCUMENT_ID"],
};

// ─── context_create ──────────────────────────────────────────────────────────

const createOp: OperationDescriptor = {
  name: "context_create",
  namespace: "core",
  description: "Create a new knowledge node in the vault.",
  input: z.object({
    title: z.string().min(1).max(200).describe("Descriptive title"),
    content: z.string().optional().describe("Markdown content body"),
    // Alias, not a second field. `body` is what the legacy create_document
    // tool and the frontmatter itself call this, so agents reach for it
    // constantly; before the runtime refused unknown keys it was dropped in
    // silence and the node was written empty.
    body: z.string().optional().describe("Alias for `content` — pass one or the other, not both"),
    description: z
      .string()
      .optional()
      .describe(
        "One-line summary stored in frontmatter. Indexed for retrieval alongside title and tags, so a node without one is markedly harder to find.",
      ),
    type: z
      .enum(NODE_TYPES)
      .optional()
      .describe(
        "Node type (default: document). Not `pdf`: a pdf node is created only by context_import_pdf, from the PDF's bytes.",
      ),
    tags: z.array(tag).optional().describe("Tags"),
    folder: z
      .string()
      .optional()
      .describe('Folder path under nodes/ (e.g. "gtm/deals"); segments are slugified'),
    metadata: z
      .record(z.unknown())
      .optional()
      .describe("Extra frontmatter metadata (e.g. a binding's scope). Merged into frontmatter.metadata."),
    id: z
      .string()
      .optional()
      .describe(
        "Explicit document id, overriding the one derived from title + folder. For callers that mint their own ids (deterministic/system nodes) or address documents by path.",
      ),
    publish: z
      .boolean()
      .optional()
      .describe(
        "Publish on create (default true). Pass false to leave the node a draft — governed surfaces use this when a write must clear review before becoming retrievable.",
      ),
    review: z
      .boolean()
      .optional()
      .describe(
        "Hold the new node for human review: it is written with status pending_review and is not retrievable until approved (context_publish / `ctx review approve`). Ignored when publish is explicitly true. Write surfaces set this from the vault's `review` setting.",
      ),
    note: z
      .string()
      .optional()
      .describe("Version-history note recorded against the publish (audit trail)."),
    status: z
      .enum(WRITABLE_STATUSES)
      .optional()
      .describe(
        "Initial lifecycle status (default draft). Only meaningful with publish:false — publishing sets `published` regardless.",
      ),
    // These assemble the `skill` block, which is REQUIRED for type:"skill" and
    // must be absent on every other type — so they cannot ride inside
    // `metadata`. Supplying `trigger` is what creates the block.
    trigger: z.string().optional().describe("Skill trigger description (required for type:skill)"),
    tools_required: z.array(z.string()).optional().describe("Tools a skill needs to run"),
    output_format: z
      .enum(["markdown", "json", "text", "code"])
      .optional()
      .describe("Skill output format"),
    // Shape-checked by frontmatter validation rather than restated here, so the
    // skill block has exactly one authoritative schema.
    inputs: z.array(z.record(z.unknown())).optional().describe("Skill input parameters"),
    guard_rails: z.array(z.string()).optional().describe("Skill execution constraints"),
    // The `source` block's counterpart to `trigger`: REQUIRED for type:"source"
    // and forbidden on every other type, so it cannot ride inside `metadata`
    // either. Without it a source node simply could not be created.
    source: sourceMetaSchema
      .strict()
      .optional()
      .describe(
        'Source block (required for type:source): how an agent fetches the live data this node stands for.',
      ),
    // Like `source`, the `view` block is required by one type and forbidden on
    // the rest, so it travels as its own field rather than inside `metadata`.
    view: viewMetaSchema
      .optional()
      .describe(
        "View block (required for type:view): the layout of blocks this view composes — md/list/summary/html/table/kpi/chart/callout/metric/data. Refs and bindings must be vault references, never URLs (§1.12).",
      ),
    ...clientField,
  }),
  output: z.object({
    id: z.string(),
    version: z.number().int().min(1),
    status: z.enum(STATUSES).describe("Resulting status — draft when publish:false, pending_review when held for review"),
    checkpoint: z
      .number()
      .int()
      .nullable()
      .describe("Checkpoint sealing the publish, or null when created as a draft"),
    held_for_review: z
      .boolean()
      .optional()
      .describe("True when the write was held for human review instead of published"),
  }),
  errors: [
    "VALIDATION_FAILED",
    "INVALID_DOCUMENT_ID",
    "DOCUMENT_ALREADY_EXISTS",
    "FORGOTTEN_DOCUMENT",
    "CONFIG_ERROR", // a structure rule (§11.1) that does not compile
    "VAULT_LOCK_TIMEOUT",
    "PENDING_CONFIRMATION",
  ],
  aliases: ["create_document"],
};

// ─── context_update ──────────────────────────────────────────────────────────

const updateOp: OperationDescriptor = {
  name: "context_update",
  namespace: "core",
  description: "Update an existing node — edit frontmatter fields and/or body, then publish.",
  // `title` is the NEW title, not a selector: every surface addresses a node by
  // id/path and sends title only to rename. Selecting by title here collided
  // with that and served no caller.
  input: z.object({
    id: z
      .string()
      .describe(
        "Id of the node to update, exactly as stored (e.g. \"nodes/api-design\"). Not re-rooted — a flat-layout vault's ids carry no nodes/ prefix.",
      ),
    title: z.string().optional().describe("New title"),
    content: z.string().optional().describe("New content (replaces body)"),
    body: z.string().optional().describe("Alias for `content` — pass one or the other, not both"),
    description: z
      .string()
      .optional()
      .describe(
        "New one-line summary for frontmatter. An empty string removes it. Indexed for retrieval alongside title and tags.",
      ),
    append: z.string().optional().describe("Content to append"),
    tags: z.array(tag).optional().describe("New tags (replaces existing)"),
    metadata: z
      .record(z.unknown())
      .optional()
      .describe(
        "Frontmatter metadata to merge into frontmatter.metadata. A null value clears that key.",
      ),
    status: z
      .enum(WRITABLE_STATUSES)
      .optional()
      .describe(
        "New lifecycle status. Canonical values only — normalize aliases with `normalizeStatus` before calling. Not `forgotten`: that is set only by context_forget, which erases the content.",
      ),
    note: z
      .string()
      .optional()
      .describe("Version-history note recorded against the publish (audit trail)."),
    publish: z
      .boolean()
      .optional()
      .describe(
        "Publish the edit (default true). Defaults to FALSE when `status` names a non-published lifecycle value — those are metadata transitions, not content releases. An explicit value always wins.",
      ),
    review: z
      .boolean()
      .optional()
      .describe(
        "Hold the edit for human review instead of publishing it. An edit to a PUBLISHED node is staged under _suggestions/ (the published version keeps serving; a later held edit builds on it and supersedes it); any other node is written in place with status pending_review. Approve with `ctx review approve` or the context_review tool. Ignored when publish is explicitly true. Write surfaces set this from the vault's `review` setting.",
      ),
    version: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "Explicit version to stamp, for governed callers that assign version numbers themselves (a draft revision awaiting review). Ignored when publishing, which assigns the version.",
      ),
    // Re-typing and the typed blocks travel together: source/skill blocks are
    // required by one type and forbidden on the others, so a node can only be
    // re-typed if its block is added or dropped in the SAME call. Freezing a
    // block at creation is the trap `description` was in before this PR.
    type: z
      .enum(NODE_TYPES)
      .optional()
      .describe(
        "New node type. Converting to or from source/skill/view needs that type's block in the same call — `source` for a source node, `trigger` for a skill node, `view` for a view node. Nothing converts to or from `pdf`: pdf nodes come only from context_import_pdf.",
      ),
    source: sourceMetaSchema
      .strict()
      .optional()
      .describe(
        "Replacement source block, for a node that is (or is becoming) type:source. Replaces the block wholesale.",
      ),
    // Like `source`, the `view` block is required by one type and forbidden on
    // the rest, so it travels as its own field rather than inside `metadata`.
    view: viewMetaSchema
      .optional()
      .describe(
        "Replacement view block, for a node that is (or is becoming) type:view. Replaces the block wholesale.",
      ),
    trigger: z
      .string()
      .optional()
      .describe("New skill trigger, for a node that is (or is becoming) type:skill"),
    tools_required: z.array(z.string()).optional().describe("New tools a skill needs to run"),
    output_format: z
      .enum(["markdown", "json", "text", "code"])
      .optional()
      .describe("New skill output format"),
    inputs: z.array(z.record(z.unknown())).optional().describe("New skill input parameters"),
    guard_rails: z.array(z.string()).optional().describe("New skill execution constraints"),
    ...clientField,
  }),
  output: z.object({
    id: z.string(),
    version: z.number().int().min(1),
    status: z
      .enum(STATUSES)
      .describe("Resulting status — `published` unless the edit stayed a draft; `pending_review` when held for review"),
    checkpoint: z
      .number()
      .int()
      .nullable()
      .describe("Checkpoint sealing the publish, or null when the edit did not publish"),
    held_for_review: z
      .boolean()
      .optional()
      .describe("True when the edit was held for human review instead of published"),
    suggestion_id: z
      .string()
      .optional()
      .describe("The staged hold's id, when an edit to a published node was held for review"),
  }),
  errors: [
    "VALIDATION_FAILED",
    "DOCUMENT_NOT_FOUND",
    "INVALID_DOCUMENT_ID",
    "REJECTED_DOCUMENT",
    "FORGOTTEN_DOCUMENT",
    "CONFIG_ERROR", // a structure rule (§11.1) that does not compile
    "VAULT_LOCK_TIMEOUT",
  ],
  aliases: ["update_document"],
};

// ─── context_publish ─────────────────────────────────────────────────────────

const publishOp: OperationDescriptor = {
  name: "context_publish",
  namespace: "core",
  description:
    "Publish a node: bump version, compute checksum, seal a version entry + checkpoint.",
  input: z.object({
    ...nodeSelectorShape,
    note: z
      .string()
      .optional()
      .describe("Version-history note recorded against the publish (audit trail)."),
    ...clientField,
  }),
  output: z.object({
    id: z.string(),
    version: z.number().int().min(1),
    checkpoint: z
      .number()
      .int()
      .min(1)
      .nullable()
      .describe("The checkpoint this publish sealed; null when the host seals later (deferred)"),
    chain_hash: z.string().describe("Hash chaining this version to the one before it"),
  }),
  errors: [
    "VALIDATION_FAILED",
    "DOCUMENT_NOT_FOUND",
    "INVALID_DOCUMENT_ID",
    "INVALID_URI",
    "REJECTED_DOCUMENT",
    "FORGOTTEN_DOCUMENT",
    "VAULT_LOCK_TIMEOUT",
  ],
  aliases: ["publish_document"],
};

// ─── context_delete ──────────────────────────────────────────────────────────

const deleteOp: OperationDescriptor = {
  name: "context_delete",
  namespace: "core",
  description:
    "Delete a node and its version history from the vault. Records who deleted it, when and why in the forget audit log (hashes only, never content); the path stays reusable. Pass `purge: true` to delete without that record. To erase content while keeping the audit trail verifiable, use context_forget instead.",
  input: z.object({
    ...nodeSelectorShape,
    reason_code: z
      .enum(FORGET_REASON_CODES)
      .optional()
      .describe("Reason recorded in the audit log (default user_request). A closed code, never free text."),
    requested_by: z
      .string()
      .optional()
      .describe("Who asked for the deletion (an identity, recorded in the audit log)."),
    purge: z
      .boolean()
      .optional()
      .describe(
        "Delete WITHOUT an audit record (default false).",
      ),
    ...clientField,
  }),
  output: z.object({
    id: z.string(),
    title: z.string().describe("Title of the deleted node, read before removal"),
    deleted: z.literal(true),
    tombstoned: z
      .boolean()
      .optional()
      .describe("True when the deletion was recorded in the audit log; false for a purge"),
  }),
  errors: [
    "VALIDATION_FAILED",
    "DOCUMENT_NOT_FOUND",
    "INVALID_DOCUMENT_ID",
    "INVALID_URI",
    "CONFIG_ERROR", // a structure rule (§11.1) that does not compile
    "VAULT_LOCK_TIMEOUT",
  ],
  aliases: ["delete_document"],
};

// ─── context_archive / context_unarchive / context_move ──

const archiveOp: OperationDescriptor = {
  name: "context_archive",
  namespace: "core",
  description:
    "Archive a node: out of default lists and retrieval, with its version history kept, until context_unarchive restores it (§1.13). Refused while a review is pending.",
  input: z.object({
    ...nodeSelectorShape,
    reason: z.string().optional().describe("Why it was archived, recorded on the node"),
    ...clientField,
  }),
  output: z.object({
    id: z.string(),
    status: z.literal("rejected"),
    archived: archivedMetaSchema,
  }),
  errors: [
    "VALIDATION_FAILED",
    "DOCUMENT_NOT_FOUND",
    "FORGOTTEN_DOCUMENT",
    "INVALID_DOCUMENT_ID",
    "INVALID_URI",
    "VAULT_LOCK_TIMEOUT",
  ],
};

const unarchiveOp: OperationDescriptor = {
  name: "context_unarchive",
  namespace: "core",
  description: "Bring an archived node back in the status it was archived from (§1.13).",
  input: z.object({ ...nodeSelectorShape, ...clientField }),
  output: z.object({ id: z.string(), status: z.string() }),
  errors: ["VALIDATION_FAILED", "DOCUMENT_NOT_FOUND", "INVALID_DOCUMENT_ID", "INVALID_URI", "VAULT_LOCK_TIMEOUT"],
};

const moveOp: OperationDescriptor = {
  name: "context_move",
  namespace: "core",
  description:
    "Move a node to another folder, carrying its version history and any PDF. Its id changes; [[Title]] links keep resolving, path links do not. Refused while a review is pending.",
  input: z.object({
    ...nodeSelectorShape,
    folder: z.string().describe('Destination folder under nodes/ (e.g. "gtm/deals"), kept as typed, spaces included; "" is the nest root'),
    ...clientField,
  }),
  output: z.object({ id: z.string(), previous_id: z.string() }),
  errors: [
    "VALIDATION_FAILED",
    "DOCUMENT_NOT_FOUND",
    "DOCUMENT_ALREADY_EXISTS",
    "FORGOTTEN_DOCUMENT",
    "INVALID_DOCUMENT_ID",
    "INVALID_URI",
    "CONFIG_ERROR", // a structure rule (§11.1) that does not compile
    "VAULT_LOCK_TIMEOUT",
  ],
};

// ─── context_versions ────────────────────────────────────────────────────────

// Optional where a server may legitimately have nothing to report, not
// because the field is decorative. `keyframe`/`content_hash`/`chain_hash`
// describe the keyframe+diff storage model and its per-version hash chain; a
// nest that stores content whole and enforces integrity server-side has no
// equivalent and omits them rather than faking a value. Same reason
// `published_at` and `status` are both optional: a nest either publishes
// versions or approves them, never both.
const versionEntryOut = z.object({
  version: z.number().int(),
  keyframe: z.boolean().optional(),
  edited_by: z.string(),
  edited_at: z.string(),
  published_at: z.string().optional(),
  status: z
    .string()
    .optional()
    .describe("Lifecycle status of this version on a nest that approves rather than publishes"),
  note: z.string().optional(),
  content_hash: z.string().optional(),
  chain_hash: z.string().optional(),
  /** Only present when the caller passes `include_diff`. Absent for a keyframe
   *  (a full snapshot has no patch) and for v1. */
  diff: z.string().optional().describe("Unified diff from the previous version"),
  /** Caller metadata recorded with the write that sealed this version (§9.4). */
  client: clientMetadataSchema
    .optional()
    .describe(
      "Caller metadata the write carried — agent, session_id, custom keys. Absent for versions written before the caller sent any.",
    ),
  tombstone: z
    .boolean()
    .optional()
    .describe("True when this version was forgotten: its content is erased, its hashes kept (§6.3)"),
  forgotten_at: z.string().optional(),
  forgotten_by: z.string().optional(),
  reason_code: z.enum(FORGET_REASON_CODES).optional(),
  forget_stub: z
    .boolean()
    .optional()
    .describe("True for the empty-stub version a node-level forget sealed"),
});

const versionsOp: OperationDescriptor = {
  name: "context_versions",
  namespace: "core",
  description: "Version history of a node (newest entries last).",
  // Plain object, no `.refine` — see the note on nodeSelector.
  input: z.object({
    ...nodeSelectorShape,
    // Off by default on purpose: a doc with dozens of versions would other-
    // wise return dozens of patches, which is a lot of tokens to push into an
    // agent that only asked who edited what and when.
    include_diff: z
      .boolean()
      .optional()
      .describe("Attach each version's change log (unified diff from the previous version)"),
    ...clientField,
  }),
  output: z.object({
    id: z.string(),
    // Absent from a server with no keyframe+diff model — see versionEntryOut.
    keyframe_interval: z.number().int().optional(),
    approved_version: z
      .number()
      .int()
      .nullable()
      .optional()
      .describe(
        "The version a governed nest currently serves to agents; null when none is approved yet. Absent from a nest that publishes rather than approves.",
      ),
    versions: z.array(versionEntryOut),
  }),
  errors: ["VALIDATION_FAILED", "DOCUMENT_NOT_FOUND", "INVALID_DOCUMENT_ID", "INVALID_URI"],
};

// context_overview is gone: it returned counts, tags and a node list, all of
// which context_init now returns alongside the vault's instructions and config.
// Two operations meant two round trips to open a vault, and a `vault_info`
// alias sitting on the one that returned none of what vault_info returns.

// ─── context_reconstruct ─────────────────────────────────────────────────────

const reconstructOp: OperationDescriptor = {
  name: "context_reconstruct",
  namespace: "core",
  description: "Reconstruct the full content of a specific past version of a node.",
  // Plain object, no `.refine` — see the note on nodeSelector.
  input: z.object({
    ...nodeSelectorShape,
    version: z.number().int().positive().describe("Version number to reconstruct"),
    ...clientField,
  }),
  output: z.object({
    id: z.string(),
    version: z.number().int(),
    /** Present only when the document's version chain fails verification. */
    integrity: integrityVerdict.optional(),
    content: z.string(),
  }),
  errors: [
    "VALIDATION_FAILED",
    "VERSION_NOT_FOUND",
    "VERSION_FORGOTTEN",
    "RECONSTRUCTION_FAILED",
    "DOCUMENT_NOT_FOUND",
    "INVALID_DOCUMENT_ID",
    "INVALID_URI",
  ],
  aliases: ["read_version"],
};

// ─── context_verify ──────────────────────────────────────────────────────────

const verifyError = z.object({
  type: z.enum([
    "content_hash_mismatch",
    "chain_hash_mismatch",
    "cross_chain_mismatch",
    "checkpoint_hash_mismatch",
    "body_drift",
    "unreadable_history",
    "unreadable_document",
    "version_unreconstructable",
    "sidecar_drift",
    "sidecar_missing",
    "forgotten_content_present",
    "unrecorded_tombstone",
  ]),
  document: z.string().optional(),
  version: z.number().int().optional(),
  checkpoint: z.number().int().optional(),
  expected: z.string().nullable(),
  actual: z.string(),
});

const verifyOp: OperationDescriptor = {
  name: "context_verify",
  namespace: "core",
  description:
    "Verify every document and checkpoint hash chain in the vault, rebuild every recorded document version (one that cannot be rebuilt is reported as `version_unreconstructable`), and re-hash every pdf node's binary against the sha256 its frontmatter records.",
  input: z.object({ ...clientField }),
  output: z.object({
    valid: z.boolean(),
    errors: z.array(verifyError),
    tombstoned: z
      .array(z.object({ document: z.string(), version: z.number().int() }))
      .optional()
      .describe("Versions verified hash-only because they were forgotten (§6.3.2). Not errors."),
  }),
  errors: ["VALIDATION_FAILED"],
  aliases: ["verify_integrity"],
};

// ─── context_forget ──────────────────────────────────────────────────────────

const forgetOp: OperationDescriptor = {
  name: "context_forget",
  namespace: "core",
  description:
    "Forget a node (right to be forgotten, spec §6.3). Erases the content of every version from history while keeping its hashes, so `context_verify` still passes, and replaces the node with an empty `status: forgotten` stub that every URI for the path — floating or pinned — resolves to. Records an audit event (who, when, reason code, which versions — never the content) and refuses any later attempt to republish or re-import the forgotten content. Irreversible.",
  input: z.object({
    ...nodeSelectorShape,
    reason_code: z
      .enum(FORGET_REASON_CODES)
      .describe("Why (closed set, §6.3.1) — never free text: the reason for forgetting is not stored in the nest"),
    requested_by: z
      .string()
      .optional()
      .describe("Who asked for it — data subject, steward, regulator (an identity, not a reason)"),
    ...clientField,
  }),
  output: z.object({
    id: z.string(),
    versions: z.array(z.number().int()).describe("Version numbers whose content was erased"),
    stub_version: z
      .number()
      .int()
      .describe("The version the empty `status: forgotten` stub was sealed as"),
    checkpoint: z.number().int().describe("The checkpoint the forget cut"),
  }),
  errors: [
    "VALIDATION_FAILED",
    "DOCUMENT_NOT_FOUND",
    "INVALID_DOCUMENT_ID",
    "INVALID_URI",
    "FORGOTTEN_DOCUMENT",
    "VAULT_LOCK_TIMEOUT",
  ],
};

// ─── context_forget_log ──────────────────────────────────────────────────────

const forgetLogOp: OperationDescriptor = {
  name: "context_forget_log",
  namespace: "core",
  description:
    "The forget audit trail (spec §6.3): every recorded forget and delete — who, when, which reason code, which versions — optionally for one node. Never carries forgotten content.",
  input: z.object({
    id: z.string().optional().describe("Only events for this node id"),
    ...clientField,
  }),
  output: z.object({
    events: z.array(
      z.object({
        event_id: z.string(),
        document_id: z.string(),
        scope: z.enum(["node", "versions"]),
        mode: z.enum(["forget", "delete"]),
        versions: z.array(z.number().int()),
        reason_code: z.enum(FORGET_REASON_CODES),
        forgotten_by: z.string(),
        forgotten_at: z.string(),
        requested_by: z.string().optional(),
        stub_version: z.number().int().optional(),
        checkpoint: z.number().int().optional(),
        erased_hashes: z
          .number()
          .int()
          .describe("How many content hashes the record holds for anti-resurrection"),
      }),
    ),
  }),
  errors: ["VALIDATION_FAILED", "INVALID_DOCUMENT_ID"],
};

// ─── context_init ────────────────────────────────────────────────────────────

const initOp: OperationDescriptor = {
  name: "context_init",
  namespace: "core",
  description:
    "Open a vault: its CONTEXT.md operating instructions, its configuration, and what it holds. Call this first in a session — it answers both 'how do I behave here' and 'what is here' in one round trip.",
  input: z.object({
    include_nodes: z
      .boolean()
      .optional()
      .describe(
        "Also list every node. Off by default: the counts and tags below answer most opening questions, and a large vault's node list dwarfs them.",
      ),
    limit: z.number().int().positive().optional().describe("Max nodes to list, with include_nodes"),
    ...clientField,
  }),
  output: z.object({
    context_md: z.string().nullable().describe("The vault's operating instructions, if it has any"),
    vault_path: z.string(),
    config: z
      .object({
        name: z.string(),
        description: z.string().optional(),
        servers: z.array(z.string()).describe("Names of the MCP servers the vault declares"),
        skill_bootstrap: z
          .string()
          .optional()
          .describe(
            "The vault's entry-point skill node (config `skills.bootstrap`), if it designates one. Render it with context_skill and install it with context_skill_install — it is how this vault teaches an agent to use it.",
          ),
      })
      .nullable(),
    total: z.number().int(),
    by_type: z.record(z.number().int()),
    by_status: z.record(z.number().int()),
    tags: z.array(z.string()),
    nodes: z.array(nodeSummary).optional().describe("Only with include_nodes"),
  }),
  errors: ["VALIDATION_FAILED"],
  // `vault_info` returns CONTEXT.md, the config and the vault path — this
  // operation, not context_overview, which shares none of those fields.
  aliases: ["vault_info"],
};

// ─── context_packs ───────────────────────────────────────────────────────────

const packSummary = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  query: z.string().optional(),
  agent_instructions: z.string().optional(),
  // A pack's membership rules are part of the pack. Omitting them made this a
  // lossy view of what is on disk, so a caller listing packs had to read the
  // file itself to see what a pack actually selects.
  includes: z.array(z.string()).optional(),
  excludes: z.array(z.string()).optional(),
});

const packsOp: OperationDescriptor = {
  name: "context_packs",
  namespace: "core",
  description: "List the context packs defined in the vault.",
  input: z.object({ ...clientField }),
  output: z.object({ packs: z.array(packSummary) }),
  errors: ["VALIDATION_FAILED"],
};

// ─── context_nests ───────────────────────────────────────────────────────────

/**
 * One registered nest as returned by `context_nests`. A nest is either a local
 * vault on disk or a remote MCP endpoint, so `kind` is what a caller branches
 * on: `path`/`exists` are local-only, `transport`/`url`/`command` remote-only.
 * Reachability of a remote is deliberately absent — knowing it means probing,
 * which this op never does.
 */
const nestSummary = z.object({
  alias: z.string(),
  kind: z.enum(["local", "remote"]),
  path: z.string().optional(),
  transport: z.enum(["stdio", "http"]).optional(),
  url: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  description: z.string().optional(),
  isDefault: z.boolean(),
  exists: z.boolean().optional(),
});

/**
 * The one `core` op that is REGISTRY-scoped rather than vault-scoped: it reads
 * the central registry (`~/.contextnest/config.yaml`) and ignores its
 * `OperationContext` entirely — there is no single vault it belongs to.
 */
const nestsOp: OperationDescriptor = {
  name: "context_nests",
  namespace: "core",
  description:
    "List every nest registered in the central registry — local vaults and remote MCP endpoints alike — with its alias, kind, endpoint, description, and whether it is the default. Use this to discover which nests exist before targeting one.",
  input: z.object({ ...clientField }),
  output: z.object({ nests: z.array(nestSummary) }),
  errors: ["CONFIG_ERROR", "VALIDATION_FAILED"],
};

// ─── context_import ──────────────────────────────────────────────────────────

/**
 * One node to create in a bulk import — the fields `context_create` takes.
 *
 * `.strict()` for the same reason `EngineApi.run()` refuses unknown top-level
 * keys: that check reads the OUTER shape only, so without this a caller who
 * writes `body` here has it stripped in silence and the node is published with
 * the wrong text. `metadata` stays permissive — arbitrary keys are its purpose.
 *
 * The typed-block fields are what make a `type: source` or `type: skill` node
 * importable at all: `buildDraftNode` settles them through `applyTypedBlocks`,
 * which requires the block of the type being entered, and nothing else here
 * can supply it.
 */
const importDoc = z
  .object({
    title: z.string().min(1).max(200).describe("Descriptive title"),
    content: z.string().describe("Markdown content body"),
    description: z
      .string()
      .optional()
      .describe(
        "One-line summary stored in frontmatter. Indexed for retrieval alongside title and tags, so a node without one is markedly harder to find.",
      ),
    type: z
      .enum(NODE_TYPES)
      .optional()
      .describe(
        "Node type (default: document). Not `pdf`: a pdf node is created only by context_import_pdf, from the PDF's bytes.",
      ),
    tags: z.array(tag).optional().describe("Tags"),
    folder: z.string().optional().describe('Folder path under nodes/; segments are slugified'),
    metadata: z.record(z.unknown()).optional().describe("Extra frontmatter metadata"),
    source: sourceMetaSchema
      .strict()
      .optional()
      .describe(
        "Source block (required for type:source): how an agent fetches the live data this node stands for.",
      ),
    // Like `source`, the `view` block is required by one type and forbidden on
    // the rest, so it travels as its own field rather than inside `metadata`.
    view: viewMetaSchema
      .optional()
      .describe(
        "View block (required for type:view): the layout of blocks this view composes (§1.12).",
      ),
    trigger: z.string().optional().describe("Skill trigger (required for type:skill)"),
    tools_required: z.array(z.string()).optional().describe("Tools a skill needs to run"),
    output_format: z
      .enum(["markdown", "json", "text", "code"])
      .optional()
      .describe("Skill output format"),
    inputs: z.array(z.record(z.unknown())).optional().describe("Skill input parameters"),
    guard_rails: z.array(z.string()).optional().describe("Skill execution constraints"),
  })
  .strict();

/**
 * One file from an existing vault, written in exactly as given.
 *
 * `.strict()` because a misnamed `content` is not an inert typo here: the
 * executor writes `f.content ?? ""`, so a stripped key lands an EMPTY file and
 * still counts itself in `written`.
 */
const importFile = z
  .object({
    path: z
      .string()
      .min(1)
      .describe("Vault-relative path, e.g. `notes/api.md` or `notes/.versions/api/history.yaml`"),
    content: z.string().describe("Full file contents, frontmatter included, written verbatim"),
  })
  .strict();

const importOp: OperationDescriptor = {
  name: "context_import",
  namespace: "core",
  description:
    "Bulk-publish many nodes in one pass (folder/batch import). Supply `documents` to create new nodes from title+content, `ids` for nodes already written into the vault, `files` to write an existing vault's files in, and/or `discover` to let the engine find and publish everything already in the vault. Files the import did not author are repaired only as far as they must be to validate — paths slugified, a missing title derived, an unknown `type` coerced, an invalid tag dropped — and every repair comes back in `warnings`. Publishing modes share ONE checkpoint and ONE index regeneration for the whole batch; failures are reported per-document, never aborting the rest. A `.versions/chain_events.yaml` in `files` re-applies its forget records here: grant import of it only to callers who may also forget.",
  // Every input is optional and validated in the executor rather than through
  // a refined union: `.refine()` produces a ZodEffects, which degrades to a
  // useless JSON Schema through zod-to-json-schema — and MCP publishes
  // `inputJsonSchema(op)` verbatim as the tool schema.
  input: z.object({
    documents: z
      .array(importDoc)
      .optional()
      .describe("New nodes to create and publish"),
    ids: z
      .array(z.string())
      .optional()
      .describe(
        "Ids of documents ALREADY written into the vault, published in the same batch. Ids are preserved as-is — use this when the files carry their own paths/frontmatter (folder import).",
      ),
    files: z
      .array(importFile)
      .optional()
      .describe(
        "Files from an existing vault, written in at their own relative paths. Unlike `documents` nothing is synthesized — but a path is slugified so the node has an addressable id (`nodes/Dr. Smith.md` → `nodes/dr-smith.md`), a name already taken lands as `<name>-2` unless `overwrite` is set, and frontmatter is repaired where it would otherwise fail validation; a file that is already valid is written byte for byte. Non-document files (`.versions/<doc>/history.yaml`) travel too and move with their document if it is renamed, which is what lets an imported version chain still reconstruct.",
      ),
    overwrite: z
      .boolean()
      .optional()
      .describe(
        "With `files`: replace a path that is already in the vault instead of landing the incoming file beside it as `<name>-2` (default false). Set true to re-run the same batch idempotently, or to use `files` as an update path. Two incoming files that slugify alike are still kept apart.",
      ),
    publish: z
      .boolean()
      .optional()
      .describe(
        "Set false to write `files` without publishing them (default true). For an upload arriving in several batches: stage every batch, then make one final `discover` call so the whole import shares ONE checkpoint instead of one per batch.",
      ),
    discover: z
      .boolean()
      .optional()
      .describe(
        "Import every document already in the vault: the engine scans, decides publish-vs-hold from each file's own frontmatter, and returns full per-document detail. For folder import, where the caller has written files in and does not want to scan or rewrite them itself. Publishing is OPT-IN — only a document whose frontmatter explicitly says `published` or `approved` is published; everything else, including a document that states no status at all, is held as a draft for a human to approve.",
      ),
    exclude_ids: z
      .array(z.string())
      .optional()
      .describe("With `discover`: ids to leave alone (already imported on an earlier run)."),
    author: z
      .string()
      .optional()
      .describe(
        "With `discover`: stamped as `author` on every imported document. The importing user, not the vault's own `author:` — which names someone who need not exist on this host.",
      ),
    note: z
      .string()
      .optional()
      .describe(
        "Version-history note recorded against every document this call publishes (audit trail), e.g. the reviewer's note on a bulk approval.",
      ),
    ...clientField,
  }),
  output: z.object({
    published: z.array(z.object({ id: z.string(), version: z.number().int().min(1) })),
    // `title` identifies a failure from `documents`, `id` one from `ids` or
    // `files` — exactly one is set per entry.
    failed: z.array(
      z.object({
        id: z.string().optional(),
        title: z.string().optional(),
        error: z.string(),
      }),
    ),
    /** The single checkpoint sealing the batch, or null if nothing published. */
    checkpoint: z.number().int().nullable(),
    /** `files` only: how many were written in. */
    written: z.number().int().optional(),
    /**
     * Repairs the import made to files it did not author — a path slugified,
     * a missing title derived, a `type` outside the spec coerced to
     * `document`, a tag that fails the tag rule dropped. One line each;
     * present only when something was repaired.
     */
    warnings: z.array(z.string()).optional(),
    /**
     * `discover` only: every document the scan took responsibility for,
     * published or held back. Carries what a governance layer needs to record
     * the import without re-reading the vault itself.
     */
    documents: z
      .array(
        z.object({
          id: z.string(),
          title: z.string(),
          version: z.number().int().min(1),
          status: z.enum(["published", "draft"]),
          tags: z.array(z.string()),
          content: z.string(),
        }),
      )
      .optional(),
  }),
  errors: ["VALIDATION_FAILED", "CONFIG_ERROR", "VAULT_LOCK_TIMEOUT"],
};


// ─── context_import_pdf ──────────────────────────────────────────────────────

/**
 * Import a PDF as a `type: pdf` node (spec §1.11): the binary is stored as a
 * sidecar beside the node, bound by SHA-256 in the `pdf:` block, and the body
 * is the text extracted from it. The ONLY way a pdf node comes to exist — the
 * block records bytes, and no other op carries any.
 */
const importPdfOp: OperationDescriptor = {
  name: "context_import_pdf",
  namespace: "core",
  description:
    "Import a PDF as a `type: pdf` node: the PDF is stored beside the node as a binary sidecar bound by SHA-256, and the node body is its extracted text (one `<!-- page N -->` marker per page; empty for a scanned PDF with no text layer, flagged `text_layer: false`). Pass `id` of an existing pdf node to add a new version — the previous binary is kept in version history; identical bytes are a no-op. The extracted text is read-only: to change it, import a new PDF.",
  input: z.object({
    bytes_base64: z.string().min(1).describe("The PDF file, base64-encoded"),
    id: z
      .string()
      .optional()
      .describe(
        "Node id. An existing pdf node gets a new version; a free id creates the node there. Default: derived from the title under nodes/ (+ folder).",
      ),
    title: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Node title. Default: the PDF's own /Title, else the filename, else \"Untitled PDF\". A new version keeps the existing title unless one is given.",
      ),
    filename: z
      .string()
      .optional()
      .describe("Original file name — used for the title when neither `title` nor the PDF's metadata gives one. Never read from disk."),
    folder: z
      .string()
      .optional()
      .describe('Folder path under nodes/ (e.g. "gtm/decks"); segments are slugified. Ignored when `id` is given.'),
    tags: z.array(tag).optional().describe("Tags (replace the existing ones on a new version)"),
    description: z.string().optional().describe("One-line summary stored in frontmatter"),
    publish: z
      .boolean()
      .optional()
      .describe(
        "Publish the import (default true). Pass false to leave it a draft — governed surfaces use this when a write must clear review first.",
      ),
    note: z
      .string()
      .optional()
      .describe("Version-history note recorded against the publish (audit trail)."),
    ...clientField,
  }),
  output: z.object({
    id: z.string(),
    version: z.number().int().min(1),
    created: z.boolean().describe("True when this call created the node, false for a new version (or no-op)"),
    unchanged: z
      .boolean()
      .describe("True when the bytes matched the node's current PDF, so nothing was written"),
    status: z.enum(STATUSES),
    checkpoint: z
      .number()
      .int()
      .nullable()
      .describe("Checkpoint sealing the publish, or null for a draft / no-op"),
    pdf: pdfMetaSchema.describe("The node's pdf block — sidecar path, sha256, size, pages, extractor"),
    text_layer: z
      .boolean()
      .describe("False for a scanned PDF: no text was extracted and the body is empty"),
  }),
  errors: [
    "VALIDATION_FAILED",
    "INVALID_DOCUMENT_ID",
    "DOCUMENT_ALREADY_EXISTS",
    "REJECTED_DOCUMENT",
    "FORGOTTEN_DOCUMENT",
    // The publish refuses a sidecar that does not hash to pdf.sha256.
    "INTEGRITY_ERROR",
    "CONFIG_ERROR", // a structure rule (§11.1) that does not compile
    "VAULT_LOCK_TIMEOUT",
  ],
};

// ─── context_skill / context_skill_install ───────────────────────────────────

const skillOp: OperationDescriptor = {
  name: "context_skill",
  namespace: "core",
  description:
    "Render a `type: skill` node as a harness-ready skill file (Claude Code SKILL.md, a Cursor rule, and so on). The node's `skill.trigger` becomes the harness's matcher, and `{{server_alias}}` / `{{vault_id}}` / `{{node_path}}` placeholders in the node resolve to this caller's names. Returns the file content and where it belongs; it writes nothing.",
  input: z.object({
    id: z.string().describe("Node path of the skill, e.g. `nodes/skills/release-checklist`"),
    harness: z
      .enum(HARNESSES)
      .optional()
      .describe("Target agent harness. Default `claude-code`."),
    server_alias: z
      .string()
      .optional()
      .describe(
        "What YOUR client calls this MCP server — the `mcp__<alias>__*` prefix baked into the rendered file. The prefix is client configuration, not a server fact, so pass your own. Defaults to the vault name.",
      ),
    scope: z
      .enum(INSTALL_SCOPES)
      .optional()
      .describe("`user` (home directory, default) or `project` (repo root). Decides the path only."),
    ...clientField,
  }),
  output: z.object({
    name: z.string().describe("Slugified skill / rule name"),
    description: z.string().describe("The harness's local matcher text, from `skill.trigger`"),
    integrity: integrityVerdict
      .optional()
      .describe("Present only when the skill node failed integrity verification — do not run it unreviewed."),
    content: z.string().describe("Complete file content, harness frontmatter included"),
    relative_path: z.string().describe("Path relative to `base`"),
    base: z.enum(["project_root", "home"]),
    harness: z.enum(HARNESSES),
    source_path: z.string(),
    version: z.number().int().nullable(),
    served_version: z
      .number()
      .int()
      .optional()
      .describe(
        "Present only when the node is rejected: the approved version served in its place. The live file is NOT what you got.",
      ),
    notes: z.string().optional().describe("Only set when an approved version stood in for a rejected node"),
  }),
  errors: ["VALIDATION_FAILED", "DOCUMENT_NOT_FOUND", "INVALID_DOCUMENT_ID", "REJECTED_DOCUMENT"],
};

const skillInstallOp: OperationDescriptor = {
  name: "context_skill_install",
  namespace: "core",
  description:
    "Build the file manifest that installs a vault skill into an agent harness. Defaults to `mode: \"loader\"` — a small file carrying the trigger and a fetch instruction back to the vault, so it CANNOT drift from the node. Use `mode: \"full\"` only when the agent must work offline; that copy will go stale silently. Returns files and paths; the caller writes them (`ctx skill install --write`, or your own file tools).",
  input: z.object({
    id: z.string().describe("Node path of the skill"),
    harness: z.enum(HARNESSES).optional().describe("Target agent harness. Default `claude-code`."),
    server_alias: z
      .string()
      .optional()
      .describe("What YOUR client calls this MCP server. Defaults to the vault name."),
    scope: z
      .enum(INSTALL_SCOPES)
      .optional()
      .describe("`user` (home directory, default) or `project` (repo root)."),
    mode: z
      .enum(INSTALL_MODES)
      .optional()
      .describe(
        "`loader` (default) fetches the procedure at runtime and never drifts. `full` embeds an offline snapshot that will.",
      ),
    ...clientField,
  }),
  output: z.object({
    files: z.array(
      z.object({
        relative_path: z.string(),
        base: z.enum(["project_root", "home"]),
        content: z.string(),
      }),
    ),
    post_install: z.string().describe("What the user must do for the harness to pick it up"),
    notes: z.string(),
    integrity: integrityVerdict
      .optional()
      .describe("Present only when the skill node failed integrity verification — do not install it unreviewed."),
    served_version: z
      .number()
      .int()
      .optional()
      .describe(
        "Present only when the node is rejected: the approved version served in its place. The live file is NOT what you got.",
      ),

    skill: z.object({
      name: z.string(),
      source_path: z.string(),
      version: z.number().int().nullable(),
      harness: z.enum(HARNESSES),
      scope: z.enum(INSTALL_SCOPES),
      mode: z.enum(INSTALL_MODES),
      server_alias: z.string(),
    }),
  }),
  errors: ["VALIDATION_FAILED", "DOCUMENT_NOT_FOUND", "INVALID_DOCUMENT_ID", "REJECTED_DOCUMENT"],
};

// ─── context_structure ───────────────────────────────────────────────────────

/** One folder rule as `context_structure` reports it. */
const folderRuleView = z.object({
  pattern: z.string().describe('Folder path pattern, e.g. "clients/{client}/meetings"; "/" is the vault root'),
  description: z.string().optional(),
  types: z.array(z.string()).optional().describe("Node types allowed directly in the folder; absent = any, [] = none"),
  folder_name: z.string().optional().describe("Format of the trailing {placeholder} folder name: token pattern or /regex/"),
  file_name: z.string().optional().describe('Format of file names in the folder: token pattern ("{date}-{slug}") or /regex/'),
  template: z.string().optional().describe("Template new files in the folder start from"),
  required: z.boolean().describe("This fixed-name folder is created with its parent and cannot be deleted alone"),
  files: z
    .record(z.object({ template: z.string().optional(), type: z.string().optional() }))
    .describe("Files every matching folder must contain (leaf name → template/type)"),
});

const structureOp: OperationDescriptor = {
  name: "context_structure",
  namespace: "core",
  description:
    "Read this nest's structure rules: which folders may exist, which node types and file-name formats each " +
    "folder allows, the template its files start from, and the sections and files that are required. Call it " +
    "before creating or moving a document in a nest with rules; writes that break an enforced rule are refused. " +
    "Pass `folder` to get the one rule governing that folder (with its template body); `report: true` lists " +
    "existing content that breaks the rules. File names come from titles (lowercased, words joined by \"-\").",
  input: z.object({
    folder: z
      .string()
      .optional()
      .describe('Folder to resolve the governing rule for, e.g. "clients/acme-042/meetings" (a leading "nodes/" is optional)'),
    report: z.boolean().optional().describe("Also list every existing document and folder that breaks a rule"),
    ...clientField,
  }),
  output: z.object({
    enforce: z.boolean().describe("true: writes that break a rule are refused; false: rules are report-only"),
    closed: z.boolean().describe("true: only declared folders (and their ancestors) may exist and hold documents"),
    folders: z.array(folderRuleView),
    templates: z.record(z.object({ body: z.string(), required_sections: z.array(z.string()) })),
    resolved: folderRuleView
      .extend({
        template_body: z.string().optional(),
        required_sections: z.array(z.string()).optional(),
      })
      .nullable()
      .optional()
      .describe("With `folder`: the governing rule, or null when no rule governs it"),
    violations: z
      .array(
        z.object({
          code: z.string(),
          path: z.string(),
          rule: z.string().optional(),
          message: z.string(),
        }),
      )
      .optional()
      .describe("With `report`: what breaks the rules today (grandfathered content stays editable)"),
    warnings: z
      .array(z.string())
      .optional()
      .describe("Rules that compile but are probably mistakes, e.g. a template name not defined under templates"),
    error: z
      .string()
      .optional()
      .describe("Present when the rules in config.yaml do not compile: why. Writes are refused only if the rules are enforced"),
  }),
  errors: ["CONFIG_ERROR", "VALIDATION_FAILED"],
};

/** All `core` namespace operations, in catalog order. */
export const CORE_OPERATIONS: readonly OperationDescriptor[] = [
  getOp,
  queryOp,
  resolveOp,
  listOp,
  foldersOp,
  searchOp,
  embedOp,
  createOp,
  updateOp,
  publishOp,
  deleteOp,
  archiveOp,
  unarchiveOp,
  moveOp,
  versionsOp,
  reconstructOp,
  verifyOp,
  forgetOp,
  forgetLogOp,
  initOp,
  packsOp,
  nestsOp,
  importOp,
  importPdfOp,
  skillOp,
  skillInstallOp,
  structureOp,
];
