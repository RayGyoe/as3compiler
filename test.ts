// Test entry — the documented full regression:
//   node test.ts           examples (compile -> link -> run) + every unit group
//   npm run test:unit      unit groups only, filterable with --test-name-pattern
//   npm run test:examples  the example layer only
//
// Both layers are node:test cases registered by the imported modules, and
// node:test exits non-zero on any failure. See test/harness.ts for the group
// adapter and test/unit/* for the checks.
//
// 阶段四百八十二: the two layers now run as SEPARATE PROCESSES, one after the
// other. Importing both into this process (the old shape) made node:test run every
// unit group strictly serially — top-level tests are awaited one at a time, and the
// example pool cannot overlap them. Measured on the 775-test suite: the unit layer
// cost 373 s inside `node test.ts` and 68 s as its own `node --test test/unit/*.ts`
// run (411/411 pass), because a separate process gets node's file-level concurrency,
// which parallelises the in-process codegen too and not just the `cc`/node children
// many groups spawn.
//
// The comment this replaces claimed the unit groups "are in-process CPU work and JS
// is single-threaded, so fanning them out would buy nothing". That stopped being true
// once groups began spawning toolchain children (build.ts alone has ten spawns), and
// it was never true at the process level.
//
// Sequential on purpose: overlapping the two layers would save roughly another
// minute, but the example pool already saturates the cores and the cli/* groups are
// known to flake under CPU pressure. `ASC_TEST_JOBS` still controls the example pool
// (see test/examples.ts); `ASC_TEST_JOBS=1` restores the fully serial example order.
//
// Both layers always run, even if the first one fails, so one red does not hide the
// other layer's verdict. The reports are now two node:test summaries instead of one.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = import.meta.dirname;

function runLayer(label: string, files: string[]): boolean {
  console.log(`\n===== ${label} =====`);
  const r = spawnSync(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit' });
  if (r.error) {
    console.error(`${label}: ${r.error.message}`);
    return false;
  }
  if (r.status !== 0) {
    console.error(`${label}: exit status ${r.status}`);
    return false;
  }
  return true;
}

// The unit layer is the directory itself, not test/unit.ts: the runner's file-level
// concurrency is what makes it fast, and a barrel would collapse it back into one
// process. test/unit.ts stays as the hand-maintained barrel the UnitBarrel pin
// checks against this same directory listing.
const unitFiles = readdirSync(join(root, 'test', 'unit'))
  .filter((f) => f.endsWith('.ts'))
  .sort()
  .map((f) => join('test', 'unit', f));

const examplesOk = runLayer('examples', ['test/examples.ts']);
const unitOk = runLayer('unit groups', unitFiles);

process.exit(examplesOk && unitOk ? 0 : 1);
