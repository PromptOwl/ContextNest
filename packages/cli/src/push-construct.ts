/**
 * PO-2043 — what `ctx push` sends for an agent or skill besides title and
 * body: the construct block (Claude-Code frontmatter `name`, `tools`,
 * `allowed-tools` plus `reads`, `writes`, `mode`, `drive`, `source`, `runs`),
 * `schedule`, `model` and `description`. Locally the keys sit at the top of
 * the frontmatter (the form Claude Code reads); a document pulled from a
 * hosted nest carries them under `metadata`, so both are read. Other types
 * send nothing extra.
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
 * The extra push fields for one document. `onDropped` hears each construct
 * key whose value is neither a string nor a list of strings, so the caller
 * can say what did not leave the machine.
 */
export function constructFields(
  frontmatter: Record<string, unknown>,
  onDropped: (key: string) => void = () => {},
): {
  construct?: Record<string, Value>;
  schedule?: string;
  model?: string;
  description?: string;
} {
  const type = frontmatter.type;
  if (type !== "agent" && type !== "skill") return {};
  const metadata = objectOrEmpty(frontmatter.metadata);
  const stored = objectOrEmpty(metadata.construct);
  const construct: Record<string, Value> = {};
  for (const key of CONSTRUCT_KEYS) {
    const raw = frontmatter[key] ?? stored[key];
    if (raw === undefined || raw === null) continue;
    const v = asValue(raw);
    if (v === undefined) onDropped(key);
    else construct[key] = v;
  }
  const text = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : String(v));
  const schedule = text(frontmatter.schedule ?? metadata.schedule);
  const model = text(frontmatter.model ?? metadata.model);
  const description = text(frontmatter.description);
  return {
    ...(Object.keys(construct).length ? { construct } : {}),
    ...(schedule ? { schedule } : {}),
    ...(model ? { model } : {}),
    ...(description ? { description } : {}),
  };
}
