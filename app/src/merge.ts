/**
 * Line-based three-way merge, like `git merge-file`: changes made on only one
 * side are taken; overlapping changes that differ become conflict markers.
 */

/** Split keeping line endings, so joining gives the text back exactly. */
function lines(text: string): string[] {
  return text === "" ? [] : text.split(/(?<=\n)/);
}

// shortcut: Myers keeps one V array per edit step, so very different texts are refused; use a linear-space diff if that bites.
const MAX_EDITS = 4000;

/** For each line of `a`, the index of the line of `b` it matches, or -1 (Myers diff). */
function matches(a: string[], b: string[]): number[] | null {
  const n = a.length, m = b.length, max = n + m, off = max + 1;
  const map = new Array<number>(n).fill(-1);
  const trace: Int32Array[] = [];
  let v = new Int32Array(2 * max + 3);
  let found = -1;
  for (let d = 0; d <= Math.min(max, MAX_EDITS) && found < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) x++, y++;
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
  }
  if (found < 0) return null;
  // Walk back through the steps, recording the diagonal (matching) runs.
  let x = n, y = m;
  for (let d = found; d >= 0; d--) {
    const pv = trace[d], k = x - y;
    const prevK = d === 0 ? 0 : k === -d || (k !== d && pv[off + k - 1] < pv[off + k + 1]) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : pv[off + prevK];
    const startX = d === 0 ? 0 : prevK === k + 1 ? prevX : prevX + 1;
    while (x > startX) map[--x] = --y;
    x = prevX;
    y = prevX - prevK;
  }
  return map;
}

export interface Merged {
  text: string;
  conflicts: number;
}

/** Merge `mine` and `theirs`, both edited from `base`. Null if the texts differ too much to diff. */
export function merge3(base: string, mine: string, theirs: string, mineLabel = "mine", theirsLabel = "theirs"): Merged | null {
  const o = lines(base), a = lines(mine), b = lines(theirs);
  const ma = matches(o, a), mb = matches(o, b);
  if (!ma || !mb) return null;
  const out: string[] = [];
  let conflicts = 0;
  const same = (x: string[], y: string[]) => x.length === y.length && x.every((l, i) => l === y[i]);
  const eol = (ls: string[]) => (ls.length && !ls[ls.length - 1].endsWith("\n") ? "\n" : "");
  let i = 0, ia = 0, ib = 0;
  for (;;) {
    // Lines unchanged on both sides.
    while (i < o.length && ma[i] === ia && mb[i] === ib) out.push(o[i++]), ia++, ib++;
    if (i >= o.length && ia >= a.length && ib >= b.length) break;
    // The next base line both sides kept ends this changed region.
    let j = i;
    while (j < o.length && (ma[j] < 0 || mb[j] < 0)) j++;
    const ea = j < o.length ? ma[j] : a.length, eb = j < o.length ? mb[j] : b.length;
    const ro = o.slice(i, j), ra = a.slice(ia, ea), rb = b.slice(ib, eb);
    if (same(ra, ro)) out.push(...rb);
    else if (same(rb, ro) || same(ra, rb)) out.push(...ra);
    else {
      conflicts++;
      out.push(`<<<<<<< ${mineLabel}\n`, ...ra, `${eol(ra)}=======\n`, ...rb, `${eol(rb)}>>>>>>> ${theirsLabel}\n`);
    }
    i = j, ia = ea, ib = eb;
  }
  return { text: out.join(""), conflicts };
}
