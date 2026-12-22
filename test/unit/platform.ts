// Unit checks: Screen / NativeWindow, backend seam parity, null receivers, timers.
// Moved verbatim out of the single-file test.ts (阶段九十六·一); each group
// still returns the list of failed labels and is registered as one node:test
// case, so it can be re-run alone with:
//   node --test --test-name-pattern='platform/' test/unit/*.ts

import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { lex } from '../../src/lexer.ts';
import { RUNTIME_PREAMBLE } from '../../src/runtime.ts';
import { defaultBuildConfig, loadManifest, applyManifest, applyManifestOverlay, buildCompileCommand, buildCompileSteps, buildWebCompileSteps, effectiveDefines, validateFeatures, knownFeatures, platformFrameworks } from '../../src/build.ts';
import type { BuildConfig, Target, Manifest } from '../../src/build.ts';
import { airManifest, parseAirApp, prepareAirApp } from '../../src/air-app.ts';
import { parse } from '../../src/parser.ts';
import { generateC } from '../../src/codegen.ts';
import { registerGroup, root, dir, EXAMPLE_TIMEOUT_MS, readNorm, stripComments, PROBE_SYSTEM_LINK_FLAGS } from '../harness.ts';

// ---- flash.display.Screen (阶段八十九·七十一) ----
// Screen's contract is not "return some display info" — it is a set of measured
// adl 51.4.1 behaviours that a naive implementation gets wrong in four different
// ways: (1) the wrapper is NOT a singleton (mainScreen === mainScreen is false,
// so the getter must allocate), (2) bounds and visibleBounds are two DIFFERENT
// quantities on one display, (3) getScreensForRectangle matches against bounds
// (not visibleBounds) with half-open overlap, so a zero-area or merely
// edge-touching rectangle matches nothing, and (4) the class is not
// constructible (adl 51.4.1: ArgumentError #2012, message exactly "Error #2012").
// Each assertion below pins one of those, on the generated C rather than on
// emitter source text — the allocating getter and a cached-one look nearly
// identical in the emitter.
function checkScreen(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [screen] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [screen] ${label}`); }
  };

  const c = generateC(parse(
    'import flash.display.Screen;\n' +
    'import flash.geom.Rectangle;\n' +
    'var s:Screen = Screen.mainScreen;\n' +
    'var a:Array = Screen.screens;\n' +
    'var h:Array = Screen.getScreensForRectangle(new Rectangle(0, 0, 1, 1));\n' +
    'var b:Rectangle = s.bounds;\n' +
    'var v:Rectangle = s.visibleBounds;\n' +
    'var d:int = s.colorDepth;\n'
  )).c;
  const preamble = RUNTIME_PREAMBLE.replace(/\r\n/g, '\n');

  // (1) Fresh wrapper per access. The getter must BUILD one; a global cached
  // instance would make mainScreen === mainScreen true, which adl says is false.
  const mainGetter = (() => {
    const i = c.indexOf('Screen* Screen_get_mainScreen_static(void* _this) {');
    return i < 0 ? '' : c.slice(i, c.indexOf('\n}', i));
  })();
  check('Screen.mainScreen allocates a fresh wrapper (not a cached singleton)',
    mainGetter.includes('return Screen_mk(0);'));
  check('Screen.screens builds a fresh Array and fills it from the display count',
    /as_array\* Screen_get_screens_static\(void\* _this\) \{[\s\S]*?as_array\* a = as_array_new\(\);[\s\S]*?as_screen_count\(\);[\s\S]*?as_array_push\(a, as_v_obj\(\(void\*\)Screen_mk\(i\)\)\);/.test(c));

  // (2) Two different quantities: the getters must hit different queries.
  check('bounds and visibleBounds are backed by separate display queries',
    c.includes('as_screen_bounds(index, &x, &y, &w, &h);')
    && c.includes('as_screen_usable_bounds(index, &ux, &uy, &uw, &uh);'));
  check('each Screen caches exactly one live Rectangle per rectangle',
    c.includes('Rectangle* Screen_get_bounds(void* _this) { return (Rectangle*)((Screen*)_this)->_bounds; }')
    && c.includes('Rectangle* Screen_get_visibleBounds(void* _this) { return (Rectangle*)((Screen*)_this)->_visible_bounds; }'));
  // The cached Rectangles are GC objects in C-runtime-only slots, so the props
  // table must expose them or a collection can free a live bounds rectangle.
  check('both cached Rectangles are reachable from the GC props table',
    c.includes('{ "_bounds", 6, offsetof(Screen, _bounds), NULL, NULL, 1 },')
    && c.includes('{ "_visible_bounds", 6, offsetof(Screen, _visible_bounds), NULL, NULL, 1 },'));

  // (3) Intersection rule: against bounds, half-open.
  const hitFn = (() => {
    const i = c.indexOf('static int Screen_bounds_hit(');
    return i < 0 ? '' : c.slice(i, c.indexOf('\n}', c.indexOf('return y1 > y0;', i)));
  })();
  check('the screen match uses bounds, not the usable area',
    hitFn.includes('as_screen_bounds(index, &bx, &by, &bw, &bh);')
    && !hitFn.includes('as_screen_usable_bounds'));
  check('the overlap is half-open (a touching or zero-area rect matches nothing)',
    hitFn.includes('if (x1 <= x0) return 0;') && hitFn.includes('return y1 > y0;'));
  check('getScreensForRectangle filters the displays through that predicate',
    /Screen_getScreensForRectangle_static\(Rectangle\* rect\)[\s\S]*?Screen_bounds_hit\(i, rect->x, rect->y, rect->width, rect->height\)/.test(c));

  // (4) Not constructible. adl 51.4.1 MEASURED: ArgumentError, errorID 2012, and
  // the message is exactly "Error #2012" (no "$ class cannot be instantiated" tail).
  check('new Screen() throws AIR\'s ArgumentError #2012',
    c.includes('as_throw(ArgumentError_new((char*)"Error #2012", 2012));'));
  check('colorDepth is the desktop 32bpp value',
    c.includes('int Screen_get_colorDepth(void* _this) { (void)_this; return as_screen_color_depth(); }')
    && preamble.includes('static inline int as_screen_color_depth(void) { return 32; }'));

  // (5) safeArea (AIR 50.0): a THIRD cached Rectangle, its own query, reachable
  // from the GC props table, and answered by every backend so a build links.
  check('safeArea is a third cached Rectangle backed by its own query',
    c.includes('as_screen_safe_area(index, &sx, &sy, &sw, &sh);')
    && c.includes('Rectangle* Screen_get_safeArea(void* _this) { return (Rectangle*)((Screen*)_this)->_safe_area; }')
    && c.includes('{ "_safe_area", 6, offsetof(Screen, _safe_area), NULL, NULL, 1 },'));
  check('the headless build defines as_screen_safe_area too (link parity)',
    (preamble.match(/static inline int as_screen_safe_area\(/g) ?? []).length === 2);
  const winGlue = readFileSync(join(root, 'vendor', 'window_glue.cc'), 'utf8');
  const webGlue = readFileSync(join(root, 'vendor', 'web_glue.cc'), 'utf8');
  const iosPresent = readFileSync(join(root, 'vendor', 'ios_present.mm'), 'utf8');
  check('every window/web backend answers sk_screen_safe_area',
    winGlue.includes('int sk_screen_safe_area(') && webGlue.includes('int sk_screen_safe_area('));
  check('a backend with no cut-out query answers its visibleBounds',
    webGlue.includes('return sk_screen_usable_bounds(i, x, y, w, h);')
    && /#else\s*\n\s*return sk_screen_usable_bounds\(i, x, y, w, h\);\s*\n#endif/.test(winGlue));
  // adl 51.4.1 MEASURED on a notched built-in panel: safeArea is NOT visibleBounds --
  // AIR moves BOTH the left and the top edge in by NSScreen.safeAreaInsets.top and
  // leaves the right/bottom edges alone (bounds 0,0,1800,1169 / visibleBounds
  // 49,39,1751,1130 / safeArea 87,77,1713,1092). A display without a cut-out answers
  // visibleBounds unchanged (external 2560x1440 measured), which the 0 inset gives.
  check('macOS reads NSScreen.safeAreaInsets and insets the left and top edges',
    winGlue.includes('static double sk_nsscreen_safe_top(double cx, double cy)')
    && winGlue.includes('sel_registerName("safeAreaInsets")')
    && winGlue.includes('respondsToSelector:')
    && /ux \+= inset;[\s\S]{0,120}uy \+= inset;[\s\S]{0,120}uw -= inset;[\s\S]{0,120}uh -= inset;/.test(winGlue));
  check('the safe-area helper is defined after sk_nsrect and forward-declared before use',
    winGlue.indexOf('typedef struct { double x, y, w, h; } sk_nsrect;') > 0
    && winGlue.indexOf('static double sk_nsscreen_safe_top(double cx, double cy) {')
      > winGlue.indexOf('typedef struct { double x, y, w, h; } sk_nsrect;')
    && winGlue.indexOf('static double sk_nsscreen_safe_top(double cx, double cy);') > 0);
  check('iOS reads UIKit safeAreaInsets and scales them into the display space',
    winGlue.includes('extern int ios_safe_area_insets(')
    && iosPresent.includes('int ios_safe_area_insets(')
    && iosPresent.includes('safeAreaInsets')
    && winGlue.includes('double sx = (double)bw / ww, sy = (double)bh / wh;'));

  // The runtime half: a display list that cannot be read must still report one
  // display (AIR always has a mainScreen), and every backend must provide the
  // three queries so a non-window build links.
  check('the display count is never 0',
    /static inline int as_screen_count\(void\) \{[\s\S]*?int n = sk_display_count\(\);[\s\S]*?return n > 0 \? n : 1;/.test(preamble));
  check('the headless build defines the same three queries (link parity)',
    (preamble.match(/static inline int as_screen_(count|bounds|usable_bounds)\(/g) ?? []).length === 6);

  // The example that drove this item must keep driving it: windowTest.as is the
  // only reason NativeWindow/Screen were registered at all. If Screen stops being
  // referenced there, the pins above would still pass on an unused class.
  const winTest = readFileSync(join(root, 'examples', 'air-native', 'src', 'demo', 'windowTest.as'), 'utf8');
  check('the reproducing example still reads Screen.mainScreen',
    /Screen\.mainScreen/.test(winTest) && /\.bounds/.test(winTest));

  if (ok > 0) console.log(`[screen] ${ok} Screen checks passed`);
  return bad;
}

// ---- flash.display.NativeWindow family (阶段八十九·七十一) ----
// A second OS window is not a "feature flag" — every one of its behaviours was
// measured on adl 51.4.1 and several of them are counter-intuitive enough to be
// re-broken by a plausible-looking refactor:
//   * NativeWindow is NOT construct-then-configure; the ctor opens the window
//     immediately (visible=false, active=false on return), so the default frame
//     400x232 and the hidden state are contract, not accident;
//   * NO AS3 state is mirrored per window: every getter queries the generated
//     ASC_wins[] table by the `_win` id. A mirrored field looks tidier and goes
//     stale the moment the OS changes the window — that is exactly how
//     alwaysInFront read false right after being set, and how a mirrored `used`
//     flag silenced Event.CLOSE;
//   * close() is DEFERRED, so `closed` is still false in the frame that called it;
//   * Resize.NONE really is the empty string.
// The pins below are on generated/glue C rather than on emitter text, because the
// point is the runtime contract. The single most expensive bug of this stage is
// pinned first: a window created WITHOUT its callbacks is a black, unresponsive
// rectangle that still reports correct bounds/title/visible/active — every probe
// except "is it painted?" passes.
function checkNativeWindow(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [native-window] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [native-window] ${label}`); }
  };

  const c = generateC(parse(
    'import flash.display.NativeWindow;\n' +
    'import flash.display.NativeWindowInitOptions;\n' +
    'import flash.display.NativeWindowSystemChrome;\n' +
    'import flash.display.NativeWindowType;\n' +
    'import flash.display.NativeWindowRenderMode;\n' +
    'import flash.display.NativeWindowDisplayState;\n' +
    'import flash.display.NativeWindowResize;\n' +
    'import flash.geom.Rectangle;\n' +
    'var o:NativeWindowInitOptions = new NativeWindowInitOptions();\n' +
    'o.systemChrome = NativeWindowSystemChrome.NONE;\n' +
    'o.maximizable = false;\n' +
    'var a:String = NativeWindowSystemChrome.STANDARD;\n' +
    'var b:String = NativeWindowType.NORMAL;\n' +
    'var d:String = NativeWindowRenderMode.AUTO;\n' +
    'var e:String = NativeWindowDisplayState.MINIMIZED;\n' +
    'var f:String = NativeWindowResize.NONE;\n' +
    'var w:NativeWindow = new NativeWindow(o);\n' +
    'w.stage.scaleMode = "noScale";\n' +
    'var r:Rectangle = new Rectangle(600, 379, 600, 410);\n' +
    'w.bounds = r;\n' +
    'w.activate();\n' +
    'var g:Boolean = w.closed;\n' +
    'var h:Boolean = w.visible;\n' +
    'var i2:String = w.title;\n' +
    'w.close();\n'
  )).c;
  const preamble = RUNTIME_PREAMBLE.replace(/\r\n/g, '\n');
  const glue = readFileSync(join(root, 'vendor', 'window_glue.cc'), 'utf8');
  const webGlue = readFileSync(join(root, 'vendor', 'web_glue.cc'), 'utf8');

  const body = (sig: string): string => {
    const i = c.indexOf(sig);
    return i < 0 ? '' : c.slice(i, c.indexOf('\n}', i) + 2);
  };
  const count = (s: string, sub: string): number => s.split(sub).length - 1;
  // Same slice, but out of the glue source (body() reads the generated C).
  const glueBody = (sig: string): string => {
    const i = glue.indexOf(sig);
    return i < 0 ? '' : glue.slice(i, glue.indexOf('\n}', i) + 2);
  };

  // (1) The whole handler set is installed at creation. A window whose on_redraw
  // is missing is never rasterized and never presented: it stays black while every
  // other getter agrees with adl.
  const nwCtor = body('static void NativeWindow_ctor(NativeWindow* o, NativeWindowInitOptions* options) {');
  for (const h of ['ASC_window_on_mouse', 'ASC_window_on_wheel', 'ASC_window_on_redraw',
                   'ASC_window_on_frame', 'ASC_window_on_frame_delay', 'ASC_window_on_resize',
                   'ASC_window_on_close']) {
    check(`the new window is handed ${h} at creation`,
      nwCtor.includes(h + ',') || nwCtor.includes(h + ');'));
  }
  check('the ctor creates the window through the as_window_* seam, never the glue directly',
    nwCtor.includes('as_window_create(') && !nwCtor.includes('sk_window_create('));
  // Reverse half: the glue must actually install what it is handed. Without this,
  // the generated C above would look right and the window would still be dead.
  const glueCreate = (() => {
    const i = glue.indexOf('int sk_window_create(');
    return i < 0 ? '' : glue.slice(i, glue.indexOf('\n}', i));
  })();
  check('the glue installs all seven callbacks on every window it creates',
    ['on_mouse', 'on_wheel', 'on_redraw', 'on_frame', 'on_frame_delay', 'on_resize', 'on_close']
      .every(n => glueCreate.includes(`c->${n} = ${n};`)));
  // The capacity must agree across the seam, or windows beyond the smaller bound
  // silently fail to exist.
  const glueMax = /#define SK_MAX_WINDOWS (\d+)/.exec(glue);
  const cMax = /#define ASC_MAX_WINDOWS (\d+)/.exec(c);
  check('the two window-capacity constants agree (16)',
    glueMax !== null && cMax !== null && glueMax[1] === cMax[1] && cMax[1] === '16');

  // (2) No mirrored AS3 state: the `_win` id indexes the ASC_wins[] table and
  // every getter reads it back. `_win` starts at -1 so a half-constructed object
  // cannot alias window 0.
  check('the window object carries only the glue id, and starts it at -1',
    /\n\s*int _win;/.test(c) && nwCtor.includes('o->_win = -1;'));
  // (2b) …and `_win` must stay at NativeWindow's offset even when the SUBCLASS has
  // fields of its own. The emitter used to append the built-in base slots AFTER the
  // subclass's fields, so `class wsub extends NativeWindow { var fa:int; var fb:String; }`
  // came out as {…, fa, fb, _win}: NativeWindow_ctor's `o->_win = id` wrote
  // into `fa`, the subclass's own field write overwrote it, and every later
  // `stage` read (NativeWindow_get_stage casts to NativeWindow*) went through a
  // pointer fragment — ASC_w(-2137378480) → NULL ⇒ #1009. Measured on the TalkMED
  // app: its FixLaunchView (extends NativeWindow, 4 own fields) threw #1009 in its
  // Event.CLOSE handler and the exit(1) path took the whole app down (阶段一百四十五).
  // A base class with NO fields of its own (the demo windowTest, and the unit
  // fixture above) cannot show the bug, which is why it survived until a real app
  // subclassed a built-in. Asserted as the general rule: a subclass's slot list
  // must START with its base's slot list, verbatim.
  const subC = generateC(parse(
    'import flash.display.NativeWindow;\n' +
    'import flash.display.NativeWindowInitOptions;\n' +
    'class wsub extends NativeWindow {\n' +
    '  private var fa:int = 1;\n' +
    '  private var fb:String = "x";\n' +
    '  public function wsub() { super(new NativeWindowInitOptions()); }\n' +
    '}\n' +
    'var w:NativeWindow = new wsub();\n' +
    'w.close();\n'
  )).c;
  const slots = (src: string, cls: string): string[] => {
    const m = new RegExp(`^struct ${cls} \\{\\n([\\s\\S]*?)^\\};`, 'm').exec(src);
    return m === null ? [] : m[1].trim().split('\n').map((l) => l.trim()).filter((l) => l !== '').slice(1);
  };
  const baseSlots = slots(subC, 'NativeWindow');
  const subSlots = slots(subC, 'wsub');
  check('a NativeWindow subclass repeats the base slot list first, own fields after it',
    baseSlots.length > 0 && baseSlots.every((l, i) => subSlots[i] === l));
  // `_win` is the LAST base slot (right after the EventDispatcher trio) and must
  // still precede every own field of the subclass. Written against the slot-list
  // positions rather than a named field: minSize/maxSize used to be placeholder
  // FIELDS pinned here, until 阶段一百九十六 turned them into real accessors backed
  // by the glue's own size table, so no field name is stable enough to pin.
  check('`_win` is the last BASE slot, never after the subclass\'s own fields',
    baseSlots.indexOf('int _win;') === baseSlots.length - 1
    && subSlots.indexOf('int _win;') === baseSlots.length - 1
    && subSlots.indexOf('int fa;') > subSlots.indexOf('int _win;'));
  // The other built-in bases that own C-runtime-only slots are field-less, so the
  // same rule puts their slots BEFORE the subclass's first field.
  const scrC = generateC(parse(
    'import flash.display.Screen;\n' +
    'class ssub extends Screen { private var fa:int = 1; }\n'
  )).c;
  const scrSlots = slots(scrC, 'Screen');
  const ssubSlots = slots(scrC, 'ssub');
  // Screen's C-runtime-only slots are the display index, ONE cached Rectangle per
  // rectangle it answers (bounds, visibleBounds, safeArea) and the cached `mode`
  // (adl: ms.mode === ms.mode is true). The count is pinned because the subclass
  // layout below depends on it.
  check('a field-less base (Screen) still contributes its slots before the subclass\'s',
    scrSlots.length === 5 && scrSlots.every((l, i) => ssubSlots[i] === l)
    && ssubSlots.indexOf('int fa;') === 5);
  check('x/y/width/height are queries into the window table, not stored fields',
    body('static double NativeWindow_get_x(void* _this) {').includes('NativeWindow_coord(((NativeWindow*)_this)->_win, 0)')
    && body('static double NativeWindow_get_height(void* _this) {').includes('NativeWindow_coord(((NativeWindow*)_this)->_win, 3)'));
  check('the bounds setter writes through the glue, then re-sizes the Stage',
    body('static void NativeWindow_write_bounds(int id, double x, double y, double w, double h) {')
      .includes('as_window_set_bounds(id, (int)x, (int)y, (int)w, (int)h)')
    && body('static void NativeWindow_write_bounds(int id, double x, double y, double w, double h) {')
      .includes('ASC_window_apply_stage_size(id)'));
  check('closed reads the window table, so the OS closing a window is observable',
    body('static bool NativeWindow_get_closed(void* _this) {').includes('w->closed != 0'));

  // (3) Measured defaults: frame 400x232, and standard chrome puts the title bar
  // inside that frame, so the client starts at 400x200, while a chrome-less window
  // is its own client at the full 232. NativeWindowInitOptions has its own defaults.
  check('a new window defaults to a 400x200 client (400x232 frame) with standard chrome',
    nwCtor.includes('double cw = 400.0, ch = 200.0;') && nwCtor.includes('ch = 232.0;'));
  const optCtor = body('static void NativeWindowInitOptions_ctor(NativeWindowInitOptions* o) {');
  check('NativeWindowInitOptions defaults match adl (standard/normal/auto/false/true/true/true/null)',
    optCtor.includes('o->systemChrome = (char*)"standard";')
    && optCtor.includes('o->type = (char*)"normal";')
    && optCtor.includes('o->renderMode = (char*)"auto";')
    && optCtor.includes('o->transparent = false;')
    && optCtor.includes('o->maximizable = true;')
    && optCtor.includes('o->minimizable = true;')
    && optCtor.includes('o->resizable = true;')
    && optCtor.includes('o->owner = NULL;'));
  // A secondary Stage is not configured like the initial one: adl reports
  // scaleMode showAll and align "" until the app changes them. Its frameRate is
  // NOT set here — the frame rate is application-wide (see block (8)), so a new
  // window already reports and follows the one app rate.
  check('the new window\'s Stage starts at showAll / align "" and inherits the app rate',
    nwCtor.includes('w->stage->scale_mode = (char*)"showAll";')
    && nwCtor.includes('w->stage->align = (char*)""')
    && !nwCtor.includes('frame_rate'));

  // (4) close() is deferred by one frame: the flag is set when the glue retires the
  // window, so `closed` is still false in the frame that called close().
  check('close() only asks the glue to close (the id is not marked closed locally)',
    body('static void NativeWindow_close(void* _this) {').includes('as_window_close(')
    && !body('static void NativeWindow_close(void* _this) {').includes('closed = 1'));
  check('Event.CLOSE is dispatched when the window is actually retired',
    body('static void ASC_window_on_close(int id) {').includes('w->closed = 1;')
    && body('static void ASC_window_on_close(int id) {').includes('Event_new((char*)"close", false, false)'));
  check('the retire path drops the dangling Stage/object pointers (no use-after-free)',
    body('static void ASC_window_on_close(int id) {').includes('w->stage = NULL;')
    && body('static void ASC_window_on_close(int id) {').includes('w->window = NULL;'));

  // (5) Loud failure instead of a window object that does nothing, with AIR's exact
  // wording. The browser/headless stub returns -1, so the same path is taken there.
  check('a window that cannot be created throws AIR\'s Error #2012',
    nwCtor.includes('Error #2012: NativeWindow cannot be instantiated on this target.'));
  check('the browser backend reports "no second OS window" instead of faking one',
    /int sk_window_create\([\s\S]{0,2400}?return -1;/.test(webGlue)
    && preamble.includes('static inline int as_window_create('));
  check('toString matches adl',
    body('static char* NativeWindow_toString(void* _this) {').includes('[object NativeWindow]'));

  // (6) The token classes keep the measured string values -- in particular
  // Resize.NONE, which is the empty string (the same T/BR codes StageAlign uses).
  check('the NativeWindow token classes keep their measured values',
    c.includes('NativeWindowSystemChrome_ctor') && c.includes('NativeWindowResize_ctor')
    && c.includes('(char*)"standard"') && c.includes('(char*)"none"')
    && c.includes('(char*)"minimized"') && c.includes('(char*)"auto"'));

  // (7) NativeWindow extends EventDispatcher (AIR). This one is a LAYOUT contract,
  // not cosmetic inheritance: EventDispatcher_dispatchEvent() reads `listeners` at
  // offset 8 and `parent` at offset 16, and ASCWin.window is a void* — so the call
  // site `EventDispatcher_dispatchEvent(w->window, ...)` cannot be type-checked by
  // the C compiler. Registering NativeWindow with Object as its superclass emitted
  // `struct NativeWindow { vtable; int _win; }`, and dispatchEvent then read `_win`
  // (an int) as a listener table and `parent` past the end of the 16-byte
  // allocation. Closing a window SIGSEGV'd with KERN_INVALID_ADDRESS at 0x20, with
  // the stack EventDispatcher_dispatchEvent <- ASC_window_on_close <-
  // sk_service_destroy <- sk_run_loop <- sk_window_show_metal.
  const nwStruct = (() => {
    const i = c.indexOf('struct NativeWindow {');
    return i < 0 ? '' : c.slice(i, c.indexOf('};', i));
  })();
  check('NativeWindow is laid out as an EventDispatcher (listeners + parent, then _win)',
    /NativeWindow_vtable\* vtable;[\s\S]*?as_object\* listeners;[\s\S]*?Object\* parent;[\s\S]*?int _win;/.test(nwStruct));
  check('...and its vtable keeps EventDispatcher as the super',
    /static NativeWindow_vtable NativeWindow_vt = \{ "NativeWindow", &EventDispatcher_vt,/.test(c));
  check('...and the ctor builds the base part before touching _win',
    /EventDispatcher_ctor\(\(EventDispatcher\*\)o, NULL\);[\s\S]{0,40}o->_win = -1;/.test(nwCtor));
  check('Event.CLOSE reaches the window through the base-typed dispatcher',
    body('static void ASC_window_on_close(int id) {')
      .includes('EventDispatcher_dispatchEvent(w->window, Event_new((char*)"close", false, false))'));
  // The same invariant for the whole program, not just NativeWindow: any class
  // whose vtable advertises the EventDispatcher listener API must carry the base
  // fields first. Pinned over the generated C because the defect was invisible to
  // the C compiler at every dispatch site that takes a void* target.
  const structs = new Map<string, string>();
  for (const m of c.matchAll(/struct (\w+) \{\n([\s\S]*?)\n\};/g)) structs.set(m[1], m[2]);
  const brokenLayout: string[] = [];
  let advertised = 0;
  for (const m of c.matchAll(/static (\w+)_vtable \w+_vt = \{ "([^"]*)", &\w+_vt,([\s\S]*?)\};/g)) {
    if (!m[3].includes('EventDispatcher_dispatchEvent')) continue;
    advertised++;
    const s = structs.get(m[1]) ?? '';
    if (!s.includes('as_object* listeners;') || !s.includes('Object* parent;')) brokenLayout.push(m[2]);
  }
  check(`every event-dispatching class carries the EventDispatcher fields (${advertised} classes)`,
    advertised >= 20 && brokenLayout.length === 0);
  if (brokenLayout.length > 0) console.log(`      broken layout: ${brokenLayout.join(', ')}`);

  // The example that drove this item: windowTest.as subclasses NativeWindow and the
  // demo constructs it from a real click. If either half stopped existing, the pins
  // above would still pass on a class nothing instantiates.
  const winTest = readFileSync(join(root, 'examples', 'air-native', 'src', 'demo', 'windowTest.as'), 'utf8');
  const ntWindow = readFileSync(join(root, 'examples', 'air-native', 'src', 'demo', 'NtWindow.as'), 'utf8');
  check('the reproducing example still subclasses NativeWindow and activates it',
    /super\(windowOptions\)/.test(winTest) && /this\.activate\(\)/.test(winTest)
    && /bounds = rect/.test(winTest));
  check('...and the demo still opens it from a click handler',
    /new windowTest\(\)/.test(ntWindow) && /addEventListener\(MouseEvent\.CLICK/.test(ntWindow));

  // (8) ONE frame clock for the whole application. AIR's Stage.frameRate is
  // application-wide ("setting the frameRate property of one Stage object changes
  // the frame rate for all Stage objects" — AS3 reference; measured with adl:
  // set 12 on a secondary window's stage and the main window's stage reads 12, and
  // both windows tick at 12). So the rate cannot be a struct Stage field, and the
  // event loop must dispatch ONE application frame — not one frame per window.
  // Per-window ticks broadcast ENTER_FRAME once per window, so every listener
  // counted the SUM of the windows' rates: with the initial window following the
  // display rate and a second window at 24, an FPS meter read 120+24 = 168 instead
  // of 120. The same multiplication advanced playing MovieClips and ran the GC
  // slice / async retire once per window per frame.
  check('frameRate is one application-wide value, not a per-Stage field',
    c.includes('static double ASC_app_frame_rate;')
    // Default 24 -- AIR's Stage.frameRate before any assignment (measured on
    // adl 51.4.1, temp/frprobe). It used to default to 0, which this compiler read
    // as "follow the display refresh rate" (so an app that never set a rate ran at
    // the panel's 120Hz and `stage.frameRate` read back 0 -- what Fps.as printed in
    // its overlay). `[SWF(frameRate = N)]` is the document class's override and
    // reaches the emitted initializer (temp/tkmeet-mac/talkmed.c: = 60, the
    // talkmed-meeting descriptor; the [SWF] probe emits = 30).
    && (c.includes('static double ASC_app_frame_rate = 24;') || /static double ASC_app_frame_rate = [0-9.]+;/.test(c))
    && !c.includes('offsetof(Stage, frame_rate)')
    && !c.includes('->frame_rate'));
  check('the Stage.frameRate setter CLAMPS to AIR\'s 0.01..1000 range',
    // Measured read-backs on adl 51.4.1 (temp/frclamp): -5 and 0 become 0.01,
    // 2000 and 1e9 become 1000, while 0.005 / 0.01 / 12.5 / 1000 pass through (and
    // NaN stays NaN).
    c.includes('void Stage_set_frameRate(void* _this, double value) {')
    && body('void Stage_set_frameRate(void* _this, double value) {').includes('if (value <= 0.0) value = 0.01;')
    && body('void Stage_set_frameRate(void* _this, double value) {').includes('else if (value > 1000.0) value = 1000.0;')
    && body('void Stage_set_frameRate(void* _this, double value) {').includes('ASC_app_frame_rate = value;'));
  check('every Stage\'s frameRate getter/setter proxies that one value',
    c.includes('double Stage_get_frameRate(void* _this) { (void)_this; return ASC_app_frame_rate; }'));
  check('the frame cadence is read from the application rate, not a stage field',
    body('static double ASC_window_on_frame_delay(int id) {').includes('double fr = ASC_app_frame_rate;'));
  check('a NaN rate cannot poison the pacer deadline (it falls back to the refresh)',
    // NaN fails both <= and >, so the guard must be a negated > comparison.
    body('static double ASC_window_on_frame_delay(int id) {').includes('if (!(fr > 0.0)) {'));
  // NOTE: the loop itself no longer dispatches the frame — it runs the shared
  // sk_pump_frame, and so does the live-resize event watch, which is what makes a
  // frame during a window drag literally the same frame as a frame here (see
  // checkWindowFrame / docs/zh-cn/win32.md §2.8). The "ONE application frame"
  // invariant therefore lives in the pump: one deadline, one on_frame call.
  const pumpBody = glueBody('static double sk_pump_frame(void) {');
  check('the event loop runs ONE application frame (one deadline, one on_frame call)',
    !glue.includes('double next[SK_MAX_WINDOWS]')
    && glue.includes('static double g_app_next = 0.0;')
    && count(glueBody('static void sk_run_loop(void) {'), 'sk_pump_frame()') === 1
    && count(glueBody('static void sk_run_loop(void) {'), 'on_frame(') === 0
    && count(pumpBody, 'on_frame(') === 1
    && count(pumpBody, 'on_frame_delay(') === 1);
  check('...and that one frame tick marks every visible window dirty',
    pumpBody.includes('if (c->used && !c->destroy_pending && c->visible) c->dirty = 1;'));

  // (9) EVERY window may composite on the GPU. AIR's NativeWindowRenderMode default
  // is AUTO, and under a GPU-window build (<renderMode>direct</renderMode> =>
  // ASC_RENDER_WINGPU) AUTO means the GPU. It could not be honoured, because the
  // Metal backend was a PROCESS-WIDE singleton (one CAMetalLayer, one
  // GrDirectContext, one drawable, one surface) and sk_window_create() never
  // attached a layer at all — renderMode was stored in ASCWin.render_mode and read
  // by nobody. Every runtime NativeWindow therefore took the CPU path: a full-frame
  // Skia rasterization plus an SDL_UpdateTexture upload of 600x410 @2x = 3.9 MB per
  // window per frame (~470 MB/s at 116 fps). Measured cost: +12-14% CPU per window,
  // 44% with three open. The state is now per window, keyed by the same id the rest
  // of the seam hands out.
  const metalGlue = readFileSync(join(root, 'vendor', 'metal_glue.mm'), 'utf8');
  check('the Metal backend keeps one slot per window, not one global layer/drawable',
    /static MtlWin g_mtl\[/.test(metalGlue)
    && !/static CAMetalLayer\* g_layer/.test(metalGlue)
    && !/static id<CAMetalDrawable> g_drawable/.test(metalGlue));
  check('...and its capacity matches both window tables',
    (() => {
      const m = /#define SK_MTL_MAX_WINDOWS (\d+)/.exec(metalGlue);
      return m !== null && m[1] === cMax?.[1] && m[1] === '16';
    })());
  check('every Metal entry point is keyed by the window id',
    ['sk_mtl_init(int win_id, void* layer)', 'sk_mtl_destroy(int win_id)',
     'sk_mtl_begin_frame(int win_id, int width, int height)', 'sk_mtl_flush(int win_id)']
      .every(sig => metalGlue.includes(sig)));
  // The window parameter cannot be named `id`: in Objective-C++ that shadows the id
  // TYPE, so `id<CAMetalDrawable>` inside the function parses as a comparison and
  // the file stops compiling.
  check('the Metal entry points avoid the ObjC++ id keyword as a parameter name',
    !/sk_mtl_(?:init|destroy|begin_frame|flush)\(int id\b/.test(metalGlue));

  // Glue half: the layer is attached per window, on request, and released before
  // the SDL window that owns it.
  check('the glue attaches a GPU surface to a window when the caller asks for one',
    glue.includes('static int sk_attach_metal(WinCtx* c, int id)')
    && glue.includes('static int sk_attach_d3d(WinCtx* c, int id)')
    && glue.includes('static int sk_attach_gpu(WinCtx* c, int id)')
    && glueCreate.includes('if (gpu) attached = sk_attach_gpu(c, id);')
    && glueCreate.includes('if (!attached && !sk_attach_cpu(c))'));
  check('a build without a GPU window backend cannot mint a GPU window',
    /#ifndef ASC_RENDER_WINGPU\s*\n\s*gpu = 0;/.test(glue));
  check('the GPU state and its view go before the SDL window they belong to',
    /if \(c->is_gpu\) \{[\s\S]{0,300}?sk_mtl_destroy\(i\);\s*\n[\s\S]{0,200}?SDL_Metal_DestroyView\(\(SDL_MetalView\)c->metal_view\);\s*\n[\s\S]{0,300}?SDL_DestroyWindow\(c->win\)/.test(glue));

  // Generated-C half: the backend is chosen from renderMode, which is the ONLY
  // place in a Metal build where a window can still ask for software.
  check('a new window asks for the GPU unless renderMode says cpu',
    nwCtor.includes('char* want_mode = (options != NULL && options->renderMode != NULL) ? options->renderMode : (char*)"auto";')
    && nwCtor.includes('gpu = (strcmp(want_mode, "cpu") != 0) ? 1 : 0;'));
  check('...and that request exists only in a build that has the backend',
    /#ifdef ASC_RENDER_WINGPU\s*\n\s*gpu = \(strcmp\(want_mode, "cpu"\) != 0\) \? 1 : 0;\s*\n\s*#endif/.test(nwCtor));
  check('the request reaches the glue, and the answer is what the render path reads',
    /as_window_create\([\s\S]{0,300}?\bgpu,/.test(nwCtor) && nwCtor.includes('w->is_gpu = gpu;'));
  check('a GPU window owns no CPU surface (its frame canvas is acquired per frame)',
    nwCtor.includes('if (!w->is_gpu) {')
    && nwCtor.indexOf('if (!w->is_gpu) {') < nwCtor.indexOf('void* surface = as_skia_surface_new(pw, ph);'));
  check('the GPU frame calls carry the window id (a shared layer would corrupt)',
    body('static int ASC_window_render(int id) {').includes('as_skia_gpu_begin_frame(id, w->pw, w->ph)')
    && body('static int ASC_window_render(int id) {').includes('if (w->is_gpu) as_skia_gpu_flush(id);'));
  // The initial window's title must honour an assignment made BEFORE the OS window
  // exists: the document class runs first, so `stage.nativeWindow.title = X` lands in
  // w->title while the glue (which only touches an already-open window) ignores it.
  // D7: adl showed the app's title while we kept the app.xml descriptor's.
  check('Stage.showWindow re-claims a title the app set before the window existed',
    body('void Stage_showWindow(void* _this, double width, double height, char* title) {')
      .includes('if (w->title != NULL && w->title[0] != 0) title = w->title;'));
  // 阶段四百三十六: the surface is the WINDOW's own slot now (no process-wide
  // ASC_stage3d_*), and the composite is gated on that window's Stage3D.visible.
  // 阶段四百六十八: each window now holds FOUR viewport slots (ASCS3DSlot s3d[4]);
  // the composite walks them in ascending index order ([0] bottom, [3] top) and the
  // GPU gate reads the per-slot _sl->ready/_sl->tex, not a single w->s3d_*.
  check('Stage3D composites only into a GPU window (AIR: software windows do not)',
    body('static int ASC_window_render(int id) {')
      .includes('if (w->is_gpu && _sl->ready && _sl->tex != NULL && _s3vis) {'));
  check('the composite walks all four viewport slots in index order (bottom to top)',
    body('static int ASC_window_render(int id) {')
      .includes('for (int _si = 0; _si < ASC_S3D_MAX_VIEWPORTS; _si++) {')
    && body('static int ASC_window_render(int id) {').includes('ASCS3DSlot* _sl = &w->s3d[_si];'));
  // A resize must not hand a GPU window a CPU surface it never draws into: the
  // next frame walks the is_gpu branch and would leak the replacement surface.
  const onResize = body('static void* ASC_window_on_resize(int id, int lw, int lh, int pw, int ph, double scale) {');
  check('resizing a GPU window only re-sizes the drawable, never allocates a surface',
    onResize.indexOf('if (w->is_gpu) {') >= 0
    && onResize.indexOf('if (w->is_gpu) {') < onResize.indexOf('as_skia_surface_new_tagged('));

  // Seam half: the backend request must cross both signatures, and the headless /
  // browser stub must accept it rather than fall out of sync with the caller.
  // Both as_window_create definitions must move together: the Skia one reaches the
  // glue, the pure-C stub (Emits for --target without Skia) does not, and only the
  // compile of a stub build catches the drift — which is a 14th argument to a 13
  // parameter function, i.e. "too many arguments to function call" in generated C.
  // The same seam now also carries the pair of per-window style flags, so the audit
  // counts the arguments of every sk_open_window call site instead of trusting one
  // signature to have been updated everywhere (see unit: platform/InitialWindowStyle).
  const seamDefs = count(preamble, 'as_window_create(int w, int h, const char* title, int resizable, int maximizable, int minimizable,');
  // The stub's cast is matched as the whole decorated/highdpi/gpu run, not as a bare
  // (void)gpu;: the shader seam (as_shader_translate_program) now also takes a gpu
  // handle it discards on the non-GLSL arm, so a whole-file count of the bare cast
  // would measure that function too and go red on a change that has nothing to do
  // with windows.
  check(`every as_window_create definition takes the backend request (${seamDefs})`,
    seamDefs === 2
    && count(preamble, 'int gpu,') === seamDefs + 1  // + the sk_window_create extern
    && count(preamble, '(void)decorated; (void)highdpi; (void)gpu;') === seamDefs
    && preamble.includes('return sk_window_create(w, h, title, resizable, maximizable, minimizable, decorated, highdpi, gpu,'));
  check('the GPU frame helpers take the window id too',
    preamble.includes('static inline void* as_skia_gpu_begin_frame(int id, int w, int h)')
    && preamble.includes('static inline void as_skia_gpu_flush(int id)')
    && preamble.includes('extern void* sk_gpu_begin_frame(int id, int w, int h);'));
  check('the no-window stub keeps the same arity',
    webGlue.includes('int gpu,') && webGlue.includes('(void)gpu;'));
  // Reverse half: the acceptance example must keep exercising the DEFAULT
  // (AUTO -> GPU) path. If it pinned renderMode to cpu, the Metal branch would stop
  // being driven by any example and these pins would pass on code nothing runs.
  check('the acceptance example still takes the default renderMode',
    !/windowOptions\.renderMode/.test(winTest.replace(/\/\/[^\n]*/g, '')));

  if (ok > 0) console.log(`[native-window] ${ok} NativeWindow checks passed`);
  return bad;
}

// ---- backend parity: the sk_window_* seam + the socket fd seam ----
//
// 阶段九十四·二十七：两个“只改了一边”的静默断裂，原生/原生与 wasm 家族都踩过，
// 且都不会让任何测试变红：
//
//   1. 生成的 C 在 ASC_USE_WINDOW 下无条件声明并调用整族 sk_window_*；但它由
//      **两个**胶水文件分别实现（native 的 window_glue.cc 与 web 的 web_glue.cc）。
//      文字输入 seam 只加进了 native，web 就缺三个符号 —— 一直到 wasm-ld 报
//      `undefined symbol: sk_window_text_take` 才暴露（`--target wasm --package web`）。
//   2. socket 状态机的 as_sock_drop_fd/as_sock_free 在**每个**目标都跑，却直接调
//      POSIX 的 close(fd)；WASI/Windows 不含 <unistd.h>，C99+ 下未声明的 close 是硬错误
//      —— `--target wasm` 对整个 examples/ 报 `call to undeclared function 'close'`。
//
// 所以这里钉住两条不变量：(a) 两个胶水后端提供的 sk_window_* 集合只在
// 有文档的 native 专属符号上有差；(b) socket 的 fd 关闭只有一个平台无关入口。
function checkBackendParity(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [backendparity] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [backendparity] ${label}`); }
  };

  // 定义形态：行首是返回类型，然后 sk_window_<name>(（native 与 web 两个文件都是这一风格）。
  // `static` 定义**不算 seam**：静态函数不参与链接，生成 C 根本引用不到它（如
  // sk_window_size_defaults/size_floor 这两个胶水内部助手，它们只被 window_glue.cc
  // 自己的 sk_window_limits_default 调用）。把这族算进来只会把「内部助手」误报成
  // 「web 缺符号」，反而埋住真正的缺口（阶段一百九十六实测：两个内部助手进集合后
  // 这条钉直接变红）。
  const defRe = /^(?:int|void|double|float|long|unsigned|char|size_t|short|bool)\s*\**\s*(sk_window_\w+)\s*\(/gm;
  const seamDefs = (rel: string): Set<string> =>
    new Set([...readNorm(join(root, rel)).matchAll(defRe)].map((m) => m[1]));
  const nativeDefs = seamDefs(join('vendor', 'window_glue.cc'));
  const webDefs = seamDefs(join('vendor', 'web_glue.cc'));
  const nativeOnly = [...nativeDefs].filter((n) => !webDefs.has(n));

  // 允许的 native 专属 seam 符号分两类：
  //  (a) GPU 窗口后端入口（show_metal/show_gpu）：只在 ASC_RENDER_WINGPU 下被生成 C
  //      声明/调用（Metal 还是 D3D12 由胶水内部选），web 从不定义该宏，故无需 web 实现。
  //  (b) GPU 胶水内部 seam（is_transparent/present_layered_pixels，阶段四百五十九）：
  //      由 d3d_glue.cc 跨编译单元调用（透明 GPU 窗读回→ULW），**生成 C 从不引用**，
  //      web 也从不链接 d3d_glue.cc，故同样无需 web 实现。
  const NATIVE_ONLY = ['sk_window_show_metal', 'sk_window_show_gpu',
    'sk_window_is_transparent', 'sk_window_present_layered_pixels'];
  const unlisted = nativeOnly.filter((n) => !NATIVE_ONLY.includes(n));
  check('every native-only sk_window_* seam symbol is a documented GPU-only one',
    unlisted.length === 0);
  check('the GPU-only exemption is real: runtime.ts declares it under ASC_RENDER_WINGPU',
    /#ifdef ASC_RENDER_WINGPU[\s\S]{0,400}?extern int sk_window_show_gpu\s*\(/.test(
      readNorm(join(root, 'src', 'runtime.ts'))));
  // 反向：web 不得凭空多出 native 没有的 seam 符号（那说明两边已经分叉）。
  const webOnly = [...webDefs].filter((n) => !nativeDefs.has(n));
  check('web defines no sk_window_* seam symbol that native lacks', webOnly.length === 0);

  // 阶段二百五十五 的菜单 seam 与上面同一类断裂：生成的 C 在 ASC_USE_WINDOW 下
  // 无条件调用 sk_menu_install_app/sk_menu_install_dock/sk_menu_supported/
  // sk_dock_bounce/sk_window_set_auto_exit，而 web 目标也只链接 web_glue.cc。
  // 只实现 native 那一半 ⇒ `--target wasm --package web` 链接期报
  // undefined symbol（浏览器本就没有菜单栏，但**符号必须在**、行为必须是空桩）。
  const menuRe = /^(?:int|void)\s*\**\s*(sk_menu_\w+|sk_dock_bounce|sk_window_set_auto_exit)\s*\(/gm;
  const menuSeam = (rel: string): Set<string> =>
    new Set([...readNorm(join(root, rel)).matchAll(menuRe)].map((m) => m[1]));
  const nativeMenu = menuSeam(join('vendor', 'window_glue.cc'));
  const webMenu = menuSeam(join('vendor', 'web_glue.cc'));
  const missingOnWeb = [...nativeMenu].filter((n) => !webMenu.has(n));
  check('both backends define the whole flash.desktop menu seam',
    nativeMenu.size >= 5 && missingOnWeb.length === 0);
  // ...and the SIGNATURE has to match too, not just the name. The generated C declares
  // these two `void` (runtime.ts's menu seam), while web_glue.cc used to return `int`:
  // native C compilers never compare across translation units, so it went unnoticed
  // until a web build, where wasm-ld reports `function signature mismatch:
  // sk_menu_install_app` on EVERY link (measured 2026-11-13, emcc 3.1.44). Nothing
  // reads the result, so `void` is the honest declaration.
  {
    const webGlue = readNorm(join(root, 'vendor', 'web_glue.cc'));
    const declared = readNorm(join(root, 'src', 'runtime.ts'));
    check('the generated C declares the menu installers as void',
      declared.includes('extern void sk_menu_install_app(') &&
      declared.includes('extern void sk_menu_install_dock('));
    check('the web stubs return void, matching that declaration',
      /^void sk_menu_install_app\(/m.test(webGlue) &&
      /^void sk_menu_install_dock\(/m.test(webGlue) &&
      !/^int sk_menu_install_(?:app|dock)\(/m.test(webGlue));
  }
  // 文字输入 seam 必须在两个后端都落地（这正是断链的那三个）。
  check('the composed-text seam is implemented by BOTH backends',
    ['sk_window_text_take', 'sk_window_text_edit_take', 'sk_window_set_text_input_rect']
      .every((n) => nativeDefs.has(n) && webDefs.has(n)));

  // ---- socket fd seam ----
  const preamble = readNorm(join(root, 'src', 'runtime.ts'));
  // NOTE: the guard is ASC_SOCK_NATIVE (not POSIX) since Windows joined the seam: the
  // real body is now as_sock_close_handle, which is close() on POSIX and closesocket()
  // on Winsock. The pin's intent is unchanged -- a real body for the targets that have
  // sockets, an inert stub for the ones that do not.
  check('as_sock_close_fd has a real body and an inert no-backend stub',
    preamble.includes('static inline void as_sock_close_fd(int fd) { as_sock_close_handle(fd); }') &&
    preamble.includes('static inline void as_sock_close_fd(int fd) { (void)fd; }'));
  // 裸 close(s->fd) 一旦回来，WASI/Windows 就会重新编译失败。
  check('no unguarded close(s->fd) survives in the socket state machine',
    !/close\(s->fd\)/.test(preamble));
  // struct sockaddr_storage 由 sys/socket.h 提供；定义必须整体待在 POSIX 守卫内，
  // 否则其参数类型在 WASI 上是不完整类型（-Wvisibility）。
  check('as_sock_fill_addr lives entirely inside the socket-platform guard',
    /#ifdef ASC_SOCK_NATIVE\nstatic void as_sock_fill_addr[\s\S]*?\n}\n#endif/.test(preamble));

  // ---- GPU-window seam: BOTH backend files must implement the neutral five ----
  // 生成的 C 在 ASC_RENDER_WINGPU 下无条件引用 sk_gpu_begin_frame / sk_gpu_flush
  // （ASC_window_render），而它们由**后端文件**实现：macOS 的 metal_glue.mm、
  // Windows 的 d3d_glue.cc（window_glue.cc 的 sk_attach_gpu 只负责二选一）。
  // 「运行期不会被调到」≠「链接期不需要」——那一对 static inline 包装器一旦被发射，
  // 符号就必须可解析。2026-10-09 实测：五个名字只在 D3D12 侧落地，于是
  // `node src/index.ts --air-app examples/air-native/air-native-app.xml --target native`
  // 报 `_sk_gpu_begin_frame` / `_sk_gpu_flush` 未定义（referenced from _ASC_window_render），
  // 而**整套测试全绿**——因为 examples 的 air-native 单元不带 --air-app
  // （ASC_RENDER_WINGPU 从未定义，GPU 分支从未被编译）。下面三条钉住它。
  const wingpuStart = preamble.indexOf('#ifdef ASC_RENDER_WINGPU');
  const wingpu = preamble.slice(wingpuStart, preamble.indexOf('#endif', wingpuStart));
  const gpuSeam = [...new Set([...wingpu.matchAll(/extern\s+\S+\s+\**(sk_gpu_\w+)\s*\(/g)].map((m) => m[1]))];
  // 定义形态：行首是返回类型，参数表之后紧跟 `{`（多行签名也认，因 [^;] 可跨行）。
  const gpuDefRe = /^[ \t]*(?:int|void|void\*|uint64_t)\s+(sk_gpu_\w+)\s*\([^;]*\)\s*\{/gm;
  const defsOf = (rel: string): Set<string> =>
    new Set([...readFileSync(join(root, rel), 'utf8').matchAll(gpuDefRe)].map((m) => m[1]));
  const metalDefs = defsOf(join('vendor', 'metal_glue.mm'));
  const d3dDefs = defsOf(join('vendor', 'd3d_glue.cc'));
  check(`the GPU-window seam is those six names and no more (${gpuSeam.join(', ')})`,
    gpuSeam.length === 6
    && gpuSeam.every((n) => /^sk_gpu_(init|destroy|begin_frame|flush|draw_texture|generation)$/.test(n)));
  check('metal_glue.mm implements every sk_gpu_* the generated C can reference',
    gpuSeam.every((n) => metalDefs.has(n)));
  check('d3d_glue.cc implements every sk_gpu_* the generated C can reference',
    gpuSeam.every((n) => d3dDefs.has(n)));
  // 例外只有 HDR 上屏的那两个（video.md §16.12）：它们**不被生成的 C 引用**，
  // 而是视频接缝（vendor/video_glue.c）每帧问窗口「你现在是不是 HDR」。
  // 只有 D3D12 后端有 scRGB 交换链，所以 metal_glue.mm 不实现它们是对的——
  // 其余构建由 video_glue.c 的 static 桩回答「不是 HDR」，SDR 路径逐字节不变。
  const HDR_SEAM = ['sk_gpu_hdr_active', 'sk_gpu_hdr_white'];
  // 另一类 GPU 胶水内部 seam（阶段四百六十）：sk_gpu_set_transparent 由 window_glue.cc
  // 在 NativeWindowInitOptions.transparent 写在 GPU bind 之后时调用（置 layered + 重建离屏
  // 表面），**生成 C 从不引用**，metal_glue.mm 也不实现（macOS 走 sk_mac_apply_gpu_transparent）。
  const GPU_INTERNAL_SEAM = ['sk_gpu_set_transparent'];
  check('...and the only sk_gpu_* outside that seam are the HDR pair + the post-init transparent switch',
    [...metalDefs, ...d3dDefs].every((n) => gpuSeam.includes(n) || HDR_SEAM.includes(n) || GPU_INTERNAL_SEAM.includes(n)));
  check('metal_glue.mm invents no HDR status (its builds answer SDR through the stub)',
    HDR_SEAM.every((n) => !metalDefs.has(n)));
  const videoGlue = readFileSync(join(root, 'vendor', 'video_glue.c'), 'utf8');
  check('non-D3D builds answer "not HDR" through a static stub in video_glue.c',
    /static int sk_gpu_hdr_active\(void\) \{ return 0; \}/.test(videoGlue)
    && /static float sk_gpu_hdr_white\(void\) \{ return 0\.0f; \}/.test(videoGlue));

  if (ok > 0) console.log(`[backendparity] ${ok} cross-backend seam checks passed`);
  return bad;
}

// Null-receiver member access (阶段九十四·十二). AIR throws TypeError #1009 for a
// property/method access on null (any static type) and #1006 for a null Function
// call. adl ground truth: temp/nullprobe/NullMain.as -> adl_null.txt.
// Windows window backend: the high-DPI latch and the live-resize frame
// (阶段一百二十七). A window drag/resize runs inside the OS's own modal message
// loop, entered from within SDL_PumpEvents, so the shared loop is blocked for the
// whole drag and the ONLY frames that happen are the ones SDL's live-resize event
// watch drives. Two things must therefore hold, and both are invisible to
// architecture-dependent code review:
//
//   1. the watch must be armed on EVERY window, the main one included — it was
//      armed only for NativeWindows, so a main-window drag froze completely;
//   2. the watch must run the loop's own PACED frame for all windows, not a
//      private unpaced tick of the dragged window (which sped the app's
//      ENTER_FRAME up to the OS message rate and left every other window frozen).
//
// Ground truth, measured under a REAL Windows modal move loop (2.5 s caption
// drag; temp/dpiprobe/probe8.c enters the loop via WM_NCLBUTTONDOWN/HTCAPTION):
//   watch before the fix -> loopIters +1, appFrames +1235 (≈494 fps), the other
//                           window's renders +0 (frozen)
//   watch after  the fix -> loopIters +1, appFrames +156 (≈62 fps, paced), the
//                           other window's renders +156
// The same run shows what feeds the watch on Windows: 235 EXPOSED (SDL's
// USER_TIMER_MINIMUM live-resize timer, armed in WM_ENTERSIZEMOVE) + 75 MOVED
// (WM_WINDOWPOSCHANGED, sent on every step of the drag).
function checkWindowFrame(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [windowframe] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [windowframe] ${label}`); }
  };

  // 本仓库的 .cc 是 CRLF 检出，正则里只要跨行就必须先归一化换行。
  const glue = readFileSync(join(root, 'vendor', 'window_glue.cc'), 'utf8').replace(/\r\n/g, '\n');
  const code = stripComments(glue);
  // 取 name 的**定义体**（跳过同名声明/调用）：找 name( 后配平参数表，紧跟 `{` 的才是定义。
  const bodyOf = (name: string): string => {
    for (let i = glue.indexOf(`${name}(`); i >= 0; i = glue.indexOf(`${name}(`, i + 1)) {
      let j = i + name.length; // at '('
      let depth = 0;
      for (; j < glue.length; j++) {
        if (glue[j] === '(') depth++;
        else if (glue[j] === ')') { depth--; if (depth === 0) break; }
      }
      let k = j + 1;
      while (k < glue.length && /\s/.test(glue[k])) k++;
      if (glue[k] !== '{') continue;
      let d = 0;
      for (; k < glue.length; k++) {
        if (glue[k] === '{') d++;
        else if (glue[k] === '}') { d--; if (d === 0) return glue.slice(i, k + 1); }
      }
    }
    return '';
  };

  // ---- the high-DPI latch ----
  // A DPI-unaware process has its whole window bitmap stretched by the compositor
  // on a scaled monitor, so <requestedDisplayResolution>high changed nothing on
  // screen. SDL_HINT_WINDOWS_DPI_SCALING=1 is what makes SDL_WINDOW_ALLOW_HIGHDPI
  // mean anything on Windows (measured: 1000x680 logical -> 1500x1020 physical at
  // 150% scaling). It must be latched BEFORE the first SDL_Init(SDL_INIT_VIDEO),
  // which is why every video entry point goes through sk_video_init().
  check('the Windows DPI-scaling hint is latched inside #ifdef _WIN32 + #ifdef ASC_DISPLAY_HIGH',
    /#ifdef _WIN32\n#ifdef ASC_DISPLAY_HIGH\n[\s\S]{0,8000}?SDL_SetHint\(SDL_HINT_WINDOWS_DPI_SCALING, "1"\);\n#endif\n#endif/.test(glue));
  check('...and that is its only occurrence (a standard build stays DPI-unaware)',
    (glue.match(/SDL_HINT_WINDOWS_DPI_SCALING/g) ?? []).length === 1);
  check('all video start-up is routed through sk_video_init (so no init can skip the hint)',
    (code.match(/\bSDL_Init\(SDL_INIT_VIDEO\)/g) ?? []).length === 1 &&
    bodyOf('sk_video_init').includes('SDL_Init(SDL_INIT_VIDEO)') &&
    (code.match(/sk_video_init\(\)/g) ?? []).length >= 5);

  // ---- the watch must exist on every window ----
  // sk_window_create arms it for NativeWindows; the main window is opened by
  // sk_window_show (CPU) / sk_window_show_metal (macOS GPU) / sk_window_show_gpu
  // (Windows GPU) and each of those must arm it too. It was missing from the two
  // GPU ones, so a main-window drag froze its animation entirely.
  const entries = ['sk_window_show', 'sk_window_show_metal', 'sk_window_show_gpu', 'sk_window_create'];
  for (const name of entries) {
    check(`the live-resize watch is armed on the window ${name} opens`,
      bodyOf(name).includes('SDL_AddEventWatch(live_resize_watch'));
  }
  check('...and no path that opens a window is left without one',
    (glue.match(/SDL_AddEventWatch\(live_resize_watch/g) ?? []).length === entries.length);

  // ---- the watch must run the SHARED frame, not a private per-window tick ----
  const watch = bodyOf('live_resize_watch');
  check('the watch runs the shared frame pump', watch.includes('sk_pump_frame();'));
  check('...and ticks no frame nor presents any window of its own',
    !/\bon_frame\b/.test(watch) && !/\bon_redraw\b/.test(watch) && !/\bpresent_frame\b/.test(watch));
  check('the watch accepts every event that arrives DURING a drag (MOVED/RESIZED/EXPOSED)',
    ['SDL_WINDOWEVENT_SIZE_CHANGED', 'SDL_WINDOWEVENT_RESIZED', 'SDL_WINDOWEVENT_EXPOSED',
     'SDL_WINDOWEVENT_MOVED'].every((n) => watch.includes(n)));

  // ---- one paced application frame for the whole application ----
  const pump = bodyOf('sk_pump_frame');
  check('the application frame is dispatched from exactly one place',
    (code.match(/on_frame\(/g) ?? []).length === 1 && pump.includes('on_frame(clock)'));
  check('the loop and the watch run that same pump',
    bodyOf('sk_run_loop').includes('sk_pump_frame()') && watch.includes('sk_pump_frame()'));
  check('the pump paces against the shared deadline (a drag cannot out-run frameRate)',
    pump.includes('if (t >= g_app_next)'));
  check('a new frame dirties every visible window (hidden/dying ones excluded)',
    pump.includes('if (c->used && !c->destroy_pending && c->visible) c->dirty = 1;'));
  check('the pump is re-entrancy guarded (its callbacks run real AS3)',
    pump.includes('if (in_pump) return g_app_next;'));

  if (ok > 0) console.log(`[windowframe] ${ok} window-frame checks passed`);
  return bad;
}

// Null-receiver member access (阶段九十四·十二). AIR throws TypeError #1009 for a
// property/method access on null (any static type) and #1006 for a null Function
// call. adl ground truth: temp/nullprobe/NullMain.as -> adl_null.txt.
function checkNullRef(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [nullref] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [nullref] ${label}`); }
  };
  const pre = RUNTIME_PREAMBLE.replace(/\r\n/g, '\n');
  const c = generateC(parse('var s:Sprite = null;\nvar o:Object = null;\nvar a:Array = null;\n' +
    'var st:String = null;\nvar r1:* = s.x;\ns.x = 5;\ns.hitTestPoint(0, 0);\n' +
    'var r2:* = o.x;\nvar r3:* = a[0];\nvar r4:* = a.length;\na[0] = 1;\n' +
    'var r5:* = st.length;\nst.charAt(0);\n')).c;
  // (1) The two runtime guards exist with the measured ids/messages.
  check('as_req_obj raises TypeError #1009 on NULL',
    /static void\* as_req_obj\(void\* p\)\s*\{\s*if \(p == NULL\)/.test(c)
    && c.includes('Error #1009: Cannot access a property or method of a null object reference.'));
  check('as_req_fn raises the #1006 "value is not a function" for a null Function',
    /static as_fn as_req_fn\(as_fn f, const char\* name\)/.test(c)
    && /if \(f == NULL\) \{ as_throw_not_function\(name\); return NULL; \}/.test(c));
  // (2) Every receiver kind is guarded: class field, class method, Object, Array
  // index read/write, String length + method.
  check('a nullable class instance field read is guarded',
    /as_req_obj\(\(void\*\)\(g_s\)\)\)->x/.test(c));
  check('a nullable class instance field write is guarded',
    /as_req_obj\(\(void\*\)\(g_s\)\)\)->x\) = /.test(c));
  check('a method call on a nullable receiver is guarded',
    /as_req_obj\(\(void\*\)\(g_s\)\)\)->vtable->hitTestPoint/.test(c));
  check('a nullable Object read routes through the guard',
    c.includes('as_dyn_get((void*)(((Object*)as_req_obj((void*)(g_o)))), "x")'));
  check('a nullable Array index read is guarded',
    /as_array_get\(\(\(as_array\*\)as_req_obj\(\(void\*\)\(g_a\)\)\), 0\)/.test(c));
  check('a nullable Array index write is guarded',
    /as_array_set\(\(\(as_array\*\)as_req_obj\(\(void\*\)\(g_a\)\)\), 0, as_v_num\(\(double\)\(1\)\)\)/.test(c));
  check('a nullable String.length is guarded',
    /as_str_len\(\(\(char\*\)as_req_obj\(\(void\*\)\(g_st\)\)\)\)/.test(c));
  check('a nullable String method call is guarded',
    /as_str_charAt\(\(\(char\*\)as_req_obj\(\(void\*\)\(g_st\)\)\), 0\)/.test(c));
  // (3) Boxed (`*`) receivers: the null check lives in as_req_box, reached from
  // as_any_call (#1009) and the as_any_get/set/length sites.
  const cb = generateC(parse('var x:* = null;\nvar r:* = x.foo;\nx.bar();\nvar n:int = x.length;\nx.baz = 3;\n')).c;
  check('as_req_box raises #1009/#1010',
    /static as_value as_req_box\(as_value v\)/.test(c)
    && /if \(v.tag == 5\) \{ as_throw\(TypeError_new/.test(c));
  check('as_any_call null-guards its receiver first',
    /static as_value as_any_call\(as_value v,[\s\S]{0,300}?v = as_req_box\(v\);/.test(c));
  check('the any-typed read/write/length sites wrap with as_req_box',
    /as_any_get\(as_req_box\(/.test(cb) && /as_any_set(_v)?\(as_req_box\(/.test(cb) && /as_any_length\(as_req_box\(/.test(cb));
  // (4) No false positive / no bloat: `this` and provably non-null receivers
  // (a literal) skip the guard.
  const c2 = generateC(parse('class C { public var name:String = "x";\n' +
    ' public function C() {}\n public function get n():String { return this.name; } }\n' +
    'var m:int = "abc".length;\n')).c;
  check('this is not guarded (provably non-null)',
    c2.includes('return (this->name);'));
  check('a string-literal receiver is not guarded',
    c2.includes('as_str_len("abc")'));
  return bad;
}

// ---- flash.utils.setInterval / clearInterval (stage 94c) ----
// adl 51.4.1 measured (temp/intervalprobe): setTimeout and setInterval share ONE
// table and ONE id counter (ids 1,2,3... across both), so clearInterval cancels a
// timeout id and clearTimeout cancels an interval id; an unknown/0 id is a silent
// no-op. A repeat timer is rescheduled from the END of its callback (a 50 ms
// callback under a 20 ms interval ticks every ~69 ms) and fires at most once per
// frame pass; clearInterval from inside the callback stops every later tick. A
// negative or NaN delay is RangeError #2066 and consumes no id; a null closure is
// accepted (consumes an id, never fires). Same-deadline ordering is registration
// order (measured: T then I).
function checkIntervals(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [interval] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [interval] ${label}`); }
  };
  const preamble = RUNTIME_PREAMBLE.replace(/\r\n/g, '\n');
  const setter = preamble.slice(preamble.indexOf('static unsigned int as_set_timeout_args('));
  const setterBody = setter.slice(0, setter.indexOf('\n}\n'));
  const interval = preamble.slice(preamble.indexOf('static unsigned int as_set_interval_args('));
  const intervalBody = interval.slice(0, interval.indexOf('\n}\n'));
  const tick = preamble.slice(preamble.indexOf('static void as_timer_tick(void) {'));
  const tickBody = tick.slice(0, tick.indexOf('\n}\n'));

  check('setInterval reuses setTimeout\'s registration (one table, one id counter)',
    intervalBody.includes('as_set_timeout_args(fn, delay, argc, args)')
    && intervalBody.includes('as_timers[i].repeat = 1'));
  check('the timer slot carries a repeat flag and the period',
    preamble.includes('int repeat;       // setInterval: 1; setTimeout: 0')
    && preamble.includes('double delay;     // repeat timer\'s period, in ms'));
  check('a negative or NaN delay is rejected before an id is handed out',
    setterBody.includes('if (!(delay >= 0)) as_throw_delay_range(delay);   // also catches NaN')
    && setter.indexOf('as_throw_delay_range(delay)') < setter.indexOf('t->id = as_timer_next_id++'));
  check('the delay guard throws RangeError #2066',
    /static void as_throw_delay_range\(double delay\)/.test(generateC(parse('var d:int = 1;\n')).c)
    && generateC(parse('var d:int = 1;\n')).c.includes('RangeError_new(as_str_concat_n(2, parts), 2066)'));
  check('a null closure is registered (consumes an id) instead of early-returning 0',
    !setterBody.includes('if (fn == NULL || fn->fn == NULL) return 0;')
    && tickBody.includes('if (f == NULL || f->fn == NULL) { t->alive = 0; continue; }'));
  check('a repeat timer is rescheduled from the END of its callback (from-completion)',
    tickBody.indexOf('f->fn(f->env, args, argc);') < tickBody.indexOf('as_timers[j].deadline = as_now_ms() + delay;'));
  check('the reschedule is skipped when the callback cleared the timer itself',
    tickBody.includes('t->alive = rep ? 2 : 0;') && tickBody.includes('if (as_timers[j].alive == 2) {'));
  check('the reschedule re-finds the slot by id (a callback may realloc the table)',
    tickBody.includes('if (as_timers[j].id == id) {'));
  const cTo = generateC(parse('function ct(id:uint):void { clearTimeout(id); }\n')).c;
  const cIv = generateC(parse('function ci(id:uint):void { clearInterval(id); }\n')).c;
  check('both clear functions route to the same helper (ids are interchangeable)',
    cTo.includes('as_clear_timeout(id);') && cIv.includes('as_clear_timeout(id);'));
  check('the runtime helper says unknown ids are silent no-ops',
    preamble.includes('Unknown and 0 ids are silent'));

  const ex = readFileSync(join(root, 'examples', 'stage94c.as'), 'utf8');
  check('the example pins the shared id space (setInterval id == setTimeout id + 1)',
    ex.includes('check(ivId == toId + 1, "setTimeout and setInterval share one id counter'));
  check('the example pins both cross-cancels',
    ex.includes('"clearInterval cancels a setTimeout id"') && ex.includes('"clearTimeout cancels a setInterval id"'));
  check('the example pins the fixed-tick sequence and the self-clear stop',
    ex.includes('check(seq == "123", "tick 3 fires, then clears itself from inside the callback")')
    && ex.includes('check(seq == "123" && n == 3, "after clearInterval the interval stays stopped'));
  check('the example pins #2066 for negative and NaN delays',
    ex.includes('setInterval(function():void { }, -1); return 0; }) == 2066')
    && ex.includes('setInterval(function():void { }, NaN); return 0; }) == 2066'));
  check('the example pins the null-closure behaviour',
    ex.includes('var nullId:uint = setTimeout(null, 0);') && ex.includes('"a null closure still consumes an id'));
  check('the example pins the same-pump ordering (registration order)',
    ex.includes('check(mix == "TI", "a timeout and an interval due in the same pump both fire, in id order")'));

  if (ok > 0) console.log(`[interval] ${ok} interval checks passed`);
  return bad;
}

// ---- flash.media audio backend seam, and the demo that exercises it (阶段九十六) ----
// Two silent-failure modes were reproduced on 2026-10-06; each is pinned here
// rather than left to a run, because in both cases the symptom is *only* silence
// (no exception, no log, nothing for the example suite to assert on).
//
//   * Build time — the `as_audio_*` seam degrades to "no backend" unless
//     vendor/audio_glue.c is compiled in AND `ASC_HAVE_AUDIO` is defined. The
//     degraded path answers honestly (`loadPCMFromByteArray` → #2068,
//     `areSoundsInaccessible()` → true, `play()` → null) instead of faking
//     success (§1.5), so a build that silently loses the glue looks correct at
//     runtime — exactly what a missed manifest field would produce. `usesAudio`
//     is what wires it, hence the whole triple (source + define + frameworks).
//
//   * Run time — examples/air-starling-demo makes no sound at all unless
//     AssetManager registers SoundFactory: the mp3 then has no claimant and
//     falls through to the ByteArrayFactory fallback (priority -100, whose
//     canHandle() is true for every ByteArray), so it is stored as raw bytes.
//     getSound("wing_flap") is null and MovieClip.setFrameSound(2, null) is a
//     no-op. The demo is in test/examples.ts' SKIP_DIRS (a 25 MB build), so the
//     two lines that decide sound-vs-silence are pinned here instead.
function checkAudioWiring(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [audio] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [audio] ${label}`); }
  };
  const list = (m: Record<string, unknown>, key: string): string[] =>
    Array.isArray(m[key]) ? (m[key] as string[]) : [];

  const audioNative = airManifest('../../vendor', true, true, true, false, 'direct',
    true, true, [], [], [], [], false, true) as Record<string, unknown>;
  const plainNative = airManifest('../../vendor', true, true, true, false, 'direct',
    true, true, [], [], [], [], false, false) as Record<string, unknown>;

  // Host-dependent by construction, in exactly one place: miniaudio picks its
  // backend from the TARGET (CoreAudio on Apple, WASAPI/DirectSound/WinMM on
  // Windows), so the glue source + define pair belongs on every host that has a
  // backend built, while the framework flags exist only where a `-framework`
  // argument does. Windows is where that asymmetry bit: an unconditional
  // `frameworks: ['CoreAudio','AudioToolbox']` compiled fine (clang only warns)
  // and then failed at LINK time -- `lld-link: ignoring unknown argument
  // '-framework'`, then `could not open 'CoreAudio'` -- leaving the app with no
  // audio at all. macOS must keep its two frameworks; every other host must get
  // an empty list rather than flags its linker cannot read.
  const apples = process.platform === 'darwin';
  const hostHasAudioBackend = apples || process.platform === 'win32';
  const readSrc = (rel: string): string =>
    readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n');
  const airApp = readSrc('src/air-app.ts');
  const audioFw = list(audioNative, 'frameworks');

  check('an app using flash.media compiles vendor/audio_glue.c in (wherever a backend was built)',
    !hostHasAudioBackend || list(audioNative, 'sources').some((p) => p.endsWith('vendor/audio_glue.c')));
  check('an app using flash.media defines ASC_HAVE_AUDIO',
    list(audioNative, 'defines').includes('ASC_HAVE_AUDIO=1'));
  check('the backend hosts are named as data (darwin + win32), once, in checks.ts',
    /export const AUDIO_GLUE_HOSTS: readonly string\[\] = \['darwin', 'win32'\];/.test(readSrc('src/checks.ts'))
    && /AUDIO_GLUE_HOSTS\.includes\(process\.platform\)/.test(airApp)
    // Not two copies: the check table and air-app must read the SAME list, or
    // one of them eventually says "nothing will play" about a build that does.
    && !/audioGlueHosts = \['darwin', 'win32'\]/.test(airApp));
  check(apples
    ? 'macOS names miniaudio\'s CoreAudio backend (CoreAudio + AudioToolbox)'
    : 'Windows names no -framework at all (miniaudio LoadLibrary\'s WASAPI/DirectSound/WinMM)',
    apples ? audioFw.includes('CoreAudio') && audioFw.includes('AudioToolbox') : audioFw.length === 0);
  const darwinGate = airApp.indexOf("if (process.platform === 'darwin') {");
  check('...because the CoreAudio/AudioToolbox push sits inside the darwin branch (readable on any host)',
    darwinGate >= 0
    && airApp.slice(darwinGate, darwinGate + 240).includes("'CoreAudio'")
    && airApp.slice(darwinGate, darwinGate + 240).includes("'AudioToolbox'"));
  check('the rationale records the measured Windows link set (no -l: LoadLibrary/GetProcAddress)',
    airApp.includes('reaches all three of its Windows backends through LoadLibrary/GetProcAddress')
    && airApp.includes('is not even a Windows flag'));
  check('the no-backend warning names the glue, the hosts that have one, and this host',
    /it carries a backend for \$\{AUDIO_GLUE_HOSTS\.join\('\/'\)\} only, and this host is \$\{process\.platform\}/.test(readSrc('src/checks.ts'))
    && /this build does not link it/.test(readSrc('src/checks.ts')));
  check('and the CLI hint only offers `frameworks` where the flag exists (no Apple flags on Windows)',
    // Moved with the requirement: the hint is built by the vendor.audio check now,
    // not by a hand-written block in index.ts, so the pin follows it. Pinned as
    // the exact expression rather than "somewhere within N characters of a
    // guessable anchor", which is what made the previous form fragile.
    readSrc('src/checks.ts').includes(
      "+ (process.platform === 'darwin' ? ', plus `CoreAudio`/`AudioToolbox` to frameworks' : '')"));
  check('an app that does not use flash.media gets no audio backend (and no stray frameworks)',
    !list(plainNative, 'sources').some((p) => p.endsWith('vendor/audio_glue.c'))
    && !list(plainNative, 'defines').includes('ASC_HAVE_AUDIO=1')
    && !list(plainNative, 'frameworks').includes('CoreAudio'));

  // The web backend returns before the audio block on purpose: miniaudio's build
  // here is CoreAudio/AudioToolbox, which wasm-ld cannot link. So a web build of
  // an audio app stays honest-but-silent, and the CLI says so out loud.
  const audioWeb = airManifest('../../vendor', true, true, true, true, 'direct',
    true, true, [], [], [], [], false, true) as Record<string, unknown>;
  check('a web build of an audio app stays clean (no glue, no ASC_HAVE_AUDIO)',
    !list(audioWeb, 'sources').some((p) => p.endsWith('vendor/audio_glue.c'))
    && !list(audioWeb, 'defines').includes('ASC_HAVE_AUDIO=1'));

  // The three air-starling-demo pins that used to live here are GONE (阶段一百九十八),
  // and they are not coming back: they asserted Starling's OWN classes
  // (`registerFactory(new SoundFactory())`, `ByteArrayFactory` at priority -100,
  // `getSound("wing_flap")` + `_movie.setFrameSound(2, …)`), none of which is an AIR
  // API -- `setFrameSound` appears nowhere under src/. So they never tested this
  // compiler; they pinned the acceptance fixture's source text, guarding against
  // an edit that would have made the audio evidence stale. Once the fixture became
  // an external, untracked clone (examples/EXTERNAL-FIXTURES.md) that guard has no
  // remaining object: editing your own local copy is your business.
  //
  // What they recorded is not lost -- it is written up in full in
  // docs/zh-cn/audio.md §13.4 (the commented-out SoundFactory line, the
  // ByteArrayFactory fallback swallowing the mp3 as raw bytes, and the resulting
  // silently-dead frame sound). The behavioural coverage of the API surface they
  // really depended on is examples/audio.as, which the example suite runs.

  if (ok > 0) console.log(`[audio] ${ok} audio-wiring checks passed`);
  return bad;
}

// Presentation must never be rescaled by the platform compositor (阶段一百三十三).
//
// The GPU backends handed the frame to the OS and let it scale-to-fit, which both
// platforms default to:
//   * Metal  — CALayer's default contentsGravity is kCAGravityResize, so the
//              layer stretches the drawable to its bounds;
//   * D3D12  — a zero-initialised DXGI_SWAP_CHAIN_DESC1.Scaling is
//              DXGI_SCALING_STRETCH, so DXGI stretches the back buffer to the
//              client rect.
// During a live resize the presented frame is transiently a different size than
// the window the compositor has already grown to -- the window keeps growing
// after the frame was drawn, so the mismatch is inherent -- and scale-to-fit then
// rescales the WHOLE picture for that frame. Measured on the air-native demo
// (Retina 2x, fast programmatic drag, canary = an ISOLATED 44x44 logical / 88x88
// px mid-gray square at (1120,1020)): with the resize default 15 of 93 captured
// frames showed a uniform rescale about the origin (k ~ 0.94-0.98, e.g. 83x84 at
// (1063,981) -- both dims AND the origin offset scaled together), and with
// top-left 0 of 151 frames across 6 drags. The red "open window" box is NOT a
// usable canary: an animated 100x100 red square drifts against it and the two
// merge into one 4-connected component, which reads as a bogus size change.
// Same demo, same drag script, same measurement: temp/resizeprobe/fast.py.
//
// Both are pinned here because neither default is visible in a diff: each is the
// *absence* of an assignment, and both files are host-only (the macOS half cannot
// be compiled on Windows and vice versa), so only a source-level pin catches a
// regression on the other host. Evidence for the D3D half is the same defect
// class measured on Metal plus the documented flip-model requirement; it has NOT
// been re-measured on Windows hardware.
function checkPresentScale(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [presentscale] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [presentscale] ${label}`); }
  };

  // The .cc/.mm files are CRLF in a Windows checkout; normalise before matching.
  const read = (rel: string): string =>
    readFileSync(join(root, 'vendor', rel), 'utf8').replace(/\r\n/g, '\n');
  // Comments matter here: the prose above names kCAGravityResize /
  // DXGI_SCALING_STRETCH, so only the real code may be searched.
  const strip = (s: string): string =>
    s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

  // ---- Metal: lay the drawable out 1:1 from the top-left, never scale it ----
  const mtl = strip(read('metal_glue.mm'));
  // Any contentsGravity assignment other than top-left is the bug (the file may
  // still *name* kCAGravityResize when logging the gravity it found).
  check('the CAMetalLayer is not assigned a scale-to-fit gravity',
    !/contentsGravity\s*=(?!\s*kCAGravityTopLeft\s*;)/.test(mtl));
  check('...it is pinned to kCAGravityTopLeft, exactly once',
    (mtl.match(/contentsGravity\s*=\s*kCAGravityTopLeft;/g) ?? []).length === 1);
  const iCast = mtl.indexOf('CAMetalLayer* l =');
  const iGrav = mtl.indexOf('contentsGravity = kCAGravityTopLeft;');
  const iDev = mtl.indexOf('l.device =');
  check('...on the attached layer, before that layer is configured or stored',
    iCast >= 0 && iGrav > iCast && iDev > iGrav);
  check('...so the drawable size stays what SDL reported (the gravity is the only change)',
    /m->layer\.drawableSize = CGSizeMake\(\(CGFloat\)width, \(CGFloat\)height\);/.test(mtl));

  // ---- The transparent-window present path (macOS CALayer contents) ----
  // A transparent window does not use the CAMetalLayer: present_frame() hands the
  // frame to a layer-hosting NSView's CALayer via setContents: (sk_mac_present_layer).
  // That layer is NOT the Metal one, so the stage-133 gravity pin above never covered
  // it, and a CALayer's default contentsGravity is still kCAGravityResize.
  //
  // Measured on macOS (temp/transjitter, 2026-10-26): a transparent window carrying a
  // 40x40 logical red square (80x80 device px at 2x) toggled between 400 and 700 pt
  // every 300 ms shows the square at 140x80 and 45x80 on the frames that follow each
  // resize -- the previous frame stretched 1.75x horizontally, aspect and all, while
  // the vertical axis stays put. After the pin: 0/155 frames resampled, 15/151 before.
  // AIR's NO_SCALE means a frame whose size has not caught up is shown 1:1 (clipped or
  // padded), never resampled -- the same rule the Metal path already follows.
  const wg = strip(read('window_glue.cc'));
  const iHostLayer = wg.indexOf('void* hl = SK_OBJ(host, "layer");');
  const iGravity = wg.indexOf('setContentsGravity:');
  const iContents = wg.indexOf('SK_SET_OBJ(hl, "setContents:"');
  check('the transparent CALayer path pins a contents gravity (it does not keep the default)',
    iGravity >= 0);
  check('...to top-left, so a stale frame is shown 1:1 instead of stretched to the bounds',
    // Exactly one assignment, and it is the top-left one: any second assignment (or a
    // different name) would be a scale-to-fit gravity sneaking back in.
    (wg.match(/setContentsGravity:/g) ?? []).length === 1
    && /SK_SET_OBJ\(hl, "setContentsGravity:", sk_nsstring\("topLeft"\)\);/.test(wg));
  check('...on the transparent host layer, before that layer ever receives a frame',
    iHostLayer >= 0 && iGravity > iHostLayer && iContents > iGravity);
  check('...and the image is still built at the surface\'s own size (no scaling in our code)',
    /CGImageCreate\(\(size_t\)w, \(size_t\)h, 8, 32, \(size_t\)rowBytes,/.test(wg));

  // ---- The transparent hierarchy's backing scale (cross-display) ----
  // A layer-HOSTING view (setLayer: above) is by definition one whose backing AppKit
  // no longer manages, so neither it nor its sublayers receive the contentsScale that
  // -viewDidChangeBackingProperties would push. They therefore keep the scale of the
  // display the window was CREATED on.
  //
  // Measured on this box (2x 1800x1169 built-in + 1x 2560x1440 external), Prune's
  // 340x440 panel created on the Retina screen and then opened on the 1x one: the
  // frame handed over was already correct (340x440 device px, do_resize had reported
  // the new size) but the layer still said contentsScale 2.0, so CoreAnimation drew
  // those pixels as 170x220 POINTS -- the whole panel at half size in the top-left
  // quarter, the rest of the window empty. Re-presenting cannot fix a stale number,
  // so the scale has to be re-read on every present.
  const iSync = wg.indexOf('sk_mac_sync_layer_scales(c);');
  check('the transparent present step re-pins the layer scale before it sets contents',
    iSync >= 0 && iContents > iSync);
  // 阶段四百五十八 rewrote this pin's body: the scale is still read LIVE from the window
  // every present, but it is now gated on SDL_WINDOW_ALLOW_HIGHDPI. Without that flag the
  // window's drawable IS its logical size, so declaring the DISPLAY's backing scale put a
  // 1x image on a 2x layer and showed the picture at half size (measured, temp/transgpu:
  // img=300x200 scale=2.00 inside a 600x400 capture). Same gate sk_window_device_scale and
  // sk_client_size_live already use.
  check('...from the window\'s LIVE backing scale, not from a value cached at creation',
    /static double sk_window_live_scale\(SDL_Window\* win\) \{[\s\S]*?sk_window_backing_scale\(win\);/.test(wg)
    && /static double sk_window_live_scale\(SDL_Window\* win\) \{[\s\S]*?SDL_WINDOW_ALLOW_HIGHDPI/.test(wg)
    && /static void sk_layer_sync_scale\(void\* layer, double bs\) \{/.test(wg)
    && /SK_SET_DBL\(layer, "setContentsScale:", bs\);/.test(wg));
  check('...and applies it to every layer this path owns (view, backdrop, frame host)',
    /if \(view != NULL\) sk_layer_sync_scale\(SK_OBJ\(view, "layer"\), bs\);/.test(wg)
    && /if \(c->vib_eff != NULL\) sk_layer_sync_scale\(SK_OBJ\(c->vib_eff, "layer"\), bs\);/.test(wg)
    && /if \(c->vib_host != NULL\) sk_layer_sync_scale\(SK_OBJ\(c->vib_host, "layer"\), bs\);/.test(wg));

  // ---- The device scale must not be read out of two SDL size queries ----
  // Measured on macOS (temp/resizeprobe, 2026-10-21) while dragging a window edge:
  // SDL_GetWindowSize reads SDL's CACHED logical size (written from the resize
  // event) while SDL_GetWindowSizeInPixels asks Cocoa live, so mid-drag the pair is
  // one step apart — the layer was truly 329x580 pt / 658x1160 px while SDL still
  // reported lw=320, i.e. pw/lw = 2.056 instead of the display's 2.0. The stage size
  // and the canvas were then computed from that same bogus ratio, so the picture was
  // scaled ~3% too big and shrank back on the next step: the content visibly
  // "breathes" while the window is dragged. Measured over four drags (L/R/SE/SW):
  // 151/151 resize events reported contentsScaleFactor != 2 before the fix, 0/151
  // after. A right/bottom drag hides it behind the stage background the app paints
  // in the exposed area, which is why only the other corners were reported.
  const glue = strip(read('window_glue.cc'));
  const iDevScale = glue.indexOf('static int do_resize(WinCtx* c) {');
  const iDevNext = glue.indexOf('static void sk_measure_borders(');
  const resizeBody = (iDevScale >= 0 && iDevNext > iDevScale) ? glue.slice(iDevScale, iDevNext) : '';
  check('do_resize takes the device scale from the window/display, never by dividing SDL\'s two size queries',
    resizeBody.includes('sk_window_device_scale(') &&
    !/\(double\)npw \/ \(double\)nw/.test(resizeBody));
  check('...the seam asks the NSWindow for its own backing scale (stable for one display)',
    /sel_registerName\("backingScaleFactor"\)/.test(glue));
  check('...and reconciles a logical size that lags the live pixel size',
    /if \(dw > 0\) \*lw = dw;/.test(glue) && /if \(dh > 0\) \*lh = dh;/.test(glue));
  // One-sided repair is not enough, and that is a second, independent bug: do_resize
  // returns early as soon as the PIXEL size matches, so a logical size that is too
  // LARGE is never revisited. Measured on Windows with a real caption double-click:
  // after restore the stage stayed 2560x1636 inside a 1000x680 window for the rest of
  // the run. So the pin is on the REPLACEMENT (no comparison against *lw at all).
  check('...by replacing both halves, not only repairing the one that lags',
    !/if \(dw > \*lw\)/.test(glue) && !/if \(dh > \*lh\)/.test(glue));
  // Windows counterpart of the NSWindow query (phase 225): GetDpiForWindow is looked
  // up dynamically so the binary still starts on a pre-1607 system, and a missing
  // export leaves the SDL ratio in charge rather than guessing a scale.
  check('...and Windows asks the HWND for its DPI, resolved at run time',
    /#elif defined\(_WIN32\)[\s\S]{0,600}?GetProcAddress\([\s\S]{0,120}?"GetDpiForWindow"/.test(glue) &&
    /dpi \/ 96\.0/.test(glue));
  check('...while a platform without that query keeps SDL\'s own ratio unchanged',
    /return \(\*lw > 0\) \? \(double\)pw \/ \(double\)\*lw : 1\.0;/.test(glue));

  // ---- D3D12: present the back buffer 1:1, never stretch it to the client rect ----
  const d3d = strip(read('d3d_glue.cc'));
  check('dxgi1_4.h is included (it is what defines the scaling enum)',
    /#include <dxgi1_\d\.h>/.test(d3d));
  check('the D3D12 swapchain is not left on the scale-to-fit default',
    !/DXGI_SCALING_STRETCH/.test(d3d) &&
    !/DXGI_SCALING_ASPECT_RATIO_STRETCH/.test(d3d) &&
    !/Scaling\s*=\s*0\b/.test(d3d));
  check('...it asks for DXGI_SCALING_NONE, exactly once',
    (d3d.match(/sd\.Scaling = DXGI_SCALING_NONE;/g) ?? []).length === 1);
  const iDesc = d3d.indexOf('DXGI_SWAP_CHAIN_DESC1 sd = {};');
  const iScale = d3d.indexOf('sd.Scaling = DXGI_SCALING_NONE;');
  const iCreate = d3d.indexOf('CreateSwapChainForHwnd(');
  check('...on the same desc CreateSwapChainForHwnd consumes',
    iDesc >= 0 && iScale > iDesc && iCreate > iScale);
  check('...and the swapchain is still created at the client rect it will be shown in',
    /GetClientRect\(hwnd, &rc\);/.test(d3d) && /sd\.Width = \(UINT\)cw;/.test(d3d));

  // ---- D3D12: a SPARE back buffer, so moving a window cannot stall the frame ----
  // Windows-only and measured on real hardware (temp/dragtrace, 2026-10-17): with
  // two buffers, DXGI's presentation queue can hold BOTH of them while the
  // compositor is busy with the window -- which is exactly when the user is moving
  // it -- so sk_gpu_begin_frame's acquire wait blocks for two vblanks per frame
  // (~31 ms). Our frames can run inside the OS modal move loop dispatch
  // (live_resize_watch -> sk_pump_frame), so that wait is time the move loop never
  // gets: the window advanced in rock-steady 66.6 ms (four vblank) steps while
  // being dragged, where a plain Win32 window, a CPU-rendered SDL window and adl
  // all move in ~3 ms steps. With a third buffer the wait measures 0.0 ms and the
  // drag 3.1-4.4 ms steps (max 14 ms, zero gaps over 20 ms), still animating.
  // Harness: temp/dragtrace/dragtrace2.c (a real SendInput caption drag) + run2.cjs.
  check('the D3D12 swapchain keeps a spare back buffer (3, not the flip-model minimum 2)',
    /#define SK_D3D_NUM_FRAMES 3\b/.test(d3d));
  check('...and that one count sizes the swapchain and its per-buffer fences together',
    /sd\.BufferCount = SK_D3D_NUM_FRAMES;/.test(d3d) &&
    /buffers\[SK_D3D_NUM_FRAMES\]/.test(d3d) &&
    /fence_values\[SK_D3D_NUM_FRAMES\]/.test(d3d));

  // ---- D3D12: the resize path must not corrupt the fence ledger, and must not ----
  // ---- block forever if the compositor stalls (stages 177 and 177-one) --------
  // Windows-only and measured on real hardware (temp/dragtrace, 2026-10-17): the
  // flip-model acquire waits on fence_values[<the buffer about to be drawn into>],
  // which begin_frame fills in as "<the value that slot held> + 1". Resizing used to
  // re-read GetCurrentBackBufferIndex() right after ResizeBuffers -- pointing that
  // "value this slot held" lookup at whichever buffer the rebuilt swapchain landed
  // on, possibly an OLDER slot -- so the value assigned could be one the fence had
  // already passed. A fence never moves backwards, so Signal() on a passed value is
  // a no-op: that buffer lost its "the GPU is done with me" marker and the NEXT
  // resize's per-slot drain waited forever on a value that could never be reached
  // (measured: the window wedged solid after three corner-resize steps; 34 no-op
  // signals in 72 size changes before the fix, 0 in 298 after). The drain is also
  // bounded now, and on timeout it must release NOTHING -- the swapchain and every
  // surface stay as they are and the next frame retries.
  // Harness: temp/dragtrace/resizetrace.c (a real HTBOTTOMRIGHT SendInput drag).
  const iResize = d3d.indexOf('if (width != w->width || height != w->height)');
  const iAcq = d3d.indexOf('const UINT64 current = w->fence_values[w->buffer_index];');
  const resizeBlock = iResize >= 0 && iAcq > iResize ? d3d.slice(iResize, iAcq) : '';
  check('the resize drain waits with a bound, not INFINITE',
    /#define SK_D3D_DRAIN_MS \d+\b/.test(d3d) &&
    /WaitForSingleObjectEx\(w->fence_event, SK_D3D_DRAIN_MS, FALSE\)/.test(resizeBlock) &&
    !/INFINITE/.test(resizeBlock));
  check('...and on a timeout it skips the frame instead of releasing anything',
    // The releases must stay BEFORE ResizeBuffers (you cannot resize a swapchain
    // while still holding its back buffers), and the skip-the-frame return must
    // come before both -- that ordering is what makes an abandoned drain harmless.
    resizeBlock.length > 0 &&
    /if \(!drained\)/.test(resizeBlock) &&
    resizeBlock.indexOf('return nullptr;') > 0 &&
    resizeBlock.indexOf('return nullptr;') < resizeBlock.indexOf('surfaces[i].reset()') &&
    resizeBlock.indexOf('surfaces[i].reset()') < resizeBlock.indexOf('ResizeBuffers('));
  // Two legal sites since the device-lost rebuild: the per-frame read in
  // sk_gpu_begin_frame, and the one in d3d_create_swapchain (first bind and every
  // rebuild -- a freshly created swapchain has no ledger to corrupt, since
  // d3d_create_swapchain resets every fence value to the base). The RESIZE path is
  // the one that must never re-read it, and that is still asserted on resizeBlock.
  check('...and the resize path never re-reads the back-buffer index',
    resizeBlock.length > 0 && !/w->buffer_index\s*=/.test(resizeBlock) &&
    (d3d.match(/w->buffer_index = w->swapchain->GetCurrentBackBufferIndex\(\);/g) ?? []).length === 2);
  if (ok > 0) console.log(`[presentscale] ${ok} presentation-scaling checks passed`);
  return bad;
}

// ---- Capabilities.language / Capabilities.languages ----------------
// AIR reports the USER INTERFACE language here, in a CLOSED SET, plus the OS's
// preferred-UI-language list. Measured on adl 51.4.1:
//   - macOS 26.6.2: language == "zh-CN" and languages == ["zh-CN"] while the
//     process LANG is "en_US.UTF-8";
//   - Windows 11: language == "zh-CN" and languages == ["zh-CN","en-US"], and BOTH
//     stayed exactly that after the region format was switched to de-DE and again
//     after de-DE was moved to the head of the OS language list — so neither the
//     user locale (GetUserDefaultLocaleName answered de-DE, LangID 0x0407) nor that
//     list is the source. The reference agrees for Windows: this property "returns
//     the user interface (UI) language, which refers to the language used for all
//     menus, dialog boxes, error messages, and help files".
// The format is not a locale tag either: the reference states the value is "a
// lowercase two-letter language code from ISO 639-1" with an ISO 3166 region
// appended for Chinese only, lists every value it can take, and warns that the
// property "is limited to the possible values on this list" (which is why it tells
// applications to read languages[0] instead). Anything outside the table is "xu".
//
// The runtime used to read the process LANG and cut it to two letters, so a program
// testing `Capabilities.language == "zh-CN"` never saw the Chinese value on Windows
// (LANG is unset there) and silently switched to English. Three independently
// regressible halves are pinned here:
//   (1) the two formatters, BEHAVIOURALLY, compiled from the real shipped text —
//       on every host, because the tables below are fixed inputs and so no host
//       locale is involved;
//   (2) the host wiring end to end, which needs CoreFoundation and therefore runs
//       on darwin only;
//   (3) the source-level wiring pins and the darwin link requirement.
function checkCapabilitiesLocale(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [capabilities] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [capabilities] ${label}`); }
  };
  const LF = String.fromCharCode(10);
  // A C driver's stdout goes through the CRT, which turns each newline into CRLF on
  // Windows; strip the CR so the printed records compare equal on every host.
  const CR = String.fromCharCode(13);

  // Fixed inputs. `tags` drives the "language-REGION" normalizer that the entries of
  // Capabilities.languages go through; `airTags` drives Capabilities.language
  // itself, where a region survives for Chinese only, AIR's table decides the rest,
  // and anything outside that table collapses to "xu".
  const tags = ['zh_CN', 'zh-Hans-CN', 'en_US.UTF-8', 'en', 'zh_CN@currency=CNY', 'sr-Latn-RS'];
  const want = ['zh-CN', 'zh-CN', 'en-US', 'en', 'zh-CN', 'sr-RS'];
  const airTags = ['zh_CN', 'zh-Hans-CN', 'zh-Hant-TW', 'zh-HK', 'zh-TW', 'zh', 'en_US.UTF-8',
    'en', 'de-DE', 'fr', 'nb-NO', 'nn-NO', 'es-419', 'ar-SA', 'sr-Latn-RS'];
  const airWant = ['zh-CN', 'zh-CN', 'zh-TW', 'zh-TW', 'zh-TW', 'zh-CN', 'en',
    'en', 'de', 'fr', 'nb', 'xu', 'es', 'xu', 'xu'];

  // (1) Behaviour, compiled from the REAL text: the two helpers are sliced out of
  // the preamble, so there is no second copy of the rules to drift out of sync.
  {
    const from = RUNTIME_PREAMBLE.indexOf('static const char* const as_cap_air_langs[] = {');
    const upto = RUNTIME_PREAMBLE.indexOf('static const char* as_cap_language(void) {');
    const sliced = from >= 0 && upto > from ? RUNTIME_PREAMBLE.slice(from, upto) : '';
    const dir = join(root, 'temp', 'caploc-fmt');
    mkdirSync(dir, { recursive: true });
    const fmtC = join(dir, 'fmt.c');
    // Windows appends .exe to the output of -o <name>.
    const fmtExe = join(dir, 'fmt' + (process.platform === 'win32' ? '.exe' : ''));
    const inList = airTags.map((t) => `"${t}"`).join(', ');
    writeFileSync(fmtC, [
      '#include <stdio.h>',
      '#include <string.h>',
      '#include <stddef.h>',
      '',
      sliced,
      'int main(void) {',
      `  static const char* in[] = { ${inList} };`,
      `  for (int i = 0; i < ${airTags.length}; i++) {`,
      '    char out[32];',
      '    const char* got = as_cap_language_from_tag(in[i], out, sizeof(out));',
      '    printf("%s %s", in[i], got);',
      '    fputc(10, stdout);',
      '  }',
      '  return 0;',
      '}',
      '',
    ].join(LF));
    let fOut = '';
    let fErr = '';
    try {
      execFileSync('cc', ['-O1', '-w', fmtC, '-o', fmtExe], { stdio: 'pipe', timeout: EXAMPLE_TIMEOUT_MS });
      fOut = execFileSync(fmtExe, [], { stdio: 'pipe', timeout: EXAMPLE_TIMEOUT_MS }).toString().split(CR).join('');
    } catch (e) {
      fErr = String((e as { stderr?: Buffer }).stderr ?? e).split(LF).slice(0, 3).join(' | ');
    }
    const gotLines = fOut.trim() === '' ? [] : fOut.trim().split(LF);
    check(`the language formatter compiles and runs on this host${fErr ? ` -- ${fErr}` : ''}`,
      fErr === '' && gotLines.length === airTags.length);
    for (let i = 0; i < airTags.length; i++) {
      const line = gotLines[i] ?? '';
      check(`language("${airTags[i]}") == "${airWant[i]}" (${line})`,
        line === `${airTags[i]} ${airWant[i]}`);
    }
  }

  // (2) The host wiring end to end, plus the normalizer that the list entries go
  // through. Needs CoreFoundation, so it runs on darwin (where CI runs). The
  // preamble alone does not link: it forward-declares helpers that the generated C
  // defines (as_v_is_class, as_class_fqn_of_ptr, ...), so the link runs with
  // -undefined dynamic_lookup — the driver calls only helpers that resolve, and what
  // is pinned here is the host VALUE, not a build.
  if (process.platform === 'darwin') {
    const scratch = join(root, 'temp', 'caploc-unit');
    mkdirSync(scratch, { recursive: true });
    const hostC = join(scratch, 'norm.c');
    const hostExe = join(scratch, 'norm' + (process.platform === 'win32' ? '.exe' : ''));
    const list = tags.map((t) => `"${t}"`).join(', ');
    writeFileSync(hostC, RUNTIME_PREAMBLE + [
      'static void caploc_line(const char* prefix, const char* value) {',
      '  printf("%s %s", prefix, value);',
      '  fputc(10, stdout);',
      '}',
      'int main(void) {',
      `  static const char* tags[] = { ${list} };`,
      `  for (int i = 0; i < ${tags.length}; i++) {`,
      '    char out[32];',
      '    as_cap_lang_normalize(tags[i], out, sizeof(out));',
      '    caploc_line("N", out);',
      '  }',
      '  // language vs languages[0]: AIR documents that the two "generally" share the',
      '  // PRIMARY language, NOT that they are equal (an en-US host reports "en" for',
      '  // language and "en-US" for languages[0], so same= is reported but not pinned).',
      '  {',
      '    as_array* ls = as_cap_languages();',
      '    const char* lang = as_cap_language();',
      '    const char* first = (ls->length > 0) ? (const char*)as_v_obj_val(ls->data[0]) : NULL;',
      '    size_t n = strlen(lang);',
      '    size_t m = (first != NULL) ? strlen(first) : 0;',
      '    size_t p = 0;',
      '    int same = (first != NULL && strcmp(first, lang) == 0) ? 1 : 0;',
      '    int prim = 0;',
      '    while (p < n && lang[p] != 45) p++;',
      '    if (first != NULL) {',
      '      if (strcmp(lang, "xu") == 0) prim = 1;',
      '      else if (m >= p && strncmp(lang, first, p) == 0 && (m == p || first[p] == 45)) prim = 1;',
      '    }',
      '    printf("L lang=%s first=%s same=%d prim=%d n=%d", lang, first != NULL ? first : "", same, prim, (int)ls->length);',
      '    fputc(10, stdout);',
      '  }',
      '  return 0;',
      '}',
      '',
    ].join(LF));
    let out = '';
    let err = '';
    try {
      execFileSync('cc', ['-O1', '-w', hostC, '-o', hostExe, '-lm', '-lz',
        '-framework', 'CoreFoundation', '-Wl,-undefined,dynamic_lookup'],
        { stdio: 'pipe', timeout: EXAMPLE_TIMEOUT_MS });
      out = execFileSync(hostExe, [], { stdio: 'pipe', timeout: EXAMPLE_TIMEOUT_MS }).toString().split(CR).join('');
    } catch (e) {
      err = String((e as { stderr?: Buffer }).stderr ?? e).split(LF).slice(0, 3).join(' | ');
    }
    const lines = out.trim() === '' ? [] : out.trim().split(LF);
    const gotNorm = lines.filter((l) => l.startsWith('N ')).map((l) => l.slice(2));
    const tail = lines.find((l) => l.startsWith('L ')) ?? '';
    check(`the host probe builds and runs${err ? ` -- ${err}` : ''}`,
      err === '' && gotNorm.length === tags.length && tail !== '');
    for (let i = 0; i < tags.length; i++) {
      check(`normalize("${tags[i]}") == "${want[i]}"`, gotNorm[i] === want[i]);
    }
    check(`the host value is xx / zh-CN / zh-TW / xu shaped: ${tail}`,
      /^L lang=([a-z]{2}|zh-(CN|TW)|xu) first=/.test(tail));
    check(`language and languages[0] agree on the primary language: ${tail}`,
      tail.includes('prim=1') && !tail.includes('n=0'));
  } else {
    console.log('SKIP  [capabilities] the host-value probe needs macOS (CoreFoundation)');
  }

  // (2) Wiring. `language`/`languages` must be resolved to the runtime helpers, and
  // the runtime must reach the system locale rather than the process locale.
  const c = generateC(parse(
    'import flash.system.Capabilities;\n' +
    'var s:String = Capabilities.language;\n' +
    'var a:Array = Capabilities.languages;\n' +
    'var n:int = a.length;\n'
  )).c;
  check('the emitter resolves `language` to as_cap_language()', c.includes('as_cap_language()'));
  check('the emitter resolves `languages` to as_cap_languages()', c.includes('as_cap_languages()'));
  const pre = RUNTIME_PREAMBLE.replace(/\r\n/g, '\n');
  check('the CoreFoundation entry points are declared by hand (the Apple headers cannot be included)',
    pre.includes('extern ASC_CFRef CFLocaleCopyCurrent(void);')
    && pre.includes('extern unsigned char CFStringGetCString(ASC_CFStringRef s, char* buf, long cap, unsigned encoding);'));
  check('the declarations are Apple-only (no Apple dependency on other targets)',
    /#if defined\(__APPLE__\) && !defined\(__wasi__\)\n#define ASC_HAVE_CFLOCALE 1/.test(pre));
  const langBody = (() => {
    const i = pre.indexOf('static const char* as_cap_language(void) {');
    return i < 0 ? '' : pre.slice(i, pre.indexOf('\n}', i));
  })();
  check('language reads CFLocaleCopyCurrent() before ever consulting LANG',
    langBody.indexOf('CFLocaleCopyCurrent()') >= 0
    && langBody.indexOf('CFLocaleCopyCurrent()') < langBody.indexOf('getenv("LANG")'));
  const normBody = (() => {
    const i = pre.indexOf('static void as_cap_lang_normalize(const char* tag, char* out, size_t cap) {');
    return i < 0 ? '' : pre.slice(i, pre.indexOf('\n}', i));
  })();
  check('the normalizer detects a region subtag as 2 letters or 3 digits',
    normBody.includes("if (len == 2 || (len == 3 && start[0] >= '0' && start[0] <= '9')) {"));

  // (3) The Windows half: `language` is the UI language (the reference: "On Microsoft
  // Windows systems, this property returns the user interface (UI) language"), and
  // the list is the OS preferred-UI-language list. The process locale is only the
  // last resort, tried after both platform sources.
  check('on Windows language comes from the UI language, never from LANG',
    langBody.includes('#if defined(_WIN32)')
    && langBody.indexOf('GetUserDefaultUILanguage') > langBody.indexOf('#if defined(_WIN32)')
    && langBody.indexOf('getenv("LANG")') > langBody.indexOf('GetUserDefaultUILanguage'));
  check('the Windows value is rebuilt from the ISO 639-1 name plus the ISO 3166 region',
    langBody.includes('LOCALE_SISO639LANGNAME') && langBody.includes('LOCALE_SISO3166CTRYNAME'));
  check('the Windows list comes from GetUserPreferredUILanguages',
    pre.includes('GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &cnt, wbuf, &cap)'));
  check('language is a closed set: AIR own table is spelled out',
    pre.includes('"cs", "da", "nl", "en", "fi", "fr", "de", "hu", "it", "ja", "ko", "nb",')
    && pre.includes('"pl", "pt", "ru", "es", "sv", "tr", NULL'));
  check('Chinese keeps a region, and it is the only language that does',
    pre.includes('strcmp(lang, "zh") == 0') && pre.includes('"zh-TW" : "zh-CN"'));
  check('a language outside the table reports xu',
    pre.includes('return "xu";') && pre.includes('as_cap_air_langs[i] != NULL'));

  // The runtime's CoreFoundation/IOKit calls have to be resolved by the link, and
  // only where the declarations exist (darwin native). Missing one is a link error
  // the build layer reports for the whole program, so it is pinned here as data.
  // IOKit joined the list with 阶段四百三十八: as_set_idle_mode calls
  // IOPMAssertionCreateWithName, declared by hand for the same MacTypes reason.
  const darwinNative = { ...defaultBuildConfig(), frameworks: [] } as BuildConfig;
  const wasmCfg = { ...defaultBuildConfig(), target: 'wasm' as Target } as BuildConfig;
  if (process.platform === 'darwin') {
    check('the darwin native link adds -framework CoreFoundation',
      platformFrameworks(darwinNative).includes('CoreFoundation'));
    check('the darwin native link adds -framework IOKit (systemIdleMode backend)',
      platformFrameworks(darwinNative).includes('IOKit'));
  }
  check('the wasm link does not ask for a macOS framework',
    platformFrameworks(wasmCfg).length === 0);
  check('a manifest that already lists CoreFoundation is not duplicated',
    !platformFrameworks({ ...darwinNative, frameworks: ['CoreFoundation'] } as BuildConfig).includes('CoreFoundation')
    || process.platform !== 'darwin');
  check('a manifest that already lists IOKit is not duplicated',
    !platformFrameworks({ ...darwinNative, frameworks: ['IOKit'] } as BuildConfig).includes('IOKit')
    || process.platform !== 'darwin');
  check('both OS frameworks are supplied when the manifest lists neither',
    (() => {
      const f = platformFrameworks(darwinNative);
      return process.platform !== 'darwin' || (f.includes('CoreFoundation') && f.includes('IOKit'));
    })());

  if (ok > 0) console.log(`[capabilities] ${ok} locale checks passed`);
  return bad;
}


// ---- the presented drawable must be readable as a shader input (stage 160) ----
//
// AS3 `DisplayObject.blendMode` reaches Skia as a paint blend mode
// (`sk_paint_set_blend` in skia_glue.cc, fed from the generated
// `as_skia_canvas_save_layer_paint(canvas, bp)` in emit.ts). All but `add`/`layer`
// of those modes -- darken, multiply, screen, lighten, difference, overlay,
// hardlight -- are *advanced* blend modes: fixed-function blending cannot express
// them, so Ganesh has to READ THE DESTINATION and blend it in a shader. On the
// Metal backend the destination is the CAMetalLayer drawable we wrapped, and a
// CAMetalLayer's drawables are `framebufferOnly = YES` by default -- a
// render-only storage mode that forbids being used as a shader input and answers
// with uninitialized memory when forced. Measured on TalkMED (temp/tkmeet-mac,
// diff D26): the home page's baked-in `BlendMode.DARKEN` layer composited that
// memory over the whole window as large magenta regions, in every frame, on any
// hover. The fix is one property; the pin exists so it cannot be "cleaned up".
function checkDrawableReadable(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [drawableread] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [drawableread] ${label}`); }
  };

  const read = (rel: string): string =>
    readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n');
  const strip = (s: string): string =>
    s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

  const mtlRaw = read('vendor/metal_glue.mm');
  const mtl = strip(mtlRaw);
  check('the CAMetalLayer drawable is allowed to be used as a shader input',
    (mtl.match(/framebufferOnly\s*=\s*NO;/g) ?? []).length === 1);
  check('...and never left on the render-only default',
    !/framebufferOnly\s*=\s*YES/.test(mtl));
  const iCast = mtl.indexOf('CAMetalLayer* l =');
  const iFbo = mtl.indexOf('framebufferOnly = NO;');
  const iBind = mtl.indexOf('g_mtl[win_id].used = 1;');
  check('...on the attached layer, during sk_mtl_init and before the slot is usable',
    iCast >= 0 && iFbo > iCast && iBind > iFbo);
  check('...and before any drawable of that layer is ever requested',
    iFbo > 0 && iFbo < mtl.indexOf('nextDrawable'));
  // The property is a workaround for a dst-reading pass, so the file must say so
  // -- a bare assignment invites removal as "unused configuration".
  check('the reason (advanced blend modes sample the destination) is documented next to it',
    /framebufferOnly/.test(mtlRaw) && /blend/i.test(mtlRaw) && /sampl/i.test(mtlRaw));

  // Consumer anchor: the renderer must really be able to ask for a dst-reading
  // blend, i.e. the mode table and the layer wrapper are still wired.
  const glue = strip(read('vendor/skia_glue.cc'));
  const emit = read('src/emit.ts');
  check('the blend-name table still maps advanced (dst-reading) modes',
    glue.includes('m = SkBlendMode::kDarken;') &&
    glue.includes('m = SkBlendMode::kMultiply;') &&
    glue.includes('m = SkBlendMode::kOverlay;'));
  check('...and a DisplayObject with blendMode is still composited through a layer',
    emit.includes('as_skia_canvas_save_layer_paint(canvas, bp)'));

  // The finding must stay written down, in both mirrors (docs/en mirrors docs/zh-cn).
  const zh = read('docs/zh-cn/skia.md');
  const en = read('docs/en/skia.md');
  check('the Metal drawable requirement is documented in skia.md (zh + en)',
    zh.includes('framebufferOnly') && zh.includes('kDarken') &&
    en.includes('framebufferOnly'));

  if (ok > 0) console.log(`[drawableread] ${ok} drawable-readability checks passed`);
  return bad;
}

// Display metrics: AIR mixes two display spaces in one run, and both have to be ITS
// space. Measured on this box (3840x2560 desktop, 150% scaling, adl 51.4.1):
//   Stage.fullScreenWidth/Height        2560x1707   <- logical points (DIP)
//   Capabilities.screenResolutionX/Y    2560x1707   <- logical points (DIP)
//   flash.display.Screen.mainScreen.bounds 3840x2560 <- physical pixels
//   Capabilities.screenDPI              96          <- a platform baseline
// (SDL's own DisplayDPI answers 144, and its DisplayMode answers 3840x2560.) Using the
// DISPLAY MODE for fullScreen* is what made a Stage3D app that sizes its viewport from
// it (examples/air-starling-demo -> Starling's projection) diverge from adl on Windows
// while macOS -- where both queries agree -- matched: the fix is a different QUERY
// (SDL_GetDisplayBounds, DIP-aware), not a divide, because the numbers alone cannot
// tell the two spaces apart at 100% scaling.
//
// The query alone was not enough (阶段二百零六): that value is CACHED in the glue, and every
// window-show path went on refilling the cache from the display MODE -- so the DIP query was
// unreachable in any app that has a window, and the whole app answered 3840x2560 (with
// Screen.bounds swapped against it: that one read 2560x1707 where adl reads 3840x2560). One
// writer, one space.
function checkDisplayMetrics(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [displaymetrics] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [displaymetrics] ${label}`); }
  };

  const readSrc = (rel: string): string =>
    readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n');
  const glue = readSrc('vendor/window_glue.cc');
  const runtime = readSrc('src/runtime.ts');
  const emit = readSrc('src/emit.ts');
  const bodyOfIn = (src: string, sig: string): string => {
    const i = src.indexOf(sig);
    if (i < 0) return '';
    const m = /\r?\n\}\r?\n/.exec(src.slice(i));
    return m == null ? '' : src.slice(i, i + m.index);
  };

  // The query, not just the number: SDL_GetDisplayBounds is DIP-aware once
  // SDL_HINT_WINDOWS_DPI_SCALING is set, SDL_GetCurrentDisplayMode is not. It also has to be
  // the ONLY writer of the cache, since the value is cached: a second writer in the pixel
  // space makes the DIP query unreachable, which is exactly what shipped. Pinned as the
  // invariant (one query, every refresh site) rather than as "the number is 2560", because
  // the numbers alone cannot tell the two spaces apart on a 100% display.
  const code = glue.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
  const refresh = bodyOfIn(code, 'static void sk_refresh_display_size_cache(');
  const size = bodyOfIn(code, 'int sk_window_get_display_size(');
  check('the fullScreen*/screenResolution* query is the DIP-aware one',
    refresh !== '' && /SDL_GetDisplayBounds\(0, &r\)/.test(refresh)
    && !/SDL_GetCurrentDisplayMode/.test(refresh));
  check('...and nothing refills the cache from the physical display mode (one writer only)',
    !/g_display_[wh] *= *dm\./.test(code)
    && /if \(r\.w > 0\) g_display_w = r\.w;/.test(refresh)
    // 3 window-show paths + the lazy branches in sk_window_get_display_size and
    // sk_window_get_stage_full_size.
    && (code.match(/sk_refresh_display_size_cache\(\);/g) || []).length === 5
    && /sk_refresh_display_size_cache\(\);\n\s*if \(we_inited\) SDL_Quit\(\);/.test(size));
  check('the DIP-vs-pixels rationale is written down where it bit',
    glue.includes('SDL_GetDisplayBounds is DIP-aware') && glue.includes('150% scaling')
    && glue.includes('matching adl value for')
    && glue.includes('the cache can only ever hold the DIP-space value'));

  // screenDPI is a platform baseline, explicitly NOT the panel's DPI.
  const dpi = bodyOfIn(runtime, 'static double as_cap_screen_dpi(');
  check('Capabilities.screenDPI is a platform baseline (96 on Windows, 72 elsewhere)',
    /#ifdef _WIN32[\s\S]*?return 96\.0;[\s\S]*?#else[\s\S]*?return 72\.0;[\s\S]*?#endif/.test(dpi));
  check('...and the rationale names the trap (SDL_GetDisplayDPI answers 144)',
    /SDL_GetDisplayDPI answers 144/.test(runtime.slice(runtime.indexOf('as_cap_screen_dpi') - 700,
      runtime.indexOf('static double as_cap_screen_dpi('))));

  // Stage and Capabilities deliberately read DIFFERENT seams now (stage 345): AIR's
  // Stage.fullScreen* answers the display's USABLE bounds on macOS (the whole
  // display on Windows) while Capabilities.screenResolution* keeps the whole
  // display everywhere — both measured on adl 51.4.1. Each pair stays on one seam,
  // which is what keeps the two quantities from silently re-merging.
  check('Stage.fullScreenWidth/Height read the stage-only usable-bounds seam',
    (emit.match(/Stage_get_fullScreenWidth\(void\* _this\) \{ \(void\)_this; int w = 0, h = 0; as_window_get_stage_full_size\(&w, &h\); return \(unsigned int\)w; \}/g) || []).length === 1
    && (emit.match(/as_window_get_stage_full_size\(&w, &h\)/g) || []).length === 2);
  check('Capabilities.screenResolutionX/Y keep the whole-display seam',
    (runtime.match(/as_window_get_display_size\(&w, &h\)/g) || []).length === 2);
  check('the Stage/whole-display split is written at the glue site',
    glue.includes('sk_window_get_stage_full_size') && glue.includes('usable bounds'));

  // Stage 463 CLOSED the divergence: Screen.bounds/visibleBounds read the AIR-space
  // seam (physical pixels on Windows), while window placement keeps the logical one.
  // The Windows query must use EnumDisplaySettingsW, which answers the REAL display
  // mode even in a DPI-unaware process (GetMonitorInfoW is virtualized there) — a
  // standard-resolution build is DPI-unaware and must still report physical pixels.
  check('Screen.bounds/visibleBounds read the AIR-space seam, not the placement seam',
    runtime.includes('return sk_screen_bounds(i, x, y, w, h);') &&
    runtime.includes('return sk_screen_usable_bounds(i, x, y, w, h);'));
  check('the Windows AIR-space query uses the awareness-independent mode query',
    /int sk_screen_bounds\(/.test(glue) && /EnumDisplaySettingsW/.test(glue) &&
    glue.includes('SPACE NOTE (closed, stage 463)'));
  check('resizeToScreen reads the LOGICAL resize seam, not AIR-space visibleBounds',
    emit.includes('as_display_resize_bounds(screen->_display_index, &ux, &uy, &uw, &uh);') &&
    !emit.includes('Rectangle* vb = Screen_get_visibleBounds((void*)screen);'));
  check('the resize seam reproduces the adl platform split: Windows FULL display, macOS usable',
    runtime.includes('static inline int as_display_resize_bounds(') &&
    /as_display_resize_bounds[\s\S]{0,220}#ifdef _WIN32[\s\S]{0,80}return sk_display_bounds\(i, x, y, w, h\);[\s\S]{0,80}#else[\s\S]{0,80}return sk_display_usable_bounds\(i, x, y, w, h\);/.test(runtime));
  check('the web backend defines the AIR-space Screen seam too',
    readSrc('vendor/web_glue.cc').includes('int sk_screen_bounds(') &&
    readSrc('vendor/web_glue.cc').includes('int sk_screen_usable_bounds('));

  console.log(`     [displaymetrics] ${ok} check(s) passed`);
  return bad;
}

// ---- Capabilities.os (阶段一百八十七) ----
// AIR reports an OS *name plus version* here — "Windows 11", "Windows Server 2012 R2" —
// and apps read the version back out of it: a device-info field does
// `Capabilities.os.split(" ")[1]`, and the same string is hashed into a device
// fingerprint. Returning the bare family name "Windows" silently blanked that field and
// changed the fingerprint; it is also what made an extension's
// `Capabilities.os.search('Windows') > -1` gate false under AOT while it was true under
// adl (the gate used to read `manufacturer`, which is deliberately "AS-AOT").
//
// The Windows mapping is AIR 51.4.1's OWN table, recovered from `Adobe AIR.dll` (the
// VerifyVersionInfoW chain feeding its string pool, plus its build-22000 promotion and
// its wProductType server split). AIR asks VerifyVersionInfoW, which is subject to the
// manifest version lie — an app without a supportedOS manifest is told 6.2 on Windows
// 8.1+ — so the runtime reads the true version from ntdll's RtlGetVersion instead and
// feeds that same table. What is pinned here are the invariants that no AS-level example
// can see; the behaviour itself is pinned end to end by examples/stage65.as, which runs
// the real compiled binary on both Windows and macOS (§2.7).
function checkCapabilitiesOs(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [capos] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [capos] ${label}`); }
  };

  const from = RUNTIME_PREAMBLE.indexOf('static const char* as_win_os_name(');
  const upto = RUNTIME_PREAMBLE.indexOf('static const char* as_cap_os(void) {');
  const map = from >= 0 && upto > from ? RUNTIME_PREAMBLE.slice(from, upto) : '';

  // Every name AIR can answer on Windows must survive edits to the table. Dropping any of
  // them turns a real OS into the "Windows" fallback, which is the silent-degradation
  // shape this whole change exists to remove.
  const names = [
    'Windows 11 Server', 'Windows 11', 'Windows 10 Server', 'Windows 10',
    'Windows Server 2012 R2', 'Windows 8.1', 'Windows Server 2012', 'Windows 8',
    'Windows 7', 'Windows Server 2008 R2', 'Windows Vista', 'Windows Server 2008',
    'Windows Server 2003 R2', 'Windows Server 2003', 'Windows Home Server',
    'Windows XP 64', 'Windows XP', 'Windows 2000',
  ];
  const missing = names.filter((n) => !map.includes(`"${n}"`));
  check(`the mapping carries every name AIR can answer on Windows (${names.length} of them)`,
    map !== '' && missing.length === 0);
  if (missing.length > 0) console.log(`       missing: ${missing.join(', ')}`);

  // Windows 11 is 10.0 with build >= 22000 — not a separate major version. Getting this
  // wrong reports "Windows 10" on every Windows 11 machine, which is exactly the kind of
  // wrong-but-plausible value that goes unnoticed.
  check('Windows 11 is derived from the build number (>= 22000), not from major == 11',
    /major == 10 && minor == 0/.test(map) && /build >= 22000/.test(map));

  // Server SKUs differ only by wProductType (1 == VER_NT_WORKSTATION).
  check('the server/workstation split keys on wProductType, like AIR',
    /wProductType != 1/.test(RUNTIME_PREAMBLE) && /server \?/.test(map));

  // Load-bearing: this helper is compiled into EVERY build, including headless ones,
  // which do not link user32. A static GetSystemMetrics import therefore breaks those
  // links outright (measured: `lld-link: error: undefined symbol: GetSystemMetrics`),
  // so the SM_SERVERR2 probe has to go through GetProcAddress.
  check('as_cap_os adds no user32 dependency (headless builds do not link it)',
    !/\bGetSystemMetrics\s*\(/.test(map) && /GetProcAddress\(user32, "GetSystemMetrics"\)/.test(map));
  check('...and RtlGetVersion is resolved dynamically too, so no import library is added',
    /GetProcAddress\(ntdll, "RtlGetVersion"\)/.test(RUNTIME_PREAMBLE));

  // The two facts a future editor would otherwise "fix" the wrong way.
  check('the comment names the manifest version lie that forces RtlGetVersion',
    /manifest version lie/.test(RUNTIME_PREAMBLE) && /supportedOS/.test(RUNTIME_PREAMBLE));
  check('...and states that Linux/WASI still report the bare family name (macOS is closed out)',
    /Linux\/WASI still report the bare family name/.test(RUNTIME_PREAMBLE)
    && !/macOS\/Linux\/WASI still report/.test(RUNTIME_PREAMBLE));
  // macOS is no longer a gap: it appends the *product* version, taken from
  // kern.osproductversion rather than uname -r (which answers the Darwin kernel
  // release, 25.6.0 on macOS 26.6.2 -- a plausible-looking wrong value a future
  // editor could switch to, since both live in the same comment).
  check('...and pins the macOS product version to kern.osproductversion, not uname -r',
    /kern\.osproductversion/.test(RUNTIME_PREAMBLE)
    && /sysctlbyname\("kern\.osproductversion"/.test(RUNTIME_PREAMBLE)
    && !/\buname\s*\(/.test(RUNTIME_PREAMBLE) && !/utsname\.h/.test(RUNTIME_PREAMBLE)
    && /Mac OS 26\.6\.2/.test(RUNTIME_PREAMBLE));

  console.log(`     [capos] ${ok} check(s) passed`);
  return bad;
}

// ---- 阶段四百二十二 (plan E1+E2): openWithDefaultApplication + systemIdleMode ----
function checkDesktopIntegration(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [desktop] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [desktop] ${label}`); }
  };
  const c = generateC(parse(
    'import flash.filesystem.File;\n' +
    'import flash.desktop.NativeApplication;\n' +
    'import flash.desktop.SystemIdleMode;\n' +
    'var f:File = new File();\n' +
    'f.openWithDefaultApplication();\n' +
    'NativeApplication.nativeApplication.systemIdleMode = SystemIdleMode.KEEP_AWAKE;\n')).c.replace(/\r\n/g, '\n');
  const owStart = c.indexOf('void File_openWithDefaultApplication(void* _this) {');
  const ow = c.slice(owStart, c.indexOf('\n}', owStart));
  check('openWith raises #1009 on a null path (not the usual #2037)',
    ow.includes('o->_nativePath == NULL') && ow.includes('Error #1009: Cannot access a property or method of a null object reference.'));
  check('openWith raises #3003 on a missing path',
    ow.includes('as_path_exists(o->_nativePath)') && ow.includes('Error #3003: File or directory does not exist.'));
  check('openWith hands the path to the OS launcher seam', ow.includes('as_open_external(o->_nativePath)'));
  const smStart = c.indexOf('void NativeApplication_set_systemIdleMode(void* _this, char* value) {');
  const sm = c.slice(smStart, c.indexOf('\n}', smStart));
  check('systemIdleMode null raises #2007 idleMode', sm.includes('Error #2007: Parameter idleMode must be non-null.'));
  check('systemIdleMode invalid value raises #2008', sm.includes('Error #2008: Parameter systemIdleMode must be one of the accepted values.'));
  check('systemIdleMode validates normal/keepAwake', sm.includes('strcmp(value, "normal")') && sm.includes('strcmp(value, "keepAwake")'));
  check('systemIdleMode drives the idle backend', sm.includes('as_set_idle_mode(strcmp(value, "keepAwake") == 0)'));
  const pre = RUNTIME_PREAMBLE.replace(/\r\n/g, '\n');
  check('idle backend uses SetThreadExecutionState on Windows', pre.includes('SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED)'));
  check('idle backend uses IOPMAssertion on macOS', pre.includes('IOPMAssertionCreateWithName(type, ASC_IOPM_LEVEL_ON, name, &ASC_idle_assertion)'));
  // NOT `#include <IOKit/pwr_mgt/IOPMLib.h>`: that include reaches MacTypes.h, whose
  // `struct Point` is a hard redefinition against flash.geom.Point. 阶段四百三十八
  // shipped exactly that include unconditionally, and every macOS build of a program
  // using Point broke (Windows CI could not see it: the include is inside #ifdef
  // __APPLE__). So the header-free invariant of AGENTS 2.6 is pinned here — twice:
  // once for IOPMLib specifically, once for the whole class of Apple framework headers.
  check('macOS idle backend does NOT include IOPMLib.h', !pre.includes('#include <IOKit/'));
  const appleFrameworkIncludes = [...pre.matchAll(/#include <(?:IOKit|CoreFoundation|CoreServices|CoreGraphics|CoreText|ApplicationServices|Cocoa|Carbon|AppKit|Foundation|AudioToolbox|CoreAudio|Security|SystemConfiguration|Metal|QuartzCore)\//g)];
  check('the generated C includes no Apple framework header at all (MacTypes struct Point collision)', appleFrameworkIncludes.length === 0);
  // The declarations that replace the header must be the library's real shapes:
  // IOReturn is int, IOPMAssertionID/IOPMAssertionLevel are uint32, CFStringRef is
  // an opaque pointer. Get one wrong and the call still compiles — it just returns
  // garbage on a 64-bit register/stack mismatch — so the shapes are pinned, not the
  // mere presence of a declaration.
  check('IOPMAssertion is hand-declared with the library ABI (int / unsigned / opaque pointer)',
    pre.includes('extern int IOPMAssertionCreateWithName(const void* type, unsigned level, const void* name, unsigned* assertionId);') &&
    pre.includes('extern int IOPMAssertionRelease(unsigned assertionId);') &&
    pre.includes('typedef unsigned int ASC_IOPMAssertionID;'));
  check('kIOPMAssertionLevelOn value is inlined (255)', pre.includes('#define ASC_IOPM_LEVEL_ON 255u'));
  // CFSTR() is unavailable without the headers, so the assertion type is the CFString
  // the header's macro would have built: its literal must stay byte-identical to
  // kIOPMAssertPreventUserIdleSystemSleep or macOS silently refuses the assertion.
  check('the assertion type string matches kIOPMAssertPreventUserIdleSystemSleep',
    pre.includes('CFStringCreateWithCString(NULL, "PreventUserIdleSystemSleep", ASC_CF_STR_ENCODING_UTF8)'));
  check('the CFStrings are released after the assertion is created',
    pre.includes('if (name != NULL) CFRelease(name);') && pre.includes('if (type != NULL) CFRelease(type);'));
  console.log(`[desktop] ${ok} desktop-integration checks passed`);
  return bad;
}

registerGroup('unit: platform/DesktopIntegration', checkDesktopIntegration);
registerGroup('unit: platform/DrawableReadable', checkDrawableReadable);
registerGroup('unit: platform/AudioWiring', checkAudioWiring);
registerGroup('unit: platform/Screen', checkScreen);
registerGroup('unit: platform/NativeWindow', checkNativeWindow);
registerGroup('unit: platform/BackendParity', checkBackendParity);
registerGroup('unit: platform/WindowFrame', checkWindowFrame);
registerGroup('unit: platform/PresentScale', checkPresentScale);

// ---- Transparent window on the GPU backend (阶段四百五十八) ----
// AIR supports <transparent>true</transparent> together with <renderMode>direct</...>:
// measured on adl 51.4.1, a 300x200 window whose right third is unpainted captures as
// alpha {0: 80000, 127: 80000, 255: 80000}. Ours captured {255: 240000} -- the unpainted
// third was opaque black and a 50% blue came out composited over it. So this is an
// alignment defect, not a platform limit (AGENTS §1.5).
//
// The pins below are the FOUR-WAY A/B that located it, written down so a later
// "simplification" cannot quietly drop half of the fix:
//   neither step                        -> {255: 240000}
//   CAMetalLayer.opaque = NO only       -> {255: 240000}   (dead end)
//   re-apply window/view opacity only   -> {255: 240000}
//   layer-hosting contentView only      -> {255: 240000}
//   both                                -> {0, 127, 255}   (matches adl)
function checkTransparentGpu(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [transgpu] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [transgpu] ${label}`); }
  };
  const read = (rel: string): string =>
    readFileSync(join(root, 'vendor', rel), 'utf8').replace(/\r\n/g, '\n');
  const strip = (s: string): string =>
    s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const win = strip(read('window_glue.cc'));
  const mtl = strip(read('metal_glue.mm'));
  // One function body, up to the first column-0 closing brace.
  const body = (src: string, sig: string): string => {
    const i = src.indexOf(sig);
    if (i < 0) return '';
    const end = src.indexOf('\n}', i);
    return end < 0 ? '' : src.slice(i, end);
  };

  const gpu = body(win, 'static void sk_mac_apply_gpu_transparent(WinCtx* c) {');
  check('the GPU transparent step exists', gpu.length > 0);
  // (1) opacity re-applied AFTER the Metal view exists, and before the layer swap.
  const iApply = gpu.indexOf('sk_window_apply_transparent(c->win, 1);');
  const iLayer = gpu.indexOf('"setLayer:"');
  check('it re-applies window/view opacity (the Metal view was created after the first call)', iApply > 0);
  check('...before replacing the contentView layer', iApply > 0 && iLayer > iApply);
  // (2) layer-HOSTING contentView with a non-opaque container.
  check('it makes the contentView layer-hosting with a fresh non-opaque CALayer',
    /"setWantsLayer:", 1/.test(gpu) && /objc_getClass\("CALayer"\), "layer"/.test(gpu)
    && /"setOpaque:", 0/.test(gpu) && iLayer > 0);
  // The CPU path hides SDL's subviews; on GPU the CAMetalLayer subview IS the presenter.
  check('it does NOT hide SDL subviews (that would blank the GPU window)',
    !/"setHidden:"/.test(gpu));
  check('it is idempotent through its own latch',
    /c->content_hosted/.test(gpu) && /c->content_hosted = 1;/.test(gpu));

  const attach = body(win, 'static int sk_attach_metal(WinCtx* c, int id) {');
  check('the Metal attach runs it for a transparent window',
    /if \(c->transparent\) sk_mac_apply_gpu_transparent\(c\);/.test(attach));
  const setT = body(win, 'void sk_window_set_transparent(int id, int on) {');
  check('NativeWindowInitOptions reaches it too (flag written after the window exists)',
    /if \(c->is_gpu && c->transparent\) sk_mac_apply_gpu_transparent\(c\);/.test(setT));

  // Measured dead end: setting the CAMetalLayer's own opacity changes nothing, so a
  // change there is redundant -- and would suggest the hosting step is optional.
  check('metal_glue does not touch the layer opacity (measured as a no-op)',
    !/\.opaque\s*=/.test(mtl));
  // The fact that makes a separate GPU step necessary at all.
  check('present_frame is still CPU-only, so the CPU hosting path cannot cover GPU windows',
    /if \(!c->is_gpu && painted\) present_frame\(/.test(win));
  check('the CPU transparent path still hides SDL subviews (unchanged)',
    /"setHidden:", 1/.test(body(win, 'static void sk_mac_ensure_transparent(WinCtx* c) {')));

  // The second defect: a standard-resolution window's drawable IS its logical size, so
  // its layer must declare 1.0 -- not the display's backing scale. Measured: img=300x200
  // with scale=2.00 put the picture at HALF the window's linear size.
  const live = body(win, 'static double sk_window_live_scale(SDL_Window* win) {');
  check('the transparent layer scale is gated on ALLOW_HIGHDPI',
    /SDL_GetWindowFlags\(win\) & SDL_WINDOW_ALLOW_HIGHDPI/.test(live));
  check('...and a window without it declares 1.0, not the display scale',
    /return 1\.0;/.test(live));

  // Windows keeps its own route (UpdateLayeredWindow on the CPU path); untouched here.
  check('the Windows layered-window present is still wired',
    /sk_win_present_layered\(c, pixels, w, h, rowBytes\);/.test(win));

  if (ok > 0) console.log(`[transgpu] ${ok} check(s) passed`);
  return bad;
}

registerGroup('unit: platform/TransparentGpu', checkTransparentGpu);

// Windows GPU transparent window (stage 459). Measured on Windows 10 150% DPI with
// examples/transparent-gpu (300x200, right third unpainted): a flip-model swapchain
// Present installs an opaque DirectComposition child visual that OVERRIDES the layered
// window's UpdateLayeredWindow image -- ULW returned TRUE with correct alpha-0 pixels,
// yet the screen showed opaque black (the swapchain's visual). Skipping Present entirely
// hung the device (DXGI_ERROR_DEVICE_HUNG): a flip-model swapchain demands Present. The
// fix renders a transparent window into OFFSCREEN render targets (the swapchain stays
// idle, never Presented), reads the frame back to premultiplied BGRA and hands it to
// window_glue's ULW present. Captured alpha bands match the CPU path / adl oracle:
// red {255}, 50% blue {127}, unpainted {0}. Readback overhead is negligible (transparent
// vs opaque GPU fps equal at 24 and 60). These pins keep a later "simplification" from
// dropping the offscreen route or reintroducing Present on a transparent window.
function checkTransparentGpuWin(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [transgpuwin] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [transgpuwin] ${label}`); }
  };
  const read = (rel: string): string =>
    readFileSync(join(root, 'vendor', rel), 'utf8').replace(/\r\n/g, '\n');
  const strip = (s: string): string =>
    s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const win = strip(read('window_glue.cc'));
  const d3d = strip(read('d3d_glue.cc'));
  const body = (src: string, sig: string): string => {
    const i = src.indexOf(sig);
    if (i < 0) return '';
    const end = src.indexOf('\n}', i);
    return end < 0 ? '' : src.slice(i, end);
  };

  // The backend-neutral seam: window_glue owns the window + ULW present, d3d_glue owns
  // the readback. No D3D12 state crosses (pixels + window id only).
  check('window_glue exports a transparent query',
    /int sk_window_is_transparent\(int id\) \{/.test(win));
  check('window_glue exports a layered-pixels present',
    /void sk_window_present_layered_pixels\(int id, void\* pixels, int w, int h, int rowBytes\) \{/.test(win));
  check('the layered-pixels present routes through the CPU ULW path',
    /sk_win_present_layered\(c, pixels, w, h, rowBytes\);/.test(
      body(win, 'void sk_window_present_layered_pixels(int id, void* pixels, int w, int h, int rowBytes) {')));
  check('d3d_glue declares the seam extern (C linkage)',
    /extern int sk_window_is_transparent\(int id\);/.test(d3d)
    && /extern void sk_window_present_layered_pixels\(int id, void\* pixels, int w, int h, int rowBytes\);/.test(d3d));

  // The offscreen route is selected per window from the transparent flag.
  check('sk_gpu_init marks a transparent window layered',
    /g_d3d\[win_id\]\.layered = sk_window_is_transparent\(win_id\);/.test(d3d));
  const setup = body(d3d, 'static int d3d_setup_surfaces(D3DWin* w) {');
  check('a layered window builds OFFSCREEN render targets, not swapchain back buffers',
    /if \(w->layered\) \{/.test(setup) && /D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET/.test(setup)
    && /CreateCommittedResource/.test(setup));
  check('the offscreen target starts in RENDER_TARGET state (Skia draws into it)',
    /w->layered \? D3D12_RESOURCE_STATE_RENDER_TARGET/.test(setup));
  check('an opaque window still takes swapchain back buffers (zero regression)',
    /ghr = w->swapchain->GetBuffer\(\(UINT\)i, IID_PPV_ARGS\(&w->buffers\[i\]\)\);/.test(setup));

  // No swapchain Present for a transparent window: rotation is manual, present is ULW.
  const begin = body(d3d, 'void* sk_gpu_begin_frame(int win_id, int width, int height) {');
  check('a layered window rotates back buffers manually (no GetCurrentBackBufferIndex)',
    /if \(w->layered\) w->buffer_index = \(w->buffer_index \+ 1\) % SK_D3D_NUM_FRAMES;/.test(begin));
  const flush = body(d3d, 'void sk_gpu_flush(int win_id) {');
  check('sk_gpu_flush reads back + presents via ULW and skips Present for a layered window',
    /if \(w->layered\) \{/.test(flush) && /d3d_present_transparent\(w, win_id\);/.test(flush)
    && /return;/.test(flush));
  check('the opaque path still Presents the swapchain (zero regression)',
    /phr = w->swapchain->Present\(1, 0\);/.test(flush));

  // The readback itself: PRESENT->COPY_SOURCE->PRESENT copy, RGBA->BGRA swizzle, ULW hand-off.
  const rb = body(d3d, 'static void d3d_present_transparent(D3DWin* w, int win_id) {');
  check('the readback copies through COPY_SOURCE and restores PRESENT',
    /D3D12_RESOURCE_STATE_COPY_SOURCE/.test(rb) && /CopyTextureRegion/.test(rb));
  check('it swaps R/B into the BGRA layout ULW wants (alpha kept premultiplied)',
    /out\[x \* 4 \+ 0\] = row\[x \* 4 \+ 2\];/.test(rb) && /out\[x \* 4 \+ 3\] = row\[x \* 4 \+ 3\];/.test(rb));
  check('it hands the BGRA frame to window_glue\'s layered present',
    /sk_window_present_layered_pixels\(win_id, w->bgra,/.test(rb));
  check('the readback fence waits on an event (not Sleep polling, which overshoots a tick)',
    /SetEventOnCompletion\(fv, w->rb_event\)/.test(rb));
  check('an HDR window is left on the ordinary present (transparent+HDR not measured)',
    /if \(w->hdr\) return;/.test(rb));
  check('d3d_create_swapchain drops the offscreen route for an HDR window (so it stays opaque)',
    /if \(w->hdr\) w->layered = 0;/.test(body(d3d, 'static int d3d_create_swapchain(D3DWin* w, HWND hwnd, int cw, int ch) {')));

  if (ok > 0) console.log(`[transgpuwin] ${ok} check(s) passed`);
  return bad;
}

registerGroup('unit: platform/TransparentGpuWin', checkTransparentGpuWin);

// Windows WGL/GL transparent window (stage 467), the GL counterpart of stage 459/460.
// Measured on Windows 11 150% DPI with temp/gltrans (300x200, right third unpainted):
// before the fix a layered GL window showed the SwapBuffers content OPAQUE -- the 50%
// blue band read as solid and the unpainted right third rendered BLACK (alpha-0 pixels
// of a WGL swapchain are not composited per-pixel by DWM). The fix mirrors D3D12: draw
// into a texture-backed OFFSCREEN Skia render target, read it back to premultiplied
// BGRA via SkSurface::readPixels (which does the GPU readback + RGBA->BGRA + origin
// flip), and hand it to window_glue's ULW present; never SwapBuffers. After: red band
// (255,0,0), 50% blue blends with the desktop behind (0,0,127 over black, (78,84,212)
// over the terminal), right third shows the desktop (transparent). The opaque GL path
// (FBO 0 + SwapBuffers) is byte-for-byte the same route. These pins keep a later
// "simplification" from dropping the offscreen route or swapping a transparent window.
function checkTransparentGpuGl(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [transgpugl] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [transgpugl] ${label}`); }
  };
  const read = (rel: string): string =>
    readFileSync(join(root, 'vendor', rel), 'utf8').replace(/\r\n/g, '\n');
  const strip = (s: string): string =>
    s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const winRaw = read('window_glue.cc');
  const win = strip(winRaw);
  const gl = strip(read('gl_glue.cc'));
  const body = (src: string, sig: string): string => {
    const i = src.indexOf(sig);
    if (i < 0) return '';
    const end = src.indexOf('\n}', i);
    return end < 0 ? '' : src.slice(i, end);
  };

  // The same backend-neutral seam d3d_glue uses (pixels + window id only).
  check('gl_glue declares the seam externs (C linkage)',
    /int sk_window_is_transparent\(int id\);/.test(gl)
    && /void sk_window_present_layered_pixels\(int id, void\* pixels, int w, int h, int rowBytes\);/.test(gl));
  check('sk_gpu_init marks a transparent window layered',
    /w->layered = sk_window_is_transparent\(win_id\);/.test(gl));

  // The offscreen route: a texture-backed Skia render target, NOT FBO 0. Skia owns the
  // FBO so no raw glGenFramebuffers/wglGetProcAddress is needed (GL 1.1 header floor).
  const build = body(gl, 'static int gl_build_surface(GLWin* w) {');
  check('a layered window builds an OFFSCREEN render target, not the window framebuffer',
    /if \(w->layered\) \{/.test(build) && /SkSurfaces::RenderTarget\(/.test(build));
  check('the offscreen target is premultiplied RGBA (ULW reads premultiplied BGRA back)',
    /kRGBA_8888_SkColorType, kPremul_SkAlphaType/.test(build));
  check('an opaque window still wraps FBO 0 (zero regression)',
    /fbInfo\.fFBOID = 0;/.test(build) && /SkSurfaces::WrapBackendRenderTarget\(/.test(build));

  // No SwapBuffers for a transparent window: present is ULW from the readback.
  const flush = body(gl, 'void sk_gpu_flush(int win_id) {');
  check('sk_gpu_flush reads back + presents via ULW and skips SwapBuffers when layered',
    /if \(w->layered\) \{/.test(flush) && /gl_present_transparent\(w, win_id\);/.test(flush)
    && /return;/.test(flush));
  check('the opaque path still SwapBuffers (zero regression)',
    /if \(!SwapBuffers\(w->hdc\)\)/.test(flush));

  // The readback: SkSurface::readPixels to BGRA premultiplied, then the ULW hand-off.
  const rb = body(gl, 'static void gl_present_transparent(GLWin* w, int win_id) {');
  check('it reads back to the BGRA premultiplied layout ULW wants',
    /kBGRA_8888_SkColorType, kPremul_SkAlphaType/.test(rb) && /->readPixels\(/.test(rb));
  check('it hands the BGRA frame to window_glue\'s layered present',
    /sk_window_present_layered_pixels\(win_id, w->bgra,/.test(rb));

  // After-init route (NativeWindowInitOptions.transparent written after the GPU bind).
  check('gl_glue implements sk_gpu_set_transparent (rebuilds the surface for the new route)',
    /void sk_gpu_set_transparent\(int win_id, int on\) \{/.test(gl)
    && /w->layered = want;/.test(body(gl, 'void sk_gpu_set_transparent(int win_id, int on) {')));
  check('window_glue calls sk_gpu_set_transparent for BOTH Windows GPU backends',
    /#if defined\(ASC_RENDER_D3D\) \|\| defined\(ASC_RENDER_GL\)/.test(winRaw)
    && /if \(c->is_gpu\) sk_gpu_set_transparent\(id, c->transparent\);/.test(
      body(win, 'void sk_window_set_transparent(int id, int on) {')));

  if (ok > 0) console.log(`[transgpugl] ${ok} check(s) passed`);
  return bad;
}

registerGroup('unit: platform/TransparentGpuGl', checkTransparentGpuGl);

// Stage 460: a NativeWindow writes NativeWindowInitOptions.transparent / .type AFTER
// the window (and its GPU bind) exists. The transparent flag must switch the D3D
// offscreen/ULW route post-init (else a transparent GPU window presents black with an
// empty DWM thumbnail), and UTILITY/LIGHTWEIGHT must become tool windows (no taskbar
// button). Both measured against adl 51.4.1 + a real-app probe (temp/nwtrans).
function checkNativeWindowWin(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [nwwin] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [nwwin] ${label}`); }
  };
  const readV = (rel: string): string =>
    readFileSync(join(root, 'vendor', rel), 'utf8').replace(/\r\n/g, '\n');
  const readS = (rel: string): string =>
    readFileSync(join(root, 'src', rel), 'utf8').replace(/\r\n/g, '\n');
  const strip = (s: string): string =>
    s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const win = strip(readV('window_glue.cc'));
  const d3d = strip(readV('d3d_glue.cc'));
  // emit.ts / runtime.ts carry the C as TS string literals: the C block-comment strip
  // would eat code between stray /* */ pairs inside those strings, so match them raw.
  const emit = readS('emit.ts');
  const rt = readS('runtime.ts');
  const body = (src: string, sig: string): string => {
    const i = src.indexOf(sig);
    if (i < 0) return '';
    const end = src.indexOf('\n}', i);
    return end < 0 ? '' : src.slice(i, end);
  };

  // Fix 2: the offscreen route is re-selected when transparency is written post-init.
  check('d3d_glue exports sk_gpu_set_transparent',
    /void sk_gpu_set_transparent\(int win_id, int on\) \{/.test(d3d));
  const settr = body(d3d, 'void sk_gpu_set_transparent(int win_id, int on) {');
  check('it drains the GPU before rebuilding surfaces', /d3d_drain_window\(w\)/.test(settr));
  check('it flips layered and rebuilds the surfaces for the new route',
    /w->layered = want;/.test(settr) && /d3d_setup_surfaces\(w\)/.test(settr));
  check('an HDR window is excluded from the offscreen route',
    /const int want = \(on && !w->hdr\) \? 1 : 0;/.test(settr));
  check('sk_window_set_transparent switches the D3D route for a GPU window',
    /if \(c->is_gpu\) sk_gpu_set_transparent\(id, c->transparent\);/.test(
      body(win, 'void sk_window_set_transparent(int id, int on) {')));
  check('window_glue declares the D3D seam extern',
    /void sk_gpu_set_transparent\(int id, int on\);/.test(win));

  // Fix 1: UTILITY/LIGHTWEIGHT are tool windows (no taskbar button); NORMAL appears.
  check('window_glue exports sk_window_set_type',
    /void sk_window_set_type\(int id, const char\* type\) \{/.test(win));
  const setty = body(win, 'void sk_window_set_type(int id, const char* type) {');
  check('utility/lightweight map to a tool window',
    /strcmp\(type, "utility"\) == 0 \|\| strcmp\(type, "lightweight"\) == 0/.test(setty));
  check('a tool window sets WS_EX_TOOLWINDOW and clears WS_EX_APPWINDOW',
    /WS_EX_TOOLWINDOW\) & ~\(LONG\)WS_EX_APPWINDOW/.test(setty));
  check('a non-tool window clears WS_EX_TOOLWINDOW',
    /ex & ~\(LONG\)WS_EX_TOOLWINDOW/.test(setty));
  check('NativeWindow_ctor applies the window type to the OS window',
    /as_window_set_type\(id, w->type\);/.test(emit));
  check('runtime routes as_window_set_type to the glue under ASC_USE_WINDOW',
    /sk_window_set_type\(id, type\);/.test(rt));
  check('runtime has a no-window stub for as_window_set_type',
    /static inline void as_window_set_type\(int id, const char\* type\) \{ \(void\)id; \(void\)type; \}/.test(rt));

  // Stage 461: a secondary window's stage design size is AIR's fixed 72x72 (the "72:1"
  // relationship), not the creation size; and the Flash default align "" centers content.
  check('NativeWindow design size is AIR\'s fixed 72x72, not the creation size',
    /w->design_w = 72; w->design_h = 72;/.test(emit));
  check('the default align "" centers the content (remx/remy halved)',
    /double ox = remx \* 0.5, oy = remy \* 0.5;/.test(emit));
  check('an explicit StageAlign pins from the top-left baseline ("TL" stays 0,0)',
    /if \(al != NULL && al\[0\] != 0\) \{/.test(emit) && /ox = 0.0; oy = 0.0;/.test(emit));

  if (ok > 0) console.log(`[nwwin] ${ok} check(s) passed`);
  return bad;
}

registerGroup('unit: platform/NativeWindowWin', checkNativeWindowWin);
registerGroup('unit: platform/NullRef', checkNullRef);
registerGroup('unit: platform/Intervals', checkIntervals);
registerGroup('unit: platform/CapabilitiesLocale', checkCapabilitiesLocale);
registerGroup('unit: platform/DisplayMetrics', checkDisplayMetrics);
// ---- NativeWindow/NativeApplication window-table surface (阶段一百九十) ----
// Every member in this group answers from ONE source of truth: the runtime's
// window table (ASC_wins). AIR keeps openedWindows, stage.nativeWindow and the
// application's exit bookkeeping in the same place, and the failure mode of
// keeping a second copy is an Array whose elements are not the very window
// objects the rest of the program holds. So these pins are about derivation and
// identity, not about the getters merely being present.
//
// Oracle: adl 51.4.1, temp/nwor/adl-oracle.txt -- openedWindows is an Array
// (cls=Array, not Vector) whose element n is identity-equal to that window's
// stage.nativeWindow, its length going 1 -> 2 -> 1 across a new and a close;
// orderInFrontOf/orderInBackOf answer true; globalToScreen(0,0) is the bounds
// frame origin plus the non-client border inset (measured bounds (26,26) with
// borders (8,31) -> (34,57)); NativeWindow.menu is null.
function checkNativeWindowSurface(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [win-surface] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [win-surface] ${label}`); }
  };

  // A program that touches every member of the group, so nothing here is pinned
  // on a class the emitter had no reason to emit.
  const c = generateC(parse(
    'import flash.display.NativeWindow;\n' +
    'import flash.display.NativeWindowInitOptions;\n' +
    'import flash.display.Stage;\n' +
    'import flash.desktop.NativeApplication;\n' +
    'import flash.events.NativeWindowDisplayStateEvent;\n' +
    'import flash.geom.Point;\n' +
    'var stage:Stage = new Stage();\n' +
    'var app:NativeApplication = NativeApplication.nativeApplication;\n' +
    'var w:NativeWindow = new NativeWindow(new NativeWindowInitOptions());\n' +
    'var arr:* = app.openedWindows;\n' +
    'var n:int = arr.length;\n' +
    'var m:* = w.menu;\n' +
    'var f1:Boolean = w.orderInFrontOf(w);\n' +
    'var f2:Boolean = w.orderInBackOf(null);\n' +
    'var pt:Point = w.globalToScreen(new Point(0, 0));\n' +
    'var ds:String = NativeWindowDisplayStateEvent.DISPLAY_STATE_CHANGE;\n' +
    'var ds2:String = NativeWindowDisplayStateEvent.DISPLAY_STATE_CHANGING;\n' +
    'app.exit();\n'
  )).c;
  const preamble = RUNTIME_PREAMBLE.replace(/\r\n/g, '\n');
  const glue = readFileSync(join(root, 'vendor', 'window_glue.cc'), 'utf8');

  const body = (sig: string): string => {
    const i = c.indexOf(sig);
    return i < 0 ? '' : c.slice(i, c.indexOf('\n}', i) + 2);
  };
  const glueBody = (sig: string): string => {
    const i = glue.indexOf(sig);
    return i < 0 ? '' : glue.slice(i, glue.indexOf('\n}', i) + 2);
  };

  // (1) openedWindows is a VIEW of the window table. A separate list would drift
  // as soon as a window is retired, and fresh wrappers instead of the cached ones
  // would make `app.openedWindows[0] === stage.nativeWindow` false -- adl says true.
  check('openedWindows is emitted as an Array getter (AIR: cls=Array, not Vector)',
    c.includes('as_array* NativeApplication_get_openedWindows(void* _this)')
    && c.includes('{ "openedWindows", NativeApplication_get_openedWindows__dyn, 0, "Array" }'));
  const ow = body('static as_array* as_win_opened_windows(void) {');
  check('...derived by walking the live window table, not a parallel list',
    ow.includes('as_array_new()') && ow.includes('ASC_MAX_WINDOWS')
    && ow.includes('ASC_w(i)') && ow.includes('w->stage == NULL || w->closed')
    && ow.includes('as_win_wrapper(i)'));
  check('...and its elements are the cached wrappers, so an element IS stage.nativeWindow',
    c.includes('static NativeWindow* as_win_wrapper(int id);')
    && body('static NativeWindow* as_win_wrapper(int id) {').includes('w->window = (void*)nw;'));

  // (2) exit() has to reach the GLUE. Ending the app is the window backend's job
  // (the SDL_QUIT-equivalent teardown), so the CLOSE dispatches and their order
  // stay the ones a user-initiated close produces; a compiler-side "return from
  // main" would skip every CLOSE handler.
  check('NativeApplication.exit() is emitted and routed to the window backend',
    c.includes('void NativeApplication_exit(void* _this)')
    && c.includes('{ "exit", NativeApplication_exit__dyn, 0, "void" }')
    && body('static void NativeApplication_exit(void* _this) {').includes('as_window_request_exit()')
    && preamble.includes('sk_window_request_exit();'));
  check('...and the glue turns that request into a normal window retire, not a hard exit',
    glueBody('void sk_window_request_exit(void) {').includes('g_exit_requested = 1;')
    && glue.includes('if (g_exit_requested) {')
    && glue.includes('destroy_pending = 1;'));

  // (3) menu answers AIR's null rather than inventing an object: this runtime has
  // no NativeMenu subsystem. The C return type has to stay Object* -- that is
  // AIR's declared type, and the prototype/signature mismatch is a link error.
  check('NativeWindow.menu is declared Object and answers null (no NativeMenu subsystem)',
    c.includes('static Object* NativeWindow_get_menu(void* _this);')
    && body('static Object* NativeWindow_get_menu(void* _this) {').includes('return NULL;')
    && c.includes('{ "menu", NativeWindow_get_menu__dyn, 0, "Object" }'));

  // (4) The z-order pair reports true for a live OTHER window (adl), and a null /
  // self / retired target is a no-op that must not be reported as success.
  const front = body('bool NativeWindow_orderInFrontOf(void* _this, NativeWindow* window) {');
  const back = body('bool NativeWindow_orderInBackOf(void* _this, NativeWindow* window) {');
  check('orderInFrontOf/orderInBackOf perform the existing z-order move and return true',
    front.includes('as_window_order_front(me);') && front.includes('return true;')
    && back.includes('as_window_order_back(me);') && back.includes('return true;'));
  check('...but reject a null, self, or retired target instead of reporting success',
    [front, back].every((b) => b.includes('if (window == NULL) return false;')
      && b.includes('int me = ((NativeWindow*)_this)->_win;')
      && b.includes('if (window->_win == me) return false;')
      && b.includes('o->stage == NULL || o->closed) return false;')));

  // (5) globalToScreen counts from the CLIENT area's top-left, so the frame border
  // is added back to the (frame-rect) bounds origin: adl's (26,26) with borders
  // (8,31) became (34,57). Using the bounds origin alone is off by exactly the
  // title bar and the left frame.
  const g2s = body('Point* NativeWindow_globalToScreen(void* _this, Point* point) {');
  check('globalToScreen adds the non-client border to the bounds origin',
    g2s.includes('as_window_get_bounds(id, &x, &y, &w, &h);')
    && g2s.includes('as_window_get_borders(id, &bt, &bl, &bb, &br);')
    && g2s.includes('Point_new((double)(x + bl) + point->x, (double)(y + bt) + point->y)')
    && g2s.includes('if (point == NULL) return NULL;'));

  // (6) The event class exists with the measured constant strings, so a listener
  // written against AIR compiles and compares equal. The two names ARE the long
  // ones: mxmlc 51.4.1 accepts DISPLAY_STATE_CHANGE/DISPLAY_STATE_CHANGING and
  // REJECTS CHANGE/CHANGING plus NORMAL/MINIMIZED/MAXIMIZED on this class (those
  // three live on NativeWindowDisplayState) -- measured temp/nwmac/cstest.
  check('NativeWindowDisplayStateEvent carries AIR\'s measured constants',
    c.includes('static char* const NativeWindowDisplayStateEvent_DISPLAY_STATE_CHANGE = "displayStateChange";')
    && c.includes('static char* const NativeWindowDisplayStateEvent_DISPLAY_STATE_CHANGING = "displayStateChanging";'));
  check('...and the class carries AIR\'s before/afterDisplayState pair',
    c.includes('"beforeDisplayState"') && c.includes('"afterDisplayState"')
    && c.includes('{ "clone", NativeWindowDisplayStateEvent_clone__dyn, 0, "flash.events::Event" }'));

  // (7) The two new glue entry points sit behind the window seam, so a headless /
  // browser build (ASC_USE_WINDOW undefined) still links: the wrappers degrade to
  // no-ops instead of pulling SDL in.
  check('the new glue calls are inside the ASC_USE_WINDOW seam (headless stays link-clean)',
    /as_window_get_borders\(int id, int\* top, int\* left, int\* bottom, int\* right\) \{\n#ifdef ASC_USE_WINDOW\n    sk_window_get_borders\(id, top, left, bottom, right\);\n#else\n    \(void\)id; if \(top\) \*top = 0;/.test(preamble)
    && /as_window_request_exit\(void\) \{\n#ifdef ASC_USE_WINDOW\n    sk_window_request_exit\(\);\n#endif/.test(preamble));
  // The seam has TWO branches, and a wrapper present only in the ASC_USE_WINDOW
  // one compiles everywhere EXCEPT the headless build -- which is exactly how
  // these two first landed (air-native's dir unit: "call to undeclared function
  // 'as_window_request_exit'"). Both entry points need the no-window branch too.
  check('...and the headless branch declares them as well (stub out both, not just the real one)',
    /as_window_get_borders\(int id, int\* top, int\* left, int\* bottom, int\* right\) \{ \(void\)id; if \(top\) \*top = 0;/.test(preamble)
    && /as_window_request_exit\(void\) \{ \}/.test(preamble));

  console.log(`     [win-surface] ${ok} check(s) passed`);
  return bad;
}

registerGroup('unit: platform/WindowSurface', checkNativeWindowSurface);
registerGroup('unit: platform/CapabilitiesOs', checkCapabilitiesOs);

// flash.filesystem.File's two host-OS string statics (阶段二百一十八): separator and
// lineEnding.
//
// Why this is a PLATFORM pin and not merely a File one: the answer to both is a
// property of the HOST, so the honest way to produce it in an AOT compiler is a
// conditional in the emitted code -- which is precisely the shape that rots silently
// when only one of its branches is ever compiled by the machine you develop on (this
// repo's developer is on Windows; the CI runner is arm64 macOS). Same discipline as
// the "both branches of the seam" pins above, and it is the Windows bug class
// recorded with it: a helper written for the host you can test compiles fine
// everywhere EXCEPT the platforms that take the other branch.
//
// The values themselves are AIR's, not ours (airsdk.dev): File.separator is "the
// forward slash (/) character" on Mac OS and Linux and "the backslash (\) character"
// on Windows; File.lineEnding is the line-feed character on Mac OS and Linux, and on
// Windows "the carriage return character ... followed by the line-feed character".
// The browser build has no AIR counterpart at all and keeps the POSIX pair -- the
// honest answer there, not a silent Windows-ism.
function checkFileHostConstants(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [file-host] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [file-host] ${label}`); }
  };

  const c = generateC(parse(
    'import flash.filesystem.File;\n' +
    'trace("x" + File.separator + File.lineEnding);\n' +
    'trace("y" + flash.filesystem.File.separator + flash.filesystem.File.lineEnding);\n'
  )).c;
  const fn = (sig: string): string => {
    const i = c.indexOf(sig);
    return i < 0 ? '' : c.slice(i, c.indexOf('\n}', i));
  };
  const sep = fn('static char* as_file_separator(void) {');
  const eol = fn('static char* as_file_line_ending(void) {');

  check('File.separator is emitted with BOTH platform branches, each with AIR\'s value',
    sep.includes('#ifdef _WIN32') && sep.includes('#else')
    && sep.includes('return (char*)"\\\\";') && sep.includes('return (char*)"/";'));
  check('File.lineEnding is emitted with BOTH platform branches (CRLF on Windows, LF elsewhere)',
    eol.includes('#ifdef _WIN32') && eol.includes('#else')
    && eol.includes('return (char*)"\\r\\n";') && eol.includes('return (char*)"\\n";'));

  console.log(`     [file-host] ${ok} check(s) passed`);
  return bad;
}

registerGroup('unit: platform/FileHostConstants', checkFileHostConstants);

// The Windows arm of the two File host backends (阶段二百四十四): the Recycle Bin behind
// File.moveToTrash, and the volume query behind File.spaceAvailable.
//
// Same bug class as File.separator above -- a conditional whose Windows branch the
// developer's machine never compiles if you only ever build and run on POSIX -- but
// found this time from the other end: the POSIX arm was the real implementation and
// the _WIN32 arm was the stub (as_trash_dir returned NULL, so moveToTrash threw #2038
// while AIR recycled the item). Measured against adl 51.4.1 ON WINDOWS
// (temp/trashwin/): the item lands in the Recycle Bin with its payload readable and
// its original path recorded in the $I sidecar, directories included; the async form
// dispatches COMPLETE; the failure numbers are the same #3003/#2037 as on macOS; and a
// regular file reports the same spaceAvailable as the directory that holds it.
//
// The half this machine CANNOT run is the POSIX one, so it is pinned structurally:
// as_trash_move must still reach as_trash_dir on every non-Windows target, and the
// POSIX body has to survive verbatim inside the new #else -- the whole Windows change
// being an #ifdef wrap of it is what makes "unchanged" checkable without a Mac.
function checkWindowsHostBackends(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [win-host] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [win-host] ${label}`); }
  };

  const c = generateC(parse(
    'import flash.filesystem.File;\n' +
    'var f:File = new File("x");\n' +
    'f.moveToTrash();\n' +
    'f.moveToTrashAsync();\n' +
    'trace("" + f.spaceAvailable);\n'
  )).c;
  const fn = (sig: string): string => {
    const i = c.indexOf(sig);
    return i < 0 ? '' : c.slice(i, c.indexOf('\n}', i));
  };

  const shell = fn('static long as_trash_move_shell(const char* path) {');
  const move = fn('static long as_trash_move(const char* path) {');
  const space = fn('static double as_file_space_available(const char* p) {');
  const dirFn = fn('static char* as_trash_dir(const char* path) {');

  check('the Recycle Bin helper is emitted, guarded for _WIN32 only',
    c.includes('#ifdef _WIN32\nstatic long as_trash_move_shell')
    && c.includes('}\n#endif\n\n// as_trash_move:') && c.includes('void File_moveToTrash(void* _this) {'));
  check('it deletes through SHFileOperationW with FOF_ALLOWUNDO (recycled, not erased)',
    shell.includes('op.wFunc = FO_DELETE;') && shell.includes('FOF_ALLOWUNDO')
    && shell.includes('FOF_NOCONFIRMATION') && shell.includes('FOF_NOERRORUI')
    && shell.includes('if (SHFileOperationW(&op) != 0) return 2038;'));
  check('the path list is DOUBLE-NUL terminated and converted the way the rest of the runtime converts',
    shell.includes('MultiByteToWideChar(CP_UTF8, 0, path, -1, NULL, 0)')
    && shell.includes('(size_t)(need + 1) * sizeof(WCHAR)') && shell.includes('from[need] = 0;'));
  check('as_trash_move reaches it on Windows BEFORE the POSIX trash directory lookup',
    move.includes('#ifdef _WIN32') && move.includes('return as_trash_move_shell(path);')
    && move.includes('#else') && move.indexOf('as_trash_move_shell') < move.indexOf('as_trash_dir'));
  check('...and the POSIX body survives verbatim inside that #else',
    move.includes('char* dir = as_trash_dir(path);') && move.includes('rename(path, target)')
    && move.includes('as_trash_note(dir, target, path);') && move.trimEnd().endsWith('#endif'));
  check('the Windows arm of as_trash_dir stays a stub: this host never renames into a trash directory',
    dirFn.includes('#elif defined(_WIN32)')
    && dirFn.slice(dirFn.indexOf('#elif defined(_WIN32)'), dirFn.indexOf('#elif defined(__APPLE__)')).includes('return NULL;')
    && dirFn.includes('.Trashes'));
  check('spaceAvailable maps a path to its volume root, so a FILE answers too',
    space.includes('GetVolumePathNameW(wp, wroot, MAX_PATH)') && space.includes('GetDiskFreeSpaceExW(wroot, &freeAvail, NULL, NULL)'))
    // The mapping goes through the seam: the UTF-8 path is widened once and the
    // wide copy is freed BEFORE the volume query, so neither arm can leak it.
    && space.includes('wchar_t* wp = as_p_wide(p);') && space.includes('if (wp == NULL) return 0.0;');
  check('...gated on existence, because GetVolumePathName walks up to a mounted ancestor',
    space.includes('if (!as_path_exists(p)) return 0.0;')
    && space.indexOf('as_path_exists') < space.indexOf('GetVolumePathNameW'));

  const build = readNorm(join(root, 'src', 'build.ts'));
  check('the Windows link line carries shell32 (SHFileOperationW and ShellExecuteA)',
    /if \(process\.platform === 'win32'\) return \['shell32'\];/.test(build));

  const ex = readNorm(join(root, 'examples', 'move-to-trash.as'));
  check('the example proves recoverability on BOTH hosts, not only in the POSIX trash dirs',
    ex.includes('function isWindows()') && ex.includes('$Recycle.Bin')
    && ex.includes('recordedPath(k)') && ex.includes('purge(payload)')
    && ex.includes('every recycled entry this run made is gone'));

  // ---- 阶段二百六十五：两条只有 Windows 宿主才编译得到、因而 macOS CI 天生看不见的
  //      「产物根本编不过 / 链不上」的缺陷 ----
  // 它们不改变任何 AS3 语义，所以 examples 套件在 macOS 上永远是绿的；反过来，本机
  // clang 的双态实测才是证据：改前 `clang -fsyntax-only` 在生成的 C 上**7 条 error**，
  // 改前 lld-link 报 `undefined symbol: sk_menu_flush/sk_menu_ensure`。下面钉的是
  // 那两处根因，故任何宿主都能跑。
  //
  // ① runtime.ts 是模板字符串，`\\` 只在 JS 层掉一层：想发射 C 的 `'\\'` 与 `'\0'`
  //    就得在源码里写双份。少一层时 C 看到的是 `'\'`（反斜杠吞掉收尾引号，字面量
  //    跨到行尾）与一个字面 NUL 字节（`\0` 被 JS 先解释掉了）。
  //    枚举体本身现居 RUNTIME_PREAMBLE 的 as_p_dir_open（五个目录遍历点共用一个游标），
  //    但转义层数的问题与它当初所在的 emit.ts 一模一样。
  const enumAt = c.indexOf('FindFirstFileW(pat,');
  const enumBlock = enumAt < 0 ? '' : c.slice(Math.max(0, enumAt - 500), enumAt);
  check('the emitted _WIN32 enumeration block exists at all', enumAt > 0);
  // 反斜杠本身用 fromCharCode 拼：这条断言若再依赖模板/raw 的转义层数，就成了
  // 「用同一类易错语法去证明那类语法没错」。
  const BS = String.fromCharCode(92);
  check('...and its separator/terminator escapes survive the template literal',
    enumBlock.includes("pat[i] = (w[i] == L'/') ? L'" + BS + BS + "' : w[i];")
    && enumBlock.includes("pat[n] = L'" + BS + BS + "';")
    && enumBlock.includes("pat[n + 2] = 0;"));
  // 字面 NUL 是同一处失误的另一半：它让 C 源码里出现裸 0 字节，clang 只报 warning 时
  // 更危险（值恰好 0，看起来对），所以这里直接禁掉。
  check('...with no raw NUL byte smuggled into the generated C', !enumBlock.includes('\u0000'));

  // ② 事件泵与事件循环**无条件**调用这两个文件内静态钩子（sk_pump_frame / sk_run_loop），
  //    而真身只在 Cocoa 那一支里 ⇒ 非 Cocoa 支（Windows）声明了、调用了、却没定义。
  const glueW = readNorm(join(root, 'vendor', 'window_glue.cc'));
  const menuAt = glueW.indexOf('int sk_menu_supported(void) { return 1; }');
  const menuElse = glueW.indexOf('\n#else', menuAt);
  const cocoaArm = menuAt < 0 ? '' : glueW.slice(menuAt, menuElse);
  const otherArm = menuElse < 0 ? '' : glueW.slice(menuElse, glueW.indexOf('\n#endif', menuElse));
  check('both arms of the menu seam are found (else this pin is vacuous)',
    menuAt > 0 && menuElse > menuAt && otherArm.length > 0);
  check('the Cocoa arm defines the two file-local hooks the shared loop calls',
    cocoaArm.includes('static void sk_menu_flush(void) {') && cocoaArm.includes('static void sk_menu_ensure(void) {'));
  check('the non-Cocoa arm defines them too, as explicit no-ops',
    otherArm.includes('static void sk_menu_flush(void) { }') && otherArm.includes('static void sk_menu_ensure(void) { }'));
  check('...and both call sites are still unconditional (they are why the stubs are required)',
    /\n\s*sk_menu_ensure\(\);/.test(glueW) && /\n\s*sk_menu_flush\(\);/.test(glueW));

  console.log(`     [win-host] ${ok} check(s) passed`);
  return bad;
}

registerGroup('unit: platform/WindowsHostBackends', checkWindowsHostBackends);

// Device loss on the Windows GPU backend (阶段二百九十七). DXGI takes the device away
// (TDR, driver update, VRAM pressure) and every object created from it dies with it.
// The recovery itself is 阶段二百七十八; what this group pins is the part that made the
// recovery crash: Skia's teardown of a REMOVED device.
//
// Measured (temp/crashmon, two dumps, both 0xc0000005):
//   ?close@GrD3DCommandList@@QAE_NXZ+0x2a
//   <- ~GrDirectContext <- d3d_drop_gpu_state <- d3d_mark_lost("Present") <- sk_gpu_flush
// GrGpu::disconnect() is an empty default and GrD3DGpu does not override it, so
// abandonContext() drops the resources but leaves fCurrentDirectCommandList alone; the
// destructor that follows then runs destroyResources():
//   fCurrentDirectCommandList->close();   // submitResourceBarriers + ID3D12 Close
//   waitForQueueCompletion();             // SetEventOnCompletion + INFINITE wait
// Both are calls into the removed device -- an access violation, or (if the close
// happened to be harmless) a window that never answers again. Hence "park it".
//
// The recovery flow itself is exercised end to end with ASC_GPU_LOSE_AT=<frame>, which
// asks DXGI for a real removal (ID3D12Device5::RemoveDevice) instead of flipping a
// boolean: a merely-simulated loss leaves the user-mode driver alive and proves nothing.
function checkDeviceLost(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [devicelost] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [devicelost] ${label}`); }
  };
  const read = (rel: string): string =>
    readFileSync(join(root, 'vendor', rel), 'utf8').replace(/\r\n/g, '\n');
  // Only real code: every comment below names the very calls being ruled out.
  const strip = (s: string): string =>
    s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const d3d = strip(read('d3d_glue.cc'));
  const s3d = strip(read('stage3d_d3d.cc'));

  // ---- Stage3D shares the replacement device, not the removed queue ----
  check('device loss and rebuild both notify the Stage3D backend',
    /d3d_notify_stage3d\("s3d_shared_device_lost"\);[\s\S]{0,120}?d3d_drop_gpu_state\(1\);/.test(d3d) &&
    /d3d_notify_stage3d\("s3d_shared_device_rebuilt"\);[\s\S]{0,120}?g_d3d_lost = 0;/.test(d3d));
  check('Stage3D stops using the removed queue and rebinds at the stable context address',
    /void s3d_shared_device_lost\(void\)[\s\S]{0,900}?c->queue = NULL;/.test(s3d) &&
    /void s3d_shared_device_rebuilt\(void\)[\s\S]{0,1200}?\*c = \*fresh;/.test(s3d) &&
    /s3d_unregister_ctx\(fresh\);/.test(s3d));
  // Five revive points, every one of them a texture USE that would otherwise keep
  // pointing at a removed device: the 8-bit upload region (s3d_upload_region), the
  // 16-bit upload region rgbaHalfFloat added (s3d_upload_region_half, stage
  // three-hundred-fifty-one), s3d_generate_mips, setRenderToTexture's target and
  // bind_texture's sampler. 阶段四百五十四（MRT）加第六处：per-slot 的
  // s3d_set_render_target_at 同样是一次纹理 USE。The count is deliberately exact:
  // a new use site has to either add a revive or be caught here.
  check('the composite and later texture uses reject or revive previous-device resources',
    /res->GetDevice\(IID_PPV_ARGS\(&owner\)\)/.test(d3d) &&
    /owner.get\(\) != g_device.get\(\)/.test(d3d) &&
    (s3d.match(/s3d_revive_texture\(c,\s*/g) ?? []).length === 6);

  // ---- the teardown branches on "is the device actually gone", and parks ----
  check('the GPU-state drop takes "the device is gone" as an argument',
    /static void d3d_drop_gpu_state\(int device_gone\)\s*\{/.test(d3d));
  check('...it still abandons the context (dropping the resources without submitting)',
    /abandonContext\(\);/.test(d3d));
  check('...and on a gone device it PARKS the context instead of destroying it',
    /if \(device_gone\) \{[\s\S]{0,900}?g_context\.release\(\);[\s\S]{0,900}?\} else \{[\s\S]{0,120}?g_context\.reset\(\);/.test(d3d));
  // A parked context is a deliberate leak, so it must say so once per loss.
  check('...reporting that it is parked, and why',
    /parking the lost GrDirectContext/.test(d3d));

  // ---- the three call sites ----
  // mark_lost: by definition the device is gone, so never the destroying branch.
  check('d3d_mark_lost drops through the lost branch unconditionally',
    /static void d3d_mark_lost\(const char\* what, HRESULT hr\)[\s\S]{0,2400}?d3d_drop_gpu_state\(1\);/.test(d3d));
  check('...after reporting WHY DXGI took the device (GetDeviceRemovedReason)',
    /GetDeviceRemovedReason\(\)[\s\S]{0,300}?d3d_removed_reason_name\(reason\)/.test(d3d));
  // A failed rebuild may already hold a HEALTHY device, which must be freed normally.
  check('a failed rebuild asks the device instead of assuming, both times',
    (d3d.match(/d3d_drop_gpu_state\(d3d_device_gone\(\)\)/g) ?? []).length === 2);
  check('the rebuild path keeps destroying on a healthy device (no leak when nothing is lost)',
    /static int d3d_device_gone\(void\) \{[\s\S]{0,300}?FAILED\(g_device->GetDeviceRemovedReason\(\)\)/.test(d3d));

  // Closing a window on a lost device must not flush/await/destroy through Skia either.
  const destroyAt = d3d.indexOf('void sk_gpu_destroy(int win_id) {');
  const destroyBody = destroyAt < 0 ? '' : d3d.slice(destroyAt, d3d.indexOf('\n}\n', destroyAt));
  check('sk_gpu_destroy asks whether the device is gone before touching Skia',
    destroyAt > 0 && /const int device_gone = d3d_device_gone\(\);/.test(destroyBody));
  check('...so the flush/submit and the per-buffer fence wait are both skipped',
    /if \(!device_gone && g_context != nullptr\) \{/.test(destroyBody) &&
    /if \(!device_gone && w->fence\.get\(\) != nullptr/.test(destroyBody));

  // ---- the way to exercise all of the above on a real device ----
  check('ASC_GPU_LOSE_AT removes the device for real, via ID3D12Device5::RemoveDevice',
    /ASC_GPU_LOSE_AT/.test(d3d) && /dev5->RemoveDevice\(\);/.test(d3d));
  check('...and goes straight into the lost path rather than on to the acquire wait',
    /dev5->RemoveDevice\(\);[\s\S]{0,400}?d3d_mark_lost\("ASC_GPU_LOSE_AT"[\s\S]{0,120}?return nullptr;/.test(d3d));

  if (ok > 0) console.log(`[devicelost] ${ok} checks passed`);
  return bad;
}

registerGroup('unit: platform/DeviceLost', checkDeviceLost);

// The CPU-raster window blit, and the one assumption that broke it (阶段二百七十三).
//
// Skia's kN32 is a BUILD-TIME property of the TARGET: include/core/SkTypes.h sets
// SK_R32_SHIFT=16 (bytes B,G,R,A) under SK_BUILD_FOR_WIN and 0 (bytes R,G,B,A)
// everywhere else, and SK_BUILD_FOR_WIN itself comes from _WIN32
// (include/private/base/SkFeatures.h). window_glue.cc used to hardcode the macOS
// answer for every host, so every CPU-mode window on Windows blitted its pixels with
// red and blue exchanged -- measured on ui-demo/air-gallery: the accent #2563EB came
// out #EB6325, whites went cream (temp/colorprobe/ links the vendored skia.lib and
// prints the surface's own bytes: colorType 6 = BGRA_8888, `EB 63 25 FF` for that
// colour).
//
// The fix is "ask the surface, never assume". What is pinned here is that shape: the
// two header facts that make Windows differ (so a vendored-Skia bump that moves the
// default is a red gate, not a silently orange app), and the rule that every path
// creating the streaming texture derives its format from the surface instead of a
// literal.
function checkCpuPixelFormat(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [cpupix] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [cpupix] ${label}`); }
  };

  // ---- the fact this bug was made of, straight from the vendored Skia ----
  const types = readNorm(join(root, 'vendor', 'skia', 'include', 'core', 'SkTypes.h'));
  const feats = readNorm(join(root, 'vendor', 'skia', 'include', 'private', 'base', 'SkFeatures.h'));
  check('windows really is the BGRA build (SkTypes.h: SK_R32_SHIFT=16 under SK_BUILD_FOR_WIN)',
    /#elif defined\(SK_BUILD_FOR_WIN\)\n\s*#define SK_R32_SHIFT 16\n/.test(types));
  check('...and SK_BUILD_FOR_WIN is derived from _WIN32, i.e. it holds for our own TUs',
    /#if defined\(_WIN32\) \|\| defined\(__SYMBIAN32__\)\n\s*#define SK_BUILD_FOR_WIN\n/.test(feats));

  // ---- the glue asks the surface ----
  const glue = readNorm(join(root, 'vendor', 'window_glue.cc'));
  const sk = readNorm(join(root, 'vendor', 'skia_glue.cc'));
  const sliceFn = (src: string, sig: string): string => {
    const i = src.indexOf(sig);
    if (i < 0) return '';
    const end = src.indexOf('\n}\n', i);
    return end < 0 ? src.slice(i) : src.slice(i, end);
  };

  check('the macOS masks are gone: no SDL format is built from a literal RGBA order',
    !glue.includes('SDL_MasksToPixelFormatEnum(32, 0x000000FFu, 0x0000FF00u, 0x00FF0000u, 0xFF000000u)'));
  const helper = sliceFn(glue, 'static Uint32 sk_pixfmt_for_surface(void* surface) {');
  check('the format helper exists and maps both byte orders explicitly',
    helper.includes('if (order == 1)      { r = 0x000000FFu; b = 0x00FF0000u; }')
    && helper.includes('else if (order == 2) { b = 0x000000FFu; r = 0x00FF0000u; }'));
  check('...and an unknown order is refused rather than guessed',
    helper.includes('else return SDL_PIXELFORMAT_UNKNOWN;'));
  check('the surface is asked for its own byte order (declared across the C boundary)',
    glue.includes('int sk_surface_pixel_order(void* surface);'));
  check('the Skia side answers from the SAME pixmap the blit is handed',
    /int sk_surface_pixel_order\(void\* surface\) \{\n  SkPixmap pm;\n  if \(surface == nullptr \|\| !\(\(SkSurface\*\)surface\)->peekPixels\(&pm\)\) return 0;/
      .test(sk)
    && sk.includes('case kRGBA_8888_SkColorType: return 1;')
    && sk.includes('case kBGRA_8888_SkColorType: return 2;'));

  // ---- every path that creates the streaming texture derives the format ----
  const calls = (glue.match(/sk_pixfmt_for_surface\(/g) || []).length;
  check('all three texture paths derive the format (attach / show / resize)', calls === 4);
  check('...attach: a NativeWindow creation',
    sliceFn(glue, 'void sk_window_attach_surface(int id, void* surface, int pw, int ph) {')
      .includes('c->pixfmt = sk_pixfmt_for_surface(c->surface);'));
  check('...show: the app\'s initial window',
    sliceFn(glue, 'int sk_window_show(void* surface, int w, int h, int pw, int ph, const char* title,')
      .includes('c->pixfmt = sk_pixfmt_for_surface(surface);'));
  check('...resize: a rebuilt surface is asked again, not inherited',
    sliceFn(glue, 'static int do_resize(WinCtx* c) {')
      .includes('c->pixfmt = sk_pixfmt_for_surface(c->surface);'));
  check('an unsupported surface is reported at every one of them (never a silent wrong blit)',
    (glue.match(/if \(c->pixfmt == SDL_PIXELFORMAT_UNKNOWN\) \{/g) || []).length === 3
    && (glue.match(/window_glue: .*unsupported colour type/g) || []).length === 3);

  // ---- and nowhere else in the vendor tree re-derives it ----
  let maskUsers: string[] = [];
  for (const f of readdirSync(join(root, 'vendor'))) {
    if (!/\.(cc|c|mm)$/.test(f)) continue;
    if (readNorm(join(root, 'vendor', f)).includes('SDL_MasksToPixelFormatEnum')) maskUsers.push(f);
  }
  check('window_glue.cc is the only TU that builds an SDL pixel format at all',
    maskUsers.length === 1 && maskUsers[0] === 'window_glue.cc');

  console.log(`     [cpupix] ${ok} check(s) passed`);
  return bad;
}

registerGroup('unit: platform/CpuPixelFormat', checkCpuPixelFormat);

// Windows per-character font fallback. GDI's manager has no system cascade at all:
// SkFontMgrGDI::onMatchFamilyStyleCharacter is an unconditional `return nullptr`
// (src/ports/SkFontHost_win.cpp ~2267), while SkParagraph asks the manager for a
// fallback face for EVERY code point the run's own face does not map. A family GDI
// cannot match therefore renders as a whole field of .notdef boxes -- not a stray
// glyph: measured on the host app, the AI-subtitle window's tag-37 field whose SWC
// family is "微软雅黑" (an en-US UI locale exposes that family to GDI only as
// "Microsoft YaHei") drew 创建同传 as four .notdef glyphs, which is the garble the
// user reported. temp/fntface reproduces it headlessly: the 微软雅黑 row and a
// deliberately bogus family drew the same .notdef for the same text.
//
// The fix is deliberately NOT a DirectWrite swap and NOT SkOrderedFontMgr: an ordered
// manager lets DirectWrite answer the STRUCTURED (family/style) queries as well, and a
// DirectWrite typeface then reaches SkParagraph's structured path -- the one our AIR
// strut / height-override machinery drives -- which measured textHeight -Infinity with
// that row painting nothing at all. GDI therefore stays primary for every query but
// the character one.
function checkFontFallback(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [fontfallback] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [fontfallback] ${label}`); }
  };

  // The glue is CRLF in a Windows checkout; normalise before matching. Prose matters
  // here (the rationale names the Windows API entry points), so keep a raw copy.
  const read = (rel: string): string =>
    readFileSync(join(root, 'vendor', rel), 'utf8').replace(/\r\n/g, '\n');
  const strip = (s: string): string =>
    s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  // Both halves of the Skia glue: the platform font manager lives in the graphics
  // half, but sk_family_alias (which resolves an UNINSTALLED family to the
  // platform default) went with the text engine in stage 221 -- see
  // docs/zh-cn/rust-text-backend.md.
  const raw = read('skia_glue.cc') + '\n' + read('skia_text_glue.cc');
  const glue = strip(raw);

  const win = glue.indexOf('#elif defined(_WIN32)');
  const cls = glue.indexOf('class SkAirFontMgr : public SkFontMgr {');
  const clsEnd = cls < 0 ? -1 : glue.indexOf('\n};', cls);
  const mb = cls >= 0 && clsEnd > cls ? glue.slice(cls, clsEnd) : '';
  const ovBody = (sig: string): string => {
    const i = mb.indexOf(sig);
    if (i < 0) return '';
    const j = mb.indexOf('\n  }', i);
    return mb.slice(i, j < 0 ? mb.length : j);
  };

  // (1) The manager is a two-tier wrapper, primary first.
  check('the Windows font manager is a primary + fallback wrapper',
    cls > win && win > 0 &&
    mb.includes('SkAirFontMgr(sk_sp<SkFontMgr> primary, sk_sp<SkFontMgr> fallback)') &&
    mb.includes(': fPrimary(std::move(primary)), fFallback(std::move(fallback)) {}') &&
    mb.includes('sk_sp<SkFontMgr> fPrimary;') && mb.includes('sk_sp<SkFontMgr> fFallback;'));

  // (2) Exactly ONE query crosses to the fallback tier UNCONDITIONALLY: the per-character
  // one. Skia's GDI port answers that with nullptr for every code point, so it is not a
  // preference, it is the only way a run whose face lacks a glyph can render at all.
  const charSig = 'sk_sp<SkTypeface> onMatchFamilyStyleCharacter(const char familyName[], const SkFontStyle& style,';
  const charBody = ovBody(charSig);
  check('the character query is the only unconditional cross to the fallback tier',
    charBody !== '' &&
    (charBody.match(/fFallback->/g) ?? []).length === 1 &&
    charBody.includes('fFallback->matchFamilyStyleCharacter(familyName, style, bcp47, bcp47Count, character);'));
  check('...and only after the primary tier declines (primary first, then fallback)',
    charBody.includes('if (auto tf = fPrimary->matchFamilyStyleCharacter(familyName, style, bcp47, bcp47Count,') &&
    charBody.includes('character)) {') && charBody.includes('return tf;') &&
    charBody.indexOf('fPrimary->') < charBody.indexOf('fFallback->'));

  // (2b) The NAME queries additionally cross over, but only as a last resort and only
  // through the localized-name translator: GDI's family table matches the English face
  // name and merely REPORTS the localized one, so a zh-CN skin's 微软雅黑 was unmatched and
  // fell to GDI's default -- a monospace face, i.e. every such field read like a
  // typewriter (adl 51.4.1 + temp/fontprobe: AIR 120/30/110 for 微软雅黑). DirectWrite does
  // index localized names, but its metrics are unhinted (122.109/31.934/112.441 for the
  // same probe), so it is a NAME TRANSLATOR: its English family name is handed back to
  // GDI, and the DWrite face is used only when GDI cannot name any translation.
  const styleBody = ovBody('sk_sp<SkTypeface> onMatchFamilyStyle(const char familyName[],');
  const famBody = ovBody('sk_sp<SkFontStyleSet> onMatchFamily(const char familyName[]) const override {');
  check('a name query asks the primary tier first, so every face that resolves today is unchanged',
    // onMatchFamilyStyle delegates to matchAir, which opens with the GDI query; a
    // style-set query asks GDI before it considers a translation.
    styleBody.includes('return this->matchAir(familyName, style);') &&
    mb.includes('if (sk_sp<SkTypeface> g = fPrimary->matchFamilyStyle(familyName, style)) return g;') &&
    famBody.indexOf('fPrimary->') < famBody.indexOf('airFamilyNames('));
  check('both name queries go through the localized-name translator',
    famBody.includes('airFamilyNames(familyName, alt)') && styleBody.includes('matchAir(familyName, style)') &&
    mb.includes('int airFamilyNames(const char* familyName, SkString out[2]) const {'));
  check('a DirectWrite face is taken only after GDI misses every translated spelling',
    mb.includes('int n = this->airFamilyNames(familyName, alt);') &&
    mb.includes('if (fFallback != nullptr) return fFallback->matchFamilyStyle(familyName, style);') &&
    mb.includes('if (fb && fb->count() > 0) return fb;'));

  // (3) The remaining overrides -- everything that is not a name query or the character
  // query -- still goes to the primary untouched, so no family that resolves today can
  // change face.
  const primarySigs: string[] = [
    'int onCountFamilies() const override {',
    'void onGetFamilyName(int index, SkString* familyName) const override {',
    'sk_sp<SkFontStyleSet> onCreateStyleSet(int index) const override {',
    'sk_sp<SkTypeface> onMakeFromData(sk_sp<SkData> data, int ttcIndex) const override {',
    'sk_sp<SkTypeface> onMakeFromStreamIndex(std::unique_ptr<SkStreamAsset> stream,',
    'sk_sp<SkTypeface> onMakeFromStreamArgs(std::unique_ptr<SkStreamAsset> stream,',
    'sk_sp<SkTypeface> onMakeFromFile(const char path[], int ttcIndex) const override {',
    'sk_sp<SkTypeface> onLegacyMakeTypeface(const char familyName[],',
  ];
  check('the 8 untouched queries delegate to the primary tier as before',
    primarySigs.every((s) => ovBody(s).includes('fPrimary->')) &&
    primarySigs.every((s) => !ovBody(s).includes('fFallback')));

  // (4) On Windows the two tiers are GDI (naming) + DirectWrite (character fallback),
  // and a machine where either factory fails still gets the old single-tier manager
  // rather than a null manager.
  const fac = glue.slice(cls, glue.indexOf('#else\nstatic sk_sp<SkFontMgr> sk_platform_fontmgr()'));
  check('the Windows factory builds GDI + DirectWrite and degrades to GDI alone',
    fac.includes('sk_sp<SkFontMgr> gdi = SkFontMgr_New_GDI();') &&
    fac.includes('sk_sp<SkFontMgr> dw = SkFontMgr_New_DirectWrite();') &&
    fac.includes('if (!gdi || !dw) return gdi ? gdi : dw;') &&
    fac.includes('return sk_sp<SkFontMgr>(new SkAirFontMgr(std::move(gdi), std::move(dw)));') &&
    fac.includes('static sk_sp<SkFontMgr> cached = []() -> sk_sp<SkFontMgr> {'));
  // The rejected approach must not creep back: an ordered manager would hand the
  // structured family/style queries to DirectWrite too.
  check('the ordered-manager approach is not used',
    !glue.includes('SkOrderedFontMgr') && !raw.includes('SkOrderedFontMgr.h'));

  // (5) Windows-only: the macOS branch stays the cached CoreText manager.
  const apple = glue.slice(glue.indexOf('#else\nsk_sp<SkFontMgr> sk_platform_fontmgr()'));
  check('the two-tier manager is Windows-only; macOS keeps CoreText',
    win > glue.indexOf('#ifdef __EMSCRIPTEN__') && cls > win &&
    apple.startsWith('#else\nsk_sp<SkFontMgr> sk_platform_fontmgr() {\n  static sk_sp<SkFontMgr> cached = SkFontMgr_New_CoreText(nullptr);\n  return cached;\n}') &&
    !apple.slice(0, 400).includes('SkAirFontMgr'));

  // (6) The rationale has to stay written down next to the class: WHY GDI alone cannot
  // render the field, why the fallback is confined to the character query, and that
  // DirectWrite costs no link dependency (Skia reaches it through LoadLibraryW).
  check('the rationale is documented next to the class',
    raw.includes('onMatchFamilyStyleCharacter to an unconditional') &&
    raw.includes('SkFontHost_win.cpp') && raw.includes('.notdef') &&
    // the diagnosis line and the measurement line are separate evidence, so pin both
    raw.includes('"微软雅黑", which an en-US UI locale exposes only as') &&
    raw.includes('the 微软雅黑 row and the') &&
    raw.includes('MapCharacters') &&
    raw.includes('LoadLibraryW("dwrite.dll")') && raw.includes('SkDWrite.cpp') &&
    raw.includes('this adds no link dependency to any manifest'));

  // (7) Both doc mirrors carry the finding.
  const zh = readFileSync(join(root, 'docs', 'zh-cn', 'skia.md'), 'utf8');
  const en = readFileSync(join(root, 'docs', 'en', 'skia.md'), 'utf8');
  check('the Windows fallback tier is documented in skia.md (zh + en)',
    zh.includes('SkAirFontMgr') && zh.includes('Microsoft YaHei') && en.includes('SkAirFontMgr')
    && en.includes('Microsoft YaHei'));
  check('...and so is the localized-name translation and the Times default (zh + en)',
    zh.includes('名字翻译器') && zh.includes('Times') && en.includes('name translator') && en.includes('Times'));

  // (8) The OTHER half of the same Windows defect (stage 212): the localized name must
  // be translated, and an uninstalled family must land on AIR's default tier.
  // SkParagraph resolves a TextStyle's family through onMatchFamily (style set +
  // matchStyle), NOT through onMatchFamilyStyle, so a translator wired into only the
  // latter is invisible to every paragraph -- the first attempt measured DirectWrite's
  // 122.109/31.934/112.441 for 微软雅黑 and 60/60/60 for 微软雅黑 Light (adl: 120/30/110).
  check('a "<family> <style word>" name translates the base and re-appends the style',
    mb.includes('if (sp == nullptr || sp[1] == 0 || !isStyleWord(sp + 1)) return 0;') &&
    mb.includes('out[0] = en;') && mb.includes('out[0].append(" ");') &&
    // 微软雅黑 Light is NOT a DirectWrite family: the base is translated, the style word
    // re-appended, and the bare base kept as the last spelling to try.
    mb.includes('out[1] = en;'));
  check('an uninstalled family resolves to AIR\'s Windows default (Times), not the platform default',
    /if \(mgr && !mgr->matchFamilyStyle\(family, SkFontStyle\(\)\)\) \{\s*#if defined\(_WIN32\)[\s\S]{0,900}?resolved = "Times";/.test(glue));
  check('...while macOS keeps asking CoreText for its own default face',
    /#if defined\(_WIN32\)[\s\S]{0,1600}?#else[\s\S]{0,700}?mgr->matchFamilyStyle\(nullptr, SkFontStyle\(\)\)/.test(glue));

  console.log(`     [font-fallback] ${ok} check(s) passed`);
  return bad;
}

registerGroup('unit: platform/FontFallback', checkFontFallback);

// ---- web/wasm per-character font fallback (G40) ----
// The web arm has no system fonts, so it builds its manager from injected byte
// streams (SkFontMgr_New_Custom_Data). That manager is SkFontMgr_Custom, whose
// onMatchFamilyStyleCharacter() is an unconditional `return nullptr`
// (skia-src/src/ports/SkFontMgr_custom.cpp:190): every code point the run's own
// face misses becomes .notdef, and a second injected face is never consulted.
// Measured through SkParagraph (temp/para-probe.cc, Arial + MiSans registered,
// text "A中"):
//   base     unresolved=1 runs [Arial:36] [Arial:0]
//   cascade  unresolved=0 runs [Arial:36] [MiSans:7220]
// The fix is a wrapper that adds ONLY the character tier. These pins are on the
// structure, because the failure mode of a "tidy" refactor here is silent: any
// name/style method that stops forwarding changes which face resolves, and the
// suite has no way to notice from rendered output.
function checkWebFontCascade(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [webfont] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [webfont] ${label}`); }
  };

  const readVendor = (rel: string): string =>
    readFileSync(join(root, 'vendor', rel), 'utf8').replace(/\r\n/g, '\n');
  const strip = (s: string): string =>
    s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

  const hdrRaw = readVendor('skia_fontmgr_cascade.h');
  const hdr = strip(hdrRaw);
  const glueRaw = readVendor('skia_glue.cc');
  const glue = strip(glueRaw);

  // (1) The tier exists and really scans: a bare `return nullptr` body would be a
  // header that compiles, links, and restores G40 byte for byte.
  const cd0 = hdr.indexOf('class SkFontMgrCascading : public SkFontMgr');
  const body = cd0 < 0 ? '' : hdr.slice(cd0);
  const ov = (sig: string): string => {
    const i = body.indexOf(sig);
    if (i < 0) return '';
    const j = body.indexOf('\n    }', i);
    return body.slice(i, j < 0 ? body.length : j);
  };
  check('the web font manager is a subclass of SkFontMgr', cd0 >= 0);
  const charOv = ov('onMatchFamilyStyleCharacter(');
  check('it overrides the per-character query', charOv !== '');
  check('...and walks every family the base manager knows',
    charOv.includes('fBase->countFamilies()') && charOv.includes('fBase->getFamilyName(') &&
    charOv.includes('firstWithGlyph(family.c_str(), style, character)') &&
    charOv.includes('firstWithGlyph(familyName, style, character)'));
  const glyphHelper = (() => {
    const i = body.indexOf('sk_sp<SkTypeface> firstWithGlyph(');
    return i < 0 ? '' : body.slice(i, body.indexOf('\n    }', i));
  })();
  check('...resolving each family through the base manager, style first then default',
    glyphHelper.includes('fBase->matchFamilyStyle(familyName, s)') &&
    glyphHelper.includes('{style, SkFontStyle()}'));
  check('...taking only a face that actually maps the code point',
    charOv.includes('firstWithGlyph(') &&
    body.includes('tf->unicharToGlyph(character) != 0'));
  check('...after letting the wrapped manager answer first',
    /fBase->matchFamilyStyleCharacter\(familyName, style, bcp47, bcp47Count, character\)/.test(charOv));

  // (2) Every name/style/make query must still forward: that is the promise that
  // no family which resolves today changes face.
  for (const sig of ['int onCountFamilies() const override',
                     'void onGetFamilyName(int index, SkString* familyName) const override',
                     'sk_sp<SkFontStyleSet> onCreateStyleSet(int index) const override',
                     'sk_sp<SkFontStyleSet> onMatchFamily(const char familyName[]) const override',
                     'sk_sp<SkTypeface> onMatchFamilyStyle(const char familyName[],',
                     'sk_sp<SkTypeface> onMakeFromData(sk_sp<SkData> data, int ttcIndex) const override',
                     'sk_sp<SkTypeface> onMakeFromStreamIndex(std::unique_ptr<SkStreamAsset> stream,',
                     'sk_sp<SkTypeface> onMakeFromStreamArgs(std::unique_ptr<SkStreamAsset> stream,',
                     'sk_sp<SkTypeface> onMakeFromFile(const char path[], int ttcIndex) const override',
                     'sk_sp<SkTypeface> onLegacyMakeTypeface(const char familyName[],']) {
    check(`forwarded verbatim: ${sig.split('(')[0].trim()}`, ov(sig).includes('fBase->') || ov(sig).includes('return fBase->'));
  }

  // (3) The wrapper is wired into the web branch and ONLY there: native arms have
  // a real cascade (CoreText / GDI+DirectWrite) and must keep using it.
  check('the header is included only under __EMSCRIPTEN__',
    /#ifdef __EMSCRIPTEN__\s*#include "skia_fontmgr_cascade\.h"\s*#endif/.test(glue));
  const em = glue.indexOf('#ifdef __EMSCRIPTEN__');
  const win = glue.indexOf('#elif defined(_WIN32)');
  const webRegion = em >= 0 && win > em ? glue.slice(em, win) : '';
  check('the web manager is wrapped by the cascade',
    webRegion.includes('SkFontMgrCascading::Make(std::move(base))'));
  check('...for the empty manager too (no font injected yet)',
    webRegion.includes('base = SkFontMgr_New_Custom_Empty();') &&
    webRegion.indexOf('SkFontMgr_New_Custom_Empty()') < webRegion.indexOf('SkFontMgrCascading::Make('));
  check('...and for the injected-data manager',
    webRegion.includes('base = SkFontMgr_New_Custom_Data('));
  check('the native branches do not wrap', !webRegion.includes('.replace') &&
    (glue.match(/SkFontMgrCascading::Make/g) ?? []).length === 1);

  // (4) The header stays header-only: it is included by the glue, never listed as
  // a build source, so no arm can end up linking it twice or not at all.
  check('the cascade has no translation unit of its own',
    !existsSync(join(root, 'vendor', 'skia_fontmgr_cascade.cc')));

  console.log(`     [webfont] ${ok} check(s) passed`);
  return bad;
}

registerGroup('unit: platform/WebFontCascade', checkWebFontCascade);

// ---- NativeWindow minSize/maxSize, startMove/startResize, listOwnedWindows and the
// ---- per-frame event poll (阶段一百九十六) ----
// Four measured facts drive every pin below, and each one is in a place a reader
// would not look for it:
//
//  (1) The limits are a property of the OS WINDOW, not of the AS3 wrapper: a
//      startResize drag has to respect them, so they live in the glue's WinCtx and
//      the getters read the SAME storage. A wrapper-side copy reads back right and
//      lets the user drag the window out of range.
//  (2) `minSize` clamping is against the PLATFORM floor and the CURRENT OPPOSITE
//      limit, not against the requested pair: adl 51.4.1 answers minSize=(0,0) ->
//      (2,32), minSize=(100,10) -> (100,32) on macOS (temp/nwmac/limits-out.txt), and
//      setting min=(2000,2000) after max=(1000,800) leaves BOTH at (1000,800).
//  (3) The bounds events are dispatched ONCE PER FRAME from a snapshot, not inline
//      from each setter, and both events of one frame take their `before` from the
//      state the frame STARTED in. Measured: a change that moves and resizes at once
//      answers RESIZE(100,100 300x200->200,200 500x400) | MOVE(...same pair...)
//      (temp/nwmac/ev-out-adl.txt t2) -- a before taken from the half-updated
//      snapshot would answer the move's before as "200,200 300x200".
//  (4) A user close is a REQUEST answered with a cancelable Event.CLOSING, so the
//      glue must not tear the window down in its own event handler.
function checkNativeWindowLimitsAndEvents(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [win-limits] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [win-limits] ${label}`); }
  };

  // 本仓库的 .cc 是 CRLF 检出（.gitattributes 只钉了 *.bat），正则里只要跨行就必须
  // 先归一化换行 —— 下面有一半的钉子都是跨行的。
  const glueWin = readFileSync(join(root, 'vendor', 'window_glue.cc'), 'utf8').replace(/\r\n/g, '\n');
  const glueWeb = readFileSync(join(root, 'vendor', 'web_glue.cc'), 'utf8').replace(/\r\n/g, '\n');
  // These two symbols are emitted by the AS3 side of the window table, so they are
  // matched in the generated C rather than in the emitter source.
  const exSrc = readFileSync(join(dir, 'native-window.as'), 'utf8');
  const c = generateC(parse(exSrc)).c;
  const preamble = RUNTIME_PREAMBLE;

  // (1) One storage for the limits, in the glue, read back by the getters.
  check('the limits live in the window context, not in the wrapper',
    /int min_w, min_h, max_w, max_h;/.test(glueWin)
    && /void sk_window_get_limits\(int id, int\* mnw[^)]*\) \{\n  WinCtx\* c = sk_slot\(id\);\n  if \(mnw\) \*mnw = \(c != NULL\) \? c->min_w : 0;/.test(glueWin)
    && /void sk_window_set_limits\(int id, int mnw, int mnh, int mxw, int mxh\) \{\n  WinCtx\* c = sk_slot\(id\);\n  if \(c == NULL\) return;\n  c->min_w = mnw;/.test(glueWin));
  // ...and the drag really enforces them on the frame, flipping the origin when the
  // dragged edge is the moving one.
  check('a startResize drag is bounded by the frame limits',
    /if \(c->min_w > 0 && nw < c->min_w\) \{\n    if \(c->sys_l\) nx -= \(c->min_w - nw\);\n    nw = c->min_w;/.test(glueWin)
    && /if \(c->max_h > 0 && nh > c->max_h\) \{/.test(glueWin));
  check('...and the opposite edge stays put while the dragged one clamps',
    /if \(c->sys_t\) ny -= \(c->min_h - nh\);/.test(glueWin));

  // (2) AIR's own defaults/floor, per platform, with the unverifiable Windows floor
  // spelled out as an assumption rather than derived.
  check('the default limits are AIR\'s numbers, per platform (macOS 78x32 measured)',
    /#ifdef _WIN32\n  if \(mnw\) \*mnw = 136; if \(mnh\) \*mnh = 39;\n#else\n  if \(mnw\) \*mnw = 78; if \(mnh\) \*mnh = 32;\n#endif/.test(glueWin)
    && /if \(mxw\) \*mxw = 107374182; if \(mxh\) \*mxh = 107374182;/.test(glueWin));
  check('the floor (what minSize=(0,0) reads back as) is the OS content minimum',
    /#ifdef _WIN32\n  if \(fw\) \*fw = 136; if \(fh\) \*fh = 39;\n#else\n  if \(fw\) \*fw = 2; if \(fh\) \*fh = 32;/.test(glueWin));
  check('both columns say they are measured, not assumed',
    /The Windows column is measured as well/.test(glueWin)
    && /\(100,10\) reads back \(136,39\)/.test(glueWin));

  // (2b) A fixed window has to stay MAXIMIZABLE, which is not the same thing as being
  // resizable: SDL's win32 backend refuses to maximize a window without
  // SDL_WINDOW_RESIZABLE (WIN_MaximizeWindow is guarded by it) while Cocoa's zoom:
  // is not, so our Windows build silently did nothing where macOS worked -- and AIR
  // does maximize such a window (adl on Windows answers displayState=maximized,
  // 2576x1723, for a <resizable>false</resizable> descriptor). The flag is lent for
  // the duration of the call and taken back, never left on.
  check('maximize() lends the RESIZABLE flag on Windows, around the call only',
    /#ifdef _WIN32\n  int was = \(SDL_GetWindowFlags\(c->win\) & SDL_WINDOW_RESIZABLE\) != 0;\n  if \(!was\) SDL_SetWindowResizable\(c->win, SDL_TRUE\);\n  sk_win_apply_style\(c\);\n  SDL_MaximizeWindow\(c->win\);\n  if \(!was\) SDL_SetWindowResizable\(c->win, SDL_FALSE\);\n  sk_win_apply_style\(c\);\n#else\n  SDL_MaximizeWindow\(c->win\);\n#endif/.test(glueWin)
    // The style is re-derived BEFORE the call and again after the un-lend: SDL's
    // WIN_SetWindowResizable puts WS_MAXIMIZEBOX back, and that bit (not <resizable>)
    // is what decides whether the maximized frame is the work area or the whole monitor.
    && glueWin.indexOf('sk_win_apply_style(c);\n  SDL_MaximizeWindow(c->win);') > 0);
  check('...and every other platform keeps the bare call (macOS is not touched)',
    /#else\n  SDL_MaximizeWindow\(c->win\);\n#endif\n\}/.test(glueWin));

  // (2c) A child window that ASKED for resizable=true must get it, even in a build
  // whose descriptor turned ASC_WINDOW_FIXED on for everybody: that define is
  // build-wide, the descriptor element is about the main window alone.
  check("a child window's own resizable request decides its style",
    /int id = sk_open_window\(w, h, title, decorated, 0, 0, highdpi, 0, resizable, maximizable, minimizable\);/.test(glueWin)
    && /c->resizable = resizable \? 1 : 0;\n  c->maximizable = maximizable \? 1 : 0;\n  c->minimizable = minimizable \? 1 : 0;\n  sk_win_apply_style\(c\);/.test(glueWin)
    // The build-wide define's ONLY remaining consumer is the first window's macro trio:
    // reading it inside sk_open_window/sk_window_create is what made every program-made
    // window fixed, and a runtime flip cannot repair it (WIN_SetWindowResizable leaves the
    // non-client area stale).
    && /#ifdef ASC_WINDOW_FIXED\n#define SK_MAIN_RESIZABLE 0\n#else\n#define SK_MAIN_RESIZABLE 1\n#endif/.test(glueWin)
    && (glueWin.match(/#ifdef ASC_WINDOW_FIXED/g) || []).length === 1);
  check('an app that never chose a maximum does not install AIR\'s own unbounded one on SDL',
    /if \(mxw > 0 && mxw < SK_LIMIT_UNBOUNDED && mxh > 0 && mxh < SK_LIMIT_UNBOUNDED\) \{/.test(glueWin)
    && /SDL_SetWindowMaximumSize\(c->win, 0, 0\);/.test(glueWin));

  // (3) startMove/startResize are real system drags that refuse the non-draggable
  // cases, and an unknown edge refuses instead of guessing.
  check('startMove refuses a window with no frame to drag (maximized/minimized)',
    /int sk_window_start_move\(int id\) \{[\s\S]{0,220}if \(flags & \(SDL_WINDOW_MAXIMIZED \| SDL_WINDOW_MINIMIZED\)\) return 0;/.test(glueWin));
  check('startResize refuses a non-resizable window and an unknown edge',
    /if \(!\(SDL_GetWindowFlags\(c->win\) & SDL_WINDOW_RESIZABLE\)\) return 0;/.test(glueWin)
    && /else return 0;   \/\/ unknown edge: refuse rather than guess/.test(glueWin));
  check('...and both begin a drag the pointer drives, latched until the button comes up',
    /sk_sys_drag_begin\(c, 1, 0, 0, 0, 0\);/.test(glueWin)
    && /sk_sys_drag_begin\(c, 2, t, b, l, r\);/.test(glueWin)
    && /case SDL_MOUSEBUTTONUP:[\s\S]{0,400}c->sys_drag = 0;/.test(glueWin));
  check('the drag tracks the pointer against its START snapshot (no per-event drift)',
    /int dx = gx - c->sys_gx;/.test(glueWin)
    && /SDL_SetWindowPosition\(c->win, c->sys_x \+ dx \+ c->b_left, c->sys_y \+ dy \+ c->b_top\);/.test(glueWin));

  // (4) A user close is a request the AS3 side answers with CLOSING.
  check('a window-manager close is a REQUEST, not an inline teardown',
    /c->close_request = 1;/.test(glueWin)
    && /int sk_window_take_close_request\(int id\) \{[\s\S]{0,200}c->close_request = 0;/.test(glueWin));
  check('...and the poll answers it with a cancelable CLOSING before closing',
    /if \(as_window_take_close_request\(id\)\) \{\n\s*if \(ASC_win_fire\(id, \(char\*\)"closing", true\)\) as_window_close\(id\);/.test(c));

  // The per-frame poll: all windows, once per application frame, from one snapshot.
  check('every open window is polled once per application frame (not just the clock window)',
    /for \(i = 0; i < ASC_MAX_WINDOWS; i\+\+\) ASC_win_poll\(i\);/.test(c));
  check('the poll bails out of a closed or stage-less window',
    /static void ASC_win_poll\(int id\) \{\n  ASCWin\* w = ASC_w\(id\);\n  if \(w == NULL \|\| w->closed \|\| w->stage == NULL\) return;/.test(c));
  check('both bounds events take their before from the FRAME-START snapshot',
    /int fx = w->snap_x, fy = w->snap_y, fw = w->snap_w, fh = w->snap_h;/.test(c)
    && (c.match(/Rectangle\* before = Rectangle_new\(\(double\)fx, \(double\)fy, \(double\)fw, \(double\)fh\);/g) || []).length === 2);
  // The frame-boundary order is deactivate, then the geometry/state batch, then activate.
  // Since 阶段三百五十三 the middle of that batch lives in ASC_win_settle (so the poll can
  // hold it until the button comes up); its own internal order -- resizing, resize,
  // displayStateChange, moving, move -- is pinned by unit: platform/WindowSystemLimitsAndGestures.
  check('...and the dispatch order is deactivate, the settled batch, activate',
    (() => {
      const at = (needle: string): number => c.indexOf(needle);
      const ds = at('ASC_win_fire(id, (char*)"deactivate", false);');
      const settleCall = at('ASC_win_settle(id, fx, fy, fw, fh, x, y, cw, ch, gesture, ds);');
      const ac = at('ASC_win_fire(id, (char*)"activate", false);');
      return ds > 0 && settleCall > ds && ac > settleCall;
    })());
  // The cancelable argument is a parameter as of 阶段三百五十三: MOVING/RESIZING must be
  // cancellable (preventDefault puts the frame back) while MOVE/RESIZE must not, so the
  // flag travels with the call instead of being hardcoded false here.
  check('the two carrying events are AIR\'s own classes, not a bare Event',
    /NativeWindowBoundsEvent_new\(\(char\*\)type, false, cancelable, before, after\)/.test(c)
    && /NativeWindowDisplayStateEvent_new\(\(char\*\)"displayStateChange", false, false, before, after\)/.test(c));
  check('a minimize is reported as DEACTIVATE before the display-state change',
    /if \(ds == 1 && w->snap_ds != 1 && w->snap_active\) \{ w->snap_active = 0; ASC_win_fire\(id, \(char\*\)"deactivate", false\); \}/.test(c));
  check('ACTIVATE is the raw 0->1 focus transition (a stale flag cannot undo the inferred deactivate)',
    /if \(!w->snap_raw_active && active\) \{\n    w->snap_active = 1;\n    ASC_win_fire\(id, \(char\*\)"activate", false\);/.test(c));
  check('the display-state string is rewritten through the write barrier',
    /ASCWin_displayState_set|as_win_set_display_state/.test(c) || /gc_write_barrier_value/.test(c));

  // minSize/maxSize getters/setters: the getter allocates (adl: `w.minSize === w.minSize`
  // is false) and the setter clamps against the floor and the current opposite limit.
  check('the minSize getter allocates a fresh Point (adl: identity is false)',
    /static Point\* NativeWindow_get_minSize\(void\* _this\)/.test(c)
    && /Point_new\(/.test(c));
  check('the minSize setter clamps to [platform floor, current maxSize]',
    /as_window_limits_floor\(&fw, &fh\);/.test(c)
    && /as_window_get_limits\(/.test(c)
    && /as_window_set_limits\(/.test(c));
  check('listOwnedWindows walks the live window table and filters by owner',
    /static as_vector_NativeWindow\* as_win_owned_windows\(int id\) \{/.test(c)
    && /as_vector_NativeWindow\* a = as_vector_NativeWindow_new\(\);/.test(c)
    && /if \(w->owner != me->window\) continue;/.test(c));

  // The AS3-facing seam: real backend, headless fallback, and the web stub -- all
  // three have to exist or the backend-less builds stop linking.
  check('the runtime declares the new glue externs',
    /sk_window_get_limits\(int id, int\* mnw/.test(preamble)
    && /sk_window_start_resize\(int id, const char\* edge\)/.test(preamble));
  check('...and the headless branch stubs the whole set (link cleanliness)',
    /static inline void as_window_limits_default\(int\* mnw, int\* mnh, int\* mxw, int\* mxh\) \{\n\s*if \(mnw\) \*mnw = 0;/.test(preamble)
    && /static inline int as_window_start_resize\(int id, const char\* edge\) \{ \(void\)id; \(void\)edge; return 0; \}/.test(preamble));
  check('the web glue stubs the same set so the same C links there',
    ['sk_window_get_limits', 'sk_window_set_limits', 'sk_window_limits_floor',
     'sk_window_limits_default', 'sk_window_start_move', 'sk_window_start_resize',
     'sk_window_take_close_request'].every((f) => new RegExp(`\\n(?:void|int) ${f}\\(`).test(glueWeb)));
  check('...including the one the web glue had been missing all along (get_borders)',
    /void sk_window_get_borders\(int id, int\* top/.test(glueWeb));

  // The platform facts the static fields answer with come from the same place the
  // rest of the class does, not from a bare `false` literal.
  check('supportsMenu/supportsNotification are platform macros, not literals',
    /#define ASC_NW_SUPPORTS_MENU true/.test(preamble)
    && /ASC_NW_SUPPORTS_MENU false/.test(preamble));

  // The example that exercises all of this is windowed (it never returns on its own
  // until nativeApplication.exit()), so it cannot be part of the run suite -- but it
  // must still be the file the pins above are read from, and it must compile.
  check('the example compiles and carries its measured expectations',
    c.includes('NativeWindow_listOwnedWindows')
    && /RESIZE\(100,100 300x200->200,200 500x400\) \| MOVE\(100,100 300x200->200,200 500x400\)/.test(exSrc));

  console.log(`     [win-limits] ${ok} check(s) passed`);
  return bad;
}

registerGroup('unit: platform/WindowLimitsAndEvents', checkNativeWindowLimitsAndEvents);

// ---- NativeWindow.systemMinSize/systemMaxSize + the INTERACTIVE moving/resizing
// ---- pair (阶段三百五十三) ----
// Three measured facts drive these pins, and each one had a way of looking right while
// being wrong:
//
//  (1) systemMinSize/systemMaxSize are STATIC, read-only members of the CLASS --
//      `NativeWindow.systemMinSize` (temp/nwsys/README.md: an instance access is an
//      mxmlc "possibly undefined" warning and a runtime #1069, and assigning is
//      "property is read-only"). They answer the WINDOW MANAGER's tracking limits,
//      which is a different quantity from minSize/maxSize and from the content floor:
//      macOS answers (2,2) while `minSize = (0,0)` reads back (2,32).
//  (2) MOVING/RESIZING belong to INTERACTIVE gestures only, they are cancelable, and
//      they are dispatched immediately BEFORE the MOVE/RESIZE they describe, both
//      carrying the same before/after pair (adl: resizing t, resize t+1ms). Preventing
//      one puts the geometry back and suppresses the plain event.
//  (3) "Interactive" is decided by ACCOUNTING, not by the pointer: every geometry
//      write this runtime makes on the app's behalf is counted, so an uncounted change
//      is the user's. A macOS live resize can run from press to release without the
//      app ever seeing a frame with the button down (measured), which is why sampling
//      the button is not enough.
function checkNativeWindowSystemLimitsAndGestures(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [win-gesture] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [win-gesture] ${label}`); }
  };

  const glueWin = readFileSync(join(root, 'vendor', 'window_glue.cc'), 'utf8').replace(/\r\n/g, '\n');
  const glueWeb = readFileSync(join(root, 'vendor', 'web_glue.cc'), 'utf8').replace(/\r\n/g, '\n');
  const exSrc = readFileSync(join(dir, 'native-window.as'), 'utf8');
  const c = generateC(parse(exSrc)).c;
  const preamble = RUNTIME_PREAMBLE;

  // (1) Static members: one accessor pair keyed on the CALL, never on the instance.
  check('systemMinSize/systemMaxSize are static getters, not instance properties',
    /static Point\* NativeWindow_get_systemMinSize_static\(void\* _this\) \{\n  \(void\)_this;/.test(c)
    && /static Point\* NativeWindow_get_systemMaxSize_static\(void\* _this\) \{\n  \(void\)_this;/.test(c)
    // the instance-shaped names must NOT exist, or an instance access would resolve
    // to them instead of failing the way adl does
    && !/NativeWindow_get_systemMinSize\(void\* _this\)/.test(c)
    && !/NativeWindow_get_systemMaxSize\(void\* _this\)/.test(c));
  check('...and each read allocates a fresh Point (adl: identity is false)',
    /static Point\* NativeWindow_get_systemMinSize_static[\s\S]{0,260}?return Point_new\(\(double\)mnw, \(double\)mnh\);/.test(c)
    && /static Point\* NativeWindow_get_systemMaxSize_static[\s\S]{0,260}?return Point_new\(\(double\)mxw, \(double\)mxh\);/.test(c));
  // The numbers are the OS's tracking limits, so Windows ASKS the OS and macOS uses the
  // measured constant -- written down with the measurement next to it.
  check('the system limits come from the OS (SM_CXMINTRACK on Windows, measured on macOS)',
    /void sk_window_system_limits\(int\* mnw[\s\S]{0,420}?GetSystemMetrics\(SM_CXMINTRACK\)/.test(glueWin)
    && /#else\n  if \(mnw\) \*mnw = 2;\n  if \(mnh\) \*mnh = 2;\n#endif/.test(glueWin)
    && /Measured on adl 51\.4\.1 \/ macOS 14: \(2,2\)/.test(glueWin));

  // (2a) The interactive pair is dispatched from the settle, in AIR's order, immediately
  // before the event it qualifies, and with the SAME rectangles.
  const settleAt = c.indexOf('static void ASC_win_settle(int id,');
  check('one helper settles the whole frame-boundary batch', settleAt > 0);
  check('resizing comes before resize, and moving before move, off one before/after pair',
    (() => {
      const sz = c.indexOf('(char*)"resizing"', settleAt);
      const sr = c.indexOf('(char*)"resize"', settleAt);
      const ds = c.indexOf('ASC_win_fire_ds(id, before, after);', settleAt);
      const mv1 = c.indexOf('(char*)"moving"', settleAt);
      const mv2 = c.indexOf('(char*)"move"', settleAt);
      return sz > settleAt && sz < sr && sr < ds && ds < mv1 && mv1 < mv2;
    })());
  check('resizing/moving are cancelable, resize/move are not',
    /ASC_win_fire_bounds\(id, \(char\*\)"resizing", rb, ra, true\)/.test(c)
    && /ASC_win_fire_bounds\(id, \(char\*\)"moving", mb, ma, true\)/.test(c)
    && /ASC_win_fire_bounds\(id, \(char\*\)"resize", before, after, false\)/.test(c)
    && /ASC_win_fire_bounds\(id, \(char\*\)"move", before, after, false\)/.test(c));
  check('a prevented resizing puts the geometry back and stops right there',
    /if \(!ASC_win_fire_bounds\(id, \(char\*\)"resizing", rb, ra, true\)\) \{ ASC_win_revert\(id, fx, fy, fw, fh\); return; \}/.test(c)
    && /if \(!ASC_win_fire_bounds\(id, \(char\*\)"moving", mb, ma, true\)\) \{ ASC_win_revert\(id, fx, fy, cw, ch\); return; \}/.test(c));
  check('the revert writes the frame back and re-reads what the platform really applied',
    /static void ASC_win_revert\(int id, int rx, int ry, int rw, int rh\) \{\n  ASCWin\* w = ASC_w\(id\);\n  if \(w == NULL\) return;\n  as_window_set_bounds\(id, rx, ry, rw, rh\);\n  int gx = 0, gy = 0, gw = 0, gh = 0;\n  as_window_get_bounds\(id, &gx, &gy, &gw, &gh\);\n  w->snap_x = gx;/.test(c));

  // (2b) MOVING has exactly one source -- startMove() -- because a title-bar drag is not
  // a MOVING in AIR (measured: no moving, one move at the release).
  check('MOVING comes only from the glue latch of startMove(), never from a frame drag',
    /else gesture \|= \(sg == 1\) \? 1 : 2;/.test(c)
    && !/gesture \|= 1;/.test(c));

  // (2c) Whoever asked for the change is accounted for, or "interactive" means nothing.
  check('every app-caused geometry write is counted, and a counted one is not a gesture',
    /if \(w->prog_writes > 0\) w->prog_writes--;/.test(c)
    && (c.match(/w->prog_writes\+\+;/g) || []).length >= 7
    // the two ATOMIC rectangles (bounds= and resizeToScreen) and the four state/limit
    // writes that move the frame as a side effect
    && /double nw = value->x, nh = value->y;[\s\S]{0,600}?w->prog_writes\+\+;\n  as_window_set_limits\(id/.test(c)
    // resizeToScreen counts too (its own lookup, AFTER the write -- safe because the only
    // observer, ASC_win_poll, runs once per frame, never from as_window_set_bounds).
    && /as_window_set_bounds\(id, ux, uy, uw, uh\);\n  \{ ASCWin\* rw = ASC_w\(id\); if \(rw != NULL\) rw->prog_writes\+\+; \}/.test(c)
    // displayState: ONE count, immediately before the FIRST branch, and every target that
    // branch can reach is still dispatched. The 2026-11-26 fullScreen refactor moved the
    // whole dispatch into ASC_apply_display_state and put the fullScreen arm first, which
    // is why the old shape (count, then minimized) stopped matching -- the invariant is
    // intact and now covers five targets instead of three.
    && /w->prog_writes\+\+;\n  if \(strcmp\(value, "fullScreen"\) == 0 \|\| strcmp\(value, "fullScreenInteractive"\) == 0\) \{/.test(c)
    && /if \(strcmp\(value, "minimized"\) == 0\) as_window_minimize\(id\);\n    else if \(strcmp\(value, "maximized"\) == 0\) as_window_maximize\(id\);\n    else as_window_restore\(id\);/.test(c));
  check('a change with no count left is the user\'s, and only the button keeps it pending',
    /else gesture \|= \(sg == 1\) \? 1 : 2;\n  \} else if \(w->prog_writes > 0\) \{/.test(c)
    && /if \(gesture == 0 \|\| !bdown\) \{\n    ASC_win_settle\(/.test(c));
  check('the glue answers which drag is latched, and whether the button is down',
    /int sk_window_gesture\(int id\) \{[\s\S]{0,140}?return c->sys_drag;/.test(glueWin)
    && /int sk_window_pointer_down\(void\) \{\n  return \(SDL_GetGlobalMouseState\(NULL, NULL\) & SDL_BUTTON_LMASK\) \? 1 : 0;/.test(glueWin));

  // (3) The three-way seam: real backend, headless fallback, web stub.
  check('the runtime declares the three new glue externs',
    /extern void sk_window_system_limits\(int\* mnw/.test(preamble)
    && /extern int sk_window_gesture\(int id\);/.test(preamble)
    && /extern int sk_window_pointer_down\(void\);/.test(preamble));
  check('...and the headless branch stubs them (link cleanliness)',
    /static inline void as_window_system_limits\(int\* mnw, int\* mnh, int\* mxw, int\* mxh\) \{\n    if \(mnw\) \*mnw = 0;/.test(preamble)
    && /static inline int as_window_gesture\(int id\) \{ \(void\)id; return 0; \}/.test(preamble)
    && /static inline int as_window_pointer_down\(void\) \{ return 0; \}/.test(preamble));
  check('the web glue stubs the same three',
    ['sk_window_system_limits', 'sk_window_gesture', 'sk_window_pointer_down']
      .every((f) => new RegExp(`\\n(?:void|int) ${f}\\(`).test(glueWeb)));

  // (4) The Retina gate this work uncovered: a window WITHOUT ALLOW_HIGHDPI renders at
  // 1x, so dividing its logical size by the NSWindow backing scale halved every size on
  // a Retina host (a 400x300 standard-resolution window answered 200x166, and the stage
  // was half the window). Both the getter and the resize report have to be gated.
  check('the logical size is only re-derived when the window is actually high-dpi',
    /int highdpi = \(SDL_GetWindowFlags\(c->win\) & SDL_WINDOW_ALLOW_HIGHDPI\) \? 1 : 0;\n  if \(highdpi && pw > 0 && ph > 0\) \(void\)sk_window_device_scale/.test(glueWin)
    && /if \(bs > 0\.0 && \(SDL_GetWindowFlags\(win\) & SDL_WINDOW_ALLOW_HIGHDPI\)\) \{/.test(glueWin));

  // (5) The example is where the measured expectations live, and it is windowed (it never
  // returns until nativeApplication.exit()), so it is not part of the run suite.
  check('the example carries the measured static values and the "no moving for a write" pin',
    /eq\("NativeWindow\.systemMinSize \(static\)"/.test(exSrc)
    && /systemMinSize is unaffected by a minSize write/.test(exSrc)
    && /RESIZING\(\" \+ rr\(e\.beforeBounds\)/.test(exSrc)
    && c.includes('NativeWindow_get_systemMinSize_static(NULL)'));

  console.log(`     [win-gesture] ${ok} check(s) passed`);
  return bad;
}

registerGroup('unit: platform/WindowSystemLimitsAndGestures', checkNativeWindowSystemLimitsAndGestures);

// ---- the app's OWN initial window: the descriptor describes THAT window only ----
//
// 阶段二百零五. AIR's `<initialWindow>` is the FIRST window's description, not a
// build-wide policy, and the two halves have to be held apart in code:
//
//   * `stage.nativeWindow` under a strict descriptor reads back false/false/false with
//     minSize (300,500) / maxSize (800,900) and bounds 50,60,366,630 (measured on adl
//     51.4.1, temp/nwwin/out-w-strict.txt), while a plain `new NativeWindow(new
//     NativeWindowInitOptions())` in the SAME process still answers
//     resizable/maximizable/minimizable all true with minSize (136,39) -- nothing from
//     the descriptor reaches it;
//   * our build had folded the descriptor into ONE build-wide define
//     (`ASC_WINDOW_FIXED`), which `sk_open_window` consulted for every window, so every
//     program-made window came out fixed too -- and SDL's win32 backend then refused to
//     maximize them (WIN_MaximizeWindow is gated on SDL_WINDOW_RESIZABLE), which is why
//     a Windows build silently ignored `maximize()` where macOS worked.
//
// So the descriptor now travels as per-window create-time values (plus defines for the
// two translation units that have to agree about the FIRST window), and the pins below
// check both directions: what reaches the main window, and what may NOT read those
// defines. Two traps recorded here because neither is visible from the platform this
// kit was written on (Windows): the Metal show path is compiled only on macOS
// (`#ifdef ASC_RENDER_METAL`), so a stale `sk_open_window` call site there is a CI-only
// failure -- hence the call-site arity audit; and a `static` forward declaration of
// `sk_window_set_limits` silently internalises its definition, which nothing but a real
// link reports.
function checkInitialWindowStyle(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [init-win] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [init-win] ${label}`); }
  };

  const glueWin = readFileSync(join(root, 'vendor', 'window_glue.cc'), 'utf8').replace(/\r\n/g, '\n');
  const glueWeb = readFileSync(join(root, 'vendor', 'web_glue.cc'), 'utf8').replace(/\r\n/g, '\n');
  const preamble = RUNTIME_PREAMBLE;
  const c = generateC(parse(readFileSync(join(dir, 'native-window.as'), 'utf8'))).c;

  // The descriptors are inlined (a `temp/` fixture would not exist on CI).
  const strict = parseAirApp(
    '<application xmlns="http://ns.adobe.com/air/application/51.3"><id>t</id>' +
    '<versionNumber>1.0</versionNumber><filename>t</filename><initialWindow>' +
    '<content>t.swf</content><visible>true</visible><systemChrome>standard</systemChrome>' +
    '<transparent>false</transparent><maximizable>false</maximizable><minimizable>false</minimizable>' +
    '<resizable>false</resizable><x>50</x><y>60</y><width>366</width><height>630</height>' +
    '<minSize>300 500</minSize><maxSize>800 900</maxSize></initialWindow></application>').style;
  // ...and the same descriptor with every optional element left out, which is the
  // shape the host app's application.xml has: <x>/<y>/<minSize>/<maxSize> absent must
  // mean "undefined", not "null that the helper trips over" (that crash shipped: the
  // helper guarded on `undefined` while childText answers null, so a descriptor without
  // <x> took the whole --air-app build down with a TypeError).
  const plain = parseAirApp(
    '<application xmlns="http://ns.adobe.com/air/application/51.3"><id>t</id>' +
    '<versionNumber>1.0</versionNumber><filename>t</filename><initialWindow>' +
    '<content>t.swf</content><visible>true</visible>' +
    '<width>300</width><height>200</height></initialWindow></application>').style;

  check('the descriptor names all three style flags',
    strict.maximizable === false && strict.minimizable === false);
  check('a descriptor that omits them keeps AIR\'s defaults',
    plain.maximizable === true && plain.minimizable === true && plain.systemChrome === 'standard');
  check('an absent optional element is undefined, not a null the helper trips over',
    plain.x === undefined && plain.y === undefined && plain.minSize === undefined && plain.maxSize === undefined);
  check('<x>/<y> are xs:int and reach the style (a negative coordinate is legal)',
    strict.x === 50 && strict.y === 60
    && parseAirApp('<?xml version="1.0"?><application xmlns="http://ns.adobe.com/air/application/51.3">' +
      '<id>t</id><versionNumber>1.0</versionNumber><filename>t</filename><initialWindow>' +
      '<content>t.swf</content><visible>true</visible><x>-10</x><y>0</y><width>300</width>' +
      '<height>200</height></initialWindow></application>').style.x === -10);
  check('<minSize>/<maxSize> are the BoundsSizeType pairs, both axes required',
    strict.minSize!.w === 300 && strict.minSize!.h === 500
    && strict.maxSize!.w === 800 && strict.maxSize!.h === 900);
  // <transparent>: AIR's own descriptor key. Measured on adl 51.4.1 (temp/transprobe/):
  // with it on, the window image is alpha 0 wherever the display list painted nothing,
  // while stage.color still answers 0xFFFFFFFF — the stage background is not filled.
  check('<transparent> reaches the style, and an absent one defaults to false',
    strict.transparent === false && plain.transparent === false
    && parseAirApp('<?xml version="1.0"?><application xmlns="http://ns.adobe.com/air/application/51.3">' +
      '<id>t</id><versionNumber>1.0</versionNumber><filename>t</filename><initialWindow>' +
      '<content>t.swf</content><visible>true</visible><transparent>true</transparent>' +
      '<width>300</width><height>200</height></initialWindow></application>').style.transparent === true);
  check('a <minSize> that is not two integers is an error, not a silent default',
    (() => {
      try {
        parseAirApp('<?xml version="1.0"?><application xmlns="http://ns.adobe.com/air/application/51.3">' +
          '<id>t</id><versionNumber>1.0</versionNumber><filename>t</filename><initialWindow>' +
          '<content>t.swf</content><visible>true</visible><minSize>300</minSize>' +
          '<width>300</width><height>200</height></initialWindow></application>');
        return false;
      } catch (e) { return /two unsigned integers/.test((e as Error).message); }
    })());

  // The descriptor -> build defines half. Both translation units need the values: the
  // glue puts them on the real window, the generated C mirrors them for the getters.
  const man = (st: unknown): Record<string, unknown> => airManifest('vendor', true, true, true, false, 'auto',
    false, true, [], [], [], [], true, false, '64', [], st as never) as Record<string, unknown>;
  check('airManifest carries the descriptor into the build defines',
    (() => {
      const d = man(strict)['defines'] as string[];
      return ['ASC_WINDOW_NOT_MAXIMIZABLE=1', 'ASC_WINDOW_NOT_MINIMIZABLE=1', 'ASC_WIN_X=50', 'ASC_WIN_Y=60',
        'ASC_WIN_MIN_W=300', 'ASC_WIN_MIN_H=500', 'ASC_WIN_MAX_W=800', 'ASC_WIN_MAX_H=900'].every((x) => d.includes(x));
    })());
  check('...while a default descriptor invents none of them (the windows are not fixed)',
    (() => {
      const d = man(plain)['defines'] as string[];
      return !d.some((x) => /^ASC_WIN_|^ASC_WINDOW_NOT/.test(x));
    })());
  // <transparent> is the one style flag whose meaning does not live only in the glue:
  // the compose step has to clear to alpha 0 as well, or an opaque black clear would
  // paint every unpainted pixel (measured: adl leaves them at alpha 0).
  check('a transparent descriptor becomes ASC_WINDOW_TRANSPARENT=1',
    (() => {
      const on = man({ maximizable: true, minimizable: true, systemChrome: 'none', transparent: true })['defines'] as string[];
      const off = man(plain)['defines'] as string[];
      return on.includes('ASC_WINDOW_TRANSPARENT=1') && !off.includes('ASC_WINDOW_TRANSPARENT=1');
    })());

  // The descriptor's <width>/<height> is the initial window's OUTER frame (AIR), so
  // Stage_showWindow shrinks it to the client area before the surface is built.
  check('an initial-window descriptor becomes ASC_WINDOW_FRAME_SIZE=1',
    (man(strict)['defines'] as string[]).includes('ASC_WINDOW_FRAME_SIZE=1'));
  check('Stage_showWindow shrinks the descriptor frame to the client area under ASC_WINDOW_FRAME_SIZE',
    /#ifdef ASC_WINDOW_FRAME_SIZE\n\s*#ifndef ASC_WINDOW_NOCHROME/.test(c)
    && /sk_frame_insets_new_window\(1, &ift, &ifl, &ifb, &ifr\);/.test(c)
    && /width -= ifl \+ ifr; height -= ift \+ ifb;/.test(c));
  check('sk_frame_insets_new_window measures borders with the same backing-scale normalisation as sk_measure_borders',
    /void sk_frame_insets_new_window\(int decorated, int\* t, int\* l, int\* b, int\* r\)/.test(glueWin)
    && /sk_window_backing_scale\(tmp\)/.test(glueWin));

  // The glue half: one place applies AIR's frame style, read off the real window.
  check('the three SK_MAIN_ macros come from the three defines',
    /#ifdef ASC_WINDOW_FIXED\n#define SK_MAIN_RESIZABLE 0\n#else\n#define SK_MAIN_RESIZABLE 1\n#endif/.test(glueWin)
    && /#ifdef ASC_WINDOW_NOT_MAXIMIZABLE\n#define SK_MAIN_MAXIMIZABLE 0/.test(glueWin)
    && /#ifdef ASC_WINDOW_NOT_MINIMIZABLE\n#define SK_MAIN_MINIMIZABLE 0/.test(glueWin));
  check('resizable is a per-window create-time value, not the build-wide define',
    /if \(resizable\) winFlags \|= SDL_WINDOW_RESIZABLE;/.test(glueWin)
    && !/#ifndef ASC_WINDOW_FIXED[\s\S]{0,80}winFlags \|= SDL_WINDOW_RESIZABLE;/.test(glueWin));
  check('sk_win_apply_style is AIR\'s measured mapping (MAXIMIZEBOX decides the maximized rect)',
    /if \(c->resizable\) want \|= WS_THICKFRAME;\n  if \(c->maximizable\) want \|= WS_MAXIMIZEBOX;\n  if \(c->minimizable\) want \|= WS_MINIMIZEBOX;/.test(glueWin)
    && /SWP_NOMOVE \| SWP_NOSIZE \| SWP_NOZORDER \| SWP_NOACTIVATE \| SWP_FRAMECHANGED/.test(glueWin)
    && /if \(!c->decorated\) return;/.test(glueWin));
  check('...and it is a Windows-only override (every other platform keeps the bare call)',
    /static void sk_win_apply_style\(WinCtx\* c\) \{\n#ifdef _WIN32\n/.test(glueWin)
    && /#else\n  \(void\)c;\n#endif\n\}/.test(glueWin));
  // Transparency. SDL2 has no SDL_WINDOW_TRANSPARENT (that flag is SDL3's), so the
  // platform layer owns it; and the flag must reach BOTH halves — the NSWindow (else
  // the compositor still treats the client rect as filled) and the compose step (else
  // SDL's default opaque-black clear paints the transparent area black).
  check('transparency is applied to the native window, not just latched in AS3',
    /static void sk_window_apply_transparent\(SDL_Window\* win, int on\)/.test(glueWin)
    && /sel_registerName\("setOpaque:"\)/.test(glueWin)
    && /void sk_window_set_transparent\(int id, int on\) \{/.test(glueWin)
    && /#ifdef ASC_WINDOW_TRANSPARENT\n  if \(is_main\) transparent = 1;\n#endif/.test(glueWin));
  check('the transparent flag reaches the present step (an opaque clear would paint black)',
    /static void present_frame\(WinCtx\* c, void\* pixels, int w, int h, int rowBytes\)/.test(glueWin)
    && /if \(transparent\) SDL_SetRenderDrawColor\(ren, 0, 0, 0, 0\);/.test(glueWin)
    && (glueWin.match(/present_frame\(c, c->pixels, c->pw, c->ph, c->rowBytes\)/g) ?? []).length === 2);
  // A transparent window does not go through SDL's renderer at all. Measured on a real
  // machine: SDL's backing store is opaque and a bare 14-line SDL program reproduces it
  // on both the Metal and the OpenGL renderer (temp/transprobe/FINDINGS.md,
  // temp/sdltrans.cc), so the frame goes to a CALayer instead (temp/sdl_layer.cc).
  check('a transparent frame is presented through a CALayer, never SDL_RenderPresent',
    /if \(c->transparent\) \{ sk_mac_present_layer\(c, pixels, w, h, rowBytes\); return; \}/.test(glueWin)
    && /static void sk_mac_present_layer\(WinCtx\* c, void\* pixels, int w, int h, int rowBytes\);/.test(glueWin));
  // ---- Windows transparent window: a layered window composited by UpdateLayeredWindow ----
  // SDL's Windows renderer backs an OPAQUE swapchain, so alpha-0 pixels would show black
  // instead of letting the desktop through (measured vs adl 51.4.1, temp/reviewwin: adl's
  // unpainted area shows the desktop, ours showed black before this path). Like macOS,
  // a transparent Windows frame bypasses SDL's renderer entirely -- here to a 32-bit
  // premultiplied-BGRA DIB section handed to UpdateLayeredWindow (ULW_ALPHA).
  check('a transparent Windows frame is presented through UpdateLayeredWindow, never SDL_RenderPresent',
    /if \(c->transparent\) \{ sk_win_present_layered\(c, pixels, w, h, rowBytes\); return; \}/.test(glueWin)
    && /static void sk_win_present_layered\(WinCtx\* c, void\* pixels, int w, int h, int rowBytes\);/.test(glueWin)
    && /static void sk_win_present_layered\(WinCtx\* c, void\* pixels, int w, int h, int rowBytes\) \{/.test(glueWin));
  // The extended style is what lets ULW own the window's visual; toggling it off restores
  // an ordinary opaque window. Without WS_EX_LAYERED the window stays an opaque swapchain.
  check('the Windows native window becomes layered (WS_EX_LAYERED) when transparent, and back when not',
    /#elif defined\(_WIN32\)/.test(glueWin)
    && /LONG ex = GetWindowLongPtrA\(hwnd, GWL_EXSTYLE\);/.test(glueWin)
    && /LONG want = on \? \(ex \| WS_EX_LAYERED\) : \(ex & ~\(LONG\)WS_EX_LAYERED\);/.test(glueWin)
    && /if \(want != ex\) SetWindowLongPtrA\(hwnd, GWL_EXSTYLE, want\);/.test(glueWin));
  // The Skia surface is MakeN32Premul and Windows N32 is BGRA, so its pixels are ALREADY
  // the premultiplied BGRA layout ULW wants: a straight row copy, NOT a per-pixel
  // premultiply (a second premultiply would darken every semi-transparent pixel).
  check('the DIB is 32-bit top-down BGRA and the premultiplied frame is copied row-wise (no re-premultiply)',
    /bmi\.bmiHeader\.biBitCount = 32;/.test(glueWin)
    && /bmi\.bmiHeader\.biHeight = -h;/.test(glueWin)
    && /CreateDIBSection\(screen, &bmi, DIB_RGB_COLORS, &bits, NULL, 0\)/.test(glueWin)
    && /memcpy\(dst \+ \(size_t\)y \* dstRow, src \+ \(size_t\)y \* rowBytes, \(size_t\)dstRow\);/.test(glueWin));
  // AC_SRC_ALPHA tells the compositor the source carries per-pixel premultiplied alpha;
  // ULW_ALPHA (not ULW_COLORKEY) is what blends it over the desktop. The window's screen
  // position is read each frame so a moved window keeps compositing at the right place.
  check('ULW composites with per-pixel alpha (AC_SRC_ALPHA + ULW_ALPHA) at the live window position',
    /blend\.AlphaFormat = AC_SRC_ALPHA;/.test(glueWin)
    && /GetWindowRect\(hwnd, &rc\);/.test(glueWin)
    && /UpdateLayeredWindow\(hwnd, screen, &ptDst, &size, \(HDC\)c->layered_dc, &ptSrc, 0, &blend, ULW_ALPHA\);/.test(glueWin));
  // No D3D swapchain is created on the layered window: the renderer is skipped entirely
  // for a transparent Windows window (present_frame routes straight to ULW).
  check('a transparent Windows window skips SDL renderer creation (no opaque swapchain on the layered window)',
    /static int sk_attach_cpu\(WinCtx\* c\) \{\n#if defined\(_WIN32\)/.test(glueWin)
    && /if \(c->transparent\) \{ c->ren = NULL; c->tex = NULL; return 1; \}/.test(glueWin));
  // The DIB + DC are freed before the ctx memset on teardown (a layered window can be
  // closed and reopened by the program, so this is not just process-lifetime cleanup).
  check('the layered DIB and DC are released on window teardown',
    /if \(c->layered_dc != NULL\) \{ DeleteDC\(\(HDC\)c->layered_dc\); c->layered_dc = NULL; \}/.test(glueWin)
    && /if \(c->layered_bmp != NULL\) \{ DeleteObject\(\(HBITMAP\)c->layered_bmp\); c->layered_bmp = NULL; \}/.test(glueWin));
  // Linux still has no layered path: it must REPORT once, never hand back a silent opaque
  // window that ignores the flag (AGENTS.md §2.5). The Windows branch is #elif, so the
  // report-once #else survives for every other non-Apple backend.
  check('a backend with no transparent implementation still reports once (never a silent opaque window)',
    /fprintf\(stderr, "window_glue: transparent windows are not implemented on this backend\\n"\);/.test(glueWin));
  // Layer-HOSTING (setLayer:) is the load-bearing bit: with a plain wantsLayer SDLView
  // keeps filling its backing store with opaque black every display pass.
  check('the content view is made layer-hosting so SDLView stops painting its opaque store',
    /SK_SET_BOOL\(view, "setWantsLayer:", 1\);/.test(glueWin)
    && /SK_SET_OBJ\(view, "setLayer:", container\);/.test(glueWin)
    && /if \(sv != NULL\) SK_SET_BOOL\(sv, "setHidden:", 1\);/.test(glueWin));
  // The surface's own channel order is R,G,B,A bytes on macOS Skia (see the masks in
  // sk_window_show), i.e. "alpha last" in RGB space -- NOT the BGRA-first layout that
  // looks like the same thing. Getting it wrong swaps red and blue.
  check('the frame is handed over as a premultiplied CGImage in the surface\'s own order',
    /kCGImageAlphaPremultipliedLast \| kCGBitmapByteOrderDefault/.test(glueWin)
    && /SK_SET_OBJ\(hl, "setContents:", \(void\*\)img\);/.test(glueWin)
    && /CGDataProviderCreateWithData\(NULL, copy, bytes, sk_cg_provider_release\)/.test(glueWin));
  check('ASC_WINDOW_VIBRANT puts an NSVisualEffectView under the frame (the 毛玻璃 divergence)',
    /#if defined\(ASC_WINDOW_VIBRANT\)\n#define SK_VIBRANT 1\n#else\n#define SK_VIBRANT 0\n#endif/.test(glueWin)
    && /SK_ALLOC\("NSVisualEffectView"\)/.test(glueWin)
    && /SK_SET_INT\(eff, "setMaterial:", 6\);/.test(glueWin)
    && /SK_SET_INT\(eff, "setBlendingMode:", 0\);/.test(glueWin)
    && /SK_SET_INT\(eff, "setState:", 1\);/.test(glueWin));
  check('the optional popover arrow inset shortens only the vibrant backdrop, at its top',
    /#if defined\(ASC_WINDOW_VIBRANT_TOP_INSET\)\n#define SK_VIBRANT_TOP_INSET \(\(double\)ASC_WINDOW_VIBRANT_TOP_INSET\)\n#else\n#define SK_VIBRANT_TOP_INSET 0\.0\n#endif/.test(glueWin)
    && /sk_nsrect effBounds = bounds;\n    effBounds\.h -= SK_VIBRANT_TOP_INSET;/.test(glueWin)
    && /sel_registerName\("initWithFrame:"\), effBounds\);/.test(glueWin)
    // Cocoa is bottom-left: lowering the height at origin 0 removes a TOP strip.
    && !/effBounds\.y\s*[+\-]=/.test(glueWin));
  // A selector literal without its trailing colon is an unrecognised-selector CRASH at
  // run time (-[SDLView setWantsLayer]), and it compiled cleanly twice while this block
  // was written -- the macros cannot catch it.
  check('every SK_SET_* selector literal carries its trailing colon',
    !/SK_SET_(?:BOOL|INT|DBL|OBJ)\([^,\n]+,\s*"set[A-Za-z]+"/.test(glueWin));
  check('a program-made window hands its own flag to the platform layer',
    c.includes('if (w->transparent) as_window_set_transparent(id, 1);'));
  check('the compose step clears to alpha 0 for a transparent window, not to the stage colour',
    c.includes('if (w->transparent) as_skia_canvas_clear_transparent(canvas);')
    && c.includes('else as_skia_canvas_clear(canvas, st->stage_color);'));

  check('sk_window_set_limits is declared NON-static (a static decl internalises the definition)',
    /\nvoid sk_window_set_limits\(int id, int mnw, int mnh, int mxw, int mxh\);\n/.test(glueWin)
    && !/\nstatic void sk_window_set_limits\(int id, int mnw, int mnh, int mxw, int mxh\);\n/.test(glueWin));
  // The Metal show path only exists on macOS, so this audit is what stands in for
  // compiling it here: the definition plus four call sites, of which the three main
  // paths must pass the macros and the `new NativeWindow()` path its own values.
  check('every sk_open_window call site passes the three flags (the macOS-only path included)',
    (() => {
      const callArgs = (src: string, name: string): string[][] => {
        const out: string[][] = [];
        let i = src.indexOf(name + '(');
        while (i >= 0) {
          let depth = 0, j = i + name.length, start = j + 1;
          const args: string[] = [];
          for (; j < src.length; j++) {
            const ch = src[j];
            if (ch === '(') { depth++; if (depth === 1) start = j + 1; }
            else if (ch === ')') { depth--; if (depth === 0) { args.push(src.slice(start, j).trim()); break; } }
            else if (ch === ',' && depth === 1) { args.push(src.slice(start, j).trim()); start = j + 1; }
          }
          out.push(args);
          i = src.indexOf(name + '(', j);
        }
        return out;
      };
      const calls = callArgs(glueWin, 'sk_open_window');
      if (calls.length !== 5) return false;
      const tail = (a: string[]): string =>
        a.slice(-3).map((x) => x.replace(/#[^\n]*\n/g, '').replace(/\s+/g, '')).join(',');
      const tails = calls.map(tail);
      const main3 = tails.slice(1).filter((t) => t === 'SK_MAIN_RESIZABLE,SK_MAIN_MAXIMIZABLE,SK_MAIN_MINIMIZABLE');
      const own3 = tails.slice(1).filter((t) => t === 'resizable,maximizable,minimizable');
      return tails[0] === 'intresizable,intmaximizable,intminimizable' && main3.length === 3 && own3.length === 1;
    })());
  check('the descriptor\'s limits are installed on the initial window only, clamped as the setter clamps',
    /#if defined\(ASC_WIN_MIN_W\) \|\| defined\(ASC_WIN_MAX_W\)\n  if \(is_main\) \{/.test(glueWin)
    && /if \(mnw < fw\) mnw = fw;/.test(glueWin) && /if \(mxw < mnw\) mxw = mnw;/.test(glueWin)
    && /sk_window_set_limits\(id, mnw, mnh, mxw, mxh\);/.test(glueWin));
  check('the descriptor\'s position is installed on the initial window only, in FRAME coordinates',
    /#if defined\(ASC_WIN_X\) \|\| defined\(ASC_WIN_Y\)\n  if \(is_main\) \{/.test(glueWin)
    && /px = ASC_WIN_X \+ c->b_left;/.test(glueWin) && /py = ASC_WIN_Y \+ c->b_top;/.test(glueWin));
  check('every frame->client conversion adds both borders (drag, bounds, position)',
    /SDL_SetWindowPosition\(c->win, c->sys_x \+ dx \+ c->b_left, c->sys_y \+ dy \+ c->b_top\);/.test(glueWin)
    && /SDL_SetWindowPosition\(c->win, x \+ c->b_left, y \+ c->b_top\);/.test(glueWin)
    && /SDL_GetWindowPosition\(c->win, &px, &py\);[\s\S]{0,700}if \(x\) \*x = px - c->b_left;/.test(glueWin));
  // UNIT OF THE BORDER MEASUREMENT (阶段二百八十六). SDL_GetWindowBordersSize answers
  // in PHYSICAL pixels while bounds/NativeWindow.width/globalToScreen/SDL's own
  // sizing calls are all LOGICAL points, so on a 150% display the old code took 22x56
  // px off a 614x436 DIP frame: 592x380 of client instead of AIR's 598x397, and the
  // share window's fixed 600x400 skin was cut through its bottom button bar
  // (measured: temp/shwin/metrics.log). The pin is that the division happens ONCE,
  // in sk_measure_borders, before the numbers are stored in b_* -- a per-consumer
  // conversion is what would drift, because six call sites read them.
  check('the measured frame borders are converted from physical pixels to logical points once',
    /const double bs = sk_window_backing_scale\(c->win\);\n    if \(bs > 0\.0 && bs != 1\.0\) \{\n      t = \(int\)\(\(double\)t \/ bs \+ 0\.5\);/.test(glueWin)
    && /c->b_top = t; c->b_left = l; c->b_bottom = b; c->b_right = r;\n  \}\n\}/.test(glueWin));
  check('...and no other site divides them again (the seam stays in points)',
    !/b_left \/ bs|b_top \/ bs|b_left \/ scale|b_top \/ scale/.test(glueWin));

  // The generated C half: the AS3 table mirrors the same values so the getters answer
  // what the window was built with, and the AS3 seed is applied only to slot 0.
  check('the emitted main-window mirror is seeded from the same defines',
    /static void ASC_win_seed_main\(ASCWin\* w\) \{\n  if \(w == NULL\) return;\n  #ifndef ASC_WINDOW_FIXED\n  w->resizable = 1;\n  #endif/.test(c)
    && /#ifndef ASC_WINDOW_NOT_MAXIMIZABLE\n  w->maximizable = 1;\n  #endif/.test(c)
    && /#ifndef ASC_WINDOW_NOT_MINIMIZABLE\n  w->minimizable = 1;\n  #endif/.test(c));
  check('...seeded exactly when the main slot is claimed (never for a program-made window)',
    /if \(ASC_wins\[0\]\.stage == NULL && ASC_wins\[0\]\.window == NULL\) \{\n    memset\(&ASC_wins\[0\], 0, sizeof\(ASCWin\)\);\n    ASC_win_seed_main\(&ASC_wins\[0\]\);/.test(c)
    && !/ASC_win_seed_main\(&ASC_wins\[1\]\)/.test(c));
  check('...and the seed clamps like the minSize setter so both orders converge',
    /ASC_win_limits_init\(0\);/.test(c) && /as_window_limits_floor\(&fw, &fh\);/.test(c)
    && /if \(w->max_w < w->min_w\) w->max_w = w->min_w;/.test(c));
  check('a program-made window passes its OWN flags to the glue',
    /int decorated = 1, resizable = 1, maximizable = 1, minimizable = 1;/.test(c)
    && /as_window_create\(\(int\)cw, \(int\)ch, \(char\*\)"", resizable, maximizable, minimizable, decorated,/.test(c));
  check('the runtime seam, the headless stub and the web stub all track the new arity',
    /extern int sk_window_create\(int w, int h, const char\* title, int resizable, int maximizable, int minimizable,/.test(preamble)
    && (preamble.match(/static inline int as_window_create\(int w, int h, const char\* title, int resizable, int maximizable, int minimizable,/g) || []).length === 2
    && /\(void\)resizable; \(void\)maximizable; \(void\)minimizable;/.test(preamble)
    && (glueWeb.match(/\nint sk_window_create\(int w, int h, const char\* title, int resizable, int maximizable, int minimizable,/g) || []).length === 1);

  console.log(`     [init-win] ${ok} check(s) passed`);
  return bad;
}

registerGroup('unit: platform/InitialWindowStyle', checkInitialWindowStyle);

// A TRANSPARENT WINDOW MUST STILL RECEIVE CLICKS. The layer tree that replaces
// SDL's backing store adds two subviews ON TOP of SDL's own view (an
// NSVisualEffectView backdrop and the frame host). Being on top makes them the
// window's hit view, and a plain NSView forwards nothing -- AppKit then never
// reaches SDL's view, so SDL's mouse driver never runs. The failure mode is nasty
// because hover keeps working (SDL reads mouse-moved from a local event monitor,
// not through the view), which reads on screen as "the widgets are dead but the
// hit test is fine". Measured on the Prune panel (ASC_WINDOW_VIBRANT +
// transparent, 2026-10-26): before, not one click reached AS3; ASC_TRACE_INPUT
// showed SDL_MOUSEMOTION arriving with no SDL_MOUSEBUTTONDOWN; after, both arrive.
function checkTransparentPointer(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [transpptr] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [transpptr] ${label}`); }
  };
  const wg = readFileSync(join(root, 'vendor', 'window_glue.cc'), 'utf8').replace(/\r\n/g, '\n');
  const code = wg.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

  // The subclass factory: ObjC runtime because this file is plain C++ and cannot
  // include Cocoa. The signature string must match the real method type or AppKit
  // would call it with the wrong ABI.
  check('a runtime-built subclass makes a view pointer-inert (hitTest: returns nil)',
    /static void\* sk_inert_hit_test\(void\* self, SEL _cmd, sk_nspoint pt\)/.test(code)
    && /class_addMethod\(cls, sel_registerName\("hitTest:"\), \(IMP\)sk_inert_hit_test, "@@:\{CGPoint=dd\}"\);/.test(code)
    && /if \(cls != NULL\) return \(void\*\)cls;/.test(code));   // idempotent

  // Both overlay views must be built through it, and the check must be reachable
  // for each: the backdrop under SK_VIBRANT, the frame host always.
  check('the backdrop and the frame host are both created as inert subclasses',
    /void\* effcls = sk_inert_view_class\("SKFrameEffectView", "NSVisualEffectView"\);/.test(code)
    && /void\* hostcls = sk_inert_view_class\("SKFrameHostView", "NSView"\);/.test(code));
  check('...and each only falls back to the plain class when the factory failed',
    /\(effcls != NULL\) \? SK_ALLOC\("SKFrameEffectView"\) : SK_ALLOC\("NSVisualEffectView"\)/.test(code)
    && /\(hostcls != NULL\) \? SK_ALLOC\("SKFrameHostView"\) : SK_ALLOC\("NSView"\)/.test(code));
  check('...and a failed factory is reported instead of silently eating input',
    /if \(hostcls == NULL\) fprintf\(stderr, "window_glue: SKFrameHostView unavailable, clicks will be lost\\n"\);/.test(code));

  // Diagnostics that made the diagnosis possible: the flag is read ONCE, lazily.
  // The dump gained one field (阶段四百八十八): the window-event SUBTYPE, because
  // `type=256` alone could not tell a real close from the SDL_QUIT that SDL's
  // signal handlers synthesised (measured while diagnosing the iOS window arm).
  check('ASC_TRACE_INPUT dumps every SDL event type (plus the window-event subtype), reading the env once',
    /static int sk_trace_input = -1;/.test(code)
    && /if \(sk_trace_input < 0\) sk_trace_input = \(getenv\("ASC_TRACE_INPUT"\) != NULL\) \? 1 : 0;/.test(code)
    && /if \(sk_trace_input\) \{\n\s*fprintf\(stderr, "trace-input: type=%d win=%u", \(int\)e\.type, \(unsigned\)e\.window\.windowID\);/.test(code)
    && /if \(e\.type == SDL_WINDOWEVENT\) fprintf\(stderr, " ev=%d", \(int\)e\.window\.event\);/.test(code));

  console.log(`     [transpptr] ${ok} check(s) passed`);
  return bad;
}

registerGroup('unit: platform/TransparentPointer', checkTransparentPointer);

// ---- web canvas ← stage resize (阶段二百九十五) ----
//
// The web backend used to DISCARD on_resize (`(void)on_resize;  // fixed canvas`),
// so a page's canvas kept the descriptor's size for the life of the tab. Nothing
// went red: the build was green, every demo self-check passed at its own size, and
// the only symptom was visual -- a host that wanted a bigger stage had to CSS-scale
// the bitmap (soft pixels, pointer coordinates off by the scale factor). These
// checks pin the seam that replaced it, because a regression here is invisible to
// every other test in this suite: examples/target the native window backend, and
// the wasm pages are only ever loaded at one size.
function checkWebResizeSeam(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [webresize] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [webresize] ${label}`); }
  };
  const raw = readFileSync(join(root, 'vendor', 'web_glue.cc'), 'utf8').replace(/\r\n/g, '\n');
  const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const show = code.slice(code.indexOf('int sk_window_show('));
  // Only that one function: the rest of the file has its own "unused parameter"
  // casts (sk_window_create takes the same callback set and legitimately ignores
  // it -- a page cannot open a second window).
  const showBody = show.slice(0, show.indexOf('\n}\n') + 3);

  check('sk_window_show keeps the resize callback instead of discarding it',
    !/\(void\)on_resize/.test(showBody) && /g_on_resize = on_resize;/.test(showBody));
  check('...and subscribes to the browser resize event, the web analogue of the WM',
    /emscripten_set_resize_callback\(EMSCRIPTEN_EVENT_TARGET_WINDOW, nullptr, EM_FALSE, on_window_resize_evt\);/.test(showBody));
  check('...and syncs once before the first frame, so startup is not a special case',
    /if \(g_fill\) sk_web_sync_canvas_size\(\);/.test(showBody)
    && showBody.indexOf('if (g_fill) sk_web_sync_canvas_size();') < showBody.indexOf('present_frame();')),

  // Idempotent: the browser reports changes we caused ourselves. Showing the same
  // box to the AS3 side twice would rebuild the drawable on every event.
  check('an unchanged box never reaches the AS3 side',
    /if \(cw == g_lw && ch == g_lh && pw == g_pw && ph == g_ph\) return;/.test(code));
  // The two present paths size the drawing buffer differently: the CPU blit needs
  // the backing store written here, while sk_surface_gpu_new re-sizes it as it
  // re-wraps FBO 0 (writing it first would clear the buffer the new surface is
  // about to render into).
  check('the backing store is only written on the CPU present path',
    /#ifndef ASC_RENDER_GPU\s*EM_ASM\(\{ Module\.canvas\.width = \$0; Module\.canvas\.height = \$1; \}, pw, ph\);/.test(code));
  check('the replacement surface is adopted, so present never reads a freed one',
    /void\* s = g_on_resize\(0, cw, ch, pw, ph, scale\);\n\s*if \(s != nullptr\) g_surface = s;/.test(code));
  // Opt-in per page: the canvas follows its CSS box only when the page says so,
  // which keeps an embedding page's fixed-size surface working.
  check('fill mode is an explicit per-page contract, not a silent global change',
    /c\.hasAttribute\('data-asc-fill'\)/.test(code) && /static int g_fill = 0;/.test(code));

  // The page the build emits must opt in, or none of the above is reachable for a
  // shipped demo. writeWebIndex is not exported, so this is pinned at source level.
  const idx = readFileSync(join(root, 'src', 'index.ts'), 'utf8');
  check('the emitted web page marks its canvas data-asc-fill',
    /<canvas id="canvas" data-asc-fill="1"/.test(idx));
  check('...and sizes that canvas to the viewport',
    /canvas\[data-asc-fill\] \{ position: fixed; inset: 0; width: 100%; height: 100%; \}/.test(idx));

  console.log(`     [webresize] ${ok} check(s) passed`);
  return bad;
}

registerGroup('unit: platform/WebResizeSeam', checkWebResizeSeam);

// ---- flash.net.NetworkInfo.findInterfaces: the OS interface inventory ----
//
// 阶段三百六十三. A real desktop client builds its device id from the first
// interface that reports a hardwareAddress and, when the Vector is empty, falls
// into a Windows-only branch that does `new File("C:/Windows/System32/cmd.exe")`.
// While this class was a shell (empty Vector + one "not implemented" line on
// stderr), that branch ran on macOS, the non-absolute nativePath threw
// ArgumentError #2004 inside the document class constructor -- before any window
// existed, so there was no frame guard to recover -- and the app exited(1) at
// startup. The Vector is therefore not a nice-to-have: an EMPTY one is a
// different program, not a degraded one.
//
// The shape below is measured on adl 51.4.1 (temp/netprobe/README.md), and three
// of the measurements contradicted the shell that was here:
//   * NetworkInterface extends Object (not EventDispatcher) and has exactly eight
//     members -- subType / subTypeName / manufacturer do not exist (reading one is
//     #1069), so a program that used them was being kept quiet by a fiction;
//   * addresses / subInterfaces start as NULL, not as empty Vectors: null and [] are
//     distinguishable to `if (ni.addresses)`, and the shell guessed wrong;
//   * hardwareAddress comes back as lowercase hex joined by ':' WITH ONE TRAILING
//     SPACE ("c2:15:48:c4:50:d4 ", length 18). Callers ship that string to a server
//     as a device id, so trimming it would silently change what the outside world
//     sees -- hence the string is copied from the platform row verbatim.
function checkNetworkInventory(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [netif] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [netif] ${label}`); }
  };

  const c = generateC(parse(
    'import flash.net.NetworkInfo;\n' +
    'import flash.net.NetworkInterface;\n' +
    'import flash.net.InterfaceAddress;\n' +
    'import flash.net.IPVersion;\n' +
    'var v:Vector.<NetworkInterface> = NetworkInfo.networkInfo.findInterfaces();\n' +
    'var i:NetworkInterface = v[0];\n' +
    'var p:NetworkInterface = i.parent;\n' +
    'var s:Vector.<NetworkInterface> = i.subInterfaces;\n' +
    'var a:Vector.<InterfaceAddress> = i.addresses;\n' +
    'var q:int = i.mtu;\n' +
    'var ia:InterfaceAddress = a[0];\n' +
    'var ip:String = ia.ipVersion;\n' +
    'var pre:int = ia.prefixLength;\n' +
    'var iv:String = IPVersion.IPV6;\n'
  )).c;
  const preamble = RUNTIME_PREAMBLE.replace(/\r\n/g, '\n');

  // (1) The method has a body of its own -- and no unsupported-report left behind.
  const start = c.indexOf('as_vector_NetworkInterface* NetworkInfo_findInterfaces(void* _this) {');
  check('findInterfaces is implemented, not an unsupported shell stub', start >= 0);
  const body = start >= 0 ? c.slice(start, c.indexOf('\n}', start)) : '';
  check('...and nothing still announces it as missing', !c.includes('"flash.net.NetworkInfo.findInterfaces"'));

  // (2) Two passes over the platform seam: count, then fill. The count is what
  // makes the malloc exact, so a machine that gains an interface between the two
  // calls loses rows instead of overrunning the buffer.
  check('the platform seam is called twice (size, then fill)',
    /\bint cap = as_net_scan\(NULL, 0\);/.test(body) && /as_net_scan\(rows, cap\)/.test(body));
  check('...and the scratch rows are freed before returning, so polling does not leak',
    body.includes('malloc(') && body.includes('free(rows);') && body.lastIndexOf('free(rows);') < body.lastIndexOf('return out;'));

  // (3) One interface object per interface, one address object per row: the
  // interface is created on a name change and pushed once, and every row lands in
  // that interface's addresses Vector.
  check('interfaces are grouped by name, one object per interface',
    /if \(cur == NULL \|\| strcmp\(cur->name, rows\[i\]\.name\) != 0\) \{/.test(body)
    && body.includes('as_vector_NetworkInterface_push(out, cur);'));
  check('every row becomes an InterfaceAddress in that interface\'s Vector',
    body.includes('as_vector_InterfaceAddress_push(cur->addresses, ia);')
    && body.includes('as_vector_InterfaceAddress_new()'));

  // (4) Every installed GC pointer is write-barriered -- otherwise an incremental
  // mark that started before this call never sees the new strings.
  const barriers = ['cur->name', 'cur->displayName', 'cur->hardwareAddress', 'ia->address', 'ia->broadcast', 'ia->ipVersion'];
  check('all six installed strings are write-barriered',
    barriers.every((p) => body.includes(`gc_write_barrier((void*)${p});`)));

  // (5) Values come from the row, not from a guess: the MAC string is copied
  // verbatim (trailing space intact) and ipVersion picks the IPVersion constant.
  check('hardwareAddress is copied from the platform row verbatim',
    body.includes('cur->hardwareAddress = as_str_dup(rows[i].mac);'));
  check('displayName is carried per row (Windows FriendlyName, "" on POSIX), not hard-coded',
    body.includes('cur->displayName = as_str_dup(rows[i].display);'));
  check('ipVersion is one of the two IPVersion constants',
    /rows\[i\]\.v6 != 0 \? "IPv6" : "IPv4"/.test(body));

  // (6) The declared shape matches AIR: extends Object, eight members, addresses
  // typed to the address class. The struct body is sliced so a `subType`
  // elsewhere in 40k lines of built-ins cannot mask a regression here.
  const st = c.indexOf('struct NetworkInterface {');
  const struct = st >= 0 ? c.slice(st, c.indexOf('};', st)) : '';
  check('NetworkInterface extends Object, as measured (not EventDispatcher)',
    /static NetworkInterface_vtable NetworkInterface_vt = \{ "NetworkInterface", &Object_vt,/.test(c));
  check('...with the eight AIR members and nothing invented',
    struct.includes('NetworkInterface* parent;')
    && struct.includes('as_vector_InterfaceAddress* addresses;')
    && struct.includes('as_vector_NetworkInterface* subInterfaces;')
    && !/subType|manufacturer/.test(struct));
  check('InterfaceAddress carries address / broadcast / ipVersion / prefixLength',
    c.includes('struct InterfaceAddress {')
    && c.includes('char* ipVersion;') && c.includes('int prefixLength;'));
  check('NetworkInfo keeps the EventDispatcher base AIR gives it', /static NetworkInfo_vtable NetworkInfo_vt = \{ "NetworkInfo", &EventDispatcher_vt,/.test(c));
  check('...and its static contract (isSupported true, permissionStatus denied)', c.includes('NetworkInfo_isSupported = true')
    && /NetworkInfo_permissionStatus = "denied"/.test(c));

  // (7) A fresh object's defaults are the measured ones, and they OVERWRITE the
  // shell auto-fill (null, not an empty Vector; mtu -1, not 0).
  const niCtor = c.slice(c.indexOf('static void NetworkInterface_ctor(NetworkInterface* o) {'));
  const niCtorBody = niCtor.slice(0, niCtor.indexOf('\n}'));
  check('a fresh NetworkInterface reports mtu -1', niCtorBody.includes('o->mtu = -1;'));
  check('...and NULL addresses / subInterfaces, overwriting the auto-filled Vectors',
    niCtorBody.includes('o->addresses = NULL;') && niCtorBody.includes('o->subInterfaces = NULL;')
    && niCtorBody.indexOf('o->addresses = NULL;') > niCtorBody.indexOf('o->addresses = as_vector_InterfaceAddress_new();'));
  const iaCtor = c.slice(c.indexOf('static void InterfaceAddress_ctor(InterfaceAddress* o) {'));
  const iaCtorBody = iaCtor.slice(0, iaCtor.indexOf('\n}'));
  check('a fresh InterfaceAddress starts as IPv4 with prefixLength -1',
    /o->ipVersion = \(char\*\)"IPv4";/.test(iaCtorBody) && iaCtorBody.includes('o->prefixLength = -1;'));
  check('IPVersion exposes AIR\'s two constants', preamble.length > 0 && c.includes('IPVersion_IPV4 = "IPv4"') && c.includes('IPVersion_IPV6 = "IPv6"'));

  // (8) The platform walk itself. These are the four things a naive getifaddrs
  // implementation gets wrong on macOS, each pinned to the line that handles it.
  check('the walk is getifaddrs', preamble.includes('if (getifaddrs(&list) != 0) return 0;'));
  check('IPv6 link-local addresses are dropped (an interface with only those disappears)',
    (preamble.match(/IN6_IS_ADDR_LINKLOCAL/g) || []).length >= 2);
  check('the MAC string gets AIR\'s trailing space', preamble.includes("out[p++] = ' ';"));
  check('active = UP && RUNNING && !LOOPBACK, exactly AIR\'s rule',
    preamble.includes('*active = ((p->ifa_flags & IFF_UP) && (p->ifa_flags & IFF_RUNNING) && !(p->ifa_flags & IFF_LOOPBACK)) ? 1 : 0;'));
  check('mtu comes from SIOCGIFMTU', preamble.includes('ioctl(sock, SIOCGIFMTU, &ifr)'));
  check('flags/mtu and the MAC are collected separately, so a link-less tunnel still answers them',
    preamble.includes('if (!have_flags) {') && preamble.includes('if (!have_mac) {'));
  check('the netmask prefix is read per address family (a fixed offset gives 96 on lo0)',
    preamble.includes('((struct sockaddr_in*)p->ifa_netmask)->sin_addr')
    && preamble.includes('((struct sockaddr_in6*)p->ifa_netmask)->sin6_addr'));
  check('a target with no inventory reports the gap instead of pretending to be offline',
    /as_shell_unsupported\("flash\.net\.NetworkInfo\.findInterfaces \(this target has no interface inventory/.test(preamble));
  check('the POSIX arm is getifaddrs-guarded, so wasm keeps the honest fallback',
    preamble.includes('#define ASC_NET_IFADDRS 1') && /#if !defined\(__wasi__\) && !defined\(__EMSCRIPTEN__\)/.test(preamble));

  // (9) The Windows arm (C1). AIR's Windows inventory differs from the POSIX walk in
  // measured ways (temp/netwin/net-air-ref.txt): GUID name, FriendlyName display,
  // UPPERCASE '-' MAC with NO trailing space, active=OperStatus, mtu=(int)Mtu
  // (loopback -1), natural unicast order. Each is pinned to the line that handles it.
  check('the Windows arm is GetAdaptersAddresses under ASC_NET_WIN32',
    preamble.includes('#define ASC_NET_WIN32 1') && preamble.includes('GetAdaptersAddresses(AF_UNSPEC, flags, NULL, addrs, &size)'));
  check('Windows MAC is UPPERCASE hex joined by "-" with NO trailing space',
    preamble.includes('static void as_net_mac_str_win(') && /p \+= snprintf\(out \+ p, 4, "%02X", hw\[i\]\);/.test(preamble)
    && preamble.includes("if (i + 1 < len) out[p++] = '-';"));
  check('Windows name is the adapter GUID and display the FriendlyName (UTF-8)',
    preamble.includes('snprintf(r->name, sizeof r->name, "%s", a->AdapterName);')
    && preamble.includes('as_net_wide_utf8(r->display, (int)sizeof r->display, a->FriendlyName);'));
  check('Windows active is OperStatus==up (loopback is active, unlike POSIX)',
    preamble.includes('int active = (a->OperStatus == IfOperStatusUp) ? 1 : 0;'));
  check('Windows mtu is (int)Mtu, so the loopback 0xFFFFFFFF reads as -1',
    preamble.includes('int mtu = (int)a->Mtu;'));
  check('Windows drops IPv6 link-local (fe80::/10) like the POSIX arm',
    preamble.includes('if (b6[0] == 0xfe && (b6[1] & 0xc0) == 0x80) continue;'));
  check('Windows broadcast is the computed directed broadcast, suppressed for loopback',
    preamble.includes('int loopback = (a->IfType == IF_TYPE_SOFTWARE_LOOPBACK) ? 1 : 0;')
    && preamble.includes('ba.s_addr = htonl(ip | ~mask);'));
  check('the row carries a GUID-sized name and a display field',
    preamble.includes('char name[64];') && preamble.includes('char display[128];'));
  // The Windows backend imports GetAdaptersAddresses, so the Win32 probe needs
  // iphlpapi — but the flag list is per host, and asserting the Win32 token on
  // every host made this group red on every macOS/Linux run since 阶段四百二十二
  // (its only regression run was the Windows one). Pin what each host must and must
  // NOT carry instead: a Win32 import lib on a darwin link line is a link error, so
  // "leaked" is as much a defect as "missing".
  if (process.platform === 'win32') {
    check('iphlpapi is on the probe link line (GetAdaptersAddresses is an OS import)',
      PROBE_SYSTEM_LINK_FLAGS.includes('-liphlpapi'));
  } else {
    check('no Win32 import library leaks onto a non-Windows probe link line',
      PROBE_SYSTEM_LINK_FLAGS.every((f) => !/^-l(shell32|user32|ole32|advapi32|ws2_32|iphlpapi)$/.test(f)));
  }

  console.log(`     [netif] ${ok} check(s) passed`);
  return bad;
}

registerGroup('unit: platform/NetworkInventory', checkNetworkInventory);

// ---- painting while the OS owns a title-bar move loop ----
// A drag runs inside DefWindowProc's MODAL move loop while this frame driver keeps
// ticking, and the app has to keep painting through it: AIR does (verified against
// adl -- an ENTER_FRAME bar keeps advancing while the title bar is held, see
// temp/wglprobe/air). 阶段三百七十九 skipped the whole frame here, which froze
// EVERY window's picture for as long as the drag lasted; 阶段三百八十二 put that
// behind ASC_MOVE_SKIP=1 as a fallback, because the cost it was buying (a per-frame
// Present filling the loop's own message pump on a very heavy frame) was
// re-measured on both backends and no longer reproduces (cursor lag stays at
// median 0 px / p95 0 px in both arms).
function checkMoveLoopPaint(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [moveloop] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [moveloop] ${label}`); }
  };

  const c = generateC(parse(readFileSync(join(dir, 'hello.as'), 'utf8'))).c;
  const gate = 'if (ASC_move_skip && as_window_in_move_loop()) return 0;';
  const skip = 'if (as_window_in_move_loop()) return 0;';

  // (1) The default must be "keep painting": the 379 form bails out with no
  //     condition, and that is the freeze this stage removed.
  check('the render entry does not bail out of a move unconditionally', !c.includes(skip));

  // (2) What is left is a fallback, and the env read is what makes it opt-in.
  check('the skip is opt-in: ASC_MOVE_SKIP present => 1, absent => 0',
    c.includes('if (ASC_move_skip < 0) ASC_move_skip = getenv("ASC_MOVE_SKIP") != NULL ? 1 : 0;'));

  // (3) When it IS opted into it must still precede every other paint step, so
  //     the frame really is free (a gate placed after the mouse refresh or the
  //     caret blink would still pay for them).
  check('the opted-in skip sits before any other paint work',
    c.includes(gate) && c.indexOf(gate) < c.indexOf('as_mouse_refresh_target((DisplayObject*)st);'));

  // (4) ...guarded, because the declaration and the glue only exist in a windowed
  //     build. Without the guard the offscreen manifest fails to compile; that is
  //     pinned end-to-end by build/DocumentedLinkSets, this is the source-level
  //     half of the same invariant.
  const before = c.slice(0, c.indexOf(gate));
  check('the gate is inside #ifdef ASC_USE_WINDOW',
    before.lastIndexOf('#ifdef ASC_USE_WINDOW') > before.lastIndexOf('#endif'));

  // (5) The flag is a lazily read static, declared before the render entry (a
  //     function-local read would re-read the environment every frame).
  const decl = 'static int ASC_move_skip = -1;';
  const fn = 'static int ASC_window_render(int id) {';
  check('the flag is a lazily read static declared before the render entry',
    c.includes(decl) && c.indexOf(decl) < c.indexOf(fn));

  // (6) The query is declared in the window-only preamble block that owns the
  //     other sk_window_* seam functions.
  const rt = readNorm(join(root, 'src', 'runtime.ts'));
  check('the query is declared with the other window seam functions',
    rt.includes('extern int sk_window_in_move_loop(void);')
    && rt.includes('static inline int as_window_in_move_loop(void) { return sk_window_in_move_loop(); }'));

  // (7) The native backend answers from the OS's own modal-loop flag, never from
  //     a guess about mouse-button state or timers.
  const glue = readNorm(join(root, 'vendor', 'window_glue.cc'));
  check('the Windows backend reads the OS modal-loop flag', glue.includes('GUI_INMOVESIZE'));
  check('it resolves GetGUIThreadInfo dynamically (no new link import)',
    glue.includes('GetProcAddress(GetModuleHandleA("user32.dll"), "GetGUIThreadInfo")'));

  // (8) A resize must NOT be reported as a move: it changes the stage size, so the
  //     content has to keep following even in the opt-in arm.
  check('a resize is excluded (the size has to stay unchanged for a move)',
    glue.includes('w == last_w && h == last_h'));
  check('the entry frame counts as a move, so the opt-in arm starts clean',
    glue.includes('const int entering = (hwnd != last_hwnd);')
    && glue.includes('const int moving_only = entering ? 1 : (w == last_w && h == last_h);'));

  // (9) The browser backend has no native move loop, so it must still link.
  const web = readNorm(join(root, 'vendor', 'web_glue.cc'));
  check('the browser backend stubs the query (link parity)',
    web.includes('int sk_window_in_move_loop(void) { return 0; }'));

  console.log(`     [moveloop] ${ok} check(s) passed`);
  return bad;
}

registerGroup('unit: platform/MoveLoopPaint', checkMoveLoopPaint);

function checkMicrophoneDevices(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [micdev] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [micdev] ${label}`); }
  };
  const pre = RUNTIME_PREAMBLE.replace(/\r\n/g, '\n');
  // (1) The WASAPI inventory seam: active capture endpoints, outside the GC.
  check('preamble enumerates active WASAPI capture endpoints',
    pre.includes('EnumAudioEndpoints(en, eCapture, DEVICE_STATE_ACTIVE, &col)'));
  check('preamble reads the device friendly name (PKEY pid 14)',
    pre.includes('as_mic_pkey_friendly') && pre.includes('}, 14};'));
  // (2) GUIDs by hand, no global INITGUID side effects.
  check('preamble defines the WASAPI GUIDs by hand (no initguid.h)',
    pre.includes('as_mic_clsid_enumerator') && pre.includes('as_mic_iid_enumerator') && !pre.includes('#include <initguid.h>'));
  // (3) mmdeviceapi.h's Microphone enum constant is renamed around the include so
  // it cannot collide with the flash.media.Microphone C struct (GDI Rectangle precedent).
  check('the Microphone enum clash is renamed around mmdeviceapi.h',
    pre.includes('#define Microphone ASC_WASAPI_Microphone') && pre.includes('#undef Microphone'));
  // (4) Non-Windows targets report the gap once rather than pretending no mic.
  check('non-Windows targets report the capture-inventory gap loudly',
    pre.includes('flash.media.Microphone (this target has no capture-device inventory'));
  // Generated device-face bodies.
  const c = generateC(parse(
    'import flash.media.Microphone;\n' +
    'var m:Microphone = Microphone.getMicrophone();\n' +
    'var n:Array = Microphone.names;\n' +
    'var s:Boolean = Microphone.isSupported;\n' +
    'var e:Microphone = Microphone.getEnhancedMicrophone(0);\n')).c.replace(/\r\n/g, '\n');
  const fromStart = c.indexOf('static Microphone* Microphone__from_index(int _index) {');
  const fromBody = c.slice(fromStart, c.indexOf('\n}', fromStart));
  // (5) AIR-measured defaults (adl 51.4.1, temp/micprobe).
  check('getMicrophone populates the AIR defaults',
    fromBody.includes('m->rate = 8;') && fromBody.includes('m->gain = 50;')
    && fromBody.includes('m->silenceLevel = 10;') && fromBody.includes('m->silenceTimeout = 2000;')
    && fromBody.includes('m->activityLevel = -1;') && fromBody.includes('m->codec = as_str_dup("nellymoser");')
    && fromBody.includes('m->enableVAD = true;'));
  // (6) index<0 selects the first device; out-of-range returns null.
  check('index<0 selects device 0 and out-of-range returns NULL',
    fromBody.includes('int idx = _index < 0 ? 0 : _index;') && fromBody.includes('if (idx >= n) return NULL;'));
  // (7) GC write barriers on the freshly assigned string fields.
  check('name/codec assignments carry GC write barriers',
    fromBody.includes('gc_write_barrier((void*)m->name);') && fromBody.includes('gc_write_barrier((void*)m->codec);'));
  // (8) names is a fresh Array of GC strings on every call.
  const namesStart = c.indexOf('static as_array* Microphone_get_names_static(void* _this) {');
  const namesBody = c.slice(namesStart, c.indexOf('\n}', namesStart));
  check('names builds a fresh Array of friendly-name strings',
    namesBody.includes('as_array_new()') && namesBody.includes('as_array_push(a, as_v_str(as_str_dup(rows[i].name)))'));
  // (9) isSupported tracks the device count.
  check('isSupported == (device count > 0)',
    c.includes('static bool Microphone_get_isSupported_static(void* _this) { (void)_this; return as_mic_scan(NULL, 0) > 0; }'));
  // (10) getEnhancedMicrophone delegates to the same lookup.
  check('getMicrophone/getEnhancedMicrophone share the lookup helper',
    c.includes('static Microphone* Microphone_getMicrophone_static(int _index) { return Microphone__from_index(_index); }')
    && c.includes('static Microphone* Microphone_getEnhancedMicrophone_static(int _index) { return Microphone__from_index(_index); }'));
  // (11) symbols: invented members removed, isSupported is a static getter.
  const sym = readFileSync(join(root, 'src', 'symbols.ts'), 'utf8');
  const symMic = sym.slice(sym.indexOf("shell('Microphone'"), sym.indexOf("shell('Microphone'") + 1400);
  check('the invented fps field and setCodec/setRate methods are gone',
    !symMic.includes("['fps'") && !symMic.includes("'setCodec'") && !symMic.includes("'setRate'"));
  check('isSupported is modelled as a static Boolean getter',
    symMic.includes("['isSupported', { kind: 'bool' }]"));
  // (12) ole32 rides along on the native Windows link (COM imports).
  const idx = readFileSync(join(root, 'src', 'index.ts'), 'utf8');
  check('ole32 is linked for the whole native Windows target',
    idx.includes("['ws2_32', 'iphlpapi', 'ole32']"));
  console.log(`     [micdev] ${ok} check(s) passed`);
  return bad;
}
registerGroup('unit: platform/MicrophoneDevices', checkMicrophoneDevices);

function checkMicrophoneCapture(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [miccap] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [miccap] ${label}`); }
  };
  const pre = RUNTIME_PREAMBLE.replace(/\r\n/g, '\n');
  // (1) audioclient.h rides the SAL-before-scrub block; NOBITMAP skips mmreg.h's
  // BITMAPINFOHEADER-dependent video structs (a GDI type NOGDI hides).
  check('audioclient.h is included with the NOBITMAP guard',
    pre.includes('#define NOBITMAP') && pre.includes('#include <audioclient.h>'));
  // (2) IAudioClient / IAudioCaptureClient IIDs by hand (no initguid.h).
  check('the capture IIDs are defined by hand',
    pre.includes('as_mic_iid_audioclient') && pre.includes('as_mic_iid_captureclient'));
  // (3) The worker captures the device MIX format in shared mode (a custom rate
  // is rejected, AUDCLNT_E_UNSUPPORTED_FORMAT) -- GetMixFormat + Initialize.
  check('the worker captures the shared-mode mix format',
    pre.includes('GetMixFormat(ac, &fmt)') && pre.includes('AUDCLNT_SHAREMODE_SHARED'));
  check('the worker drives the capture client packet loop',
    pre.includes('GetNextPacketSize(acc, &packet)') && pre.includes('GetBuffer(acc, &data, &frames, &flags')
    && pre.includes('ReleaseBuffer(acc, frames)'));
  // (4) Downmix to mono + linear resample to rate kHz, 2048-sample buffers.
  check('the worker downmixes and resamples to 2048-sample buffers',
    pre.includes('double step = (double)mixRate / (double)targetRate;') && pre.includes('float accbuf[2048];')
    && pre.includes('if (accn == 2048)'));
  // (5) Thread discipline: the worker only queues under the lock; it never builds
  // an AS3 event or allocates on the GC heap. The dispatch (generated) does that.
  const workerStart = pre.indexOf('static void as_mic_worker_body(as_mic* m) {');
  const workerBody = pre.slice(workerStart, pre.indexOf('\nstatic unsigned __stdcall as_mic_worker', workerStart));
  check('the capture worker never touches the GC heap or AS3 events',
    workerBody.length > 0 && !workerBody.includes('gc_alloc') && !workerBody.includes('EventDispatcher_dispatchEvent')
    && !workerBody.includes('SampleDataEvent_new'));
  check('the worker publishes buffers under the lock and wakes the dispatcher',
    workerBody.includes('AS_MIC_LOCK();') && workerBody.includes('AS_MIC_WAKE();'));
  // (6) GC roots: the live Microphone objects are permanent roots while capturing.
  check('as_mic_mark_roots is declared and called from the GC root walk',
    pre.includes('static void as_mic_mark_roots(void);') && pre.includes('as_mic_mark_roots();')
    && pre.includes('gc_mark_ptr(as_mics[i]->obj)'));
  // (7) The dispatch pump runs UNCONDITIONALLY at the frame boundary -- not gated
  // on a live socket (the regression that left events queued forever).
  const hubStart = pre.indexOf('static int as_async_tick_with(');
  const hubBody = pre.slice(hubStart, pre.indexOf('\nstatic int as_async_tick(void)', hubStart));
  const sockGate = hubBody.indexOf('if (as_sock_any())');
  const micCall = hubBody.indexOf('int mic_events = as_mic_dispatch();');
  check('as_mic_dispatch is called outside the socket gate',
    micCall > 0 && (sockGate < 0 || micCall > hubBody.indexOf('}', sockGate)));
  // (8) Non-Windows / no-thread builds report the capture gap loudly.
  check('backend-less builds report the capture gap once',
    pre.includes('flash.media.Microphone capture (this target has no audio-capture backend'));
  // Generated capture-side bodies.
  const c = generateC(parse(
    'import flash.media.Microphone;\n' +
    'import flash.events.SampleDataEvent;\n' +
    'var m:Microphone = Microphone.getMicrophone();\n' +
    'm.addEventListener(SampleDataEvent.SAMPLE_DATA, function(e:SampleDataEvent):void {});\n' +
    'm.setLoopBack(true);\n' +
    'm.setSilenceLevel(0, 1000);\n' +
    'm.setUseEchoSuppression(true);\n')).c.replace(/\r\n/g, '\n');
  // (9) The dispatch builds a ByteArray of big-endian float32 samples and fires
  // SampleDataEvent with the cumulative position; activityLevel is published live.
  const dispStart = c.indexOf('int as_mic_dispatch(void) {');
  const dispBody = c.slice(dispStart, c.indexOf('\n}', dispStart));
  check('the dispatch serializes samples as big-endian float32',
    dispBody.includes('dst[s*4+0] = (unsigned char)(u >> 24);') && dispBody.includes('dst[s*4+3] = (unsigned char)(u);'));
  check('the dispatch fires SampleDataEvent with the buffer position',
    dispBody.includes('SampleDataEvent_new((char*)"sampleData", false, false, (double)b->position, ba)')
    && dispBody.includes('EventDispatcher_dispatchEvent((void*)o, (Event*)ev)'));
  check('the dispatch publishes live activityLevel and frees the buffer',
    dispBody.includes('o->activityLevel = m->activity;') && dispBody.includes('as_mic_buf_free(b);'));
  check('the ByteArray payload is GC-owned with a write barrier',
    dispBody.includes('gc_alloc(GCT_BYTES') && dispBody.includes('gc_write_barrier((void*)ba->data);'));
  // (10) setLoopBack starts/stops the worker and resets activityLevel on stop.
  const lbStart = c.indexOf('void Microphone_setLoopBack(void* _this, bool state) {');
  const lbBody = c.slice(lbStart, c.indexOf('\n}', lbStart));
  check('setLoopBack drives as_mic_start/as_mic_stop and resets activityLevel',
    lbBody.includes('as_mic_start((void*)m, (int)m->rate, m->silenceLevel, (int)m->silenceTimeout)')
    && lbBody.includes('as_mic_stop((void*)m); m->activityLevel = -1;'));
  // (11) setSilenceLevel writes the real fields and pushes to a live worker.
  check('setSilenceLevel writes the fields and updates the worker',
    c.includes('m->silenceLevel = silenceLevel;') && c.includes('as_mic_set_silence((void*)m, silenceLevel, timeout)'));
  // (12) setUseEchoSuppression stores the hint (shared-mode echo cancellation is
  // a system effect, so it is not a per-client switch).
  check('setUseEchoSuppression stores the hint',
    c.includes('void Microphone_setUseEchoSuppression(void* _this, bool useEchoSuppression) { as_mic_set_echo((void*)_this, useEchoSuppression ? 1 : 0); }'));
  console.log(`     [miccap] ${ok} check(s) passed`);
  return bad;
}
registerGroup('unit: platform/MicrophoneCapture', checkMicrophoneCapture);

function checkCameraDevices(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [camdev] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [camdev] ${label}`); }
  };
  const pre = RUNTIME_PREAMBLE.replace(/\r\n/g, '\n');
  // (1) The DirectShow inventory seam: video-capture category, outside the GC.
  check('preamble enumerates DirectShow video-capture devices',
    pre.includes('de->lpVtbl->CreateClassEnumerator(de, &as_cam_clsid_videocap, &em, 0)'));
  check('preamble reads the device friendly name via IPropertyBag',
    pre.includes('pb->lpVtbl->Read(pb, L"FriendlyName", (VARIANT*)&var, NULL)'));
  // (2) GUIDs by hand, no strmiids.lib / global INITGUID side effects.
  check('preamble defines the DirectShow GUIDs by hand (no strmiids/initguid)',
    pre.includes('as_cam_clsid_devenum') && pre.includes('as_cam_iid_createdevenum')
    && pre.includes('as_cam_clsid_videocap') && pre.includes('as_cam_iid_propbag')
    && !pre.includes('#include <initguid.h>'));
  // (3) ICreateDevEnum is declared by hand (strmif.h needs RGNDATA/BITMAPINFOHEADER
  // that NOGDI hides); IMoniker/IPropertyBag come from ocidl.h.
  check('ICreateDevEnum is declared by hand, not via strmif.h',
    pre.includes('typedef struct ICreateDevEnumVtbl') && !pre.includes('#include <strmif.h>'));
  check('ocidl.h supplies IMoniker/IEnumMoniker/IPropertyBag',
    pre.includes('#include <ocidl.h>'));
  // (4) Non-Windows targets report the gap once rather than pretending no camera.
  check('non-Windows targets report the camera-inventory gap loudly',
    pre.includes('flash.media.Camera (this target has no camera-device inventory'));
  // Generated device-face bodies.
  const c = generateC(parse(
    'import flash.media.Camera;\n' +
    'var c:Camera = Camera.getCamera();\n' +
    'var n:Array = Camera.names;\n' +
    'var s:Boolean = Camera.isSupported;\n' +
    'var nm:String = c.name;\n' +
    'var ix:int = c.index;\n')).c.replace(/\r\n/g, '\n');
  const fromStart = c.indexOf('Camera* Camera__from_name(char* name) {');
  const fromBody = c.slice(fromStart, c.indexOf('\n}', fromStart));
  // (5) null selects the first device; out-of-range / unknown name returns null.
  check('getCamera(null) selects device 0 and out-of-range returns NULL',
    fromBody.includes('if (name == NULL) { idx = 0; }') && fromBody.includes('if (idx < 0 || idx >= got) { free(rows); return NULL; }'));
  // (6) name matches by index-as-string OR by friendly name (AIR getCamera("0")).
  check('getCamera matches by index-as-string or by friendly name',
    fromBody.includes('long v = strtol(name, &end, 10);') && fromBody.includes('if (strcmp(rows[i].name, name) == 0) { idx = i; break; }'));
  // (7) camName/camIdx populated from the inventory; GC write barrier on the string.
  check('camName/camIdx populated with a GC write barrier on the name',
    fromBody.includes('c->camName = as_str_dup(rows[idx].name); gc_write_barrier((void*)c->camName);') && fromBody.includes('c->camIdx = idx;'));
  // (8) names is a fresh Array of GC strings on every call.
  const namesStart = c.indexOf('Camera_get_names_static(void* _this) {');
  const namesBody = c.slice(namesStart, c.indexOf('\n}', namesStart));
  check('names builds a fresh Array of friendly-name strings',
    namesBody.includes('as_array_new()') && namesBody.includes('as_array_push(a, as_v_str(as_str_dup(rows[i].name)))'));
  // (9) isSupported tracks the device count.
  check('isSupported == (device count > 0)',
    c.includes('bool Camera_get_isSupported_static(void* _this) { (void)_this; return as_cam_scan(NULL, 0) > 0; }'));
  // (10) name/index are read-only accessors over the backing fields.
  check('name/index getters read the camName/camIdx backing fields',
    c.includes('return o->camName != NULL ? o->camName : (char*)"";') && c.includes('return ((Camera*)_this)->camIdx;'));
  // (11) getCamera delegates to the lookup helper (forward-declared).
  check('getCamera delegates to Camera__from_name',
    c.includes('static Camera* Camera__from_name(char* name);') && c.includes('Camera* Camera_getCamera_static(char* name) { return Camera__from_name(name); }'));
  // (12) symbols: isSupported static getter, index getter, camName/camIdx fields.
  const sym = readFileSync(join(root, 'src', 'symbols.ts'), 'utf8');
  const symCam = sym.slice(sym.indexOf("this.classMap.set('Camera'"), sym.indexOf("this.classMap.set('Camera'") + 2200);
  check('isSupported is modelled as a static Boolean getter',
    symCam.includes("['isSupported', { returnType: { kind: 'bool' }"));
  check('index is modelled as a read-only int getter',
    symCam.includes("['index', { returnType: { kind: 'int' }"));
  check('camName/camIdx are private backing fields (no reserved-name clash)',
    symCam.includes("['camName'") && symCam.includes("['camIdx'") && !symCam.includes("['_index'"));
  console.log(`     [camdev] ${ok} check(s) passed`);
  return bad;
}
registerGroup('unit: platform/CameraDevices', checkCameraDevices);
