// Unit checks: the AIR screen-mode + soft-keyboard surface (阶段四百八十八·十一).
//
// Every value pinned here was MEASURED on adl 51.4.1 (probes in temp/g54-air/,
// 2026-12-22; this machine does have an AIR SDK -- the old "no AIR SDK on this
// machine" note was wrong). What is pinned from source is the wiring that a wrong
// edit would silently pass:
//
//   * ScreenMode's four members are getters over C-runtime-only int slots -- drop
//     `hasBaseClassSlots('ScreenMode')` and the struct has no slots at all, which
//     only shows up as a C compile error on a build that actually uses `mode`;
//   * Screen.mode / modes answer NULL together when display modes are unsupported
//     (AIR's mobile rule) -- an empty array or an invented mode would pass a
//     "non-null" reading and silently diverge from AIR;
//   * Screen.mode's setter must NOT throw (adl: no throw outside full-screen, and
//     no effect in full-screen either) -- the reference's "throws" wording did not
//     hold on this host, so a throwing arm is a measured divergence;
//   * `mode` is cached per Screen (adl: `ms.mode === ms.mode` is true) while a null
//     answer is NOT cached;
//   * SoftKeyboardEvent's constructor takes FIVE REQUIRED parameters in AIR's
//     order -- giving any of them a default would accept a call AIR rejects;
//   * `triggerType` is read-only, so its storage must stay a private slot behind a
//     getter (a public field would accept a write AIR rejects);
//   * SoftKeyboardEvent has its OWN clone() and toString() (both adl-measured) --
//     inheriting Event's pair returned a plain Event and dropped both fields;
//   * requestSoftKeyboard() answers false and assigns NO focus (AIR says calling it
//     focuses the instance; we do not fake that -- registered in TODO.md);
//   * the NSScreen helpers must be DEFINED after `sk_nsrect` (they read that type)
//     -- a forward declaration keeps the earlier block compiling, and these pins
//     are the ones that catch the order being broken again.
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
  ok(/ScreenMode\* ScreenMode_new\(void\) \{ as_throw\(ArgumentError_new\(\(char\*\)"Error #2012", 2012\)\); return NULL; \}/.test(emit),
    'new ScreenMode() throws AIR\'s ArgumentError #2012 with the adl-measured message "Error #2012"');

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
  const modeBody = emit.slice(emit.indexOf('ScreenMode* Screen_get_mode(void* _this) {'), emit.indexOf('ScreenMode* Screen_get_mode(void* _this) {') + 1600);
  ok(/as_screen_mode_supported\(\)\) return NULL;/.test(modeBody)
    && /as_screen_mode_current\(index, &w, &h, &rr, &cd\)\) return NULL;/.test(modeBody),
    'Screen.mode gates on the same support switch as modes, then on the query itself');
  ok(/if \(s->_mode != NULL\) return \(ScreenMode\*\)s->_mode;/.test(modeBody)
    && /s->_mode = \(void\*\)ScreenMode_mk\(w, h, rr, cd\);/.test(modeBody)
    && /gc_write_barrier\(s->_mode\);/.test(modeBody),
    'mode is cached per Screen (adl: ms.mode === ms.mode is true) while a null answer is not cached');
  ok(/as_array\* Screen_get_modes\(void\* _this\) \{[\s\S]{0,200}if \(!as_screen_mode_supported\(\)\) return NULL;/.test(emit),
    'Screen.modes answers NULL -- never an empty array -- when display modes are unsupported');
  // adl 51.4.1 MEASURED: setting Screen.mode neither throws nor changes anything,
  // outside full-screen AND in full-screen (the mode reads back unchanged both
  // times). So there is no full-screen arm and no throw -- but it still reports
  // once, because an ignored assignment must not be silent.
  const setter = emit.slice(emit.indexOf('void Screen_set_mode(void* _this, ScreenMode* value) {'), emit.indexOf('void Screen_set_mode(void* _this, ScreenMode* value) {') + 1200);
  ok(!/as_throw/.test(setter) && !/as_window_is_fullscreen/.test(setter),
    'Screen.mode setter must NOT throw and must not gate on full-screen (adl-measured)');
  ok(/static int as_screen_mode_reported = 0;/.test(setter)
    && /not implemented by this build: changing the display mode/.test(setter),
    'the ignored assignment still reports once on stderr -- AIR-compatible, never silent');

  // ---- flash.events.SoftKeyboardEvent (AIR 2.6) ----
  ok(/\['SOFT_KEYBOARD_ACTIVATE', skec\('softKeyboardActivate'\)\]/.test(symbols)
    && /\['SOFT_KEYBOARD_ACTIVATING', skec\('softKeyboardActivating'\)\]/.test(symbols)
    && /\['SOFT_KEYBOARD_DEACTIVATE', skec\('softKeyboardDeactivate'\)\]/.test(symbols),
    'SoftKeyboardEvent carries the three AIR constants with their exact type strings');
  const skBlock = symbols.slice(symbols.indexOf("this.classMap.set('SoftKeyboardEvent', {"), symbols.indexOf("this.classMap.set('SoftKeyboardEvent', {") + 2400);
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
  ok(/SoftKeyboardEvent\* SoftKeyboardEvent_clone\(void\* _this\) \{[\s\S]{0,400}SoftKeyboardEvent_new\(e->_type, e->_bubbles, e->_cancelable, e->relatedObject, e->_triggerType\)/.test(emit)
    && /char\* SoftKeyboardEvent_toString\(void\* _this\) \{[\s\S]{0,400}\[SoftKeyboardEvent type=/.test(emit),
    'clone() returns a SoftKeyboardEvent carrying both own fields, and toString() has AIR\'s own shape (both adl-measured)');
  ok(/\['clone', \{ returnType: \{ kind: 'object', className: 'SoftKeyboardEvent' \}/.test(skBlock)
    && /\['toString', \{ returnType: \{ kind: 'string' \}/.test(skBlock),
    'clone()/toString() are declared on SoftKeyboardEvent itself, not inherited from Event');
  ok(/ScreenMode: 'flash\.display::ScreenMode'/.test(symbols)
    && /SoftKeyboardEvent: 'flash\.events::SoftKeyboardEvent'/.test(symbols),
    'both classes carry their adl-measured fully-qualified name (getQualifiedClassName)');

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
    && /setting mode never throws/.test(example),
    'the example asserts BOTH shapes (null pair, and the adl-measured no-throw setter) so it passes with and without a window backend');
  ok(/toString\(\) has AIR's own shape/.test(example) && /clone\(\) returns a SoftKeyboardEvent/.test(example),
    'the example pins the measured toString()/clone() behaviour, not just the class shape');
  ok(/'screen-mode\.as': \['--manifest', join\(dir, 'screen-mode\.build\.json'\)\]/.test(examples),
    'the example must be built with its window-backend manifest, or the SDL path never runs');

  return fails;
}

registerGroup('unit: screenmode/ScreenModeAndSoftKeyboard', checkScreenMode);
