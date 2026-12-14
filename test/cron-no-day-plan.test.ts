import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("morning sweep", () => {
  it("does not draft a day plan, which is made only when asked for", () => {
    const index = readFileSync(join(__dirname, "..", "src", "worker", "index.ts"), "utf8");
    expect(index).not.toMatch(/generateDayPlan/);
    expect(index).toMatch(/sendMorningBrief\(env\)/);
  });
});
