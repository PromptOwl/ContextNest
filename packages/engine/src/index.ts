/**
 * @contextnest/engine — Core engine for Context Nest Specification v3.
 * Public API barrel export.
 */

// Types
export type {
  NodeType,
  Status,
  ForgetReasonCode,
  Transport,
  FederationMode,
  GovernanceTier,
  SuggestionSource,
  ReviewMode,
  HashChainEventType,
  SourceMeta,
  PdfMeta,
  ArchivedMeta,
  ViewMeta,
  ViewBlock,
  ViewTaskField,
  ViewListField,
  ViewRenderMode,
  ViewAudience,
  SkillInput,
  SkillMeta,
  Frontmatter,
  ContextNode,
  IntegrityFailure,
  PendingChange,
  SuggestionMeta,
  HashChainEvent,
  RbacHook,
  EdgeType,
  RelationshipEdge,
  HubEntry,
  ExternalServer,
  ContextYamlDocument,
  ContextYaml,
  VersionEntry,
  DocumentHistory,
  Checkpoint,
  CheckpointHistory,
  NestConfig,
  AccessTrace,
  ClientMetadata,
  SourceHydrationTrace,
  TraceEntry,
  ValidationError,
  ValidationResult,
  Pack,
  ContextNestUri,
  ResolvedResult,
  VerificationReport,
  TraversalOptions,
  TraversalResult,
  GraphQueryResult,
  VaultRegistry,
  VaultRegistryEntry,
  RemoteNestSpec,
  RemoteNestAuth,
} from "./types.js";

// Errors
export {
  ContextNestError,
  ValidationFailedError,
  DocumentNotFoundError,
  InvalidUriError,
  InvalidSelectorError,
  CircularDependencyError,
  IntegrityError,
  FederationNotSupportedError,
  ConfigError,
  UnknownAliasError,
  NoVaultError,
  ZoneChallengeError,
  QuarantineError,
  UnauthorizedActionError,
  ChainBreakError,
  RejectedDocumentError,
  CorruptHistoryError,
  VersionArtifactExistsError,
  ForgottenDocumentError,
  ForgottenVersionError,
  FrontmatterShapeError,
  /** @deprecated retained for back-compat; never thrown post-1.2.0. */
  SupersededDocumentError,
} from "./errors.js";

// RBAC
export {
  denyAllRbac,
  requireCzar,
  requireIngest,
  requireDocOwner,
  filterIngestibleZones,
} from "./rbac.js";

// Suggestions
export {
  stageSuggestion,
  quarantineSuggestion,
  listSuggestions,
  readSuggestion,
  applyStagedEdit,
} from "./suggestions.js";
export type {
  StageSuggestionInput,
  StageSuggestionResult,
} from "./suggestions.js";

// Approval
export {
  approveSuggestion,
  rejectSuggestion,
  rollbackDocument,
  czarDirectEdit,
} from "./approval.js";
export type {
  ApproveSuggestionInput,
  ApprovalResult,
  RejectSuggestionInput,
  RejectionResult,
  RollbackInput,
  RollbackResult,
  CzarDirectEditInput,
  CzarDirectEditResult,
} from "./approval.js";

// Classification
export {
  parseClassificationManifest,
  extractManifestFromClaudeMd,
  classifyDocument,
  detectZoneChallenge,
  classificationManifestSchema,
} from "./classification.js";
export type {
  FolderPattern,
  ClassificationManifest,
  ClassificationResult,
  ContentSignal,
  ClassifyInput,
  ZoneChallenge,
  ZoneChallengeInput,
} from "./classification.js";

// Schemas
export {
  frontmatterSchema,
  archivedMetaSchema,
  nestConfigSchema,
  packSchema,
  versionEntrySchema,
  documentHistorySchema,
  clientMetadataSchema,
  checkpointSchema,
  checkpointHistorySchema,
  suggestionMetaSchema,
  hashChainEventSchema,
  NODE_TYPES,
  STATUSES,
  WRITABLE_STATUSES,
  FORGET_REASON_CODES,
  STATUS_ALIASES,
  TRANSPORTS,
  sourceMetaSchema,
  pdfMetaSchema,
  GOVERNANCE_TIERS,
  SUGGESTION_SOURCES,
  REVIEW_MODES,
  HASH_CHAIN_EVENT_TYPES,
  TAG_PATTERN,
  TITLE_MAX_LENGTH,
  TAG_RULE,
  describeInvalidTag,
  CHECKSUM_PATTERN,
  ZONE_ID_PATTERN,
  CLIENT_METADATA_RESERVED_KEYS,
  CLIENT_METADATA_MAX_CUSTOM_KEYS,
  CLIENT_METADATA_MAX_VALUE_LENGTH,
} from "./schemas.js";

// Typed frontmatter blocks (source / skill) — see typed-blocks.ts
export { applyTypedBlocks } from "./typed-blocks.js";
export type { TypedBlockArgs } from "./typed-blocks.js";

// Parser
export {
  parseDocument,
  validateDocument,
  serializeDocument,
  normalizeTags,
  stripTagPrefix,
  getChecksumContent,
  normalizeStatus,
  explicitStatus,
  isDraft,
  isPendingReview,
  isApproved,
  isPublished,
  isRejected,
  isArchived,
  isForgotten,
  isRetrievable,
  /** @deprecated returns false for all post-normalization nodes. Use isRejected. */
  isSuperseded,
} from "./parser.js";

// Engine version (baked in at build time; see version.ts).
export { ENGINE_VERSION } from "./version.js";

// Config
export { parseConfig, parseSyntaxConfig } from "./config.js";
export type { SyntaxConfig } from "./config.js";

// Vault registry (central alias → path mapping).
// NOTE: writeRegistry is intentionally NOT re-exported — it bypasses alias/path
// validation, so external callers must go through addVault/removeVault/
// setDefaultVault. It stays exported from ./registry.js for the engine's own
// tests, but is not part of the public API surface.
export {
  ALIAS_PATTERN,
  ACCOUNT_NAME_PATTERN,
  getRegistryDir,
  getRegistryPath,
  readRegistry,
  markOnboarding,
  isVaultRoot,
  isRefusedCwd,
  assertVaultRoot,
  findLocalVault,
  addVault,
  addRemote,
  removeVault,
  renameVault,
  pruneVaults,
  setDefaultVault,
  setVaultDescription,
  listVaults,
  resolveVaultPath,
  resolveNest,
  describeRemoteEndpoint,
} from "./registry.js";
export type {
  AddVaultOptions,
  AddRemoteOptions,
  RemoveVaultResult,
  RenameVaultResult,
  PrunedVault,
  PruneVaultsResult,
  VaultListEntry,
  VaultResolutionSource,
  ResolveVaultOptions,
  ResolvedVault,
  ResolvedNest,
} from "./registry.js";

// Remote nest client (MCP over stdio/http; lazy-loads the MCP SDK).
export {
  connectRemoteNest,
  RemoteUnreachableError,
  RemoteTimeoutError,
  RemoteAuthError,
  REMOTE_DEFAULT_TIMEOUT_MS,
  REMOTE_HTTP_DEFAULT_TIMEOUT_MS,
} from "./remote-nest.js";
export type { RemoteNestConnection } from "./remote-nest.js";

// Storage
export {
  NestStorage,
  UNSTAGED_DRIFT_SENTINEL,
  normalizeDocumentId,
  normalizeFolder,
  assertWritableDocumentId,
  assertNotMachineryPath,
  assertErasableDocumentId,
  assertResolvesOutsideMachinery,
  assertWritableDocumentPath,
  machineryAliasSegment,
  assertFitsFileSystem,
} from "./storage.js";
export type {
  LayoutMode,
  ReadDocumentOptions,
  CheckpointChainState,
  FolderEntry,
  NestStorageOptions,
} from "./storage.js";

// Encrypted vaults (opt-in; default vaults stay plain Markdown)
export * from "./encryption/index.js";

// Document filtering — shared by context_list and by surfaces that filter a
// document list they already hold.
export { filterDocuments } from "./filters.js";
export type { DocumentFilters } from "./filters.js";

// URI
export { parseUri, canonicalizeUri, serializeUri, extractPath } from "./uri.js";

// Resolver
export { Resolver, forgottenView, DEFAULT_FIELD_BOOSTS, LEGACY_FIELD_BOOSTS } from "./resolver.js";
export type { ResolverOptions, FieldBoosts } from "./resolver.js";

// Retrieval modes (semantic / hybrid search, embedding index)
export {
  SEARCH_MODES,
  parseSearchConfig,
  searchConfigSchema,
  type SearchMode,
  type SearchConfig,
  type EmbeddingsConfig,
  type RerankConfig,
} from "./semantic/config.js";
export {
  registerEmbeddingProvider,
  registerReranker,
  createEmbeddingProvider,
  createReranker,
  type EmbeddingProvider,
  type Reranker,
  type EmbedKind,
} from "./semantic/providers.js";
export { createBedrockEmbeddingProvider, createBedrockReranker, type BedrockInvoke } from "./semantic/bedrock.js";
export { splitPassages, DEFAULT_PASSAGE_CHARS } from "./semantic/passages.js";
export { EmbeddingStore, EMBEDDINGS_DIR, embeddingText, contentHash } from "./semantic/embedding-store.js";
export {
  rrfFuse,
  exactSeeds,
  semanticSearch,
  rerankHits,
  selectPassages,
  DEFAULT_RERANK_TOP_N,
  type RerankUnit,
  type RerankOptions,
  buildEmbeddings,
  RRF_K,
  DEFAULT_FUSION_WEIGHTS,
  type RankedHit,
  type HitScores,
} from "./semantic/hybrid.js";

// Inline extraction
export {
  extractContextLinks,
  extractTags,
  extractMentions,
  countTasks,
  buildRelationships,
  buildRelationshipsWithStats,
  buildBacklinks,
  findDanglingReferences,
  extractSection,
} from "./inline.js";
export type { DanglingReference, RelationshipStats } from "./inline.js";

// Selector grammar
export { tokenize } from "./selector/lexer.js";
export type { Token, TokenType } from "./selector/lexer.js";
export { parseSelector } from "./selector/parser.js";
export type { SelectorNode } from "./selector/parser.js";
export { SELECTOR_GRAMMAR, SELECTOR_FILTERS } from "./selector/grammar.js";
export { evaluate } from "./selector/evaluator.js";
export type { EvaluatorOptions } from "./selector/evaluator.js";

// Wiki-link seeds + ungated traversal (plumbing — the eligibility GATE stays
// with the consumer; these primitives never gate by status/permission)
export {
  extractWikiLinks,
  buildWikiTitleIndex,
  resolveWikiSeeds,
  resolveWikiTarget,
  resolveContextLink,
  contextLinkTarget,
  extractLinkedIds,
  traverseWikiGraph,
} from "./wiki-graph.js";
export type { WikiDocLike, WikiTitleIndex, WikiTraversalResult } from "./wiki-graph.js";

// Stewards format (parse/serialize only — enforcement stays with the consumer)
export {
  parseStewards,
  serializeStewards,
  STEWARDS_FILENAMES,
} from "./stewards.js";
export type { StewardRole, StewardEntry, StewardsConfig } from "./stewards.js";

// Packs
export { PackLoader, invalidPackSelectors } from "./packs.js";

// Versioning
export { VersionManager } from "./versioning.js";

// Integrity
export {
  normalizeForHash,
  sha256,
  sha256Bytes,
  computeContentHash,
  computeChainHash,
  computeCheckpointHash,
  canonicalJson,
  verifyDocumentChain,
  verifyCheckpointChain,
  detectDrift,
  verifyRemoteDelta,
  INTEGRITY_WARNING,
  withIntegrityWarning,
} from "./integrity.js";
export type {
  DriftReport,
  RemoteDeltaInput,
  RemoteDeltaVerification,
} from "./integrity.js";

// Checkpoints
export {
  CheckpointManager,
  scanCheckpointDrift,
  getLatestCheckpoint,
  getLatestCheckpointNumber,
} from "./checkpoint.js";
export type {
  CheckpointDriftScanInput,
  CheckpointDriftScanResult,
  DriftScanEntry,
} from "./checkpoint.js";

// Hygienist (background drift scanner)
export { runHygienistScan } from "./hygienist.js";
export type {
  HygienistInput,
  HygienistEntry,
  HygienistResult,
} from "./hygienist.js";

// Publish
export { publishDocument, publishDocuments, writePublishedVersion, sealWrites } from "./publish.js";
export type {
  PublishOptions,
  PublishResult,
  BulkPublishOptions,
  BulkPublishResult,
} from "./publish.js";

// Node lifecycle — archive, move, and putting a sealed version back
export {
  archiveDocument,
  unarchiveDocument,
  moveDocument,
  readVersionSource,
  restoreSealedVersion,
} from "./lifecycle.js";
export type { ArchiveOptions, MoveOptions } from "./lifecycle.js";

// Forget protocol (§6.3) — erasure that keeps verification intact
export {
  forgetDocument,
  forgetLog,
  deleteDocumentWithTombstone,
  assertNotForgotten,
  applyImportedTombstones,
} from "./forget.js";
export type {
  ForgetOptions,
  ForgetResult,
  DeleteOptions,
  DeleteResult,
} from "./forget.js";
export {
  FORGET_EVENT_TYPE,
  MIN_FORGETTABLE_BODY_LENGTH,
  buildTombstoneIndex,
  importVerdict,
  isPathForgotten,
  forgettableBodyHash,
} from "./tombstones.js";
export type { TombstoneIndex, TombstoneRecord } from "./tombstones.js";

// Source graph
export {
  buildDependencyGraph,
  topologicalSortSources,
  detectCycles,
} from "./source-graph.js";

// Index generation
export { generateContextYaml, generateContextYamlWithStats } from "./index-generator.js";
export { buildManifest, manifestEntry, type Manifest, type ManifestEntry } from "./manifest.js";
export type { GenerateContextYamlOptions } from "./index-generator.js";
export { generateIndexMd } from "./index-md-generator.js";

// Injection
export { ContextInjector } from "./injection.js";
export type { InjectorOptions } from "./injection.js";

// Graph traversal
export { GraphTraverser } from "./graph-traverser.js";
export { GraphQueryEngine, annotateIntegrity } from "./graph-query-engine.js";
export type { GraphQueryOptions } from "./graph-query-engine.js";
export { evaluateFromIndex } from "./selector/index-evaluator.js";
export type { IndexEvaluatorOptions } from "./selector/index-evaluator.js";

// Agent config generation
export { generateAgentConfigs, mergeAgentConfig } from "./agent-configs.js";
export {
  slugify,
  slugifyImportPath,
  isVersionArtifactPath,
  sanitizeImportedFrontmatter,
  sanitizeImportedTags,
} from "./import-hygiene.js";
export type { AgentConfigInput, AgentConfigFile } from "./agent-configs.js";

// Tracing
export { TraceLogger } from "./tracing.js";

// Chain event log (persistent governance audit trail)
export { ChainEventLog } from "./chain-log.js";

// Vault-hosted skills
export {
  HARNESSES,
  INSTALL_SCOPES,
  INSTALL_MODES,
  NotASkillNodeError,
  assertSkillNode,
  skillNameFromPath,
  substitutePlaceholders,
  renderSkill,
  buildInstallManifest,
} from "./skills.js";
export type {
  Harness,
  InstallScope,
  InstallMode,
  SkillSource,
  RenderOptions,
  RenderedSkill,
  ManifestFile,
  InstallManifest,
} from "./skills.js";
export { withVaultLock, VaultLockTimeoutError, LOCK_DIRNAME } from "./vault-lock.js";

// Human review gate — see review.ts
export {
  REVIEW_HOLD_NOTE_PREFIX,
  REVIEW_OFF_COMMAND,
  readReviewMode,
  setReviewMode,
  isReviewHold,
  listReviewHolds,
  currentReviewProposal,
  stageReviewHold,
  listPendingReview,
  approveReview,
  rejectReview,
  reviewHeldMessage,
} from "./review.js";
export type {
  ReviewHold,
  PendingReviewItem,
  ReviewDecisionOptions,
  ApproveReviewResult,
  RejectReviewResult,
} from "./review.js";

// Structure rules (§11.1) — see structure.ts / structure-store.ts
export {
  compileStructure,
  checkDocument,
  checkUpdate,
  structureView,
  checkFolder,
  checkDeleteDocument,
  checkDeleteFolder,
  scaffoldPlan,
  auditStructure,
  resolveFolder,
  describeStructure,
  enforceStructure,
  documentFolders,
  MAX_MATCHED_NAME,
  comparableSegment,
} from "./structure.js";
export type {
  StructureConfig,
  StructureDoc,
  Violation,
  ViolationCode,
  CompiledStructure,
  CompiledRule,
  FolderRuleView,
  ResolvedFolderRule,
  StructureView,
} from "./structure.js";
export {
  setStructure,
  enforcedStructure,
  missingFolders,
  scaffoldFolders,
  assertStructureUpdate,
  assertStructureDelete,
  scaffoldFirstPublish,
  assertStructurePublish,
  structurePublishViolations,
  sealedHead,
  structureReport,
  isEnforced,
} from "./structure-store.js";

// PDF nodes (§1.11) — extraction, the verified binary reader, and the sidecar path.
export {
  extractPdf,
  isPdf,
  pdfExtractorVersion,
  PDF_IMPORTER_VERSION,
  PDF_EXTRACTOR,
  UNPDF_VERSION,
  DEFAULT_PDF_MAX_BYTES,
} from "./importers/pdf.js";
export type { PdfExtraction } from "./importers/pdf.js";
export { readPdfBinary, readPdfMeta, pdfSidecarPath } from "./pdf-nodes.js";

// View nodes (§1.12)
export {
  viewMetaSchema,
  isVaultRef,
  VIEW_BLOCK_KINDS,
  VIEW_RENDER_MODES,
  VIEW_AUDIENCES,
  VIEW_LAYOUTS,
  VIEW_LIST_FIELDS,
  VIEW_LIST_TASK_FIELDS,
  VIEW_TASK_FIELDS,
  VIEW_TASK_BOARD_FIELDS,
} from "./view-schema.js";
export { resolveView, viewFingerprint, DEFAULT_VIEW_LIST_LIMIT } from "./view-nodes.js";
export type {
  ResolveViewOptions,
  ResolvedView,
  ResolvedViewBlock,
  ResolvedMdBlock,
  ResolvedListBlock,
  ResolvedListItem,
  ResolvedCalloutBlock,
  ServerResolvedBlock,
  ViewBlockUnavailableReason,
} from "./view-nodes.js";
export type { ReadPdfBinaryOptions } from "./pdf-nodes.js";

// ─── Importers ───────────────────────────────────────────────────────────────
export {
  jatsToDocument,
  linkCitations,
  buildCitationIndex,
  splitJatsArticles,
  JATS_IMPORTER_VERSION,
} from "./importers/jats.js";
export type {
  JatsImportOptions,
  JatsImportResult,
  JatsPaperMeta,
  JatsRef,
  CitationIndex,
} from "./importers/jats.js";
