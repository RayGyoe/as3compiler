// Unit checks: the Windows accessibility bridge (vendor/a11y_win.cc) and the
// generated-code seam it talks through.
//
// Re-run alone with:
//   node --test --test-name-pattern='a11y-bridge/' test/unit/*.ts
//
// Why a unit group at all: the bridge is a PRECOMPILED object that reaches into a
// per-program translation unit through a table of function pointers. A drift
// between the two halves is invisible to a run on any host that does not link the
// bridge, and invisible on Windows too until a screen reader asks a question. So
// the pins here are structural:
//
//   * the ops table in vendor/a11y_ops.h and the one src/emit.ts emits must be
//     the SAME list, in the SAME order, with the SAME signatures -- the bridge
//     reads the table by position, so a reordering is silent memory corruption;
//   * every entry that can run AS3 code must sit inside the exception guard. AIR's
//     own base AccessibilityImplementation THROWS #2143 from get_accRole and #2144
//     from get_accState, and a longjmp must never cross a COM boundary;
//   * the bridge must NOT touch the exception stack itself: as_jmp_push / as_jmp_pop
//     are static in the generated translation unit and it cannot link them;
//   * WM_GETOBJECT has to be ANSWERED with a LRESULT, which SDL's void message
//     hook cannot do -- so the window procedure is subclassed and everything else
//     is forwarded.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '../../src/parser.ts';
import { generateC } from '../../src/codegen.ts';
import { registerGroup, root, readNorm } from '../harness.ts';

function checkA11yBridge(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean) => {
    if (cond) ok++;
    else bad.push(label);
  };

  const opsH = readNorm(join(root, 'vendor', 'a11y_ops.h'));
  const win = readNorm(join(root, 'vendor', 'a11y_win.cc'));
  const glue = readNorm(join(root, 'vendor', 'window_glue.cc'));
  const emit = readNorm(join(root, 'src', 'emit.ts'));
  const build = readNorm(join(root, 'src', 'build.ts'));

  check('vendor/a11y_ops.h exists', existsSync(join(root, 'vendor', 'a11y_ops.h')));
  check('vendor/a11y_win.cc exists', existsSync(join(root, 'vendor', 'a11y_win.cc')));

  // ---- the ops contract must agree field for field, in order ----
  const norm = (s: string) => s.replace(/\s+/g, ' ').replace(/;$/, '').trim();
  const opsBlock = opsH.match(/typedef struct asc_a11y_ops \{([\s\S]*?)\} asc_a11y_ops;/);
  const headerFields = opsBlock
    ? opsBlock[1].split('\n').map(l => l.trim()).filter(l => l.includes('(*')).map(norm)
    : [];
  const bridgeBlock = emit.match(
    /private emitA11yBridge\(\): void \{([\s\S]*?)c\('#endif \/\* ASC_USE_A11Y \*\/'\);/
  );
  const bridgeBody = bridgeBlock ? bridgeBlock[1] : '';
  const emittedFields = [...bridgeBody.matchAll(/c\('  ([^']*\(\*\w+\)\([^']*\);)'\);/g)]
    .map(m => norm(m[1]));

  check('both ops tables have fields',
    headerFields.length > 0 && emittedFields.length > 0);
  check(`the two ops tables have the same field count (${headerFields.length} header vs ${emittedFields.length} emitted)`,
    headerFields.length === emittedFields.length);
  check('the two ops tables agree field for field, in order',
    headerFields.length === emittedFields.length &&
    headerFields.every((f, i) => f === emittedFields[i]));

  const tableItems = [...bridgeBody.matchAll(/c\('    (as_a11y_\w+),'\);/g)].map(m => m[1]);
  check(`the ops table initializer lists every field (${tableItems.length} of ${headerFields.length})`,
    tableItems.length === headerFields.length);

  // ---- exception isolation ----
  const guardUses = (bridgeBody.match(/ASC_A11Y_GUARD\(jb\)/g) || []).length;
  const vtableCalls = (bridgeBody.match(/->vtable->/g) || []).length;
  check(`every virtual MSAA call is guarded (${vtableCalls} calls, ${guardUses} guards)`,
    vtableCalls > 0 && guardUses >= vtableCalls);
  check('a caught throw is recorded and the pending exception cleared',
    /as_a11y_note_error\(\)/.test(bridgeBody) &&
    /as_exception = NULL;/.test(bridgeBody) &&
    /as_exception_boxed = 0;/.test(bridgeBody));
  check('the bridge never touches the generated exception stack',
    !/as_jmp_|setjmp|longjmp/.test(win));
  check('the bridge reads its answer through the registered table, not by name',
    /g_ops->/.test(win) && !/AccessibilityImplementation_vtable/.test(win));

  // ---- the window procedure ----
  check('WM_GETOBJECT is answered', /WM_GETOBJECT/.test(win));
  check('the answer is an LresultFromObject IAccessible', /LresultFromObject\(IID_IAccessible/.test(win));
  check('the window procedure is subclassed', /SetWindowLongPtr\(h, GWL_WNDPROC/.test(win));
  check('every other message is forwarded to SDL', /CallWindowProc\(prev/.test(win));
  check('the subclass is removed before the window is destroyed',
    /SetWindowLongPtr\(h, GWL_WNDPROC, \(LONG_PTR\)g_subs\[i\]\.prev\)/.test(win));
  check('NotifyWinEvent raises AIR sendEvent', /NotifyWinEvent\(eventType, g_hwnd, OBJID_CLIENT/.test(win));
  check('a client asking makes Accessibility.active true', /g_client_seen = 1/.test(win));
  check('a node holds a PATH, never a DisplayObject pointer',
    /std::vector<int> path;/.test(win) && /resolve\(path\)/.test(win));

  // ---- build wiring ----
  check('build.ts links the bridge on Windows', /'a11y_win\.cc'/.test(build));
  check('build.ts links oleacc and oleaut32', /'oleacc'/.test(build) && /'oleaut32'/.test(build));
  check('build.ts defines ASC_USE_A11Y for a native Windows build', /ASC_USE_A11Y=1/.test(build));

  // ---- window_glue lifecycle ----
  check('window_glue attaches the bridge when a window is created',
    /sk_a11y_attach_window\(win\);/.test(glue));
  check('window_glue detaches it before the window is destroyed',
    /sk_a11y_detach_window\(c->win\);/.test(glue));
  check('window_glue declares both entry points',
    /void sk_a11y_attach_window\(void\* sdl_window\);/.test(glue) &&
    /void sk_a11y_detach_window\(void\* sdl_window\);/.test(glue));

  // ---- the generated side ----
  check('emit.ts has both bridge methods',
    /private emitA11yDecls\(\)/.test(emit) && /private emitA11yBridge\(\)/.test(emit));
  check('both are called', /this\.emitA11yDecls\(\);/.test(emit) && /this\.emitA11yBridge\(\);/.test(emit));
  check('Accessibility.active reads the bridge', /sk_a11y_is_active\(\) != 0/.test(emit));
  check('Accessibility.sendEvent reaches the bridge',
    /sk_a11y_send_event\(source, eventType, childID, nonStandard\);/.test(emit));
  check('Accessibility.updateProperties reaches the bridge',
    /sk_a11y_update_properties\(\);/.test(emit));
  check('Capabilities.hasAccessibility asks the bridge gate',
    /as_cap_has_accessibility\(\)/.test(emit));
  check('the bridge is installed before any AS3 code runs', /as_a11y_install\(\);/.test(emit));
  check('the text contracts are probed by interface, not by kind',
    /ISearchableText/.test(bridgeBody) && /ISimpleTextSelection/.test(bridgeBody));
  check('AIR spells the field noAutoLabeling',
    /noAutoLabeling/.test(bridgeBody) && !/->noAutoLabel\b/.test(bridgeBody));

  // ---- and the emitted C really carries it ----
  const c = generateC(parse('trace("x");')).c;
  check('the bridge block is gated on ASC_USE_A11Y', /#ifdef ASC_USE_A11Y/.test(c));
  check('the gate is closed again', /#endif \/\* ASC_USE_A11Y \*\//.test(c));
  check('the ops table is emitted inside the gate', /as_a11y_ops_table/.test(c));
  check('hasAccessibility is answered OUTSIDE the gate',
    /static bool as_cap_has_accessibility\(void\)/.test(c));

  // ---- the exception guard must not leak a frame per throw ----
  // A throw skips every callee's own pops, so the guard has to restore the frame
  // it pushed AND the shadow-stack depth itself -- the pair emitTry already
  // performs on its own catch path. Without it, every guarded call that throws
  // leaves as_jmp_depth one deeper for the rest of the process, and a client
  // keeps asking after an error. The cleanup lives in as_a11y_note_error, which
  // every catch block already calls, so no call site had to change.
  const noteError = c.match(/static void as_a11y_note_error\(void\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  check('the guard records the shadow-stack depth it was entered at',
    /#define ASC_A11Y_GUARD\(jb\)[\s\S]*?as_a11y_astack_entry = as_astack_depth;/.test(c));
  check('the catch path pops exactly one frame -- the one the guard pushed',
    (noteError.match(/as_jmp_pop\(\);/g) || []).length === 1);
  check('...and restores the shadow-stack depth the guard was entered at',
    /as_astack_depth = as_a11y_astack_entry;/.test(noteError));
  check('the depths are restored BEFORE the pending exception is cleared, so no later call sees a stale frame',
    noteError.indexOf('as_jmp_pop();') >= 0 &&
    noteError.indexOf('as_jmp_pop();') < noteError.indexOf('as_exception_boxed = 0;'));
  // Negative: the cleanup must live in ONE place. A catch block that popped as
  // well would pop twice for a single guard.
  check('a catch block itself never pops -- the cleanup lives in exactly one place',
    !/\{\s*as_a11y_note_error\(\);\s*as_jmp_pop\(\);/.test(c));
  const guardedBodies = [...c.matchAll(/ASC_A11Y_GUARD\(jb\) \{[^\n]*\}\n([\s\S]*?)\n\}/g)].map(m => m[1]);
  check(`every guarded op still pops on its normal path (${guardedBodies.length} ops)`,
    guardedBodies.length > 0 && guardedBodies.every(b => b.includes('as_jmp_pop();')));

  // ---- three MSAA defects the in-process WM_GETOBJECT probe found ---------
  // The probe sends WM_GETOBJECT itself and resolves the LRESULT with
  // ObjectFromLresult, so these are measured, not reasoned about.
  //
  // (1) LresultFromObject is a COM call that runs on the WINDOW's thread, inside
  //     the window procedure. Without an apartment there it fails and
  //     WM_GETOBJECT answers 0, so a client gets no object at all.
  check('the bridge initialises COM on the window thread',
    /OleInitialize\(NULL\)/.test(win));
  // (2) MSAA numbers a container's children from 1 and reserves CHILDID_SELF (0)
  //     for the container itself. Indexing the entry list with the raw id made
  //     the first child unreachable, and oleacc's AccessibleChildren then fell
  //     back to a bare childID -- which makes a client ask the WINDOW with that
  //     id and receive the window's own role/state/name.
  check('get_accChild indexes its entries with child - 1',
    /entries\[child - 1\]/.test(win));
  check('get_accChild answers CHILDID_SELF with the container itself',
    /child == CHILDID_SELF\) \{[\s\S]{0,240}?AddRef\(\);/.test(win));
  // (3) An implementation's children are SIMPLE elements whose ids come from
  //     AIR's getChildIDArray. oleacc's fallback enumeration can only hand back
  //     the ordinal (1..N), so the bridge enumerates the real ids itself.
  check('the bridge implements IEnumVARIANT',
    /IID_IEnumVARIANT/.test(win) && /struct A11yEnum/.test(win));
  check('the enumerator hands back the implementation\'s own childIDs',
    /g_ops->child_id_at\(im, i\)/.test(win));
  check('the window\'s children are still handed back as objects',
    /struct A11yEnum[\s\S]{0,1400}?entries\[i\]\.path[\s\S]{0,220}?VT_DISPATCH/.test(win));

  if (ok > 0) console.log(`[a11y-bridge] ${ok} checks passed`);
  return bad;
}

registerGroup('unit: build/a11y-bridge', checkA11yBridge);
