# Lottie vector animation (E2 — ✅ implemented, opt-in `--features lottie`)

> **Status: done (stage 475, v0.4.456; Windows hardware closure in stage 489).**
> `flash.display.Lottie` is implemented on native, web and iOS: `examples/lottie.as` passes
> **36 assertions** (macOS hardware), the web arm passes the same **36/36 in a browser with empty
> stderr**, the iOS arm passes the same **36/36 on both the Simulator and the device with exit 0**,
> and Windows x64 hardware passes the same **36/36** (v0.4.471). In a default build **the class does
> not exist at all** (whole-class gate), so the symbol surface stays byte-for-byte AIR.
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

### 3.4 CPU or GPU: it follows the window backend, Lottie has no switch of its own

`sk_lottie_render()` in `vendor/skia_glue.cc` is a one-line passthrough — `a->render((SkCanvas*)canvas, &dst)`.
Skottie's vector ops are painted into **whatever canvas the compositor hands it**, so whether rasterisation
happens on the CPU or the GPU is decided by the **window backend**, not by `--features lottie`:

| Situation | canvas | Where Lottie rasterises |
|---|---|---|
| window `<renderMode>cpu</renderMode>` | CPU raster surface + streaming texture | CPU |
| window `<renderMode>direct</renderMode>` / `gpu` (`ASC_RENDER_WINGPU`: Windows D3D12 / macOS Metal / web WebGL2) | GPU-backed surface (shared `GrDirectContext`) | GPU (Skia's GPU backend) |
| headless (`stage.render` / `BitmapData.draw` / `lottie.as` / `lottie-stage.as`) | CPU raster surface | CPU |
| **bake surface** (auto-bake / `cacheAsBitmap`) | **always CPU raster** (§3.1) | CPU |

A playing Lottie **dirties itself every frame** (§6.7), and auto-bake drops an object that moves every frame
back to live, so a playing animation is painted straight into the window canvas — on the GPU in a GPU build;
only an explicit `cacheAsBitmap`, or a still animation that got auto-baked, goes through that always-CPU
bake bitmap. The GPU measurement is in §6.9.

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
| Ours, native (macOS) | **263** | 60…139 | 83…99 |
| Ours, web (Arial.ttf injected, FreeType) | **259** | **60…139** | **83…99** |
| Ours, native (Windows x64, GDI primary) | **278** | **60…139** | **83…99** |
| Reference (Windows x64, Skottie direct + GDI) | **278** | 60…139 | 83…99 |
| Reference (Windows x64, Skottie direct + DirectWrite) | 275 | 60…139 | 83…99 |

**The bbox is byte-identical on all four ends**; the differing pixels are anti-aliasing coverage, not
geometry.

Windows' 278 is **not a rendering deviation of ours**: `temp/lottie-probe/ref.cc` drives Skottie
**directly** on the same machine (GDI font manager — the same primary tier the glue's `SkAirFontMgr`
uses) and is compared byte-for-byte against our `BitmapData.getPixel32` over 200×200 = 40000 pixels:
**0 differing bytes** — for the text layer at f0 and for the shape layer at f0/f30/f45/f59.5, all five
cases. The same comparison against the DirectWrite arm differs in 292 pixels (a different rasterizer,
not a defect); with **no font manager at all** the text layer disappears entirely (count=0), which is
exactly pitfall 2 in §6.5.

So the example pins the bbox **exactly** and the pixel count with a **measured span of 250..290**
(four measured ends: 259 / 263 / 275 / 278). That band was **set from measurement**, not to
accommodate one machine: a dropped layer (0) or a wrong font (hundreds off) still fails. (It used to be
`263 ± 6`, which only covered the macOS and web ends; it was re-derived from all four when Windows was
closed out — see stage 489.)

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

| Item | native (macOS) | native (Windows x64) | web |
|---|---|---|---|
| Shapes / interpolation / alpha | byte-identical to the reference | **byte-identical** to the reference (0/40000 on all 4 frames) | byte-identical to the reference |
| Text bbox | 60…139 / 83…99 | **the same** | **the same** |
| Text coverage pixels | 263 | 278 (GDI; the DirectWrite arm gives 275) | 259 (FreeType vs CoreText anti-aliasing) |
| Font source | CoreText | GDI primary + DirectWrite per-character fallback (`SkAirFontMgr`) | **must inject** a TTF (no system fonts in the sandbox) |
| Archives | already in the link list | both sets vendored (no `lib` prefix) | rebuilt in this stage + gated |

### 6.7 The windowed demo and the "nothing moves on stage" defect (stage 490)

`examples/lottie.as` is **headless**: it only draws a `Lottie` into a `BitmapData` for pixel
assertions and never touches `Stage` / `addChild` / a window. So it **cannot tell** a working
display-list Lottie from one whose frame number advances while the compositor keeps presenting a stale
bake. Stage 490 adds `examples/lottie-window/` (`--air-app`, 480×360, x64, CPU raster; click switches
asset / space pauses / arrow keys step / `R` replays), and it **caught a real defect**.

**Symptom**: the AS3-side `currentFrame` advanced on the wall clock and looped correctly, and the
object-level `BitmapData.draw(lt)` matched the reference **0/40000** byte-for-byte -- but the stage
readback at `currentFrame == 0` was identical to the reference's **frame 4.5**, and a consecutive dump,
the next app frame and an explicit `seekFrame(0)` were all byte-identical to each other. Two real system
screenshots about a second apart had the static red block in the same place **and the moving green block
in exactly the same place** (both `bbox=328,364,386,422`); the blue block was absent.

**Root cause**: a Lottie changes its own **pixels** without any field write (`x/y/bitmapData/text`…),
so no setter ever calls `as_mark_dirty` on its behalf -- and `as_mark_dirty` is precisely the path that
invalidates the object's own bake and every ancestor's. Stage 475's emission had **not one** such call
(`Lottie__advance` / `seekFrame` / `seekTime` / `load` / `dispose` only moved the handle), so the
compositor held on to whatever bake existed when the object was last dirty.

**Fix**: one `as_mark_dirty((DisplayObject*)o)` at each of the five content-changing sites (advance /
`seekFrame` / `seekTime` / `load` where the content appears / `dispose` where it disappears).
`as_mark_dirty`, not `as_mark_moved`: the latter invalidates only the ancestors and keeps the object's
own bake, which is the saving meant for a **pure translation** (content unchanged) -- here the content
itself changed.

**Measured after the fix** (same machine, same reference baseline, stage frames compared after
compositing over the background):

| Comparison | Differing pixels |
|---|---|
| stage dump f0 vs reference f0 | **0 / 40000** (opaque 4100/4100, clear 35900/35900 byte-identical) |
| stage dump f30 vs reference f30 | **0 / 40000** |
| text layer, stage f0 | opaque 4378/4378 and clear 35256/35256 byte-identical; edge 366/366 within ±1 (max channel delta 1) |
| background outside the box | 0 differences |

Two real system screenshots about a second apart: the moving green block's x went from `437..472` to
`410..446` (y unchanged) while the static red block's bbox was identical in both -- **the on-screen
picture really does move**. The dump that used to fit frame 4.5 now fits frame 0 with 0 differences.

**Why the headless example could not see it**: `BitmapData.draw(lt)` repaints directly and never goes
through the compositor's bake-and-invalidate path, so stage 475's 36 green assertions shipped the defect
anyway. The windowed demo's automated coverage is **compile + link** (the suite opens no window; it is
staged in scratch like `touch/`, because `--air-app` regenerates the build.json beside the descriptor,
and the assets are staged next to the fixture to preserve the `../../lottie-assets` depth); the on-screen
motion is verified by hand (two screenshots plus a stage-level pixel readback). `unit: lottie/` grew from
68 to **74 pins** for this (each of the five content-changing sites pinned for render invalidation, and a
default build must still not emit `Lottie_seekFrame`).

**A compiler gap noted on the way**: `new Assets.anim()` (a cross-file **qualified** `new`) does not pull
`Assets.as` into `--air-app`'s reachability closure, failing with `unknown class 'Assets.anim'`; the demo
works around it by keeping the embedded classes in `Class` fields and calling `new c()`. The gap itself is
**not fixed** and is recorded in `TODO.md`'s `### 遗留待开发`.

(Both were dealt with in stage 491: the qualified-`new` gap is fixed, see §6.8; the demo now runs on GPU
with five assets and switching keys, see §6.9.)

### 6.8 The headless on-stage regression, the qualified-`new` closure, Windows x86 (stage 491)

**Automating the on-stage invalidation.** §6.7's acceptance was a one-off measurement (stage pixel readback
plus real screenshots), and a window cannot be opened by the suite, so stage 491 adds
`examples/lottie-stage.as`: it puts a `Lottie` on a **headless `Stage`**, pumps frames through
`stage.render(...)` (the only offscreen entry point that runs the per-frame fingerprint pass, and therefore the
only one that can reach the auto-baked state), and asserts the **composited** stage
(`BitmapData.draw(stage)` -- the same render walk and the same bakes the window paint uses) after every
content-changing call:

| Content-changing site | Assertion |
|---|---|
| initial (6 static frames ⇒ baked) | f0 red (40,40) / green (40,120) / blue (150,40) byte-identical to the reference geometry |
| `gotoAndStop(30)` | green moved to (100,120) and (40,120) is no longer green (**the bake must be invalidated**) |
| `seekTime(1.0)` | the same, through the seconds entry point |
| `play()` + `tickLotties()` | after the advance the composited pixels differ from the baked frame (2140 pixels changed, measured) |
| `dispose()` | neither red nor green is painted on the composited stage any more |

**The pin has teeth**: with the five `as_mark_dirty` calls temporarily removed from `src/emit.ts` the example
goes red on the second assertion (`FAIL f30 green moved = 0 (expected 4278255360)` -- the composited result
stayed on the frame it was baked at), and it is green again once they are restored.

**`tickLotties()`**: a new headless test hook (same family as `tickTimers` / `tickFrame` / `tickMovieClips`) that
pumps exactly what the window frame boundary pumps in `Stage_dispatchFrame` (`as_lottie_tick()`). **Feature
gated**: a default build has neither the class nor the tick, so the name must stay unknown there (pinned: a
default build compiling `tickLotties()` must report `undefined variable 'tickLotties'`). Without it a headless
example can never reach the per-frame advance path -- the very path that froze a playing animation on stage.

**The qualified-`new` reachability gap (fixed)**. `new Assets.anim()` reads the **Class VALUE** `Assets.anim`
holds, so the dotted name is not an FQN: resolving only the whole name finds nothing and the qualified
`Assets.as` never enters `--air-app`'s compile face (`unknown class 'Assets.anim'`). Fix: the `New` branch now
also collects **every qualifier prefix** (`Assets.anim` → `Assets`, `a.b.C` → `a.b` + `a`) as reference edges
(new helper `qualifierPrefixes`, `Vector.<T>` forms skipped); a dotted prefix only ever matches an exact FQN in
`resolveInto`, so no same-short-name class can be dragged in. Pinned by `unit: reach/qualified-new-member`
(including attribution: with the `new` line removed and only the `import` left, the qualifier class must drop;
removing the fix turns the group red). `examples/lottie-window/` is back to a direct `new Assets.anim()`, and a
real run confirms the stage still animates (two screenshots: the moving layer's x went `441..478` → `419..454`).

**Windows x86 on real hardware**: `examples/lottie.as` compiles, links and runs with `architecture: "32"`
(`i686-pc-windows-msvc`, the produced binary is `IMAGE_FILE_MACHINE_I386`) at **36/36**; the text layer reads
`count=278 bbox=60,139,83,99`, byte-identical to x64/GDI. The windowed demo was only run on x64 (the compositor
path is bit-width independent and was not repeated on x86).

### 6.9 The windowed demo on GPU, five assets and animation switching (stage 491, continued)

**Current demo**: `examples/lottie-window/`'s descriptor now asks for `<renderMode>direct</renderMode>`
(D3D12 on Windows, Metal on macOS), `Assets.as` embeds **five** assets, and `Main.as` switches between them
while **scaling the intrinsic box to fit** the stage (the two downloaded assets are 609×812 and 512×512 while
the stage is 480×360; vector scaling stays crisp, §3.1).

| Key | Action |
|---|---|
| click / `↓` | next asset |
| `↑` | previous asset |
| `1`–`5` | jump straight to asset N |
| `space` | play / pause (kept across switches) |
| `←` / `→` | step one frame (and pause) |
| `R` | replay from frame 0 |

| # | Asset | Size | fps / frames | Notes |
|---|---|---|---|---|
| 1 | `anim.json` | 200×200 | 30 / 60 | three flat layers (static / moving / fading); what `lottie.as` asserts |
| 2 | `anim-image.json` | 200×200 | 30 / 60 | an embedded base64 image asset |
| 3 | `anim-text.json` | 200×200 | 30 / 60 | a text layer (needs a font) |
| 4 | `Confetti Effects Lottie Animation.json` | 609×812 | 60 / 241 | nested **precomps** (3 top-level layers + 5 precomp assets); no fonts / images / expressions / masks |
| 5 | `Error 404.json` | 512×512 | 60 / 360 | 75 shape layers, no assets |

The last two are downloaded and pure vector: no `fonts` / `chars`, no image asset with a `p`, no `ef`
expressions and no masks, so neither needs any capability listed as not-done in §9.

**Measured (Windows x64, D3D12)**

- **Build**: all five `[Embed]`s resolve (including the file names with spaces), and the compile line carries
  `ASC_RENDER_WINGPU=1` + `ASC_RENDER_D3D=1` + `d3d12`.
- **Switching**: `keybd_event` / `SendKeys` are unreliable on this machine (keys are simply lost when another
  window holds focus), so keys were posted with `PostMessage(WM_KEYDOWN/WM_KEYUP)` after **one click to give
  the window keyboard focus**. The log hits every one: `1`→shapes, `2`→image, `3`→text, `4`→confetti
  (`size=609x812 duration=4.0167 fps=60 frames=241`), `5`→error404 (`size=512x512 duration=6 fps=60
  frames=360`); `↓` / `↑` page forwards and backwards; `space` pauses (`playing=false`); `R` replays
  (`playing=true`, frame counting up from 0).
- **Input probe** (`temp/lottie-probe/keys-probe`, same kind of window as the demo): `↑`38 `↓`40 `←`37 `→`39
  `space`32 `1`49 … `5`53 all arrive with AIR keyCodes; without focusing first **every** injected key is lost
  (a focus problem, not a runtime defect).
- **GPU readback**: `ASC_GPU_DUMP` reads the D3D12 back buffer directly (464×321, which sidesteps desktop
  screenshots being polluted by another window's shadow) and three assets were checked one by one — shapes:
  the background column is `(32,32,32)` throughout, the red / green blocks are **100% filled** and solid
  `(255,0,0)` / `(0,255,0)`, the blue block is alpha-composited; confetti and error404 were confirmed by eye
  (particles, the "Oops! 404" text and the robot all on screen). **GPU and CPU agree**: the "dark gradient at
  the bottom of the green block" seen in an earlier screenshot was another window's shadow over the client
  area — the readback shows a flat green block.

**Two findings reported honestly (neither fixed)**

1. **Punctuation keys report `keyCode` 0**: `[` / `]` only carry a `charCode` (91 / 93).
   `sk_air_keycode` in `vendor/window_glue.cc` maps `a–z`, `0–9` and the named keys only, while
   `src/symbols.ts` already declares AIR's full table (`Keyboard.LEFTBRACKET = 219` /
   `RIGHTBRACKET = 221`, plus `;`=186, `=`=187, `,`=188, `-`=189, `.`=190, `/`=191, `` ` ``=192, `\`=220,
   `'`=222). The AS3 constants exist and the platform mapping does not — which is why the demo uses `↑` / `↓`
   instead of `[` / `]`. The mapping should only be filled in after an `adl` check (§2.4).
2. **Stage vs client size ⇒ a white band on the right**: the descriptor's `<width>480</width><height>360</height>`
   is the window size **including chrome**; the client area measures 464×321 (the D3D12 swapchain is 464×321
   too), yet `stage.stageWidth/Height` still report 480×360. Content is scaled by `321/360` and **aligned to
   the top-left**, leaving about 36 px unpainted on the right, which is pure white `(255,255,255)` in both the
   screenshot and the GPU readback. **CPU and GPU behave identically** (the CPU screenshot's dark background
   also stops at about 427 logical pixels), so this is a window-sizing issue, unrelated to Lottie.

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
  CoreText + Arial too, so it lands on the same value as macOS). The headless shape works as well:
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
| `examples/lottie-window/` | the windowed demo (`--air-app` + `--features lottie`); **automated coverage is compile + link only**, the on-screen motion is verified by hand (two screenshots + a stage-level pixel readback, §6.7) |
| `examples/lottie-stage.as` + `lottie-stage.build.json` | the **headless on-stage regression** (§6.8): a headless `Stage` pumped with `stage.render` into the auto-baked state, asserting the composited stage pixels after `gotoAndStop` / `seekTime` / `play`+`tickLotties` / `dispose`; red without the five dirty marks |
| `unit: lottie/` (`test/unit/lottie.ts`) | **76 pins**: feature registered and valid on both targets / default build has no class and no render branch / with it on: vtable + bodies + tick + render / the whole-class gate shape / **seek before the handle is handed out** / deprecated seek unused / seam dual branch and loud stub / GC root walk / finalizer kind 2 and the h+1 encoding / dispose double-free guard / **ByteArray via the super chain** / four emission sites gated / the render branch does not go through BitmapData / **SK_RELEASE alignment** / web archives gated / 6 vendored headers / four archive sets (macOS+wasm, Windows x64+x86) / **Windows absolute-path resolution** / **Windows native link set carries the three archives** / **iOS arm reachable** (out-dir `.a` enumeration / Skia source-tree include root / pushes `ASC_USE_SKIA=1` / compile line carries `effectiveDefines(cfg)` / `--target ios` rewritten before `validateFeatures`) / **each of the five content-changing sites marks render-dirty** (`advance` / `seekFrame` / `seekTime` / `load` / `dispose`, §6.7) / **`tickLotties()` is feature gated** (pumps `as_lottie_tick()` with the feature on; a default build must report the name as unknown, §6.8) |
| `unit: reach/qualified-new-member` (`test/unit/reach.ts`) | the qualified-`new` closure (§6.8): a dotted `new` must pull the **qualifier prefix** into the compile face, and with only the `import` left the qualifier class must drop (attribution) |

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
| Windows real hardware | **verified on hardware** (stage 489, v0.4.471): `examples/lottie.as` compiles, links and runs on x64 with **36/36**; a byte-for-byte comparison against a same-platform Skottie-direct baseline shows **0 differing bytes** over 40000 pixels; the text layer's coverage is 278 (GDI) / 275 (DirectWrite) with a bbox byte-identical to macOS, and the tolerance band was re-derived from all four measured ends as 250..290 (§6.2). CI's `windows-exe` still only compiles + links (no `--run`) |
| The on-stage (display-list) path | **fixed and measured** (stage 490): content-changing sites that never invalidated the render forced the compositor to keep a stale bake (invisible to the headless example); with `as_mark_dirty` added, the composited stage frames f0/f30 both match the reference at **0/40000**, and real screenshots confirm the moving layer moves (§6.7) |
| `--air-app` reachability closure | **fixed** (stage 491): a cross-file qualified `new Assets.anim()` now also yields an edge for every qualifier prefix (`qualifierPrefixes`), and the demo is back to a direct qualified `new` (§6.8) |
| **Automated** runtime coverage of the on-stage path | **added** (stage 491): `examples/lottie-stage.as` asserts the composited pixels on a headless `Stage` for all five content-changing sites, with teeth (§6.8); the windowed demo stays compile + link |
| Windows x86 runtime | **verified on hardware** (stage 491): `architecture: "32"` (`i686-pc-windows-msvc`) compiles, links and runs `examples/lottie.as` at **36/36**, text layer byte-identical to x64/GDI; the windowed demo was not repeated on x86 |
| The windowed demo on GPU | **measured** (stage 491, continued): with `<renderMode>direct</renderMode>` it compiles, links and runs on D3D12 and animates on screen; `ASC_GPU_DUMP` read the back buffer for shapes / confetti / error404 and the picture matches CPU (§6.9) |
| `keyCode` for punctuation keys | **not done** (measured in stage 491, continued): `[` / `]` and friends only carry a `charCode` on this platform while `Keyboard.*` already declares AIR's full table; the mapping needs an `adl` check first (§6.9) |
| Stage vs client size | **not done** (measured in stage 491, continued): the descriptor's 480×360 includes chrome, the client area is 464×321, yet `stage.stageWidth/Height` still report 480×360 ⇒ content is scaled and top-left aligned, leaving a ~36 px white band; identical on CPU and GPU (§6.9) |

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
| `src/emit.ts` `Lottie__advance` / `Lottie_seekFrame` / `Lottie_seekTime` / `Lottie_load` / `Lottie_dispose` | render invalidation at the five content-changing sites (§6.7) |
| `src/emit.ts` `tickLotties` (`emitGlobalCall`) | the headless test hook that pumps `as_lottie_tick()`, gated on the `lottie` feature (§6.8) |
| `src/reach.ts` `qualifierPrefixes` / the `New` branch | qualifier-prefix reference edges for a qualified `new` (§6.8) |
| `examples/lottie-window/` (`app.xml` / `src/Main.as` / `src/Assets.as`) | the windowed demo (§6.7; GPU, five assets and the switching keys are in §6.9) |
| `examples/lottie-assets/Confetti Effects Lottie Animation.json` / `Error 404.json` | the two downloaded assets (pure vector, §6.9) |
| `examples/lottie-stage.as` / `examples/lottie-stage.build.json` | the headless on-stage regression (§6.8) |
| `temp/lottie-probe/ref.cc` | **the reference-rendering baseline** (AIR has no oracle) |