#!/usr/bin/env node
/**
 * Build both Claude Code plugin editions from one source (PO-1560).
 *
 *   directory — the hookless edition for the Claude plugin directory, which
 *               accepts command hooks only from Verified organizations. It is
 *               `plugins/claude-code/` as it is.
 *   full      — the hooked edition: the same tree, plus `core/` from
 *               `plugins/shared/core/`, plus `hooks/hooks.json`,
 *               `/contextnest:config` and the settings from
 *               `plugins/editions/claude-code-full/`, minus the two skills that
 *               stand in for the hooks.
 *
 * A fix to any agent, command or skill in `plugins/claude-code/` reaches both.
 * Nothing here is committed output: `plugins/claude-code/` stays hookless.
 *
 * Usage:
 *   node scripts/plugin-editions.mjs                 # build both into dist/plugin-editions/
 *   node scripts/plugin-editions.mjs --out <dir>     # build both into <dir>/<edition>/
 *   node scripts/plugin-editions.mjs --check         # build in memory, validate, write nothing
 */

import { readFileSync, readdirSync, statSync, mkdirSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import { join, dirname, resolve, posix } from "node:path";
import { fileURLToPath } from "node:url";

export const EDITIONS = ["directory", "full"];

const SOURCE = ["plugins", "claude-code"];
const OVERLAY = ["plugins", "editions", "claude-code-full"];
const SHARED_CORE = ["plugins", "shared", "core"];
const MANIFEST = ".claude-plugin/plugin.json";
// Overlay files that configure the build and are not shipped.
const OVERLAY_ONLY = new Set(["edition.json"]);
// Never shipped: install residue.
const SKIP_DIR = new Set(["node_modules"]);

/** Every file under `dir`, as a Map of posix relative path → bytes. */
function readTree(dir) {
  const out = new Map();
  const walk = (abs, rel) => {
    for (const name of readdirSync(abs).sort()) {
      if (SKIP_DIR.has(name)) continue;
      const a = join(abs, name);
      const r = rel ? `${rel}/${name}` : name;
      if (statSync(a).isDirectory()) walk(a, r);
      else out.set(r, readFileSync(a));
    }
  };
  walk(dir, "");
  return out;
}

const parseJson = (bytes) => JSON.parse(bytes.toString("utf-8"));

/** Build both editions in memory. Returns `{ directory, full }`, each a Map of path → bytes. */
export function buildEditions(root) {
  const source = readTree(join(root, ...SOURCE));
  const overlay = readTree(join(root, ...OVERLAY));
  const edition = parseJson(overlay.get("edition.json"));

  const full = new Map();
  const removed = (rel) => (edition.remove ?? []).some((p) => rel === p || rel.startsWith(`${p}/`));
  for (const [rel, bytes] of source) if (!removed(rel)) full.set(rel, bytes);
  for (const [rel, bytes] of readTree(join(root, ...SHARED_CORE))) full.set(`core/${rel}`, bytes);
  for (const [rel, bytes] of overlay) if (!OVERLAY_ONLY.has(rel)) full.set(rel, bytes);

  const manifest = parseJson(source.get(MANIFEST));
  if (edition.description) manifest.description = edition.description;
  if (edition.userConfig) manifest.userConfig = edition.userConfig;
  full.set(MANIFEST, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));

  return { directory: source, full };
}

const frontmatter = (text) => text.replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---/)?.[1];

/** Validate one edition. Returns a list of problems; empty means valid. */
export function checkEdition(name, files) {
  const errors = [];
  const has = (rel) => files.has(rel);

  let manifest;
  try {
    manifest = parseJson(files.get(MANIFEST) ?? Buffer.from(""));
  } catch {
    return [`${name}: ${MANIFEST} is missing or not JSON`];
  }
  if (!/^[a-z][a-z0-9-]*$/.test(manifest.name ?? "")) errors.push(`${name}: ${MANIFEST} has no kebab-case name`);
  if (typeof manifest.version !== "string") errors.push(`${name}: ${MANIFEST} has no version`);
  if (typeof manifest.description !== "string") errors.push(`${name}: ${MANIFEST} has no description`);

  // Agents, commands and skills need frontmatter with a description.
  for (const [rel, bytes] of files) {
    const isDoc = /^(agents|commands)\/[^/]+\.md$/.test(rel) || /^skills\/[^/]+\/SKILL\.md$/.test(rel);
    if (!isDoc) continue;
    const fm = frontmatter(bytes.toString("utf-8"));
    if (!fm || !/\bdescription:\s*\S/.test(fm)) errors.push(`${name}: ${rel} has no frontmatter description`);
    if (rel.startsWith("skills/") || rel.startsWith("agents/")) {
      if (!fm || !/\bname:\s*\S/.test(fm)) errors.push(`${name}: ${rel} has no frontmatter name`);
    }
  }

  if (name === "directory") {
    for (const rel of files.keys()) {
      if (/^(hooks|core)\//.test(rel)) errors.push(`${name}: ships ${rel}; the directory edition has no hooks`);
      else if (rel.endsWith(".js")) errors.push(`${name}: ships script ${rel}`);
    }
    if (manifest.hooks !== undefined) errors.push(`${name}: ${MANIFEST} declares hooks`);
    if (manifest.userConfig !== undefined) errors.push(`${name}: ${MANIFEST} declares settings (userConfig)`);
    if (has("commands/config.md")) errors.push(`${name}: ships commands/config.md`);
  }

  if (name === "full") {
    let hooks;
    try {
      hooks = parseJson(files.get("hooks/hooks.json") ?? Buffer.from("")).hooks;
    } catch {
      errors.push(`${name}: hooks/hooks.json is missing or not JSON`);
    }
    for (const entries of Object.values(hooks ?? {})) {
      for (const entry of entries ?? []) {
        for (const hook of entry.hooks ?? []) {
          const script = String(hook.command ?? "").match(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^"\s]+)/)?.[1];
          if (!script) errors.push(`${name}: hook command does not run a plugin file: ${hook.command}`);
          else if (!has(script)) errors.push(`${name}: hook runs ${script}, which is not shipped`);
        }
      }
    }
    // Every relative import in a shipped script resolves inside the output.
    for (const [rel, bytes] of files) {
      if (!rel.endsWith(".js")) continue;
      for (const [, spec] of bytes.toString("utf-8").matchAll(/from\s+["'](\.[^"']+)["']/g)) {
        const target = posix.normalize(posix.join(posix.dirname(rel), spec));
        if (!has(target)) errors.push(`${name}: ${rel} imports ${spec}, which is not shipped`);
      }
    }
  }

  return errors;
}

function isMain() {
  return process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isMain()) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const out = outIdx >= 0 ? resolve(args[outIdx + 1]) : join(root, "dist", "plugin-editions");
  const built = buildEditions(root);
  const errors = EDITIONS.flatMap((name) => checkEdition(name, built[name]));
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  if (args.includes("--check")) {
    console.log(`plugin editions OK: ${EDITIONS.map((n) => `${n} (${built[n].size} files)`).join(", ")}`);
  } else {
    for (const name of EDITIONS) {
      const dir = join(out, name);
      rmSync(dir, { recursive: true, force: true });
      for (const [rel, bytes] of built[name]) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), bytes);
        // The `ctx` launcher must stay executable on macOS and Linux.
        if (rel.startsWith("bin/") && !rel.endsWith(".cmd")) chmodSync(join(dir, rel), 0o755);
      }
      console.log(`${name}: ${dir} (${built[name].size} files)`);
    }
  }
}
