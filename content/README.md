# Lesson content

```
content/<locale>/<n-stage>/<nn-module>/<slug>.mdx     locale: id (source of truth) | en
```

- Every lesson exists in `id/`. `en/` is optional per lesson; missing translations fall back to
  Indonesian and the API adds `"fallbackLocale": "id"`.
- File name = `slug` (kebab-case), identical in both locales and in the same folders.
- Folder prefixes set the order of stages and modules; `order` sorts lessons inside a module.
- The API refuses to start if content is invalid (bad frontmatter, slug mismatch, English-only
  lesson, or an English file whose `slug`/`stage`/`order`/`isFree`/`estimatedMinutes` differ
  from the Indonesian one). Run `bun test tests/lessons.test.ts` after editing; it also checks
  that every `<Playground initialCode>` is valid Python.
- Inside `initialCode`, avoid backslashes (`\n`) and `${`: the template literal would eat them.
- Prettier ignores this folder on purpose (it breaks Python indentation inside template strings).

## Frontmatter (all keys required, no others)

```yaml
title: Apa Itu Pemrograman?          # localized
slug: what-is-programming            # same in id and en
stage: 1                             # 1-7, must match the stage folder
module: Apa Itu Pemrograman          # localized module title (shown in the course index)
order: 1                             # position inside the module
isFree: true                         # decides the paywall; must match across locales
estimatedMinutes: 10
description: One sentence, localized.
```

## Components (rendered by pyground-web)

| Component | Props |
| --- | --- |
| `<Playground initialCode={\`...\`} />` | Python run in the browser. Use a template literal for multi-line code. |
| `<Playground expectError initialCode={\`...\`} />` | Code with a deliberate error for the learner to fix (skipped by the valid-Python test). `expectError` must come first. |
| `<Playground initialCode={\`...\`} files={{ "templates/index.html": \`...\` }} />` | Extra files next to `main.py`, each in its own editor tab (HTML highlighted). Before each run they are written into a fresh folder that becomes the working directory, so `Flask(__name__)` finds `templates/` and `render_template()` works as on the learner's computer. `initialCode` must come before `files` (and right after `expectError`). |
| `<Quiz questions={[{ question, options: string[], answer: index, explanation }]} />` | Multiple choice. Add `code: \`...\`` to a question for "predict the output": the snippet shows above the options. |
| `<Callout type="tip\|warning\|info">…</Callout>` | Markdown children. |
| `<AnimatedDiagram name="…" caption="…" />` | `name` selects a diagram built in the web app. |
| `<CodeTrace caption="…" code={\`...\`} files?={{…}} input?={["…"]} steps={[{ line, say, vars?, out?, error? }]} />` | Steps through a program line by line, showing the running line, the variables, and the output. `line` is 1-based; `say` narrates the step; `vars` maps a Python expression (`total`, `dog.name`, `len(items)`) to its `repr` after the line runs; earlier values stay on screen and must stay true, so update one when it changes and set it to `null` once it stops existing (a function's locals after it returns); `out` is what the line prints, without the final newline (an `input()` line shows `prompt + answer`); `error` is the exception the line raises. A line that calls one of your functions can have two steps: the call, and the result landing once the function returns. `input` feeds `input()`; `files` (shown under the code) are written next to it, as in a Playground. `bun test tests/code-traces.test.ts` runs every trace in real Python (no database needed): steps must follow the real order (you may skip lines that print nothing), and together they must show everything the program prints. Every lesson except checkpoints needs a `CodeTrace` or `AnimatedDiagram`. |
| `<Exercise type="guided\|challenge\|apply" title steps? starter? tests hints? solution reflect?>task (markdown)</Exercise>` | Hands-on problem with a "Check answer" button. `tests`: `[{ input?: string[], output }]`, compared to the printed output exactly (input() prompts are not printed during a check; trailing spaces/blank lines ignored). guided: `steps`, every test shown. challenge: no steps, only the first test shown, the rest hidden (cover an edge case). Hints open one at a time; the `solution` unlocks after one check; `reflect` shows once all tests pass. `bun test tests/lessons.test.ts` runs every solution against its tests and checks the starter doesn't already pass; every Stage 1–3 lesson (except projects) needs one of each type. `htmlOutput`: for exercises that print HTML from templates; the check ignores indentation and blank lines (each line trimmed, empty lines dropped), so templates can be written across lines as usual. `files` / `solutionFiles`: extra files (e.g. templates) as tabs next to `main.py`: `files` is what the learner starts with (usually empty strings), `solutionFiles` goes with `solution` in the tests. `apply`: no help at all (no `steps`, `hints` or `starter`; the editor starts empty), and the `solution` only unlocks once every test passes. Every module ends with a `checkpoint-<topic>.mdx` lesson (title "Uji Kemampuan" / "Skill Check") holding only `apply` exercises, except projects (mini project, Stage 2/3 projects, the Flask capstone) and the Flask modules with nothing runnable (`how-the-web-works`, `deployment`). |
| `<TerminalBlock command="…" output={\`...\`} />` | `output` optional. |
| `<WebPlayground html={\`...\`} css={\`...\`} />` | Stages 4-5 (HTML & CSS): an index.html editor (plus a style.css tab when `css` is given) with the page rendered next to it, updated as the learner types. No Python. The CSS only applies when the HTML links it with `<link rel="stylesheet" href="style.css">`, as on a real site. `html` must come first. **Tailwind** (Stage 5): a page that includes Tailwind's Play CDN line `<script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4"></script>` gets the CSS Tailwind v4 generates for its `class` attributes (plus its own `<style type="text/tailwindcss">` blocks, e.g. `@theme`), compiled in the browser; no script runs and nothing is fetched. Without that line, utility classes do nothing, as on a real site. |
| `<PageTrace caption="…" steps={[{ say, html?, css? }]} />` | Stages 4-5's animation (Tailwind works as in WebPlayground): a page built up step by step, the HTML/CSS so far next to the rendered page, new lines highlighted. A step without `html`/`css` keeps the previous one; the first step needs `html`. Counts as the lesson's animation. |
| `<Exercise … checks={[{ name, selector, count?, text?, attr?, style? }]}>` | Stage 4-5 exercises: `checks` instead of `tests`. `starter`/`solution` are index.html; `files`/`solutionFiles` may only hold `style.css`. Each check finds `selector` in the rendered page: it must match (exactly `count` elements when given; `count: 0` = must not exist), and one match must have the `text` (spaces squashed), the exact `attr` values and the computed `style` values (longhand properties such as `padding-top`, `background-color`; written like CSS: `"teal"`, `"16px"`, `"bold"`, compared after the browser computes both). `name` is the requirement as the learner reads it (`backticks` = code), unique per exercise. Every check is listed up front. `bun test` checks their shape only: grading needs a real browser (computed CSS), so run every `solution` (must pass) and `starter` (must not) through pyground-web's `gradeWeb` in a browser before publishing. Tailwind checks: compare computed styles against theme variables (`"background-color": "var(--color-teal-600)"`, `"padding-top": "1rem"` for `p-4`); every theme variable is defined on every Tailwind page, so the starter can't pass by accident. Check that a class is present with `[class~="md:flex"]` (responsive and state variants like `md:`/`hover:` don't show in a check, which sees one width and no hover). |
| `<FileTree>{\`tree text\`}</FileTree>` | Plain text tree. |
