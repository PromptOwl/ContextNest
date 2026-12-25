/**
 * Core type definitions for the Context Nest Specification v3.
 * See CONTEXT_NEST_SPEC-v3.md for the full specification.
 */

import type { VIEW_LIST_FIELDS, VIEW_LIST_TASK_FIELDS, VIEW_TASK_FIELDS } from "./view-schema.js";

/** Node types (§1.6). Keep in lockstep with `NODE_TYPES` in schemas.ts. */
export type NodeType =
  | "document"
  | "snippet"
  | "glossary"
  | "persona"
  | "prompt"
  | "source"
  | "tool"
  | "reference"
  | "skill"
  | "agent"
  | "artifact"
  | "table"
  | "pdf"
  | "task"
  | "view";

/** Document status (§1.5)
 *
 * Lifecycle:
 *   draft           → editable scratch state. Hidden from LLM retrieval
 *                     unless `includeDrafts: true` is set on the query.
 *   pending_review  → author submitted for review; reviewer has not yet
 *                     signed off. Hidden from LLM but visible to stewards.
 *   approved        → reviewer signed off; ready for publish ceremony but
 *                     not yet live. Hidden from LLM retrieval.
 *   published       → live, retrievable, the only status surfaced to LLMs
 *                     by default.
 *   rejected        → terminal hide. `publishDocument` refuses rejected
 *                     docs to prevent silent resurrection. Stewards revive
 *                     by setting status back to draft/pending_review/
 *                     approved/published.
 *   forgotten       → erased by the forget protocol (§6.3). The live file is
 *                     an empty stub; every version's content is gone from
 *                     `.versions/`, only its hashes remain. Set only by
 *                     `forgetDocument`, never by a write, and never revived.
 *
 * Aliases (e.g. `cancelled` → `rejected`, `superseded` → `draft`,
 * `review` → `pending_review`, `active` → `published`) are normalized to
 * canonical at parse time — see `STATUS_ALIASES` in `schemas.ts`. Unknown
 * values fall back to `"draft"`.
 */
export type Status =
  | "draft"
  | "pending_review"
  | "approved"
  | "published"
  | "rejected"
  | "forgotten";

/** Closed set of forget reason codes (§6.3.1). Keep in lockstep with
 *  `FORGET_REASON_CODES` in schemas.ts. */
export type ForgetReasonCode = "user_request" | "legal" | "retention_expiry" | "error";

/** Source transport protocol (§1.9.1) */
export type Transport = "mcp" | "rest" | "cli" | "function";

/** Federation modes (§4.0) */
export type FederationMode = "none" | "federated" | "scoped";

/** Governance tier (zone-classification-rbac-spec §1, §2.2) */
export type GovernanceTier = "primary" | "standard";

/** Value of the vault-level `review` setting. */
export type ReviewMode = "on" | "off";

/** Origin of a staged suggestion (bridge-function-spec Story 3.1, Story 1.3) */
export type SuggestionSource =
  | "out-of-band-edit"
  | "remote-push"
  | "manual-suggestion"
  | "quarantine";

/** Hash chain event taxonomy (zone-classification-rbac-spec §6, hootie-inbox-spec §8) */
export type HashChainEventType =
  | "primary.approved"
  | "primary.rejected"
  | "primary.rolled_back"
  | "primary.force_pushed"
  | "primary.force_push_acknowledged"
  | "standard.owner_approved"
  | "standard.owner_altered"
  | "standard.owner_rolled_back"
  | "dream.proposed"
  | "dream.approved"
  | "dream.rejected"
  | "dream.blocked_cross_zone"
  | "todo.delegated"
  | "zone.created"
  | "zone.deleted"
  | "czar.appointed"
  | "czar.removed"
  | "czar.vacancy_declared"
  | "permission.granted"
  | "permission.revoked"
  | "permission.self_granted"
  | "zone_challenge.raised"
  | "zone_challenge.resolved"
  | "reclassification.approved"
  | "reclassification.rejected"
  | "bridge_document.created"
  | "manifest.updated"
  | "platform_admin.toggle_changed"
  | "platform_admin.session_opened"
  | "platform_admin.session_closed"
  | "agent.zone_scope_assigned"
  | "document.forgotten";

/** Source metadata block — present only on type: source nodes (§1.9.1) */
export interface SourceMeta {
  transport: Transport;
  server?: string;
  tools: string[];
  depends_on?: string[];
  cache_ttl?: number;
}

/** Skill input parameter definition (§1.10) */
export interface SkillInput {
  name: string;
  type: "string" | "number" | "boolean" | "array" | "object";
  description?: string;
  required?: boolean;
  default?: unknown;
}

/** Skill metadata block — present only on type: skill nodes (§1.10) */
export interface SkillMeta {
  /** When this skill should be invoked (natural language trigger) */
  trigger: string;
  /** Input parameters the skill accepts */
  inputs?: SkillInput[];
  /** MCP tools or capabilities required to execute this skill */
  tools_required?: string[];
  /** Expected output format */
  output_format?: "markdown" | "json" | "text" | "code";
  /** Guard rails or constraints for execution */
  guard_rails?: string[];
}

/** How a view resolves its `md` refs (§1.12): the latest published version, or the versions each block pins. */
export type ViewRenderMode = "live-approved" | "pinned";

/** Who a view may be served to (§1.12). An implementation decides what each audience reaches it through. */
export type ViewAudience = "human" | "agent";

/** One block of a view (§1.12.2): an optional `id` plus exactly one kind. */
export type ViewBlock = { id?: string } & (
  | { md: { ref: string; version?: number } }
  | { list: { select: string; fields?: Array<ViewListField>; limit?: number } }
  | { summary: { select: string; style?: "brief" | "detailed"; max_nodes?: number } }
  | { html: { ref: string; data_from?: string[]; write_to?: string[] } }
  | { table: { from: string; title?: string } }
  | { kpi: { from: string; title?: string } }
  | { chart: { from: string; title?: string } }
  | { callout: { text: string; tone?: "info" | "warning" } }
  | { metric: { ref: string } }
  | { data: { binding: string; as?: "table" | "json" } | { select: string; fields?: ViewTaskField[]; limit?: number; board?: string } }
);

/** A field a task-bound `data` block may ask for (`VIEW_TASK_FIELDS`). */
export type ViewTaskField = (typeof VIEW_TASK_FIELDS)[number];

/** A field a `list` block may show per member (`VIEW_LIST_FIELDS` and `VIEW_LIST_TASK_FIELDS`). */
export type ViewListField = (typeof VIEW_LIST_FIELDS)[number] | (typeof VIEW_LIST_TASK_FIELDS)[number];

/**
 * The `view` block (§1.12) — present iff `type: view`. A declarative layout over
 * other nodes: it names what the view may show and from where, never the
 * content itself. Being frontmatter, it is inside every version's content_hash,
 * so approving a view version approves its layout.
 */
export interface ViewMeta {
  render?: ViewRenderMode;
  audience?: ViewAudience[];
  layout?: "stack" | "grid";
  blocks: ViewBlock[];
}

/**
 * PDF metadata block — present only on type: pdf nodes (§1.11).
 *
 * Binds the node to the binary sidecar beside it. `sha256` is the hash of the
 * sidecar's exact bytes; since the block is frontmatter, it is hashed into
 * every version's content_hash, so the PDF is part of the version chain.
 */
export interface PdfMeta {
  /** Vault-relative path of the sidecar — always `<node id>.pdf`, beside the `.md`. */
  file: string;
  /** SHA-256 of the sidecar bytes, `sha256:<64 hex>`. */
  sha256: string;
  /** Size of the sidecar in bytes. */
  bytes: number;
  /** Page count. */
  pages: number;
  /** False when no page yielded any text (a scanned PDF) — the body is then empty. */
  text_layer: boolean;
  /** Text extractor that produced the body, e.g. `unpdf`. */
  extractor: string;
  /** Importer + extractor version, so a re-extraction can be told apart. */
  extractor_version: string;
  /** ISO 8601 time the text was extracted. */
  extracted_at: string;
}

/** YAML frontmatter for a Context Nest document (§1.3–1.5) */
export interface Frontmatter {
  title: string;
  description?: string;
  type?: NodeType;
  tags?: string[];
  status?: Status;
  version?: number;
  author?: string;
  created_at?: string;
  updated_at?: string;
  derived_from?: string[];
  checksum?: string;
  metadata?: Record<string, unknown>;
  source?: SourceMeta;
  skill?: SkillMeta;
  /** PDF block — present only on type: pdf nodes (§1.11). */
  pdf?: PdfMeta;
  /** View block — present only on type: view nodes (§1.12). */
  view?: ViewMeta;
  /** Zone ID (zone-classification-rbac-spec §2.1 Level 2 metadata override) */
  zone?: string;
  /** Governance tier (zone-classification-rbac-spec §1) */
  governance?: GovernanceTier;
  /** Archive block — present only while the node is archived (§1.13). */
  archived?: ArchivedMeta;
}

/** Who archived a node, when, and the status it returns to on unarchive (§1.13). */
export interface ArchivedMeta {
  at: string;
  by: string;
  previous_status: Status;
  reason?: string;
}

/**
 * Served-document integrity verdict, present ONLY when verification failed
 * (see `NestStorage.verifyServedDocument`). An intact or not-yet-verifiable
 * document carries no verdict, so its wire output is unchanged.
 */
export interface IntegrityFailure {
  status: "failed";
  /** Which checks failed — `VerificationReport` error types, e.g. `body_drift`. */
  checks: string[];
  /** One-line, model-facing warning (`INTEGRITY_WARNING`). */
  warning: string;
}

/** A parsed Context Nest document */
export interface ContextNode {
  /** Relative path without .md extension, e.g. "nodes/api-design" */
  id: string;
  /** Absolute file path */
  filePath: string;
  /** Parsed and validated frontmatter */
  frontmatter: Frontmatter;
  /** Markdown body (everything after frontmatter closing ---) */
  body: string;
  /** Full raw file content */
  rawContent: string;
  /**
   * Set by the serve paths (graph query, context_get) when this document
   * failed integrity verification. Absent otherwise. Never serialized to disk.
   */
  integrity?: IntegrityFailure;
  /**
   * The `status` the author actually wrote, before normalization, or `null`
   * when the frontmatter carried no `status:` key at all.
   *
   * `frontmatter.status` cannot answer that question: a missing status is
   * normalized to `draft`, so an author's deliberate draft is indistinguishable
   * from a status-less hand-authored note once parsed. Folder import needs the
   * distinction — a status-less file is fair game to publish, an explicit
   * `draft`/`pending_review` must be held back. Read it through
   * `explicitStatus()`, which canonicalizes aliases.
   *
   * Taken from the same YAML load that produces `frontmatter`, so it sees
   * whatever the author wrote, however they wrote it. Only `parseDocument` sets
   * it; nodes built in memory leave it undefined.
   */
  authoredStatus?: string | null;
  /**
   * Set when live file bytes differ from the last-approved canonical content
   * (bridge-function-spec Story 3.1, hootie-inbox-spec §4.2). When present,
   * `frontmatter` and `body` reflect the approved state, NOT live bytes.
   */
  pendingChange?: PendingChange;
}

/**
 * Captured drift between live file bytes and the last-approved canonical
 * content. Surfaces on `ContextNode` and is durably represented in the
 * `_suggestions/` patch + meta files (bridge-function-spec Story 3.1).
 */
export interface PendingChange {
  suggestion_id: string;
  detected_at: string;
  source: SuggestionSource;
  proposed_hash: string;
}

/**
 * Suggestion metadata persisted alongside the patch file in
 * `_suggestions/{doc}-{ts}-{hash}.meta.yaml`. One per staged change.
 * (bridge-function-spec Story 3.1, hootie-inbox-spec §4.1)
 */
export interface SuggestionMeta {
  suggestion_id: string;
  document_id: string;
  zone?: string;
  doc_tier: GovernanceTier;
  source: SuggestionSource;
  actor: string;
  detected_at: string;
  /** Content hash of the last-approved canonical state (the chain head) */
  target_hash: string;
  /** Content hash of the proposed/drifted content */
  proposed_hash: string;
  /** Relative path to the patch file under `_suggestions/` */
  patch_path: string;
  note?: string;
}

/**
 * Immutable governance event in the PESWG hash chain
 * (zone-classification-rbac-spec §6, hootie-inbox-spec §8). Emitted ONLY on
 * approval-class actions — never on drift detection or informational dismissal.
 */
export interface HashChainEvent {
  event_id: string;
  event_type: HashChainEventType;
  timestamp: string;
  actor: string;
  zone?: string;
  document_id?: string;
  /** Resulting document chain hash, when the event mutates document state */
  resulting_hash?: string;
  action_metadata?: Record<string, unknown>;
  signature?: string;
}

/**
 * RBAC policy hook injected by the bridge layer. Engine stays identity-
 * agnostic; the bridge supplies the real implementation
 * (zone-classification-rbac-spec §4, Story 6.2).
 */
export interface RbacHook {
  isCzar(actor: string, zoneId: string): boolean | Promise<boolean>;
  canIngest(actor: string, zoneId: string): boolean | Promise<boolean>;
  isDocOwner(actor: string, documentId: string): boolean | Promise<boolean>;
}

/** Relationship edge types (§5.1) */
export type EdgeType = "reference" | "depends_on";

/** A relationship edge in context.yaml */
export interface RelationshipEdge {
  from: string;
  to: string;
  type: EdgeType;
  /** Edge traversal cost: 0 = always traverse (free hop), higher = more costly. Default: 1 for reference, 0 for depends_on. */
  priority?: number;
}

/** Hub entry in context.yaml */
export interface HubEntry {
  id: string;
  degree: number;
}

/** MCP server entry in external_dependencies */
export interface ExternalServer {
  name: string;
  url: string;
  used_by: string[];
}

/** Document entry in context.yaml */
export interface ContextYamlDocument {
  id: string;
  title: string;
  description?: string;
  type: NodeType;
  tags: string[];
  status: Status;
  version: number;
  source?: {
    transport: Transport;
    server?: string;
    tools: string[];
    depends_on?: string[];
    cache_ttl?: number;
  };
  skill?: {
    trigger: string;
    tools_required?: string[];
    output_format?: string;
  };
}

/** The auto-generated context.yaml (§5) */
export interface ContextYaml {
  version: number;
  generated_at: string;
  checkpoint: number;
  checkpoint_at: string;
  namespace?: string;
  federation?: FederationMode;
  documents: ContextYamlDocument[];
  relationships: RelationshipEdge[];
  hubs: HubEntry[];
  external_dependencies: {
    mcp_servers: ExternalServer[];
  };
}

/** Version entry in history.yaml (§6.2) */
export interface VersionEntry {
  version: number;
  keyframe?: boolean;
  diff?: string;
  edited_by: string;
  edited_at: string;
  published_at?: string;
  note?: string;
  content_hash: string;
  chain_hash: string;
  /**
   * Caller metadata supplied with the write that produced this version (§9.4)
   * — which agent, in which session, plus any custom keys.
   *
   * Deliberately NOT an input to `chain_hash` (§8.2): the chain covers the
   * content and the authoring facts the spec names, and every history written
   * before this field existed must keep verifying byte-for-byte. Treat it as an
   * annotation on the entry, not as sealed evidence.
   */
  client?: ClientMetadata;
  /**
   * Forget protocol (§6.3.2): this version's keyframe/diff was erased. The
   * hashes are kept unchanged so the chain still verifies; verification
   * treats the entry as hash-only.
   */
  tombstone?: boolean;
  forgotten_at?: string;
  forgotten_by?: string;
  reason_code?: ForgetReasonCode;
  /** The empty-stub version a node-level forget sealed. */
  forget_stub?: boolean;
}

/** Document history file (§6.2) */
export interface DocumentHistory {
  keyframe_interval: number;
  versions: VersionEntry[];
}

/** Checkpoint entry in context_history.yaml (§7.2) */
export interface Checkpoint {
  checkpoint: number;
  at: string;
  triggered_by: string;
  document_versions: Record<string, number>;
  document_chain_hashes: Record<string, string>;
  checkpoint_hash: string;
}

/** Checkpoint history file (§7.2) */
export interface CheckpointHistory {
  checkpoints: Checkpoint[];
}

/** Nest configuration from .context/config.yaml (§11.1) */
export interface NestConfig {
  version: number;
  name: string;
  description?: string;
  defaults?: {
    status?: Status;
  };
  /** Structure rules switches (§11.1) — see `structure.ts`. */
  structure?: {
    /** Refuse writes that break a rule. Absent/false: report-only. */
    enforce?: boolean;
    /** Only declared folders may exist and hold documents. */
    closed?: boolean;
  };
  /**
   * Folder rules, keyed by a folder path PATTERN (`clients/{client}/meetings`);
   * a plain folder name is a literal pattern. Every field but `description`
   * and `template` is a structure rule (§11.1, `structure.ts`).
   */
  folders?: Record<
    string,
    {
      description?: string;
      template?: string;
      types?: string[];
      folder_name?: string;
      file_name?: string;
      required?: boolean;
      files?: Record<string, { template?: string; type?: string }>;
    }
  >;
  /**
   * Retrieval modes and embedding/rerank providers — validated where used by
   * `parseSearchConfig()` (semantic/config.ts), never at config load.
   */
  search?: unknown;
  /** Named templates for `folders.*.template` / `files.*.template` (§11.1). */
  templates?: Record<string, { body?: string; required_sections?: string[] }>;
  servers?: Record<
    string,
    {
      url: string;
      transport: Transport;
      description?: string;
    }
  >;
  sync?: {
    promptowl_data_room_id?: string;
    auto_index?: boolean;
  };
  /**
   * Vault-hosted skills (see `skills.ts`).
   *
   * `bootstrap` names the `type: skill` node an agent should install first —
   * the entry point that teaches it how to use this particular vault. It is a
   * pointer, not content: the node stays the source of truth, so the vault can
   * change what onboarding means without anyone reinstalling anything.
   */
  skills?: {
    bootstrap?: string;
  };
  /**
   * Agent maintenance directive — emitted into the managed section of
   * CLAUDE.md / GEMINI.md / .cursorrules / .windsurfrules /
   * .github/copilot-instructions.md by `ctx index`. Tells the agent
   * working with this vault that it's responsible for keeping the nest
   * useful (capturing new information, decisions, gotchas) without
   * waiting to be asked. Set per-starter at init time. If absent at
   * index time, a sensible default is used.
   */
  agent_maintenance_directive?: string;
  /**
   * Agentic tools whose config files this vault writes. Tool ids:
   * "claude" | "gemini" | "cursor" | "windsurf" | "copilot".
   * Set by `ctx init`'s tool picker. When undefined or empty, ALL targets are
   * written (back-compat). `ctx index` honors this; `ctx init` overwrites it.
   */
  agent_tools?: string[];
  /**
   * Human review gate for agent/tool writes (`review.ts`). `on` holds writes
   * for a human to approve instead of publishing them; `off` publishes.
   * `ctx init` writes `on`. ABSENT means a vault that predates the gate: it
   * keeps publishing by default (existing automations are not changed);
   * `ctx config set review on` opts it in.
   */
  review?: ReviewMode;
}

/**
 * A single registered vault in the central registry (~/.contextnest/config.yaml).
 * The registry only stores paths — vaults are not physically relocated.
 */
export interface VaultRegistryEntry {
  /** Absolute path to the vault root (the directory containing .context/config.yaml). */
  path: string;
  /** Optional short label for this alias, independent of the vault's own name. */
  description?: string;
}

/**
 * Auth for an HTTP remote nest. Secrets are stored as environment-variable
 * REFERENCES only (the *_env fields name the variable to read at connect
 * time); the registry schema rejects raw secret values outright.
 */
export interface RemoteNestAuth {
  /** Env var holding a bearer token, sent as `Authorization: Bearer <value>`. */
  bearer_env?: string;
  /** Custom header name, paired with header_env for its value. */
  header_name?: string;
  /** Env var holding the value for header_name. */
  header_env?: string;
}

/**
 * A registered remote nest — an MCP endpoint speaking the canonical operation
 * catalog (`context_*` tools; legacy tool names accepted as aliases). Lives in
 * the registry's top-level `remotes:` map, NEVER inside `vaults:`, so older
 * CLIs (which strip unknown top-level keys) skip remotes instead of failing to
 * parse the whole registry.
 */
export type RemoteNestSpec =
  | {
      transport: "stdio";
      /** Executable to spawn (argv[0]); args are passed as an array, never a shell string. */
      command: string;
      args?: string[];
      description?: string;
      /** Per-call timeout in milliseconds (default 10000). */
      timeout_ms?: number;
    }
  | {
      transport: "http";
      /** Streamable-HTTP MCP endpoint URL. */
      url: string;
      auth?: RemoteNestAuth;
      /** With no `auth`: which `ctx login --account` the CLI signs in as (unset = the unnamed account). */
      account?: string;
      /**
       * `nest`: one nest, never asked for a nest list. `server`: written by `ctx login`; a label only —
       * the server is still asked (`nest_index`) which nests it has, and one without it is a plain nest.
       * Unset = unknown, decided by that probe.
       */
      scope?: "server" | "nest";
      description?: string;
      /** Per-call timeout in milliseconds (default 10000). */
      timeout_ms?: number;
    };

/**
 * Central vault registry. Maps short aliases to vault paths so the CLI and MCP
 * server can target any vault from any working directory (analogous to AWS
 * named profiles). Stored at ~/.contextnest/config.yaml.
 */
export interface VaultRegistry {
  version: number;
  /** Alias of the default vault, used when no flag/env selects one. */
  default?: string;
  /** Registered vaults, keyed by alias. */
  vaults: Record<string, VaultRegistryEntry>;
  /** Registered remote nests, keyed by alias. Shares one alias namespace with `vaults`. */
  remotes?: Record<string, RemoteNestSpec>;
  /** ISO time first-run onboarding finished (bare `ctx`). */
  onboarded_at?: string;
  /** ISO time first-run onboarding was skipped. */
  skipped_at?: string;
}

/**
 * Caller-supplied metadata attached to an API call (§9.4).
 *
 * `agent` and `session_id` are the two fields every caller is expected to send
 * — they answer "which agent, in which session" for a read or a write. Any
 * other key is custom, and travels verbatim.
 *
 * This is NOT identity: the engine never authenticates it, and never makes a
 * decision from it. It is a label recorded alongside the action so an audit
 * trail can attribute it. Authorization stays with the `RbacHook` and the
 * `actor` on an operation context.
 *
 * Bounded by `clientMetadataSchema` (schemas.ts) — this is written into the
 * append-only version history, so an unbounded payload would be a way to bloat
 * a vault's audit trail.
 */
export interface ClientMetadata {
  /** Name of the calling agent, e.g. "claude-code". */
  agent?: string;
  /** Identifier of the calling session, opaque to the engine. */
  session_id?: string;
  /** Custom keys, recorded verbatim. */
  [key: string]: string | number | boolean | undefined;
}

/** Trace entry for document access (§9.2) */
export interface AccessTrace {
  trace_type: "access";
  document_ref: string;
  document_version: number;
  checkpoint: number;
  author?: string;
  edited_at?: string;
  accessed_at: string;
  /** Caller metadata supplied with the read that produced this trace (§9.4). */
  client?: ClientMetadata;
}

/** Trace entry for source hydration (§9.3) */
export interface SourceHydrationTrace {
  trace_type: "source_hydration" | "source_cache_hit" | "source_failure";
  source_ref: string;
  source_version: number;
  checkpoint: number;
  tools_called: string[];
  server?: string;
  result_hash?: string;
  result_size?: number;
  cache_hit: boolean;
  duration_ms?: number;
  error?: string;
}

export type TraceEntry = AccessTrace | SourceHydrationTrace;

/** Validation error */
export interface ValidationError {
  rule: number;
  path: string;
  message: string;
  field?: string;
}

/** Validation result */
export interface ValidationResult {
  valid: boolean;
  errors: ValidationError[];
}

/** Pack definition (§3.3) */
export interface Pack {
  id: string;
  label: string;
  description?: string;
  query?: string;
  includes?: string[];
  excludes?: string[];
  filters?: {
    node_types?: NodeType[];
  };
  agent_instructions?: string;
  audiences?: string[];
}

/** Parsed contextnest:// URI (§4.1) */
export interface ContextNestUri {
  namespace?: string;
  path: string;
  checkpoint?: number;
  anchor?: string;
  kind: "document" | "tag" | "folder" | "search";
}

/** Result from resolving a URI or selector */
export interface ResolvedResult {
  documents: ContextNode[];
  sourceNodes: ContextNode[];
  agentInstructions?: string;
  traces: TraceEntry[];
}

/** Options for graph traversal */
export interface TraversalOptions {
  /** Maximum hops from seed nodes (default: 2) */
  maxHops: number;
  /** Adaptive: retry with more hops if result set is below this count (default: 1) */
  minResults?: number;
  /** Maximum hops for adaptive expansion (default: 5) */
  maxAdaptiveHops?: number;
}

/** Result of a graph traversal */
export interface TraversalResult {
  /** Node IDs reached by traversal */
  nodeIds: Set<string>;
  /** Actual hops used (may be higher than maxHops if adaptive expansion kicked in) */
  hopsUsed: number;
  /** Total edges followed during traversal */
  edgesTraversed: number;
}

/** Extended result with traversal metadata */
export interface GraphQueryResult extends ResolvedResult {
  /** Hops used in graph traversal */
  hopsUsed: number;
  /** Number of nodes reached */
  nodesTraversed: number;
  /** Query mode used */
  mode: "graph" | "full";
}

/** Verification report for integrity checks (§8.4) */
export interface VerificationReport {
  valid: boolean;
  errors: Array<{
    type:
      | "content_hash_mismatch"
      | "chain_hash_mismatch"
      | "cross_chain_mismatch"
      | "checkpoint_hash_mismatch"
      | "body_drift"
      | "unreadable_history"
      // A document whose frontmatter does not parse, or whose sealed bytes do
      // not open with the vault's key — skipped by every crawl, named here.
      | "unreadable_document"
      // A recorded version can no longer be rebuilt from its keyframe+diff
      // chain (§6.1), even when every stored hash still agrees — e.g. an
      // import overwrote version artifacts and rewrote their fingerprints
      // to match, so the diffs no longer apply.
      | "version_unreconstructable"
      // A pdf node's sidecar (or an archived prior binary) no longer hashes
      // to the sha256 its frontmatter records (§8.4).
      | "sidecar_drift"
      // A pdf node's declared sidecar is not on disk.
      | "sidecar_missing"
      // Encrypted vault, no usable key: content hashes could not be checked.
      // Always makes the report invalid — verification never passes silently.
      | "encrypted_key_required"
      // A sealed artifact failed AES-GCM authentication (tampered, or sealed
      // under a key this vault does not hold).
      | "decryption_failed"
      // A content file in an encrypted vault is stored as plaintext.
      | "unencrypted_file"
      // Forget protocol (§6.3): content a forget erased is back on disk — an
      // artifact for a tombstoned version, a recorded forget whose entry is
      // no longer tombstoned, or a forgotten stub with a body.
      | "forgotten_content_present"
      // A tombstone (or forgotten stub) no forget event accounts for.
      | "unrecorded_tombstone";
    document?: string;
    version?: number;
    checkpoint?: number;
    expected: string | null;
    actual: string;
  }>;
  /**
   * Documents whose file differs from what the index (the manifest writes
   * keep current) holds: added, edited or deleted outside the engine. Writes
   * do not see them, so `context.yaml` and later checkpoints keep the old
   * state until `ctx index`. A warning, never an error — a hand edit is not
   * tampering — and absent when the manifest is not current (the next write
   * re-reads the vault anyway).
   */
  stale_index?: string[];
  /**
   * Versions verified hash-only because the forget protocol erased their
   * content (§6.3.2). Not errors: the chain proves they existed, not what
   * they said. Present only when there are some.
   */
  tombstoned?: Array<{ document: string; version: number }>;
}
