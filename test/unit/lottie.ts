// Unit checks: E2 Lottie vector animation (--features lottie, 阶段四百七十五).
//
// examples/lottie.as pins the RUNTIME half against Skottie's own reference rendering
// (AIR has no vector-animation player, so there is no adl oracle). What an example
// cannot assert is the GATE and the wiring that only breaks at link time or as silent
// memory corruption:
//
//   * a default build must not have the class at all (that absence is what keeps the
//     symbol surface AIR-identical, enhancements.md §1.2d);
//   * the glue must seek frame 0 at construction -- Skottie.h:213 says render() before
//     any seek() is UNDEFINED BEHAVIOUR, and the symptom is garbage/crash, not an error;
//   * the deprecated normalized seek() must not be used;
//   * the playing-instance pool must be a GC root set, and the glue handle must be
//     finalized when the owner dies (otherwise every dropped animation leaks a C++
//     scene graph);
//   * the ByteArray test must walk the SUPER CHAIN: an [Embed] binary asset is a class
//     that EXTENDS ByteArray, so an exact vtable compare rejects every embedded JSON
//     (this was a real failure during implementation);
//   * SK_RELEASE must be aligned with the vendored archives -- the inline virtual
//     SkRefCntBase::internal_dispose() is emitted in both the archive and the glue TU,
//     and a SK_DEBUG/SK_RELEASE disagreement aborts with "fRefCnt was 0" (also real).
//   * the iOS arm must actually RECEIVE the feature: the window arm links every .a in
//     the Skia out dir (so skottie/sksg/skresources need no src/ios.ts change), the
//     include root is the Skia SOURCE tree (modules/skottie/** without the vendored
//     headers), the compile steps carry effectiveDefines(cfg) (ASC_USE_LOTTIE=1 and
//     SK_RELEASE=1), and --target ios is rewritten to native BEFORE validateFeatures.
//     None of that is visible from an example -- each failure mode is a link error.
//
//   node --test --test-name-pattern='lottie/' test/unit/*.ts

import { join } from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { parse } from '../../src/parser.ts';
import { generateC } from '../../src/codegen.ts';
import { RUNTIME_PREAMBLE } from '../../src/runtime.ts';
import { knownFeatures, validateFeatures, effectiveDefines, defaultBuildConfig } from '../../src/build.ts';
import { airManifest } from '../../src/air-app.ts';
import { registerGroup, root, readNorm } from '../harness.ts';

const SRC = `
package {
  import flash.display.Lottie;
  public class Probe {
    public function Probe() { var lt:Lottie = new Lottie(); lt.play(); }
  }
}
`;

export function checkLottie(): string[] {
  const fails: string[] = [];
  let n = 0;
  const ok = (cond: boolean, label: string): void => {
    n++;
    if (cond) { console.log(`PASS  [lottie] ${label}`); } else { fails.push(label); console.log(`FAIL  [lottie] ${label}`); }
  };

  const glue = readNorm(join(root, 'vendor', 'skia_glue.cc'));
  const emitSrc = readNorm(join(root, 'src', 'emit.ts'));
  const symbolsSrc = readNorm(join(root, 'src', 'symbols.ts'));
  const airSrc = readNorm(join(root, 'src', 'air-app.ts'));
  // Assert on what the emitter WRITES OUT, not on comments quoting both forms.
  const emitted = [...emitSrc.matchAll(/this\.line\('((?:[^'\\]|\\.)*)'\)/g)].map((m) => m[1]).join('\n');

  // ---- the gate exists and is spelled the same everywhere ----
  ok(knownFeatures().includes('lottie'), 'lottie must be a known feature');
  validateFeatures(['lottie'], 'native');   // must not throw
  validateFeatures(['lottie'], 'wasm');     // stage 475 rebuilt the wasm Skia with skottie

  // ---- default build: the class does not exist ----
  let threw = false;
  try { generateC(parse(SRC), [], [], undefined, [], undefined, undefined, [], []); } catch (e) {
    threw = true;
    const msg = String((e as Error).message ?? e);
    ok(/Lottie/.test(msg), `default-build error must name the class, got: ${msg}`);
  }
  ok(threw, 'a default build must refuse a reference to Lottie');

  // ---- feature on: the class and its bodies are emitted ----
  const on = generateC(parse(SRC), [], [], undefined, [], undefined, undefined, [], ['lottie']).c;
  ok(on.includes('Lottie_vt'), 'the vtable must be emitted with the feature on');
  ok(on.includes('Lottie_play'), 'play body must be emitted with the feature on');
  ok(on.includes('as_lottie_tick()'), 'the frame boundary must advance playing animations');
  ok(on.includes('sk_lottie_render'), 'the render dispatch must paint through the glue');

  // ---- and a default build names none of it ----
  const plainSrc = SRC.replace(/import[^\n]*\n/, '').replace(/var lt:Lottie = new Lottie\(\); lt\.play\(\);/, 'var n:int = 0;');
  const plain = generateC(parse(plainSrc), [], [], undefined, [], undefined, undefined, [], []).c;
  ok(!plain.includes('Lottie_vt'), 'a default build must not emit a Lottie vtable');
  ok(!plain.includes('as_lottie_tick()'), 'a default build must not call the Lottie tick');
  // The seam's STUB branch is unconditional by design (a Skia-less build stays
  // link-clean), so the name sk_lottie_render does appear -- what must NOT appear is
  // a render-dispatch branch reaching it.
  ok(!plain.includes('as_is(o, &Lottie_vt)'), 'a default build must not have a Lottie render branch');

  // ---- the whole-class gate is the symbols.ts shape, not a member gate ----
  ok(/hasFeature\('lottie'\)/.test(symbolsSrc), 'symbols.ts must gate the class on hasFeature(lottie)');
  ok(/classMap\.set\('Lottie'/.test(symbolsSrc), 'the class must be registered as Lottie');
  ok(/superClass: 'DisplayObject'[\s\S]{0,400}implements: \[\][\s\S]{0,80}\}\);\s*\}/.test(symbolsSrc) ||
     /classMap\.set\('Lottie'[\s\S]*?superClass: 'DisplayObject'/.test(symbolsSrc),
    'Lottie must extend DisplayObject (it is a display-list citizen, not a BitmapData wrapper)');

  // ---- upstream red line: seek before render ----
  const makeIdx = glue.indexOf('int sk_lottie_make(');
  ok(makeIdx > 0, 'sk_lottie_make must exist');
  const makeBody = glue.slice(makeIdx, glue.indexOf('\nint sk_lottie_valid', makeIdx));
  const seekIdx = makeBody.indexOf('anim->seekFrame(0)');
  const storeIdx = makeBody.indexOf('g_lottie_anim.push_back');
  ok(seekIdx > 0, 'construction MUST seek frame 0 (Skottie.h:213: render before seek is UB)');
  ok(seekIdx < storeIdx, 'the initial seek must happen before the handle is handed out');
  // The deprecated normalized seek() is explicitly not used.
  ok(!/anim->seek\(/.test(glue), 'the deprecated normalized seek() must not be used');
  ok(/a->seekFrame\(t\)/.test(glue), 'seekFrame must be the frame-index entry point');
  ok(/a->seekFrameTime\(sec\)/.test(glue), 'seekFrameTime must be the seconds entry point');

  // ---- the seam has both branches, so a Skia-less build stays link-clean ----
  ok(RUNTIME_PREAMBLE.includes('#ifdef ASC_USE_LOTTIE'), 'the seam must be gated on ASC_USE_LOTTIE');
  ok(RUNTIME_PREAMBLE.includes('extern int sk_lottie_make('), 'the backend branch must declare the glue');
  const stubIdx = RUNTIME_PREAMBLE.indexOf('static int sk_lottie_make(');
  ok(stubIdx > 0, 'the stub branch must define sk_lottie_make (link-clean without Skia)');
  ok(/Lottie requires a Skia-linked build/.test(RUNTIME_PREAMBLE), 'the stub must report loudly, not return an empty animation');

  // ---- GC: the playing pool is a root set, the handle is finalized ----
  ok(RUNTIME_PREAMBLE.includes('static void as_lottie_mark_roots(void);'), 'the root walk must be forward-declared');
  const rootsIdx = RUNTIME_PREAMBLE.indexOf('static void gc_mark_internal_roots(void) {');
  const rootsBody = RUNTIME_PREAMBLE.slice(rootsIdx, rootsIdx + 1600);
  ok(rootsBody.includes('as_lottie_mark_roots();'), 'gc_mark_internal_roots must walk the Lottie pool');
  ok(/ASC_final_kind\[i\] = ASC_final_kind\[ASC_final_used - 1\]/.test(RUNTIME_PREAMBLE), 'finalizer table intact');
  ok(/else if \(kind == 2\) as_lottie_final_free\(res\);/.test(RUNTIME_PREAMBLE), 'finalizer kind 2 must release the glue handle');
  ok(/as_final_register_kind\(owner, \(void\*\)\(uintptr_t\)\(h \+ 1\), 2\)/.test(RUNTIME_PREAMBLE),
    'the handle must be registered as h+1 (handle 0 is valid and a NULL resource is dropped)');
  ok(/int h = \(int\)\(uintptr_t\)res - 1;/.test(RUNTIME_PREAMBLE), 'the finalizer must decode h+1 back');
  // dispose must not double-free: it asks as_final_release first.
  ok(/if \(as_final_release\(o, \(void\*\)\(uintptr_t\)\(o->_h \+ 1\)\)\) sk_lottie_free/.test(emitted),
    'dispose must release the registration before freeing (double-free guard)');

  // ---- the ByteArray test walks the super chain ([Embed] assets extend ByteArray) ----
  ok(/as_v_is_inst\(source, \(void\*\)&ByteArray_vt\)/.test(emitted),
    'load must accept ByteArray SUBCLASSES (an exact vtable compare rejects every [Embed] JSON)');
  ok(!/\*\(void\*\*\)source\.ptr == \(void\*\)&ByteArray_vt/.test(emitted),
    'the exact-vtable ByteArray compare must not come back');

  // ---- render/bounds dispatch is feature-gated in the emitter ----
  const gateCount = (emitSrc.match(/this\.symbols\.features\.includes\('lottie'\)/g) ?? []).length;
  ok(gateCount >= 5, `every Lottie emission site must be gated (found ${gateCount}, need 5: bodies, tick, bounds_walk, render_bounds, render dispatch)`);
  ok(/as_is\(o, &Lottie_vt\)/.test(emitted), 'as_render_object_content must have a Lottie branch');
  ok(/as_is\(\(void\*\)o, &Lottie_vt\)/.test(emitted), 'as_bounds_walk must have a Lottie branch');

  // ---- vector, not raster: the render branch must NOT go through a BitmapData ----
  const renderBranch = emitted.slice(emitted.indexOf('} else if (as_is(o, &Lottie_vt)) {'));
  const renderHead = renderBranch.slice(0, 400);
  ok(/sk_lottie_render\(lt->_h, canvas/.test(renderHead), 'the branch must paint straight into the display canvas');
  ok(!/BitmapData/.test(renderHead), 'the render branch must not bounce through a BitmapData (forces CPU raster)');

  // ---- SK_RELEASE alignment: the ODR hazard that aborted on the first load ----
  const skiaCfg = { ...defaultBuildConfig(), defines: ['ASC_USE_SKIA=1'] };
  ok(effectiveDefines(skiaCfg).includes('SK_RELEASE=1'),
    'a Skia-linked build must define SK_RELEASE to match the vendored official-build archives');
  const noSkia = effectiveDefines(defaultBuildConfig());
  ok(!noSkia.includes('SK_RELEASE=1'), 'a build that does not link Skia must not be touched');

  // ---- web link-libs are gated on the feature (payload is downloaded) ----
  ok(/features\.includes\('lottie'\) \? \['skottie', 'sksg', 'skresources'\] : \[\]/.test(airSrc),
    'the web arm must add the three archives only with the feature on');

  // ---- iOS: the feature must reach the arm (the archives live outside the repo, so
  // ---- only the wiring is pinned here -- never the build-tools tree itself) ----
  const iosSrc = readNorm(join(root, 'src', 'ios.ts'));
  const indexSrc = readNorm(join(root, 'src', 'index.ts'));
  ok(/const skiaStems = readdirSync\(skiaOut\)\s*\n\s*\.filter\(\(f\) => f\.endsWith\('\.a'\)\)/.test(iosSrc)
     && /cfg\.linkLibs = \['SDL2', \.\.\.skiaStems\];/.test(iosSrc),
    'the iOS window arm links every .a in the Skia out dir, so skottie/sksg/skresources need no src/ios.ts change');
  ok(/join\(bt, 'skia-src'\),/.test(iosSrc),
    'the iOS include root must be the Skia SOURCE tree (modules/skottie/** resolves without the vendored headers)');
  ok(/if \(!cfg\.defines\.includes\('ASC_USE_SKIA=1'\)\) cfg\.defines\.push\('ASC_USE_SKIA=1'\);/.test(iosSrc),
    'the iOS window arm must define ASC_USE_SKIA=1 (effectiveDefines only adds SK_RELEASE=1 when Skia is linked; a mismatch aborts on fRefCnt)');
  ok(/const defines = \[\.\.\.effectiveDefines\(cfg\), 'ASC_IOS=1', 'main=asc_generated_main'\]/.test(iosSrc)
     && /const defineArgs = defines\.flatMap\(\(d\) => \['-D', d\]\);/.test(iosSrc),
    'the iOS compile steps must carry effectiveDefines(cfg), or ASC_USE_LOTTIE=1 / SK_RELEASE=1 never reach the iOS compile line');
  ok(/const iosMode = \(cfg\.target as string\) === 'ios';\s*\n\s*if \(iosMode\) cfg\.target = 'native';/.test(indexSrc)
     && indexSrc.indexOf("if (iosMode) cfg.target = 'native';") < indexSrc.indexOf('validateFeatures(cfg.features, cfg.target);'),
    '--target ios must be rewritten to native BEFORE validateFeatures, or a native/wasm feature (lottie) is rejected on iOS');

  // ---- the vendored header closure exists (the build must not need a Skia source tree) ----
  for (const h of ['modules/skottie/src/SkottieValue.h', 'modules/skottie/src/animator/Animator.h',
                   'modules/skottie/src/text/TextValue.h', 'modules/skottie/src/text/TextAdapter.h',
                   'modules/skottie/src/text/Font.h', 'modules/skottie/src/text/TextAnimator.h']) {
    ok(readNorm(join(root, 'vendor', 'skia', h)).length > 0, `vendored header must exist: ${h}`);
  }
  // Both archive sets must carry skottie (native was already there; wasm is stage 475).
  // Binary archives: existence + non-zero size, not a text read.
  for (const host of ['macos-arm64', 'wasm']) {
    for (const a of ['libskottie.a', 'libsksg.a', 'libskresources.a']) {
      const p = join(root, 'vendor', 'skia', 'lib', host, a);
      ok(existsSync(p) && statSync(p).size > 0, `${host}/${a} must be vendored`);
    }
  }
  // Windows: the same three archives under the MSVC names (no `lib` prefix, see
  // win32.md §3.2), in BOTH widths — a 32-bit app links the x86 set. Nothing on
  // this macOS host ever runs them, so these names are the only thing that turns
  // a provisioning run that dropped skottie red BEFORE a Windows link does.
  for (const host of ['windows-x64', 'windows-x86']) {
    for (const a of ['skottie.lib', 'sksg.lib', 'skresources.lib']) {
      const p = join(root, 'vendor', 'skia', 'lib', host, a);
      ok(existsSync(p) && statSync(p).size > 0, `${host}/${a} must be vendored`);
    }
  }

  // ---- Windows: the resolver must recognise its own absolute path spellings ----
  // Before this, only a leading '/' counted as absolute: a JSON asset path like
  // "C:\\img.png" or a UNC path got appended to the base, MakeFromFileName returned
  // null, and the layer rendered without the image (no error). as_path_is_abs in
  // src/emit.ts already knew both spellings; the glue has to agree with it.
  const resIdx = glue.indexOf('static SkString sk_lottie_resolve(');
  ok(resIdx > 0, 'sk_lottie_resolve must exist');
  const resBody = glue.slice(resIdx, glue.indexOf('\n}', resIdx) + 2);
  ok(/#ifdef _WIN32[\s\S]{0,300}rel\[0\] == '\\\\'[\s\S]{0,300}rel\[1\] == ':'/.test(resBody),
    'on Windows the resolver must treat drive-letter and UNC paths as absolute (as_path_is_abs parity)');

  // ---- Windows: the native link set carries the three archives ----
  // air-app's native list is platform-independent; the Windows archive names have
  // no `lib` prefix, so a typo/gate there only fails at a real Windows link.
  // Read the manifest the compiler would actually emit for a Windows build.
  const realPlatform = process.platform;
  let winLibs: string[] = [];
  try {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const m = airManifest('vendor', false, true, false, false, 'auto', false, false,
      [], [], [], [], false, false, '64', ['lottie']) as Record<string, unknown>;
    winLibs = (m['link-libs'] as string[]) ?? [];
  } finally {
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
  }
  for (const l of ['skottie', 'sksg', 'skresources']) {
    ok(winLibs.includes(l), `the Windows native link set must carry ${l}.lib (headless too)`);
  }

  // ---- on-stage invalidation: every content-changing site marks render-dirty ----
  // A Lottie changes its pixels WITHOUT any field write, so nothing else invalidates
  // it: the compositor keeps the bake it made when the object was last dirty. Measured
  // on a real window before this was pinned: the picture froze at ~frame 4.5 while
  // currentFrame read 0, the object-level BitmapData.draw(lt) matched the reference
  // byte-for-byte, and two screenshots a second apart had the moving layer in the same
  // place. The headless example cannot see it (BitmapData.draw repaints directly),
  // which is why a whole stage shipped with the animation invisible on stage.
  // Bodies are emitted as `static void Lottie_x(...) {`, and the PROTOTYPES come
  // earlier in the file, so anchor on the definition (with its brace) and cut at the
  // next definition line -- an indexOf on the bare name would land on a prototype.
  const bodyOf = (sig: string): string => {
    const i = on.indexOf(sig);
    if (i < 0) return '';
    const rest = on.slice(i + sig.length);
    const end = rest.search(/\n(static )?(void|double|bool|char\*|Lottie\*|as_value) /);
    return end < 0 ? rest : rest.slice(0, end);
  };
  const advance = bodyOf('void Lottie__advance(void* _this) {');
  ok(advance.includes('sk_lottie_seek_frame(o->_h, f);') && advance.includes('as_mark_dirty((DisplayObject*)o);'),
    'the per-frame advance must mark the object render-dirty (else on-stage playback freezes)');
  ok(/void Lottie_seekFrame\([^)]*\)[^{]*\{[^}]*as_mark_dirty\(\(DisplayObject\*\)o\);/.test(on),
    'seekFrame must mark the object render-dirty');
  ok(/void Lottie_seekTime\([^)]*\)[^{]*\{[^}]*as_mark_dirty\(\(DisplayObject\*\)o\);/.test(on),
    'seekTime must mark the object render-dirty');
  ok(bodyOf('void Lottie_load(void* _this, as_value source, char* basePath) {')
       .includes('as_mark_dirty((DisplayObject*)o);'),
    'load must mark render-dirty (the box and its pixels just appeared)');
  ok(bodyOf('void Lottie_dispose(void* _this) {').includes('as_mark_dirty((DisplayObject*)o);'),
    'dispose must mark render-dirty (the pixels just went away)');
  ok(!plain.includes('Lottie_seekFrame'), 'a default build must not emit a Lottie seekFrame');

  // ---- tickLotties(): the headless twin of the frame boundary's Lottie tick ----
  // A headless example has no frame loop, so without this hook the per-frame
  // advance path -- the one whose missing invalidation froze a PLAYING animation
  // on stage -- could never be asserted (examples/lottie-stage.as pumps it). It
  // must stay gated: a default build has neither the class nor the tick, so the
  // name has to remain unknown there rather than emit a call to a missing symbol.
  const TICK_SRC = `
package {
  public class TickProbe {
    public function TickProbe() { tickLotties(); }
  }
}
`;
  const tickOn = generateC(parse(TICK_SRC), [], [], undefined, [], undefined, undefined, [], ['lottie']).c;
  ok(tickOn.includes('as_lottie_tick()'), 'tickLotties() must pump the Lottie tick with the feature on');
  let tickThrew = false;
  try { generateC(parse(TICK_SRC), [], [], undefined, [], undefined, undefined, [], []); } catch (e) {
    tickThrew = /tickLotties/.test(String((e as Error).message ?? e));
  }
  ok(tickThrew, 'a default build must not know tickLotties() (no Lottie class, no tick)');

  console.log(`[lottie] ${n} checks, ${fails.length} failed`);
  return fails;
}

registerGroup('lottie/', checkLottie);