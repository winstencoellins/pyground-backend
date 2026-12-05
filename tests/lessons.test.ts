import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getCatalog, loadCatalog, resolveLesson } from "../src/modules/lessons/content";
import { call, cleanupUsers, createUser, type ErrorBody } from "./helpers";
import { componentProps } from "./mdx-props";
import { PYTHON } from "./python";

const DAY = 86_400_000;
let withAccess: string, expired: string, admin: string;

beforeAll(async () => {
  spyOn(console, "info").mockImplementation(() => {}); // verification links on sign-up
  [withAccess, expired, admin] = await Promise.all([
    createUser({ accessUntil: new Date(Date.now() + 5 * DAY) }).then((u) => u.cookie),
    createUser({ accessUntil: new Date(Date.now() - DAY) }).then((u) => u.cookie),
    createUser({ role: "ADMIN" }).then((u) => u.cookie),
  ]);
});
afterAll(cleanupUsers);

describe("real content", () => {
  it("loads and validates every lesson in both locales", () => {
    const catalog = getCatalog();
    expect(catalog.ordered.map((l) => l.slug)).toEqual([
      "what-is-programming",
      "comments-and-errors",
      "checkpoint-programming",
      "variables",
      "data-types",
      "type-conversion",
      "checkpoint-variables",
      "arithmetic-operators",
      "user-input",
      "checkpoint-input",
      "string-basics",
      "string-methods",
      "f-strings",
      "checkpoint-strings",
      "comparison-and-logic",
      "if-else",
      "elif",
      "checkpoint-conditionals",
      "cashier-project",
      "python-setup",
      "for-loops",
      "while-loops",
      "break-and-continue",
      "nested-loops",
      "loop-patterns",
      "checkpoint-loops",
      "lists",
      "list-methods",
      "list-slicing",
      "tuples",
      "checkpoint-lists",
      "dictionaries",
      "dictionary-loops",
      "sets",
      "checkpoint-dictionaries",
      "functions",
      "parameters-and-return",
      "default-and-keyword-arguments",
      "variable-scope",
      "checkpoint-functions",
      "reading-tracebacks",
      "common-errors",
      "debugging-techniques",
      "checkpoint-debugging",
      "grade-book-project",
      "try-except",
      "raising-exceptions",
      "checkpoint-error-handling",
      "files-basics",
      "csv-files",
      "json-files",
      "checkpoint-files",
      "modules-and-imports",
      "standard-library",
      "pip-and-venv",
      "checkpoint-modules",
      "list-comprehensions",
      "dict-and-set-comprehensions",
      "checkpoint-comprehensions",
      "classes-and-objects",
      "instance-methods",
      "class-attributes",
      "encapsulation",
      "checkpoint-oop-basics",
      "inheritance",
      "polymorphism",
      "abstraction",
      "special-methods",
      "dataclasses",
      "checkpoint-oop-advanced",
      "args-and-kwargs",
      "unpacking-arguments",
      "checkpoint-args-kwargs",
      "functions-as-objects",
      "decorators",
      "checkpoint-decorators",
      "iterators",
      "generators",
      "checkpoint-generators",
      "datetime-basics",
      "http-requests",
      "checkpoint-datetime-requests",
      "type-hints",
      "testing-with-pytest",
      "checkpoint-testing",
      "expense-tracker-project",
      "what-is-html",
      "text-and-lists",
      "links-and-images",
      "checkpoint-html-basics",
      "semantic-html",
      "tables",
      "html-forms",
      "checkpoint-page-structure",
      "what-is-css",
      "selectors",
      "colors-and-fonts",
      "checkpoint-css-basics",
      "box-model",
      "sizing-and-display",
      "checkpoint-box-model",
      "flexbox",
      "css-grid",
      "responsive-design",
      "checkpoint-layout",
      "project-warung-page",
      "why-tailwind",
      "spacing-and-sizing",
      "colors-and-typography",
      "checkpoint-tailwind-basics",
      "flex-utilities",
      "grid-utilities",
      "responsive-prefixes",
      "states-and-dark-mode",
      "checkpoint-tailwind-layout",
      "buttons-and-badges",
      "cards-and-navbar",
      "theme-tokens",
      "checkpoint-tailwind-components",
      "why-accessibility",
      "keyboard-and-focus",
      "accessible-forms",
      "aria-and-contrast",
      "checkpoint-accessibility",
      "custom-properties",
      "modern-selectors",
      "fluid-sizing",
      "transitions-and-motion",
      "checkpoint-modern-css",
      "seo-and-meta",
      "responsive-images",
      "performance-basics",
      "checkpoint-production-html",
      "project-warung-tailwind",
      "how-the-web-works",
      "first-flask-app",
      "dynamic-routes",
      "requests-and-responses",
      "checkpoint-routes",
      "jinja-templates",
      "template-inheritance",
      "checkpoint-jinja",
      "handling-forms",
      "validation-and-flash",
      "checkpoint-forms",
      "models-and-tables",
      "crud-operations",
      "relationships",
      "checkpoint-databases",
      "password-hashing",
      "login-and-logout",
      "checkpoint-auth",
      "app-factory",
      "blueprints",
      "checkpoint-blueprints",
      "json-apis",
      "rest-crud-api",
      "checkpoint-rest-apis",
      "preparing-for-production",
      "deploying-your-app",
      "capstone-notes-app",
      "what-is-data-analysis",
      "first-dataframe",
      "selecting-rows-and-columns",
      "checkpoint-data-basics",
      "missing-values",
      "fixing-types-and-text",
      "duplicates-and-odd-values",
      "checkpoint-cleaning-data",
      "new-columns-and-sorting",
      "groupby-and-aggregation",
      "combining-tables",
      "checkpoint-transforming-data",
      "first-charts",
      "distribution-charts",
      "honest-charts",
      "checkpoint-charts",
      "dates-in-pandas",
      "trends-over-time",
      "checkpoint-time-data",
      "project-warung-sales",
    ]);
    expect(catalog.byLocale.en.size).toBe(181);
  });

  it("every <Playground initialCode> is valid Python", () => {
    const snippets: [string, string][] = [];
    for (const locale of ["id", "en"] as const) {
      for (const lesson of getCatalog().byLocale[locale].values()) {
        // `<Playground expectError initialCode=...>` is a deliberate error for the learner to fix.
        // initialCode must be the first prop after expectError (extra props such as `files` go after it).
        for (const [, broken, code] of lesson.source.matchAll(
          /<Playground (expectError )?initialCode=\{`([\s\S]*?)`\}/g,
        )) {
          if (!broken) snippets.push([`${locale}/${lesson.slug}`, code!]);
        }
      }
    }
    expect(snippets.length).toBeGreaterThan(0);
    // One python3 process for all snippets (one per snippet is too slow as content grows).
    const check = `import json, sys
for name, code in json.load(sys.stdin):
    try:
        compile(code, name, "exec")
    except SyntaxError as e:
        print(f"{name}: {e}")`;
    const py = Bun.spawnSync([PYTHON, "-c", check], {
      stdin: new TextEncoder().encode(JSON.stringify(snippets)),
    });
    expect(py.stderr.toString()).toBe("");
    expect(py.stdout.toString()).toBe("");
  });
});

type Exercise = {
  type: "guided" | "challenge" | "apply";
  title: string;
  steps?: string[];
  starter?: string;
  files?: Record<string, string>;
  solutionFiles?: Record<string, string>;
  htmlOutput?: boolean;
  tests?: { input?: string[]; output: string }[];
  checks?: WebCheck[];
  hints?: string[];
  solution: string;
  reflect?: string;
};

// HTML & CSS exercises (Stage 4) are graded in the browser against the rendered page (pyground-web lib/web/grade.ts).
type WebCheck = {
  name: string;
  selector: string;
  count?: number;
  text?: string;
  attr?: Record<string, string>;
  style?: Record<string, string>;
};
const FLASK_STAGE = 6;

const exercises = (source: string) => componentProps<Exercise>(source, "Exercise");

// Projects are the test themselves; these modules (setup, web basics, deployment) have nothing to run in the browser.
const isProject = (moduleDir: string) => /(mini-project|-project|capstone)$/.test(moduleDir);
const NO_CHECKPOINT = /setup|how-the-web-works|deployment/;

describe("hands-on exercises", () => {
  const all: [string, Exercise][] = [];
  for (const locale of ["id", "en"] as const)
    for (const lesson of getCatalog().byLocale[locale].values())
      for (const ex of exercises(lesson.source))
        all.push([`${locale}/${lesson.slug}: ${ex.title}`, ex]);

  it("every Stage 1-4 lesson has a guided exercise and a solo challenge, in both locales", () => {
    for (const locale of ["id", "en"] as const) {
      for (const lesson of getCatalog().byLocale[locale].values()) {
        if (
          lesson.stage === FLASK_STAGE ||
          lesson.slug.startsWith("checkpoint-") ||
          isProject(lesson.moduleDir) ||
          NO_CHECKPOINT.test(lesson.moduleDir)
        )
          continue;
        const types = exercises(lesson.source).map((e) => e.type);
        expect(`${locale}/${lesson.slug}: ${types.sort().join(",")}`).toMatch(/challenge.*guided/);
      }
    }
  });

  it("every module ends with a checkpoint of unguided problems (except projects and non-runnable ones)", () => {
    for (const locale of ["id", "en"] as const) {
      const lessons = [...getCatalog().byLocale[locale].values()];
      const modules = new Set(
        lessons.map((l) => l.moduleDir).filter((m) => !isProject(m) && !NO_CHECKPOINT.test(m)),
      );
      for (const moduleDir of modules) {
        const inModule = lessons.filter((l) => l.moduleDir === moduleDir);
        const last = inModule.reduce((a, b) => (b.order > a.order ? b : a));
        const types = exercises(last.source).map((e) => e.type);
        expect([
          `${locale}/${moduleDir}`,
          last.slug.startsWith("checkpoint-"),
          types.length >= 2,
        ]).toEqual([`${locale}/${moduleDir}`, true, true]);
        expect(types.every((t) => t === "apply")).toBe(true);
      }
    }
  });

  it("exercises are well-formed", () => {
    for (const [name, ex] of all) {
      expect([name, ex.type]).toEqual([name, expect.stringMatching(/^(guided|challenge|apply)$/)]);
      expect([
        name,
        ex.title.length > 0,
        ex.solution.trim().length > 0,
        (ex.tests?.length ?? 0) > 0 !== (ex.checks?.length ?? 0) > 0, // one or the other
      ]).toEqual([name, true, true, true]);
      if (ex.type === "guided") expect([name, (ex.steps?.length ?? 0) > 0]).toEqual([name, true]);
      // apply = no help at all: empty editor, no steps, no hints.
      else if (ex.type === "apply")
        expect([name, ex.steps, ex.hints, ex.starter]).toEqual([
          name,
          undefined,
          undefined,
          undefined,
        ]);
      // Challenge and apply show one example and hide the rest. Before input() is taught a program has nothing
      // to vary, so those have a single test.
      if (ex.type !== "guided" && ex.tests)
        expect([name, ex.tests.length >= 2 || !ex.solution.includes("input(")]).toEqual([
          name,
          true,
        ]);
    }
  });

  it("HTML & CSS exercises are well-formed (their answers are checked in a browser by pyground-web)", () => {
    const web = all.filter(([, ex]) => ex.checks);
    for (const [name, ex] of web) {
      expect([name, Object.keys(ex.files ?? {}).every((f) => f === "style.css")]).toEqual([
        name,
        true,
      ]);
      expect([name, Object.keys(ex.solutionFiles ?? {}).every((f) => f === "style.css")]).toEqual([
        name,
        true,
      ]);
      for (const c of ex.checks!) {
        const keys = Object.keys(c).filter(
          (k) => !["name", "selector", "count", "text", "attr", "style"].includes(k),
        );
        expect([name, c.name, c.selector?.length > 0, keys]).toEqual([name, c.name, true, []]);
      }
      expect([name, new Set(ex.checks!.map((c) => c.name)).size]).toEqual([
        name,
        ex.checks!.length,
      ]);
    }
  });

  it("every sample answer passes its tests, and no starter code passes already", () => {
    // Same rules as the browser checker: input() prints nothing, trailing spaces and blank lines don't count.
    const harness = `import builtins, contextlib, io, json, os, sys, tempfile
try:  # Stage 7: plt.show() draws nothing here (the browser shows it as an image; checks grade printed text only)
    import logging
    logging.getLogger("matplotlib").setLevel(logging.ERROR)  # a fresh install logs "building the font cache"
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    plt.show = lambda *args, **kwargs: plt.close("all")
except ImportError:
    pass
def run(code, inputs, files):
    queue, out = list(inputs), io.StringIO()
    def fake_input(prompt=""):
        if not queue:
            raise RuntimeError("asked for more input than the test gives")
        return queue.pop(0)
    saved, builtins.input = builtins.input, fake_input
    home = os.getcwd()
    with tempfile.TemporaryDirectory() as tmp:  # extra files (templates) sit next to main.py, like the playground
        os.chdir(tmp)
        for path, text in (files or {}).items():
            os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                f.write(text.strip())  # the playground trims files too
        try:
            with contextlib.redirect_stdout(out):
                exec(compile(code, "main.py", "exec"), {"__name__": "__main__"})
            return out.getvalue(), None
        except BaseException as e:
            return out.getvalue(), repr(e)
        finally:
            builtins.input = saved
            os.chdir(home)
norm = lambda t: "\\n".join(l.rstrip() for l in t.replace("\\r", "").split("\\n")).rstrip()
# htmlOutput (printed templates): indentation and blank lines don't count either, like the browser checker.
norm_html = lambda t: "\\n".join(l.strip() for l in t.replace("\\r", "").split("\\n") if l.strip())
for name, ex in json.load(sys.stdin):
    for i, t in enumerate(ex["tests"], 1):
        got, err = run(ex["solution"], t.get("input", []), ex.get("solutionFiles"))
        n = norm_html if ex.get("htmlOutput") else norm
        if err or n(got) != n(t["output"]):
            print(f"{name}, test {i}: sample answer gives {err or repr(norm(got))}, expected {norm(t['output'])!r}")
    starter = [run(ex.get("starter", ""), t.get("input", []), ex.get("files")) for t in ex["tests"]]
    if all(e is None and norm(g) == norm(t["output"]) for (g, e), t in zip(starter, ex["tests"])):
        print(f"{name}: the starter code already passes")
`;
    expect(all.length).toBeGreaterThan(0);
    const py = Bun.spawnSync([PYTHON, "-c", harness], {
      stdin: new TextEncoder().encode(JSON.stringify(all.filter(([, ex]) => ex.tests))),
    });
    expect(py.stderr.toString()).toBe("");
    expect(py.stdout.toString()).toBe("");
  }, 180_000); // runs every sample answer (~30 s locally); Stage 6 ones start Flask apps
});

describe("loader validation + locale fallback", () => {
  let root: string;
  const write = (path: string, fm: Record<string, unknown>) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    const yaml = Object.entries(fm)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
      .join("\n");
    writeFileSync(file, `---\n${yaml}\n---\n# body\n`);
  };
  const base = {
    title: "T",
    slug: "a",
    stage: 1,
    module: "M",
    order: 1,
    isFree: true,
    estimatedMinutes: 5,
    description: "d",
  };

  beforeAll(() => (root = mkdtempSync(join(tmpdir(), "pyground-content-"))));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("falls back to Indonesian with fallbackLocale when the English file is missing", () => {
    write("id/1-x/01-m/a.mdx", base);
    write("id/1-x/01-m/b.mdx", { ...base, slug: "b", order: 2 });
    write("en/1-x/01-m/a.mdx", { ...base, title: "English" });
    const catalog = loadCatalog(root);
    expect(resolveLesson(catalog, "a", "en")).toMatchObject({
      locale: "en",
      lesson: { title: "English" },
    });
    expect(resolveLesson(catalog, "a", "en")?.fallbackLocale).toBeUndefined();
    expect(resolveLesson(catalog, "b", "en")).toMatchObject({ locale: "id", fallbackLocale: "id" });
    expect(resolveLesson(catalog, "b", "id")?.fallbackLocale).toBeUndefined();
    expect(resolveLesson(catalog, "nope", "en")).toBeNull();
  });

  it("rejects an English file that changes isFree (would bypass the paywall)", () => {
    write("en/1-x/01-m/b.mdx", { ...base, slug: "b", order: 2, isFree: false });
    write("en/1-x/01-m/a.mdx", { ...base, isFree: false });
    expect(() => loadCatalog(root)).toThrow('"isFree" differs from the id version');
  });

  it("rejects English-only lessons, slug/file mismatches and missing keys", () => {
    write("en/1-x/01-m/a.mdx", base);
    write("en/1-x/01-m/b.mdx", { ...base, slug: "b", order: 2 });
    write("en/1-x/01-m/c.mdx", { ...base, slug: "c" });
    write("id/1-x/01-m/d.mdx", { ...base, slug: "not-d" });
    write("id/1-x/01-m/e.mdx", { ...base, slug: "e", description: undefined });
    const err = (() => {
      try {
        loadCatalog(root);
      } catch (e) {
        return (e as Error).message;
      }
    })();
    expect(err).toContain("en/c: has no Indonesian (id) version");
    expect(err).toContain("slug must match the file name");
    expect(err).toContain('"description" must be a string');
  });
});

describe("GET /api/lessons", () => {
  type Index = {
    locale: string;
    stages: {
      stage: number;
      title: string;
      isFree: boolean;
      modules: { id: string; title: string; lessons: { slug: string; locked: boolean }[] }[];
    }[];
  };
  const lessons = (idx: Index) => idx.stages.flatMap((s) => s.modules.flatMap((m) => m.lessons));

  it("anonymous: Indonesian by default, paid lessons locked", async () => {
    const idx = (await (await call("/api/lessons")).json()) as Index;
    expect(idx.locale).toBe("id");
    expect(idx.stages.map((s) => [s.stage, s.title, s.isFree])).toEqual([
      [1, "Dasar-Dasar", true],
      [2, "Inti Pemula", false],
      [3, "Menengah", false],
      [4, "HTML & CSS", true],
      [5, "HTML & CSS Lanjutan", false],
      [6, "Pengembangan Web dengan Flask", false],
      [7, "Analisis Data", false],
    ]);
    expect(idx.stages[0]!.modules[0]).toMatchObject({
      id: "01-what-is-programming",
      title: "Apa Itu Pemrograman",
    });
    expect(lessons(idx)[0]).toMatchObject({ slug: "what-is-programming", locked: false });
    const paidStages = idx.stages
      .filter((s) => !s.isFree)
      .flatMap((s) => s.modules.flatMap((m) => m.lessons));
    expect(paidStages.length).toBe(142);
    expect(paidStages.every((l) => l.locked)).toBe(true);
    for (const free of [idx.stages[0]!, idx.stages[3]!]) {
      expect(free.modules.flatMap((m) => m.lessons).some((l) => l.locked)).toBe(false);
    }
  });

  it("?locale=en returns English titles", async () => {
    const idx = (await (await call("/api/lessons?locale=en")).json()) as Index;
    expect(idx.locale).toBe("en");
    expect(idx.stages[0]!.title).toBe("Foundations");
    expect(idx.stages[0]!.modules[0]!.title).toBe("What Is Programming");
  });

  it("active pass or ADMIN unlocks everything; an expired pass doesn't", async () => {
    for (const cookie of [withAccess, admin]) {
      const idx = (await (await call("/api/lessons", { headers: { cookie } })).json()) as Index;
      expect(lessons(idx).every((l) => !l.locked)).toBe(true);
    }
    const idx = (await (
      await call("/api/lessons", { headers: { cookie: expired } })
    ).json()) as Index;
    expect(lessons(idx).filter((l) => l.locked).length).toBe(142);
  });

  it("rejects unknown locales", async () => {
    expect((await call("/api/lessons?locale=fr")).status).toBe(400);
  });
});

describe("GET /api/lessons/:slug", () => {
  type Detail = {
    locale: string;
    fallbackLocale?: string;
    frontmatter: Record<string, unknown>;
    source: string;
  };

  it("free lesson is public, with frontmatter and raw MDX", async () => {
    const res = await call("/api/lessons/what-is-programming?locale=en");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Detail;
    expect(body.locale).toBe("en");
    expect(body.fallbackLocale).toBeUndefined();
    expect(body.frontmatter).toEqual({
      title: "What Is Programming?",
      slug: "what-is-programming",
      stage: 1,
      module: "What Is Programming",
      order: 1,
      isFree: true,
      estimatedMinutes: 10,
      description: "Meet programming, Python, and your very first program, right in the browser.",
    });
    expect(body.source).toStartWith("\n# What Is Programming?");
    expect(body.source).not.toContain("isFree:");
  });

  it("paid lesson: 403 ACCESS_REQUIRED anonymously and with an expired pass", async () => {
    for (const headers of [{}, { cookie: expired }] as Record<string, string>[]) {
      const res = await call("/api/lessons/for-loops", { headers });
      expect(res.status).toBe(403);
      const body = (await res.json()) as ErrorBody;
      expect(body.error.code).toBe("ACCESS_REQUIRED");
      expect(JSON.stringify(body)).not.toContain("range(");
    }
  });

  it("paid lesson: 200 with an active pass or as ADMIN", async () => {
    for (const cookie of [withAccess, admin]) {
      const res = await call("/api/lessons/for-loops", { headers: { cookie } });
      expect(res.status).toBe(200);
      expect(((await res.json()) as Detail).source).toContain("range(1, 6)");
    }
  });

  it("unknown slug -> 404 LESSON_NOT_FOUND; malformed slug -> 400", async () => {
    const res = await call("/api/lessons/does-not-exist");
    expect(res.status).toBe(404);
    expect(((await res.json()) as ErrorBody).error.code).toBe("LESSON_NOT_FOUND");
    expect((await call("/api/lessons/..%2F..%2Fetc")).status).toBe(400);
  });
});

describe("locale fallback through the HTTP routes", () => {
  let root: string;
  const original = process.env.CONTENT_DIR;
  const lesson = (fm: Record<string, unknown>, body: string) =>
    `---\n${Object.entries(fm)
      .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
      .join("\n")}\n---\n${body}\n`;
  const fm = { stage: 1, module: "Modul", order: 1, estimatedMinutes: 5, description: "d" };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "pyground-fallback-"));
    const put = (path: string, text: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    put(
      "id/1-x/01-m/terjemah.mdx",
      lesson({ ...fm, title: "Ada Terjemahan", slug: "terjemah", isFree: true }, "Isi ID"),
    );
    put(
      "en/1-x/01-m/terjemah.mdx",
      lesson(
        { ...fm, title: "Translated", slug: "terjemah", isFree: true, module: "Module" },
        "EN body",
      ),
    );
    put(
      "id/1-x/01-m/belum.mdx",
      lesson(
        { ...fm, title: "Belum Diterjemahkan", slug: "belum", isFree: true, order: 2 },
        "Hanya ID",
      ),
    );
    put(
      "id/2-y/01-m/berbayar.mdx",
      lesson(
        { ...fm, stage: 2, title: "Berbayar", slug: "berbayar", isFree: false },
        "Rahasia berbayar",
      ),
    );
    process.env.CONTENT_DIR = root;
  });
  afterAll(() => {
    if (original === undefined) delete process.env.CONTENT_DIR;
    else process.env.CONTENT_DIR = original;
    rmSync(root, { recursive: true, force: true });
  });

  it('detail: missing English -> Indonesian content with fallbackLocale: "id"', async () => {
    const body = (await (await call("/api/lessons/belum?locale=en")).json()) as Record<
      string,
      unknown
    >;
    expect(body).toMatchObject({ locale: "id", fallbackLocale: "id", source: "Hanya ID\n" });
    expect((body.frontmatter as { title: string }).title).toBe("Belum Diterjemahkan");
  });

  it("detail: existing English -> English, no fallbackLocale", async () => {
    const body = (await (await call("/api/lessons/terjemah?locale=en")).json()) as Record<
      string,
      unknown
    >;
    expect(body).toMatchObject({ locale: "en", source: "EN body\n" });
    expect(body.fallbackLocale).toBeUndefined();
  });

  it("index: flags only the untranslated lesson", async () => {
    const idx = (await (await call("/api/lessons?locale=en")).json()) as {
      stages: {
        modules: { lessons: { slug: string; title: string; fallbackLocale?: string }[] }[];
      }[];
    };
    const lessons = idx.stages.flatMap((s) => s.modules.flatMap((m) => m.lessons));
    expect(lessons.map((l) => [l.slug, l.title, l.fallbackLocale ?? null])).toEqual([
      ["terjemah", "Translated", null],
      ["belum", "Belum Diterjemahkan", "id"],
      ["berbayar", "Berbayar", "id"],
    ]);
  });

  it("the paywall still applies to fallback content", async () => {
    const res = await call("/api/lessons/berbayar?locale=en");
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain("Rahasia");
    const ok = await call("/api/lessons/berbayar?locale=en", { headers: { cookie: withAccess } });
    expect(await ok.json()).toMatchObject({ fallbackLocale: "id", source: "Rahasia berbayar\n" });
  });
});
