/**
 * PO-2043 — what `ctx push` sends for an agent or skill besides title and
 * body: the construct block (Claude-Code frontmatter `name`, `tools`,
 * `allowed-tools` plus `reads`, `writes`, `mode`, `drive`, `source`, `runs`),
 * `schedule`, `model` and `description`. Locally the keys sit at the top of
 * the frontmatter (the form Claude Code reads); a hosted nest stores them
 * under `metadata`, and `ctx pull` writes them there, so both are read. Other
 * types send nothing extra.
 *
 * `source` belongs under `metadata.construct`: a top-level `source` is the
 * engine's block for `type: source` nodes, so a string there fails validation.
 */
export const CONSTRUCT_KEYS = [
  "name",
  "tools",
  "allowed-tools",
  "reads",
  "writes",
  "mode",
  "drive",
  "source",
  "runs",
] as const;

type Value = string | string[];

function asValue(v: unknown): Value | undefined {
  if (typeof v === "string") return v;
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v as string[];
  return undefined;
}

const objectOrEmpty = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/**
 * The extra push fields for one document. `onDropped` hears each key whose
 * value has the wrong shape, so the caller can say what did not leave the
 * machine.
 */
export function constructFields(
  doc: object,
  onDropped: (key: string, reason: string) => void = () => {},
): {
  construct?: Record<string, Value>;
  schedule?: string;
  model?: string;
  description?: string;
} {
  const frontmatter = doc as Record<string, unknown>;
  const type = frontmatter.type;
  if (type !== "agent" && type !== "skill") return {};
  const metadata = objectOrEmpty(frontmatter.metadata);
  const stored = objectOrEmpty(metadata.construct);
  if (metadata.construct != null && stored !== metadata.construct) onDropped("metadata.construct", "not a map of keys");
  const construct: Record<string, Value> = {};
  for (const key of CONSTRUCT_KEYS) {
    const raw = frontmatter[key] ?? stored[key];
    if (raw === undefined || raw === null) continue;
    const v = asValue(raw);
    if (v === undefined) onDropped(key, "not a string or a list of strings");
    else construct[key] = v;
  }
  const text = (key: string, v: unknown): string | undefined => {
    if (typeof v === "string") return v;
    if (v !== undefined && v !== null) onDropped(key, "not a string");
    return undefined;
  };
  const schedule = text("schedule", frontmatter.schedule ?? metadata.schedule);
  const model = text("model", frontmatter.model ?? metadata.model);
  // The server refuses a description with a line break; YAML block text has them.
  const description = text("description", frontmatter.description)?.replace(/\s+/g, " ").trim();
  return {
    ...(Object.keys(construct).length ? { construct } : {}),
    ...(schedule ? { schedule } : {}),
    ...(model ? { model } : {}),
    ...(description ? { description } : {}),
  };
}
