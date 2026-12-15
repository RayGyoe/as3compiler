// Unit group: the regression driver's own structural invariants.
//
// The example layer is the entire cost of `node test.ts`: ~190 compile -> link ->
// run subprocess units. It only overlaps because of two facts that are invisible
// from a green run and trivially undone by accident:
//   1. the spawn is ASYNC (`execFile`) — the synchronous form pins the single JS
//      thread for the child's whole lifetime, so the pool degenerates to running
//      one unit at a time;
//   2. the cases sit under a suite with `concurrency > 1` — `node:test` runs
//      TOP-LEVEL tests strictly serially (each is awaited before the next starts),
//      so a per-test option cannot help; a parent suite is the only lever.
// Reverting either one turns the suite from ~3 min back into ~13 min with every
// assertion still passing — precisely the silent regression that AGENTS.md §2.7
// says has to be pinned in test/unit/ rather than left to the example suite.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { registerGroup, root } from '../harness.ts';

function checkExampleDriverConcurrency(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [testinfra] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [testinfra] ${label}`); }
  };
  const src = readFileSync(join(root, 'test', 'examples.ts'), 'utf8');
  // The async spawn is the whole mechanism: with the sync form the pool's awaits
  // never get a chance to interleave, so the run stays one unit at a time.
  check('the example driver spawns asynchronously (execFile, not the sync form)',
    /import \{ execFile \} from 'node:child_process'/.test(src) && !/\bexecFileSync\s*\(/.test(src));
  // …and the concurrency has to be a SUITE option, because top-level tests are
  // serial: `describe(…, { concurrency: JOBS }, …)` is what makes siblings overlap.
  check('the example cases hang off a suite with concurrency: JOBS',
    /concurrency:\s*JOBS/.test(src));
  // The default must stay bounded by the core count — each child is a `cc -O2`
  // link over ~20 MB of static libraries, so unbounded fan-out is a memory bet.
  // The cap was 8 until 阶段四百八十二: measured on a 12-core host the 364-example pool
  // takes 419.7 s at jobs=8 and 263.1 s at jobs=12 (364/364 pass both times). The
  // invariant this pins is "bounded", not the particular number.
  check('the default job count is min(availableParallelism(), 12)',
    /Math\.min\(availableParallelism\(\), 12\)/.test(src));
  // The escape hatch is load-bearing for diagnosis: it is how a red suspected of
  // being concurrency-induced gets re-run against the exact pre-change order.
  check('the job count is overridable via ASC_TEST_JOBS (1 = original serial order)',
    src.includes('ASC_TEST_JOBS'));
  // Concurrency is only safe for examples that keep their host state inside
  // `temp/regress-out/`. Three of them use a FIXED `~/work` / `~/fx` scratch dir
  // and one trashes files under `~/.Trash` -- run in the same pool, one deletes a
  // directory another is reading, and the victim dies with `#3003 File or
  // directory does not exist` (measured 2026-11-05: file-ops.as vs
  // file-listing-async.as, full run only). The lane split is what makes the pool
  // correct, and it is invisible in a green run: drop the `continue` and the loss
  // is one flaky example every few runs.
  check('examples sharing fixed host paths are kept out of the concurrent pool',
    /if \(HOST_STATE_FILES\.has\(e\.name\)\) continue;/.test(src)
    && /describe\('examples \(host-state, serial\)', \{ concurrency: 1 \}/.test(src));
  check('...and the host-state set covers every example that resolves a fixed home path',
    (() => {
      const dir = join(root, 'examples');
      const users = readdirSync(dir)
        .filter((f) => f.endsWith('.as'))
        .filter((f) => {
          const s = readFileSync(join(dir, f), 'utf8');
          // `resolvePath("<literal>")` on the user directory == a shared, fixed path.
          return /userDirectory\.resolvePath\(["'][A-Za-z_]/.test(s);
        });
      return users.every((f) => src.includes(`'${f}'`));
    })());
  if (ok > 0) console.log(`[testinfra] ${ok} example-driver concurrency checks passed`);
  return bad;
}

registerGroup('unit: testinfra/ExampleDriver', checkExampleDriverConcurrency);

// The two documented entry points must agree on WHAT they run. Both now glob
// `test/unit/*.ts`: `node test.ts` — the one AGENTS.md §2.7 calls the mandatory full
// regression — runs the directory as its own layer (阶段四百八十二, a separate process so
// the runner's file-level concurrency applies), so a new unit file can no longer be
// silently absent from the full regression. The barrel stays as the checked-in list
// of what the layer contains, and this pin keeps it in sync with the directory: it
// WAS load-bearing until 阶段四百八十二 — a file missing from it ran under test:unit and
// never under test.ts (measured with that stage's own unit: doctor/* groups) — and it
// is still what anything importing `test/unit.ts` gets.
function checkUnitBarrel(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [barrel] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [barrel] ${label}`); }
  };
  const unitDir = join(root, 'test', 'unit');
  const modules = readdirSync(unitDir).filter((f) => f.endsWith('.ts')).sort();
  const barrel = readFileSync(join(root, 'test', 'unit.ts'), 'utf8');
  const imported = [...barrel.matchAll(/import '\.\/unit\/([^']+)';/g)].map((m) => m[1]).sort();

  check('the barrel imports every module in test/unit/',
    modules.join(',') === imported.join(','));
  // The other direction too: an import with no file behind it is a hard crash at
  // startup, but a stale one left after a rename is easy to introduce.
  check('every import in the barrel resolves to a file',
    imported.every((name) => modules.includes(name)));
  check('the barrel lists more than a token module (it is the list, not a sample)',
    modules.length >= 20 && imported.length === modules.length);

  if (ok > 0) console.log(`[barrel] ${ok} unit-barrel checks passed`);
  return bad;
}

registerGroup('unit: testinfra/UnitBarrel', checkUnitBarrel);

// 阶段四百八十二: the full regression runs the two layers as SEPARATE PROCESSES. The
// shape IS the speedup — importing both into one process makes node:test run every unit
// group strictly serially (measured: the unit layer costs 373 s inside `node test.ts`
// and 68 s as its own `node --test test/unit/*.ts` run, 411/411 pass either way), and
// nothing about a green run reveals which shape produced it.
function checkEntryShape(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [entry] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [entry] ${label}`); }
  };
  const src = readFileSync(join(root, 'test.ts'), 'utf8');
  check('test.ts runs the layers as child processes, not as imports',
    !/^import '\.\/test\//m.test(src) && /spawnSync\(process\.execPath, \['--test'/.test(src));
  check('the unit layer is the test/unit directory, not the barrel',
    /readdirSync\(join\(root, 'test', 'unit'\)\)/.test(src) && /join\('test', 'unit', f\)/.test(src));
  check('both layers always run, and the exit code is the AND of the two',
    /const examplesOk = runLayer/.test(src) && /const unitOk = runLayer/.test(src)
    && /process\.exit\(examplesOk && unitOk \? 0 : 1\)/.test(src));
  if (ok > 0) console.log(`[entry] ${ok} entry-shape checks passed`);
  return bad;
}

registerGroup('unit: testinfra/EntryShape', checkEntryShape);
