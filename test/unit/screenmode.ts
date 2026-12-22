// Unit checks: the AIR screen-mode + soft-keyboard surface (阶段四百八十八·十一).
//
// Every value pinned here was read off the AIR reference, NOT off adl: this machine
// has no AIR SDK, so `adl` could not be run (TODO.md records that). What CAN be
// pinned from source is the wiring that a wrong edit would silently pass:
//
//   * ScreenMode's four members are getters over C-runtime-only int slots -- drop
//     `hasBaseClassSlots('ScreenMode')` and the struct has no slots at all, which
//     only shows up as a C compile error on a build that actually uses `mode`;
//   * Screen.mode / modes answer NULL together when display modes are unsupported
//     (AIR's mobile rule) -- an empty array or an invented mode would pass a
//     "non-null" reading and silently diverge from AIR;
//   * Screen.mode's setter has THREE arms in a fixed order (unsupported => no
//     effect, not full-screen => throw, full-screen => loud "not implemented");
//     reordering them turns AIR's documented no-effect into a thrown error;
//   * SoftKeyboardEvent's constructor takes FIVE REQUIRED parameters in AIR's
//     order -- giving any of them a default would accept a call AIR rejects;
//   * `triggerType` is read-only, so its storage must stay a private slot behind a
//     getter (a public field would accept a write AIR rejects);
//   * requestSoftKeyboard() answers false and assigns NO focus (AIR says calling it
//     focuses the instance; we do not fake that -- registered in TODO.md);
//   * the NSScreen helper must be DEFINED after `sk_nsrect` (it reads that type) --
//     a forward declaration keeps the earlier block compiling, and this pin is the
//     one that catches the order being broken again.
//
//   node --test --test-name-pattern='screenmode/' test/unit/*.ts

import { join } from 'node:path';
import { registerGroup, root, readNorm } from '../harness.ts';

export function checkScreenMode(): string[] {
  const fails: string[] = [];
  const ok = (cond: boolean, label: string): void => {
    if (cond) { console.log(`PASS  [screenmode] ${label}`); } else { fails.push(label); console.log(`FAIL  [screenmode] ${label}`); }
  };

  const symbols = readNorm(join(root, 'src', 'symbols.ts'));
  const emit = readNorm(join(root, 'src', 'emit.ts'));
  const runtime = readNorm(join(root, 'src', 'runtime.ts'));
  const win = readNorm(join(root, 'vendor', 'window_glue.cc'));
  const web = readNorm(join(root, 'vendor', 'web_glue.cc'));
  const iosPresent = readNorm(join(root, 'vendor', 'ios_present.mm'));
  const example = readNorm(join(root, 'examples', 'screen-mode.as'));
  const examples = readNorm(join(root, 'test', 'examples.ts'));

  // ---- flash.display.ScreenMode (AIR 31.0): four read-only ints, no constructor ----
  ok(/this\.classMap\.set\('ScreenMode', \{/.test(symbols),
    'flash.display.ScreenMode must be a registered builtin class');
  const smBlock = symbols.slice(symbols.indexOf("this.classMap.set('ScreenMode', {"), symbols.indexOf("this.classMap.set('ScreenMode', {") + 1400);
  ok(/\['width', smg\(\{ kind: 'int' \}\)\]/.test(smBlock)
    && /\['height', smg\(\{ kind: 'int' \}\)\]/.test(smBlock)
    && /\['refreshRate', smg\(\{ kind: 'int' \}\)\]/.test(smBlock)
    && /\['colorDepth', smg\(\{ kind: 'int' \}\)\]/.test(smBlock),
    'ScreenMode exposes width/height/refreshRate/colorDepth as read-only int getters');
  ok(/setters: new Map\(\),\s*\n\s*constructor: \{ params: \[\] \},\s*\n\s*superClass: 'Object',/.test(smBlock),
    'ScreenMode has no setter and no constructor parameter (the AIR reference lists no constructor)');
  ok(/hasBaseClassSlots\(cls: string\): boolean \{[\s\S]{0,160}cls === 'Screen' \|\| cls === 'ScreenMode'/.test(emit),
    "ScreenMode's C-runtime-only slots need hasBaseClassSlots('ScreenMode') or the struct has no members at all");
  ok(/if \(cls === 'ScreenMode'\) \{[\s\S]{0,400}int _width;[\s\S]{0,200}int _color_depth;/.test(emit),
    'the ScreenMode struct carries the four int slots the getters read');
  ok(/static ScreenMode\* ScreenMode_mk\(int w, int h, int refreshRate, int colorDepth\)/.test(emit)
    && /int ScreenMode_get_width\(void\* _this\) \{ return \(\(ScreenMode\*\)_this\)->_width; \}/.test(emit)
    && /int ScreenMode_get_refreshRate\(void\* _this\) \{ return \(\(ScreenMode\*\)_this\)->_refresh_rate; \}/.test(emit),
    'ScreenMode is built by a runtime factory and its getters read the slots');
  ok(/ScreenMode\* ScreenMode_new\(void\) \{ as_throw\(Error_new\(\(char\*\)"\[as3-aot\] ScreenMode has no public constructor/.test(emit),
    'new ScreenMode() must fail loudly rather than hand back an object with invented ints');

  // ---- Screen.contentsScaleFactor / mode / modes ----
  ok(/\['contentsScaleFactor', scrg\(\{ kind: 'number' \}\)\]/.test(symbols)
    && /\['mode', scrg\(\{ kind: 'object', className: 'ScreenMode' \}\)\]/.test(symbols)
    && /\['modes', scrg\(\{ kind: 'array' \}\)\]/.test(symbols),
    'Screen exposes contentsScaleFactor (Number), mode (ScreenMode) and modes (Array)');
  ok(/setters: new Map\(\[\s*\n\s*\/\/ AIR 31\.0: read-write on desktop[\s\S]{0,400}\['mode', \{ returnType: \{ kind: 'void' \}, params: \[\{ name: 'value', type: 'ScreenMode'/.test(symbols),
    "Screen.mode is the one read/write member (AIR 31.0); it must stay a real setter");
  ok(/double Screen_get_contentsScaleFactor\(void\* _this\) \{ return as_screen_scale\(\(\(Screen\*\)_this\)->_display_index\); \}/.test(emit),
    'contentsScaleFactor answers the per-display scale, not a constant');
  // AIR: on a platform without display modes BOTH are null -- not an empty array.
  // Measured on the iOS Simulator: SDL happily answers a current display mode there,
  // so BOTH getters must gate on the same support switch or the pair comes back
  // half-null (`mode=402x874` next to `modes=null`), which AIR never produces.
  const modeBody = emit.slice(emit.indexOf('ScreenMode* Screen_get_mode(void* _this) {'), emit.indexOf('ScreenMode* Screen_get_mode(void* _this) {') + 700);
  ok(/as_screen_mode_supported\(\)\) return NULL;/.test(modeBody)
    && /as_screen_mode_current\(index, &w, &h, &rr, &cd\)\) return NULL;/.test(modeBody),
    'Screen.mode gates on the same support switch as modes, then on the query itself');
  ok(/as_array\* Screen_get_modes\(void\* _this\) \{[\s\S]{0,200}if \(!as_screen_mode_supported\(\)\) return NULL;/.test(emit),
    'Screen.modes answers NULL -- never an empty array -- when display modes are unsupported');
  // The three setter arms, in order: unsupported => no effect; not full-screen =>
  // throw; full-screen => loud "not implemented" (never a silent no-op).
  const setter = emit.slice(emit.indexOf('void Screen_set_mode(void* _this, ScreenMode* value) {'), emit.indexOf('void Screen_set_mode(void* _this, ScreenMode* value) {') + 1200);
  const iUnsupported = setter.indexOf('if (!as_screen_mode_supported()) return;');
  const iFullscreen = setter.indexOf('if (!as_window_is_fullscreen(as_window_main()))');
  const iNotImpl = setter.indexOf('not implemented by this build: changing the display mode');
  ok(iUnsupported > 0 && iFullscreen > iUnsupported && iNotImpl > iFullscreen,
    'Screen.mode setter: unsupported => no effect, then not-full-screen => throw, then full-screen => loud "not implemented"');
  ok(/Screen\.mode can only be set in full-screen mode \(AIR throws otherwise\)\./.test(setter),
    'the not-full-screen arm must state AIR\'s rule (no invented error id)');

  // ---- flash.events.SoftKeyboardEvent (AIR 2.6) ----
  ok(/\['SOFT_KEYBOARD_ACTIVATE', skec\('softKeyboardActivate'\)\]/.test(symbols)
    && /\['SOFT_KEYBOARD_ACTIVATING', skec\('softKeyboardActivating'\)\]/.test(symbols)
    && /\['SOFT_KEYBOARD_DEACTIVATE', skec\('softKeyboardDeactivate'\)\]/.test(symbols),
    'SoftKeyboardEvent carries the three AIR constants with their exact type strings');
  const skBlock = symbols.slice(symbols.indexOf("this.classMap.set('SoftKeyboardEvent', {"), symbols.indexOf("this.classMap.set('SoftKeyboardEvent', {") + 1800);
  // AIR lists all five constructor parameters with NO default.
  const ctorAt = skBlock.indexOf('constructor: { params: [');
  const ctor = skBlock.slice(ctorAt, skBlock.indexOf('] },', ctorAt));
  ok(ctorAt > 0
    && /\{ name: 'type', type: 'String', defaultValue: null, isRest: false \}/.test(ctor)
    && /\{ name: 'bubbles', type: 'Boolean', defaultValue: null, isRest: false \}/.test(ctor)
    && /\{ name: 'cancelable', type: 'Boolean', defaultValue: null, isRest: false \}/.test(ctor)
    && /\{ name: 'relatedObjectVal', type: 'InteractiveObject', defaultValue: null, isRest: false \}/.test(ctor)
    && /\{ name: 'triggerTypeVal', type: 'String', defaultValue: null, isRest: false \}/.test(ctor),
    'the SoftKeyboardEvent constructor takes five REQUIRED parameters in AIR\'s order');
  ok(/\['relatedObject', skef\(\{ kind: 'object', className: 'InteractiveObject' \}\)\]/.test(skBlock)
    && /\['_triggerType', skep\(\{ kind: 'string' \}\)\]/.test(skBlock)
    && /\['triggerType', \{ returnType: \{ kind: 'string' \}, params: \[\], owner: 'SoftKeyboardEvent'/.test(skBlock),
    'relatedObject is a read/write field while triggerType is a getter over a private slot (AIR: read-only)');
  ok(/void SoftKeyboardEvent_ctor\(SoftKeyboardEvent\* o, char\* type, bool bubbles, bool cancelable, InteractiveObject\* relatedObjectVal, char\* triggerTypeVal\)/.test(emit)
    && /char\* SoftKeyboardEvent_get_triggerType\(void\* _this\)/.test(emit),
    'the emitted constructor forwards the base Event fields and stores both own values');
  ok(/SoftKeyboardEvent_ctor\([\s\S]{0,400}gc_write_barrier\(\(void\*\)relatedObjectVal\);[\s\S]{0,200}gc_write_barrier\(\(void\*\)triggerTypeVal\);/.test(emit),
    'both GC values a SoftKeyboardEvent holds need a write barrier in the constructor');
  ok(!/SoftKeyboardEvent_clone|SoftKeyboardEvent_toString/.test(emit),
    'clone()/toString() stay inherited from Event -- the AIR toString format is unmeasured, so it must not be invented');

  // ---- InteractiveObject.needsSoftKeyboard / requestSoftKeyboard() ----
  ok(/\['needsSoftKeyboard', \{ type: \{ kind: 'bool' \}, init: \{ kind: 'Bool', value: false \}, visibility: 'public', owner: 'InteractiveObject'/.test(symbols),
    'needsSoftKeyboard is a public read/write Boolean that defaults to false (AIR 2.6)');
  ok(/\['requestSoftKeyboard', \{ returnType: \{ kind: 'bool' \}, params: \[\], owner: 'InteractiveObject'/.test(symbols),
    'requestSoftKeyboard() is a no-argument method returning Boolean');
  ok(/o->needsSoftKeyboard = false;/.test(emit),
    'the InteractiveObject constructor must start the flag at AIR\'s default');
  ok(/bool InteractiveObject_requestSoftKeyboard\(void\* _this\) \{ \(void\)_this; return false; \}/.test(emit),
    'requestSoftKeyboard() answers false (no backend raises a virtual keyboard) and must not fake focus');

  // ---- runtime seams: both build shapes ----
  ok(/extern double sk_screen_scale\(int i\);/.test(runtime)
    && /extern int sk_screen_mode_supported\(void\);/.test(runtime)
    && /extern int sk_screen_mode_current\(int i, int\* w, int\* h, int\* refreshRate, int\* colorDepth\);/.test(runtime)
    && /extern int sk_screen_mode_count\(int i\);/.test(runtime)
    && /extern int sk_screen_mode_at\(int i, int j, int\* w, int\* h, int\* refreshRate, int\* colorDepth\);/.test(runtime),
    'the window build declares the five screen seams the glue must answer');
  ok(/static inline double as_screen_scale\(int i\) \{[\s\S]{0,200}return s > 0\.0 \? s : 1\.0;/.test(runtime),
    'a backend that cannot answer the scale falls back to 1.0 rather than 0');
  ok(/static inline int as_screen_mode_supported\(void\) \{ return 0; \}/.test(runtime)
    && /static inline double as_screen_scale\(int i\) \{ \(void\)i; return 1\.0; \}/.test(runtime),
    'a build with no window backend answers "no display modes" and scale 1.0 (never a fake mode)');

  // ---- vendor glue ----
  ok(/int sk_screen_mode_supported\(void\) \{[\s\S]{0,120}#if defined\(ASC_IOS\)[\s\S]{0,60}return 0;/.test(win),
    'iOS answers "unsupported": AIR returns null for mode/modes on mobile and setting has no effect');
  ok(/#if defined\(ASC_IOS\)[\s\S]{0,200}double s = ios_screen_scale\(\);/.test(win),
    'the iOS scale comes from UIKit (ios_present.mm), not from SDL');
  ok(/SDL_GetCurrentDisplayMode\(i, &dm\)/.test(win)
    && /SDL_GetNumDisplayModes\(i\)/.test(win)
    && /SDL_GetDisplayMode\(i, j, &dm\)/.test(win),
    'the desktop modes come from SDL\'s display-mode enumeration');
  ok(/static int sk_fill_mode\([\s\S]{0,400}SDL_BITSPERPIXEL\(dm->format\)/.test(win),
    'colorDepth is the mode\'s bits per pixel, and refreshRate passes SDL\'s 0 through (AIR: 0 when unsupported)');
  // The NSScreen helper reads sk_nsrect, which is declared further down the file.
  const nsrectAt = win.indexOf('typedef struct { double x, y, w, h; } sk_nsrect;');
  const helperDef = win.indexOf('static double sk_nsscreen_scale(double cx, double cy) {');
  ok(nsrectAt > 0 && helperDef > nsrectAt,
    'the NSScreen helper must be DEFINED after sk_nsrect (it reads that type)');
  ok(/static double sk_nsscreen_scale\(double cx, double cy\);/.test(win),
    'and it needs a forward declaration where it is used earlier in the file');
  ok(/double sk_screen_scale\(int i\) \{[\s\S]{0,600}sk_nsscreen_scale\(/.test(win),
    'the macOS scale is NSScreen.backingScaleFactor of the screen containing the display centre');
  ok(/int sk_screen_mode_supported\(void\) \{ return 0; \}/.test(web)
    && /window\.devicePixelRatio/.test(web),
    'the web arm answers "no display modes" and reads devicePixelRatio for the scale');
  ok(/double ios_screen_scale\(void\) \{[\s\S]{0,200}\[UIScreen mainScreen\][\s\S]{0,160}\.scale/.test(iosPresent),
    'ios_present.mm answers the scale from UIScreen');

  // ---- the example and its registration ----
  ok(/screen-mode: all checks passed/.test(example)
    && /SOFT_KEYBOARD_ACTIVATING/.test(example)
    && /requestSoftKeyboard\(\) == false/.test(example),
    'the example covers the constants and the requestSoftKeyboard answer');
  ok(/if \(m == null\) \{[\s\S]{0,400}check\(modes == null/.test(example)
    && /AIR throws when mode is set outside full-screen/.test(example),
    'the example asserts BOTH shapes (null pair, and the full-screen rule) so it passes with and without a window backend');
  ok(/'screen-mode\.as': \['--manifest', join\(dir, 'screen-mode\.build\.json'\)\]/.test(examples),
    'the example must be built with its window-backend manifest, or the SDL path never runs');

  return fails;
}

registerGroup('unit: screenmode/ScreenModeAndSoftKeyboard', checkScreenMode);
