/**
 * contextnest-cli — Command-line tool for Context Nest vault operations.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import pathMod from "node:path";
import readline from "node:readline";
import { homedir, hostname, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Command, Help, InvalidArgumentError } from "commander";

import { CLI_VERSION } from "./version.js";
import chalk from "./color.js";
import {
  NestStorage,
  validateDocument,
  parseSelector,
  evaluate,
  Resolver,
  PackLoader,
  invalidPackSelectors,
  VersionManager,
  CheckpointManager,
  ContextInjector,
  GraphQueryEngine,
  publishDocuments,
  ContextNestError,
  DocumentNotFoundError,
  assertVaultRoot,
  isRefusedCwd,
  generateContextYamlWithStats,
  buildRelationships,
  findDanglingReferences,
  buildManifest,
  withVaultLock,
  generateIndexMd,
  generateAgentConfigs,
  mergeAgentConfig,
  verifyCheckpointChain,
  topologicalSortSources,
  detectCycles,
  serializeDocument,
  parseUri,
  stageSuggestion,
  listSuggestions,
  approveSuggestion,
  rejectSuggestion,
  resolveVaultPath,
  resolveNest,
  describeRemoteEndpoint,
  addVault,
  addRemote,
  removeVault,
  renameVault,
  pruneVaults,
  setDefaultVault,
  setVaultDescription,
  listVaults,
  readRegistry,
  markOnboarding,
  findLocalVault,
  getRegistryPath,
  getRegistryDir,
  ALIAS_PATTERN,
  normalizeStatus,
  normalizeDocumentId,
  isPublished,
  isRejected,
  FORGET_REASON_CODES,
  HARNESSES,
  SELECTOR_GRAMMAR,
  encryptVault,
  decryptVault,
  setDefaultVaultKeyStore,
  type EncryptVaultResult,
  readReviewMode,
  setReviewMode,
  listPendingReview,
  approveReview,
  rejectReview,
  REVIEW_OFF_COMMAND,
  enforcedStructure,
  checkDocument,
  parseDocument,
  SEARCH_MODES,
  type SearchMode,
} from "@promptowl/contextnest-engine";
import type { IntegrityFailure, RemoteNestSpec } from "@promptowl/contextnest-engine";
import {
  remoteTarget,
  remoteList,
  remoteQuery,
  remoteSearch,
  remoteEmbed,
  remoteRead,
  bodyOnly,
  remoteVerify,
  remoteHistory,
  remoteAdd,
  remoteUpdate,
  remotePublish,
  remoteDelete,
  remoteMove,
  remoteStructure,
  expandServerVaults,
  folderFromId,
  remoteFetchRecipe,
  slugLabel,
  remoteTaskLog,
} from "./remote.js";
import {
  hasTaskFieldArgs,
  localTaskFieldsError,
  parseIsoDate,
  parseTaskLogStatus,
  taskFieldArgs,
} from "./task-fields.js";
import { planPull, applyPull, type PullStep, kindDocId, parseKindDocument } from "./pull.js";
import { planKindApply, executeKindPlan, renderKindPlan, parseStewardMappings, type KindStep } from "./kind.js";
import {
  listJsonEntry,
  queryJsonPayload,
  searchLimit,
  printSearchResults,
  type SearchHitView,
  titleFromId,
  documentId,
  parseTagsOption,
  printStructure,
  type StructureOutput,
} from "./doc-views.js";
import { createEngineApi } from "@promptowl/contextnest-engine/api";
import type { OperationContext } from "@promptowl/contextnest-engine/api";
import type {
  ContextNode,
  Frontmatter,
  LayoutMode,
  GovernanceTier,
  RbacHook,
  VaultRegistry,
  ClientMetadata,
} from "@promptowl/contextnest-engine";
import { getStarter, listStarters } from "./starters/index.js";
import { buildDoctorReport, defaultVaultStatus } from "./doctor.js";
import { detectAgentTools, type AgentTool } from "./agent-tools.js";
import { NO_VAULT_LINE, isBareInvocation, isHeadless, runOnboarding, shouldOnboard } from "./first-run.js";
import { generateWelcomeHtml, openInBrowser, openUrlInBrowser } from "./welcome-html.js";
import { choicesToCommand, setupBaseUrl, waitForChoices } from "./setup.js";
import { telemetryConsent } from "./telemetry/index.js";
import { loadCloudToken } from "./credentials.js";
import {
  accountKey,
  emptyServerMap,
  isNestScope,
  splitAccountKey,
  tokensForServerEndpoint,
  assertServerMapWritable,
  keyForEndpoint,
  keysUnderServer,
  loadServerMap,
  loggedInServers,
  nestScopeUrl,
  normalizeServerUrl,
  removeServer,
  saveServerMap,
  savedTokenFor,
  upsertServer,
  type ServerCredential,
  type ServerMap,
} from "./server-credentials.js";
import { NoBrowserLoginError, deviceLogin, parsePastedKey, resolvePushKey } from "./login.js";
import {
  aliasesFor,
  coversServer,
  deriveServerAlias,
  loginHintLine,
  loginTargetOfAlias,
  mayShowLoginHint,
  nestIdOf,
  scopeForEndpoint,
  serverOrigin,
  unregisteredLogins,
} from "./login-registry.js";
import { hintsDisabled, setHintsEnabled } from "./hints.js";
import { CliVaultKeyStore } from "./vault-key-store.js";
import { renderDocumentHtml } from "./render-html.js";
import { collectJatsFiles, enrichPubTator, fetchPmcSources, importJats } from "./import-papers.js";
import { parseLicenseList } from "./pubmed.js";
import {
  configureSafety,
  openWriteScope,
  closeWriteScope,
  noteExternalWrite,
  openRegistrySandbox,
  registryPathForLog,
  sandboxPath,
  realRootPath,
  isDryRun,
  isForce,
  confirmOrExit,
  canAskUser,
  ask,
  ensureOverwritable,
  assertSafeEndpoint,
  assertNotRedirected,
  NO_REDIRECT,
} from "./safety.js";
import { resolveHeldWrite } from "./review-gate.js";
import { rerootForDiscovery, countHeldMatches, heldSearchHint } from "./onboarding-hints.js";
import {
  asPendingConfirmation,
  pollUntilDecided,
  resolveTimeoutMs,
  exitCodeFor,
  type TerminalOutcome,
} from "./push-confirm.js";
import { constructFields } from "./push-construct.js";

/** Commander collector for repeatable `--client key=value` flags. */
function collectClientPair(value: string, previous: string[]): string[] {
  return [...previous, value];
}

// Encrypted-vault KEKs live in the same secure credential store as the login
// (OS keychain / encrypted file), with the engine's interim file as fallback.
setDefaultVaultKeyStore(new CliVaultKeyStore());

const program = new Command();

program
  .name("ctx")
  .description("Context Nest CLI — manage structured, versioned context vaults")
  .version(CLI_VERSION)
  // Global selector: target a registered vault by alias from any directory.
  // When omitted, resolution falls back to env vars, the local vault, then the
  // registry default (see resolveVaultPath precedence in the engine).
  .option("--vault <alias>", "Target a registered vault by alias (see `ctx vault list`)")
  // File-safety rails — global so every write command answers to the same
  // three flags. See safety.ts for the mechanics.
  .option("--dry-run", "Preview a write command against a throwaway copy of the vault; touch nothing")
  .option("-y, --yes", "Skip confirmation prompts (required for destructive commands in scripts/CI)")
  .option("--force", "Overwrite existing files, and allow plaintext-HTTP pushes")
  // Caller attribution (spec §9.4). Global so a write and a read attribute the
  // same way, and env-backed so a coding-agent plugin that shells out to `ctx`
  // can set them once for a whole session instead of on every invocation.
  .option(
    "--agent <name>",
    "Name of the calling agent, recorded with reads and writes (env: CONTEXTNEST_AGENT)",
  )
  .option(
    "--session <id>",
    "Calling session id, recorded with reads and writes (env: CONTEXTNEST_SESSION_ID)",
  )
  // The human the write is recorded for (`edited_by`, the `By:` line in
  // history) — distinct from --agent, which names the program that wrote it.
  // Env-backed for the same reason: set once per session, one version carries
  // both. Commands with their own `-a, --author` share this same value.
  .option(
    "--author <email>",
    "Human author recorded as edited_by on writes (env: CONTEXTNEST_AUTHOR)",
  )
  .option(
    "--client <key=value>",
    "Extra caller metadata, repeatable (e.g. --client workspace=acme)",
    collectClientPair,
    [] as string[],
  );

// ---------------------------------------------------------------------------
// Friendly top-level help
//
// Commander's default `--help` prints every command in one flat, unexplained
// list. For a 20+ command CLI that's hard to scan, so we replace the ROOT
// command's help with a grouped, example-led screen. Subcommand help (e.g.
// `ctx vault --help`) keeps Commander's default rendering.
// ---------------------------------------------------------------------------

/** Commands grouped by what the user is trying to do, with plain-English blurbs. */
const HELP_GROUPS: { title: string; commands: [name: string, blurb: string][] }[] = [
  {
    title: "Set up a vault",
    commands: [
      ["setup", "Pick vault options and agent connect steps on a web page, then create a local vault or connect a cloud nest"],
      ["init", "Create a new vault here (try --starter for a ready-made template)"],
      ["vault", "Manage named vaults so you can switch with --vault <alias>"],
      ["welcome", "Open the vault's welcome page in your browser"],
      ["doctor", "Check versions, the vault registry and the current directory for problems"],
      ["config", "Vault settings (ctx config set review off)"],
    ],
  },
  {
    title: "Create & edit documents",
    commands: [
      ["add", "Add a new document"],
      ["read", "Show a document (add --html to open it in the browser)"],
      ["update", "Edit a document, then publish a new version (held instead when review is on)"],
      ["review", "List, approve or reject writes held for review"],
      ["task", "Log what you did on a task in a remote nest (working / done / blocked)"],
      ["delete", "Remove a document and its version history"],
    ],
  },
  {
    title: "Find & retrieve context",
    commands: [
      ["list", "Browse documents (filter with --type / --status / --tag)"],
      ["search", "Search the vault: lexical (default), semantic or hybrid (--mode)"],
      ["embed", "Build or refresh the embedding index for semantic/hybrid search"],
      ["query", "Pull context for an agent by selector — graph-aware and token-cheap"],
      ["resolve", "List the documents a selector matches"],
      ["pack", "Bundle documents into reusable context packs"],
    ],
  },
  {
    title: "Versions & snapshots",
    commands: [
      ["publish", "Bump a document's version and record a checkpoint"],
      ["history", "Show a document's version history"],
      ["reconstruct", "Rebuild a specific past version of a document"],
      ["checkpoint", "Inspect vault-wide snapshots"],
    ],
  },
  {
    title: "Integrity & governance",
    commands: [
      ["verify", "Check every hash chain for tampering"],
      ["validate", "Check documents against the Context Nest spec"],
      ["drift", "Review edits made outside the CLI (suggestion workflow)"],
      ["index", "Regenerate context.yaml and INDEX.md"],
    ],
  },
  {
    title: "Import & enrich",
    commands: [
      ["import", "Bring external files in as nodes (pdf, jats, pubmed)"],
      ["enrich", "Add curated annotations to imported nodes (pubtator)"],
    ],
  },
  {
    title: "Share",
    commands: [
      ["push", "Push the vault to a hosted ContextNest server"],
      ["pull", "Pull a recipe from a remote nest into this vault, as drafts with lineage"],
      ["kind", "Apply a pulled kind (edge types, edges, schedules, plugins, stewards) to a hosted nest"],
    ],
  },
];

/** Renders the grouped root help screen. */
function renderRootHelp(): string {
  const indent = "  ";
  const names = HELP_GROUPS.flatMap((g) => g.commands.map(([n]) => n));
  const col = Math.max(...names.map((n) => n.length)) + 3;
  const lines: string[] = [];

  lines.push(`${chalk.bold("Context Nest")} — a structured, versioned knowledge base your AI agents can query.`);
  lines.push("");
  lines.push(chalk.bold("USAGE"));
  lines.push(`${indent}ctx <command> [options]`);
  lines.push(`${indent}${chalk.dim("ctx --vault <alias> <command>   run against a named vault from any folder")}`);
  lines.push("");
  lines.push(chalk.bold("GETTING STARTED"));
  for (const [cmd, hint] of [
    ["ctx init", "create a vault in the current folder"],
    ['ctx add notes/idea', "add a document"],
    ['ctx query "#tag"', "retrieve matching context for an agent"],
    ["ctx publish notes/idea", "version the document and snapshot the vault"],
  ] as const) {
    lines.push(`${indent}${chalk.cyan(cmd.padEnd(24))} ${chalk.dim(hint)}`);
  }
  lines.push("");
  lines.push(chalk.bold("COMMANDS"));
  for (const group of HELP_GROUPS) {
    lines.push(`${indent}${chalk.bold(group.title)}`);
    for (const [name, blurb] of group.commands) {
      lines.push(`${indent}${indent}${chalk.cyan(name.padEnd(col))}${blurb}`);
    }
    lines.push("");
  }
  lines.push(chalk.bold("GLOBAL OPTIONS"));
  lines.push(`${indent}${chalk.cyan("--vault <alias>".padEnd(col + 2))}target a registered vault by alias`);
  lines.push(`${indent}${chalk.cyan("--dry-run".padEnd(col + 2))}preview a write command without touching the filesystem`);
  lines.push(`${indent}${chalk.cyan("-y, --yes".padEnd(col + 2))}skip confirmation prompts`);
  lines.push(`${indent}${chalk.cyan("--force".padEnd(col + 2))}allow overwriting existing files`);
  lines.push(`${indent}${chalk.cyan("--agent <name>".padEnd(col + 2))}name of the calling agent, recorded with reads and writes`);
  lines.push(`${indent}${chalk.cyan("--session <id>".padEnd(col + 2))}calling session id, recorded with reads and writes`);
  lines.push(`${indent}${chalk.cyan("--author <email>".padEnd(col + 2))}human author recorded as edited_by on writes`);
  lines.push(`${indent}${chalk.cyan("--client <k=v>".padEnd(col + 2))}extra caller metadata, repeatable`);
  lines.push(`${indent}${chalk.cyan("-V, --version".padEnd(col + 2))}print the version number`);
  lines.push(`${indent}${chalk.cyan("-h, --help".padEnd(col + 2))}show this help`);
  lines.push("");
  lines.push(chalk.bold("CALLER ATTRIBUTION"));
  lines.push(`${indent}${chalk.cyan("--agent")} and ${chalk.cyan("--session")} record WHO is calling on every read and write.`);
  lines.push(`${indent}A write stores them in version history, where ${chalk.cyan("ctx history")} shows them. Set`);
  lines.push(`${indent}${chalk.cyan("CONTEXTNEST_AGENT")}/${chalk.cyan("CONTEXTNEST_SESSION_ID")} to attribute a whole session at once.`);
  lines.push(`${indent}${chalk.cyan("--author")} records the human the write is for, as ${chalk.cyan("edited_by")} (the ${chalk.cyan("By:")} line).`);
  lines.push(`${indent}Set ${chalk.cyan("CONTEXTNEST_AUTHOR")} to apply it to a whole session. Default: cli@contextnest.local.`);
  lines.push("");
  lines.push(chalk.bold("FILE SAFETY"));
  lines.push(`${indent}Every command that writes asks before it does, then prints the exact list of`);
  lines.push(`${indent}files it created, modified or deleted. Nothing is overwritten silently.`);
  lines.push(`${indent}${chalk.cyan("--dry-run")} runs the command against a temp copy of the vault and reports the`);
  lines.push(`${indent}real file list without touching yours. In a non-interactive shell (agents, CI)`);
  lines.push(`${indent}destructive commands refuse unless ${chalk.cyan("--yes")} or ${chalk.cyan("--force")} is passed.`);
  lines.push("");
  lines.push(chalk.dim(`Run ${chalk.reset("ctx <command> --help")}${chalk.dim(" for the options and details of any command.")}`));
  lines.push("");

  return lines.join("\n");
}

// Scope the custom formatter to the root command only; subcommands fall back to
// Commander's default Help rendering.
program.configureHelp({
  formatHelp(cmd, helper) {
    if (cmd === program) return renderRootHelp();
    return Help.prototype.formatHelp.call(helper, cmd, helper);
  },
});

// The --vault alias selected for the currently-running command. Captured by a
// preAction hook so it works whether the flag is given before the subcommand
// (`ctx --vault work list`) or after it (`ctx list --vault work`).
let selectedVaultAlias: string | undefined;

/**
 * Caller attribution for the currently-running command (spec §9.4) — the
 * `client` block every catalog call carries. Captured by the same preAction
 * hook as the vault alias, for the same reason: the flags work before or after
 * the subcommand.
 */
let callClient: ClientMetadata | undefined;

/** `edited_by` when neither --author nor CONTEXTNEST_AUTHOR is given. */
const DEFAULT_AUTHOR = "cli@contextnest.local";

/**
 * The human author for the currently-running command, captured by the same
 * preAction hook as `callClient`. Undefined means "use the default".
 */
let callAuthor: string | undefined;

/**
 * Resolve the human author from the flag and env.
 *
 * Same precedence as --agent: the flag (global `--author`, or a command's own
 * `-a, --author`) beats CONTEXTNEST_AUTHOR. Blank values count as unset, so an
 * exported-but-empty variable cannot record an empty `edited_by`.
 */
function resolveAuthor(flag: string | undefined): string | undefined {
  const fromFlag = flag?.trim();
  if (fromFlag) return fromFlag;
  const fromEnv = process.env.CONTEXTNEST_AUTHOR?.trim();
  return fromEnv || undefined;
}

/** The actor every local write of this run records as `edited_by`. */
function cliActor(): string {
  return callAuthor ?? DEFAULT_AUTHOR;
}

/**
 * Build the `client` block from flags and env.
 *
 * Env is the fallback, not an override: a coding-agent plugin exports
 * CONTEXTNEST_AGENT/CONTEXTNEST_SESSION_ID once for a whole session, and a
 * one-off `ctx --agent …` on top of that still wins.
 *
 * Returns undefined when nothing was supplied, so an unattributed run writes no
 * empty `client:` key into history.
 */
function buildCallClient(opts: {
  agent?: string;
  session?: string;
  client?: string[];
}): ClientMetadata | undefined {
  const client: ClientMetadata = {};
  const agent = opts.agent ?? process.env.CONTEXTNEST_AGENT;
  const session = opts.session ?? process.env.CONTEXTNEST_SESSION_ID;
  if (agent) client.agent = agent;
  if (session) client.session_id = session;

  for (const pair of opts.client ?? []) {
    // Split on the FIRST `=` only — a value may legitimately contain one
    // (a URL, a base64 fragment), and splitting on every one would truncate it.
    const eq = pair.indexOf("=");
    const key = eq > 0 ? pair.slice(0, eq).trim() : "";
    // `" =v"` has an `=` past position 0 but no key once trimmed.
    if (!key) {
      console.error(chalk.red(`Invalid --client "${pair}" — expected key=value`));
      process.exit(1);
    }
    // Recorded as a STRING, always. Coercing digits to numbers would silently
    // rewrite `version=1.0` as 1 and `build=007` as 7 — a shell argument is
    // text, and an audit record that quietly loses characters is worse than one
    // that stores a number as "2". Callers needing real scalars use the API.
    client[key] = pair.slice(eq + 1);
  }

  return Object.keys(client).length > 0 ? client : undefined;
}

/** One-line rendering of a recorded `client` block: `agent (session), k=v`. */
function formatClient(client: ClientMetadata): string {
  const { agent, session_id, ...custom } = client;
  const head = agent ?? "(unnamed agent)";
  const session = session_id ? ` (session ${session_id})` : "";
  const extras = Object.entries(custom)
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(", ");
  return `${head}${session}${extras ? `, ${extras}` : ""}`;
}

/**
 * The engine API with this run's caller attribution folded in.
 *
 * Every CLI call goes through here rather than `createEngineApi()` directly, so
 * a new command cannot silently ship unattributed: there is one place the
 * `client` block is attached, not thirteen. An input that names its own
 * `client` wins, which is what lets a command attribute a call more precisely
 * than the global flags do.
 */
function cliApi() {
  const api = createEngineApi();
  return {
    run<T = unknown>(
      name: string,
      input: Record<string, unknown>,
      ctx: OperationContext,
    ): Promise<T> {
      const merged =
        callClient && input.client === undefined ? { ...input, client: callClient } : input;
      return api.run<T>(name, merged, ctx);
    },
  };
}

/**
 * Commands that mutate the vault tree. Listed explicitly rather than audited
 * unconditionally: the snapshot-diff behind the action log costs a full walk
 * of the vault, and `ctx query` sits on the hot path for every agent turn.
 *
 * Commands that write OUTSIDE the vault (`vault *`, `push`, `read --out`)
 * are absent on purpose — they report through `noteExternalWrite` or, for the
 * registry, through `REGISTRY_WRITE_COMMANDS` below.
 *
 * MUST BE UPDATED when a write command is added or renamed. A command missing
 * from both sets silently loses --dry-run redirection and its action log; the
 * confirmation prompt is unaffected, since that lives at the call site. The
 * `[regression] file safety — command coverage` suite catches a rename (every
 * listed name has to resolve to a real command) but cannot catch a brand-new
 * command nobody classified.
 */
const VAULT_WRITE_COMMANDS = new Set([
  "init",
  "add",
  "update",
  "delete",
  "forget",
  "archive",
  "unarchive",
  "publish",
  "index",
  "welcome",
  "checkpoint rebuild",
  "drift stage",
  "drift approve",
  "drift reject",
  "config set",
  "review approve",
  "review reject",
  "import pdf",
  "import jats",
  "import pubmed",
  "enrich pubtator",
  "pull",
]);

/**
 * Commands whose write target is the global registry rather than a vault.
 * They get the registry redirected into a throwaway copy under --dry-run, so
 * the real engine calls still run and still refuse what they would refuse.
 */
const REGISTRY_WRITE_COMMANDS = new Set([
  "vault add",
  "vault describe",
  "vault rename",
  "vault remove",
  "vault default",
  "vault prune",
]);

/** Full space-separated path of a command, e.g. `drift approve`. */
function commandPath(cmd: Command): string {
  const parts: string[] = [];
  for (let c: Command | null = cmd; c && c !== program; c = c.parent) parts.unshift(c.name());
  return parts.join(" ");
}

/**
 * A person at a terminal who logged in before `ctx login` registered servers has
 * a key and no vault for it: say so, on every command, until they register it
 * or run `ctx hints off`. stderr-on-a-TTY only, so agents, CI and pipes never see it.
 */
async function printLoginHint(command: string, json: boolean): Promise<void> {
  try {
    if (
      !mayShowLoginHint({
        stderrIsTTY: Boolean(process.stderr.isTTY),
        json,
        command,
        env: process.env,
        disabled: hintsDisabled(),
      })
    ) {
      return;
    }
    const reg = readRegistry();
    const open = unregisteredLogins(await loggedInServers(), reg.remotes);
    for (const server of open) {
      const alias = deriveServerAlias(server.url, (a) => Boolean(reg.vaults[a] || reg.remotes?.[a]));
      console.error(chalk.yellow(loginHintLine(server, alias)));
    }
  } catch {
    // A hint must never break the command it rides on.
  }
}

program.hook("preAction", async (_thisCommand, actionCommand) => {
  const opts = actionCommand.optsWithGlobals();
  selectedVaultAlias = opts.vault as string | undefined;
  callClient = buildCallClient(opts as { agent?: string; session?: string; client?: string[] });
  callAuthor = resolveAuthor(opts.author as string | undefined);
  configureSafety({ dryRun: opts.dryRun, yes: opts.yes, force: opts.force });

  const name = commandPath(actionCommand);
  await printLoginHint(name, Boolean(opts.json));

  if (REGISTRY_WRITE_COMMANDS.has(name)) {
    // openRegistrySandbox redirects CONTEXTNEST_CONFIG_DIR under --dry-run and
    // returns the real directory, so the log names the registry the user has
    // rather than the throwaway copy the run wrote into.
    const realRegistryDir = await openRegistrySandbox();
    await openWriteScope(getRegistryDir(), {
      sandbox: false,
      absolutePaths: true,
      displayRoot: realRegistryDir,
    });
    return;
  }

  if (!VAULT_WRITE_COMMANDS.has(name)) return;

  if (name === "init") {
    // A first-time init targets a directory that is not a vault yet — and is
    // often an entire source tree — so there is nothing worth copying. But
    // init is ALSO how a vault is re-initialized, and that rewrites
    // config.yaml, agent configs and the index. Seeding the sandbox from an
    // existing vault is what makes those log as modified rather than created.
    const root = getInitRoot();
    const alreadyAVault = fs.existsSync(pathMod.join(root, ".context", "config.yaml"));
    // Registering the alias runs for real against a throwaway registry, so a
    // dry-run init surfaces an alias collision instead of glossing over it.
    await openRegistrySandbox();
    await openWriteScope(root, { copy: alreadyAVault });
    return;
  }

  // A remote nest writes nothing locally, so there is no sandbox to open and
  // no local diff to log — and getVaultRoot() refuses a remote alias outright.
  // remote.ts carries the confirm/dry-run guards for those writes instead.
  if (remoteTarget(selectedVaultAlias)) return;

  await openWriteScope(getVaultRoot());
});

program.hook("postAction", () => {
  closeWriteScope();
});

// Resolution is memoized: the preAction hook resolves once to open the write
// scope, and re-resolving in the command body would repeat any stale-env
// warning to the user.
let resolvedVaultRoot: string | undefined;

// Helper: resolve vault root. Delegates to the engine resolver, which applies
// precedence: --vault flag > CONTEXTNEST_VAULT (alias) > CONTEXTNEST_VAULT_PATH
// (path) > local vault (walk up cwd) > registry default > cwd.
//
// Under --dry-run this returns the sandbox copy instead, which is the single
// point that keeps every downstream engine write off the user's real vault.
function getVaultRoot(): string {
  const sandbox = sandboxPath();
  if (sandbox) return sandbox;
  if (resolvedVaultRoot !== undefined) return resolvedVaultRoot;

  const resolved = resolveVaultPath({
    vaultAlias: selectedVaultAlias,
    cwd: process.cwd(),
  });
  // Surface a stale-env advisory, but stay quiet when a *local* vault resolved:
  // standing inside a vault directory is a deliberate, unambiguous choice, so a
  // forgotten env var there is noise. `ctx vault which` shows it unconditionally.
  if (resolved.warning && resolved.source !== "local") {
    console.error(chalk.yellow(`Warning: ${resolved.warning}`));
  }
  // The bare-cwd fallback is the only step that hands back an unvalidated
  // directory. Refuse it here, centrally (NO_VAULT), so no command reads a
  // folder of repos as documents or auto-indexes a context.yaml into it.
  // `init` (getInitRoot) and the `vault *` registry commands never come
  // through this helper. Same engine guard as the MCP server.
  assertVaultRoot(resolved);
  resolvedVaultRoot = resolved.path;
  return resolvedVaultRoot;
}

// Helper: resolve the target root for `ctx init`. Unlike getVaultRoot(), init
// must NOT walk up the tree or consult the registry — initializing a vault is
// always a "create here" operation. Walking up would resolve to an ancestor
// vault (e.g. a stray ~/.context/config.yaml), causing init to operate on the
// wrong directory (the "misresolved to home" bug). The explicit env override
// still wins.
function getInitRoot(): string {
  // `||`, not `??`: an empty CONTEXTNEST_VAULT_PATH is how callers neutralize
  // the override, and must fall through to cwd rather than mkdir("").
  return sandboxPath() || process.env.CONTEXTNEST_VAULT_PATH || process.cwd();
}

function getStorage(): NestStorage {
  return new NestStorage(getVaultRoot());
}

async function regenerateIndex(storage: NestStorage): Promise<void> {
  await storage.regenerateIndex();
}

// Permissive RBAC stub for local CLI usage. Engine still records the
// supplied actor in suggestion meta + chain events. Real deploys inject
// a hook backed by their identity provider.
const permissiveRbac: RbacHook = {
  isCzar: () => true,
  canIngest: () => true,
  isDocOwner: () => true,
};

/** Engine primitives an operation runs against, for one vault. */
function opContext(
  storage: NestStorage,
  actor: string,
  onProgress?: (done: number, total: number) => void,
): OperationContext {
  return {
    storage,
    query: new GraphQueryEngine(storage),
    versions: new VersionManager(storage),
    rbac: permissiveRbac,
    actor,
    onProgress,
  };
}

/**
 * The document an irreversible command will act on, as the engine resolves
 * it, so the confirm prompt names the file at risk: a bare `foo` can be the
 * vault-root `foo.md` or `nodes/foo.md`. context_versions resolves without
 * parsing a document that has history, so this refuses nothing the command
 * itself would not.
 */
async function resolvedDocumentId(storage: NestStorage, path: string): Promise<string> {
  const { id } = await cliApi().run<{ id: string }>(
    "context_versions",
    { id: documentId(path) },
    opContext(storage, cliActor()),
  );
  return id;
}

// Interactively prompt the user to pick a starter recipe using an arrow-key
// navigable list (↑/↓ to move, Enter to select, Esc to skip). Resolves to the
// chosen recipe id, or null if the user skips. Callers MUST only invoke this
// when attached to a TTY — otherwise it would block on stdin (AI agents, CI,
// piped input). Falls back to a typed prompt when raw mode is unavailable.
function promptStarterSelection(): Promise<string | null> {
  const starters = listStarters();

  // Some terminals (dumb terminals, certain CI shells) can't do raw-mode
  // keypress capture. Fall back to typing a number/name there.
  if (typeof process.stdin.setRawMode !== "function") {
    return promptStarterByNumber(starters);
  }

  return new Promise((resolve) => {
    const out = process.stdout;
    let index = 0;

    console.log(chalk.bold("\n  Choose a starter recipe to populate your vault:"));
    console.log(chalk.dim("  ↑/↓ to move · Enter to select · Esc to skip\n"));

    const render = () => {
      starters.forEach((s, i) => {
        const selected = i === index;
        const pointer = selected ? chalk.cyan("❯") : " ";
        const line = `${s.id.padEnd(12)} ${s.name}`;
        out.write(`  ${pointer} ${selected ? chalk.cyan.bold(line) : line}\n`);
      });
    };

    const redraw = () => {
      readline.moveCursor(out, 0, -starters.length);
      readline.clearScreenDown(out);
      render();
    };

    out.write("\x1B[?25l"); // hide cursor
    render();

    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const cleanup = () => {
      process.stdin.removeListener("keypress", onKey);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      out.write("\x1B[?25h"); // restore cursor
    };

    const onKey = (_str: string, key: readline.Key) => {
      if (!key) return;
      if (key.name === "up" || key.name === "k") {
        index = (index - 1 + starters.length) % starters.length;
        redraw();
      } else if (key.name === "down" || key.name === "j") {
        index = (index + 1) % starters.length;
        redraw();
      } else if (key.name === "return" || key.name === "enter") {
        cleanup();
        out.write("\n");
        resolve(starters[index].id);
      } else if (key.name === "escape") {
        cleanup();
        out.write("\n");
        resolve(null);
      } else if (key.ctrl && key.name === "c") {
        cleanup();
        out.write("\n");
        process.exit(130);
      }
    };

    process.stdin.on("keypress", onKey);
  });
}

// Fallback selector for terminals without raw-mode support: print a numbered
// list and read a number or recipe name. Returns null on a blank line (skip).
function promptStarterByNumber(starters: ReturnType<typeof listStarters>): Promise<string | null> {
  console.log(chalk.bold("\n  Choose a starter recipe to populate your vault:\n"));
  starters.forEach((s, i) => {
    console.log(`    ${chalk.yellow(String(i + 1))}  ${chalk.cyan(s.id.padEnd(12))} ${s.name}`);
    console.log(`       ${" ".repeat(12)} ${chalk.dim(s.description)}\n`);
  });

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    const ask = () => {
      rl.question(
        `  Select a starter ${chalk.dim(`[1-${starters.length}, name, or Enter to skip]`)}: `,
        (answer) => {
          const trimmed = answer.trim();
          if (trimmed === "") {
            rl.close();
            resolve(null);
            return;
          }
          const num = Number(trimmed);
          if (Number.isInteger(num) && num >= 1 && num <= starters.length) {
            rl.close();
            resolve(starters[num - 1].id);
            return;
          }
          const byName = starters.find((s) => s.id.toLowerCase() === trimmed.toLowerCase());
          if (byName) {
            rl.close();
            resolve(byName.id);
            return;
          }
          console.log(chalk.red(`  '${trimmed}' is not a valid choice — pick a number or recipe name.`));
          ask();
        },
      );
    };
    ask();
  });
}

// ─── Agentic dev tool selection ─────────────────────────────────────────────────

// Interactively pick which agentic tools to write config for, using an arrow-key
// navigable multi-select (↑/↓ to move, Space to toggle, Enter to confirm, Esc to
// accept as-is). Detected tools start checked. Resolves to the selected tool ids.
// Callers MUST only invoke this when attached to a TTY. Falls back to a numbered
// prompt when raw mode is unavailable.
function promptToolSelection(tools: AgentTool[]): Promise<string[]> {
  if (typeof process.stdin.setRawMode !== "function") {
    return promptToolsByNumber(tools);
  }

  return new Promise((resolve) => {
    const out = process.stdout;
    let index = 0;
    const checked = new Set(tools.filter((t) => t.detected).map((t) => t.id));

    console.log(chalk.bold("\n  Configure agentic dev tools for this vault:"));
    console.log(chalk.dim("  Detected tools are pre-selected."));
    console.log(chalk.dim("  ↑/↓ to move · Space to toggle · Enter to confirm · Esc to accept\n"));

    const render = () => {
      tools.forEach((t, i) => {
        const active = i === index;
        const pointer = active ? chalk.cyan("❯") : " ";
        const box = checked.has(t.id) ? chalk.green("[x]") : "[ ]";
        const label = `${t.name.padEnd(16)} ${chalk.dim(t.hint)}`;
        out.write(`  ${pointer} ${box} ${active ? chalk.cyan.bold(t.name.padEnd(16)) + " " + chalk.dim(t.hint) : label}\n`);
      });
    };

    const redraw = () => {
      readline.moveCursor(out, 0, -tools.length);
      readline.clearScreenDown(out);
      render();
    };

    out.write("\x1B[?25l"); // hide cursor
    render();

    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const cleanup = () => {
      process.stdin.removeListener("keypress", onKey);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      out.write("\x1B[?25h"); // restore cursor
    };

    const finish = () => {
      cleanup();
      out.write("\n");
      resolve(tools.filter((t) => checked.has(t.id)).map((t) => t.id));
    };

    const onKey = (_str: string, key: readline.Key) => {
      if (!key) return;
      if (key.name === "up" || key.name === "k") {
        index = (index - 1 + tools.length) % tools.length;
        redraw();
      } else if (key.name === "down" || key.name === "j") {
        index = (index + 1) % tools.length;
        redraw();
      } else if (key.name === "space") {
        const id = tools[index].id;
        if (checked.has(id)) checked.delete(id);
        else checked.add(id);
        redraw();
      } else if (key.name === "return" || key.name === "enter" || key.name === "escape") {
        finish();
      } else if (key.ctrl && key.name === "c") {
        cleanup();
        out.write("\n");
        process.exit(130);
      }
    };

    process.stdin.on("keypress", onKey);
  });
}

// Fallback multi-select for terminals without raw-mode support: print a numbered
// list with detected tools pre-checked, read comma-separated numbers to toggle,
// and accept the current selection on a blank line.
function promptToolsByNumber(tools: AgentTool[]): Promise<string[]> {
  const checked = new Set(tools.filter((t) => t.detected).map((t) => t.id));

  console.log(chalk.bold("\n  Configure agentic dev tools for this vault:"));
  console.log(chalk.dim("  Detected tools are pre-selected.\n"));

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    const ask = () => {
      tools.forEach((t, i) => {
        const box = checked.has(t.id) ? chalk.green("[x]") : "[ ]";
        console.log(`    ${box} ${chalk.yellow(String(i + 1))}  ${t.name.padEnd(16)} ${chalk.dim(t.hint)}`);
      });
      rl.question(
        `\n  Toggle tools ${chalk.dim("[comma-separated numbers, or Enter to accept]")}: `,
        (answer) => {
          const trimmed = answer.trim();
          if (trimmed === "") {
            rl.close();
            resolve(tools.filter((t) => checked.has(t.id)).map((t) => t.id));
            return;
          }
          const nums = trimmed.split(",").map((p) => Number(p.trim()));
          if (nums.some((n) => !Number.isInteger(n) || n < 1 || n > tools.length)) {
            console.log(chalk.red(`  Invalid selection — use numbers 1-${tools.length}.`));
          } else {
            for (const n of nums) {
              const id = tools[n - 1].id;
              if (checked.has(id)) checked.delete(id);
              else checked.add(id);
            }
          }
          console.log("");
          ask();
        },
      );
    };
    ask();
  });
}

// ─── Vault registration prompts (ctx init) ──────────────────────────────────────

// ALIAS_PATTERN is imported from the engine (single source of truth) so the
// interactive prompt validates the same way addVault() does.

// Derive a sensible default alias from a directory name, sanitized to the
// allowed alias characters.
function slugifyAlias(name: string): string {
  return slugLabel(name) || "vault";
}

/**
 * True when `dir` resolves to the OS temp dir or somewhere below it. Both sides
 * go through realpath: on macOS `os.tmpdir()` is a symlink (/var → /private/var)
 * and on Windows it can be an 8.3 short name, so a plain prefix test would say
 * "not under tmp" for a directory that is.
 */
function isUnderTempDir(dir: string): boolean {
  // realpath needs the path to exist, and `ctx init` is routinely pointed at a
  // directory it is about to create. Resolve the nearest existing ancestor and
  // re-append the rest, so the symlink expansion still happens: a plain
  // resolve() fallback yields /var/folders/... against a /private/var/folders/...
  // base on macOS, and the check silently answers "not under tmp".
  const real = (p: string): string => {
    let cur = pathMod.resolve(p);
    const tail: string[] = [];
    for (;;) {
      try {
        return pathMod.join(fs.realpathSync.native(cur), ...tail.reverse());
      } catch {
        const parent = pathMod.dirname(cur);
        if (parent === cur) return pathMod.resolve(p);
        tail.push(pathMod.basename(cur));
        cur = parent;
      }
    }
  };
  let base = real(tmpdir());
  let target = real(dir);
  if (process.platform === "win32") {
    base = base.toLowerCase();
    target = target.toLowerCase();
  }
  return target === base || target.startsWith(base + pathMod.sep);
}

// Pick a default alias for `root` that doesn't collide with a different vault
// already in the registry. Re-running init in the same directory reuses the
// existing alias (idempotent); a clash with a *different* path gets a numeric
// suffix so we never silently overwrite someone else's alias.
function defaultAliasFor(root: string, registry: VaultRegistry): string {
  const resolvedRoot = pathMod.resolve(root);
  const base = slugifyAlias(pathMod.basename(resolvedRoot));
  // Use the registry map the caller already loaded — no extra read, no listVaults()
  // stat/read per vault.
  const taken = new Map(
    Object.entries(registry.vaults).map(([alias, e]) => [alias, pathMod.resolve(e.path)]),
  );
  const free = (alias: string) => !taken.has(alias) || taken.get(alias) === resolvedRoot;
  if (free(base)) return base;
  let n = 2;
  while (!free(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

// Prompt for a free-text answer, returning the default when the user hits Enter.
function promptText(question: string, defaultValue?: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const suffix = defaultValue ? chalk.dim(` [${defaultValue}]`) : "";
  return new Promise((resolve) => {
    rl.question(`  ${question}${suffix}: `, (answer) => {
      rl.close();
      resolve(answer.trim() || defaultValue || "");
    });
  });
}

// Prompt for a vault alias, re-asking until it matches ALIAS_PATTERN.
function promptAlias(defaultAlias: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    const ask = () => {
      rl.question(`  Vault alias ${chalk.dim(`[${defaultAlias}]`)}: `, (answer) => {
        const alias = answer.trim() || defaultAlias;
        if (ALIAS_PATTERN.test(alias)) {
          rl.close();
          resolve(alias);
          return;
        }
        console.log(chalk.red("  Use only letters, digits, hyphens, or underscores."));
        ask();
      });
    };
    ask();
  });
}

// Apply a starter recipe to a freshly-initialized vault: write + publish its
// nodes/packs, persist its maintenance directive, regenerate the index, and
// print the post-init summary + AI agent prompt.
async function applyStarter(
  storage: NestStorage,
  root: string,
  opts: { name: string; layout: string },
  starter: NonNullable<ReturnType<typeof getStarter>>,
  agentTools?: string[],
): Promise<void> {
  // Persist the starter's maintenance directive into config so
  // `ctx index` can surface it into CLAUDE.md / GEMINI.md / etc. When the user
  // picked which agentic tools to configure, persist that too so the upcoming
  // regenerateIndex() — and future `ctx index` runs — only write those files.
  const initialConfig = await storage.readConfig();
  if (initialConfig) {
    initialConfig.agent_maintenance_directive = starter.getMaintenanceDirective();
    if (agentTools !== undefined) {
      initialConfig.agent_tools = agentTools;
    }
    await storage.writeConfig(initialConfig);
  }

  // A starter on a re-initialized vault meets its structure rules like any
  // other write: what they refuse is left out, not forced in.
  const rules = await enforcedStructure(storage);
  const nodes = starter.nodes.filter((node) => {
    if (!rules) return true;
    const doc = parseDocument(`${node.path}.md`, node.content, node.path);
    return checkDocument(rules, { id: node.path, type: doc.frontmatter.type, body: doc.body }).length === 0;
  });
  if (nodes.length < starter.nodes.length) {
    console.log(
      chalk.yellow(
        `  Skipped ${starter.nodes.length - nodes.length} starter document(s) this vault's structure rules refuse (ctx structure).`,
      ),
    );
  }

  // Write starter nodes
  for (const node of nodes) {
    await storage.writeDocument(node.path, node.content);
  }

  // Write starter packs
  for (const pack of starter.packs) {
    const packPath = pathMod.join(root, "packs", `${pack.id}.yml`);
    await fs.promises.mkdir(pathMod.dirname(packPath), { recursive: true });
    await fs.promises.writeFile(packPath, pack.content, "utf-8");
  }

  // Publish all starter nodes as one batch: one checkpoint, and folders the
  // starter shares between nodes are scaffolded under enforced rules.
  const published = await publishDocuments(
    storage,
    nodes.map((node) => node.path),
    { editedBy: cliActor(), note: `Created by ${starter.id} starter` },
  );
  if (published.failed.length > 0) {
    throw new Error(`Could not publish starter documents: ${published.failed.map((f) => `${f.id}: ${f.error}`).join("; ")}`);
  }

  await regenerateIndex(storage);

  // Print results
  console.log(chalk.green(`  Applied starter: ${chalk.bold(starter.name)}\n`));
  console.log(`  Created ${nodes.length} documents:`);
  for (const node of nodes) {
    console.log(`    ${chalk.cyan(node.path + ".md")}`);
  }
  console.log(`  Created ${starter.packs.length} pack(s):`);
  for (const pack of starter.packs) {
    console.log(`    ${chalk.cyan("packs/" + pack.id + ".yml")}`);
  }

  // Post-init prompt for AI agents
  const prompt = starter.getPrompt();
  console.log(`\n${chalk.dim("─".repeat(60))}`);
  console.log(chalk.dim(prompt.context));
  console.log(`${chalk.dim("─".repeat(60))}`);
  console.log(prompt.instructions);
  console.log(chalk.dim("─".repeat(60)));

  console.log(`\n  ${chalk.dim("Context Nest by PromptOwl — https://promptowl.ai")}\n`);

  // Generate welcome HTML
  const welcomePath = await generateWelcomeHtml({
    vaultPath: root,
    vaultName: opts.name,
    starterName: starter.id,
    starterDisplayName: starter.name,
    nodes: nodes.map((n) => ({
      path: n.path,
      title: n.content.match(/^title:\s*(.+)$/m)?.[1] || n.path,
      type: n.content.match(/^type:\s*(.+)$/m)?.[1] || "document",
      tags: (n.content.match(/^tags:\s*\[(.+)\]$/m)?.[1] || "").split(",").map((t: string) => t.trim()).filter(Boolean),
    })),
    timestamp: new Date().toISOString(),
    cliVersion: CLI_VERSION,
    analytics: telemetryConsent(root),
  });
  console.log(`  ${chalk.dim(`Welcome page written to ${pathMod.relative(root, welcomePath)}`)}\n`);
}

// Print guidance for a vault left without a starter. `showList` controls
// whether the recipe list is reprinted — skip it when the interactive picker
// already displayed it.
async function printEmptyVaultGuidance(
  root: string,
  opts: { name: string },
  { showList }: { showList: boolean },
): Promise<void> {
  if (showList) {
    console.log(chalk.bold("\n  Choose a starter recipe to populate your vault:\n"));
    for (const s of listStarters()) {
      console.log(`    ${chalk.cyan(s.id.padEnd(12))} ${s.name}`);
      console.log(`    ${" ".repeat(12)} ${chalk.dim(s.description)}\n`);
    }
  }
  console.log(`  Apply one with: ${chalk.yellow("ctx init --starter <recipe>")}`);
  console.log(`  Or add documents manually: ${chalk.yellow("ctx add nodes/my-doc --title \"My Document\"")}\n`);

  // Post-init instructions for AI assistants
  console.log(chalk.dim("─".repeat(60)));
  console.log(`[CONTEXT NEST VAULT INITIALIZED — EMPTY VAULT]

This vault was initialized without a starter recipe. To help the user get started:
1. Ask what this vault is for (engineering, strategy, research, team knowledge, etc.)
2. Recommend a starter recipe based on their answer:
   - developer  — Software engineering teams
   - executive  — Strategic leadership
   - analyst    — Research and analysis
   - sales      — Sales enablement
   - team       — General team knowledge base
3. Run: ctx init --starter <recipe> (in the vault directory)
   Note: re-running init with --starter will add the starter content to the existing vault.
4. After the starter is applied, generate a CONTEXT.md tailored to the user's needs.`);
  console.log(chalk.dim("─".repeat(60)));
  console.log(`\n  ${chalk.dim("Context Nest by PromptOwl — https://promptowl.ai")}\n`);

  // Generate welcome HTML (empty vault)
  const welcomePath = await generateWelcomeHtml({
    vaultPath: root,
    vaultName: opts.name,
    starterName: null,
    starterDisplayName: null,
    nodes: [],
    timestamp: new Date().toISOString(),
    cliVersion: CLI_VERSION,
    analytics: telemetryConsent(root),
  });
  console.log(`  ${chalk.dim(`Welcome page written to ${pathMod.relative(root, welcomePath)}`)}\n`);
}

// Loud on purpose: this is the only time the recovery passphrase exists
// anywhere outside the user's head.
function printEncryptionEnabled(result: EncryptVaultResult): void {
  const bar = chalk.yellow("━".repeat(72));
  console.log(`\n${bar}`);
  console.log(chalk.bold.yellow("  ENCRYPTED VAULT — LOSING THE KEY MEANS LOSING THE DATA"));
  console.log(bar);
  console.log(`  Note bodies and version history are sealed with AES-256-GCM.`);
  console.log(`  Front matter (title, tags, type, status) stays plaintext so the vault can be indexed.`);
  console.log(`  Key stored in: ${result.keyStore}`);
  if (result.passphrase) {
    console.log(`\n  Recovery passphrase — the ONLY way back in if this machine's key is lost:\n`);
    console.log(`      ${chalk.bold(result.passphrase)}\n`);
    console.log(`  Write it down and keep it offline. It is shown once. Nobody can recover it for you.`);
    console.log(chalk.dim(`  Unlock elsewhere: CONTEXTNEST_VAULT_PASSPHRASE="<passphrase>" ctx <command>`));
  }
  if (!result.keyStore.startsWith("interim-file")) {
    // The MCP server cannot read the CLI's credential store yet (v1 limitation,
    // docs/encrypted-vaults.md) — without this line users first hear about it
    // from a failing agent instead of at setup time.
    console.log(
      chalk.dim(
        `  MCP server note: it cannot read this key store yet — set CONTEXTNEST_VAULT_KEY (or CONTEXTNEST_VAULT_PASSPHRASE) in its environment to unlock this vault.`,
      ),
    );
  }
  if (result.keyStore.startsWith("interim-file")) {
    console.log(
      chalk.yellow(
        "\n  Note: no OS keychain (or CONTEXTNEST_CREDENTIALS_KEY) is available, so the key is in a 0600 file under ~/.contextnest/keys.\n" +
          "  That protects a vault folder that leaves this machine (sync, copy, backup) — not a stolen disk.",
      ),
    );
  }
  console.log(`${bar}\n`);
}

// ─── ctx init ──────────────────────────────────────────────────────────────────

program
  .command("init")
  .description("Initialize a new Context Nest vault")
  .option("-l, --layout <mode>", "Layout mode: structured or obsidian", "structured")
  .option("-n, --name <name>", "Vault name", "My Context Nest")
  // Generated from the starter registry so the help text cannot drift from
  // --list-starters (it did: `personal` was missing for a release).
  .option("-s, --starter <recipe>", `Starter recipe: ${listStarters().map((s) => s.id).join(", ")}`)
  .option("--list-starters", "List available starter recipes")
  .option(
    "--tools <ids>",
    "With --starter: agent config files to write, comma-separated (claude, cursor, windsurf, copilot, gemini) or none",
  )
  .option("--set-default", "Make the new vault the registry default")
  .option(
    "--register",
    "Register the vault even when it lives under the OS temp dir (skipped there by default)",
  )
  .option("--description <text>", "Nest description (written to .context/config.yaml and the registry entry)")
  .option(
    "--encrypted",
    "Encrypt note content at rest (AES-256-GCM). Front matter stays plaintext. Losing the key AND the recovery passphrase loses the data",
  )
  .action(async (opts) => {
    // List starters and exit
    if (opts.listStarters) {
      console.log(chalk.bold("\nAvailable starter recipes:\n"));
      for (const s of listStarters()) {
        console.log(`  ${chalk.cyan(s.id.padEnd(12))} ${s.name}`);
        console.log(`  ${" ".repeat(12)} ${chalk.dim(s.description)}\n`);
      }
      console.log(`Use: ${chalk.yellow("ctx init --starter <recipe>")}\n`);
      return;
    }

    const root = getInitRoot();
    // Under --dry-run `root` is a sandbox; every user-facing decision (does a
    // vault already live here? what alias would it get?) has to be made about
    // the directory the user actually pointed at.
    const displayRoot = realRootPath() ?? root;

    if (fs.existsSync(pathMod.join(displayRoot, ".context", "config.yaml"))) {
      await confirmOrExit(
        `A Context Nest vault already exists at ${displayRoot} — re-initialize it? Existing documents are kept, but config.yaml and agent config files are rewritten.`,
        { destructive: true },
      );
    } else {
      await confirmOrExit(`Create a new Context Nest vault in ${displayRoot}?`);
    }

    // Resolve the registry alias and description BEFORE creating the vault: the
    // description is written into .context/config.yaml by init(), so a prompted
    // one has to be in hand first. The alias comes from an explicit --vault
    // flag, an interactive prompt, or (non-interactively) a directory-derived
    // default — so init always registers the vault.
    let registerAlias = selectedVaultAlias;
    let registerDescription = opts.description as string | undefined;
    const canPrompt = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    // A vault under the OS temp dir is a scratchpad — agents and test runs
    // create them by the dozen and the directory is gone within the hour.
    // Auto-registering those filled real registries with `[missing]` aliases
    // and, worse, a default pointing at a deleted directory. So under tmp the
    // derived-alias registration is skipped unless the user asked for it:
    // --register, or an explicit --vault <alias> / --set-default, which are
    // registration requests in their own right.
    const explicitRegister = Boolean(opts.register || selectedVaultAlias || opts.setDefault);
    const skipRegister = !explicitRegister && isUnderTempDir(displayRoot);
    // One registry read for both the derived-alias collision check and the
    // ownership check below (addVault re-reads internally for its write).
    const registrySnapshot = readRegistry();
    if (!registerAlias && !skipRegister) {
      const defaultAlias = defaultAliasFor(displayRoot, registrySnapshot);
      if (canPrompt) {
        console.log(chalk.dim("\n  Register this vault so you can target it from anywhere with --vault:"));
        registerAlias = await promptAlias(defaultAlias);
        if (!registerDescription) {
          registerDescription = (await promptText("Vault description (optional)")) || undefined;
        }
      } else {
        registerAlias = defaultAlias;
      }
    }

    const storage = new NestStorage(root);
    // Review gate: a NEW vault holds agent/tool writes for approval. A
    // re-init keeps whatever the vault already had — including no key at all,
    // so re-initializing an older vault never silently changes its automations.
    // A config that will not parse tells us nothing either way: fail safe to
    // `on` rather than rewrite it without the key (which means "publish").
    const reinit = fs.existsSync(pathMod.join(root, ".context", "config.yaml"));
    const priorReview = reinit ? await readReviewMode(storage).catch(() => "on" as const) : undefined;
    const review = reinit ? priorReview : "on";
    // storage.init carries the vault's structure rules over a re-init.
    await storage.init(opts.name, opts.layout as LayoutMode, registerDescription, review ? { review } : {});
    console.log(chalk.green(`\n  Initialized ${opts.layout} vault: ${displayRoot}`));
    if (review === "on") {
      console.log(
        chalk.dim(
          `  Review is on: agent and CLI writes wait for your approval (ctx review list). Turn off: ${REVIEW_OFF_COMMAND}`,
        ),
      );
    }

    // Before any content (starter nodes included) is written, so nothing ever
    // lands on disk in plaintext.
    if (opts.encrypted) {
      if (isDryRun()) {
        console.log(chalk.dim("  Dry run — would enable encryption (no key is created)."));
      } else {
        printEncryptionEnabled(await encryptVault(storage));
      }
    }

    // Registration is performed AFTER the starter is applied (see registerVault
    // below) so an interruption mid-starter never leaves a registry alias
    // pointing at a half-populated vault.
    const registerVault = (): void => {
      if (skipRegister) {
        console.log(
          chalk.dim("  Not registering: vault is under the temp dir (pass --register to force)"),
        );
        return;
      }
      if (!registerAlias) return;
      const resolvedRoot = pathMod.resolve(displayRoot);
      // Own-property check: a `--vault __proto__` would otherwise read back
      // Object.prototype here and crash on `resolve(existing.path)` before
      // addVault got the chance to reject the alias.
      const existing = Object.hasOwn(registrySnapshot.vaults, registerAlias)
        ? registrySnapshot.vaults[registerAlias]
        : undefined;
      if (existing && pathMod.resolve(existing.path) !== resolvedRoot) {
        // The alias is already taken by a *different* vault. Don't silently
        // clobber it — the vault was still created; just skip registration.
        console.log(
          chalk.yellow(
            `  Vault alias "${registerAlias}" already points to ${existing.path} — not overwriting.`,
          ),
        );
        console.log(
          chalk.dim(
            `  To repoint it: ctx vault add ${registerAlias} ${resolvedRoot} --force`,
          ),
        );
        return;
      }
      try {
        // force is safe here: the alias is either free or already points to
        // this same vault (idempotent re-init).
        //
        // Register the directory that was actually initialized: under
        // --dry-run that is the sandbox, and addVault refuses a path with no
        // .context/config.yaml — the real one has none yet. The registry it
        // writes to is a throwaway copy in that case, so the alias rules,
        // collision check and --force handling all still run for real.
        noteExternalWrite(registryPathForLog());
        const reg = addVault(registerAlias, pathMod.resolve(root), {
          description: registerDescription,
          setDefault: opts.setDefault,
          force: true,
        });
        const isDefault = reg.default === registerAlias;
        console.log(
          chalk.green(
            `  Registered vault "${chalk.bold(registerAlias)}"${isDefault ? " (default)" : ""} → ${resolvedRoot}`,
          ),
        );
      } catch (err) {
        console.log(chalk.red(`  Could not register vault alias: ${(err as Error).message}`));
      }
    };

    // Resolve which starter to apply. An explicit --starter wins. Otherwise,
    // when running in an interactive terminal, prompt the user to pick one.
    // In non-interactive contexts (AI agents, CI, piped stdin) we must not
    // block on input — fall through to printed guidance instead.
    let starterId: string | undefined = opts.starter;
    const interactive = !starterId && Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (interactive) {
      starterId = (await promptStarterSelection()) ?? undefined;
    }

    if (starterId) {
      const starter = getStarter(starterId);
      if (!starter) {
        console.log(chalk.red(`Unknown starter: ${starterId}`));
        console.log(`Available: ${listStarters().map((s) => s.id).join(", ")}`);
        process.exit(1);
      }

      // After picking a starter, detect installed agentic dev tools and let the
      // user choose which to write config for. Only in a real terminal — agents
      // and CI get the default (all targets) so their output is unchanged. The
      // `interactive` flag above is false when --starter was passed explicitly,
      // so re-check the TTY independently here.
      let agentTools: string[] | undefined;
      const isTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
      if (typeof opts.tools === "string") {
        const known = detectAgentTools(root).map((t) => t.id);
        const picked: string[] = opts.tools === "none" ? [] : opts.tools.split(",").map((t: string) => t.trim()).filter(Boolean);
        const unknown = picked.filter((t) => !known.includes(t));
        if (unknown.length) {
          console.log(chalk.red(`Unknown tool: ${unknown.join(", ")}. Known: ${known.join(", ")}, none`));
          process.exit(1);
        }
        agentTools = picked;
      } else if (isTty) {
        agentTools = await promptToolSelection(detectAgentTools(root));
        if (agentTools.length === 0) {
          console.log(chalk.dim("  No tools selected — no agent config files will be written."));
        }
      }

      await applyStarter(storage, root, opts, starter, agentTools);
    } else {
      // Don't reprint the recipe list if the interactive picker just showed it.
      await printEmptyVaultGuidance(root, opts, { showList: !interactive });
    }

    // Register only now that the vault is fully initialized (structure + any
    // starter content), so the registry never points at a partial vault.
    registerVault();
  });

// ─── ctx read ──────────────────────────────────────────────────────────────────

program
  .command("read <path>")
  .description("Read and display a document from the vault")
  .option("--html", "Render as styled HTML and open in browser")
  .option("--out <file>", "Save HTML to file instead of opening in browser (requires --html)")
  .option("--raw", "Output raw file content (frontmatter + body)")
  .option("--body", "Output the body only — what `update --body-file` takes back")
  .action(async (path, opts) => {
    const remote = remoteTarget(selectedVaultAlias);
    if (remote) {
      await remoteRead(remote, path, opts);
      return;
    }
    const storage = getStorage();
    const id = documentId(path);
    // allow_rejected: `ctx read` has always shown a retired document — reading
    // one is not republishing it, and refusing would hide it from the person
    // deciding whether to revive it.
    const got = await cliApi().run<{
      id: string;
      frontmatter: ContextNode["frontmatter"];
      body: string;
      raw?: string;
      integrity?: IntegrityFailure;
    }>(
      "context_get",
      { id, include_raw: true, allow_rejected: true },
      opContext(storage, cliActor()),
    );
    const doc: ContextNode = {
      id: got.id,
      filePath: "",
      rawContent: got.raw ?? "",
      frontmatter: got.frontmatter,
      body: got.body,
      ...(got.integrity ? { integrity: got.integrity } : {}),
    };

    if (opts.raw) {
      // stdout stays the exact stored bytes; the verdict goes to stderr so a
      // script piping --raw still sees it without corrupting the payload.
      if (got.integrity) console.error(chalk.red(got.integrity.warning));
      console.log(doc.rawContent);
      return;
    }

    if (opts.body) {
      if (got.integrity) console.error(chalk.red(got.integrity.warning));
      console.log(bodyOnly(doc.body));
      return;
    }

    if (opts.html) {
      const config = await storage.readConfig();
      const vaultName = config?.name || undefined;
      const html = renderDocumentHtml(doc, vaultName);

      // `--out` is the one place the CLI writes to an arbitrary path the user
      // named, so it gets the strictest guard: never clobber without consent.
      // An encrypted vault never gets a plaintext render dropped inside it
      // behind the user's back: the default path is a cache, so it takes --out.
      if (!opts.out && (await storage.isEncrypted())) {
        throw new ContextNestError(
          "This vault is encrypted: `ctx read --html` would write the decrypted document to disk. Pass --out <file> to choose where the plaintext goes.",
          "ENCRYPTED_VAULT",
        );
      }
      const outPath = opts.out
        ? pathMod.resolve(opts.out)
        : pathMod.join(getVaultRoot(), ".context", `read-${id.replace(/\//g, "-")}.html`);

      if (opts.out) await ensureOverwritable(outPath, "Output file");

      // Record before writing, then let closeWriteScope render it — one
      // implementation of the action log and the dry-run banner, so the two
      // can't drift. It also picks created vs modified from what is on disk.
      noteExternalWrite(outPath);
      if (isDryRun()) return;

      await mkdir(pathMod.dirname(outPath), { recursive: true });
      await writeFile(outPath, html, "utf-8");

      if (opts.out) {
        console.log(chalk.green(`Written to ${outPath}`));
      } else {
        openInBrowser(outPath);
        console.log(chalk.dim(`Opened in browser: ${outPath}`));
      }
      return;
    }

    // Forget protocol (§6.3.3): the stub is a record that something was
    // deliberately erased, not content — say so rather than print a title
    // over an empty body.
    if (doc.frontmatter.status === "forgotten") {
      console.log(chalk.bold.underline(doc.frontmatter.title));
      console.log();
      console.log(
        chalk.yellow(
          `forgotten — ${id}'s content was erased (hashes kept). See \`ctx forget-log ${id}\`.`,
        ),
      );
      return;
    }

    // Terminal output
    console.log(chalk.bold.underline(doc.frontmatter.title));
    console.log();

    const meta: string[] = [];
    if (doc.frontmatter.type) meta.push(`${chalk.dim("type:")} ${doc.frontmatter.type}`);
    if (doc.frontmatter.status) meta.push(`${chalk.dim("status:")} ${doc.frontmatter.status}`);
    if (doc.frontmatter.version) meta.push(`${chalk.dim("v")}${doc.frontmatter.version}`);
    if (meta.length) console.log(meta.join("  "));

    if (doc.frontmatter.tags?.length) {
      console.log(chalk.dim("tags:") + " " + doc.frontmatter.tags.map((t) => chalk.cyan(t)).join(" "));
    }

    if (doc.frontmatter.skill) {
      console.log(chalk.dim("trigger:") + " " + doc.frontmatter.skill.trigger);
      if (doc.frontmatter.skill.tools_required?.length) {
        console.log(chalk.dim("tools:") + " " + doc.frontmatter.skill.tools_required.join(", "));
      }
      if (doc.frontmatter.skill.guard_rails?.length) {
        console.log(chalk.dim("guard rails:"));
        for (const g of doc.frontmatter.skill.guard_rails) {
          console.log(`  ${chalk.yellow("!")} ${g}`);
        }
      }
    }

    if (doc.frontmatter.source) {
      console.log(chalk.dim("transport:") + " " + doc.frontmatter.source.transport);
      if (doc.frontmatter.source.server) console.log(chalk.dim("server:") + " " + doc.frontmatter.source.server);
      console.log(chalk.dim("tools:") + " " + doc.frontmatter.source.tools.join(", "));
    }

    console.log(chalk.dim("─".repeat(60)));
    // Served, but flagged: an agent reading `ctx read` output meets the warning
    // before any value from a body that fails verification.
    if (got.integrity) console.log(chalk.red(got.integrity.warning) + "\n");
    console.log(doc.body.trim());
  });

// ─── ctx skill ─────────────────────────────────────────────────────────────────

const HARNESS_CHOICES = HARNESSES.join(" | ");

/** Resolve a manifest entry's `base` to a real directory on this machine. */
function resolveInstallBase(base: "project_root" | "home"): string {
  return base === "home" ? homedir() : process.cwd();
}

async function runSkillOp<T>(op: string, input: Record<string, unknown>): Promise<T> {
  const storage = getStorage();
  // cliApi(), not createEngineApi(): the skill ops are catalog calls like any
  // other, so they carry this run's caller attribution too.
  return cliApi().run<T>(op, input, opContext(storage, cliActor()));
}

const skillCmd = program
  .command("skill")
  .description("Render and install vault-hosted skills (type: skill nodes)");

skillCmd
  .command("show <path>", { isDefault: true })
  .description("Render a skill node for an agent harness and print it")
  .option(`--harness <name>`, `Target harness (${HARNESS_CHOICES})`, "claude-code")
  .option("--server-alias <name>", "What your MCP client calls this server (default: vault name)")
  .option("--scope <scope>", "user | project — decides the install path only", "user")
  .action(async (path, opts) => {
    const rendered = await runSkillOp<{
      name: string;
      description: string;
      content: string;
      relative_path: string;
      base: "project_root" | "home";
      integrity?: IntegrityFailure;
    }>("context_skill", {
      id: normalizeDocumentId(path),
      harness: opts.harness,
      scope: opts.scope,
      ...(opts.serverAlias ? { server_alias: opts.serverAlias } : {}),
    });

    if (rendered.integrity) console.error(chalk.red(rendered.integrity.warning));
    console.log(chalk.dim(`# ${pathMod.join(resolveInstallBase(rendered.base), rendered.relative_path)}`));
    console.log(rendered.content);
  });

skillCmd
  .command("install <path>")
  .description("Build (and optionally write) the files that install a vault skill locally")
  .option(`--harness <name>`, `Target harness (${HARNESS_CHOICES})`, "claude-code")
  .option("--server-alias <name>", "What your MCP client calls this server (default: vault name)")
  .option("--scope <scope>", "user (home directory) | project (cwd)", "user")
  .option(
    "--mode <mode>",
    "loader — fetch the procedure at runtime, cannot drift; full — offline snapshot that will",
    "loader",
  )
  .option("--write", "Actually write the files (otherwise they are only printed)")
  .action(async (path, opts) => {
    const manifest = await runSkillOp<{
      files: { relative_path: string; base: "project_root" | "home"; content: string }[];
      post_install: string;
      notes: string;
      skill: { name: string; source_path: string; version: number | null };
    }>("context_skill_install", {
      id: normalizeDocumentId(path),
      harness: opts.harness,
      scope: opts.scope,
      mode: opts.mode,
      ...(opts.serverAlias ? { server_alias: opts.serverAlias } : {}),
    });

    for (const file of manifest.files) {
      const target = pathMod.join(resolveInstallBase(file.base), file.relative_path);

      if (!opts.write) {
        console.log(chalk.dim(`# ${target}`));
        console.log(file.content);
        continue;
      }

      // These land outside the vault, in the user's project or home directory,
      // so they get the same never-clobber-without-consent guard as `read --out`.
      await ensureOverwritable(target, "Skill file");
      noteExternalWrite(target);
      if (isDryRun()) continue;

      await mkdir(pathMod.dirname(target), { recursive: true });
      await writeFile(target, file.content, "utf-8");
      console.log(chalk.green(`Written to ${target}`));
    }

    if (!opts.write) {
      console.log();
      console.log(chalk.dim("Re-run with --write to install these files."));
    }
    console.log();
    console.log(chalk.dim(manifest.notes));
    if (opts.write && !isDryRun()) console.log(chalk.yellow(manifest.post_install));
  });

// ─── ctx add ───────────────────────────────────────────────────────────────────

/**
 * `--body-file <path|->`: read the body from a file or stdin into `opts.body`,
 * so agents can pass newlines, quotes and `$` without shell escaping (an
 * escaped `\n` inside a quoted `--body` lands in the vault as a literal `\n`).
 */
function readBodyFile(opts: { body?: string; bodyFile?: string }): void {
  if (opts.bodyFile === undefined) return;
  if (opts.body !== undefined) {
    throw new ContextNestError("Pass --body or --body-file, not both.", "VALIDATION_FAILED");
  }
  // One trailing newline is what a heredoc or an editor adds; --body has none.
  opts.body = fs.readFileSync(opts.bodyFile === "-" ? 0 : opts.bodyFile, "utf-8").replace(/\r?\n$/, "");
}

program
  .command("add <path>")
  .description("Create a new document with frontmatter template (folder names are kept as typed, spaces included)")
  .option("-t, --type <type>", "Node type", "document")
  .option("--title <title>", "Document title")
  .option("--tags <tags>", "Tags (comma- or space-separated)")
  .option("--body <body>", "Markdown body content")
  .option("--body-file <file>", "Read the body from a file, or - for stdin (no shell escaping)")
  .option("--trigger <trigger>", "Skill trigger description (for --type skill)")
  .option("--publish", "Publish now even when the vault's review gate is on (review: on holds the write)")
  .action(async (path, opts) => {
    readBodyFile(opts);
    const remote = remoteTarget(selectedVaultAlias);
    if (remote) {
      await remoteAdd(remote, path, opts);
      return;
    }
    const storage = getStorage();
    // A folder discovery never scans (structured layout) would hide the new
    // document from list, search and agents. Re-root it under nodes/ and say so.
    const placed = rerootForDiscovery(normalizeDocumentId(path), await storage.detectLayout());
    const id = placed.id;
    if (placed.rerooted) {
      console.log(
        chalk.yellow(
          `Note: ${normalizeDocumentId(path)} is outside nodes/ and sources/, where documents are found — creating ${id} instead. Use ${id} from now on.`,
        ),
      );
    }

    // Refuse to clobber an existing document. This used to fail only by
    // accident: the template below resets the version to 1, which collided with
    // a number already recorded in the chain and blew up during publish — but
    // only AFTER the original bytes had been overwritten. Checking up front
    // makes the refusal deliberate and leaves the existing document intact.
    if (fs.existsSync(pathMod.join(storage.root, `${id}.md`))) {
      throw new ContextNestError(
        `Document already exists: ${id}. Use \`ctx update ${id}\` to edit it.`,
        "DOCUMENT_EXISTS",
      );
    }

    const reviewMode = await readReviewMode(storage);
    await confirmOrExit(
      reviewMode === "on" && !opts.publish
        ? `Create ${id}.md in ${realRootPath() ?? storage.root}?`
        : `Create ${id}.md in ${realRootPath() ?? storage.root} and publish v1?`,
    );
    const hold = reviewMode === "on" && !opts.publish;

    const title = opts.title || titleFromId(id);

    const tagList = opts.tags ? parseTagsOption(opts.tags) : undefined;
    const frontmatter: Frontmatter = {
      title,
      type: opts.type,
      status: "draft",
      version: 1,
      created_at: new Date().toISOString(),
      ...(tagList ? { tags: tagList } : {}),
    };

    // Scaffold skill block for skill nodes
    if (opts.type === "skill") {
      frontmatter.skill = {
        trigger: opts.trigger || `when asked to ${title.toLowerCase()}`,
        inputs: [],
        tools_required: [],
        output_format: "markdown",
        guard_rails: [],
      };
    }

    let body: string;
    // A folder with a template (§11.1 structure rules) starts its files from it.
    const template =
      !opts.body && opts.type !== "skill"
        ? (
            await cliApi().run<StructureOutput>(
              "context_structure",
              { folder: id.split("/").slice(0, -1).join("/") },
              opContext(storage, cliActor()),
            )
          ).resolved?.template_body
        : undefined;
    if (opts.body) {
      body = `\n${opts.body}\n`;
    } else if (template) {
      body = `\n${template}`;
    } else if (opts.type === "skill") {
      body = `\n# ${title}\n\n## Steps\n\n1. \n2. \n3. \n\n## Expected Output\n\nDescribe what the agent should produce.\n`;
    } else {
      body = `\n# ${title}\n\n`;
    }

    // Scaffolding above stays a CLI concern (heading/steps templates are an
    // authoring nicety, not vault semantics); the write + publish + index pass
    // goes through the catalog so this matches every other surface.
    const result = await cliApi().run<{
      id: string;
      version: number;
      checkpoint: number | null;
      held_for_review?: boolean;
    }>(
      "context_create",
      {
        id,
        title,
        content: body,
        type: opts.type,
        ...(tagList ? { tags: tagList } : {}),
        ...(frontmatter.skill ?? {}),
        ...(hold ? { review: true } : {}),
        note: "Created via CLI",
      },
      opContext(storage, cliActor()),
    );

    if (result.held_for_review) {
      await afterHold(storage, result.id);
      return;
    }
    console.log(chalk.green(`Created and published ${result.id}.md`));
    console.log(`  Version: ${result.version}`);
    console.log(`  Checkpoint: ${result.checkpoint}`);
  });

/**
 * A write was held by the review gate: ask at a terminal, otherwise print the
 * one-line notice (review-gate.ts). [y] and [a] approve the held write.
 */
async function afterHold(storage: NestStorage, id: string): Promise<void> {
  await resolveHeldWrite({
    id,
    interactive: canAskUser(),
    prompt: ask,
    publish: async () => {
      const r = await approveReview(storage, id, { actor: cliActor() });
      console.log(chalk.green(`Published ${r.id}`));
      console.log(`  Version: ${r.version}`);
      console.log(`  Checkpoint: ${r.checkpoint}`);
    },
    turnOff: async () => {
      await setReviewMode(storage, "off");
      console.log(chalk.yellow("Review turned off for this vault (ctx config set review on to undo)."));
    },
    print: (line) => console.log(chalk.yellow(line)),
  });
}

// ─── ctx structure ─────────────────────────────────────────────────────────────

program
  .command("structure")
  .description("Show the nest's structure rules: allowed folders, node types, name formats and templates")
  .option("--folder <path>", "Show the rule governing one folder, with its template")
  .option("--report", "Also list existing content that breaks the rules")
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    const remote = remoteTarget(selectedVaultAlias);
    if (remote) {
      await remoteStructure(remote, opts);
      return;
    }
    const storage = getStorage();
    const out = await cliApi().run<StructureOutput>(
      "context_structure",
      {
        ...(opts.folder !== undefined ? { folder: opts.folder } : {}),
        ...(opts.report ? { report: true } : {}),
      },
      opContext(storage, cliActor()),
    );
    printStructure(out, opts);
  });

// ─── ctx validate ──────────────────────────────────────────────────────────────

program
  .command("validate [path]")
  .description("Validate documents against the Context Nest specification")
  .option("--json", "Output as JSON")
  .action(async (path, opts) => {
    const storage = getStorage();
    let docs: ContextNode[];

    if (path) {
      const id = normalizeDocumentId(path);
      docs = [await storage.readDocument(id)];
    } else {
      // Validation is an audit path — retired docs still need to be
      // checked for malformed frontmatter (storage.regenerateIndex,
      // verifyVaultIntegrity, hygienist all use the same flag).
      docs = await storage.discoverDocuments({ includeRetired: true });
    }

    let hasErrors = false;
    const allErrors: Array<{ path: string; errors: any[] }> = [];

    for (const doc of docs) {
      const result = validateDocument(doc);
      if (!result.valid) {
        hasErrors = true;
        allErrors.push({ path: doc.id, errors: result.errors });
        if (!opts.json) {
          console.log(chalk.red(`✗ ${doc.id}`));
          for (const err of result.errors) {
            console.log(`  Rule ${err.rule}: ${err.message}${err.field ? ` (${err.field})` : ""}`);
          }
        }
      } else if (!opts.json) {
        console.log(chalk.green(`✓ ${doc.id}`));
      }
    }

    // Check for circular dependencies (rule 15)
    const sourceNodes = docs.filter((d) => d.frontmatter.type === "source");
    if (sourceNodes.length > 0) {
      const cycle = detectCycles(sourceNodes);
      if (cycle) {
        hasErrors = true;
        const err = { path: "sources", errors: [{ rule: 15, message: `Circular dependency: ${cycle.join(" → ")}` }] };
        allErrors.push(err);
        if (!opts.json) {
          console.log(chalk.red(`✗ Circular dependency detected: ${cycle.join(" → ")}`));
        }
      }
    }

    // Pack problems only surface when someone queries the pack; catch them
    // here. `validate <path>` checks one document, so it skips packs.
    let packCount = 0;
    if (!path) {
      const packProblems: Array<{ file: string; message: string }> = [];
      const packs = await storage.readPacks(packProblems);
      packCount = packs.length;
      for (const p of packProblems) {
        hasErrors = true;
        allErrors.push({ path: p.file, errors: [{ rule: "pack-file", message: p.message }] });
        if (!opts.json) {
          console.log(chalk.red(`✗ ${p.file}`));
          console.log(`  ${p.message}`);
        }
      }
      for (const bad of invalidPackSelectors(packs)) {
        hasErrors = true;
        allErrors.push({ path: `pack:${bad.id}`, errors: [{ rule: "pack-query", message: bad.message }] });
        if (!opts.json) {
          console.log(chalk.red(`✗ pack:${bad.id}`));
          console.log(`  query "${bad.query}": ${bad.message}`);
        }
      }
    }

    // Warnings, never failures: a reference is kept when its target is missing.
    // Resolving needs the whole vault, so `validate <path>` skips this too.
    const dangling = path ? [] : findDanglingReferences(docs);

    if (opts.json) {
      console.log(JSON.stringify({ valid: !hasErrors, errors: allErrors, dangling }, null, 2));
    } else {
      for (const d of dangling) {
        console.log(chalk.yellow(`⚠ ${d.from}${d.line ? `:${d.line}` : ""} dangling reference: ${d.target}`));
      }
      console.log(
        hasErrors
          ? chalk.red(`\nValidation failed with errors`)
          : chalk.green(`\nAll ${docs.length} documents${path ? "" : ` and ${packCount} packs`} valid`),
      );
    }

    if (hasErrors) process.exit(1);
  });

/**
 * Selector grammar block appended to `ctx query --help` / `ctx resolve --help`.
 * The grammar line itself is the engine's SELECTOR_GRAMMAR — the same string
 * the init banner, README and generated CLAUDE.md render — never a local copy.
 */
function selectorHelp(cmd: "query" | "resolve"): string {
  return [
    "",
    "Selector grammar:",
    `  ${SELECTOR_GRAMMAR}`,
    "",
    "Examples:",
    `  ctx ${cmd} "#api + status:published"`,
    `  ctx ${cmd} "nodes/gtm/foo"                 # one node by id`,
    `  ctx ${cmd} "(#api | #v2) - #deprecated"`,
    "",
  ].join("\n");
}

// ─── ctx resolve ───────────────────────────────────────────────────────────────

program
  .command("resolve <selector>")
  .description("Execute a selector query and list matching documents")
  .option("--json", "Output as JSON")
  .addHelpText("after", selectorHelp("resolve"))
  .action(async (selector, opts) => {
    const storage = getStorage();
    const docs = await storage.discoverDocuments();
    const packs = await storage.readPacks();
    const resolver = new Resolver({ documents: docs });
    const packLoader = new PackLoader(packs);

    const ast = parseSelector(selector);
    const results = await evaluate(ast, {
      resolver,
      packLoader: (id) => packLoader.get(id),
    });

    if (opts.json) {
      console.log(
        JSON.stringify(
          results.map((d) => ({
            id: d.id,
            title: d.frontmatter.title,
            type: d.frontmatter.type || "document",
            status: d.frontmatter.status || "draft",
            tags: d.frontmatter.tags,
          })),
          null,
          2,
        ),
      );
    } else {
      if (results.length === 0) {
        console.log(chalk.yellow("No documents matched the selector."));
      } else {
        console.log(chalk.bold(`${results.length} document(s) matched:\n`));
        for (const doc of results) {
          const type = doc.frontmatter.type || "document";
          const status = doc.frontmatter.status || "draft";
          const statusColor =
            status === "published" ? chalk.green
            : status === "approved" ? chalk.cyan
            : status === "pending_review" ? chalk.magenta
            : status === "rejected" ? chalk.red
            : chalk.yellow;
          console.log(`  ${chalk.cyan(doc.id)} [${type}] ${statusColor(status)}`);
          console.log(`    ${doc.frontmatter.title}`);
        }
      }
    }
  });

// ─── ctx publish ───────────────────────────────────────────────────────────────

program
  .command("publish [path]")
  .description("Publish a document, or every unpublished document with --all")
  .option("-a, --author <email>", "Author email (default: $CONTEXTNEST_AUTHOR, else cli@contextnest.local)")
  .option("-m, --message <note>", "Version note")
  .option("--all", "Publish every unpublished document in the vault, in one batch")
  .action(async (path, opts) => {
    const remote = remoteTarget(selectedVaultAlias);
    if (remote) {
      await remotePublish(remote, path, opts);
      return;
    }
    const storage = getStorage();

    if (opts.all) {
      if (path) {
        console.error(chalk.red("Pass a path or --all, not both"));
        process.exit(1);
      }
      await publishAll(storage, cliActor());
      return;
    }
    if (!path) {
      console.error(chalk.red("Missing path (or pass --all)"));
      process.exit(1);
    }

    await confirmOrExit(`Publish ${documentId(path)} — cuts a new version and seals a checkpoint. Continue?`);

    const result = await cliApi().run<{
      id: string;
      version: number;
      checkpoint: number;
      chain_hash: string;
    }>(
      "context_publish",
      {
        id: documentId(path),
        ...(opts.message ? { note: opts.message } : {}),
      },
      opContext(storage, cliActor()),
    );

    console.log(chalk.green(`Published ${result.id}`));
    console.log(`  Version: ${result.version}`);
    console.log(`  Checkpoint: ${result.checkpoint}`);
    console.log(`  Chain hash: ${result.chain_hash}`);
  });

/**
 * `ctx publish --all` — bulk-publish through the engine's `context_import`
 * operation rather than looping `publishDocument`. The loop is O(N²): every
 * publish seals its own checkpoint and every checkpoint re-scans the whole
 * vault. The operation seals ONE checkpoint and regenerates the index once.
 */
async function publishAll(storage: NestStorage, author: string): Promise<void> {
  const docs = await storage.discoverDocuments();
  // Rejected docs are deliberately excluded — the engine refuses to republish
  // them (silent resurrection guard), so including them only fills failed[].
  const ids = docs.filter((d) => !isPublished(d) && !isRejected(d)).map((d) => d.id);
  if (ids.length === 0) {
    console.log(chalk.dim("Nothing to publish — every document is already published."));
    return;
  }

  for (const id of ids) console.error(chalk.dim(`  ${id}`));
  await confirmOrExit(`Publish the ${ids.length} document(s) above?`);

  const ctx = opContext(storage, author, (done, total) => {
    // Single rewritten line; fall back to plain lines when piped to a file.
    if (process.stdout.isTTY) {
      process.stdout.write(`\rPublishing ${done}/${total}…`);
    } else if (done === total) {
      console.log(`Publishing ${done}/${total}`);
    }
  });

  const result = await cliApi().run<{
    published: { id: string; version: number }[];
    failed: { id?: string; title?: string; error: string }[];
    checkpoint: number | null;
  }>("context_import", { ids }, ctx);

  if (process.stdout.isTTY) process.stdout.write("\r\x1b[K");
  console.log(chalk.green(`Published ${result.published.length} document(s)`));
  if (result.checkpoint !== null) console.log(`  Checkpoint: ${result.checkpoint}`);
  for (const f of result.failed) {
    console.log(chalk.yellow(`  failed ${f.id ?? f.title}: ${f.error}`));
  }
  // Same contract as `ctx validate` / `ctx verify`: a batch with failures exits
  // non-zero so CI notices. exitCode, not exit(), so the summary still flushes.
  if (result.failed.length > 0) process.exitCode = 1;
}

// ─── ctx history ───────────────────────────────────────────────────────────────

program
  .command("history <path>")
  .description("Show version history for a document")
  .option("--diff", "Include each version's unified diff from the one before")
  .option("--json", "Output as JSON")
  .action(async (path, opts) => {
    const remote = remoteTarget(selectedVaultAlias);
    if (remote) {
      await remoteHistory(remote, path, opts);
      return;
    }
    const storage = getStorage();
    const id = documentId(path);
    const history = await cliApi().run<{
      id: string;
      keyframe_interval: number;
      versions: Array<{
        version: number;
        keyframe: boolean;
        edited_by: string;
        edited_at: string;
        published_at?: string;
        note?: string;
        chain_hash: string;
        diff?: string;
        client?: ClientMetadata;
        tombstone?: boolean;
        forgotten_at?: string;
        forgotten_by?: string;
        reason_code?: string;
        forget_stub?: boolean;
      }>;
    }>("context_versions", { id, ...(opts.diff ? { include_diff: true } : {}) }, opContext(storage, cliActor()));

    if (history.versions.length === 0) {
      console.log(chalk.yellow(`No version history for ${id}`));
      return;
    }

    if (opts.json) {
      console.log(JSON.stringify(history, null, 2));
      return;
    }
    console.log(chalk.bold(`Version history for ${id}:\n`));
    for (const entry of history.versions) {
      const keyframe = entry.keyframe && !entry.tombstone ? chalk.blue(" [keyframe]") : "";
      const published = entry.published_at ? chalk.green(" published") : chalk.yellow(" draft");
      const forgotten = entry.tombstone
        ? chalk.red(" [forgotten]")
        : entry.forget_stub
          ? chalk.red(" [forget stub]")
          : "";
      console.log(`  v${entry.version}${keyframe}${published}${forgotten}`);
      console.log(`    By: ${entry.edited_by} at ${entry.edited_at}`);
      if (entry.tombstone) {
        console.log(
          `    Forgotten: ${entry.forgotten_at ?? "?"} by ${entry.forgotten_by ?? "?"} (${entry.reason_code ?? "?"}) — content erased, hashes kept`,
        );
      }
      if (entry.note) console.log(`    Note: ${entry.note}`);
      // Who was CALLING, as distinct from `By:` above, which is the authoring
      // identity. Rendered only when the write carried attribution.
      if (entry.client) console.log(`    Client: ${formatClient(entry.client)}`);
      if (entry.diff) console.log(entry.diff.replace(/^/gm, "    "));
    }
  });

// ─── ctx reconstruct ───────────────────────────────────────────────────────────

program
  .command("reconstruct <path> <version>")
  .description("Reconstruct a specific version of a document")
  .action(async (path, version) => {
    const storage = getStorage();
    const { content, integrity } = await cliApi().run<{
      content: string;
      integrity?: IntegrityFailure;
    }>(
      "context_reconstruct",
      { id: documentId(path), version: parseInt(version, 10) },
      opContext(storage, cliActor()),
    );
    // stderr, like `read --raw`: stdout stays the reconstructed bytes.
    if (integrity) console.error(chalk.red(integrity.warning));
    console.log(content);
  });

// ─── ctx info ─────────────────────────────────────────────────────────────────
//
// Named `info`, not `init`: `ctx init` CREATES a vault, while the operation
// behind this one opens an existing vault (its instructions, config and what it
// holds). Same word, opposite meaning — worth keeping apart on the CLI.

program
  .command("info")
  .description("Show the vault's instructions, configuration and contents")
  .option("--nodes", "Also list every node")
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    const storage = getStorage();
    const out = await cliApi().run<{
      context_md: string | null;
      vault_path: string;
      config: { name: string; description?: string; servers: string[] } | null;
      total: number;
      by_type: Record<string, number>;
      by_status: Record<string, number>;
      tags: string[];
      nodes?: Array<{ id: string; title: string; type: string }>;
    }>(
      "context_init",
      opts.nodes ? { include_nodes: true } : {},
      opContext(storage, cliActor()),
    );

    if (opts.json) {
      console.log(JSON.stringify(out, null, 2));
      return;
    }

    console.log(chalk.bold(out.config?.name ?? "Vault"));
    if (out.config?.description) console.log(chalk.dim(out.config.description));
    console.log(chalk.dim(out.vault_path));
    console.log();
    console.log(`${chalk.bold(String(out.total))} node(s)`);
    for (const [type, count] of Object.entries(out.by_type).sort((a, b) => b[1] - a[1])) {
      console.log(`  ${chalk.cyan(type)}: ${count}`);
    }
    if (Object.keys(out.by_status).length) {
      console.log(chalk.dim("status:"));
      for (const [status, count] of Object.entries(out.by_status).sort((a, b) => b[1] - a[1])) {
        console.log(`  ${status}: ${count}`);
      }
    }
    if (out.tags.length) {
      console.log(chalk.dim("tags:") + " " + out.tags.map((t) => chalk.cyan(t)).join(" "));
    }
    if (out.config?.servers.length) {
      console.log(chalk.dim("servers:") + " " + out.config.servers.join(", "));
    }
    if (out.nodes) {
      console.log();
      for (const n of out.nodes) {
        console.log(`  ${chalk.cyan(n.id)} [${n.type}]`);
        console.log(`    ${n.title}`);
      }
    }
    console.log();
    console.log(
      out.context_md
        ? chalk.dim("CONTEXT.md:\n") + out.context_md
        : chalk.yellow("No CONTEXT.md — run `ctx init` to scaffold one."),
    );
  });

// ─── ctx verify ────────────────────────────────────────────────────────────────

program
  .command("verify")
  .description("Verify integrity of all hash chains and PDF sidecars")
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    const remote = remoteTarget(selectedVaultAlias);
    if (remote) {
      await remoteVerify(remote, opts);
      return;
    }
    const storage = getStorage();

    let totalErrors = 0;
    const allReportErrors: any[] = [];

    // A history.yaml that cannot be parsed is skipped by the crawl, so nothing
    // downstream would ever check that document — report it instead of passing.
    const allHistories = await storage.findAllHistories((docId, reason) => {
      totalErrors++;
      allReportErrors.push({
        type: "unreadable_history",
        document: docId,
        expected: null,
        actual: reason,
      });
      if (!opts.json) {
        console.log(chalk.red(`✗ ${docId}: history.yaml unreadable — ${reason}`));
      }
    });
    const checkpointHistory = await storage.readCheckpointHistory();

    // Encrypted vault without a usable key: content hashes cannot be checked,
    // so this run can never pass. Chain linkage is still checked below.
    const lock = await storage.encryptionLockState();
    if (lock) {
      totalErrors++;
      allReportErrors.push({ type: "encrypted_key_required", expected: null, actual: lock });
      if (!opts.json) console.log(chalk.red(`✗ Vault is ${lock}`));
    }

    // Verify each document chain
    for (const [docId, history] of allHistories) {
      // Through storage, not raw file reads: in an encrypted vault the
      // keyframe/diff bytes on disk are ciphertext, and the chain is defined
      // over the plaintext. Locked, only the linkage can be checked.
      const errors = lock
        ? storage.verifyChainLinkage(docId, history)
        : await storage.verifyHistoryChain(docId, history);
      const report = { valid: errors.length === 0, errors };

      if (!report.valid) {
        totalErrors += report.errors.length;
        allReportErrors.push(...report.errors);
        if (!opts.json) {
          console.log(chalk.red(`✗ ${docId}: ${report.errors.length} error(s)`));
          for (const err of report.errors) {
            console.log(`  ${err.type} at version ${err.version}`);
          }
        }
      } else if (!opts.json) {
        console.log(chalk.green(`✓ ${docId}`));
      }
    }

    // Verify checkpoint chain
    if (checkpointHistory) {
      const report = verifyCheckpointChain(
        checkpointHistory.checkpoints,
        allHistories,
      );
      if (!report.valid) {
        totalErrors += report.errors.length;
        allReportErrors.push(...report.errors);
        if (!opts.json) {
          console.log(chalk.red(`✗ Checkpoint chain: ${report.errors.length} error(s)`));
          for (const err of report.errors) {
            console.log(`  ${err.type} at checkpoint ${err.checkpoint}`);
          }
        }
      } else if (!opts.json) {
        console.log(chalk.green(`✓ Checkpoint chain`));
      }
    }

    // Forget protocol (§6.3): erased content stays erased, and every
    // tombstone is accounted for by a recorded forget. Tombstoned versions
    // themselves verify hash-only — they are not errors.
    // The crawl, once: a document that cannot be read (frontmatter that does
    // not parse, sealed bytes that do not open) is reported, never skipped
    // into a pass — and the tombstone and sidecar checks judge the same set.
    let liveDocs: Awaited<ReturnType<typeof storage.discoverDocuments>> | undefined;
    if (!lock) {
      liveDocs = await storage.discoverDocuments({
        includeRetired: true,
        onUnreadable: (docId, reason) => {
          totalErrors++;
          allReportErrors.push({ type: "unreadable_document", document: docId, expected: null, actual: reason });
          if (!opts.json) console.log(chalk.red(`✗ ${docId}: unreadable — ${reason}`));
        },
      });
    }
    const tombstoneErrors = await storage.verifyTombstones(allHistories, liveDocs);
    if (tombstoneErrors.length > 0) {
      totalErrors += tombstoneErrors.length;
      allReportErrors.push(...tombstoneErrors);
      if (!opts.json) {
        for (const err of tombstoneErrors) {
          const at = err.version !== undefined ? ` v${err.version}` : "";
          console.log(chalk.red(`✗ ${err.document}${at}: ${err.type} — ${err.actual}`));
        }
      }
    }
    const tombstoned: Array<{ document: string; version: number }> = [];
    for (const [docId, history] of allHistories) {
      for (const entry of history.versions) {
        if (entry.tombstone) tombstoned.push({ document: docId, version: entry.version });
      }
    }
    if (tombstoned.length > 0 && !opts.json) {
      console.log(
        chalk.dim(`  ${tombstoned.length} forgotten version(s) verified hash-only (content erased by ctx forget)`),
      );
    }

    // PDF nodes: every binary must still hash to what its frontmatter (or,
    // for an archived prior binary, its file name) records. An encrypted vault
    // also must not hold content in plaintext. Both need the key.
    const sidecarErrors = lock
      ? []
      : [...(await storage.verifyPdfSidecars(liveDocs)), ...(await storage.findUnencryptedFiles())];
    if (sidecarErrors.length > 0) {
      totalErrors += sidecarErrors.length;
      allReportErrors.push(...sidecarErrors);
      if (!opts.json) {
        for (const err of sidecarErrors) {
          console.log(chalk.red(`✗ ${err.document}: ${err.type} — expected ${err.expected}, found ${err.actual}`));
        }
      }
    }

    // Files changed outside ctx: writes do not see them until `ctx index`, so
    // context.yaml and later checkpoints still hold the old state. A warning —
    // a hand edit is not tampering — never an error.
    const staleIndex = lock ? [] : await storage.staleIndexIds(liveDocs);

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            valid: totalErrors === 0,
            errors: allReportErrors,
            ...(tombstoned.length > 0 ? { tombstoned } : {}),
            ...(staleIndex.length > 0 ? { stale_index: staleIndex } : {}),
          },
          null,
          2,
        ),
      );
    } else {
      if (staleIndex.length > 0) {
        console.log(
          chalk.yellow(
            `\n⚠ ${staleIndex.length} document(s) changed outside ctx are not in the index or checkpoints yet — run \`ctx index\`:`,
          ),
        );
        for (const id of staleIndex) console.log(chalk.yellow(`  ${id}`));
      }
      console.log(
        totalErrors === 0
          ? chalk.green("\nAll integrity checks passed")
          : chalk.red(`\n${totalErrors} integrity error(s) found`),
      );
    }

    if (totalErrors > 0) process.exit(1);
  });

// ─── ctx index ─────────────────────────────────────────────────────────────────

program
  .command("index")
  .description("Regenerate context.yaml and INDEX.md files; canonicalize status aliases on disk")
  .action(async () => {
    const storage = getStorage();
    await confirmOrExit(
      `Regenerate context.yaml and INDEX.md in ${realRootPath() ?? storage.root}? Documents whose status is written in a legacy form are rewritten in place.`,
    );

    // Crawl through write under the vault lock: a write landing in between would
    // be missing from the manifest this writes, which later writes trust.
    await withVaultLock(storage.root, async () => {
      // Per-folder INDEX.md must list retired docs too so stewards can find
      // them; context.yaml gets filtered to published-only below. Matches
      // storage.regenerateIndex().
      const docs = await storage.discoverDocuments({ includeRetired: true });

      // Status-canonicalization pass: rewrite any doc whose on-disk status
      // differs from its parsed (normalized) status. Only `ctx index` does
      // this — per-mutation calls to regenerateIndex stay cheap. After this
      // pass disk values are guaranteed canonical until something else edits
      // them out-of-band.
      let normalized = 0;
      for (const doc of docs) {
        const onDisk = await storage.readDocument(doc.id);
        const rawStatus = onDisk.rawContent.match(/^status:\s*["']?([^"'\n]+)/m)?.[1]?.trim();
        const canonical = doc.frontmatter.status;
        if (rawStatus && canonical && rawStatus.toLowerCase() !== canonical) {
          // Round-trip through serializeDocument — which itself normalizes —
          // and write back. This rewrites any aliased value to canonical.
          await storage.writeDocument(doc.id, serializeDocument(doc));
          normalized++;
        }
      }
      if (normalized > 0) {
        console.log(chalk.green(`Canonicalized status on ${normalized} document(s)`));
      }

      const config = await storage.readConfig();
      // Head only — same reason storage.regenerateIndex() takes it this way: the
      // chain grows by one entry per published doc per checkpoint, and only its
      // newest entry reaches context.yaml.
      const latestCheckpoint = await storage.readLatestCheckpoint();
      const published = docs.filter((d) => d.frontmatter.status === "published");

      // Generate context.yaml
      const { contextYaml, stats } = generateContextYamlWithStats(
        published,
        config,
        latestCheckpoint,
      );
      await storage.writeContextYaml(contextYaml);
      // The reindex is the reconcile for edits made outside the engine; a
      // manifest from the same crawl spares the next write its own.
      await storage.writeManifest(
        buildManifest(docs, { checkpoint: latestCheckpoint?.checkpoint ?? 0, indexGeneratedAt: contextYaml.generated_at }),
      );
      console.log(chalk.green("Generated context.yaml"));
      // Where the graph came from. A vault authored with [[wikilinks]] used to
      // index with zero edges and --hops silently did nothing; the unresolved
      // count is the hint that a link's title does not match any published doc.
      console.log(
        `${stats.edges} relationship edge${stats.edges === 1 ? "" : "s"} ` +
          `(${stats.fromWikilinks} from wikilinks, ${stats.unresolvedWikilinks} unresolved` +
          (stats.unresolvedContextLinks
            ? `, ${stats.unresolvedContextLinks} unresolved contextnest:// link` +
              (stats.unresolvedContextLinks === 1 ? "" : "s")
            : "") +
          ")",
      );

      // Generate INDEX.md for each folder
      const folders = new Map<string, ContextNode[]>();
      for (const doc of docs) {
        const parts = doc.id.split("/");
        const folder = parts.length > 1 ? parts.slice(0, -1).join("/") : ".";
        if (!folders.has(folder)) folders.set(folder, []);
        folders.get(folder)!.push(doc);
      }

      for (const [folder, folderDocs] of folders) {
        if (folder === ".") continue;
        const title = folder.split("/").pop()!.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
        const indexMd = generateIndexMd(folder, title, folderDocs);
        await storage.writeIndexMd(folder, indexMd);
        console.log(chalk.green(`Generated ${folder}/INDEX.md`));
      }
    });
  });

// ─── Cloud query helper ──────────────────────────────────────────────────────

async function queryFromCloud(selector: string, opts: { json?: boolean }): Promise<void> {
  // Parse @org/pack-name format
  const match = selector.match(/^@([^/]+)\/(.+)$/);
  if (!match) {
    console.log(chalk.red(`Invalid cloud pack format: ${selector}`));
    console.log(`Expected: @org/pack-name (e.g. @promptowl/executive-ai-strategy)`);
    process.exit(1);
  }

  const [, org, packName] = match;
  const apiUrl = process.env.PROMPTOWL_API_URL || "https://api.promptowl.ai";
  // The override carries the user's cloud token — same plaintext rule as push.
  assertSafeEndpoint(apiUrl, "PROMPTOWL_API_URL");
  const token = await loadCloudToken();

  console.log(chalk.dim(`  ☁ Fetching from PromptOwl cloud...`));

  const res = await fetch(`${apiUrl}/v1/packs/${org}/${packName}/inject`, {
    ...NO_REDIRECT,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ selector: `pack:${packName}`, format: "markdown" }),
  });
  assertNotRedirected(res, "The cloud endpoint");

  if (res.status === 429) {
    const body = await res.json() as { message?: string; upgrade_url?: string };
    console.log(chalk.red(`\n  ${body.message || "Query quota exceeded"}`));
    if (body.upgrade_url) {
      console.log(chalk.yellow(`  Upgrade: ${body.upgrade_url}`));
    }
    process.exit(1);
  }

  if (!res.ok) {
    const body = await res.text();
    console.log(chalk.red(`Cloud query failed (${res.status}): ${body}`));
    process.exit(1);
  }

  const result = await res.json() as {
    documents: Array<{ id: string; title: string; body: string; type: string; version: number }>;
    metering: { credits_used: number; remaining_today: number; plan: string };
  };

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(chalk.bold("\nDocuments:"));
    for (const doc of result.documents) {
      console.log(`  ${chalk.cyan(doc.id)}: ${doc.title}`);
    }
    console.log(
      chalk.dim(`\n  ${result.metering.credits_used} credit(s) used, ${result.metering.remaining_today} remaining today (${result.metering.plan} plan)`),
    );
  }
}

// ─── ctx query ────────────────────────────────────────────────────────────────

program
  .command("query <selector>")
  .description("Query context from your vault or from PromptOwl cloud packs")
  .option("--json", "Output as JSON")
  .option("--hops <n>", "Graph traversal depth (default: 2)", parseInt)
  .option("--full", "Force full-load mode (load all documents)")
  .option("--include-drafts", "Include draft documents (default: published only)", false)
  .addHelpText("after", selectorHelp("query"))
  .action(async (selector, opts) => {
    // Cloud pack: @org/pack-name routes to PromptOwl API
    if (selector.startsWith("@")) {
      await queryFromCloud(selector, opts);
      return;
    }

    const remote = remoteTarget(selectedVaultAlias);
    if (remote) {
      await remoteQuery(remote, selector, opts);
      return;
    }

    // Local query — graph-aware traversal
    const storage = getStorage();
    type Doc = {
      id: string;
      title: string;
      body?: string;
      source?: unknown;
      integrity?: { status: string; warning: string };
    };
    const result = await cliApi().run<{
      documents: Doc[];
      source_nodes?: Doc[];
      trace_count?: number;
      traversal?: { mode: string; hops_used: number; nodes_traversed: number };
    }>(
      "context_query",
      {
        query: selector,
        ...(opts.hops !== undefined ? { hops: opts.hops } : {}),
        ...(opts.full ? { full: true } : {}),
        ...(opts.includeDrafts ? { include_drafts: true } : {}),
      },
      opContext(storage, cliActor()),
    );

    if (opts.json) {
      // Field selection shared with the remote branch (doc-views.ts).
      console.log(
        JSON.stringify(
          queryJsonPayload({
            documents: result.documents.map((d) => ({
              id: d.id,
              title: d.title,
              body: d.body,
              integrity: d.integrity,
            })),
            sourceNodes: (result.source_nodes ?? []).map((d) => ({
              id: d.id,
              title: d.title,
              source: d.source,
              body: d.body,
              integrity: d.integrity,
            })),
            traceCount: result.trace_count ?? 0,
            mode: result.traversal?.mode,
            hopsUsed: result.traversal?.hops_used,
            nodesTraversed: result.traversal?.nodes_traversed,
          }),
          null,
          2,
        ),
      );
    } else {
      console.log(chalk.bold("Documents:"));
      for (const doc of result.documents) {
        console.log(`  ${chalk.cyan(doc.id)}: ${doc.title}`);
        if (doc.integrity) console.log(`    ${chalk.red(doc.integrity.warning)}`);
      }
      const sources = result.source_nodes ?? [];
      if (sources.length > 0) {
        console.log(chalk.bold("\nSource Nodes (hydration order):"));
        for (const doc of sources) {
          const src = doc.source as { transport?: string; server?: string } | undefined;
          console.log(`  ${chalk.magenta(doc.id)}: ${doc.title}`);
          if (doc.integrity) console.log(`    ${chalk.red(doc.integrity.warning)}`);
          console.log(`    Transport: ${src?.transport}, Server: ${src?.server || "n/a"}`);
        }
      }
      const t = result.traversal;
      console.log(
        chalk.dim(`\n${t?.mode} mode | ${t?.hops_used} hops | ${t?.nodes_traversed} nodes`),
      );
    }
  });

/**
 * Shared `--limit` parser. Commander hands "-5" over as the value, so validate
 * here — once, ahead of both the local and the remote branch — rather than let
 * a negative or fractional limit slip through as "everything".
 */
function parseLimit(v: string): number {
  if (!/^\d+$/.test(v.trim())) {
    throw new InvalidArgumentError("--limit must be 0 or a positive integer.");
  }
  return parseInt(v, 10);
}

// ─── ctx list ─────────────────────────────────────────────────────────────────

program
  .command("list")
  .description("List all documents with optional filters")
  .option("-t, --type <type>", "Filter by node type")
  .option("-s, --status <status>", "Filter by status (draft|pending_review|approved|published|rejected|forgotten; aliases accepted)")
  .option("--tag <tag>", "Filter by tag")
  .option("--limit <n>", "Max documents to return (0 = all)", parseLimit)
  .option("--assignee <email>", 'Remote nest: only items assigned to this email ("none" = unassigned)')
  .option("--priority <p>", "Remote nest: only this priority (urgent|high|medium|low|none)")
  .option("--due-before <date>", "Remote nest: only items due on or before YYYY-MM-DD", parseIsoDate)
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    const remote = remoteTarget(selectedVaultAlias);
    if (remote) {
      await remoteList(remote, opts);
      return;
    }
    if (opts.assignee !== undefined || opts.priority !== undefined || opts.dueBefore !== undefined) {
      throw localTaskFieldsError("--assignee / --priority / --due-before");
    }
    const storage = getStorage();
    // Aliases collapse here; the operation owns the rest of the filtering,
    // including hiding retired documents when no status was asked for.
    const { documents } = await cliApi().run<{
      documents: Array<{
        id: string;
        title: string;
        type: string;
        status: string;
        tags?: string[];
      }>;
    }>(
      "context_list",
      {
        ...(opts.type ? { type: opts.type } : {}),
        ...(opts.status ? { status: normalizeStatus(opts.status) } : {}),
        ...(opts.tag ? { tag: opts.tag } : {}),
        ...(opts.limit ? { limit: opts.limit } : {}),
      },
      opContext(storage, cliActor()),
    );

    if (opts.json) {
      // Field selection shared with the remote branch (doc-views.ts).
      console.log(JSON.stringify(documents.map(listJsonEntry), null, 2));
      return;
    }
    if (documents.length === 0) {
      console.log(chalk.yellow("No documents found."));
      return;
    }
    console.log(chalk.bold(`${documents.length} document(s):\n`));
    for (const doc of documents) {
      const statusColor =
        doc.status === "published" ? chalk.green
        : doc.status === "approved" ? chalk.cyan
        : doc.status === "pending_review" ? chalk.magenta
        : doc.status === "rejected" ? chalk.red
        : chalk.yellow;
      console.log(`  ${chalk.cyan(doc.id)} [${doc.type}] ${statusColor(doc.status)}`);
      // A node imported or hand-written without a title still has to be named
      // in a listing — `undefined` is not a name.
      console.log(`    ${doc.title || "(untitled)"}`);
    }
  });

// ─── ctx update ───────────────────────────────────────────────────────────────

program
  .command("update <path>")
  .description("Update a document's frontmatter and/or body, then publish (held for approval when review is on)")
  .option("--title <title>", "New title")
  .option("--tags <tags>", 'New tags (comma- or space-separated, replaces existing; --tags "" removes them all)')
  .option("--status <status>", "New status (draft|pending_review|approved|published|rejected; aliases accepted)")
  .option("--body <body>", "New markdown body content")
  .option("--body-file <file>", "Read the new body from a file, or - for stdin (no shell escaping)")
  .option("--publish", "Publish now even when the vault's review gate is on (review: on holds the write)")
  .option("--assignee <email>", 'Remote nest: assign to someone on its roster ("" or none unassigns)')
  .option("--due <date>", 'Remote nest: due date YYYY-MM-DD ("" or none clears)')
  .option("--priority <p>", 'Remote nest: urgent|high|medium|low ("" or none clears)')
  .option("--parent <id>", 'Remote nest: parent node id, making this a sub-item ("" or none clears)')
  .action(async (path, opts) => {
    readBodyFile(opts);
    // An empty body is what a failed read-modify-write looks like (a strip
    // that matched nothing), and it would replace the whole document.
    if (opts.body !== undefined && opts.body.trim() === "" && !isForce()) {
      throw new ContextNestError(
        "Refusing to replace the body with an empty one — pass --force if you mean to clear it.",
        "VALIDATION_FAILED",
      );
    }
    const remote = remoteTarget(selectedVaultAlias);
    if (remote) {
      await remoteUpdate(remote, path, opts);
      return;
    }
    if (hasTaskFieldArgs(taskFieldArgs(opts))) {
      throw localTaskFieldsError("--assignee / --due / --priority / --parent");
    }
    const storage = getStorage();
    // Aliases (`cancelled`, `submitted`, `active`, …) collapse here: the op
    // takes canonical statuses only. It decides from that status whether this
    // is a content release or a lifecycle transition, so the CLI no longer
    // carries its own copy of that rule.
    const status = opts.status !== undefined ? normalizeStatus(opts.status) : undefined;

    await confirmOrExit(
      `Rewrite ${documentId(path)} in ${realRootPath() ?? storage.root}? The previous content stays recoverable from version history.`,
    );

    // The gate only concerns writes that would publish: a lifecycle transition
    // (`--status draft|pending_review|approved|rejected`) never does.
    const reviewMode = await readReviewMode(storage);
    const hold =
      reviewMode === "on" && !opts.publish && (status === undefined || status === "published");

    const result = await cliApi().run<{
      id: string;
      version: number;
      status: string;
      checkpoint: number | null;
      held_for_review?: boolean;
      suggestion_id?: string;
    }>(
      "context_update",
      {
        id: documentId(path),
        ...(opts.title !== undefined ? { title: opts.title } : {}),
        // A held write settles its own status (pending_review, or a staged
        // edit); an explicit `published` would contradict the hold.
        ...(status !== undefined && !hold ? { status } : {}),
        ...(hold ? { review: true } : {}),
        ...(opts.tags !== undefined ? { tags: parseTagsOption(opts.tags) } : {}),
        ...(opts.body !== undefined ? { content: `\n${opts.body}\n` } : {}),
        note: "Updated via CLI",
      },
      opContext(storage, cliActor()),
    );

    if (result.held_for_review) {
      await afterHold(storage, result.id);
      return;
    }

    if (result.checkpoint === null) {
      const label =
        result.status === "rejected"
          ? "retired"
          : result.status === "pending_review"
            ? "submitted for review"
            : result.status === "approved"
              ? "marked approved"
              : "reverted to draft";
      console.log(chalk.green(`Updated and ${label}: ${result.id}`));
      console.log(chalk.dim("  No new version cut. Run `ctx publish` to release."));
      return;
    }

    console.log(chalk.green(`Updated and published ${result.id}`));
    console.log(`  Version: ${result.version}`);
    console.log(`  Checkpoint: ${result.checkpoint}`);
  });

// ─── ctx task ─────────────────────────────────────────────────────────────────
// Tasks live on a Community nest; this is how an agent says what it did.

const taskCmd = program
  .command("task")
  .description("Work with tasks on a remote nest");

taskCmd
  .command("log <path>")
  .description(
    "Log an interaction on a task — attributed to you, the API key and the agent (shows in the task's activity)",
  )
  .requiredOption("--note <text>", "What you did or found")
  .option("--status <status>", "working | done | blocked", parseTaskLogStatus)
  .option("--claim", "Assign the task to yourself if it is unassigned")
  .option("--agent <name>", "Agent name to record (default: $CONTEXTNEST_AGENT)")
  .option("--json", "Output as JSON")
  .action(async (path, opts) => {
    const remote = remoteTarget(selectedVaultAlias);
    if (!remote) throw localTaskFieldsError("`ctx task log`");
    await remoteTaskLog(remote, path, opts);
  });

// ─── ctx delete ───────────────────────────────────────────────────────────────

program
  .command("delete <path>")
  .description(
    "Delete a document and its version history, recording who deleted it and why in `ctx forget-log` (--purge: no record)",
  )
  .option(
    "--reason <code>",
    `Reason recorded in the audit log: ${FORGET_REASON_CODES.join(" | ")}`,
    parseForgetReason,
    "user_request",
  )
  .option("--requested-by <who>", "Who asked for the deletion (recorded in the audit log)")
  .option(
    "--purge",
    "Delete WITHOUT an audit record",
  )
  .action(async (path, opts) => {
    const remote = remoteTarget(selectedVaultAlias);
    if (remote) {
      if (opts.purge || opts.requestedBy || opts.reason !== "user_request") {
        console.log(chalk.yellow("  --reason/--requested-by/--purge apply to local vaults only; the remote nest records its own delete."));
      }
      await remoteDelete(remote, path);
      return;
    }
    const storage = getStorage();
    const id = await resolvedDocumentId(storage, path);
    // Forget needs no such warning: its stub stays at the id, so links resolve.
    const inbound = [
      ...new Set(
        buildRelationships(await storage.discoverDocuments({ includeRetired: true }))
          .filter((edge) => edge.to === id)
          .map((edge) => edge.from),
      ),
    ];
    if (inbound.length) {
      console.log(
        chalk.yellow(
          `${inbound.length} document${inbound.length === 1 ? " links" : "s link"} here and will dangle: ${inbound.join(", ")}`,
        ),
      );
    }
    await confirmOrExit(
      `Delete ${id} and its entire version history from ${realRootPath() ?? storage.root}? This cannot be undone.` +
        (opts.purge ? " --purge leaves no audit record." : ""),
      { destructive: true },
    );
    const result = await cliApi().run<{ id: string; title: string; tombstoned?: boolean }>(
      "context_delete",
      {
        id,
        reason_code: opts.reason,
        ...(opts.requestedBy ? { requested_by: opts.requestedBy } : {}),
        ...(opts.purge ? { purge: true } : {}),
      },
      opContext(storage, cliActor()),
    );
    console.log(chalk.green(`Deleted ${result.id} (${result.title})`));
    if (result.tombstoned) {
      console.log(
        chalk.dim("  Recorded in `ctx forget-log`. To erase content from history instead, use `ctx forget`."),
      );
    }
  });

// ─── ctx forget ───────────────────────────────────────────────────────────────

function parseForgetReason(raw: string): string {
  if (!(FORGET_REASON_CODES as readonly string[]).includes(raw)) {
    throw new InvalidArgumentError(`Expected one of: ${FORGET_REASON_CODES.join(", ")}.`);
  }
  return raw;
}

program
  .command("forget <path>")
  .description(
    "Forget a document (right to be forgotten, spec §6.3): erase its content from history, keep the hashes so `ctx verify` still passes",
  )
  .requiredOption(
    "--reason <code>",
    `Why — a closed code, never free text: ${FORGET_REASON_CODES.join(" | ")}`,
    parseForgetReason,
  )
  .option("--requested-by <who>", "Who asked for it (data subject, steward, regulator)")
  .option("-a, --author <email>", "Actor recorded as forgotten_by (default: $CONTEXTNEST_AUTHOR, else cli@contextnest.local)")
  .option("--json", "Output as JSON")
  .addHelpText(
    "after",
    `
The file is replaced by an empty stub (status: forgotten) that every
contextnest:// URI for the path — floating or pinned @N — resolves to, and
every version's keyframe/diff is erased. The forget is recorded (who, when,
reason code, which versions — never the content; see \`ctx forget-log\`) and
any later publish or import of the forgotten content is refused. Irreversible.

Example:
  $ ctx forget nodes/jane-notes --reason user_request --requested-by jane@example.com
`,
  )
  .action(async (path, opts) => {
    if (remoteTarget(selectedVaultAlias)) {
      throw new ContextNestError(`ctx forget works against a local vault only for now.`, "NOT_IMPLEMENTED");
    }
    const storage = getStorage();
    const id = await resolvedDocumentId(storage, path);
    await confirmOrExit(
      `Forget ${id}? Its content is erased from history for good (hashes are kept, so verify still passes). This cannot be undone.`,
      { destructive: true },
    );
    const result = await cliApi().run<{
      id: string;
      versions: number[];
      stub_version: number;
      checkpoint: number;
    }>(
      "context_forget",
      {
        id,
        reason_code: opts.reason,
        ...(opts.requestedBy ? { requested_by: opts.requestedBy } : {}),
      },
      opContext(storage, cliActor()),
    );
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    const which = result.versions.length ? `v${result.versions.join(", v")}` : "no recorded versions";
    console.log(chalk.green(`Forgot ${result.id} (${which} erased)`));
    console.log(`  Stub: v${result.stub_version} (status: forgotten)  Checkpoint: ${result.checkpoint}`);
    console.log(chalk.dim("  Hashes kept; `ctx verify` still passes. Audit: `ctx forget-log`."));
  });

// ─── ctx forget-log ───────────────────────────────────────────────────────────

program
  .command("forget-log [path]")
  .description("Show the forget audit trail — who forgot or deleted what, when, and why (never the content)")
  .option("--json", "Output as JSON")
  .action(async (path, opts) => {
    if (remoteTarget(selectedVaultAlias)) {
      throw new ContextNestError(`ctx forget-log works against a local vault only for now.`, "NOT_IMPLEMENTED");
    }
    const storage = getStorage();
    const { events } = await cliApi().run<{
      events: Array<{
        document_id: string;
        scope: "node" | "versions";
        mode: "forget" | "delete";
        versions: number[];
        reason_code: string;
        forgotten_by: string;
        forgotten_at: string;
        requested_by?: string;
        stub_version?: number;
      }>;
    }>(
      "context_forget_log",
      path ? { id: documentId(path) } : {},
      opContext(storage, cliActor()),
    );
    if (opts.json) {
      console.log(JSON.stringify({ events }, null, 2));
      return;
    }
    if (events.length === 0) {
      console.log(chalk.yellow("No forget events recorded."));
      return;
    }
    console.log(chalk.bold(`${events.length} forget event(s):\n`));
    for (const e of events) {
      const what = e.mode === "delete" ? "deleted" : "forgotten";
      console.log(`  ${chalk.cyan(e.document_id)} — ${what}`);
      console.log(`    By: ${e.forgotten_by} at ${e.forgotten_at}  Reason: ${e.reason_code}`);
      if (e.requested_by) console.log(`    Requested by: ${e.requested_by}`);
      if (e.versions.length) {
        const stub = e.stub_version !== undefined ? `; stub v${e.stub_version}` : "";
        console.log(`    Erased: v${e.versions.join(", v")}${stub}`);
      }
    }
  });

// ─── ctx move ─────────────────────────────────────────────────────────────────

program
  .command("move <path> <folder>")
  .description('Move a document to another folder ("" for the root), with its history; its id changes. The folder name is kept as typed, spaces included')
  .action(async (path, folder) => {
    const remote = remoteTarget(selectedVaultAlias);
    if (remote) {
      await remoteMove(remote, path, folder);
      return;
    }
    const storage = getStorage();
    const result = await cliApi().run<{ id: string; previous_id: string }>(
      "context_move",
      { id: await resolvedDocumentId(storage, path), folder },
      opContext(storage, cliActor()),
    );
    console.log(chalk.green(`Moved ${result.previous_id} to ${result.id}`));
  });

// ─── ctx archive / unarchive ──────────────────

program
  .command("archive <path>")
  .description("Archive a document: out of lists and retrieval, history kept, recoverable with `ctx unarchive`")
  .option("--reason <text>", "Why it was archived, recorded on the document")
  .option("-a, --author <email>", "Actor recorded as archived by (default: $CONTEXTNEST_AUTHOR, else cli@contextnest.local)")
  .action(async (path, opts) => {
    if (remoteTarget(selectedVaultAlias)) {
      throw new ContextNestError("ctx archive works against a local vault only for now.", "NOT_IMPLEMENTED");
    }
    const storage = getStorage();
    const result = await cliApi().run<{ id: string }>(
      "context_archive",
      { id: await resolvedDocumentId(storage, path), ...(opts.reason ? { reason: opts.reason } : {}) },
      opContext(storage, cliActor()),
    );
    console.log(chalk.green(`Archived ${result.id}`));
  });

program
  .command("unarchive <path>")
  .description("Bring an archived document back in the status it was archived from")
  .action(async (path) => {
    if (remoteTarget(selectedVaultAlias)) {
      throw new ContextNestError("ctx unarchive works against a local vault only for now.", "NOT_IMPLEMENTED");
    }
    const storage = getStorage();
    const result = await cliApi().run<{ id: string; status: string }>(
      "context_unarchive",
      { id: await resolvedDocumentId(storage, path) },
      opContext(storage, cliActor()),
    );
    console.log(chalk.green(`Unarchived ${result.id} (${result.status})`));
  });

// ─── ctx import ───────────────────────────────────────────────────────────────

const importCmd = program
  .command("import")
  .description("Import external files as vault nodes (pdf, jats, pubmed)");

interface PdfImportView {
  id: string;
  version: number;
  created: boolean;
  unchanged: boolean;
  status: string;
  checkpoint: number | null;
  text_layer: boolean;
  pdf: { file: string; pages: number; bytes: number; sha256: string };
}

importCmd
  .command("pdf <files...>")
  .description(
    "Import PDFs as type: pdf nodes — the extracted text becomes the body, the PDF is kept beside it (<id>.pdf) and bound by SHA-256. Re-import with --id to add a new version.",
  )
  .option("--folder <folder>", 'Folder under nodes/ (e.g. "reports/2026")')
  .option("--tags <tags>", "Tags (comma- or space-separated)")
  .option("--id <id>", "Node id — an existing pdf node gets a new version (one file only)")
  .option("--title <title>", "Title (default: the PDF's own title, else the file name; one file only)")
  .option("--no-publish", "Leave the import as a draft instead of publishing it")
  .option("-m, --message <note>", "Version note")
  .option("--json", "Output as JSON")
  .action(async (files: string[], opts) => {
    if (files.length > 1 && (opts.id || opts.title)) {
      throw new ContextNestError("--id and --title apply to a single file; import the files one at a time.", "VALIDATION_FAILED");
    }
    const storage = getStorage();
    const tags = opts.tags ? parseTagsOption(opts.tags) : undefined;
    const results: Array<PdfImportView & { file: string }> = [];
    const failed: Array<{ file: string; error: string }> = [];
    for (const file of files) {
      try {
        const bytes = await readFile(file);
        const res = await cliApi().run<PdfImportView>(
          "context_import_pdf",
          {
            bytes_base64: bytes.toString("base64"),
            filename: pathMod.basename(file),
            ...(opts.id ? { id: opts.id } : {}),
            ...(opts.title ? { title: opts.title } : {}),
            ...(opts.folder ? { folder: opts.folder } : {}),
            ...(tags ? { tags } : {}),
            ...(opts.publish === false ? { publish: false } : {}),
            ...(opts.message ? { note: opts.message } : {}),
          },
          opContext(storage, cliActor()),
        );
        results.push({ ...res, file });
        if (opts.json) continue;
        const pages = `${res.pdf.pages} page${res.pdf.pages === 1 ? "" : "s"}`;
        if (res.unchanged) {
          console.log(chalk.dim(`Unchanged ${res.id} — same PDF as v${res.version}`));
        } else if (res.created) {
          console.log(chalk.green(`Imported ${file} → ${res.id} v${res.version} (${pages}, ${res.status})`));
        } else {
          console.log(chalk.green(`Updated ${res.id} → v${res.version} from ${file} (${pages}, ${res.status})`));
        }
        if (!res.text_layer) {
          console.log(
            chalk.yellow(
              "  ⚠ no text layer — a scanned PDF; the node body is empty (OCR is not supported). The PDF itself is stored.",
            ),
          );
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failed.push({ file, error: message });
        if (!opts.json) console.error(chalk.red(`✗ ${file}: ${message}`));
      }
    }
    if (opts.json) {
      console.log(JSON.stringify({ imported: results, failed }, null, 2));
    }
    if (failed.length > 0) process.exit(1);
  });

// ─── ctx search ───────────────────────────────────────────────────────────────

program
  .command("search <query>")
  .description("Search vault documents, best match first")
  .option("--json", "Output as JSON (each hit carries its relevance score, plus per-signal scores)")
  .option("--limit <n>", "Max results (default 10; 0 = all)", parseLimit)
  .option(
    "--mode <mode>",
    "lexical (stemmed keyword) | semantic (embeddings) | hybrid (both, fused). Default: config search.mode once `ctx embed` has run, else lexical",
    parseSearchMode,
  )
  .option("--rerank", "Re-score the top hits with the configured search.rerank model")
  .action(async (query, opts) => {
    const remote = remoteTarget(selectedVaultAlias);
    if (remote) {
      await remoteSearch(remote, query, opts);
      return;
    }
    const storage = getStorage();
    const limit = searchLimit(opts.limit);
    const out = await cliApi().run<{ results: SearchHitView[]; count?: number; total?: number; mode?: string }>(
      "context_search",
      {
        query,
        ...(limit ? { limit } : {}),
        ...(opts.mode ? { mode: opts.mode } : {}),
        ...(opts.rerank ? { rerank: true } : {}),
      },
      opContext(storage, cliActor()),
    );
    // Rendering shared with the remote branch (doc-views.ts).
    printSearchResults(out, opts);
    // Search is published-only. A fresh vault holds new documents for review,
    // so say when held documents would have matched rather than leaving a
    // bare "No results found." Human output only; --json stays unchanged.
    // Only on an empty result: that is the dead end, and it skips a second
    // vault scan on every normal search.
    if (!opts.json && out.results.length === 0) {
      const held = countHeldMatches(await storage.discoverDocuments(), query);
      if (held > 0) console.log(chalk.dim(`\n${heldSearchHint(held)}`));
    }
  });

function parseSearchMode(v: string): SearchMode {
  if (!(SEARCH_MODES as readonly string[]).includes(v)) {
    throw new InvalidArgumentError(`--mode must be one of: ${SEARCH_MODES.join(", ")}`);
  }
  return v as SearchMode;
}

// ─── ctx embed ────────────────────────────────────────────────────────────────

program
  .command("embed")
  .description(
    "Build or refresh the embedding index for semantic/hybrid search. Embeds published documents only; " +
      "unchanged ones are reused, changed ones re-embedded, unpublished ones pruned. Provider from " +
      "search.embeddings in .context/config.yaml; index in .context/embeddings/ (git-ignored).",
  )
  .option("--rebuild", "Discard the index and re-embed every published document")
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    type EmbedOut = {
      provider: string;
      model: string;
      path: string;
      total: number;
      embedded: number;
      reused: number;
      pruned: number;
      dimensions: number;
    };
    const input: { rebuild?: true } = opts.rebuild ? { rebuild: true } : {};
    const remote = remoteTarget(selectedVaultAlias);
    let out: EmbedOut;
    if (remote) {
      out = await remoteEmbed<EmbedOut>(remote, input);
    } else {
      const storage = getStorage();
      const progress =
        !opts.json && process.stderr.isTTY
          ? (done: number, total: number) => process.stderr.write(`\r  embedding ${done}/${total}`)
          : undefined;
      out = await cliApi().run<EmbedOut>("context_embed", input, opContext(storage, cliActor(), progress));
      if (progress) process.stderr.write("\n");
    }
    if (opts.json) {
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    console.log(
      chalk.green(
        `Embedded ${out.embedded}, reused ${out.reused}, pruned ${out.pruned} — ${out.total} published document(s) indexed`,
      ),
    );
    console.log(chalk.dim(`  ${out.provider} ${out.model} (${out.dimensions}d) → ${out.path}`));
  });

// ─── ctx pack ──────────────────────────────────────────────────────────────────

const packCmd = program.command("pack").description("Pack operations");

packCmd
  .command("list")
  .description("List all context packs")
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    const storage = getStorage();
    const { packs } = await cliApi().run<{
      packs: Array<{ id: string; label: string; description?: string }>;
    }>("context_packs", {}, opContext(storage, cliActor()));

    if (opts.json) {
      console.log(JSON.stringify(packs, null, 2));
      return;
    }
    if (packs.length === 0) {
      console.log(chalk.yellow("No packs found."));
      return;
    }
    for (const pack of packs) {
      console.log(`  ${chalk.cyan(`pack:${pack.id}`)} — ${pack.label}`);
      if (pack.description) console.log(`    ${pack.description}`);
    }
  });

packCmd
  .command("show <id>")
  .description("Show pack details and resolved documents")
  .action(async (id) => {
    const storage = getStorage();
    const packs = await storage.readPacks();
    const packLoader = new PackLoader(packs);
    const pack = packLoader.get(id);

    if (!pack) {
      console.log(chalk.red(`Pack "${id}" not found`));
      process.exit(1);
    }

    console.log(chalk.bold(pack.label));
    if (pack.description) console.log(pack.description);
    if (pack.query) console.log(`\nQuery: ${chalk.cyan(pack.query)}`);
    if (pack.includes?.length) console.log(`Includes: ${pack.includes.join(", ")}`);
    if (pack.excludes?.length) console.log(`Excludes: ${pack.excludes.join(", ")}`);
    if (pack.agent_instructions) {
      console.log(chalk.bold("\nAgent Instructions:"));
      console.log(pack.agent_instructions);
    }
  });

// ─── ctx checkpoint ────────────────────────────────────────────────────────────

const cpCmd = program.command("checkpoint").description("Checkpoint operations");

cpCmd
  .command("list")
  .description("List all checkpoints")
  .option("--json", "Output as JSON")
  .option("-n, --limit <n>", "Number of recent checkpoints to show", "10")
  .action(async (opts) => {
    const storage = getStorage();
    const cm = new CheckpointManager(storage);
    const history = await cm.loadCheckpointHistory();

    if (!history || history.checkpoints.length === 0) {
      console.log(chalk.yellow("No checkpoints found."));
      return;
    }

    const limit = parseInt(opts.limit, 10);
    const checkpoints = history.checkpoints.slice(-limit);

    if (opts.json) {
      console.log(JSON.stringify(checkpoints, null, 2));
    } else {
      for (const cp of checkpoints) {
        console.log(`  Checkpoint ${chalk.bold(String(cp.checkpoint))} — ${cp.at}`);
        console.log(`    Triggered by: ${cp.triggered_by}`);
        console.log(`    Documents: ${Object.keys(cp.document_versions).length}`);
      }
    }
  });

cpCmd
  .command("rebuild")
  .description("Rebuild checkpoint history from per-document histories")
  .action(async () => {
    const storage = getStorage();
    await confirmOrExit(
      `Rebuild checkpoint history in ${realRootPath() ?? storage.root}? The existing checkpoint chain (.versions/.checkpoints/, and any legacy context_history.yaml) is replaced.`,
      { destructive: true },
    );
    const cm = new CheckpointManager(storage);
    const history = await cm.rebuildCheckpointHistory();
    console.log(chalk.green(`Rebuilt ${history.checkpoints.length} checkpoints`));
  });

// ─── ctx import jats|pubmed / ctx enrich ─────────────────────────────────────

function printImportSummary(r: {
  published: Array<{ id: string; version: number }>;
  skipped: string[];
  failed: Array<{ id?: string; title?: string; error: string }>;
  relinked?: string[];
  checkpoint: number | null;
  warnings: string[];
}, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(r, null, 2));
  } else {
    for (const p of r.published) {
      const tag = r.relinked?.includes(p.id) ? chalk.dim(" (citations re-linked)") : "";
      console.log(`  ${chalk.green("✓")} ${p.id} ${chalk.dim(`v${p.version}`)}${tag}`);
    }
    for (const sk of r.skipped) console.log(`  ${chalk.dim("–")} ${chalk.dim(sk)}`);
    for (const f of r.failed) console.log(`  ${chalk.red("✗")} ${f.id ?? f.title ?? "?"}: ${f.error}`);
    for (const w of r.warnings) console.log(chalk.yellow(`  ! ${w}`));
    const n = r.published.length;
    console.log(
      chalk.green(`Published ${n} document(s)`) +
        (r.skipped.length ? chalk.dim(`, skipped ${r.skipped.length}`) : "") +
        (r.failed.length ? chalk.red(`, failed ${r.failed.length}`) : ""),
    );
    if (r.checkpoint !== null) console.log(`  Checkpoint: ${r.checkpoint}`);
  }
  if (r.failed.length > 0) process.exitCode = 1;
}

importCmd
  .command("jats <paths...>")
  .description("Import JATS XML articles (PubMed Central, publisher deposits) as markdown twins")
  .option("--folder <folder>", "Vault folder for the twins", "nodes/papers")
  .option("--keep-xml", "Also store each original under assets/jats/")
  .option("--no-relink", "Do not update existing papers whose references now resolve")
  // No local --force: the global one (see the root command) republishes unchanged twins.
  .option("-a, --author <email>", "Author email (default: $CONTEXTNEST_AUTHOR, else cli@contextnest.local)")
  .option("--json", "Output as JSON")
  .action(async (paths: string[], opts) => {
    const storage = getStorage();
    const sources = await collectJatsFiles(paths);
    if (sources.length === 0) {
      console.log(chalk.yellow("No .xml / .nxml files found."));
      return;
    }
    await confirmOrExit(
      `Import ${sources.length} JATS file(s) into ${opts.folder} of ${realRootPath() ?? storage.root}?`,
    );
    const r = await importJats({
      storage,
      api: cliApi(),
      ctx: opContext(storage, cliActor()),
      sources,
      folder: opts.folder,
      keepXml: opts.keepXml,
      relink: opts.relink,
      force: isForce(),
    });
    printImportSummary(r, opts.json);
  });

importCmd
  .command("pubmed")
  .description("Search PubMed (MeSH / publication-type filters honoured) and import the PMC full texts as markdown twins")
  .requiredOption("--term <query>", 'PubMed query, e.g. "chronic pain[majr] AND systematic review[pt]" (restricted to PMC full text automatically)')
  .option("--max <n>", "Maximum articles to import (counted after the licence filter)", "25")
  .option(
    "--license <list>",
    "Keep only these licences, comma-separated: cc-by, cc0, cc-by-nc, cc-by-sa, …, or `commercial` (CC BY + CC0 + public domain)",
  )
  .option("--folder <folder>", "Vault folder for the twins", "nodes/papers")
  .option("--keep-xml", "Also store each original under assets/jats/")
  .option("--no-relink", "Do not update existing papers whose references now resolve")
  .option("--api-key <key>", "NCBI API key (or NCBI_API_KEY) — raises the rate limit from 3/s to 10/s")
  .option("-a, --author <email>", "Author email (default: $CONTEXTNEST_AUTHOR, else cli@contextnest.local)")
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    const storage = getStorage();
    const max = Math.max(1, parseInt(opts.max, 10) || 25);
    const apiKey = opts.apiKey ?? process.env.NCBI_API_KEY;
    let licenses: string[] | undefined;
    if (opts.license !== undefined) {
      try {
        licenses = parseLicenseList(String(opts.license));
      } catch (err) {
        console.error(chalk.red(err instanceof Error ? err.message : String(err)));
        process.exitCode = 1;
        return;
      }
    }
    await confirmOrExit(
      `Fetch up to ${max} PMC full-text article(s)${licenses ? ` licensed ${licenses.join("/")}` : ""} for "${opts.term}" and import into ${opts.folder} of ${realRootPath() ?? storage.root}?`,
    );
    const fetched = await fetchPmcSources({
      term: opts.term,
      max,
      licenses,
      apiKey,
      onProgress: (done, total, pmcid) => {
        if (process.stdout.isTTY) process.stdout.write(`\rFetching ${done}/${total} ${pmcid}…`);
      },
    });
    if (process.stdout.isTTY) process.stdout.write("\r\x1b[K");
    console.log(
      chalk.dim(
        `${fetched.total} match(es) in PubMed with PMC full text; fetched ${fetched.sources.length}` +
          (licenses ? `; skipped ${fetched.skippedLicense.length} for licence` : ""),
      ),
    );
    for (const f of fetched.failed) console.log(chalk.yellow(`  ! ${f}`));
    if (fetched.sources.length === 0) {
      for (const sk of fetched.skippedLicense) console.log(chalk.dim(`  – ${sk}`));
      console.log(chalk.yellow("Nothing to import."));
      if (fetched.failed.length) process.exitCode = 1;
      return;
    }
    const r = await importJats({
      storage,
      api: cliApi(),
      ctx: opContext(storage, cliActor()),
      sources: fetched.sources,
      folder: opts.folder,
      keepXml: opts.keepXml,
      relink: opts.relink,
      force: isForce(),
    });
    // Licence drops are reported with the import's own skips (and in --json).
    printImportSummary({ ...r, skipped: [...fetched.skippedLicense, ...r.skipped] }, opts.json);
  });

const enrichCmd = program
  .command("enrich")
  .description("Add curated annotations to imported nodes");

enrichCmd
  .command("pubtator [ids...]")
  .description("Attach NCBI PubTator 3 entities and relations (MeSH-normalised) to imported papers")
  .option("--folder <folder>", "Folder holding the paper twins", "nodes/papers")
  // No local --force: the global one (see the root command) re-fetches enriched papers.
  .option("--tag-limit <n>", "Most-mentioned disease/chemical entities to promote to #mesh- tags", "12")
  .option("--api-key <key>", "NCBI API key (or NCBI_API_KEY)")
  .option("-a, --author <email>", "Author email (default: $CONTEXTNEST_AUTHOR, else cli@contextnest.local)")
  .option("--json", "Output as JSON")
  .action(async (ids: string[], opts) => {
    const storage = getStorage();
    await confirmOrExit(
      `Fetch PubTator annotations for ${ids.length ? `${ids.length} paper(s)` : `every paper under ${opts.folder}`} in ${realRootPath() ?? storage.root} and republish them?`,
    );
    const r = await enrichPubTator({
      storage,
      api: cliApi(),
      ctx: opContext(storage, cliActor()),
      folder: opts.folder,
      // Raw: enrichPubTator resolves short ids against the papers folder itself.
      ids,
      force: isForce(),
      // `--tag-limit 0` is a real request (no #mesh- tags), not a missing value.
      tagLimit: Number.isNaN(parseInt(opts.tagLimit, 10)) ? 12 : Math.max(0, parseInt(opts.tagLimit, 10)),
      apiKey: opts.apiKey ?? process.env.NCBI_API_KEY,
      onProgress: (msg) => {
        if (!opts.json) console.error(chalk.dim(`  ${msg}`));
      },
    });
    if (opts.json) {
      console.log(JSON.stringify(r, null, 2));
    } else {
      for (const p of r.enriched) console.log(`  ${chalk.green("✓")} ${p.id} ${chalk.dim(`v${p.version}`)}`);
      for (const sk of r.skipped) console.log(`  ${chalk.dim("–")} ${chalk.dim(sk)}`);
      for (const u of r.unresolved) console.log(chalk.yellow(`  ? ${u}`));
      for (const f of r.failed) console.log(`  ${chalk.red("✗")} ${f.id ?? "?"}: ${f.error}`);
      for (const w of r.warnings ?? []) console.log(chalk.yellow(`  ! ${w}`));
      console.log(
        chalk.green(`Enriched ${r.enriched.length} document(s)`) +
          (r.skipped.length ? chalk.dim(`, skipped ${r.skipped.length}`) : "") +
          (r.unresolved.length ? chalk.yellow(`, unresolved ${r.unresolved.length}`) : ""),
      );
      if (r.checkpoint !== null) console.log(`  Checkpoint: ${r.checkpoint}`);
    }
    if (r.failed.length > 0) process.exitCode = 1;
  });

// ─── ctx welcome ──────────────────────────────────────────────────────────────

// ─── ctx setup ─────────────────────────────────────────────────────────────────

program
  .command("setup")
  .description("Pick vault options on a web page, then create the vault here (ctx init) or sign in to a cloud nest (ctx login)")
  .option("--no-open", "Print the page URL instead of opening a browser")
  .addHelpText(
    "after",
    "\nThe page is https://nest.promptowl.ai/setup by default. Set CONTEXTNEST_SETUP_URL to use another server.",
  )
  .action(async (opts: { open: boolean }) => {
    const base = setupBaseUrl();
    const tools = detectAgentTools(process.cwd());
    const choices = await waitForChoices(
      base,
      (url) => {
        console.log(chalk.bold("\n  Choose your vault options in the browser:"));
        console.log(`  ${chalk.cyan(url)}\n`);
        console.log(chalk.dim("  Waiting for the page (Ctrl+C to cancel)…"));
        if (opts.open) openUrlInBrowser(url);
      },
      { detected: tools.filter((t) => t.detected).map((t) => t.id) },
    );
    const { command, args } = choicesToCommand(
      choices,
      listStarters().map((s) => s.id),
      tools.map((t) => t.id),
    );
    console.log(chalk.green("\n  Received. Running:"), chalk.cyan(`ctx ${command} ${args.join(" ")}`));
    // A child process, not a re-parse: init's and login's prompts, exits and
    // registry hooks all assume they own the process.
    const child = spawnSync(process.execPath, [...process.execArgv, process.argv[1]!, command, ...args], {
      stdio: "inherit",
    });
    if (child.status === 0) {
      console.log(chalk.dim(`\n  Next: connect your agent — the steps are on the page (${base}/setup?done=1).`));
    }
    process.exitCode = child.status ?? 1;
  });

program
  .command("welcome")
  .description("Regenerate and open the vault welcome page")
  .option("--no-open", "Generate without opening in browser")
  .action(async (opts) => {
    const storage = getStorage();
    const docs = await storage.discoverDocuments();
    const config = await storage.readConfig();

    await confirmOrExit(`Rewrite .context/welcome.html in ${realRootPath() ?? getVaultRoot()}?`);

    const welcomePath = await generateWelcomeHtml({
      vaultPath: getVaultRoot(),
      vaultName: config?.name || "My Context Nest",
      starterName: null,
      starterDisplayName: null,
      nodes: docs.map((d) => ({
        path: d.id,
        title: d.frontmatter.title || d.id,
        type: d.frontmatter.type || "document",
        tags: (d.frontmatter.tags || []).map((t: string) => t.replace(/^#/, "")),
      })),
      timestamp: new Date().toISOString(),
      cliVersion: CLI_VERSION,
      analytics: telemetryConsent(getVaultRoot()),
    });

    console.log(chalk.green(`Generated welcome page: .context/welcome.html`));
    console.log(`  ${docs.length} documents across ${new Set(docs.map((d) => d.id.split("/")[0])).size} folders`);

    // Don't open the sandbox copy — it is deleted the moment the run ends.
    if (opts.open !== false && !isDryRun()) {
      openInBrowser(welcomePath);
      console.log(`  ${chalk.dim("Opened in browser")}`);
    }
  });

// ─── ctx login / logout ──────────────────────────────────────────────────────

/** A pasted key: piped stdin is read to EOF; on a terminal it is one hidden line, done at Enter. */
async function readStdin(): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    // A key is ~70 bytes; refuse a runaway pipe instead of buffering all of it.
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stdin) {
      size += (chunk as Buffer).length;
      if (size > 4096) throw new Error("Too much input on stdin — pipe in just the key (cnst_…).");
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString("utf-8");
  }
  process.stderr.write(chalk.dim("Paste the key and press Enter — it stays hidden. Ctrl-C to cancel.\n> "));
  return new Promise((resolve, reject) => {
    let key = "";
    const finish = () => {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onError);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
    };
    const onData = (s: string) => {
      for (const ch of s) {
        if (ch === "\u0003") {
          finish();
          console.error(chalk.yellow("Cancelled — nothing was saved."));
          process.exit(130);
        } else if (ch === "\r" || ch === "\n") {
          if (key.trim()) {
            finish();
            resolve(key);
            return;
          }
          process.stderr.write(chalk.dim("\nNothing pasted yet — paste the key and press Enter, or Ctrl-C to cancel.\n> "));
        } else if (ch === "\u007f" || ch === "\b") {
          key = key.slice(0, -1);
        } else {
          key += ch;
        }
      }
    };
    // A terminal that closes or errors mid-prompt must not leave login hanging.
    const onError = (err: Error) => {
      finish();
      reject(err);
    };
    const onEnd = () => onError(new Error("Input closed before a key was pasted."));
    stdin.setEncoding("utf-8");
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
    stdin.once("end", onEnd);
    stdin.once("error", onError);
  });
}

program
  .command("login [server]")
  .description("Sign in to a ContextNest server once; push and remote --vault aliases reuse the saved key")
  .option("--key-stdin", "Read an existing API key (cnst_…) from stdin instead of the browser flow")
  .option("--nest <id>", "Save the key for this one nest only (with --key-stdin); it wins over the server-wide key")
  .option("--label <text>", "Label for this credential (default: your account email)")
  .option("--account <name>", "Save the key under a named account, to sign in to the same server as someone else too")
  .option("--list", "Show the servers and nests you're logged into (never prints keys)")
  .option("--json", "With --list: print the servers (URL, account, which vault aliases use each) as JSON, without opening the key store")
  .option("--as <alias>", "Register the server (all its nests), or the --nest, under this alias (default: derived from the host)")
  .option("--no-register", "Only save the key; don't add the server to your vaults")
  .option("--set-default", "With --as: make that alias the default vault")
  .action(async (
    server: string | undefined,
    opts: {
      keyStdin?: boolean;
      nest?: string;
      label?: string;
      account?: string;
      list?: boolean;
      json?: boolean;
      as?: string;
      register?: boolean;
      setDefault?: boolean;
    },
  ) => {
    try {
      if (opts.json && !opts.list) throw new Error("--json goes with --list.");
      if (opts.list && opts.json) {
        // From the plain logins file: fast, and no key can appear in it.
        const remotes = readRegistry().remotes;
        const all = await loggedInServers();
        const wanted = server ? all.filter((l) => l.url === normalizeServerUrl(server as string)) : all;
        console.log(
          JSON.stringify(
            wanted.map((l) => ({ url: l.url, account: l.account ?? null, usedBy: aliasesFor(remotes, l) })),
            null,
            2,
          ),
        );
        return;
      }
      if (opts.list) {
        const map = await loadServerMap();
        const all = Object.keys(map.servers);
        // Every account's keys for the server.
        const listFor = server;
        const registryRemotes = readRegistry().remotes;
        const keys = (listFor
          ? all.filter((k) => keysUnderServer(map, listFor, splitAccountKey(k).account).includes(k))
          : all
        ).sort();
        if (keys.length === 0) {
          console.log(chalk.yellow(server ? `No saved key for ${normalizeServerUrl(server)}.` : "Not logged in to any server."));
          return;
        }
        for (const key of keys) {
          const cred = map.servers[key];
          const scope = isNestScope(key) ? chalk.dim("  (this nest only)") : map.default === key ? chalk.dim("  (default)") : "";
          const { scope: keyUrl, account: keyAccount } = splitAccountKey(key);
          const usedBy = isNestScope(key) ? [] : aliasesFor(registryRemotes, { url: keyUrl, account: keyAccount });
          const used = usedBy.length ? chalk.dim(`  used by: ${usedBy.join(", ")}`) : "";
          console.log(`${key}${scope}${used}`);
          const meta = [cred.label, cred.updatedAt && `saved ${cred.updatedAt.slice(0, 10)}`].filter(Boolean).join(" · ");
          if (meta) console.log(chalk.dim(`  ${meta}`));
        }
        return;
      }
      if (!server) throw new Error("Name the <server> to log in to, or pass --list.");
      let signedInByAlias = false;
      // A registered alias stands for its server (and account): `ctx login promptowl` signs in again.
      const ofAlias = loginTargetOfAlias(server, readRegistry().remotes);
      if (ofAlias) {
        server = ofAlias.server;
        opts.account ??= ofAlias.account;
        opts.nest ??= ofAlias.nest;
        opts.register = false; // it is registered already
        signedInByAlias = true;
      }
      assertSafeEndpoint(server, "<server>");
      if (opts.nest && !opts.keyStdin) {
        throw new Error(
          "Browser login signs in to the whole server. To save a key for one nest, paste it:\n" +
            `  ctx login ${server} --nest ${opts.nest} --key-stdin`,
        );
      }
      const serverUrl = normalizeServerUrl(server);
      const url = opts.nest ? nestScopeUrl(serverUrl, opts.nest) : serverUrl;
      accountKey(url, opts.account); // a bad --account fails before signing in
      const accountNote = opts.account ? ` (account "${opts.account}")` : "";
      const accountFlag = opts.account ? ` --account ${opts.account}` : "";
      if (opts.setDefault && !opts.as) throw new Error("--set-default goes with --as <alias>.");
      if (opts.as && opts.register === false) throw new Error("--as names the vault to register; drop --no-register, or drop --as.");
      // Check the alias before signing in, not after a key has been minted.
      if (opts.as) {
        const reg = readRegistry();
        if (reg.vaults[opts.as] || (reg.remotes?.[opts.as] && !isForce())) {
          throw new Error(`"${opts.as}" is already a registered vault — pick another alias, or pass --force to replace a remote.`);
        }
      }
      // Registered with no auth, so the alias borrows the key — the key never enters the registry.
      // Confirmed before signing in, so declining never leaves a saved key without its alias.
      const aliasSpec: RemoteNestSpec = {
        transport: "http",
        url: `${url}/mcp`,
        ...(opts.account ? { account: opts.account } : {}),
        scope: opts.nest ? "nest" : "server",
      };
      if (opts.as) {
        await confirmOrExit(`Register remote "${opts.as}" → ${describeRemoteEndpoint(aliasSpec)} in ${registryPathForLog()}?`);
      }
      // Fail on an unusable store now, before the server mints a key.
      await assertServerMapWritable();
      let token: string | undefined;
      let label = opts.label;
      let mintedLabel: string | undefined;
      if (!opts.keyStdin) {
        // The name the server shows for this key (what you'd revoke). Asked on a
        // terminal only; Enter keeps the default, and scripts always get it.
        // Capped: a long machine name (CI runners, corporate laptops) must not make the default invalid.
        const defaultName = `ctx CLI (${hostname().slice(0, 60 - "ctx CLI ()".length)})`;
        let keyName = defaultName;
        while (process.stdin.isTTY) {
          keyName = await promptText("Name for the API key this login creates", defaultName);
          if (keyName.length <= 60) break;
          console.log(chalk.yellow("  Key names can be at most 60 characters."));
        }
        try {
          const res = await deviceLogin(url, {
            deviceName: keyName,
            prompt: (verificationUrl, userCode) => {
              console.log(`\n  Approve the login in your browser:\n    ${chalk.cyan(verificationUrl)}`);
              if (userCode) console.log(`  Code: ${chalk.bold(userCode)}`);
              openUrlInBrowser(verificationUrl);
              console.log(chalk.dim("\n  Waiting for approval… (Ctrl-C to cancel)"));
            },
          });
          token = res.token;
          mintedLabel = res.keyLabel;
          label ??= res.email ? `${res.email} · key "${res.keyLabel}"` : `key "${res.keyLabel}"`;
        } catch (err) {
          // No browser login on this server: on a terminal, take a pasted key instead.
          if (!(err instanceof NoBrowserLoginError && process.stdin.isTTY)) throw err;
          console.log(chalk.yellow(`${err.message.split("\n")[0]} Create a key in its web UI (Connect) and paste it.`));
        }
      }
      token ??= parsePastedKey(await readStdin());
      // The OS keyring can take a second or two (Windows starts PowerShell).
      console.log(chalk.dim("  Saving the key to the secure store…"));
      let map: ServerMap;
      let where: string;
      try {
        map = upsertServer(
          await loadServerMap(),
          url,
          { token, ...(label ? { label } : {}), updatedAt: new Date().toISOString() },
          opts.account,
        );
        where = await saveServerMap(map);
      } catch (err) {
        if (!mintedLabel) throw err;
        throw new Error(
          `${(err as Error).message}\n  The server already created key "${mintedLabel}" — revoke it in its web UI.`,
        );
      }
      console.log(
        chalk.green(`\nLogged in to ${url}${accountNote}${label ? ` (${label})` : ""}.`) +
          (opts.nest ? chalk.dim("  (this nest only)") : map.default === url ? chalk.dim("  (default)") : ""),
      );
      console.log(chalk.dim(`  Key saved to ${where}.`));
      if (opts.as) {
        let reg: ReturnType<typeof addRemote>;
        try {
          reg = addRemote(opts.as, aliasSpec, { setDefault: opts.setDefault, force: isForce() });
        } catch (err) {
          throw new Error(
            `${(err as Error).message}\n  The key is saved; register it with: ctx vault add ${opts.as} --url ${aliasSpec.url}${accountFlag}`,
          );
        }
        console.log(
          chalk.green(`Registered remote "${chalk.bold(opts.as)}"${reg.default === opts.as ? " (default)" : ""} → ${aliasSpec.url}`),
        );
        console.log(
          chalk.dim(
            opts.nest
              ? `  Next: ctx --vault ${opts.as} list`
              : `  Next: ctx vault list   (each nest shows as ${opts.as}/<nest>; use --vault ${opts.as}/<nest> for one)`,
          ),
        );
        return;
      }
      // Server-wide login with no --as: register the server so every nest is usable now.
      // The alias carries no key (it borrows the saved one) and never takes the default vault.
      if (!opts.nest && opts.register !== false) {
        const reg = readRegistry();
        // A server-level remote only: one nest of this server registered earlier does not stand for it.
        const already = Object.entries(reg.remotes ?? {}).find(([, r]) =>
          coversServer(r, { url: serverUrl, account: opts.account }),
        );
        if (already) {
          console.log(chalk.dim(`  "${already[0]}" already points at this server: ctx vault list`));
          return;
        }
        const alias = deriveServerAlias(serverUrl, (a) => Boolean(reg.vaults[a] || reg.remotes?.[a]));
        const spec: RemoteNestSpec = { ...aliasSpec, scope: "server" } as RemoteNestSpec;
        try {
          addRemote(alias, spec);
        } catch (err) {
          throw new Error(
            `${(err as Error).message}\n  The key is saved; register it with: ctx vault add ${alias} --url ${aliasSpec.url}${accountFlag}`,
          );
        }
        const added = readRegistry();
        const isDefault = added.default === alias; // the registry's rule: the first entry becomes the default
        console.log(chalk.green(`Registered "${chalk.bold(alias)}"${isDefault ? " (default)" : ""} → ${aliasSpec.url}`));
        console.log(chalk.dim(`  The key stays in the secure store; config.yaml holds none.`));
        console.log(chalk.dim(`  Your nests: ctx vault list   (each shows as ${alias}/<nest>)`));
        console.log(
          chalk.dim(
            isDefault
              ? `  Use one:    ctx --vault ${alias}/<nest> list   (without --vault, ctx reads across all of them)`
              : `  Use one:    ctx --vault ${alias}/<nest> list   (without --vault, ctx still uses your default vault)`,
          ),
        );
        console.log(chalk.dim(`  Undo:       ctx vault remove ${alias}`));
        return;
      }
      if (signedInByAlias && !opts.nest) return; // already registered: nothing more to set up
      // A nest-scoped key reaches only its own nest, directly or as <alias>/<nest> behind a server alias.
      const next = opts.nest
        ? [
            `This nest:  ctx vault add <alias> --url ${url}/mcp${accountFlag}`,
            `            or, with a server alias, --vault <alias>/<nest>`,
          ]
        : [
            `All nests:  ctx vault add <alias> --url ${serverUrl}/mcp${accountFlag}`,
            `            then \`ctx vault list\` shows each one as <alias>/<nest>; use --vault <alias>/<nest> for one`,
            `One nest:   ctx vault add <alias> --url ${serverUrl}/nests/<id>/mcp${accountFlag}`,
          ];
      console.log(chalk.dim(`\n  Next — connect with this key (no --bearer-env needed):`));
      for (const line of next) console.log(chalk.dim(`    ${line}`));
    } catch (err) {
      console.error(chalk.red((err as Error).message));
      process.exit(1);
    }
  });

program
  .command("logout [server]")
  .description(
    "Forget keys saved by `ctx login` for a server URL or a remote alias, including that server's nest-scoped keys (they stay valid on the server — revoke them in the web UI)",
  )
  .option("--nest <id>", "Forget only the key saved for this nest")
  .option("--account <name>", "Forget the keys of this named account (default: the unnamed one)")
  .option("--all", "Forget every saved server key")
  .action(async (server: string | undefined, opts: { nest?: string; account?: string; all?: boolean }) => {
    try {
      let account = opts.account;
      if (opts.all) {
        if (server || opts.nest || account) {
          throw new Error("--all forgets every server; drop the <server> / --nest / --account.");
        }
        // Don't parse first: --all is the way out of a corrupt or newer-format map.
        let forgotten: [string, ServerCredential][] = [];
        try {
          forgotten = Object.entries((await loadServerMap()).servers);
        } catch {
          /* unreadable — wipe it anyway */
        }
        await saveServerMap(emptyServerMap());
        if (forgotten.length === 0) {
          console.log(chalk.yellow("No saved server keys."));
          return;
        }
        for (const [url, cred] of forgotten) printLoggedOut(url, cred);
        return;
      }
      if (!server) throw new Error("Name the <server> or remote alias to log out of, or pass --all.");
      let map = await loadServerMap();
      if (!/^https?:\/\//i.test(server)) {
        // A remote alias: forget the saved key it signs in with (and, if server-wide, that server's nest keys).
        const spec = readRegistry().remotes?.[server];
        if (spec?.transport !== "http") throw new Error(`"${server}" is neither a server URL nor a registered HTTP remote alias.`);
        account ??= spec.account;
        const key = keyForEndpoint(map, spec.url, account);
        // A server alias with only nest keys saved signs in with those: forget them all.
        const onlyNestKeys = !key && tokensForServerEndpoint(map, spec.url, account).length > 0;
        if (!key && !onlyNestKeys) {
          console.log(chalk.yellow(`No saved key is used by "${server}" (${spec.url}).`));
          return;
        }
        if (key) ({ scope: server, account } = splitAccountKey(key));
        else server = normalizeServerUrl(spec.url).slice(0, -"/mcp".length);
      }
      const wanted = accountKey(opts.nest ? nestScopeUrl(server, opts.nest) : normalizeServerUrl(server), account);
      const targets = opts.nest ? [wanted].filter((k) => map.servers[k]) : keysUnderServer(map, server, account);
      if (targets.length === 0) {
        console.log(chalk.yellow(`No saved key for ${wanted}.`));
        return;
      }
      const forgotten = targets.map((k) => [k, map.servers[k]] as const);
      for (const k of targets) map = removeServer(map, k);
      await saveServerMap(map);
      for (const [url, cred] of forgotten) printLoggedOut(url, cred);
      // The registry entry stays: say so, or the user keeps a vault that can only answer "key rejected".
      if (!opts.nest) {
        const left = aliasesFor(readRegistry().remotes, { url: normalizeServerUrl(server), account });
        for (const alias of left) {
          console.log(chalk.dim(`  Vault "${alias}" is still registered (it will report a missing key). Remove it: ctx vault remove ${alias}`));
        }
      }
    } catch (err) {
      console.error(chalk.red((err as Error).message));
      process.exit(1);
    }
  });

function printLoggedOut(url: string, cred: ServerCredential): void {
  console.log(chalk.green(`Logged out of ${url}.`));
  console.log(chalk.dim(`  The key still works until you revoke it in the server's web UI${cred.label ? ` — ${cred.label}` : ""}.`));
}

// ─── ctx push ────────────────────────────────────────────────────────────────

/** Print the terminal result of a gated push. Success stays on stdout. */
function reportPushOutcome(outcome: TerminalOutcome): void {
  switch (outcome.kind) {
    case "applied": {
      const n = outcome.result.applied_node_count ?? outcome.result.doc_count ?? 0;
      console.log(chalk.green(`Pushed ${n} document${n !== 1 ? "s" : ""}`));
      const notCreated = (outcome.result.doc_count ?? n) - n;
      if (notCreated > 0) console.log(chalk.yellow(`  ${notCreated} not created (already existed or failed — check the nest)`));
      if (outcome.result.decided_by) console.log(chalk.dim(`  confirmed by ${outcome.result.decided_by}`));
      return;
    }
    case "rejected":
      console.error(
        chalk.red(
          `Push rejected${outcome.result.decided_by ? ` by ${outcome.result.decided_by}` : ""} — nothing was applied.`,
        ),
      );
      return;
    case "expired":
      console.error(chalk.red("Push expired before it was confirmed — nothing was applied."));
      return;
    case "timeout":
      console.error(
        chalk.yellow("Timed out waiting for confirmation. The push is still pending — confirm it in the UI."),
      );
      return;
  }
}

program
  .command("push")
  .description("Push the local vault to a hosted ContextNest server")
  .requiredOption("--server <url>", "Hosted engine URL (https://…, or a localhost address)")
  .requiredOption("--nest <id>", "Target nest ID")
  .option("--key <apiKey>", "API key (cnst_…). Prefer `ctx login` or the CONTEXTNEST_API_KEY env var — argv is visible to other processes")
  .option("--include-drafts", "Include draft documents (default: published only)", false)
  .option(
    "--no-wait",
    "For a nest that gates pushes: submit, print the confirmation URL, and exit without waiting for the decision",
  )
  .option(
    "--timeout <sec>",
    "Max seconds to wait for a gated push to be confirmed (default: the server's window, else 15m)",
    (v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) {
        console.error(chalk.red("--timeout must be a positive number of seconds."));
        process.exit(1);
      }
      return n;
    },
  )
  .action(async (opts) => {
    // A key on the command line is readable by anyone who can list processes,
    // and lands in shell history. Accept it, but let the env var take over.
    // Refuse to put documents and a bearer token on the wire in the clear —
    // checked first, so a refused URL never touches the keyring.
    assertSafeEndpoint(opts.server, "--server");
    let apiKey: string | null;
    try {
      apiKey = await resolvePushKey(opts.key, process.env, () => savedTokenFor(nestScopeUrl(opts.server, opts.nest), { fresh: true }));
    } catch (err) {
      console.error(chalk.red((err as Error).message));
      process.exit(1);
    }
    if (!apiKey) {
      console.error(
        chalk.red("Missing API key — run `ctx login <server>` once, pass --key, or set CONTEXTNEST_API_KEY."),
      );
      process.exit(1);
    }

    const storage = getStorage();
    const docs = await storage.discoverDocuments();

    // A forgotten stub (§6.3) never leaves the vault as a document: it carries
    // no content, and pushing it would re-create the node remotely as a draft.
    const filtered = (
      opts.includeDrafts
        ? docs
        : docs.filter((d) => d.frontmatter.status === "published" || d.frontmatter.status === undefined)
    ).filter((d) => d.frontmatter.status !== "forgotten");

    if (filtered.length === 0) {
      console.log(chalk.yellow("No documents to push. Use --include-drafts to include draft documents."));
      return;
    }

    // Read CONTEXT.md
    const contextMd = await storage.readContextMd();

    // Build payload. Folder rides alongside title/content the same way
    // `remoteAdd` sends it: the id itself is never sent (the receiving nest
    // mints its own from the title), so without `folder` every document
    // lands flat at the nest root regardless of where it lived locally.
    const documents = filtered.map((doc) => {
      const folder = folderFromId(doc.id);
      return {
        title: doc.frontmatter.title || doc.id,
        content: doc.body || "",
        type: doc.frontmatter.type || "document",
        tags: (doc.frontmatter.tags || []).map((t: string) => (t.startsWith("#") ? t : `#${t}`)),
        ...(folder ? { folder } : {}),
        // An agent or skill keeps its construct keys on the hosted copy (PO-2043).
        ...constructFields(doc.frontmatter, (key, reason) =>
          console.error(chalk.yellow(`  ${doc.id}: ${key} was left out (${reason})`)),
        ),
      };
    });

    const serverUrl = opts.server.replace(/\/$/, "");
    const url = `${serverUrl}/nests/${opts.nest}/publish`;

    // Egress is the one action here that can't be undone by deleting a file,
    // so show what leaves the machine before it leaves.
    // stderr, like the action log: this is disclosure about the run, not the
    // command's result, and stdout has to stay clean for redirection.
    for (const doc of filtered) console.error(chalk.dim(`  ${doc.id}`));
    await confirmOrExit(
      `Send the ${documents.length} document(s) above${contextMd ? " and CONTEXT.md" : ""} to ${serverUrl}?`,
      { destructive: true },
    );

    if (isDryRun()) {
      console.error(chalk.bold.cyan("Dry run — nothing was sent."));
      return;
    }

    console.log(chalk.dim(`Pushing ${documents.length} documents to ${serverUrl}...`));

    const body: Record<string, unknown> = { documents };
    if (contextMd) body.context_md = contextMd;

    try {
      const res = await fetch(url, {
        ...NO_REDIRECT,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
      });
      // A validated https:// server that answers 3xx would otherwise resend
      // every document body to an unvalidated destination.
      assertNotRedirected(res, "--server");

      if (!res.ok && res.status !== 202) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        console.error(chalk.red(`Push failed (${res.status}): ${err.error || res.statusText}`));
        if (res.status === 401 && !opts.key && !process.env.CONTEXTNEST_API_KEY) {
          console.error(chalk.dim("  The key saved by `ctx login` was rejected — check `ctx login --list`, then log in again."));
        }
        process.exit(1);
      }

      const payload = await res.json().catch(() => null);

      // A gated nest does not apply the push; it parks it for a human to
      // confirm in the UI and answers 202. Treating that as success (any 2xx
      // used to print "Pushed N") would misreport a push that never landed.
      const pending = asPendingConfirmation(res.status, payload);
      if (pending) {
        console.log(chalk.yellow(pending.message || "This nest requires confirmation before the push is applied."));
        // confirm_url is the reviewer's API endpoint, not a page; send the
        // person to the nest view, which shows the held write to confirm.
        console.log(chalk.cyan(`Confirm in the UI: ${serverUrl}/nest/${encodeURIComponent(opts.nest)}`));

        // --no-wait → commander sets opts.wait = false.
        if (opts.wait === false) {
          console.error(chalk.dim("Submitted. Not waiting for the decision (--no-wait)."));
          return; // exit 0: the submission itself succeeded
        }

        const timeoutMs = resolveTimeoutMs(opts.timeout as number | undefined, pending.expires_at);
        console.error(chalk.dim("Waiting for confirmation… (Ctrl-C to stop; the push stays pending)"));

        let printedProgress = false;
        const outcome = await pollUntilDecided({
          serverUrl,
          pollUrl: pending.poll_url,
          apiKey,
          timeoutMs,
          onPending: () => {
            printedProgress = true;
            process.stderr.write(chalk.dim("."));
          },
        });
        if (printedProgress) process.stderr.write("\n");
        reportPushOutcome(outcome);
        process.exit(exitCodeFor(outcome));
      }

      if (res.status === 202) {
        // 202, but not the pending-confirmation envelope we understand — do not
        // claim success for a response whose meaning we can't read.
        console.error(chalk.red("Push returned 202 with an unrecognized body — treating as not applied."));
        process.exit(1);
      }

      const data = (payload ?? {}) as {
        published: number;
        context_md_updated: boolean;
        node_ids: string[];
        skipped?: string[];
        failed?: Array<{ title: string; error: string }>;
      };
      console.log(chalk.green(`Pushed ${data.published} document${data.published !== 1 ? "s" : ""}`));
      if (data.context_md_updated) console.log(chalk.green("  CONTEXT.md updated"));
      for (const id of data.node_ids) {
        console.log(chalk.dim(`  + ${id}`));
      }
      // The server never overwrites an existing document, and a bad row fails
      // alone; both must show, and a failure must not exit 0.
      for (const title of data.skipped ?? []) console.log(chalk.dim(`  = ${title} (already exists, not overwritten)`));
      for (const f of data.failed ?? []) console.error(chalk.red(`  x ${f.title}: ${f.error}`));
      if (data.failed?.length) process.exit(1);
    } catch (err: any) {
      console.error(chalk.red(`Push failed: ${err.message}`));
      process.exit(1);
    }
  });

// ─── ctx drift ─────────────────────────────────────────────────────────────────
// Out-of-band edit cleanup workflow (bridge-function-spec Story 3.1 / 3.2 / 3.3,
// hootie-inbox-spec §4.1 / §4.2). Detect drift → stage as suggestion → Czar
// approve / reject. Canonical document and hash chain are never mutated by
// detection or staging; only approve_suggestion bumps the chain.

const drift = program
  .command("drift")
  .description("Manage out-of-band edits (drift) via the suggestion workflow");

drift
  .command("scan")
  .description("Scan vault for body drift (live file bytes != stored checksum)")
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    const storage = getStorage();
    const report = await storage.verifyVaultIntegrity();
    const driftErrors = report.errors.filter((e) => e.type === "body_drift");

    if (opts.json) {
      console.log(JSON.stringify({ valid: report.valid, drifted: driftErrors }, null, 2));
      if (driftErrors.length > 0) process.exit(1);
      return;
    }

    if (driftErrors.length === 0) {
      console.log(chalk.green("No drift detected."));
      return;
    }

    console.log(chalk.yellow(`${driftErrors.length} drifted document(s):\n`));
    for (const err of driftErrors) {
      console.log(`  ${chalk.red("✗")} ${err.document}`);
      console.log(`      expected: ${chalk.dim(err.expected)}`);
      console.log(`      actual:   ${chalk.dim(err.actual)}`);
    }
    console.log(
      chalk.dim(
        `\nResolve with:\n  ctx drift stage <path>\n  ctx drift list <path>\n  ctx drift approve <path> <suggestion-id>\n  ctx drift reject  <path> <suggestion-id> --reason "..."`,
      ),
    );
    process.exit(1);
  });

drift
  .command("stage <path>")
  .description("Stage a drifted document as a suggestion under _suggestions/")
  .option("-a, --actor <actor>", "Actor identity recorded in suggestion meta", "cli-user")
  .option("-n, --note <note>", "Optional note explaining the drift")
  .option("--json", "Output as JSON")
  .action(async (path: string, opts) => {
    const storage = getStorage();
    const id = normalizeDocumentId(path);
    const node = await storage.readDocument(id);
    const history = await storage.readHistory(id);
    if (!history || history.versions.length === 0) {
      console.error(chalk.red(`No version history for "${id}" — nothing to compare against`));
      process.exit(1);
    }
    const latest = history.versions[history.versions.length - 1];
    const approvedRaw = await new VersionManager(storage).reconstructVersion(id, latest.version);

    const zone = node.frontmatter.zone;
    const docTier: GovernanceTier = node.frontmatter.governance ?? "standard";

    await confirmOrExit(`Stage the drifted bytes of ${id} as a suggestion under _suggestions/?`);

    const result = await stageSuggestion({
      storage,
      documentId: id,
      approvedRawContent: approvedRaw,
      proposedRawContent: node.rawContent,
      source: "out-of-band-edit",
      actor: opts.actor,
      zone,
      docTier,
      note: opts.note,
    });

    if (opts.json) {
      console.log(JSON.stringify(result.meta, null, 2));
      return;
    }
    console.log(chalk.green(`Staged suggestion ${chalk.bold(result.meta.suggestion_id)}`));
    console.log(`  document:      ${id}`);
    console.log(`  doc_tier:      ${result.meta.doc_tier}`);
    console.log(`  source:        ${result.meta.source}`);
    console.log(`  target_hash:   ${chalk.dim(result.meta.target_hash)}`);
    console.log(`  proposed_hash: ${chalk.dim(result.meta.proposed_hash)}`);
    console.log(`  patch:         ${chalk.dim(result.patchPath)}`);
    console.log(
      chalk.dim(
        `\nNext:\n  ctx drift approve ${id} ${result.meta.suggestion_id}\n  ctx drift reject  ${id} ${result.meta.suggestion_id} --reason "..."`,
      ),
    );
  });

drift
  .command("list <path>")
  .description("List staged suggestions for a document")
  .option("--json", "Output as JSON")
  .action(async (path: string, opts) => {
    const storage = getStorage();
    const id = normalizeDocumentId(path);
    const metas = await listSuggestions(storage, id);

    if (opts.json) {
      console.log(JSON.stringify({ document_id: id, count: metas.length, suggestions: metas }, null, 2));
      return;
    }
    if (metas.length === 0) {
      console.log(chalk.dim(`No staged suggestions for ${id}`));
      return;
    }
    console.log(chalk.bold(`${metas.length} suggestion(s) for ${id}:\n`));
    for (const m of metas) {
      console.log(`  ${chalk.cyan(m.suggestion_id)}`);
      console.log(`    source:        ${m.source}`);
      console.log(`    doc_tier:      ${m.doc_tier}`);
      console.log(`    actor:         ${m.actor}`);
      console.log(`    detected_at:   ${m.detected_at}`);
      console.log(`    target_hash:   ${chalk.dim(m.target_hash)}`);
      console.log(`    proposed_hash: ${chalk.dim(m.proposed_hash)}`);
      if (m.note) console.log(`    note:          ${m.note}`);
      console.log();
    }
  });

drift
  .command("approve <path> <suggestionId>")
  .description("Approve a staged suggestion: bumps version, writes new canonical bytes, archives")
  .option("-a, --actor <actor>", "Actor identity recorded as approver", "cli-user")
  .option("-c, --comment <comment>", "Optional approval comment recorded in chain event")
  .option("--json", "Output as JSON")
  .action(async (path: string, suggestionId: string, opts) => {
    const storage = getStorage();
    const id = normalizeDocumentId(path);
    const node = await storage.readDocument(id);
    const zone = node.frontmatter.zone ?? "default";

    await confirmOrExit(
      `Approve ${suggestionId}? This rewrites the canonical bytes of ${id}, bumps its version and extends the hash chain.`,
      { destructive: true },
    );

    const result = await approveSuggestion({
      storage,
      rbac: permissiveRbac,
      documentId: id,
      actor: opts.actor,
      zone,
      suggestionId,
      comment: opts.comment,
    });

    // Under the vault lock, as every other index update: approveSuggestion has
    // released its own, and an overlapping update would lose a manifest entry.
    await withVaultLock(storage.root, () => storage.regenerateIndex({ changedIds: [id] }));

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(chalk.green(`Approved ${chalk.bold(suggestionId)}`));
    console.log(`  document:    ${id}`);
    console.log(`  new version: v${result.versionEntry.version}`);
    console.log(`  chain_hash:  ${chalk.dim(result.versionEntry.chain_hash)}`);
    console.log(`  event:       ${result.chainEvent.event_type}`);
    console.log(`  archived_at: ${chalk.dim(result.archivedAt)}`);
  });

drift
  .command("reject <path> <suggestionId>")
  .description("Reject a staged suggestion: archives without merge, emits chain event")
  .requiredOption("-r, --reason <reason>", "Rejection reason (required for audit)")
  .option("-a, --actor <actor>", "Actor identity recorded as rejector", "cli-user")
  .option("--json", "Output as JSON")
  .action(async (path: string, suggestionId: string, opts) => {
    const storage = getStorage();
    const id = normalizeDocumentId(path);
    const node = await storage.readDocument(id);
    const zone = node.frontmatter.zone ?? "default";

    await confirmOrExit(`Reject ${suggestionId} for ${id}? The suggestion is archived without merging.`);

    const result = await rejectSuggestion({
      storage,
      rbac: permissiveRbac,
      documentId: id,
      actor: opts.actor,
      zone,
      suggestionId,
      reason: opts.reason,
    });

    if (opts.json) {
      console.log(JSON.stringify({ ...result, rejection_reason: opts.reason }, null, 2));
      return;
    }
    console.log(chalk.yellow(`Rejected ${chalk.bold(suggestionId)}`));
    console.log(`  document:    ${id}`);
    console.log(`  reason:      ${opts.reason}`);
    console.log(`  event:       ${result.chainEvent.event_type}`);
    console.log(`  archived_at: ${chalk.dim(result.archivedAt)}`);
    console.log(
      chalk.dim(
        `\nNote: canonical file on disk still has the drifted bytes. To restore the last approved version, run:\n  ctx reconstruct ${id} <last-version> > ${id}.md`,
      ),
    );
  });

// ─── ctx config / ctx review — the human review gate (engine review.ts) ─────

/**
 * The review gate is a local vault's setting: a hosted nest governs its own
 * writes, so `ctx config` / `ctx review` refuse a `<server>/<nest>` alias
 * rather than silently acting on whatever local vault the cwd resolves to.
 */
function localGateStorage(command: string): NestStorage {
  if (remoteTarget(selectedVaultAlias)) {
    throw new ContextNestError(`ctx ${command} works against a local vault only.`, "NOT_IMPLEMENTED");
  }
  return getStorage();
}

const configCmd = program.command("config").description("Vault settings in .context/config.yaml");

configCmd
  .command("get <key>")
  .description("Print a setting (supported: review). `unset` = a vault from before the gate, which publishes.")
  .action(async (key: string) => {
    if (key !== "review") {
      console.error(chalk.red(`Unknown setting "${key}". Supported: review`));
      process.exit(1);
    }
    console.log((await readReviewMode(localGateStorage("config"))) ?? "unset");
  });

configCmd
  .command("set <key> <value>")
  .description("Change a setting: `ctx config set review on|off` (on holds add/update writes for approval)")
  .action(async (key: string, value: string) => {
    const mode = value.trim().toLowerCase();
    if (key !== "review" || (mode !== "on" && mode !== "off")) {
      console.error(chalk.red("Usage: ctx config set review on|off"));
      process.exit(1);
    }
    await setReviewMode(localGateStorage("config"), mode as "on" | "off");
    console.log(chalk.green(`review: ${mode}`));
  });

const reviewCmd = program.command("review").description("List, approve or reject writes held for review");

reviewCmd
  .command("list", { isDefault: true })
  .description("List what is waiting: new documents (pending_review) and held edits to published ones")
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    const items = await listPendingReview(localGateStorage("review"));
    if (opts.json) {
      console.log(JSON.stringify(items, null, 2));
      return;
    }
    if (items.length === 0) {
      console.log("Nothing is waiting for review.");
      return;
    }
    for (const item of items) {
      console.log(`  ${item.kind === "edit" ? "edit" : "new "}  ${item.id}${item.stale ? chalk.red("  (stale)") : ""}`);
    }
    console.log(chalk.dim(`\nctx review approve <path> | ctx review reject <path> | turn off: ${REVIEW_OFF_COMMAND}`));
  });

reviewCmd
  .command("approve <path>")
  .description("Publish what is held for a document")
  .action(async (path: string) => {
    const storage = localGateStorage("review");
    const id = normalizeDocumentId(path);
    await confirmOrExit(`Publish what is held for review for ${id}?`);
    const r = await approveReview(storage, id, { actor: cliActor() });
    console.log(chalk.green(`Published ${r.id}`));
    console.log(`  Version: ${r.version}`);
    console.log(`  Checkpoint: ${r.checkpoint}`);
  });

reviewCmd
  .command("reject <path>")
  .description("Discard a held edit (archived; the published version stays), or retire a pending document")
  .action(async (path: string) => {
    const storage = localGateStorage("review");
    const id = normalizeDocumentId(path);
    await confirmOrExit(`Reject what is held for review for ${id}?`);
    const r = await rejectReview(storage, id, { actor: cliActor() });
    console.log(chalk.yellow(r.kind === "edit" ? `Discarded held edit for ${id}` : `Rejected ${id} (status: rejected)`));
  });

// ─── ctx pull ────────────────────────────────────────────────────────────────

const PULL_MARKS: Record<PullStep["action"], string> = {
  create: chalk.green("+ create  "),
  update: chalk.green("↑ update  "),
  "up-to-date": chalk.dim("= current "),
  "update-available": chalk.yellow("↑ newer   "),
  conflict: chalk.red("! conflict"),
  exists: chalk.dim("· exists  "),
};

function pullStepLine(step: PullStep): string {
  const from = step.from ? chalk.dim(` ← ${step.from}${step.upstreamVersion ? ` v${step.upstreamVersion}` : ""}`) : "";
  let tail = "";
  if (step.action === "update-available") {
    tail = chalk.yellow(` (local v${step.localVersion ?? "?"} → upstream v${step.upstreamVersion}; rerun with --update)`);
  } else if (step.note && (step.action === "conflict" || step.action === "exists")) {
    tail = chalk.dim(` — ${step.note.split(" — ").pop()}`);
  }
  return `  ${PULL_MARKS[step.action]} ${chalk.cyan(step.to)}${from}${tail}`;
}

program
  .command("pull <source>")
  .description("Pull a recipe from a remote nest into the local vault (local vault only for now — then `ctx push`)")
  .requiredOption("--recipe <id>", "Recipe to pull: the source nest's node whose slug is recipe-<id>")
  .option("--update", "Overwrite documents this recipe pulled earlier when upstream has a newer version")
  .option("--json", "Print the plan and result as JSON")
  .addHelpText(
    "after",
    `
<source> is a registered remote alias, or <server>/<nest> behind a server alias.

Every pulled document lands as a draft with derived_from pointing at its source,
so review it and \`ctx publish\` it. A later pull skips what is current, reports
newer upstream versions (apply them with --update), and never overwrites a
document or file it did not pull. --dry-run prints the plan and writes nothing.

Example:
  ctx pull promptowl/distillation-recipes --recipe org-essentials --dry-run`,
  )
  .action(async (source: string, opts: { recipe: string; update?: boolean; json?: boolean }) => {
    if (remoteTarget(selectedVaultAlias)) {
      throw new ContextNestError(
        "ctx pull writes into a local vault for now — run it against a local vault, then `ctx push` to a hosted nest.",
        "NOT_IMPLEMENTED",
      );
    }
    const target = remoteTarget(source);
    if (!target) {
      throw new ContextNestError(
        `"${source}" is a local vault — pull from a remote nest alias (\`ctx vault add\` registers one).`,
        "CONFIG_ERROR",
      );
    }

    const fetched = await remoteFetchRecipe(target, opts.recipe);
    const storage = getStorage();
    const steps = await planPull(storage, fetched, { update: opts.update });
    const pending = steps.filter((s) => s.action === "create" || s.action === "update");

    const report = (written: PullStep[]) => ({
      recipe: fetched.manifest.id,
      recipe_node: fetched.recipe.id,
      recipe_version: fetched.recipe.version,
      source: target.alias,
      namespace: fetched.namespace,
      dry_run: isDryRun(),
      steps: steps.map(({ content: _content, ...rest }) => rest),
      written: written.map((s) => s.to),
    });

    if (!opts.json) {
      console.log(
        chalk.bold(
          `Recipe ${fetched.manifest.label ?? fetched.manifest.id}` +
            `${fetched.recipe.version ? ` (v${fetched.recipe.version})` : ""} from ${target.alias}\n`,
        ),
      );
      for (const step of steps) console.log(pullStepLine(step));
      console.log("");
    }

    if (isDryRun()) {
      if (opts.json) console.log(JSON.stringify(report([]), null, 2));
      else console.log(chalk.yellow(`Dry run — ${pending.length} write(s) planned, nothing written.`));
      return;
    }

    const updates = pending.filter((s) => s.action === "update");
    if (updates.length > 0) {
      await confirmOrExit(`Overwrite ${updates.length} pulled document(s) with newer upstream versions?`, {
        destructive: true,
      });
    }
    const written = await applyPull(storage, steps);
    // After apply: a document that changed while the pull ran becomes a conflict there.
    const conflicts = steps.filter((s) => s.action === "conflict");

    if (opts.json) {
      console.log(JSON.stringify(report(written), null, 2));
      return;
    }
    console.log(chalk.green(`Wrote ${written.length} item(s).`));
    if (conflicts.length > 0) {
      console.log(chalk.red(`${conflicts.length} conflict(s) left untouched — those paths hold documents this recipe did not pull.`));
    }
    const docs = written.filter((s) => s.kind === "document" || s.kind === "skill" || s.kind === "kind");
    if (docs.length > 0) {
      console.log(chalk.dim("Pulled documents are drafts. Review them, then publish: ctx publish <path>"));
    }
    for (const skill of written.filter((s) => s.kind === "skill")) {
      console.log(chalk.dim(`Install the skill so it can't drift: ctx skill install ${skill.to} --mode loader --write`));
    }
    for (const k of written.filter((s) => s.kind === "kind")) {
      console.log(
        chalk.dim(`Kind written: ${k.to} — review and publish it, then: ctx kind apply ${fetched.manifest.id} --server <url> --nest <id>`),
      );
    }
    const files = written.filter((s) => s.kind === "file");
    for (const file of files) {
      if (file.to.endsWith(".example.yaml")) {
        console.log(chalk.dim(`Template written: ${file.to} — fill it in and rename it before syncing.`));
      }
    }
  });

// ─── ctx kind ────────────────────────────────────────────────────────────────

const kindCommand = program
  .command("kind")
  .description("Apply the server-side half of a recipe (a kind) to a hosted nest");

kindCommand
  .command("apply <kind-id>")
  .description("Apply a pulled kind to a hosted nest — prints the plan; --yes sends it")
  .requiredOption("--server <url>", "Hosted engine URL (https://…, or a localhost address)")
  .requiredOption("--nest <id>", "Target nest ID")
  .option("--key <apiKey>", "API key (cnst_…). Prefer the CONTEXTNEST_API_KEY env var — argv is visible to other processes")
  .option(
    "--steward <mapping>",
    "Map a steward placeholder to a person: @placeholder=email (repeatable)",
    (value: string, previous: string[]) => [...previous, value],
    [] as string[],
  )
  .option("--json", "Print the plan and result as JSON")
  .option("--allow-draft", "With --yes, apply a kind that is not published yet (it has not been reviewed)")
  .addHelpText(
    "after",
    `
Reads nodes/kinds/<kind-id> from the local vault (written by \`ctx pull\` when a
recipe carries a kind: section) and maps it onto the server's REST API: edge
types, edges and schedules (workflow plane), plugin configuration (plugins
plane) and steward roles. Planes the server has switched off are skipped with
a warning. Plugins are configured but never enabled, and secrets are never
sent: set them on the server. Stewards apply only once each placeholder is
mapped with --steward.

Dry run by default: nothing but GETs leaves the machine until --yes is passed.
--yes applies only a PUBLISHED kind — review and \`ctx publish\` it first, or
pass --allow-draft to apply an unreviewed one deliberately.

Example:
  ctx kind apply seam --server https://nest.example.com --nest n1 --steward @seam-owner=lead@example.com
  ctx kind apply seam --server https://nest.example.com --nest n1 --steward @seam-owner=lead@example.com --yes`,
  )
  .action(async (kindId: string, opts: { server: string; nest: string; key?: string; steward: string[]; json?: boolean; allowDraft?: boolean }, cmd: Command) => {
    // Same key resolution as `ctx push`; the URL is checked first so a
    // refused server never touches the keyring.
    assertSafeEndpoint(opts.server, "--server");
    let apiKey: string | null;
    try {
      apiKey = await resolvePushKey(opts.key, process.env, () => savedTokenFor(nestScopeUrl(opts.server, opts.nest), { fresh: true }));
    } catch (err) {
      console.error(chalk.red((err as Error).message));
      process.exit(1);
    }
    if (!apiKey) {
      console.error(
        chalk.red("Missing API key — run `ctx login <server>` once, pass --key, or set CONTEXTNEST_API_KEY."),
      );
      process.exit(1);
    }
    const stewards = parseStewardMappings(opts.steward);

    const storage = getStorage();
    const id = kindDocId(kindId);
    const node = await storage.readDocument(id).catch((err) => {
      if (err instanceof DocumentNotFoundError) {
        throw new ContextNestError(
          `No kind "${kindId}" in this vault (expected ${id}) — pull a recipe that carries a kind: section first.`,
          "DOCUMENT_NOT_FOUND",
        );
      }
      throw err;
    });
    const kind = parseKindDocument(node.body);

    const execute = cmd.optsWithGlobals().yes === true && !isDryRun();
    const draft = node.frontmatter.status !== "published";
    // Applying creates edge types and schedules and can switch governance on
    // (stewards): an unreviewed kind needs an explicit, separate yes.
    if (execute && draft && !opts.allowDraft) {
      console.error(
        chalk.red(`${id} is ${node.frontmatter.status ?? "draft"}, not published — refusing to apply an unreviewed kind.`) +
          `\n  Review and publish it (ctx publish ${id}), or pass --allow-draft to apply it anyway.`,
      );
      process.exit(1);
    }

    const target = { server: opts.server.replace(/\/$/, ""), nest: opts.nest, apiKey };
    const plan = await planKindApply(kindId, kind, target, { stewards });

    if (execute) await executeKindPlan(plan, target);
    const failed = plan.steps.filter((s) => s.result === "failed");

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            kind: kindId,
            document: id,
            status: node.frontmatter.status,
            server: target.server,
            nest: target.nest,
            dry_run: !execute,
            steps: plan.steps,
            warnings: plan.warnings,
            runner_handlers: plan.runnerHandlers,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(chalk.bold(`Kind ${kindId} → ${target.server} nest ${target.nest}\n`));
      if (draft) {
        console.log(chalk.yellow(`! ${id} is ${node.frontmatter.status}, not published — review it before applying.\n`));
      }
      for (const line of renderKindPlan(plan)) console.log(line);
      console.log("");
      const planned = plan.steps.filter((s) => s.action === "apply").length;
      if (!execute) {
        console.log(chalk.yellow(`Dry run — ${planned} request(s) planned, nothing sent. Rerun with --yes to apply.`));
      } else {
        const count = (r: KindStep["result"]) => plan.steps.filter((s) => s.result === r).length;
        const applied = count("created") + count("updated");
        const parts = [
          `${applied} applied`,
          count("exists") && `${count("exists")} already there`,
          count("skipped") && `${count("skipped")} skipped`,
          failed.length && `${failed.length} failed`,
        ].filter(Boolean);
        const summary = `${parts.join(", ")} (of ${planned} planned request(s)).`;
        if (failed.length) console.log(chalk.red(summary));
        else if (applied === 0) console.log(chalk.yellow(`Nothing applied — ${summary} See the skips and warnings above.`));
        else console.log(chalk.green(summary));
      }
    }
    // exitCode, not exit(): exit() can cut off a large --json write to a pipe.
    if (failed.length) process.exitCode = 1;
  });

// ─── ctx vault ───────────────────────────────────────────────────────────────

const vaultCmd = program
  .command("vault")
  .description("Manage the central vault registry (alias → path) and vault encryption");

vaultCmd
  .command("encrypt")
  .description("Encrypt this vault's note content at rest (AES-256-GCM); resumes an interrupted run")
  .action(async () => {
    const storage = getStorage();
    const resuming = await storage.isEncrypted();
    if (!resuming) {
      console.error(
        chalk.yellow(
          "  Back up the vault first (copy the folder). Encryption rewrites every note, keyframe and diff in place;\n" +
            "  each file is replaced atomically and an interrupted run resumes, but a backup is the only undo.\n" +
            "  Plaintext already copied elsewhere (sync history, backups, git) is NOT affected.",
        ),
      );
      await confirmOrExit(`Encrypt the vault at ${storage.root}?`, { destructive: true });
    }
    if (isDryRun()) {
      console.error(chalk.bold.cyan("Dry run — nothing was encrypted and no key was created."));
      return;
    }
    const result = await encryptVault(storage);
    await storage.regenerateIndex();
    if (result.resumed) {
      console.log(chalk.green(`  Vault already encrypted — sealed ${result.sealed} remaining plaintext file(s).`));
    } else {
      console.log(chalk.green(`  Encrypted ${result.sealed} file(s).`));
      printEncryptionEnabled(result);
    }
  });

vaultCmd
  .command("decrypt")
  .description("Decrypt this vault back to plain Markdown (needs the key or the recovery passphrase)")
  .action(async () => {
    const storage = getStorage();
    if (!(await storage.isEncrypted())) {
      console.log(chalk.dim("  This vault is not encrypted."));
      return;
    }
    await confirmOrExit(
      `Decrypt every note in ${storage.root} back to plaintext on disk and remove its encryption key?`,
      { destructive: true },
    );
    if (isDryRun()) {
      console.error(chalk.bold.cyan("Dry run — nothing was decrypted."));
      return;
    }
    const { decrypted } = await decryptVault(storage);
    await storage.regenerateIndex();
    console.log(chalk.green(`  Decrypted ${decrypted} file(s). The vault is plain Markdown again.`));
  });

vaultCmd
  .command("list")
  .description("List registered vaults (and each nest behind a server-level remote, as <alias>/<nest>)")
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    const vaults = await expandServerVaults(listVaults());
    if (opts.json) {
      console.log(JSON.stringify(vaults, null, 2));
      return;
    }
    if (vaults.length === 0) {
      console.log(
        chalk.dim(`No vaults registered. Add one with: ${chalk.yellow("ctx vault add <alias> [path]")}`),
      );
      console.log(chalk.dim(`Registry: ${registryPathForLog()}`));
      return;
    }
    console.log(chalk.bold("\nRegistered vaults:\n"));
    for (const v of vaults) {
      const marker = v.isDefault ? chalk.green(" *") : "  ";
      if (v.parent) {
        console.log(`     ${chalk.cyan(v.alias)}${v.description ? `  ${chalk.dim(v.description)}` : ""}`);
        continue;
      }
      if (v.kind === "remote") {
        const endpoint = v.url ?? [v.command, ...(v.args ?? [])].join(" ");
        const kindLabel = v.transport === "http" ? (v.scope ?? "remote") : `remote:${v.transport}`;
        console.log(`${marker} ${chalk.cyan(v.alias)}  ${chalk.magenta(`[${kindLabel}]`)}`);
        if (v.description) console.log(`     ${chalk.dim(v.description)}`);
        console.log(`     ${chalk.dim(endpoint)}`);
        continue;
      }
      const missing = v.exists ? "" : chalk.red("  [missing]");
      console.log(`${marker} ${chalk.cyan(v.alias)}${missing}`);
      if (v.description) console.log(`     ${chalk.dim(v.description)}`);
      console.log(`     ${chalk.dim(v.path)}`);
    }
    // A missing default is the one stale entry that changes behaviour for
    // every command run without --vault (resolution silently falls through to
    // cwd), so it gets its own line rather than just the [missing] marker.
    // defaultVaultStatus() is the one rule; `ctx doctor` renders the same call.
    const defaultAlias = readRegistry().default ?? null;
    const status = defaultVaultStatus(vaults, defaultAlias);
    if (status === "unregistered") {
      console.log(
        chalk.yellow(`\n  default vault "${defaultAlias}" is not registered — run ctx vault default <alias>`),
      );
    } else if (status === "missing_path") {
      console.log(chalk.yellow("\n  default vault is missing — run ctx vault prune"));
    }
    console.log(`\n  ${chalk.dim("* = default")}   ${chalk.dim("registry: " + registryPathForLog())}\n`);
  });

program
  .command("hints <state>")
  .description("Turn ctx's one-line hints on or off (e.g. 'logged in but not registered'); CONTEXTNEST_NO_HINTS=1 silences one run")
  .action((state: string) => {
    if (state !== "on" && state !== "off") {
      console.error(chalk.red('Say "ctx hints on" or "ctx hints off".'));
      process.exit(1);
    }
    if (isDryRun()) {
      console.error(chalk.bold.cyan(`Dry run — hints stay as they are.`));
      return;
    }
    setHintsEnabled(state === "on");
    console.log(state === "on" ? chalk.green("Hints on.") : chalk.yellow("Hints off. `ctx hints on` brings them back."));
  });

vaultCmd
  .command("rename <old> <new>")
  .description("Rename a vault alias (local or remote); the default pointer follows")
  .action(async (oldAlias: string, newAlias: string) => {
    try {
      await confirmOrExit(`Rename "${oldAlias}" to "${newAlias}" in ${registryPathForLog()}?`);
      const { wasDefault } = renameVault(oldAlias, newAlias);
      // Move the nest-list cache with the alias; a stale one under the old name would be picked up by a later alias.
      try {
        const cacheDir = pathMod.join(getRegistryDir(), "cache");
        fs.renameSync(pathMod.join(cacheDir, `nests-${oldAlias}.json`), pathMod.join(cacheDir, `nests-${newAlias}.json`));
      } catch {
        // no cache, or a read-only dir: it is only a cache
      }
      console.log(chalk.green(`Renamed "${oldAlias}" → "${chalk.bold(newAlias)}"${wasDefault ? " (default)" : ""}`));
      console.log(chalk.dim(`  Nests behind it now show as ${newAlias}/<nest>; update any --vault ${oldAlias}/… you use.`));
    } catch (err) {
      console.log(chalk.red((err as Error).message));
      process.exit(1);
    }
  });

vaultCmd
  .command("add <alias> [path]")
  .description("Register a vault path — or a remote nest via --url / --mcp-command — under an alias")
  .option("--description <text>", "Short label for this alias")
  .option("--set-default", "Make this the default vault")
  // No local --force: the global one (see the root command) covers it.
  .option("--url <url>", "Register a REMOTE nest at this MCP endpoint (streamable HTTP)")
  .option("--bearer-env <var>", "Env var holding the bearer token for --url (stored as a reference, never the value)")
  .option("--account <name>", "With --url: sign in with the keys `ctx login --account <name>` saved")
  .option("--server", "With --url: mark the endpoint as a server whose nests are listed as <alias>/<nest> (a /nests/<id>/mcp URL is marked a nest on its own)")
  .option("--mcp-command <cmd>", "Register a REMOTE nest served by this stdio MCP command")
  .option(
    "--mcp-arg <arg>",
    "Argument for --mcp-command (repeatable)",
    (value: string, previous: string[]) => [...previous, value],
    [] as string[],
  )
  .action(async (alias: string, path: string | undefined, opts) => {
    try {
      // Remote registration: --url (HTTP) or --mcp-command (stdio).
      if (opts.url || opts.mcpCommand) {
        if (opts.url && opts.mcpCommand) {
          console.log(chalk.red("Pass either --url or --mcp-command, not both."));
          process.exit(1);
        }
        if (path) {
          console.log(chalk.red("A remote nest takes no path argument."));
          process.exit(1);
        }
        if (opts.server && (!opts.url || scopeForEndpoint(opts.url) === "nest")) {
          console.log(chalk.red("--server goes with a server --url, not a /nests/<id>/mcp endpoint or --mcp-command."));
          process.exit(1);
        }
        if (opts.account && (!opts.url || opts.bearerEnv)) {
          console.log(chalk.red("--account goes with --url and no --bearer-env (it picks a `ctx login` account)."));
          process.exit(1);
        }
        const spec: RemoteNestSpec = opts.url
          ? {
              transport: "http",
              url: opts.url,
              ...(opts.bearerEnv ? { auth: { bearer_env: opts.bearerEnv } } : {}),
              ...(opts.account ? { account: opts.account } : {}),
              ...(scopeForEndpoint(opts.url) ? { scope: scopeForEndpoint(opts.url) } : opts.server ? { scope: "server" } : {}),
              ...(opts.description ? { description: opts.description } : {}),
            }
          : {
              transport: "stdio",
              command: opts.mcpCommand,
              ...(opts.mcpArg.length ? { args: opts.mcpArg } : {}),
              ...(opts.description ? { description: opts.description } : {}),
            };
        await confirmOrExit(
          `Register remote "${alias}" → ${describeRemoteEndpoint(spec)} in ${registryPathForLog()}?`,
        );
        const reg = addRemote(alias, spec, {
          setDefault: opts.setDefault,
          force: isForce(),
        });
        const isDefault = reg.default === alias;
        console.log(
          chalk.green(
            `Registered remote "${chalk.bold(alias)}"${isDefault ? " (default)" : ""} → ${describeRemoteEndpoint(spec)}`,
          ),
        );
        return;
      }

      // With no explicit path, "register the vault I'm in" — resolve strictly
      // from the cwd walk-up, NOT getVaultRoot() (which honors CONTEXTNEST_VAULT
      // and could register the wrong vault under this alias).
      let target: string;
      if (path) {
        target = pathMod.resolve(path);
      } else {
        const local = findLocalVault(process.cwd());
        if (!local) {
          console.log(
            chalk.red("No vault found in the current directory. Pass a path: ctx vault add <alias> <path>"),
          );
          process.exit(1);
        }
        target = pathMod.resolve(local);
      }
      // Under --dry-run the registry directory is a throwaway copy, so addVault
      // runs for real: an alias collision or a path that isn't a vault fails
      // here exactly as it would without the flag.
      await confirmOrExit(`Register "${alias}" → ${target} in ${registryPathForLog()}?`);
      const reg = addVault(alias, target, {
        description: opts.description,
        setDefault: opts.setDefault,
        force: isForce(),
      });
      const isDefault = reg.default === alias;
      console.log(
        chalk.green(`Registered "${chalk.bold(alias)}"${isDefault ? " (default)" : ""} → ${target}`),
      );
    } catch (err) {
      console.log(chalk.red((err as Error).message));
      process.exit(1);
    }
  });

vaultCmd
  .command("describe <alias> [description]")
  .description("Set the description for a registered alias (omit the text to clear it)")
  .action(async (alias: string, description: string | undefined) => {
    try {
      await confirmOrExit(`Update the description of "${alias}" in ${registryPathForLog()}?`);
      setVaultDescription(alias, description);
      console.log(
        description
          ? chalk.green(`Described "${chalk.bold(alias)}": ${description}`)
          : chalk.yellow(`Cleared the description for "${alias}"`),
      );
    } catch (err) {
      console.log(chalk.red((err as Error).message));
      process.exit(1);
    }
  });

vaultCmd
  .command("remove <alias>")
  .alias("rm")
  .description("Unregister a vault alias")
  .action(async (alias: string) => {
    try {
      await confirmOrExit(
        `Unregister "${alias}" from ${registryPathForLog()}? The vault's files are left alone.`,
        { destructive: true },
      );
      // removeVault reports wasDefault from its single read — no pre-read needed.
      const { wasDefault } = removeVault(alias);
      console.log(chalk.yellow(`Removed vault alias "${alias}"`));
      if (wasDefault) {
        // Surface the silent loss of a default so commands without --vault don't
        // mysteriously start resolving to the local/cwd vault.
        console.log(
          chalk.dim(
            "  That was the default vault — no default is set now. " +
              "Set one with `ctx vault default <alias>`.",
          ),
        );
      }
    } catch (err) {
      console.log(chalk.red((err as Error).message));
      process.exit(1);
    }
  });

vaultCmd
  .command("prune")
  .description("Unregister local aliases whose vault no longer exists on disk (remotes are left alone)")
  .action(async () => {
    try {
      // Same rule as the [missing] marker in `vault list`: the directory is
      // gone, or it is no longer a vault. Remotes never appear here.
      const stale = listVaults().filter((v) => v.kind === "local" && !v.exists);
      if (stale.length === 0) {
        console.log(chalk.green("Nothing to prune — every registered vault exists on disk."));
        return;
      }
      const noun = stale.length === 1 ? "alias" : "aliases";
      console.log(chalk.bold(`\n${stale.length} missing ${noun} in ${registryPathForLog()}:\n`));
      for (const v of stale) {
        const why = fs.existsSync(v.path ?? "") ? "no .context/config.yaml" : "directory gone";
        const marker = v.isDefault ? chalk.green(" (default)") : "";
        console.log(`  ${chalk.cyan(v.alias)}${marker}  ${chalk.dim(`${v.path} — ${why}`)}`);
      }
      console.log("");
      await confirmOrExit(
        `Remove ${stale.length === 1 ? "this alias" : `these ${stale.length} aliases`} from ${registryPathForLog()}? ` +
          "Only the registry entries go; nothing on disk is touched.",
        { destructive: true },
      );
      const { removed, defaultCleared } = pruneVaults();
      for (const r of removed) {
        console.log(chalk.yellow(`Removed vault alias "${r.alias}" → ${r.path}`));
      }
      if (defaultCleared) {
        console.log(
          chalk.dim(
            "  That was the default vault — no default is set now. " +
              "Set one with `ctx vault default <alias>`.",
          ),
        );
      }
    } catch (err) {
      console.log(chalk.red((err as Error).message));
      process.exit(1);
    }
  });

vaultCmd
  .command("default <alias>")
  .description("Set the default vault")
  .action(async (alias: string) => {
    try {
      await confirmOrExit(`Make "${alias}" the default vault in ${registryPathForLog()}?`);
      setDefaultVault(alias);
      console.log(chalk.green(`Default vault is now "${chalk.bold(alias)}"`));
    } catch (err) {
      console.log(chalk.red((err as Error).message));
      process.exit(1);
    }
  });

vaultCmd
  .command("which")
  .description("Show which vault the CLI would use right now, and why (respects --vault)")
  .option("--json", "Output as JSON ({kind, path|endpoint, source, alias?, warning?})")
  .action((opts) => {
    try {
      const resolved = resolveNest({
        vaultAlias: selectedVaultAlias,
        cwd: process.cwd(),
      });
      // which is what users run right after a NO_VAULT error, so it must not
      // report a bare cwd that every other command refuses as if it resolved.
      const refused = resolved.kind === "local" && isRefusedCwd(resolved);
      // which is the diagnostic command — always surface a stale-env advisory,
      // even when a vault resolved (unlike normal commands, which stay quiet for
      // a local resolution).
      if (resolved.warning) {
        console.error(chalk.yellow(resolved.warning));
      }
      if (opts.json) {
        // Machine-readable form for scripted callers (the plugin hooks use it
        // to find the vault in the working directory). Same fields as the text
        // output, no colour, one object.
        const out =
          resolved.kind === "remote"
            ? {
                kind: "remote",
                alias: resolved.alias,
                source: resolved.source,
                transport: resolved.remote.transport,
                endpoint: describeRemoteEndpoint(resolved.remote),
                ...(resolved.warning ? { warning: resolved.warning } : {}),
              }
            : {
                kind: "local",
                path: resolved.path,
                source: resolved.source,
                ...(refused ? { refused: true } : {}),
                ...(resolved.alias ? { alias: resolved.alias } : {}),
                ...(resolved.warning ? { warning: resolved.warning } : {}),
              };
        console.log(JSON.stringify(out, null, 2));
        return;
      }
      if (resolved.kind === "remote") {
        console.log(`${resolved.alias} ${chalk.magenta(`(remote, ${resolved.remote.transport})`)}`);
        console.log(describeRemoteEndpoint(resolved.remote));
        console.log(chalk.dim(`source: ${resolved.source} (alias: ${resolved.alias})`));
        return;
      }
      console.log(resolved.path);
      console.log(
        chalk.dim(`source: ${resolved.source}${resolved.alias ? ` (alias: ${resolved.alias})` : ""}`),
      );
      if (refused) {
        console.log(
          chalk.yellow(
            'not a vault — commands here fail with NO_VAULT. Run `ctx init` here, or pass --vault <alias>.',
          ),
        );
      }
    } catch (err) {
      console.log(chalk.red((err as Error).message));
      process.exit(1);
    }
  });

// ─── ctx doctor ────────────────────────────────────────────────────────────────

program
  .command("doctor")
  .description("Check installed versions, the vault registry and the current directory for problems")
  .option("--json", "Output the report as JSON")
  .action(async (opts) => {
    // Diagnostics never fail: every probe degrades to null/"unknown" and the
    // exit code stays 0, so a script can always read the report.
    const report = await buildDoctorReport({
      cliVersion: CLI_VERSION,
      cliPath: fileURLToPath(import.meta.url),
    });
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    const row = (label: string, value: string) => console.log(`  ${label.padEnd(14)} ${value}`);
    const sub = (value: string) => console.log(`  ${"".padEnd(14)} ${value}`);
    console.log(chalk.bold("\nctx doctor\n"));
    row("CLI", `${report.cli.version}  ${chalk.dim(report.cli.path)}`);
    row("Engine", report.engine.version);
    if (report.latest === null) {
      row("Latest npm", chalk.dim("unknown (offline, or npm unavailable)"));
    } else if (report.update_available) {
      row(
        "Latest npm",
        `${report.latest}  ${chalk.yellow("update available:")} npm i -g ${chalk.cyan("@promptowl/contextnest-cli")}`,
      );
    } else {
      row("Latest npm", `${report.latest}  ${chalk.green("up to date")}`);
    }
    const reg = report.registry;
    row("Registry", reg.path);
    if (reg.error) {
      sub(chalk.red(`unreadable: ${reg.error}`));
    } else {
      const counts = `${reg.vaults} local, ${reg.remotes} remote`;
      if (reg.missing > 0) {
        sub(
          `${counts}, ${chalk.red(`${reg.missing} missing`)} (${reg.missing_aliases.join(", ")}) — run ${chalk.cyan("ctx vault prune")}`,
        );
      } else {
        sub(`${counts}, ${chalk.green("none missing")}`);
      }
      if (reg.default === null) {
        sub(chalk.dim("default: (none)"));
      } else if (reg.default_missing) {
        // prune only drops aliases that are in the registry, so a default
        // naming no entry at all needs re-pointing instead.
        const fix = reg.missing_aliases.includes(reg.default)
          ? `run ${chalk.cyan("ctx vault prune")}`
          : `not registered — run ${chalk.cyan("ctx vault default <alias>")}`;
        sub(`default: ${reg.default} ${chalk.red("[missing]")} — ${fix}`);
      } else {
        sub(`default: ${reg.default}`);
      }
    }
    if (report.cwd.in_vault) {
      const alias = report.cwd.alias ? ` (alias: ${report.cwd.alias})` : chalk.dim(" (not registered)");
      row("Current dir", `inside vault ${report.cwd.vault_path}${alias}`);
    } else {
      row("Current dir", chalk.dim("not inside a vault"));
    }
    if (report.logins.length === 0) {
      row("Logins", chalk.dim("none (ctx login <server>)"));
    }
    const registered = readRegistry();
    const taken = new Set([...Object.keys(registered.vaults), ...Object.keys(registered.remotes ?? {})]);
    report.logins.forEach((l, i) => {
      const who = `${l.url}${l.account ? ` (account ${l.account})` : ""}`;
      const state = l.aliases.length
        ? `${chalk.green("registered")} as ${l.aliases.map((a, n) => `${a} [${l.scopes[n]}]`).join(", ")}`
        : `${chalk.yellow("not registered")} — ctx vault add ${deriveServerAlias(l.url, (a) => taken.has(a))} --url ${l.url}/mcp --server${l.account ? ` --account ${l.account}` : ""}`;
      row(i === 0 ? "Logins" : "", `${who}  ${state}`);
    });
    row(
      "Claude plugin",
      report.plugin.version
        ? `${report.plugin.version}  ${chalk.dim(report.plugin.path ?? "")}`
        : chalk.dim("not installed (no contextnest entry in installed_plugins.json)"),
    );
    row("Privacy", `telemetry + welcome-page analytics ${report.privacy.telemetry ? chalk.yellow("on") : "off"} · credentials: ${report.privacy.credentials}`);
    console.log("");
  });

// Bare `ctx`: first-run onboarding, otherwise the help list (stdout, exit 0).
async function bareCtx(): Promise<void> {
  const registry = readRegistry();
  let vaultResolves = false;
  try {
    vaultResolves = Boolean(findLocalVault(process.cwd()));
  } catch {
    /* an unreadable local config is not a reason to onboard */
  }
  const decision = shouldOnboard({
    argv: process.argv,
    env: process.env,
    tty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    registry,
    vaultResolves,
  });
  if (decision.action === "onboard") {
    const startCwd = process.cwd();
    const realExit = process.exit;
    // No local browser (SSH, no display): print the approval link instead of opening one.
    if (isHeadless(process.env)) process.env.CONTEXTNEST_NO_BROWSER = "1";
    const result = await runOnboarding({
      signedIn: async (server) => normalizeServerUrl(server) in (await loadServerMap()).servers,
      env: process.env,
      home: homedir(),
      ask: (q, d) => promptText(q, d),
      log: (l) => console.log(l),
      exists: (p) => fs.existsSync(p),
      joinPath: (...parts) => pathMod.join(...parts),
      markOnboarding,
      detectedTools: () => detectAgentTools(startCwd).filter((t) => t.detected).map((t) => t.id),
      run: async (args, cwd) => {
        // The commands call process.exit(1) on failure; turn that into a throw
        // so one failed step cannot kill the whole flow.
        process.exit = ((code?: number) => {
          throw new Error(`command failed (exit ${code ?? 1})`);
        }) as typeof process.exit;
        try {
          if (cwd) {
            fs.mkdirSync(cwd, { recursive: true });
            process.chdir(cwd);
          }
          await program.parseAsync(args, { from: "user" });
        } finally {
          process.exit = realExit;
          if (cwd) process.chdir(startCwd);
          // commander keeps option values between parses; don't leak ours.
          for (const k of ["yes", "vault"]) program.setOptionValue(k, undefined);
        }
      },
    });
    if (result === "failed") process.exitCode = 1;
    return;
  }
  if (decision.markOnboarded) {
    try {
      markOnboarding("onboarded");
    } catch {
      /* best effort; never block help */
    }
  }
  const noVault =
    Object.keys(registry.vaults).length === 0 && Object.keys(registry.remotes ?? {}).length === 0 && !vaultResolves;
  if (noVault) console.log(chalk.yellow(NO_VAULT_LINE) + "\n");
  program.outputHelp();
  if (decision.hint) console.error(chalk.dim(decision.hint));
}

// Parse and run
(isBareInvocation(process.argv) ? bareCtx() : program.parseAsync()).catch((err: unknown) => {
  // No error path prints a raw stack trace: engine errors render with their
  // code, everything else (YAML syntax errors, fs failures, genuine bugs) as a
  // plain one-liner. Set CONTEXTNEST_DEBUG=1 to get the full stack back.
  if (process.env.CONTEXTNEST_DEBUG) throw err;
  const label = err instanceof ContextNestError ? `Error [${err.code}]` : "Error";
  console.error(chalk.red(`${label}: ${(err as Error)?.message ?? String(err)}`));
  if (!(err instanceof ContextNestError)) {
    console.error(chalk.dim("Re-run with CONTEXTNEST_DEBUG=1 for the full stack trace."));
  }
  // Distinct exit code for "the remote exists but could not be reached", so
  // scripted callers (plugin hooks) can skip an offline remote silently
  // instead of treating it like a bad query.
  if (err instanceof ContextNestError && err.code === "REMOTE_UNREACHABLE") {
    process.exit(3);
  }
  process.exit(1);
});
