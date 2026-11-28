// Diff v3: zero-alloc Myers diff with interned line ids, cold-start tuned.
//
// Returns exactly what makefun-diff 1.0.0 returns for { old, new }: its patch
// string. Same rule, faster engine:
//  - lines are interned to small integer ids once, so the hot Myers loop and
//    the prefix/suffix trims compare ints, never strings; lines are keyed by
//    their raw part (no '\n' appended), and a last line with no newline takes
//    its id from a separate map, so it never equals a terminated line;
//  - Myers runs on one flat Int32Array V with no per-step allocation; the
//    only allocation is one small Int32Array per depth d, kept as the trace
//    the backtrack needs;
//  - the backtrack re-applies the reference's exact choice at every step
//    (furthest into the old text wins, deletion on a tie; a move past either
//    text's end is no candidate), so the edit script is the reference's own;
//  - the patch is built with one array push per line and a single join.
//
// main.ts (the kit driver) reads /input/cases.json, calls run() per case and
// writes /output/answers.json.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;
const CONTEXT = 3;

/**
 * Split a text into its lines (cut after every '\n'; a last line with no
 * '\n' is a line too; the empty text has none), intern each line to an id
 * shared across both texts, and return { ids, strs, count, bare }.
 * Lines are interned by their raw part (no '\n' appended): a line that ends
 * its text with no newline takes its id from bareIds instead, so it never
 * equals a newline-terminated line of the same content.
 */
function tokenize(text, map, bareIds) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const bare = parts[last] !== '';
  const count = last + (bare ? 1 : 0);
  const ids = new Int32Array(count);
  const strs = new Array(count);
  for (let i = 0; i < last; i++) {
    const line = parts[i];
    let id = map.get(line);
    if (id === undefined) {
      id = map.size;
      map.set(line, id);
    }
    ids[i] = id;
    strs[i] = line;
  }
  if (bare) {
    const line = parts[last];
    let id = bareIds.get(line);
    if (id === undefined) {
      id = 1000000000 + bareIds.size;
      bareIds.set(line, id);
    }
    ids[last] = id;
    strs[last] = line;
  }
  return { ids, strs, count, bare };
}

/**
 * The edit script of A[0..n) into B[0..m) as [{ kind, count }] runs, in
 * order, by the reference's rule: common prefix, then common suffix, then
 * Myers's greedy search between them.
 */
function editRuns(A, B, n, m) {
  // Common prefix, then common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;

  const a = A.subarray(prefix, n - suffix);
  const b = B.subarray(prefix, m - suffix);
  const N = a.length;
  const M = b.length;

  const mid = myersRuns(a, b, N, M);

  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  for (const r of mid) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === r[0]) last[1] += r[1];
    else runs.push([r[0], r[1]]);
  }
  if (suffix > 0) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === KEEP) last[1] += suffix;
    else runs.push([KEEP, suffix]);
  }
  return runs;
}

/** Myers's greedy search on the trimmed region; returns [{ kind, count }]. */
function myersRuns(A, B, N, M) {
  const maxD = N + M;
  const off = maxD + 1;
  // V[k] = furthest old-lines-consumed on diagonal k after d edits; -1 = no path.
  const V = new Int32Array(2 * maxD + 3).fill(-1);
  const trace = new Array(maxD + 1);

  // d = 0: the initial snake from (0, 0).
  let x = 0;
  while (x < N && x < M && A[x] === B[x]) x++;
  V[off] = x;
  const t0 = new Int32Array(1);
  t0[0] = x;
  trace[0] = t0;
  if (x >= N && x >= M) return [[KEEP, N]];

  let D = -1;
  let endK = 0;
  outer: for (let d = 1; d <= maxD; d++) {
    for (let k = -d; k <= d; k += 2) {
      const km = k - 1;
      const kp = k + 1;
      const xDelPrev = V[off + km];
      const xInsPrev = V[off + kp];
      // A move past either text's end is no candidate.
      const delValid = xDelPrev >= 0 && xDelPrev < N;
      const insValid = xInsPrev >= 0 && xInsPrev - kp < M;
      if (!delValid && !insValid) {
        V[off + k] = -1;
        continue;
      }
      // Furthest into the old text wins; deletion on a tie.
      let nx;
      if (delValid && (!insValid || xDelPrev + 1 >= xInsPrev)) nx = xDelPrev + 1;
      else nx = xInsPrev;
      let y = nx - k;
      while (nx < N && y < M && A[nx] === B[y]) {
        nx++;
        y++;
      }
      V[off + k] = nx;
      if (nx >= N && y >= M) {
        D = d;
        endK = k;
        break outer;
      }
    }
    const row = new Int32Array(2 * d + 1);
    row.set(V.subarray(off - d, off + d + 1));
    trace[d] = row;
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Backtrack from (N, M), re-applying the forward choice at every depth.
  const rev = []; // [keep, kind] steps, last first
  x = N;
  let y = M;
  for (let d = D; d >= 1; d--) {
    const k = x - y;
    const row = trace[d - 1];
    const base = d - 1;
    const km = k - 1;
    const kp = k + 1;
    const xDelPrev = km >= -base && km <= base ? row[km + base] : -1;
    const xInsPrev = kp >= -base && kp <= base ? row[kp + base] : -1;
    const delValid = xDelPrev >= 0 && xDelPrev < N;
    const insValid = xInsPrev >= 0 && xInsPrev - kp < M;
    let prevX;
    let prevY;
    let kind;
    if (delValid && (!insValid || xDelPrev + 1 >= xInsPrev)) {
      kind = DELETE;
      prevX = xDelPrev;
      prevY = xDelPrev - km;
    } else {
      kind = INSERT;
      prevX = xInsPrev;
      prevY = xInsPrev - kp;
    }
    const landX = kind === DELETE ? prevX + 1 : prevX;
    const keep = x - landX;
    rev.push([keep, kind]);
    x = prevX;
    y = prevY;
  }
  // The initial snake's keeps, then each step in forward order: its move,
  // then the snake that follows it.
  const runs = [];
  if (x > 0) runs.push([KEEP, x]);
  for (let i = rev.length - 1; i >= 0; i--) {
    const [keep, kind] = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += 1;
    else runs.push([kind, 1]);
    if (keep > 0) runs.push([KEEP, keep]);
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line, bare) {
  return bare ? `${op}${line}\n%\n` : `${op}${line}\n`;
}

/** make.fun's own patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const map = new Map();
  const bareIds = new Map();
  const a = tokenize(input.old, map, bareIds);
  const b = tokenize(input.new, map, bareIds);
  const n = a.count;
  const m = b.count;
  const A = a.ids;
  const B = b.ids;
  const SA = a.strs;
  const SB = b.strs;
  const aBare = a.bare;
  const bBare = b.bare;
  const runs = editRuns(A, B, n, m);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const [kind, count] of runs) {
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', SA[at], aBare && at === n - 1));
      for (let i = 0; i < c.dels; i++) out.push(written('-', SA[c.o + i], aBare && c.o + i === n - 1));
      for (let i = 0; i < c.ins; i++) out.push(written('+', SB[c.p + i], bBare && c.p + i === m - 1));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', SA[at], aBare && at === n - 1));
  }
  return out.join('');
}
