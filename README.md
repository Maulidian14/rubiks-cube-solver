# Rubik's Cube Solver — Two-Phase (Kociemba-style)

[![make.fun](https://img.shields.io/badge/make.fun-rubiks--cube--solver-6a5acd)](https://make.fun/c/rubiks-cube-solver-01-run-20261129)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A fast, deterministic two-phase Rubik's Cube solver written from scratch in
plain JavaScript (Node 22, zero dependencies). It answers a whole set of 10
scrambled cubes in one run, inside a single 60-second wall budget.

## How it works

- **Phase 1** brings the cube into the subgroup G1 (all corners and edges
  oriented, the four middle-slice edges in the middle layer), using the
  coordinates corner twist (2187), edge flip (2048) and slice (495) with two
  breadth-first pruning tables.
- **Phase 2** solves inside G1 with the coordinates corner permutation
  (40320), U/D edge permutation (40320) and slice permutation (24), again
  with two pruning tables.
- All tables are generated at startup by BFS — nothing is shipped, no
  network is used, and no clock is read. Every search is bounded by **node
  counts**, never by wall time, so two runs on the same set write identical
  bytes.
- Scoring is by solution length (par = scramble length − 2, i.e. 14–16
  moves), so after a first solution (≤ 22 moves) is found the solver keeps
  searching for shorter ones within a fixed per-cube node budget
  (5,000,000 nodes).

## Results (practice set, kit scorer)

| | score (of 1,000,000) | avg. solution length |
|---|---|---|
| **This solver** | **637,656** | **20.0 moves** |
| House baseline (two-phase 1.0.0) | 564,967 | 21.8 moves |

On a fresh set of 10 random scrambles: 657,870 vs the baseline's 586,285.
All 10 cubes solved, deterministic (byte-identical outputs across runs),
~19 s for the whole set locally.

## Usage

The grader runs `node /bot/main.ts`. It reads `/input/<id>/cube.txt`
(a 54-letter facelet string, Kociemba order U R F D L B) for the 10
instances `i001`–`i010` and writes `/output/<id>/solution.txt` (moves
separated by spaces, half-turn metric).

Local run on the kit's practice set:

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
