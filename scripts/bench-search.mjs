#!/usr/bin/env node
/**
 * How long `context_search` takes over MCP: the first search of a server, the
 * ones after it, and the one after a note changed. Drives the built server on
 * a generated vault.
 *
 *   pnpm bench:search            # 5,000 notes
 *   pnpm bench:search 1000 5000
 *   BENCH_LIMIT_MS=1000 pnpm bench:search
 *
 * Exits 1 when the median repeat search takes BENCH_LIMIT_MS (default 300) or
 * longer. The clock depends on the machine, so this is run by hand; the tests
 * count work instead (search-index-cache.test.ts).
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { NestStorage } from "../packages/engine/dist/index.js";
import { generateVault } from "../packages/engine/bench/fixture.mjs";

const SERVER = fileURLToPath(new URL("../packages/mcp-server/dist/index.js", import.meta.url));
const LIMIT_MS = Number(process.env.BENCH_LIMIT_MS ?? 300);
const REPEATS = 15;
const QUERIES = ["checkpoint governance", "steward", "#billing", "Doc 42", "retrieval index chain review"];

/** The fixture's notes are short. Each gets about 8 KB more, half of it rare words. */
async function lengthen(root, ids) {
  const words = "lorem ipsum dolor sit amet consectetur adipiscing elit sed tempor".split(" ");
  for (let i = 0; i < ids.length; i++) {
    const file = join(root, `${ids[i]}.md`);
    const extra = Array.from({ length: 800 }, (_, w) => `${words[(i + w) % words.length]}${(i * 7 + w * 13) % 9973}`);
    await writeFile(file, `${await readFile(file, "utf-8")}\n${extra.join(" ")}\n`);
  }
}

function connect(vault) {
  const env = { ...process.env, CONTEXTNEST_VAULT_PATH: vault };
  delete env.CONTEXTNEST_VAULT;
  delete env.CTX_NEST_HOME;
  const child = spawn(process.execPath, [SERVER], { env, stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map();
  let id = 0;
  createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    waiting.get(msg.id)?.(msg);
    waiting.delete(msg.id);
  });
  const send = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      waiting.set(n, (msg) => {
        if (msg.error || msg.result?.isError) reject(new Error(JSON.stringify(msg.error ?? msg.result)));
        else resolve(msg.result);
      });
      send({ id: n, method, params });
    });
  child.on("exit", (code) => {
    for (const settle of waiting.values()) settle({ error: `the server exited (${code})` });
  });
  return { child, send, request };
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

const sizes = process.argv.slice(2).map(Number).filter((n) => n > 0);
for (const size of sizes.length ? sizes : [5000]) {
  const root = await mkdtemp(join(tmpdir(), "cn-bench-search-"));
  let server;
  try {
    await new NestStorage(root).init("bench");
    const ids = await generateVault(root, size);
    await lengthen(root, ids);
    await new Promise((r) => setTimeout(r, 3000)); // no note counts as just written

    server = connect(root);
    await server.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "bench-search", version: "1.0.0" },
    });
    server.send({ method: "notifications/initialized" });
    const search = async (i) => {
      const t0 = performance.now();
      await server.request("tools/call", {
        name: "context_search",
        arguments: { query: QUERIES[i % QUERIES.length], limit: 20 },
      });
      return performance.now() - t0;
    };

    const firstMs = await search(0);
    const again = [];
    for (let i = 0; i < REPEATS; i++) again.push(await search(i));
    const file = join(root, `${ids[0]}.md`);
    await writeFile(file, `${await readFile(file, "utf-8")}\nOne more line.\n`);
    const afterChangeMs = await search(0);

    const againMs = median(again);
    const ok = againMs < LIMIT_MS;
    console.log(
      JSON.stringify({
        notes: size,
        firstMs: Math.round(firstMs),
        againMs: Math.round(againMs),
        againMaxMs: Math.round(Math.max(...again)),
        afterChangeMs: Math.round(afterChangeMs),
        limitMs: LIMIT_MS,
        ok,
      }),
    );
    if (!ok) process.exitCode = 1;
  } finally {
    server?.child.kill();
    await rm(root, { recursive: true, force: true });
  }
}
