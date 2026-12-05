"""Checks every <CodeTrace> against real Python (run by code-traces.test.ts).

Reads [[name, {code, steps, input?}], ...] from stdin and prints one line per mismatch.
Each executed line of main.py becomes a record: its line number, what it printed (output of
functions it calls goes to their own lines), the exception it raised, and the value of every
`vars` expression just after it ran. Every value on screen must stay true at every step:
a value of null takes a variable off screen (a function's locals once it returns). A line that calls a function of main.py gets a second
record when the function returns: one step for the call, another for the result landing. The steps must be those records in order (skipping
lines is fine), and together they must show everything the program prints.
"""

import builtins, io, json, os, sys, tempfile


def run(code, inputs, keys, files=None):
    records, owner, pending = [], [], {}

    class Out(io.TextIOBase):
        def write(self, s):
            if owner and owner[-1] is not None:
                owner[-1]["out"] += s
            return len(s)

    def fake_input(prompt=""):
        if not inputs:
            raise RuntimeError("the code asks for more input than the trace's `input` gives")
        value = inputs.pop(0)
        sys.stdout.write(f"{prompt}{value}\n")  # show the prompt and the typed answer like a terminal
        return value

    def snapshot(frame, rec):
        for k in keys:
            try:
                rec["vars"][k] = repr(eval(k, frame.f_globals, frame.f_locals))
            except Exception:
                pass

    def tracer(frame, event, arg):
        if frame.f_code.co_filename != "main.py":
            return None
        caller = frame.f_back
        if event == "call":
            if caller in pending:  # the calling line's state before the call
                snapshot(caller, pending.pop(caller))
            owner.append(None)
            return tracer
        if event == "exception":
            rec = owner[-1]
            if rec is not None and rec["error"] is None and arg[0] not in (StopIteration, GeneratorExit):
                rec["error"] = arg[0].__name__
            return tracer
        rec = pending.pop(frame, None)
        if rec:
            snapshot(frame, rec)
        if event == "line":
            rec = {"line": frame.f_lineno, "out": "", "error": None, "vars": {}}
            records.append(rec)
            pending[frame] = rec
            owner[-1] = rec
        elif event == "return":
            owner.pop()
            if owner and caller is not None and caller.f_code.co_filename == "main.py":
                # Back in the calling line: a new record, so a step can show the returned value land.
                rec = {"line": caller.f_lineno, "out": "", "error": None, "vars": {}}
                records.append(rec)
                pending[caller] = rec
                owner[-1] = rec
        return tracer

    cwd, saved_input, saved_out = os.getcwd(), builtins.input, sys.stdout
    with tempfile.TemporaryDirectory() as tmp:  # file lessons write files: keep them out of the repo
        os.chdir(tmp)
        for path, text in (files or {}).items():  # e.g. templates/index.html, like the playground
            os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                f.write(text.strip())  # the playground trims files too
        builtins.input, sys.stdout = fake_input, Out()
        sys.settrace(tracer)
        try:
            # Flask(__name__) finds templates/ next to __main__'s file: point it at the temp folder, like the playground.
            sys.modules["__main__"].__file__ = os.path.join(tmp, "main.py")
            exec(compile(code, "main.py", "exec"), {"__name__": "__main__"})
        except BaseException:
            pass  # recorded on the line that raised
        finally:
            sys.settrace(None)
            builtins.input, sys.stdout = saved_input, saved_out
            os.chdir(cwd)
    return records


def check(name, trace):
    code, steps = trace["code"], trace["steps"]
    lines = code.split("\n")
    keys = sorted({k for s in steps for k in s.get("vars", {})})
    records = run(code, list(trace.get("input", [])), keys, trace.get("files"))
    problems, i, shown = [], 0, {}
    for n, step in enumerate(steps, 1):
        where = f"{name}, step {n} (line {step.get('line')})"
        if not step.get("say"):
            problems.append(f"{where}: needs a `say`")
        if not 1 <= step.get("line", 0) <= len(lines):
            problems.append(f"{where}: no such line")
            return problems
        want = step.get("vars", {})
        j = next(
            (j for j in range(i, len(records))
             if records[j]["line"] == step["line"]
             and all((k not in records[j]["vars"]) if v is None else records[j]["vars"].get(k) == v for k, v in want.items())),
            None,
        )
        if j is None:
            later = [r for r in records[i:] if r["line"] == step["line"]]
            got = f"after it runs: {later[0]['vars']}" if later else "Python never runs this line here"
            problems.append(f"{where}: expected vars {want}, {got}")
            return problems
        for skipped in records[i:j]:
            if skipped["out"]:
                problems.append(f"{where}: line {skipped['line']} printed {skipped['out']!r} before it; add a step for it")
        rec = records[j]
        printed = rec["out"][:-1] if rec["out"].endswith("\n") else rec["out"]
        if rec["out"] and printed != step.get("out"):
            problems.append(f"{where}: out should be {printed!r}, not {step.get('out')!r}")
        elif not rec["out"] and "out" in step:
            problems.append(f"{where}: the line prints nothing; remove `out`")
        if rec["error"] != step.get("error"):
            problems.append(f"{where}: error should be {rec['error']!r}, not {step.get('error')!r}")
        for k, v in want.items():
            if v is None:
                shown.pop(k, None)
            else:
                shown[k] = v
        # Everything still on screen must still be true: values carried over from earlier steps included.
        for k, v in list(shown.items()):
            if k not in want and rec["vars"].get(k) != v:
                del shown[k]  # report it once
                now = rec["vars"].get(k)
                fix = f"update it to {now!r}" if now is not None else "it no longer exists: set it to null"
                problems.append(f"{where}: still shows {k} = {v} but it's {now or 'gone'} now; {fix}")
                fixes.append({"name": name, "step": n, "key": k, "value": now})
        i = j + 1
    for rest in records[i:]:
        if rest["out"]:
            problems.append(f"{name}: line {rest['line']} prints {rest['out']!r} after the last step; add a step for it")
    return problems


fixes = []  # with --fixes: stale values as JSON, for a script to patch into the steps
for name, trace in json.load(sys.stdin):
    for p in check(name, trace):
        if "--fixes" not in sys.argv:
            print(p)
if "--fixes" in sys.argv:
    print(json.dumps(fixes))
