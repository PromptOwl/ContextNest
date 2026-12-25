import { describe, it, expect } from "vitest";
import { constructFields } from "../push-construct.js";

/** The fields sent, and the keys reported as left out. */
function run(frontmatter: Record<string, unknown>) {
  const dropped: string[] = [];
  const fields = constructFields(frontmatter, (key) => dropped.push(key));
  return { fields, dropped };
}

describe("constructFields (PO-2043)", () => {
  it("sends nothing for a type that is not an agent or skill", () => {
    for (const type of [undefined, "document", "persona", "tool"]) {
      expect(run({ type, name: "x", tools: ["a"], model: "m", description: "d" })).toEqual({ fields: {}, dropped: [] });
    }
  });

  it("prefers a top-level key over the stored one", () => {
    const { fields } = run({
      type: "skill",
      name: "top",
      "allowed-tools": "Read, Grep",
      metadata: { model: "m", construct: { name: "stored", runs: "cloud" } },
    });
    expect(fields).toEqual({ construct: { name: "top", "allowed-tools": "Read, Grep", runs: "cloud" }, model: "m" });
  });

  it("leaves out and reports every value of the wrong shape, never stringifying it", () => {
    expect(run({ type: "agent", tools: [1], runs: 7, schedule: { every: 5 }, model: ["a", "b"], description: 3 })).toEqual({
      fields: {},
      dropped: ["tools", "runs", "schedule", "model", "description"],
    });
    expect(run({ type: "agent", metadata: { construct: ["name"] } })).toEqual({ fields: {}, dropped: ["metadata.construct"] });
    expect(run({ type: "agent", metadata: "x" })).toEqual({ fields: {}, dropped: [] });
  });

  it("sends a multi-line description as one line, and no empty one", () => {
    expect(run({ type: "agent", description: "Plans the week.\r\nAsks first.\n" }).fields).toEqual({
      description: "Plans the week. Asks first.",
    });
    expect(run({ type: "agent", description: "" })).toEqual({ fields: {}, dropped: [] });
  });
});
