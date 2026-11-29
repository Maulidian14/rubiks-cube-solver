// Two-phase Rubik's Cube solver (Kociemba-style), written from scratch.
//
// A set holds 10 scrambled cubes; this program answers all of them in one
// run, inside a single 60-second wall budget, deterministically: every
// search is bounded by node counts, never by the clock, so two runs on the
// same set write identical bytes.
//
// Scoring is by solution length in the half-turn metric (par = scramble
// length - 2, i.e. 14..16): solved earns 200 + 800 * min(1, par/moves)^2
// points per cube. So after a first solution (<= 22 moves) is found for a
// cube, the solver keeps searching for shorter ones within a fixed node
// budget. The house baseline stops at its first solution of <= 22 moves
// (about 21.8 moves on average); this solver aims well below that.
//
// Method: phase 1 brings the cube into the subgroup G1 (all corners and
// edges oriented, the four middle-slice edges in the middle layer) with
// coordinates (corner twist 2187, edge flip 2048, slice 495) and two
// pruning tables; phase 2 solves inside G1 with coordinates (corner
// permutation 40320, U/D edge permutation 40320, slice permutation 24)
// and two more pruning tables. All tables are generated at startup by
// breadth-first search from the solved state. No tables are shipped, no
// network is used, no clock is read.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- cube model
// Faces U, R, F, D, L, B; a cubie state is (cp, co) for the 8 corners and
// (ep, eo) for the 12 edges. Corner order: URF UFL ULB UBR DFR DLF DBL DRB.
// Edge order: UR UF UL UB DR DF DL DB FR FL BL BR. A move is face*3+power
// (power 0 quarter turn, 1 half turn, 2 counter-quarter).

const FACES = 'URFDLB';

// The six clockwise quarter turns, as cubie permutations + orientation
// deltas (the competition's move definitions: applying a move m to a cube
// sends the cubie at position m.cp[i] to position i, adding m.co[i]).
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // U
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2],
    ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // R
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0],
    ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] }, // F
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // D
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0],
    ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // L
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1],
    ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] }, // B
];

// All 18 moves (face*3+power), each composed from quarter turns.
const MOVE = [];
for (let f = 0; f < 6; f++) {
  let cp = [0, 1, 2, 3, 4, 5, 6, 7];
  let co = [0, 0, 0, 0, 0, 0, 0, 0];
  let ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  let eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let p = 0; p < 3; p++) {
    const b = BASIC[f];
    const ncp = new Array(8); const nco = new Array(8);
    const nep = new Array(12); const neo = new Array(12);
    for (let i = 0; i < 8; i++) { ncp[i] = cp[b.cp[i]]; nco[i] = (co[b.cp[i]] + b.co[i]) % 3; }
    for (let i = 0; i < 12; i++) { nep[i] = ep[b.ep[i]]; neo[i] = (eo[b.ep[i]] + b.eo[i]) % 2; }
    cp = ncp; co = nco; ep = nep; eo = neo;
    MOVE.push({ cp: cp.slice(), co: co.slice(), ep: ep.slice(), eo: eo.slice() });
  }
}
// Inverse of each move: quarter <-> counter-quarter, half is its own.
const MOVE_INV = [];
for (let m = 0; m < 18; m++) MOVE_INV[m] = m % 3 === 1 ? m : (m % 3 === 0 ? m + 2 : m - 2);
const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];
// Opposite face pairs (U/D, R/L, F/B): these commute, so a move sequence
// never needs the lower face after the higher one.
const OPP = [3, 4, 5, 0, 1, 2];
// Phase-2 moves: U U2 U' D D2 D' R2 L2 F2 B2 (quarter turns of U/D, half
// turns of R/L/F/B keep the cube inside G1).
const P2 = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];

// Facelet layout of the 54-letter input string (Kociemba order U R F D L B).
const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// Parse a 54-letter facelet string into a cubie state, or null.
function fromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const cp = new Array(8); const co = new Array(8);
  const ep = new Array(12); const eo = new Array(12);
  const seenC = new Set(); const seenE = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j); cp[i] = j; co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]]; const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) { j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a); o = 1; }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j); ep[i] = j; eo[i] = o;
  }
  return { cp, co, ep, eo };
}

// Facelet string of a cubie state (used only by the self-test).
function toFacelets(c) {
  const out = new Array(54);
  for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
  for (let i = 0; i < 8; i++) for (let n = 0; n < 3; n++)
    out[CORNER_FACELET[i][(n + c.co[i]) % 3]] = CORNER_COLOR[c.cp[i]][n];
  for (let i = 0; i < 12; i++) for (let n = 0; n < 2; n++)
    out[EDGE_FACELET[i][(n + c.eo[i]) % 2]] = EDGE_COLOR[c.ep[i]][n];
  return out.join('');
}

// ---------------------------------------------------------------- coordinates
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const BINOM = [];
for (let n = 0; n <= 12; n++) {
  BINOM[n] = [];
  for (let k = 0; k <= 12; k++) BINOM[n][k] = (k === 0 || k === n) ? 1 : (k > n ? 0 : BINOM[n - 1][k - 1] + BINOM[n - 1][k]);
}
const Cnk = (n, k) => (k < 0 || k > n || n < 0) ? 0 : BINOM[n][k];

// Corner orientation: base-3 number of co[0..6]; co[7] follows from the sum.
const twistOf = (co) => ((((((co[0] * 3 + co[1]) * 3 + co[2]) * 3 + co[3]) * 3 + co[4]) * 3 + co[5]) * 3 + co[6]);
function twistToCo(t) {
  const co = new Array(8); let s = 0;
  for (let i = 6; i >= 0; i--) { co[i] = t % 3; s += co[i]; t = (t / 3) | 0; }
  co[7] = (3 - (s % 3)) % 3;
  return co;
}
// Edge orientation: 11-bit number of eo[0..10]; eo[11] follows from parity.
const flipOf = (eo) => {
  let v = 0;
  for (let i = 0; i < 11; i++) v = v * 2 + eo[i];
  return v;
};
function flipToEo(f) {
  const eo = new Array(12); let s = 0;
  for (let i = 10; i >= 0; i--) { eo[i] = f % 2; s += eo[i]; f = (f / 2) | 0; }
  eo[11] = s % 2;
  return eo;
}
// Slice: which 4 of the 12 edge slots hold a middle-slice edge (ep >= 8).
// Ranked so the solved state is 0: with sorted positions p0<p1<p2<p3 and
// q_i = 11 - p_{3-i}, index = sum C(q_i, i+1).
function sliceRank(pos) {
  let idx = 0;
  for (let i = 0; i < 4; i++) idx += Cnk(11 - pos[3 - i], i + 1);
  return idx;
}
function sliceOf(ep) {
  const pos = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) pos.push(i);
  return sliceRank(pos);
}
function sliceToPos(s) {
  const pos = new Array(4); let rem = s;
  for (let i = 3; i >= 0; i--) {
    let q = i; // smallest q with C(q, i+1) possibly > 0 is i (C(i, i+1) = 0)
    while (Cnk(q + 1, i + 1) <= rem) q++;
    rem -= Cnk(q, i + 1);
    pos[3 - i] = 11 - q;
  }
  return pos;
}
// Permutation coordinates: Lehmer code (factorial number system).
function permToIndex(a) {
  const n = a.length; let idx = 0;
  for (let i = 0; i < n - 1; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (a[j] < a[i]) c++;
    idx += c * FACT[n - 1 - i];
  }
  return idx;
}
function indexToPerm(idx, n) {
  const rem = [];
  for (let i = 0; i < n; i++) rem.push(i);
  const a = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const d = (idx / f) | 0;
    idx -= d * f;
    a[i] = rem.splice(d, 1)[0];
  }
  return a;
}
// Phase-2 coordinates of a cubie state (only valid inside G1).
const cornerPermOf = (cp) => permToIndex(cp);
const edgePermOf = (ep) => permToIndex(ep.slice(0, 8)); // UD edges, slots 0..7
const slicePermOf = (ep) => permToIndex([ep[8] - 8, ep[9] - 8, ep[10] - 8, ep[11] - 8]);

// ---------------------------------------------------------------- move tables
// twistMove[twist*18+m], flipMove[flip*18+m], sliceMove[slice*18+m].
const TWIST_N = 2187, FLIP_N = 2048, SLICE_N = 495;
const twistMove = new Uint16Array(TWIST_N * 18);
const flipMove = new Uint16Array(FLIP_N * 18);
const sliceMove = new Uint16Array(SLICE_N * 18);
{
  for (let t = 0; t < TWIST_N; t++) {
    const co = twistToCo(t);
    for (let m = 0; m < 18; m++) {
      const mv = MOVE[m]; const nc = new Array(8);
      for (let i = 0; i < 8; i++) nc[i] = (co[mv.cp[i]] + mv.co[i]) % 3;
      twistMove[t * 18 + m] = twistOf(nc);
    }
  }
  for (let f = 0; f < FLIP_N; f++) {
    const eo = flipToEo(f);
    for (let m = 0; m < 18; m++) {
      const mv = MOVE[m]; const ne = new Array(12);
      for (let i = 0; i < 12; i++) ne[i] = (eo[mv.ep[i]] + mv.eo[i]) % 2;
      flipMove[f * 18 + m] = flipOf(ne);
    }
  }
  for (let s = 0; s < SLICE_N; s++) {
    const pos = sliceToPos(s);
    const isSlice = new Array(12).fill(false);
    for (const p of pos) isSlice[p] = true;
    for (let m = 0; m < 18; m++) {
      const mv = MOVE[m]; const np = [];
      for (let i = 0; i < 12; i++) if (isSlice[mv.ep[i]]) np.push(i);
      sliceMove[s * 18 + m] = sliceRank(np);
    }
  }
}
// Phase-2 move tables: cornerMove2[cp*10+k], edgeMove2[ep*10+k],
// slicePermMove2[sp*10+k] over the 10 phase-2 moves.
const cornerMove2 = new Uint16Array(40320 * 10);
const edgeMove2 = new Uint16Array(40320 * 10);
const slicePermMove2 = new Uint16Array(24 * 10);
{
  for (let c = 0; c < 40320; c++) {
    const cp = indexToPerm(c, 8);
    for (let k = 0; k < 10; k++) {
      const mv = MOVE[P2[k]]; const nc = new Array(8);
      for (let i = 0; i < 8; i++) nc[i] = cp[mv.cp[i]];
      cornerMove2[c * 10 + k] = permToIndex(nc);
    }
  }
  for (let e = 0; e < 40320; e++) {
    const ep = indexToPerm(e, 8);
    for (let k = 0; k < 10; k++) {
      const mv = MOVE[P2[k]]; const ne = new Array(8);
      for (let i = 0; i < 8; i++) ne[i] = ep[mv.ep[i]];
      edgeMove2[e * 10 + k] = permToIndex(ne);
    }
  }
  for (let s = 0; s < 24; s++) {
    const sp = indexToPerm(s, 4);
    for (let k = 0; k < 10; k++) {
      const mv = MOVE[P2[k]]; const ns = new Array(4);
      for (let i = 0; i < 4; i++) ns[i] = sp[mv.ep[8 + i] - 8];
      slicePermMove2[s * 10 + k] = permToIndex(ns);
    }
  }
}

// ---------------------------------------------------------------- pruning tables
// Breadth-first search from the solved state; entry = fewest moves to the
// goal coordinate, 255 = unseen. prun1a: (slice, twist); prun1b: (slice,
// flip); prun2a: (slicePerm, cornerPerm); prun2b: (slicePerm, edgePerm).
function bfsPrune(size, start, moves, nextFn) {
  const table = new Uint8Array(size).fill(255);
  const queue = new Int32Array(size);
  table[start] = 0;
  queue[0] = start;
  let head = 0, tail = 1;
  while (head < tail) {
    const cur = queue[head++];
    const d = table[cur];
    for (let k = 0; k < moves.length; k++) {
      const nxt = nextFn(cur, moves[k]);
      if (table[nxt] === 255) { table[nxt] = d + 1; queue[tail++] = nxt; }
    }
  }
  return table;
}
const ALL18 = Array.from({ length: 18 }, (_, i) => i);
const ALL10 = Array.from({ length: 10 }, (_, i) => i);
const prun1a = bfsPrune(SLICE_N * TWIST_N, 0, ALL18, (cur, m) => {
  const s = (cur / TWIST_N) | 0, t = cur % TWIST_N;
  return sliceMove[s * 18 + m] * TWIST_N + twistMove[t * 18 + m];
});
const prun1b = bfsPrune(SLICE_N * FLIP_N, 0, ALL18, (cur, m) => {
  const s = (cur / FLIP_N) | 0, f = cur % FLIP_N;
  return sliceMove[s * 18 + m] * FLIP_N + flipMove[f * 18 + m];
});
const prun2a = bfsPrune(24 * 40320, 0, ALL10, (cur, k) => {
  const s = (cur / 40320) | 0, c = cur % 40320;
  return slicePermMove2[s * 10 + k] * 40320 + cornerMove2[c * 10 + k];
});
const prun2b = bfsPrune(24 * 40320, 0, ALL10, (cur, k) => {
  const s = (cur / 40320) | 0, e = cur % 40320;
  return slicePermMove2[s * 10 + k] * 40320 + edgeMove2[e * 10 + k];
});

// ---------------------------------------------------------------- search
// Node budget per cube (phase-1 + phase-2 nodes together). Deterministic:
// the same cube always gets the same search, hence the same answer.
const PER_CUBE_NODES = 5000000;

let nodes = 0;          // nodes spent on the current cube
let nodeLimit = 0;      // budget for the current cube
let exhausted = false;  // budget spent
let maxTotal = 22;      // total-length cap of the current search
let foundP2 = null;     // phase-2 moves of a found solution
let p1Moves = [];       // phase-1 moves of the search in progress
let p2Left = 0;         // nodes left for the current phase-2 attempt
let lastStats = { nodes: 0, exhausted: false, attempts: 0, p1Nodes: 0, p2Nodes: 0, g1Visits: 0, quickNodes: 0, quickLen: 0 }; // per-cube stats
let p1Nodes = 0, p2Nodes = 0, g1Visits = 0;

// Skip a move whose face equals the previous face, or whose face is the
// opposite face with a lower index (commuting faces: only one order is
// needed, e.g. U then D, never D then U).
function skipFace(face, lastFace) {
  if (lastFace < 0) return false;
  if (face === lastFace) return true;
  if (OPP[face] === lastFace && face < lastFace) return true;
  return false;
}

// Nodes a single phase-2 attempt may spend. A G1 state whose phase-2
// search needs more than this is abandoned (a cheaper G1 state is tried
// instead): without the cap, one hard G1 state can eat the whole budget
// on a search that was never going to finish in time.
const P2_ATTEMPT_NODES = 3000;

// Phase-2 depth-first search inside G1. State is (cperm, eperm, sperm);
// moves2 accumulates indices into P2. Returns true when solved.
function phase2(depth, maxD2, cperm, eperm, sperm, lastFace, moves2) {
  p2Nodes++;
  if (cperm === 0 && eperm === 0 && sperm === 0) return true;
  if (depth === maxD2) return false;
  if (depth + Math.max(prun2a[sperm * 40320 + cperm], prun2b[sperm * 40320 + eperm]) > maxD2) return false;
  for (let k = 0; k < 10; k++) {
    const face = (P2[k] / 3) | 0;
    if (skipFace(face, lastFace)) continue;
    if (++nodes > nodeLimit) { exhausted = true; return false; }
    if (--p2Left < 0) return false; // this G1 state is too hard; move on
    const nc = cornerMove2[cperm * 10 + k];
    const ne = edgeMove2[eperm * 10 + k];
    const ns = slicePermMove2[sperm * 10 + k];
    moves2.push(k);
    if (phase2(depth + 1, maxD2, nc, ne, ns, face, moves2)) return true;
    moves2.pop();
    if (exhausted) return false;
  }
  return false;
}

// Phase-1 depth-first search to exactly depth d1. Only a state reached at
// depth d1 is tested for G1 (states reached shallower were already tried
// by earlier d1 iterations, with a larger phase-2 allowance); at a G1
// state, phase 2 is tried with the remaining length (maxTotal - d1).
// Iterating d1 upward finds the shallowest phase-1 prefix first, which
// keeps the phase-1 tree small: the tree to depth 10 is ~40x smaller
// than the tree to depth 12.
let lastD1 = -1;
// Phase-1 depth-first search that checks G1 at EVERY node (not only at a
// fixed depth): it dives deep first, so it usually reaches a first
// solution after far fewer nodes than the systematic d1 iteration —
// used for the first solution only. The cubie state is mutated in place
// and undone with the inverse move; (twist, flip, slice) track it.
function phase1Any(depth, maxP1, twist, flip, slice, st, lastFace) {
  p1Nodes++;
  if (twist === 0 && flip === 0 && slice === 0) {
    g1Visits++;
    const cp0 = cornerPermOf(st.cp);
    const ep0 = edgePermOf(st.ep);
    const sp0 = slicePermOf(st.ep);
    if (depth + Math.max(prun2a[sp0 * 40320 + cp0], prun2b[sp0 * 40320 + ep0]) <= maxTotal) {
      const moves2 = [];
      p2Left = P2_ATTEMPT_NODES;
      if (phase2(0, maxTotal - depth, cp0, ep0, sp0, -1, moves2)) {
        foundP2 = moves2.map((k) => P2[k]);
        lastD1 = depth;
        return true;
      }
      if (exhausted) return false;
    }
  }
  if (depth === maxP1) return false;
  if (depth + Math.max(prun1a[slice * TWIST_N + twist], prun1b[slice * FLIP_N + flip]) > maxP1) return false;
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (skipFace(face, lastFace)) continue;
    if (++nodes > nodeLimit) { exhausted = true; return false; }
    applyMove(st, m);
    const ntwist = twistMove[twist * 18 + m];
    const nflip = flipMove[flip * 18 + m];
    const nslice = sliceMove[slice * 18 + m];
    p1Moves.push(m);
    if (phase1Any(depth + 1, maxP1, ntwist, nflip, nslice, st, face)) return true;
    p1Moves.pop();
    applyMove(st, MOVE_INV[m]);
    if (exhausted) return false;
  }
  return false;
}
function phase1To(depth, d1, twist, flip, slice, st, lastFace) {
  p1Nodes++;
  if (depth === d1) {
    if (twist === 0 && flip === 0 && slice === 0) {
      g1Visits++;
      const cp0 = cornerPermOf(st.cp);
      const ep0 = edgePermOf(st.ep);
      const sp0 = slicePermOf(st.ep);
      if (d1 + Math.max(prun2a[sp0 * 40320 + cp0], prun2b[sp0 * 40320 + ep0]) <= maxTotal) {
        const moves2 = [];
        p2Left = P2_ATTEMPT_NODES;
        if (phase2(0, maxTotal - d1, cp0, ep0, sp0, -1, moves2)) {
          foundP2 = moves2.map((k) => P2[k]);
          lastD1 = d1;
          return true;
        }
        if (exhausted) return false;
      }
    }
    return false;
  }
  if (depth + Math.max(prun1a[slice * TWIST_N + twist], prun1b[slice * FLIP_N + flip]) > d1) return false;
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (skipFace(face, lastFace)) continue;
    if (++nodes > nodeLimit) { exhausted = true; return false; }
    applyMove(st, m);
    const ntwist = twistMove[twist * 18 + m];
    const nflip = flipMove[flip * 18 + m];
    const nslice = sliceMove[slice * 18 + m];
    p1Moves.push(m);
    if (phase1To(depth + 1, d1, ntwist, nflip, nslice, st, face)) return true;
    p1Moves.pop();
    applyMove(st, MOVE_INV[m]);
    if (exhausted) return false;
  }
  return false;
}

// Apply move m to the cubie state in place.
function applyMove(st, m) {
  const mv = MOVE[m];
  const cp = st.cp, co = st.co, ep = st.ep, eo = st.eo;
  const ncp = new Array(8); const nco = new Array(8);
  const nep = new Array(12); const neo = new Array(12);
  for (let i = 0; i < 8; i++) { ncp[i] = cp[mv.cp[i]]; nco[i] = (co[mv.cp[i]] + mv.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { nep[i] = ep[mv.ep[i]]; neo[i] = (eo[mv.ep[i]] + mv.eo[i]) % 2; }
  st.cp = ncp; st.co = nco; st.ep = nep; st.eo = neo;
}

// One bounded dive-first search for a solution of at most `total` moves
// (phase-1 depth capped at maxP1). Returns the move list, or null.
function searchAny(cube, total, maxP1) {
  maxTotal = total;
  foundP2 = null; p1Moves = [];
  const st = { cp: cube.cp.slice(), co: cube.co.slice(), ep: cube.ep.slice(), eo: cube.eo.slice() };
  const twist = twistOf(st.co), flip = flipOf(st.eo), slice = sliceOf(st.ep);
  const ok = phase1Any(0, Math.min(total, maxP1), twist, flip, slice, st, -1);
  if (!ok) return null;
  return p1Moves.concat(foundP2);
}

// One bounded search for a solution of at most `total` moves, with the
// phase-1 depth capped at maxP1. Phase-1 depth d1 is tried from its lower
// bound upward, so the first solution found uses the shallowest phase-1
// prefix. Returns the move list, or null. The node counter is NOT reset
// here: the whole per-cube budget is shared by the first solution and
// every shortening attempt.
function search(cube, total, maxP1) {
  maxTotal = total;
  const st = { cp: cube.cp.slice(), co: cube.co.slice(), ep: cube.ep.slice(), eo: cube.eo.slice() };
  const twist = twistOf(st.co), flip = flipOf(st.eo), slice = sliceOf(st.ep);
  const lb1 = Math.max(prun1a[slice * TWIST_N + twist], prun1b[slice * FLIP_N + flip]);
  for (let d1 = lb1; d1 <= Math.min(total, maxP1); d1++) {
    foundP2 = null; p1Moves = [];
    if (phase1To(0, d1, twist, flip, slice, st, -1)) return p1Moves.concat(foundP2);
    if (exhausted) return null;
  }
  return null;
}

// Nodes the dive-first quick search may spend before the systematic
// search takes over.
const QUICK_NODES = 150000;

// Solve one cube: first a solution of <= 22 moves, then keep shortening
// it while the node budget lasts.
function solveCube(cube) {
  nodes = 0; exhausted = false; nodeLimit = PER_CUBE_NODES;
  p1Nodes = 0; p2Nodes = 0; g1Visits = 0; lastD1 = -1;
  // First solution: dive-first (fast when it works), capped so a hard
  // cube still leaves budget for the systematic search.
  nodeLimit = Math.min(PER_CUBE_NODES, QUICK_NODES);
  let best = searchAny(cube, 22, 12);
  if (!best && nodes >= nodeLimit && nodeLimit < PER_CUBE_NODES) exhausted = false; // sub-limit only
  nodeLimit = PER_CUBE_NODES;
  if (!best && !exhausted) best = search(cube, 22, 12);
  if (!best && !exhausted) {
    // Phase 1 is at most 12 moves for every cube; if the capped search
    // somehow fails, retry uncapped rather than leaving a cube unsolved.
    best = search(cube, 22, 22);
  }
  if (!best) {
    lastStats = { nodes, exhausted, attempts: 0, p1Nodes, p2Nodes, g1Visits, d1: lastD1, quickNodes: nodes, quickLen: 0 };
    return null;
  }
  const quickNodes = nodes, quickLen = best.length;
  const lb = Math.max(prun1a[sliceOf(cube.ep) * TWIST_N + twistOf(cube.co)],
    prun1b[sliceOf(cube.ep) * FLIP_N + flipOf(cube.eo)]);
  let attempts = 0;
  while (best.length > lb && !exhausted) {
    attempts++;
    const shorter = search(cube, best.length - 1, 12);
    if (!shorter) break; // proven none shorter, or the budget ran out
    best = shorter;
  }
  lastStats = { nodes, exhausted, attempts, p1Nodes, p2Nodes, g1Visits, d1: lastD1, quickNodes, quickLen };
  return best;
}
const getStats = () => lastStats;

// ---------------------------------------------------------------- entry point
export { fromFacelets, toFacelets, twistOf, twistToCo, flipOf, flipToEo, sliceOf, sliceToPos,
  permToIndex, indexToPerm, twistMove, flipMove, sliceMove, cornerMove2, edgeMove2,
  slicePermMove2, prun1a, prun1b, prun2a, prun2b, solveCube, getStats, applyMove, MOVE, moveName, P2 };

if (process.env.MAKEFUN_SELFTEST !== '1') {
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const cube = fromFacelets(readFileSync(join(I, id, 'cube.txt'), 'utf8').trim());
  if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
  const moves = solveCube(cube) ?? [];
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
}
}
