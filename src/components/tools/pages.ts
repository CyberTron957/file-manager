// Page-selection helpers shared by the PDF dialogs. Indexes are 0-based
// internally; everything the user reads or types is 1-based.

/** 0-based indexes → "1–3, 5, 8–9" style text (ASCII hyphen, 1-based). */
export function formatPages(idx: Iterable<number>): string {
  const s = [...new Set(idx)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < s.length; i++) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++;
    parts.push(j > i ? `${s[i] + 1}-${s[j] + 1}` : `${s[i] + 1}`);
    i = j;
  }
  return parts.join(', ');
}

/**
 * "1-3, 5, 9-" → sorted unique 0-based indexes. Accepts en/em dashes,
 * open ranges ("9-" = to the end, "-3" = from the start), "last",
 * "all", "odd" and "even". Throws an Error with a readable message.
 */
export function parsePages(spec: string, count: number): number[] {
  const out = new Set<number>();
  const num = (t: string): number => {
    if (t === 'last' || t === 'end') return count;
    const n = Number(t);
    if (!Number.isInteger(n) || n < 1) throw new Error(`"${t}" isn't a page number`);
    if (n > count) throw new Error(`there's no page ${n} — the PDF has ${count}`);
    return n;
  };
  for (const raw of spec.toLowerCase().replace(/[–—]/g, '-').split(/[,;]+/)) {
    const part = raw.trim().replace(/\s+/g, '');
    if (!part) continue;
    if (part === 'all') { for (let i = 0; i < count; i++) out.add(i); continue; }
    if (part === 'odd' || part === 'even') {
      for (let i = part === 'odd' ? 0 : 1; i < count; i += 2) out.add(i);
      continue;
    }
    const m = part.match(/^([^-]*)-([^-]*)$/);
    const [lo, hi] = m ? [m[1] ? num(m[1]) : 1, m[2] ? num(m[2]) : count] : [num(part), num(part)];
    if (hi < lo) throw new Error(`"${raw.trim()}" runs backwards`);
    for (let p = lo; p <= hi; p++) out.add(p - 1);
  }
  return [...out].sort((a, b) => a - b);
}

/** Cut after page i (0-based) for every i in `cuts` → contiguous groups. */
export function groupsFromCuts(count: number, cuts: Iterable<number>): number[][] {
  const set = new Set(cuts);
  const groups: number[][] = [];
  let cur: number[] = [];
  for (let i = 0; i < count; i++) {
    cur.push(i);
    if (set.has(i) && i < count - 1) { groups.push(cur); cur = []; }
  }
  if (cur.length) groups.push(cur);
  return groups;
}

/** Cuts for "every n pages". */
export function cutsEvery(count: number, n: number): Set<number> {
  const cuts = new Set<number>();
  if (n >= 1) for (let i = n - 1; i < count - 1; i += n) cuts.add(i);
  return cuts;
}

/** Groups → "1-3, 4, 5-9" (the backend's split "ranges" spec). */
export function groupsSpec(groups: number[][]): string {
  return groups.map(g => (g.length > 1 ? `${g[0] + 1}-${g[g.length - 1] + 1}` : `${g[0] + 1}`)).join(', ');
}

/** Short human label: "pages 1–3", "page 5". */
export function pagesLabel(g: number[]): string {
  if (!g.length) return 'no pages';
  const txt = formatPages(g).replace(/-/g, '–');
  return g.length === 1 ? `page ${txt}` : `pages ${txt}`;
}
