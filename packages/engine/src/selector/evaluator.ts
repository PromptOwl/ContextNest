/**
 * Selector AST evaluator (§2).
 * Evaluates a selector AST against a set of documents.
 */

import type { SelectorNode } from "./parser.js";
import type { ContextNode, Pack } from "../types.js";
import { parseUri } from "../uri.js";
import { bareIdToUri } from "./lexer.js";
import { Resolver } from "../resolver.js";
import { stripTagPrefix, normalizeStatus } from "../parser.js";

export interface EvaluatorOptions {
  resolver: Resolver;
  packLoader?: (packId: string) => Pack | undefined;
}

/**
 * Evaluate a selector AST against the document set.
 */
export async function evaluate(
  node: SelectorNode,
  options: EvaluatorOptions,
): Promise<ContextNode[]> {
  const allDocs = options.resolver.getAllDocuments();

  const resultIds = await evaluateNode(node, allDocs, options);
  // Walk the result set, not `allDocs`: a Set keeps insertion order, and for
  // a `contextnest://search/…` URI that order is the resolver's relevance
  // ranking. Filtering `allDocs` re-sorted every hit into discovery (id)
  // order, which is how `ctx search` came to print alphabetically.
  const byId = new Map(allDocs.map((d) => [d.id, d] as const));
  // Forgotten nodes (§6.3.3) are excluded unless the selector asks for them by
  // name — `status:forgotten` in a positive position. Every other operand
  // (a URI, a tag, a type, a pack include) can match a stub, and a stub is not
  // content.
  const includeForgotten = asksForForgotten(node);
  const out: ContextNode[] = [];
  for (const id of resultIds) {
    const doc = byId.get(id);
    if (!doc) continue;
    if (!includeForgotten && doc.frontmatter.status === "forgotten") continue;
    out.push(doc);
  }
  return out;
}

/** True when `status:forgotten` appears in a positive (non-negated) position. */
export function asksForForgotten(node: SelectorNode, positive = true): boolean {
  switch (node.type) {
    case "statusFilter":
      return positive && normalizeStatus(node.value) === "forgotten";
    case "and":
    case "or":
      return asksForForgotten(node.left, positive) || asksForForgotten(node.right, positive);
    case "not":
      return asksForForgotten(node.left, positive) || asksForForgotten(node.right, !positive);
    default:
      return false;
  }
}

async function evaluateNode(
  node: SelectorNode,
  allDocs: ContextNode[],
  options: EvaluatorOptions,
): Promise<Set<string>> {
  switch (node.type) {
    case "tag":
      return evaluateTag(node.value, allDocs);
    case "uri":
      return evaluateUri(node.value, options);
    case "pack":
      return evaluatePack(node.value, allDocs, options);
    case "typeFilter":
      return evaluateTypeFilter(node.value, allDocs);
    case "statusFilter":
      return evaluateStatusFilter(node.value, allDocs);
    case "transportFilter":
      return evaluateTransportFilter(node.value, allDocs);
    case "serverFilter":
      return evaluateServerFilter(node.value, allDocs);
    case "and": {
      const left = await evaluateNode(node.left, allDocs, options);
      const right = await evaluateNode(node.right, allDocs, options);
      return intersection(left, right);
    }
    case "or": {
      const left = await evaluateNode(node.left, allDocs, options);
      const right = await evaluateNode(node.right, allDocs, options);
      return union(left, right);
    }
    case "not": {
      const left = await evaluateNode(node.left, allDocs, options);
      const right = await evaluateNode(node.right, allDocs, options);
      return difference(left, right);
    }
  }
}

function evaluateTag(tag: string, docs: ContextNode[]): Set<string> {
  const result = new Set<string>();
  for (const doc of docs) {
    const docTags = stripTagPrefix(doc.frontmatter.tags || []);
    if (docTags.includes(tag)) {
      result.add(doc.id);
    }
  }
  return result;
}

async function evaluateUri(
  uri: string,
  options: EvaluatorOptions,
): Promise<Set<string>> {
  const parsed = parseUri(uri);
  const resolved = await options.resolver.resolve(parsed, { includeDrafts: true });
  return new Set(resolved.map((d) => d.id));
}

async function evaluatePack(
  packId: string,
  allDocs: ContextNode[],
  options: EvaluatorOptions,
): Promise<Set<string>> {
  if (!options.packLoader) return new Set();
  const pack = options.packLoader(packId);
  if (!pack) return new Set();

  let result = new Set<string>();

  // Evaluate query if present
  if (pack.query) {
    const { parseSelector } = await import("./parser.js");
    const ast = parseSelector(pack.query);
    result = await evaluateNode(ast, allDocs, options);
  }

  // Add includes
  if (pack.includes) {
    for (const uri of pack.includes) {
      const parsed = parseUri(bareIdToUri(uri) ?? uri);
      const resolved = await options.resolver.resolve(parsed, { includeDrafts: true });
      for (const doc of resolved) {
        result.add(doc.id);
      }
    }
  }

  // Remove excludes
  if (pack.excludes) {
    for (const uri of pack.excludes) {
      const parsed = parseUri(bareIdToUri(uri) ?? uri);
      const resolved = await options.resolver.resolve(parsed, { includeDrafts: true });
      for (const doc of resolved) {
        result.delete(doc.id);
      }
    }
  }

  // Apply node_types filter
  if (pack.filters?.node_types) {
    const allowedTypes = new Set(pack.filters.node_types);
    for (const id of result) {
      const doc = allDocs.find((d) => d.id === id);
      if (doc && !allowedTypes.has(doc.frontmatter.type || "document")) {
        result.delete(id);
      }
    }
  }

  return result;
}

function evaluateTypeFilter(type: string, docs: ContextNode[]): Set<string> {
  const result = new Set<string>();
  for (const doc of docs) {
    if ((doc.frontmatter.type || "document") === type) {
      result.add(doc.id);
    }
  }
  return result;
}

function evaluateStatusFilter(status: string, docs: ContextNode[]): Set<string> {
  // Normalize the filter value so `status:cancelled` matches `rejected`
  // docs, `status:superseded` matches `draft`, etc.
  const wanted = normalizeStatus(status);
  const result = new Set<string>();
  for (const doc of docs) {
    if ((doc.frontmatter.status || "draft") === wanted) {
      result.add(doc.id);
    }
  }
  return result;
}

function evaluateTransportFilter(transport: string, docs: ContextNode[]): Set<string> {
  const result = new Set<string>();
  for (const doc of docs) {
    if (
      doc.frontmatter.type === "source" &&
      doc.frontmatter.source?.transport === transport
    ) {
      result.add(doc.id);
    }
  }
  return result;
}

function evaluateServerFilter(server: string, docs: ContextNode[]): Set<string> {
  const result = new Set<string>();
  for (const doc of docs) {
    if (
      doc.frontmatter.type === "source" &&
      doc.frontmatter.source?.server === server
    ) {
      result.add(doc.id);
    }
  }
  return result;
}

// Set operations
function intersection(a: Set<string>, b: Set<string>): Set<string> {
  const result = new Set<string>();
  for (const item of a) {
    if (b.has(item)) result.add(item);
  }
  return result;
}

function union(a: Set<string>, b: Set<string>): Set<string> {
  return new Set([...a, ...b]);
}

function difference(a: Set<string>, b: Set<string>): Set<string> {
  const result = new Set<string>();
  for (const item of a) {
    if (!b.has(item)) result.add(item);
  }
  return result;
}
