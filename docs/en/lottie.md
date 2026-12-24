# Lottie vector animation (E2 — ✅ implemented, opt-in `--features lottie`)

> **Status: done (stage 475, v0.4.456).** `flash.display.Lottie` is implemented on native, web and
> iOS: `examples/lottie.as` passes **36 assertions** (macOS hardware), the web arm passes the same
> **36/36 in a browser with empty stderr**, and the iOS arm passes the same **36/36 on both the
> Simulator and the device with exit 0**. In a default build **the class does not exist at all**
> (whole-class gate), so the symbol surface stays byte-for-byte AIR.
>
> **The acceptance baseline is not `adl`**: AIR has no vector-animation player, so there is no runtime
> to reconcile against. The baseline is **Skottie's own rendering**
> (`temp/lottie-probe/ref.cc` drives `Animation` directly and writes one PNG per frame); the expected
> values are that reference's pixels at the same frame indices. How the baseline was built, and the
> traps hit on the way, are in §8.
>
> This document's predecessor is the 4-line design plan in [`enhancements.md`](enhancements.md) §4.2;
> the criteria and the five admission standards remain those of that document's §1/§2.

---

## 1. The criterion and the positioning

### 1.1 Why this is an enhancement

AIR's `flash.display` has **no vector-animation player**: `Loader` accepts only SWF/JPG/PNG/GIF,
`MovieClip`'s timeline comes from SWF baking, and there is no "read a Bodymovin JSON and play it" API.
So Lottie is **structurally outside AIR**, not "AIR is missing a member".

The key difference from FFI (E11): **Lottie overlaps no existing capability**, and **does not go
through FFI** — it is us integrating an already-linked library via `vendor/skia_glue.cc` plus a narrow
ABI of our own, the same route as SVG/Video/SQLite.

### 1.2 Why it costs an order of magnitude more than SVG (E1)

SVG was cheap because it **needed no new AS3 surface**: `Loader.load → Bitmap` is an existing channel,
and SVG only hangs a magic-byte sniff on the existing decode entry points. Evidence: the 10 "SVG" hits
in `src/symbols.ts` / `src/emit.ts` are **all `svgaplayer` (a third-party AS3 library)**; the SVG
feature itself changes **neither file**.

**Lottie is an animation; `Loader` produces a static `Bitmap` and cannot hold per-frame advance**, so a
new display-object class is unavoidable ⇒ symbols + emit + runtime + render dispatch + frame loop.

**The `Loader.load("*.json")` route does not work.** It was listed as a candidate during planning and
rejected before implementation.

### 1.3 The five admission standards

| # | Standard | How it landed |
|---|---|---|
| a | Outside AIR semantics | AIR has no vector-animation player |
| b | Never silent | feature off ⇒ **the class does not exist**; parse failure throws `Error` carrying Skottie's diagnostic; remote assets are **refused loudly** (§4.4) |
| c | Cross-backend differences stated | both ends supported; text coverage differs by a measured ±4 pixels (§6.6); font injection is a web prerequisite (§7.2) |
| d | Opt-in, default product does not grow | native **zero link-layer change** (the archives were already listed; dead-strip removes them); web's three archives are **gated on the feature** (§7.1) |
| e | Passes DoD | `examples/lottie.as` + 3 assets + `unit: lottie/` 68 pins + bilingual docs + version bump |

---

## 2. Libraries and API

### 2.1 Archives and linking

```
vendor/skia/lib/macos-arm64/libskottie.a      789 936 B   (already present)
vendor/skia/lib/macos-arm64/libskresources.a   29 928 B
vendor/skia/lib/macos-arm64/libsksg.a         150 744 B
vendor/skia/lib/wasm/libskottie.a             755 240 B   (rebuilt in stage 475)
vendor/skia/lib/wasm/libskresources.a          26 190 B
vendor/skia/lib/wasm/libsksg.a                129 082 B
```

- **native**: `src/air-app.ts:745–746`'s `linkLibs` already carried `skottie`/`sksg`/`skresources`
  ⇒ **zero link-layer change**.
- **web**: the three archives did not exist. This stage flipped `skia_enable_skottie` from `false` to
  `true` in `out/wasm/args.gn` and rebuilt (`gn gen` + `ninja`, **1637/1637 steps, exit=0**); skottie's
  gn deps pull sksg/skresources/skshaper/skunicode automatically. The products are vendored into
  `vendor/skia/lib/wasm/`.

### 2.2 The vendored header closure (the build needs no Skia source tree)

`Skottie.h` → `SlotManager.h` → `modules/skottie/src/SkottieValue.h`, while
`vendor/skia/modules/skottie/` originally had **only `include/`**. The full closure was computed with
`clang -H` and **6 src headers** were vendored:

```
modules/skottie/src/SkottieValue.h
modules/skottie/src/animator/Animator.h
modules/skottie/src/text/{Font,TextAdapter,TextAnimator,TextValue}.h
```

`unit: lottie/` pins each one's existence — missing any of them sends the build looking for
`build-tools/skia-src`, a tree that does not exist on a user's machine.

### 2.3 The API used

| Purpose | API |
|---|---|
| Build | `Animation::Builder().setFontManager(...).setResourceProvider(...).setLogger(...).make(data, len)` |
| Draw | `render(SkCanvas*, const SkRect* dst)` |
| Locate | `seekFrame(double)` (**frame index**, fractional) / `seekFrameTime(double)` (**seconds**) |
| Metadata | `duration()` (seconds) / `fps()` / `inPoint()` / `outPoint()` / `size()` / `version()` |
| Assets | `skresources::DataURIResourceProviderProxy` + `CachingResourceProvider` + a custom file provider |

### 2.4 Three upstream red lines (stated in the headers)

1. **`render()` before any `seek()` is UNDEFINED BEHAVIOUR** (`Skottie.h:213–214`).
   ⇒ the glue **seeks frame 0 immediately** after a successful `make`; that is part of construction,
   not something the caller may forget. Missing it shows up as **garbage on the first frame or a
   crash, never as an error**. `unit: lottie/` pins "the seek happens before the handle is handed out".
2. **`seek(SkScalar)` (normalized [0..1]) is deprecated** (`Skottie.h:224`) ⇒ only
   `seekFrame`/`seekFrameTime` are used. A pin asserts `anim->seek(` never appears.
3. **Content is clipped to the intrinsic bounds by default** (when `kDisableTopLevelClipping` is unset).
   That flag is currently **not** set, matching upstream.

---

## 3. Presentation: vector ops painted straight into the display canvas

### 3.1 The decision and its evidence

**Skottie's vector ops are painted directly into the display canvas; no `BitmapData` in between.**

Lottie is vector content; its category is `Shape`/`Graphics`, not `Bitmap`/`Video`:

| Class | Presentation | Landmark |
|---|---|---|
| `Shape` | `as_graphics_paint(canvas, g)` **paints directly** | `src/emit.ts:23921` |
| `Bitmap` | `as_bmd_visible_image(bd)` → SkImage → draw (raster) | the Bitmap branch in `src/emit.ts` |
| `Video` | `as_video_frame()` → the decoder's SkImage → draw (raster) | the Video branch |
| **`Lottie`** | **`sk_lottie_render(h, canvas, 0, 0, w, h)` paints directly** | the Lottie branch of `as_render_object_content` |

The cost of a BitmapData detour is pinned by an explicit rule — `src/runtime.ts:12384`:

> Offscreen bake surface (cacheAsBitmap / auto-bake): **ALWAYS a CPU raster surface, independent of
> the window backend.**

i.e. forced CPU rasterization plus a fixed resolution (blurry when scaled). The video side learned the
same lesson in the same direction: stage 446's zero-copy took 4K 10-bit per-frame CPU from 5.4 ms to
0.13 ms precisely by avoiding readback.

`dst` is the animation's **intrinsic size** placed at the origin, and the display list's transform
matrix scales it ⇒ crisp at any zoom. `examples/lottie.as` pins this with a 2× matrix draw.

### 3.2 The pixel exit comes for free

Users who want pixels use the **existing** `BitmapData.draw(lottie)` — it takes `IBitmapDrawable`, so
any display object works, at zero extra code. **That is not the presentation path, only an
assertion/pixel-readback exit.**

### 3.3 Static frames

`cacheAsBitmap` / auto-bake snapshots live in `DisplayObject._cache_image`. As a DisplayObject, Lottie
participates in that machinery automatically; **no cache was built for it**.

---

## 4. The AS3 surface

### 4.1 Class shape (implemented)

```as3
package flash.display {
    public class Lottie extends DisplayObject {   // exists only with --features lottie
        public function Lottie(source:* = null);
        public function load(source:*, basePath:String = null):void;
        public function play():void;
        public function stop():void;
        public function gotoAndPlay(frame:Number):void;
        public function gotoAndStop(frame:Number):void;
        public function seekFrame(t:Number):void;      // 0-based frame index, fractional
        public function seekTime(seconds:Number):void;
        public function dispose():void;
        public function get duration():Number;         // seconds
        public function get fps():Number;
        public function get totalFrames():Number;
        public function get currentFrame():Number;     // 0-based, fractional
        public function get playing():Boolean;
        public function get animationWidth():Number;   // intrinsic size(), not the scaled width
        public function get animationHeight():Number;
        public function get version():String;
        public var loop:Boolean;                       // default true
    }
}
```

**Whole-class gate**: `src/symbols.ts` registers `classMap.set('Lottie', …)` only inside
`if (this.hasFeature('lottie'))`, the same shape as `Context3DNative` (`:8056`). With the feature off
the name does not exist ⇒ `new Lottie()` is an ordinary unknown-type compile error and
`getDefinitionByName` answers exactly as `adl` does.

### 4.2 Frame units deliberately differ from MovieClip

| | `MovieClip` (AIR) | `Lottie` |
|---|---|---|
| Frame number | `int`, **1-based** | `Number`, **0-based, fractional** |
| Basis | an SWF timeline is discrete frames | `Skottie.h:240`: "Fractional values are allowed and meaningful" |

Sub-frame interpolation is **meaningful semantics** (`0.5` = halfway between the first two frames);
a 1-based int would erase it. AIR has no such class, so there is no alignment obligation — but a
MovieClip migrant **would be off by one frame**, hence this note.

`duration` is in **seconds**, `totalFrames = duration * fps`. `inPoint`/`outPoint` are not exposed (§9).

### 4.3 Playback advance: wall clock, not "one frame per tick"

`as_lottie_tick()` advances at the frame boundary (next to `as_mc_tick()`), and the callback computes
from **real elapsed time**: `f = _frame + dt * fps`. Because `Stage.frameRate` is **one
application-wide value**, counting ticks would make the animation speed follow the app's frame rate
instead of the JSON's fps, which is not Lottie semantics.

At the last frame: `loop` true ⇒ `fmod` wrap; otherwise clamp to the end, `_playing=false`, leave the
playing pool.

### 4.4 Loading and failure

`source` accepts `String` (JSON text) and `ByteArray` (UTF-8 bytes), **including ByteArray subclasses**.
`basePath` resolves the relative asset paths inside the JSON; `null` uses `as_app_dir()` (the
executable's directory).

| Case | Behaviour |
|---|---|
| Feature off | the class does not exist ⇒ compile error |
| Wrong type | throws `Error("Lottie.load: source must be a String or ByteArray")` |
| Invalid JSON | throws `Error` whose text is the first diagnostic Skottie's `Logger` collected |
| Remote asset (`scheme://`, `//host/`) | **refused + reported on stderr** (capped at 5), never silently dropped |
| Empty instance (never loaded) | getters answer 0, `play()` is a safe no-op, no crash |
| `dispose()` twice | safe (`as_final_release` guards; no double free) |

**The first version does not accept a URL as the animation source**: remote loading involves the
transport surface and CORS, which belongs to `flash-net.md`.

"Absolute" for an asset path follows the runtime's `as_path_is_abs` (`/`, a Windows drive letter `C:`,
and a UNC `\\srv\share`). On Windows a drive-letter path taken as relative gets appended to the base,
`MakeFromFileName` then returns null, and Skottie silently drops that layer — which is why the rule is
pinned in `unit: lottie/`.

---

## 5. Implementation structure

| Layer | File | Content |
|---|---|---|
| Named feature | `src/build.ts` `FEATURES` | `lottie`: `ASC_USE_LOTTIE=1`, `targets: ['native','wasm']` |
| C++ glue | `vendor/skia_glue.cc` | the `#ifdef ASC_USE_LOTTIE` block: handle table (tombstone reuse) + 13 `sk_lottie_*` + file asset provider + Logger |
| Runtime seam | `src/runtime.ts` | `extern` / honest-stub dual branch + playing pool `as_lotties` + `as_lottie_tick` + `as_lottie_mark_roots` + finalizer kind 2 |
| Class modeling | `src/symbols.ts` | registered inside `hasFeature('lottie')` |
| Method bodies | `src/emit.ts` | hand-written C definitions + `Lottie_new`/`Lottie_ctor` (after `Video_new`) |
| Render dispatch | `src/emit.ts` `as_render_object_content` | the `else if (as_is(o, &Lottie_vt))` branch |
| Geometry | `src/emit.ts` `as_bounds_walk` / `as_render_bounds` | two Lottie branches (intrinsic size) |
| Frame loop | `src/emit.ts` | `as_lottie_tick()` next to `as_mc_tick()` (gated) |
| Web linking | `src/air-app.ts` | the three archives **gated on `features.includes('lottie')`** |
| **AST/lexer/parser** | — | **zero change** (no new syntax) |

### 5.1 Handles and GC

- A Skottie `Animation` is a **C++ object and never enters the GC heap**. The AS3 side holds only an
  **`int` handle** (after `NetStream._ns_hv`).
- **A playing instance is a permanent GC root** (`as_lottie_mark_roots` is called from
  `gc_mark_internal_roots`). After `stop()` it leaves the pool ⇒ becomes collectable.
- **Finalizer kind 2**: the handle is registered encoded as `(h + 1)` (+1 because handle 0 is valid
  and `as_final_register` drops a NULL resource). When the owner is collected,
  `as_lottie_final_free` decodes it back to `h` and calls `sk_lottie_free`. `dispose()` asks
  `as_final_release` first; a 0 means the collector already released it, so it **does not free again**.

### 5.2 `SK_RELEASE` alignment (a pre-existing latent defect fixed in this stage)

**Symptom**: the very first `new Lottie(...)` aborted:

```
vendor/skia/include/core/SkRefCnt.h:41: fatal error:
  "assertf(this->getRefCnt() == 1): fRefCnt was 0"
```

**Root cause**: every archive under `vendor/skia/lib` is built with `is_official_build=true`
(⇒ `SK_RELEASE`), while Skia's headers **pick `SK_DEBUG` by default** when none of
`SK_DEBUG`/`SK_RELEASE`/`NDEBUG` is set (`SkLoadUserConfig.h:36–42`).
`SkRefCntBase::internal_dispose()` is an **inline virtual**: the release version just `delete this`
(refcount 0), the debug version first restores the refcount to 1 so the destructor's assert passes.
The linker keeps **one** copy across the archive/TU boundary; when the release version wins, the
glue's own destructor assert fires — an **ODR violation**.

**Why it never fired before**: the existing glue only called Skia factories and never defined its own
`SkRefCnt` subclass. Lottie's custom `ResourceProvider` (M2) is **the first one**, so the first load
aborted.

**Fix**: `effectiveDefines()` adds `SK_RELEASE=1` whenever the build links Skia, aligning the whole
build with the archives. **Not** suppressing the assert. `unit: lottie/` pins "present when Skia is
linked, absent otherwise".

---

## 6. Measured record

### 6.1 How the acceptance baseline was built

`temp/lottie-probe/ref.cc`: directly
`Animation::Builder().setFontManager(SkFontMgr_New_CoreText(nullptr))` + `seekFrame(t)` + a raster
surface + `SkPngEncoder`. Compiling it needs only `-I vendor/skia` and the archives.

The asset `examples/lottie-assets/anim.json` (200×200, 30 fps, 60 frames) has three layers, each
pinning one thing:

| Layer | Pins | Reference value |
|---|---|---|
| `static-red` | plain shape rendering | (40,40) = `(255,0,0,255)`, unchanged across frames |
| `moving-green` | linear position interpolation (incl. fractional frames) | frame 30 → x=100; frame 0's x=40 becomes empty |
| `fading-blue` | linear alpha | frames 0/30/45/59.5 → alpha **255/128/64/2** |

Our product reads pixels at the same frame indices and **hits every reference value** (alpha 128/64/2
are exactly equal, not a tolerance coincidence).

### 6.2 The text layer (M3)

Asset `anim-text.json`: white 24px **Arial**, centred at (100,100).

| | White glyph pixels | bbox x | bbox y |
|---|---|---|---|
| Reference (macOS CoreText) | **263** | 60…139 | 83…99 |
| Ours, native | **263** | 60…139 | 83…99 |
| Ours, web (Arial.ttf injected, FreeType) | **259** | **60…139** | **83…99** |

**The bbox is byte-identical on both ends**; the 4-pixel difference is anti-aliasing coverage. So the
example pins the bbox **exactly** and the pixel count with a **±6** band (both ends fall inside).
That tolerance was **set from measurement**, not guessed.

### 6.3 Image assets (M2)

`anim-image.json`: a 4×4 pure-red PNG embedded as `data:image/png;base64,…`, scaled 10× at (100,170).
Measured (100,170) = `0xFFFF0000` and (140,170) fully transparent ⇒ embedded asset decoding and
placement are both correct.

### 6.4 web (M4)

`--target wasm --package web` builds, and a real browser run passes **36/36 with empty stderr**.
Prerequisite: `font-urls` pointing at an injectable TTF (§7.2).

### 6.5 Four traps hit during implementation (all pinned or written into the example)

1. **An `[Embed]` binary asset is a ByteArray SUBCLASS**, so its vtable is not `ByteArray_vt`. An exact
   vtable compare **rejects every embedded JSON**. Fix: `as_v_is_inst(source, &ByteArray_vt)` walks the
   super chain.
2. **A text layer needs the JSON's `fonts.list`** (`fName` must equal the text layer's `f`). Without it
   Skottie logs `Unknown font: "Helvetica"` and **drops the whole text layer** — the picture looks
   fine, there is just no text.
3. **`BitmapData.draw` ignores the source object's own placement transform** (AIR's rule: the runtime
   zeroes x/y/scale/rotation/matrix before drawing and restores them after). So "set `scaleX=2` then
   draw" does **not** scale; scaling must go through the `matrix` argument.
4. **`BitmapData.draw` is SourceOver compositing** and does not erase the previous frame. Per-frame
   pixel reads must `fillRect(rect, 0)` first, otherwise the previous frame's ink is still there and
   assertions go falsely red/green.

### 6.6 Cross-backend difference summary

| Item | native | web |
|---|---|---|
| Shapes / interpolation / alpha | byte-identical to the reference | byte-identical to the reference |
| Text bbox | 60…139 / 83…99 | **the same** |
| Text coverage pixels | 263 | 259 (FreeType vs CoreText anti-aliasing) |
| Font source | platform font manager (CoreText / GDI+DirectWrite) | **must inject** a TTF (no system fonts in the sandbox) |
| Archives | already in the link list | rebuilt in this stage + gated |

---

## 7. Cross-backend

### 7.1 Linking

- **native**: zero change (the archives were already at `air-app.ts:745`). Windows uses the same native
  list, but its archive names have no `lib` prefix (`skottie.lib` / `sksg.lib` / `skresources.lib`, see
  [`win32.md`](win32.md) §3.2); both `windows-x64` and `windows-x86` are vendored. CI's `windows-exe`
  job compiles and links `examples/lottie.as` as the backstop (**no runtime run**, see §9).
- **web**: the three archives in `air-app.ts`'s web `link-libs` are **gated on the feature**. Reason: a
  wasm payload is **downloaded**, so "the linker will drop it" is not a good enough reason to put three
  more archives into every default web build (§1.2d).
- **iOS**: both iOS Skia trees (`out/ios-arm64-sim` / `out/ios-arm64`) are built with
  `skia_enable_skottie`, producing `libskottie.a` / `libsksg.a` / `libskresources.a`; `src/ios.ts` needs
  **no change** — the window arm's `skiaStems` enumerates the `.a` files in the out directory, so the
  three archives reach the link line automatically. The iOS include root is the Skia **source tree**
  (`build-tools/skia-src`), so `modules/skottie/**` resolves directly and the 6 vendored headers the
  macOS/web builds need are **not** required here. Measured: both the Simulator and the device window
  arm report `RESULT passed=36 failed=0` with exit 0 (device: iPhone 17 Pro Max / iOS 27.3), and the
  text layer's `count=263 bbox=60,139,83,99` is **byte-identical** to macOS CoreText on both (iOS is
  CoreText + Arial too, so the ±6 band needs no widening). The headless shape works as well:
  `--ios-headless` with this manifest reports the same 36/36 on the Simulator (`applyIosBaseArm`
  sanitizes the link set down to the iOS Skia tree).

### 7.2 The web font prerequisite

The browser sandbox has no system fonts. For a text layer to render, a TTF must be injected through the
manifest's `font-urls`, and its family name must match the JSON `fonts.list`'s `fFamily`. The example
asset deliberately uses **Arial**: macOS CoreText has it, and the repo ships
`examples/web/fonts/Arial.ttf` for injection ⇒ **the same asset renders on both ends**.

With no font injected the text layer does not render (Skottie logs `Unknown font`) — that is a
**platform boundary**, not a defect, and matches `TextField`'s web rule
([`html5-web.md`](html5-web.md) §3).

### 7.3 Reproducing the wasm Skia rebuild

```bash
cd build-tools/skia-src
# out/wasm/args.gn: skia_enable_skottie = true   (sksg/skresources come via gn deps)
bin/gn gen out/wasm
ninja -C out/wasm skia skottie sksg skresources skparagraph skshaper skunicode
cp out/wasm/lib{skottie,sksg,skresources}.a ../../as3compiler/vendor/skia/lib/wasm/
```

Measured **1637/1637 steps, exit=0**. `svg` stays off (expat is not built), unrelated to this feature.

---

## 8. Regression and pins

| Layer | Content |
|---|---|
| `examples/lottie.as` | **36 assertions**: metadata / three layers' per-frame pixels / fractional frames / seekTime / vector scaling / play-stop-goto state machine / idempotent dispose / embedded image asset / text bbox and coverage / three failure paths / empty-instance safety |
| `examples/lottie.build.json` | the native manifest, `features: ["lottie"]` |
| `test/examples.ts` | `'lottie.as': ['--manifest', …]` (web is not in the concurrent pool: it needs emsdk + an HTTP server, and was verified separately on real hardware) |
| `unit: lottie/` (`test/unit/lottie.ts`) | **68 pins**: feature registered and valid on both targets / default build has no class and no render branch / with it on: vtable + bodies + tick + render / the whole-class gate shape / **seek before the handle is handed out** / deprecated seek unused / seam dual branch and loud stub / GC root walk / finalizer kind 2 and the h+1 encoding / dispose double-free guard / **ByteArray via the super chain** / four emission sites gated / the render branch does not go through BitmapData / **SK_RELEASE alignment** / web archives gated / 6 vendored headers / four archive sets (macOS+wasm, Windows x64+x86) / **Windows absolute-path resolution** / **Windows native link set carries the three archives** / **iOS arm reachable** (out-dir `.a` enumeration / Skia source-tree include root / pushes `ASC_USE_SKIA=1` / compile line carries `effectiveDefines(cfg)` / `--target ios` rewritten before `validateFeatures`) |

Re-run one group: `node --test --test-name-pattern='lottie/' test/unit/lottie.ts`

**The same landmine, fixed in the pins**: `test/unit/build.ts`'s `build/Features` also used **`lottie` as
the "unknown name" counter-example** (the same trap as `compile.md`'s prose), so those 3 pins went red the
moment the feature landed. They now use the typo `sgg`, and the expected `knownFeatures()` list includes
`lottie`. **A planned name must never serve as the "unimplemented" counter-example**: once it lands, the
prose and the pins would both tell the user that a now-valid name is rejected.

---

## 9. Explicitly not done / not implemented (reported honestly)

| Item | Status |
|---|---|
| A remote URL as the animation source | **not done** (belongs to the transport surface, `flash-net.md`) |
| Remote image/font assets | **refused and reported** (stderr capped at 5) |
| Lottie expressions (`ExpressionManager`) | **not done**; that part of an expression-bearing asset has no effect |
| `SlotManager` dynamic slots / `SkottieProperty` runtime property editing | **not done** |
| `MarkerObserver` marker callbacks / `PrecompInterceptor` | **not done** |
| Exposing `inPoint`/`outPoint` | **not done** (assets with a non-zero inPoint still to be evaluated) |
| Bit fields / `#pragma pack` struct semantics | not applicable (Lottie has no struct surface) |
| `kDisableTopLevelClipping` | **not set**, matching upstream's default |
| Cross-thread callbacks | not applicable (no callback surface) |
| Windows real hardware | **runtime not verified on hardware**: CI covers compile + link (`windows-exe` in `.github/workflows/test.yml` builds `examples/lottie.as` without `--run`), and `unit: lottie/` pins both Windows archive sets and the native link set; runtime pixels and the text layer await hardware — checklist row 28 in [`win32.md`](win32.md) §5 |

---

## 10. File index

| File | Relationship |
|---|---|
| [`enhancements.md`](enhancements.md) §4.2 | the E2 list row and criterion |
| [`enhancements.md`](enhancements.md) §1.4 | named-feature rules; `lottie` is the seventh name |
| [`compile.md`](compile.md) §3.4.2 | **the feature table now has a `lottie` row**; the unknown-name error example's `known:` list includes it |
| [`skia.md`](skia.md) | Skia integration and backends |
| [`html5-web.md`](html5-web.md) §3 / §7 | web font injection and the wasm Skia rebuild |
| [`video.md`](video.md) §16.13 | the zero-copy presentation lesson (cited as evidence in §3.1) |
| [`ffi.md`](ffi.md) | the other enhancement plan. **Lottie does not go through FFI** |
| `src/air-app.ts:745` | native linkLibs (already carried the three archives) |
| `src/build.ts` `FEATURES` / `effectiveDefines` | feature registration / **SK_RELEASE alignment** |
| `src/symbols.ts` `hasFeature('lottie')` | the whole-class gate |
| `src/emit.ts` `as_render_object_content` / `as_bounds_walk` / `as_render_bounds` | the three Lottie branches |
| `src/runtime.ts:12384` | the bake surface is always CPU raster (the evidence against a BitmapData detour) |
| `vendor/skia_glue.cc` `ASC_USE_LOTTIE` block | the glue and its 13 `sk_lottie_*` |
| `temp/lottie-probe/ref.cc` | **the reference-rendering baseline** (AIR has no oracle) |