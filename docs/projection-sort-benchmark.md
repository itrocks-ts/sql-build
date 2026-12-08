# Projection sort benchmark

*This documentation was written by an artificial intelligence and may contain errors or approximations.
It has not yet been fully reviewed by a human. If anything seems unclear or incomplete,
please feel free to contact the author of this package.*

## Method

This benchmark measures `new Select(...).buildProjection()` in Node.js. It includes metadata lookups, query rendering
and allocations. MySQL parsing, execution and data transfer are outside the measurement.

Each case uses a Ticket-shaped model, three selected columns including a projected parent, a bound subject filter,
and `LIMIT 50 OFFSET 100`. The requested order is `description DESC, treePath ASC, number DESC` in all four cases.
Only the dynamic case decorates `treePath` with `@Tree('parent')`. It orders branches at the position of `treePath`
and appends `subject` from `@Representative('number', 'subject')`. The harness checks that the first three cases
produce identical SQL and that all four produce the same bound values.

Each round runs the four cases in separate Node workers, one at a time, rotating their order between rounds.
Each worker warms up with 10,000 builds and times 20,000 builds. The results are the median and interquartile range
of eight per-worker means. Relative changes compare each median with the baseline median.

## Results

Measured on 8 December 2026 on an Intel Core i9-10900T, Linux x86-64, Node.js 24.0.1 and TypeScript 6.0.3. The
benchmark was pinned to logical CPU 18. The baseline is `sql-build` 0.6.0 at `d49324b`, the `origin/main` revision
before the projection sort change. The other cases use the initial `sql-build` 0.7.0 and `tree-property` 0.3.0 builds
of the feature, before the optimisation of the MySQL query.

| Case                                  | Median (µs) | P25–P75 (µs)   | Δ vs baseline (µs) | Δ vs baseline |
| ------------------------------------- | ----------: | -------------: | -----------------: | ------------: |
| Baseline                              |      127.83 | 126.68–130.73  |              +0.00 |          0.0% |
| Current, composition disabled         |      129.25 | 128.05–129.68  |              +1.42 |         +1.1% |
| Current, composition with no match    |      131.54 | 129.82–132.57  |              +3.71 |         +2.9% |
| Current, composition with a tree sort |      214.59 | 212.76–216.50  |             +86.76 |        +67.9% |

Enabling composition with no matching property added 2.29 µs to the median relative to the disabled case in this run.
The small ordinary-query differences are comparable to the variation between rounds. The dynamic case added 83.05 µs
relative to the composed case with no match. Its construction includes a second projection and the recursive SQL.

## Reproduce

From an it.rocks application checkout with the current `sql-build`, `tree-property`, `compose` and framework
development dependencies installed, build the local packages and compile the baseline with the same compiler
and dependencies. The temporary baseline checkout leaves the working files in place.

```sh
sql_build=node_modules/@itrocks/sql-build
baseline=$(mktemp -d)
git -C "$sql_build" archive d49324b50c60e66915098c48d21e7e22b15e6be9 | tar -xf - -C "$baseline"
ln -s "$PWD/node_modules" "$baseline/node_modules"
npm --prefix "$sql_build" run build
npm --prefix node_modules/@itrocks/tree-property run build
./node_modules/.bin/tsc -p "$baseline"
node "$sql_build/test/benchmark-projection-sort.cjs" "$baseline/cjs/sql-build.js"
```

On Linux, use `taskset -c <cpu> node ...` to pin the benchmark and its workers to one logical CPU. Set
`BENCH_ROUNDS`, `BENCH_WARMUP` and `BENCH_ITERATIONS` to change the run length.
