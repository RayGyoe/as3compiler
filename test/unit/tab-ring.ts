// Unit checks: Tab focus ring beyond the old 64-stop cap (G3).
// AIR's display-list Tab ring has no 64-stop limit; a window or rich editor with
// 100+ tabbable controls must not strand stops 65..N behind a fixed stack array.
// The end-to-end program drives `Stage.dispatchKey` through the real runtime
// hook (uncancelled Tab keyDown -> as_focus_tab -> as_set_focus).

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../../src/parser.ts';
import { generateC } from '../../src/codegen.ts';
import {
  registerGroup,
  PROBE_ZLIB_FLAGS,
  PROBE_ZLIB_LINK_FLAGS,
  PROBE_SYSTEM_LINK_FLAGS,
} from '../harness.ts';

const PROBE = [
  'var sp:Stage = new Stage();',
  'var sprites:Array = [];',
  'for (var i:int = 0; i < 120; i++) {',
  '  var s:Sprite = new Sprite();',
  '  s.tabEnabled = true;',
  '  sp.addChild(s);',
  '  sprites.push(s);',
  '}',
  'sp.focus = sprites[62];',
  'sp.dispatchKey("keyDown", 9, 9, 0);',
  'trace("after62_fwd=" + (sp.focus == sprites[63]));',
  'for (var k:int = 0; k < 60; k++) sp.dispatchKey("keyDown", 9, 9, 0);',
  'trace("after60more_fwd=" + (sp.focus == sprites[3]));',
  'sp.dispatchKey("keyDown", 9, 9, 4);',
  'trace("shift_back_from3=" + (sp.focus == sprites[2]));',
  'sp.focus = sprites[0];',
  'sp.dispatchKey("keyDown", 9, 9, 4);',
  'trace("shift_wrap_from0=" + (sp.focus == sprites[119]));',
].join('\n');

function findCompiler(): string | null {
  for (const c of ['clang', 'cc', 'gcc']) {
    try {
      spawnSync(c, ['--version'], { stdio: 'ignore' });
      return c;
    } catch {
      // try next
    }
  }
  return null;
}

function checkTabRingBeyond64(): string[] {
  const bad: string[] = [];
  const check = (label: string, cond: boolean, detail = ''): void => {
    if (cond) { console.log(`PASS  [tabring] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [tabring] ${label}${detail ? `\n      ${detail}` : ''}`); }
  };

  const c = generateC(parse(PROBE)).c;
  const focus = /static void as_focus_tab\([\s\S]*?\n\}\n/.exec(c)?.[0] ?? '';
  check('as_focus_tab no longer uses fixed tabs[64]/tords[64] arrays',
    focus.length > 0 && !/tabs\[64\]/.test(focus) && !/tords\[64\]/.test(focus) && !/, 64, &focus_ord/.test(focus));
  check('as_focus_tab counts first and allocates exact-size heap buffers with NULL guard',
    focus.includes('malloc((size_t)capNow * sizeof(DisplayObject*))') &&
    focus.includes('if (tabs == NULL || tords == NULL) { free(tabs); free(tords); return; }'));
  check('as_focus_tab frees both heap buffers on the main path',
    focus.includes('free(tabs);') && focus.includes('free(tords);'));
  check('as_tab_scan supports counting-only mode when tabs == NULL',
    c.includes('if (tabs != NULL && *nt < cap) {') && c.includes('(*nt)++;'));

  const cc = findCompiler();
  if (cc === null) {
    console.log('SKIP  [tabring] no C compiler on this machine');
    return bad;
  }

  const dir = mkdtempSync(join(tmpdir(), 'asc-tabring-'));
  try {
    const p = join(dir, 'tabring.c');
    writeFileSync(p, c);
    const exe = join(dir, 'tabring' + (process.platform === 'win32' ? '.exe' : ''));
    const linked = spawnSync(cc, [
      ...PROBE_ZLIB_FLAGS, p, '-O2',
      ...PROBE_ZLIB_LINK_FLAGS, ...PROBE_SYSTEM_LINK_FLAGS,
      ...(process.platform === 'darwin' ? ['-liconv'] : []),
      '-o', exe,
    ], { encoding: 'utf8' });
    check('the 120-stop Tab ring program links', linked.status === 0, linked.stderr ?? '');
    if (linked.status === 0) {
      const run = spawnSync(exe, [], { encoding: 'utf8', timeout: 20000 });
      const lines = `${run.stdout ?? ''}`.replace(/\r\n/g, '\n').trim().split('\n');
      check('Tab ring walks past stop 64 and wraps through 120 stops forward and backward',
        run.status === 0 && lines.join('\n') === [
          'after62_fwd=true',
          'after60more_fwd=true',
          'shift_back_from3=true',
          'shift_wrap_from0=true',
        ].join('\n'),
        `status=${run.status}\n${run.stdout ?? ''}${run.stderr ?? ''}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return bad;
}

registerGroup('unit: text-input/TabRingBeyond64', checkTabRingBeyond64);
