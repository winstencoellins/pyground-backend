/** Reads the props of every <tag …> in an MDX source. Prop values are JS (our own content), so eval is fine. */
export function componentProps<T>(source: string, tag: string): T[] {
  const found: T[] = [];
  for (const m of source.matchAll(new RegExp(`<${tag}\\b`, "g"))) {
    const props: Record<string, unknown> = {};
    let i = m.index! + m[0].length;
    for (;;) {
      while (/\s/.test(source[i]!)) i++;
      if (source[i] === ">" || source.startsWith("/>", i)) break;
      const name = /^[A-Za-z]+/.exec(source.slice(i))![0];
      i += name.length + 1; // skip `name=`
      const start = i;
      if (source[i] === '"') i = source.indexOf('"', i + 1) + 1;
      else {
        // Balanced { … }, skipping over strings and template literals.
        let depth = 0;
        do {
          const c = source[i]!;
          if (c === '"' || c === "'" || c === "`") {
            i++;
            while (source[i] !== c) i += source[i] === "\\" ? 2 : 1;
          } else if ("{[(".includes(c)) depth++;
          else if ("}])".includes(c)) depth--;
          i++;
        } while (depth > 0);
      }
      const raw = source.slice(start, i);
      props[name] = raw.startsWith('"')
        ? JSON.parse(raw)
        : new Function(`return (${raw.slice(1, -1)})`)();
    }
    found.push(props as T);
  }
  return found;
}
