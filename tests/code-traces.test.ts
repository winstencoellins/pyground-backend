import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { getCatalog } from "../src/modules/lessons/content";
import { componentProps } from "./mdx-props";
import { PYTHON } from "./python";

type Trace = {
  code: string;
  files?: Record<string, string>;
  steps: { line: number; say: string }[];
  input?: string[];
};

// No database needed: run alone with `bun test tests/code-traces.test.ts` while writing a trace.
describe("<CodeTrace> animations", () => {
  const all: [string, Trace][] = [];
  for (const locale of ["id", "en"] as const)
    for (const lesson of getCatalog().byLocale[locale].values())
      componentProps<Trace>(lesson.source, "CodeTrace").forEach((t, i) =>
        all.push([`${locale}/${lesson.slug} #${i + 1}`, t]),
      );

  it("PageTrace steps are well-formed (the first step has the HTML; every step says something)", () => {
    for (const locale of ["id", "en"] as const)
      for (const lesson of getCatalog().byLocale[locale].values())
        for (const steps of componentProps<{ steps: { say: string; html?: string }[] }>(
          lesson.source,
          "PageTrace",
        ).map((p) => p.steps))
          expect([
            `${locale}/${lesson.slug}`,
            steps.length > 1,
            typeof steps[0]?.html,
            steps.every((s) => s.say.length > 0),
          ]).toEqual([`${locale}/${lesson.slug}`, true, "string", true]);
  });

  it("every lesson except checkpoints has an animation", () => {
    const missing = [...getCatalog().byLocale.id.values()]
      .filter((l) => !l.slug.startsWith("checkpoint-"))
      .filter((l) => !/<(CodeTrace|AnimatedDiagram|PageTrace)\b/.test(l.source))
      .map((l) => l.slug);
    expect(missing).toEqual([]);
  });

  it("every trace matches what Python really does", () => {
    expect(all.length).toBeGreaterThan(0);
    const py = Bun.spawnSync([PYTHON, join(import.meta.dir, "trace_check.py")], {
      stdin: new TextEncoder().encode(JSON.stringify(all)),
    });
    expect(py.stderr.toString()).toBe("");
    expect(py.stdout.toString()).toBe("");
  });
});
