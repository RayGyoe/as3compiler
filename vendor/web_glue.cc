// web_glue.cc — the C++ -> C bridge for the HTML5 <canvas> window backend.
//
// Where window_glue.cc drives an SDL2 window on desktop, this file drives an
// HTML5 <canvas> in the browser. It exposes the *same* flat extern "C" surface
// (sk_window_show / sk_window_probe_scale / sk_window_get_display_size /
// sk_window_get_display_refresh), so the generated .c stays byte-for-byte
// unchanged — only this glue layer and the build backend (emcc vs cc) differ
// between the native and web targets.
//
// Three replacements over the SDL2 backend:
//   - frame driver: requestAnimationFrame (emscripten_set_main_loop) instead of
//     the blocking SDL_PollEvent loop;
//   - pixel present: Skia raster pixels -> canvas ImageData via EM_ASM, instead
//     of an SDL streaming texture;
//   - input: Emscripten HTML5 pointer/wheel/keyboard callbacks instead of SDL events
//     (keyboard on WINDOW: keyDown/keyUp + committed textInput + blur release).

#include <emscripten.h>
#include <emscripten/html5.h>
#include <cstdio>
#include <cstdint>
#include <cstring>

extern "C" {

int sk_surface_peek_pixels(void* surface, void** pixels, int* rowBytes);
#ifdef ASC_RENDER_GPU
void sk_gr_flush(void);
#endif

// Window state shared by the frame loop and the input callbacks. The surface is
// never owned here (the AS3 side frees it after sk_window_show returns, which on
// web never happens — the main loop runs forever).
static void* g_surface = nullptr;
static int g_pw = 0, g_ph = 0;
// Unlike window_glue.cc there is no window registry: a page owns exactly one
// canvas, so the window id is always 0. The signatures still carry it so the
// generated C is byte-for-byte identical across the two window backends.
static void (*g_on_mouse)(int, double, double, const char*) = nullptr;
static void (*g_on_wheel)(int, double, double, double) = nullptr;
static int (*g_on_redraw)(int) = nullptr;
static uint64_t g_redraw_generation = 0;
static void (*g_on_frame)(int) = nullptr;
static double (*g_on_frame_delay)(int) = nullptr;

// ---- multi-touch (阶段四百八十三 的 web 侧接缝) ----
// The generated C registers ONE process-wide touch callback on BOTH window backends,
// so this file must define the seam or every web build fails to link (measured:
// wasm-ld undefined symbol sk_touch_set_cb / sk_touch_inject). Routing DOM touch
// events into it is M3; until then nothing arrives, and the injection seam says so
// instead of pretending an event was delivered.
static void (*g_on_touch)(int, int, double, double, double, int, int, const char*) = nullptr;
void sk_touch_set_cb(void (*cb)(int, int, double, double, double, int, int, const char*)) { g_on_touch = cb; }
// There is no SDL queue in a browser, so there is nothing to inject INTO: the web arm
// is verified with real DOM touch events (CDP Input.dispatchTouchEvent), and this
// seam keeps reporting that instead of pretending an event was delivered.
int sk_touch_inject(int win, int finger, double x, double y, double pressure, const char* type) {
  (void)win; (void)finger; (void)x; (void)y; (void)pressure; (void)type;
  return -1;
}

// The same modifier bits the native arm hands the generated dispatcher
// (vendor/window_glue.cc SK_MOD_*): 1 ctrl, 2 alt, 4 shift, 8 command.
#define ASC_WEB_MOD_CTRL  1
#define ASC_WEB_MOD_ALT   2
#define ASC_WEB_MOD_SHIFT 4
#define ASC_WEB_MOD_CMD   8

// DOM touch -> the SAME callback the native arm uses, so the generated dispatch
// (gate, hit test, TouchEvent construction, bubbling) is shared byte for byte.
//
// Coordinates are CSS pixels relative to the canvas -- exactly what the mouse
// callback passes, i.e. the browser's analogue of SDL2's logical window points.
//
// pressure is always 1.0: Emscripten's touch struct carries no `force`, and AIR
// documents 1.0 as the value when the device cannot report pressure.
static bool g_touch_has_primary = false;
static long g_touch_primary = 0;
static EM_BOOL on_touch_evt(int eventType, const EmscriptenTouchEvent* e, void* ud) {
  (void)ud;
  if (g_on_touch == nullptr) return EM_TRUE;
  const bool is_down = (eventType == EMSCRIPTEN_EVENT_TOUCHSTART);
  const bool is_up = (eventType == EMSCRIPTEN_EVENT_TOUCHEND || eventType == EMSCRIPTEN_EVENT_TOUCHCANCEL);
  const char* type = is_down ? "touchBegin" : (is_up ? "touchEnd" : "touchMove");
  int mod = 0;
  if (e->ctrlKey) mod |= ASC_WEB_MOD_CTRL;
  if (e->altKey) mod |= ASC_WEB_MOD_ALT;
  if (e->shiftKey) mod |= ASC_WEB_MOD_SHIFT;
  // The browser's Meta key is the Command key. Unlike the macOS native arm it does
  // NOT also set ctrlKey: AIR's ctrlKey rule is platform-specific ("Ctrl or Command
  // on Macintosh, Ctrl elsewhere") and a browser build does not know its host.
  if (e->metaKey) mod |= ASC_WEB_MOD_CMD;
  for (int i = 0; i < e->numTouches && i < 32; i++) {
    const EmscriptenTouchPoint& t = e->touches[i];
    if (!t.isChanged) continue;   // the list holds EVERY active touch, not just this event's
    int primary = 0;
    if (is_down) {
      if (!g_touch_has_primary) { g_touch_primary = t.identifier; g_touch_has_primary = true; primary = 1; }
    } else {
      primary = (g_touch_has_primary && t.identifier == g_touch_primary) ? 1 : 0;
    }
    g_on_touch(0, (int)t.identifier, (double)t.targetX, (double)t.targetY, 1.0, primary, mod, type);
    if (is_up && primary) g_touch_has_primary = false;
  }
  // EM_FALSE => preventDefault: the page must not ALSO synthesize compatibility
  // mouse events for this contact (this backend has no touch->mouse mapping, so a
  // second source of mouse events would double-dispatch), nor scroll/zoom the page.
  return EM_FALSE;
}

// Capability queries (阶段四百八十四). navigator.maxTouchPoints IS the browser's own
// "maximum concurrent touch points", which is exactly what AIR's maxTouchPoints
// means -- so the web arm answers with a real number rather than a placeholder.
// EM_JS, never EM_ASM: inline asm may not share a function with setjmp (see the
// frame-recovery rule in test/unit/transport.ts).
EM_JS(int, sk_touch_max_points, (void), {
  return (navigator.maxTouchPoints | 0);
});
EM_JS(int, sk_touch_supports, (void), {
  return (navigator.maxTouchPoints | 0) > 0 ? 1 : 0;
});
const char* sk_touch_type(void) { return sk_touch_max_points() > 0 ? "finger" : "none"; }

// ---- responsive canvas (the web analogue of a resizable OS window) ----
//
// On a desktop the window manager resizes the window and the glue reports it
// through on_resize: the AS3 side rebuilds the drawable at the new physical size,
// updates stageWidth/stageHeight and dispatches Event.RESIZE. A page has no such
// window manager -- the canvas IS the window -- so without this seam the canvas
// keeps the descriptor's size for the life of the page, and a host that wants a
// different size has only two bad options: show a postage stamp, or CSS-scale the
// bitmap (soft pixels, and pointer coordinates that no longer match what the AS3
// side thinks the stage is).
//
// The page opts in by marking the canvas with data-asc-fill="1" (the page
// writeWebIndex emits does): the CSS box then belongs to the stylesheet
// (100% x 100% of the viewport) and this glue only mirrors the resulting box into
// the stage. Without the attribute the canvas keeps its AIR<width>/<height> box,
// which is what an embedding page that wants a fixed-size surface asks for.
//
// Mirroring is what makes the difference visible: a NO_SCALE stage (asaot3d's
// Stage3DApp) re-lays-out and its Stage3D back buffer follows configureBackBuffer,
// i.e. the app re-renders at the real size instead of being upscaled.
static int g_fill = 0;          // canvas follows its CSS box (data-asc-fill)
static int g_lw = 0, g_lh = 0;  // logical (CSS px) size last reported to AS3
static double g_scale = 1.0;    // device pixels per logical pixel
static void* (*g_on_resize)(int, int, int, int, int, double) = nullptr;

double sk_window_probe_scale(int w, int h, int highdpi, int* pw, int* ph);

// Present the Skia surface to the canvas. Two backends, selected at compile
// time by <renderMode> (efficiency-first — not AIR's "direct = CPU compose +
// GPU blit" split):
//   - cpu/auto: Skia raster surface (CPU compose). Skia's kN32 premultiplied
//     bytes are laid out R,G,B,A on little-endian, exactly canvas ImageData's
//     RGBA layout, so each row copies 1:1 into an ImageData and putImageData
//     presents it.
//   - ASC_RENDER_GPU (direct/gpu): the surface is Ganesh-backed — Skia composed
//     the whole frame into the WebGL2 default framebuffer on the GPU. Present
//     is just a flush; there is no CPU pixel buffer to copy.
static void present_frame(void) {
#ifdef ASC_RENDER_GPU
  sk_gr_flush();
#else
  void* pixels = nullptr;
  int rowBytes = 0;
  if (g_surface == nullptr || !sk_surface_peek_pixels(g_surface, &pixels, &rowBytes)) return;
  int w = g_pw, h = g_ph;
  // Note: EM_ASM code must not contain a top-level comma (the C preprocessor
  // would split it as a macro argument) — hence one `var` per line.
  EM_ASM({
    var src = $0;
    var rowBytes = $1;
    var w = $2;
    var h = $3;
    var canvas = Module.canvas;
    var ctx = canvas.getContext('2d');
    var img = ctx.createImageData(w, h);
    var heap = HEAPU8;
    for (var y = 0; y < h; y++) {
      var row = src + y * rowBytes;
      img.data.set(heap.subarray(row, row + w * 4), y * w * 4);
    }
    ctx.putImageData(img, 0, 0);
  }, (intptr_t)pixels, rowBytes, w, h);
#endif
}

// Display-refresh estimate from the rAF grid.
//
// The browser calls main_loop once per display refresh, but exposes no API for
// that rate: sk_window_get_display_refresh() returns 0 on web (there is no
// browser analogue of SDL_GetDisplayMode), so on_frame_delay never learns the
// panel's period and the pacer has to infer it. The interval between two
// consecutive callbacks *is* the refresh period, because rAF fires on the
// compositor's vsync grid.
//
// Estimator: median of the last kRafRing intervals. A median (not a mean/EMA)
// is what makes this robust — a long callback (GC pause, first-frame font
// raster, tab switch, a dragged window) inflates one or two samples and cannot
// move the median, whereas an EMA would be dragged off for a second or more and
// mis-pick the divisor for that whole window.
static const int kRafRing = 16;
static double g_raf_ring[kRafRing];
static int g_raf_ring_n = 0;   // valid samples so far
static int g_raf_ring_i = 0;   // next write slot
static double g_raf_prev_ms = 0.0;

// Median interval between rAF callbacks, or 0.0 while still warming up.
static double raf_period_ms(void) {
  if (g_raf_ring_n == 0) return 0.0;
  double sorted[kRafRing];
  for (int i = 0; i < g_raf_ring_n; i++) sorted[i] = g_raf_ring[i];
  for (int i = 1; i < g_raf_ring_n; i++) {   // insertion sort, n <= 16
    double v = sorted[i];
    int j = i - 1;
    while (j >= 0 && sorted[j] > v) { sorted[j + 1] = sorted[j]; j--; }
    sorted[j + 1] = v;
  }
  return sorted[g_raf_ring_n / 2];
}

// Counts rAF ticks since the last presented frame (see the pacer below).
static int g_tick = 0;

// Frame diagnostics — compile-time opt-in (`-D ASC_FRAME_STATS=1`), the web
// counterpart of runtime.ts's ASC_FRAME_STATS runtime probe. Publishes a
// per-second summary on window.__ascFrameStats so a harness can read the
// achieved cadence, the callback count, how many callbacks the pacer dropped
// and the time actually spent in on_frame + on_redraw + present. Compiled out
// entirely by default, so the shipped wasm carries no probe.
#ifdef ASC_FRAME_STATS
static double g_fs_t0 = 0.0;
static int g_fs_frames = 0;
static int g_fs_loopcalls = 0;
static int g_fs_skips = 0;
static double g_fs_render_ms = 0.0;
#endif

// One frame: advance the frame clock (ENTER_FRAME + timers), then re-rasterize
// (reflecting any listener-driven mutation) and present. requestAnimationFrame
// replaces SDL_PollEvent as the frame driver; the browser caps the cadence at
// the display refresh rate, so a very high Stage.frameRate simply saturates it.
static void main_loop(void) {
  double now = emscripten_get_now();

  // Update the refresh estimate from consecutive callback timestamps. Samples
  // outside 1..100 ms are implausible for a vsync grid (a 1000 Hz panel up to a
  // 10 Hz one) so they are dropped rather than polluting the window — this is
  // also what keeps a tab-switch stall (~seconds) out of the estimate.
  if (g_raf_prev_ms > 0.0) {
    double d = now - g_raf_prev_ms;
    if (d >= 1.0 && d <= 100.0) {
      g_raf_ring[g_raf_ring_i] = d;
      g_raf_ring_i = (g_raf_ring_i + 1) % kRafRing;
      if (g_raf_ring_n < kRafRing) g_raf_ring_n++;
    }
  }
  g_raf_prev_ms = now;

  double interval = g_on_frame_delay ? g_on_frame_delay(0) : 16.0;
#ifdef ASC_FRAME_STATS
  g_fs_loopcalls++;
#endif

  // Frame pacing on a vsync-driven loop.
  //
  // One rAF tick is one vsync, so the only clock the compositor honors is the
  // tick itself. Pace in *whole ticks*: render every `skip`-th callback, with
  // skip chosen so skip x refresh is as close as possible to the requested
  // interval (Stage.frameRate -> 1000/fr ms).
  //
  // Do NOT compare the requested interval against the raw callback timestamp
  // ("is now past the deadline?"). rAF timestamps jitter around the true vsync
  // — measured on this machine's 120 Hz panel: p50 8.30 ms, p95 9.30 ms for a
  // 8.333 ms period. With `next_tick = now + interval`, a callback landing a few
  // hundred microseconds early fails that test, so its tick is dropped and the
  // next one (a full vsync later) is taken; the loop then alternates drop/take
  // and delivers HALF the rate. Measured on the 120 Hz panel with
  // Stage.frameRate = 120: rAF fired 120x/s but the old pacer presented 66 fps,
  // discarding 55 callbacks/s.
  //
  // This mirrors the native SDL2 backend, whose present step is also vsync-bound
  // (see the comment there: "an explicit frameRate above the display refresh
  // rate is capped to that rate"). A target rate the panel cannot represent
  // (e.g. 24 fps on a 60 Hz panel, needing 2.5 vsyncs) rounds to the nearest
  // achievable divisor, so a request never lands more than half a vsync from its
  // target.
  int skip = 1;
  if (interval > 0.0) {
    double rp = raf_period_ms();
    if (rp > 0.0) {
      skip = (int)(interval / rp + 0.5);
      if (skip < 1) skip = 1;   // target above the refresh rate: every vsync
    }
  }
  if (g_tick >= skip) g_tick = 0;
  int render_now = (g_tick == 0);
  g_tick++;
  if (!render_now) {
#ifdef ASC_FRAME_STATS
    g_fs_skips++;
#endif
    return;
  }

#ifdef ASC_FRAME_STATS
  double t_frame0 = emscripten_get_now();
#endif
  if (g_on_frame) g_on_frame(0);
  int painted = 1;
  if (g_on_redraw) painted = g_on_redraw(0);
  if (painted) present_frame();
#ifdef ASC_FRAME_STATS
  double t_frame1 = emscripten_get_now();
  g_fs_render_ms += (t_frame1 - t_frame0);
  g_fs_frames++;
  if (g_fs_t0 == 0.0) g_fs_t0 = t_frame1;
  if (t_frame1 - g_fs_t0 >= 1000.0) {
    EM_ASM({
      var p = {};
      p.frames = $0;
      p.loopcalls = $1;
      p.skips = $2;
      p.renderMs = $3;
      p.spanMs = $4;
      p.intervalMs = $5;
      p.rafPeriodMs = $6;
      p.skip = $7;
      p.fps = $0 / ($4 / 1000.0);
      window.__ascFrameStats = p;
      if (!window.__ascFrameStatsAll) window.__ascFrameStatsAll = [];
      window.__ascFrameStatsAll.push(p);
    }, g_fs_frames, g_fs_loopcalls, g_fs_skips, g_fs_render_ms, t_frame1 - g_fs_t0,
       interval, raf_period_ms(), skip);
    g_fs_frames = 0; g_fs_loopcalls = 0; g_fs_skips = 0;
    g_fs_render_ms = 0.0; g_fs_t0 = t_frame1;
  }
#endif
}

// Pointer input on the canvas: movement plus the left-button down/up/click gate.
// Coordinates are CSS pixels relative to the canvas, matching SDL2's logical
// window points (the AS3 side maps through align/scale).
static EM_BOOL on_mouse_evt(int eventType, const EmscriptenMouseEvent* e, void* ud) {
  (void)ud;
  if (g_on_mouse == nullptr) return EM_TRUE;
  // Right button (阶段二百八十九): the popup opens from rightMouseDown, exactly as on
  // the native backends. Unlike Cocoa the browser keeps delivering the matching up
  // event, so rightMouseUp/rightClick arrive immediately -- BEFORE the menu's
  // selection, because this backend cannot block (see sk_menu_popup).
  if (e->button == 2) {
    if (eventType == EMSCRIPTEN_EVENT_MOUSEDOWN) {
      g_on_mouse(0, (double)e->targetX, (double)e->targetY, "rightMouseDown");
    } else if (eventType == EMSCRIPTEN_EVENT_MOUSEUP) {
      g_on_mouse(0, (double)e->targetX, (double)e->targetY, "rightMouseUp");
      g_on_mouse(0, (double)e->targetX, (double)e->targetY, "rightClick");
    }
    return EM_TRUE;
  }
  if (eventType == EMSCRIPTEN_EVENT_MOUSEDOWN && e->button == 0) {
    g_on_mouse(0, (double)e->targetX, (double)e->targetY, "mouseDown");
  } else if (eventType == EMSCRIPTEN_EVENT_MOUSEUP && e->button == 0) {
    g_on_mouse(0, (double)e->targetX, (double)e->targetY, "mouseUp");
    g_on_mouse(0, (double)e->targetX, (double)e->targetY, "click");
  } else if (eventType == EMSCRIPTEN_EVENT_MOUSEMOVE) {
    // Hover, dragging and text-selection all ride this one channel, exactly as
    // SDL_MOUSEMOTION does in window_glue.cc; without it the web backend has no
    // hover at all.
    g_on_mouse(0, (double)e->targetX, (double)e->targetY, "mouseMove");
  } else if (eventType == EMSCRIPTEN_EVENT_MOUSELEAVE) {
    // The pointer left the canvas: AIR rolls the window's roll-over state back to
    // its up/out state. The coordinates are deliberately 0,0 -- a leave carries
    // none, and AIR does NOT touch mouseX/mouseY on one, so the AS3 side keeps its
    // last in-window values and ignores these. Kept in step with window_glue.cc's
    // SDL_WINDOWEVENT_LEAVE block: same reserved "mouseLeave" type, same 0,0 (the
    // cursor reset and dirty flag there are SDL-only; on web CSS owns the cursor
    // and the rAF loop presents every frame).
    g_on_mouse(0, 0.0, 0.0, "mouseLeave");
  }
  return EM_TRUE;
}

// Wheel: the browser DOM WheelEvent uses deltaY > 0 = scrolling DOWN, which is
// the OPPOSITE of SDL_MOUSEWHEEL's e.wheel.y (positive = scrolling UP) that
// window_glue.cc forwards. Stage_dispatchWheel on the AS3 side treats delta as
// "positive = scrolling up" (scrollV -= delta), so we negate deltaY here to make
// the web backend match the native convention — otherwise scroll direction flips.
//
// THE UNIT HAS TO MATCH TOO, and it did not until this was fixed: on the SDL side
// one delta unit is ONE NOTCH (Stage_dispatchWheel moves a TextField by one line
// per unit, and the kit's scroll views move `wheelStep` px per unit — the docs say
// "one wheel notch is wheelStep px"), while the DOM reports deltas in whatever
// deltaMode the browser picked: Chrome/Edge send 100 CSS px per notch with
// DOM_DELTA_PIXEL, Firefox sends 3 with DOM_DELTA_LINE, page-mode senders send 1.
// Passing those straight through made a single notch worth 100 x wheelStep = 4000px,
// i.e. "one click and you are already at the bottom" (measured on the published
// page: deltaY 100 -> MouseEvent.delta -100, -3 -> -3, -1 -> -1). Normalise every
// mode to notches so `delta` means the same thing on both backends; the result
// stays FRACTIONAL on purpose, because a trackpad sends a stream of small pixel
// deltas and rounding each to +-1 would turn a glide into a stutter.
static double wheel_notches(const EmscriptenWheelEvent* e) {
  // 3 lines per notch and 100 px per notch are the browser conventions (Chrome's
  // 100 is 3 lines of a 33px default line box); a page-mode delta is one page per
  // notch already. deltaMode is an unsigned long, so compare against the EM_* names.
  if (e->deltaMode == DOM_DELTA_LINE) return e->deltaY / 3.0;
  if (e->deltaMode == DOM_DELTA_PAGE) return e->deltaY;
  return e->deltaY / 100.0;
}

static EM_BOOL on_wheel_evt(int eventType, const EmscriptenWheelEvent* e, void* ud) {
  (void)eventType; (void)ud;
  if (g_on_wheel) g_on_wheel(0, (double)e->mouse.targetX, (double)e->mouse.targetY, -wheel_notches(e));
  return EM_TRUE;
}

// Device pixel ratio backs AIR's <requestedDisplayResolution>high: the offscreen
// surface is sized in physical pixels so text stays crisp, mirroring the SDL2
// high-DPI probe. The browser's window.devicePixelRatio is the authoritative
// scale (the wasm analogue of SDL_GetWindowSizeInPixels).
double sk_window_probe_scale(int w, int h, int highdpi, int* pw, int* ph) {
  double dpr = EM_ASM_DOUBLE({
    return (typeof window !== 'undefined' && window.devicePixelRatio) ? window.devicePixelRatio : 1.0;
  });
  double scale = highdpi ? dpr : 1.0;
  int dw = (int)((double)w * scale);
  int dh = (int)((double)h * scale);
  if (pw) *pw = dw;
  if (ph) *ph = dh;
  return scale;
}

// Primary display size in CSS pixels (Stage.fullScreenWidth/fullScreenHeight).
int sk_window_get_display_size(int* w, int* h) {
  int dw = EM_ASM_INT({ return (typeof window !== 'undefined' && window.screen) ? window.screen.width : 0; });
  int dh = EM_ASM_INT({ return (typeof window !== 'undefined' && window.screen) ? window.screen.height : 0; });
  if (w) *w = dw;
  if (h) *h = dh;
  return (dw > 0 && dh > 0) ? 1 : 0;
}

// The browser has no per-display "usable bounds" the native backend models, so
// the Stage seam answers the same screen size (the canvas, not the screen, is
// the real stage there — see docs/zh-cn/html5-web.md).
int sk_window_get_stage_full_size(int* w, int* h) {
  return sk_window_get_display_size(w, h);
}

// The iOS rule "the stage IS the screen" (G57) has no web analogue: the page's
// canvas is sized by the descriptor / the HTML, not by the display, so this
// answers 0 and the caller keeps the pair it was given. The symbol must exist
// all the same — the generated C calls it under ASC_USE_WINDOW on every target,
// and a native-only definition links clean here and fails at wasm-ld time (the
// seam-parity pin in test/unit/platform.ts exists for exactly that).
int sk_window_stage_size(int* w, int* h) {
  (void)w;
  (void)h;
  return 0;
}

// Multitouch.mapTouchToMouse has no web analogue to switch: the DOM delivers
// touch and mouse events as separate streams and never maps one to the other, so
// there is nothing to filter. The symbol must exist all the same -- the generated C
// calls it under ASC_USE_WINDOW on every target (see the seam-parity pin in
// test/unit/platform.ts).
void sk_window_set_map_touch_to_mouse(int v) { (void)v; }

// The browser exposes no physical display refresh rate, so return 0 and let the
// frame pacer derive it itself: main_loop measures the rAF callback interval and
// paces in whole vsync ticks (see the pacer comment there). Returning a rate
// would not help — the AS3-side deadline pacer has no way to express "every Nth
// vsync", which is the only pacing a compositor honors.
double sk_window_get_display_refresh(int win) { (void)win; return 0.0; }
// No native move loop in the browser: the page compositor owns the drag.
int sk_window_in_move_loop(void) { return 0; }
uint64_t sk_window_redraw_generation(int win) { (void)win; return g_redraw_generation; }

// ---------- display enumeration (flash.display.Screen) ----------
// A page sees exactly one display: the one its window is on. `bounds` stays the
// full screen (window.screen.width/height) so it keeps agreeing with
// Capabilities.screenResolutionX/Y, and `visibleBounds` uses the browser's own
// "available" rectangle, which already excludes the OS taskbar/dock — the same
// distinction AIR draws (measured on adl: bounds 0,0 1800x1169 vs visibleBounds
// 47,39 1753x1130). availLeft/availTop are non-standard but present in Chromium;
// where they are missing the origin falls back to 0.
int sk_display_count(void) {
  return EM_ASM_INT({ return (typeof window !== 'undefined' && window.screen) ? 1 : 0; });
}

int sk_display_bounds(int i, int* x, int* y, int* w, int* h) {
  if (i != 0) return 0;
  int dw = EM_ASM_INT({ return (typeof window !== 'undefined' && window.screen) ? window.screen.width : 0; });
  int dh = EM_ASM_INT({ return (typeof window !== 'undefined' && window.screen) ? window.screen.height : 0; });
  if (dw <= 0 || dh <= 0) return 0;
  if (x) *x = 0;
  if (y) *y = 0;
  if (w) *w = dw;
  if (h) *h = dh;
  return 1;
}

int sk_display_usable_bounds(int i, int* x, int* y, int* w, int* h) {
  if (i != 0) return 0;
  int ux = EM_ASM_INT({ return (typeof window !== 'undefined' && window.screen && typeof window.screen.availLeft === 'number') ? window.screen.availLeft : 0; });
  int uy = EM_ASM_INT({ return (typeof window !== 'undefined' && window.screen && typeof window.screen.availTop === 'number') ? window.screen.availTop : 0; });
  int uw = EM_ASM_INT({ return (typeof window !== 'undefined' && window.screen) ? window.screen.availWidth : 0; });
  int uh = EM_ASM_INT({ return (typeof window !== 'undefined' && window.screen) ? window.screen.availHeight : 0; });
  if (uw <= 0 || uh <= 0) return sk_display_bounds(i, x, y, w, h);
  if (x) *x = ux;
  if (y) *y = uy;
  if (w) *w = uw;
  if (h) *h = uh;
  return 1;
}

// AIR-space Screen rectangles (stage 463): on Windows these are physical pixels,
// but a page's CSS-pixel screen IS the space the browser reports, so the AIR-space
// view aliases the logical queries here (same shape as the macOS alias).
int sk_screen_bounds(int i, int* x, int* y, int* w, int* h) {
  return sk_display_bounds(i, x, y, w, h);
}
int sk_screen_usable_bounds(int i, int* x, int* y, int* w, int* h) {
  return sk_display_usable_bounds(i, x, y, w, h);
}

// Screen.safeArea (AIR 50.0): a page reports no display cut-out, and AIR documents
// that a screen with rectangular corners answers its visibleBounds. (A browser's
// CSS `env(safe-area-inset-*)` is a different thing: it describes the VIEWPORT's
// insets, not a display rectangle in AIR's Screen space.)
int sk_screen_safe_area(int i, int* x, int* y, int* w, int* h) {
  return sk_screen_usable_bounds(i, x, y, w, h);
}

// Screen.contentsScaleFactor (AIR 50.0): the page's device pixel ratio -- the same
// authoritative value the high-DPI probe reads above.
double sk_screen_scale(int i) {
  (void)i;
  double dpr = EM_ASM_DOUBLE({
    return (typeof window !== 'undefined' && window.devicePixelRatio) ? window.devicePixelRatio : 1.0;
  });
  return dpr > 0.0 ? dpr : 1.0;
}

// AIR has no browser runtime and a page cannot enumerate display modes, so the
// Screen getters answer AIR's "not supported" shape (null mode, null modes,
// setting has no effect) rather than a mode built out of window.screen.
int sk_screen_mode_supported(void) { return 0; }
int sk_screen_mode_current(int i, int* w, int* h, int* refreshRate, int* colorDepth) {
  (void)i;
  if (w) *w = 0; if (h) *h = 0; if (refreshRate) *refreshRate = 0; if (colorDepth) *colorDepth = 0;
  return 0;
}
int sk_screen_mode_count(int i) { (void)i; return 0; }
int sk_screen_mode_at(int i, int j, int* w, int* h, int* refreshRate, int* colorDepth) {
  (void)i; (void)j;
  if (w) *w = 0; if (h) *h = 0; if (refreshRate) *refreshRate = 0; if (colorDepth) *colorDepth = 0;
  return 0;
}

// Mirror the canvas' CSS box into the stage (fill mode only). Idempotent and cheap:
// an unchanged box is dropped before it can reach the AS3 side, which matters
// because the browser fires a resize event for changes we caused ourselves
// (window resize, browser zoom, a CSS-driven relayout).
//
// WHY THE SIZE IS RE-READ FROM THE CANVAS AND NOT TAKEN FROM THE EVENT: the event
// reports the viewport, while the stage is the canvas' own box. With data-asc-fill
// they coincide, but a page may pad or inset the canvas, and the box is what the
// pixels have to match.
static void sk_web_canvas_size_changed(int cw, int ch) {
  if (!g_fill || g_on_resize == nullptr) return;
  if (cw <= 0 || ch <= 0) return;
  // Same device-scale rule as the initial sizing (runtime.ts as_window_device_scale):
  // <requestedDisplayResolution>high means physical pixels, otherwise the backing
  // store mirrors CSS pixels and the compositor scales it like any other page.
#ifdef ASC_DISPLAY_HIGH
  int highdpi = 1;
#else
  int highdpi = 0;
#endif
  int pw = 0, ph = 0;
  double scale = sk_window_probe_scale(cw, ch, highdpi, &pw, &ph);
  if (cw == g_lw && ch == g_lh && pw == g_pw && ph == g_ph) return;
  g_redraw_generation++;
  g_lw = cw;
  g_lh = ch;
  g_scale = scale;
  g_pw = pw;
  g_ph = ph;
#ifndef ASC_RENDER_GPU
  // CPU raster path: the 2D context present (present_frame) blits pw x ph pixels
  // into the canvas, so the backing store has to be set here. The GPU path leaves
  // it to sk_surface_gpu_new, which re-sizes the drawing buffer as it re-wraps
  // FBO 0 -- doing it twice would clear the buffer the fresh surface is about to
  // render into.
  EM_ASM({ Module.canvas.width = $0; Module.canvas.height = $1; }, pw, ph);
#endif
  // The AS3 side rebuilds the drawable, re-derives stageWidth/stageHeight and
  // dispatches Event.RESIZE. A NULL return means it could not (an allocation
  // failure); the previous surface is then still installed and keeps presenting
  // at its old size rather than being freed under the frame loop.
  void* s = g_on_resize(0, cw, ch, pw, ph, scale);
  if (s != nullptr) g_surface = s;
}

// Read the canvas' CSS box and push it through. Used both by the resize callback
// and once at startup, so the first presented frame is already the right size.
static void sk_web_sync_canvas_size(void) {
  int cw = EM_ASM_INT({ var c = Module.canvas; return c ? c.clientWidth : 0; });
  int ch = EM_ASM_INT({ var c = Module.canvas; return c ? c.clientHeight : 0; });
  sk_web_canvas_size_changed(cw, ch);
}

static EM_BOOL on_window_resize_evt(int eventType, const EmscriptenUiEvent* e, void* ud) {
  (void)eventType; (void)e; (void)ud;
  sk_web_sync_canvas_size();
  return EM_TRUE;
}

// ---- keyboard transport (阶段五百一十二) ----
// DOM KeyboardEvent -> the SAME g_on_key channel the SDL arm uses, so the generated
// C (ASC_window_on_key -> Stage_dispatchKey / Stage_dispatchText) stays unchanged.
//
// WHY DOM keyCode IS ALREADY THE RIGHT BASE FOR AIR'S keyCode: flash.ui.Keyboard's
// own constants (Keyboard.SEMICOLON 186, LEFTBRACKET 219, BACKQUOTE 192, letters
// 65..90, digits 48..57, F1..F15 112..126, arrows 37..40) ARE the Windows virtual-key
// codes that DOM KeyboardEvent.keyCode reports — unlike SDL's ASCII punctuation
// keycodes. Only Meta (DOM 91/93/224) needs mapping to AIR's COMMAND (15).
//
// charCode comes from e.key (the layout-accurate, shift/AltGr/dead-key-composed
// character string) when key is a single Unicode code point; named keys
// ("Shift", "ArrowLeft", "Dead", "Process") are multi-codepoint strings and get 0
// except the editing keys where AIR mirrors keyCode (Enter 13, Tab 9, Backspace 8,
// Esc 27, Delete 127) — the same table as window_glue.cc's sk_key_map().
//
// textInput is delivered immediately AFTER keyDown on the same thread and drained
// synchronously by ASC_window_on_key through sk_window_text_take(), matching AIR's
// measured order keyDown -> textInput -> change AND Stage_dispatchKey's
// as_key_text_suppressed (a preventDefault()'d keyDown swallows its text).
// Ctrl/Cmd shortcuts and Tab/Enter/IME (keyCode 229) never synthesize textInput.
#define ASC_WEB_MOD_CAPS 16

static void (*g_on_key)(int, const char*, int, int, int) = nullptr;
static char g_web_text[256];
static int g_web_text_len = 0;
static int g_web_key_down[256];   // physical AIR keyCode held (for blur release)
static int g_web_key_sent[256];   // keyCode actually passed to on_key for that key
static bool g_web_caps_lock = false;
static int g_web_is_mac = -1;

static bool web_is_mac(void) {
  if (g_web_is_mac < 0) {
    g_web_is_mac = EM_ASM_INT({
      var p = String(navigator.platform || "") + " " + String(navigator.userAgent || "");
      return p.indexOf('Mac') >= 0 ? 1 : 0;
    });
  }
  return g_web_is_mac != 0;
}

// First UTF-8 scalar of s; *consumed = byte length (0 on empty/invalid sequence).
static uint32_t web_utf8_first(const char* s, int* consumed) {
  *consumed = 0;
  if (s == nullptr || s[0] == 0) return 0;
  const unsigned char* p = (const unsigned char*)s;
  if (p[0] < 0x80) { *consumed = 1; return p[0]; }
  int n = (p[0] & 0xE0) == 0xC0 ? 2 : (p[0] & 0xF0) == 0xE0 ? 3 : (p[0] & 0xF8) == 0xF0 ? 4 : 0;
  if (n == 0) return 0;
  uint32_t cp = p[0] & (0xFF >> (n + 1));
  for (int i = 1; i < n; i++) {
    if ((p[i] & 0xC0) != 0x80) return 0;
    cp = (cp << 6) | (uint32_t)(p[i] & 0x3F);
  }
  if ((n == 2 && cp < 0x80) || (n == 3 && cp < 0x800) || (n == 4 && cp < 0x10000)) return 0;
  *consumed = n;
  return cp;
}

static int web_key_air_code(const EmscriptenKeyboardEvent* e) {
  unsigned long dom = e->keyCode;
  if (dom == 91 || dom == 224 || strcmp(e->code, "MetaLeft") == 0 || strcmp(e->code, "MetaRight") == 0) return 15;
  if (dom == 93 && strcmp(e->code, "ContextMenu") != 0) return 15;
  if (strcmp(e->code, "Fn") == 0) return 14;
  return (int)(dom & 0x7fffffffUL);
}

static int web_key_mod_mask(const EmscriptenKeyboardEvent* e) {
  int m = 0;
  if (e->ctrlKey) m |= ASC_WEB_MOD_CTRL;
  if (e->altKey) m |= ASC_WEB_MOD_ALT;
  if (e->shiftKey) m |= ASC_WEB_MOD_SHIFT;
  if (e->metaKey || (!web_is_mac() && e->ctrlKey)) m |= ASC_WEB_MOD_CMD;
  if (g_web_caps_lock) m |= ASC_WEB_MOD_CAPS;
  return m;
}

// EM_BOOL polarity in emsdk 3.1.44 (library_html5.js registerKeyEventCallback):
// "if (callback(...)) e.preventDefault()" — non-zero (EM_TRUE) PREVENTS default.
static EM_BOOL on_key_evt(int eventType, const EmscriptenKeyboardEvent* e, void* ud) {
  (void)ud;
  if (g_on_key == nullptr) return EM_FALSE;
  const bool down = (eventType == EMSCRIPTEN_EVENT_KEYDOWN);
  if (!down && eventType != EMSCRIPTEN_EVENT_KEYUP) return EM_FALSE;
  // An HTML <input>/<textarea> outside the game (e.g. a page's own search box) owns
  // its keys; let the browser handle them and never swallow their default.
  const int htmlInputFocused = EM_ASM_INT({
    var a = document.activeElement;
    if (!a) return 0;
    var t = a.tagName;
    return (t === 'INPUT' || t === 'TEXTAREA' || a.isContentEditable) ? 1 : 0;
  });
  if (htmlInputFocused) return EM_FALSE;

  const int kc = web_key_air_code(e);
  // 229 = VK_PROCESSKEY (IME composition key): never fire game hotkeys or suppress
  // candidate selection.
  if (kc == 229) return EM_FALSE;

  // charCode: single-codepoint e.key is the composed layout character.
  int consumed = 0;
  const uint32_t cp = web_utf8_first(e->key, &consumed);
  const bool singleChar = consumed > 0 && e->key[consumed] == '\0' && (cp >= 32 || cp == 13 || cp == 9);
  int cc = 0;
  if (singleChar && cp <= 0xFFFF) cc = (int)cp;
  else if (kc == 46) cc = 127;   // Delete: charCode 127 (adl)
  else if (kc == 13 || kc == 9 || kc == 8 || kc == 27) cc = kc;

  const int mod = web_key_mod_mask(e);
  int dispKc = kc;
  if (web_is_mac() && e->altKey && !e->ctrlKey && cc != 0 && kc >= 65 && kc <= 90) dispKc = 0;  // Option+letter (adl)

  const bool isModKey = (kc == 16 || kc == 17 || kc == 18 || kc == 15 || kc == 14);
  // Never preventDefault browser shortcuts (Ctrl+R/F5/F12, Cmd+...), or Ctrl+Tab.
  const bool browserShortcut = (e->ctrlKey && !e->altKey) || e->metaKey;
  bool prevent = false;
  if (!browserShortcut) {
    if (kc == 9 || kc == 32 || (kc >= 33 && kc <= 40) || kc == 8) prevent = true;
  }
  if (kc == 9) prevent = true;   // Tab: Stage_dispatchKey owns the AS3 focus ring

  if (down) {
    // Collapse modifier auto-repeat (including L/R side overlap), like AIR.
    if (isModKey && kc > 0 && kc < 256 && g_web_key_down[kc]) return prevent ? EM_TRUE : EM_FALSE;
    if (kc == 20 && !e->repeat) g_web_caps_lock = !g_web_caps_lock;
    if (kc > 0 && kc < 256) { g_web_key_down[kc] = 1; g_web_key_sent[kc] = dispKc; }
  }

  g_on_key(0, down ? "keyDown" : "keyUp", dispKc, cc, mod);

  if (down) {
    // Printable commit, excluding Enter/Tab (Stage_dispatchKey handles them and
    // native SDL produces no SDL_TEXTINPUT for them), Ctrl/Cmd accelerators, and
    // Option+letter composition on Mac (native leaves its keyCode 0 text to IME).
    const bool accel = (e->ctrlKey && !e->altKey) || e->metaKey;
    // (Mac Option+letter keyDown reports keyCode 0 per adl, but e.key is ALREADY
    // the composed character — e.g. "å" — so its textInput commit IS delivered.)
    if (singleChar && cp >= 32 && cp != 0x7F && !accel) {
      int n = consumed < (int)sizeof(g_web_text) - 1 ? consumed : (int)sizeof(g_web_text) - 1;
      memcpy(g_web_text, e->key, (size_t)n);
      g_web_text[n] = '\0';
      g_web_text_len = n;
      g_on_key(0, "textInput", 0, 0, 0);
      g_web_text_len = 0;   // already drained synchronously by sk_window_text_take
      g_web_text[0] = '\0';
    }
  } else if (kc > 0 && kc < 256) {
    g_web_key_down[kc] = 0;
  }
  return prevent ? EM_TRUE : EM_FALSE;
}

// Alt-tabbing / switching browser tabs away while a key is held never delivers
// that key's keyUp. Synthesize keyUps for every held key so the AS3 key-state
// table (e.g. asaot3d's Keyboard, Key.isDown loops) never latches a stuck key.
static EM_BOOL on_win_blur(int eventType, const EmscriptenFocusEvent* e, void* ud) {
  (void)eventType; (void)e; (void)ud;
  g_web_text_len = 0;
  g_web_text[0] = '\0';
  if (g_on_key != nullptr) {
    for (int i = 1; i < 256; i++) {
      if (!g_web_key_down[i]) continue;
      g_web_key_down[i] = 0;
      g_on_key(0, "keyUp", g_web_key_sent[i], 0, 0);
    }
  }
  return EM_FALSE;
}

// Present the Skia raster surface in the canvas and run the rAF frame loop until
// the page is closed. Mirrors sk_window_show's signature in window_glue.cc so the
// generated C calls it identically. `w`/`h` are logical size (AIR <width>/<height>),
// `pw`/`ph` the physical pixel size of the surface (from sk_window_probe_scale).
int sk_window_show(void* surface, int w, int h, int pw, int ph, const char* title,
                   int fullscreen, void (*on_mouse)(int, double, double, const char*),
                   void (*on_wheel)(int, double, double, double),
                   void (*on_key)(int, const char*, int, int, int),
                   int (*on_redraw)(int), void (*on_frame)(int),
                   double (*on_frame_delay)(int),
                   void* (*on_resize)(int, int, int, int, int, double),
                   void (*on_close)(int)) {
  (void)on_close;   // a page has no window to close; the tab is the window
  g_surface = surface;
  g_pw = pw;
  g_ph = ph;
  g_on_mouse = on_mouse;
  g_on_wheel = on_wheel;
  g_on_key = on_key;
  g_on_redraw = on_redraw;
  g_on_frame = on_frame;
  g_on_frame_delay = on_frame_delay;
  g_on_resize = on_resize;
  g_lw = w;
  g_lh = h;
  g_scale = (w > 0 && pw > 0) ? (double)pw / (double)w : 1.0;
  g_fill = EM_ASM_INT({
    var c = Module.canvas;
    if (!c) return 0;
    if (c.hasAttribute('data-asc-fill')) return 1;
    return Module.ascFill ? 1 : 0;
  });

  // Size the canvas backing store to the physical pixels but its CSS box to the
  // logical size, so a high-DPI surface presents 1:1 without blur. Also set the
  // document title to the AIR window title. In fill mode the CSS box belongs to
  // the page's stylesheet (100% x 100%), so only the backing store is written
  // here; the first sk_web_sync_canvas_size below sizes it for real.
  EM_ASM({
    var canvas = Module.canvas;
    canvas.width = $0;
    canvas.height = $1;
    if ($4) canvas.style.width = $2 + 'px';
    if ($4) canvas.style.height = $3 + 'px';
    if ($5) document.title = UTF8ToString($5);
  }, pw, ph, w, h, g_fill ? 0 : 1, title ? title : "");

  // Full-screen mirrors Stage.displayState = FULL_SCREEN via the Fullscreen API.
  if (fullscreen) {
    EM_ASM({
      var el = Module.canvas;
      if (el.requestFullscreen) el.requestFullscreen();
    });
  }

  // Pointer/wheel input is registered on the canvas element itself.
  // Touch input on the same canvas element (M3). Registered unconditionally: a page
  // with no touch hardware simply never delivers these events.
  emscripten_set_touchstart_callback("#canvas", nullptr, EM_FALSE, on_touch_evt);
  emscripten_set_touchmove_callback("#canvas", nullptr, EM_FALSE, on_touch_evt);
  emscripten_set_touchend_callback("#canvas", nullptr, EM_FALSE, on_touch_evt);
  emscripten_set_touchcancel_callback("#canvas", nullptr, EM_FALSE, on_touch_evt);
  emscripten_set_mousedown_callback("#canvas", nullptr, EM_FALSE, on_mouse_evt);
  emscripten_set_mouseup_callback("#canvas", nullptr, EM_FALSE, on_mouse_evt);
  emscripten_set_mousemove_callback("#canvas", nullptr, EM_FALSE, on_mouse_evt);
  emscripten_set_mouseleave_callback("#canvas", nullptr, EM_FALSE, on_mouse_evt);
  emscripten_set_wheel_callback("#canvas", nullptr, EM_FALSE, on_wheel_evt);
  // Keyboard on WINDOW (not just #canvas): keys reach the stage whenever the page
  // (or gallery iframe) has focus, without requiring the user to click the canvas
  // first. Canvas still gets tabindex=0 + focus on mousedown so the focus model
  // follows DOM focus. window blur releases any held keys (see on_win_blur).
  emscripten_set_keydown_callback(EMSCRIPTEN_EVENT_TARGET_WINDOW, nullptr, EM_FALSE, on_key_evt);
  emscripten_set_keyup_callback(EMSCRIPTEN_EVENT_TARGET_WINDOW, nullptr, EM_FALSE, on_key_evt);
  emscripten_set_blur_callback(EMSCRIPTEN_EVENT_TARGET_WINDOW, nullptr, EM_FALSE, on_win_blur);
  EM_ASM({
    var el = Module.canvas;
    if (el && !el.__skKeySetup) {
      el.__skKeySetup = true;
      if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '0');
      el.addEventListener('mousedown', function() {
        try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); }
      });
    }
  });
  // Suppress the BROWSER's own context menu on the canvas: a right click belongs to
  // the AS3 side (阶段二百八十九). There is no emscripten_set_contextmenu_callback in
  // emsdk 3.1.44 (checked: system/include/emscripten/html5.h has no "contextmenu"),
  // so the listener is attached directly and preventDefault() keeps the browser menu
  // away. Idempotent: sk_window_show may run again for a re-created stage.
  EM_ASM({
    var el = Module.canvas;
    if (el && !el.__skNoCtxMenu) {
      el.__skNoCtxMenu = true;
      el.addEventListener('contextmenu', function(ev) { ev.preventDefault(); });
    }
  });

  // Resize transport (fill mode): the browser's resize event is what a window
  // manager's resize is to the native backend. Registered before the initial sync
  // so a resize that lands during startup is not missed.
  emscripten_set_resize_callback(EMSCRIPTEN_EVENT_TARGET_WINDOW, nullptr, EM_FALSE, on_window_resize_evt);
  if (g_fill) sk_web_sync_canvas_size();

  // Initial frame (the surface is already rasterized by Stage_showWindow).
  present_frame();

  // Run the loop forever: fps=0 means "follow requestAnimationFrame", and
  // simulate_infinite_loop=1 prevents main() from returning (the web analogue of
  // the SDL2 backend's blocking event loop).
  emscripten_set_main_loop(main_loop, 0, 1);
  return 1;  // unreachable (simulate_infinite_loop keeps the loop running)
}

// ---------- dynamic window API (flash.display.NativeWindow) ----------
// AIR's NativeWindow is a DESKTOP capability: a browser page cannot open extra
// OS windows, so there is no way to honour it here. Following the project's rule
// for platform hard boundaries (never silently degrade), every entry point is
// present — so the generated C still links — but creation fails, which the AS3
// side turns into a thrown Error naming the limitation. The alternative
// (pretending to succeed and drawing into a window nobody can see) would be a
// silent, undetectable lie.
int sk_window_create(int w, int h, const char* title, int resizable, int maximizable, int minimizable,
                     int decorated, int highdpi,
                     int gpu,
                     void (*on_mouse)(int, double, double, const char*),
                     void (*on_wheel)(int, double, double, double),
                     void (*on_key)(int, const char*, int, int, int),
                     void (*on_redraw)(int),
                     void (*on_frame)(int),
                     double (*on_frame_delay)(int),
                     void* (*on_resize)(int, int, int, int, int, double),
                     void (*on_close)(int)) {
  // A browser has no second OS window, so the whole per-window style is moot here;
  // the signature still tracks window_glue.cc's.
  (void)w; (void)h; (void)title; (void)resizable; (void)maximizable; (void)minimizable;
  (void)decorated; (void)highdpi;
  (void)gpu;
  (void)on_mouse; (void)on_wheel; (void)on_key; (void)on_redraw; (void)on_frame;
  (void)on_frame_delay; (void)on_resize; (void)on_close;
  return -1;
}

// ---------- clipboard ----------
// A page's clipboard is asynchronous (navigator.clipboard.writeText returns a
// Promise) and gated on user activation, so it does not fit the synchronous
// set/get seam the AS3 side needs. Left unimplemented and declared in TODO.md:
// on web a copy silently does nothing rather than copying something else.
void sk_clipboard_set_text(const char* text) { (void)text; }
int sk_clipboard_get_text(char* buf, int cap) { (void)buf; (void)cap; return 0; }
// The rest of the clipboard seam (stage 293). available() answers 0, so the AS3
// side reports "this build has no clipboard backend" instead of claiming the value
// reached the system clipboard; has_fmt/get_fmt answer "nothing there".
int sk_clipboard_available(void) { return 0; }
int sk_clipboard_has_fmt(const char* fmt) { (void)fmt; return 0; }
void sk_clipboard_set_fmt(const char* fmt, const void* data, int len) { (void)fmt; (void)data; (void)len; }
int sk_clipboard_get_fmt(const char* fmt, char* buf, int cap) { (void)fmt; (void)buf; (void)cap; return 0; }
void sk_clipboard_clear_fmt(const char* fmt) { (void)fmt; }
void sk_clipboard_clear(void) { }
void sk_window_attach_surface(int id, void* surface, int pw, int ph) { (void)id; (void)surface; (void)pw; (void)ph; }
void sk_window_set_visible(int id, int visible) { (void)id; (void)visible; }
// Cursor shape is the page's business on web (the CSS cursor follows the DOM
// element under the pointer), so the native cursor kind has no effect here; the
// stub exists only so a `--package web` build links against the same glue API.
void sk_window_set_cursor(int id, int kind) { (void)id; (void)kind; }
int sk_window_get_visible(int id) { (void)id; return 0; }
void sk_window_set_title(int id, const char* title) { (void)id; (void)title; }
void sk_window_set_bounds(int id, int x, int y, int w, int h) { (void)id; (void)x; (void)y; (void)w; (void)h; }
void sk_window_get_bounds(int id, int* x, int* y, int* w, int* h) { (void)id; if (x) *x = 0; if (y) *y = 0; if (w) *w = 0; if (h) *h = 0; }
// Frame borders do not exist in a page: the stage IS the window, so the border is
// zero and NativeWindow.bounds and globalToScreen coincide (see the AS3 comment on
// as_window_get_borders).
void sk_window_get_borders(int id, int* top, int* left, int* bottom, int* right) {
  (void)id; if (top) *top = 0; if (left) *left = 0; if (bottom) *bottom = 0; if (right) *right = 0;
}
// A page has no platform window object: there is no HWND and no NSWindow, only a
// canvas owned by the browser and unreachable from here. NULL is the honest
// answer, and FREAcquireNativeWindowHandle turns it into a REPORTED
// FRE_ILLEGAL_STATE (docs/zh-cn/ane.md 3.8) rather than handing an extension a
// pointer it would dereference.
void* sk_window_native_handle(int id) { (void)id; return 0; }
void sk_window_close(int id) { (void)id; }
int sk_window_is_closed(int id) { (void)id; return 1; }
void sk_window_activate(int id) { (void)id; }
void sk_window_minimize(int id) { (void)id; }
void sk_window_maximize(int id) { (void)id; }
void sk_window_restore(int id) { (void)id; }
void sk_window_set_fullscreen(int id, int on) { (void)id; (void)on; }
int sk_window_is_fullscreen(int id) { (void)id; return 0; }
void sk_window_order_front(int id) { (void)id; }
void sk_window_order_back(int id) { (void)id; }
int sk_window_display_index(int id) { (void)id; return 0; }
void sk_window_get_pixel_size(int id, int* pw, int* ph) { (void)id; if (pw) *pw = 0; if (ph) *ph = 0; }
void sk_window_get_client_size(int id, int* lw, int* lh) { (void)id; if (lw) *lw = 0; if (lh) *lh = 0; }
int sk_window_is_active(int id) { (void)id; return 0; }
// The browser owns the window, so it cannot answer "is this page maximized" the way
// a native window manager does (and a page's own fullscreen request is already
// recorded on the AS3 side). -1 means "no opinion": the generated poll then keeps
// whatever NativeWindow.maximize/restore/Stage.displayState wrote. Answering 0 would
// be a lie that overwrites that record on every frame.
int sk_window_os_display_state(int id) { (void)id; return -1; }
void sk_window_set_always_in_front(int id, int on) { (void)id; (void)on; }
// The browser owns the page's compositing: a page cannot ask for a translucent
// window, so there is nothing to apply. The generated C still keeps the flag, and
// the compose step clears to alpha 0, which is harmless — the page background
// shows through exactly as it does for any transparent canvas.
void sk_window_set_transparent(int id, int on) { (void)id; (void)on; }
// NativeWindowInitOptions.type has no browser counterpart (a page's window belongs to
// the browser, no taskbar button to suppress); the as_window_set_type wrapper stubs it.
void sk_window_set_type(int id, const char* type) { (void)id; (void)type; }
// minSize/maxSize and the system move/resize drags have no browser counterpart:
// a page's window belongs to the browser, so there is no frame to size-limit and
// no frame to hand over to the pointer. "No limit" and "the drag did not start"
// are the honest answers; the generated C turns the latter into AIR's `false`
// (Beta 1 note: the browser's window is not scriptable, so this is a platform
// boundary, not a missing feature).
void sk_window_get_limits(int id, int* mnw, int* mnh, int* mxw, int* mxh) {
  (void)id;
  if (mnw) *mnw = 0; if (mnh) *mnh = 0; if (mxw) *mxw = 0; if (mxh) *mxh = 0;
}
void sk_window_set_limits(int id, int mnw, int mnh, int mxw, int mxh) {
  (void)id; (void)mnw; (void)mnh; (void)mxw; (void)mxh;
}
// No window manager, so nothing to clamp against: a zero floor lets minSize answer
// with whatever was written (see the note on sk_window_get_limits above).
void sk_window_limits_floor(int* fw, int* fh) { if (fw) *fw = 0; if (fh) *fh = 0; }
// No OS window exists on web at all, so there is no platform default to report;
// zeros keep the getter honest instead of inventing a window manager's numbers.
void sk_window_limits_default(int* mnw, int* mnh, int* mxw, int* mxh) {
  if (mnw) *mnw = 0; if (mnh) *mnh = 0; if (mxw) *mxw = 0; if (mxh) *mxh = 0;
}
// systemMinSize/systemMaxSize belong to the browser's window too, so like the two
// limits above there is no platform answer to give: a zero pair keeps the getter
// honest rather than inventing a window manager's numbers.
void sk_window_system_limits(int* mnw, int* mnh, int* mxw, int* mxh) {
  if (mnw) *mnw = 0; if (mnh) *mnh = 0; if (mxw) *mxw = 0; if (mxh) *mxh = 0;
}
// No drag latch and no desktop pointer to sample: the page never sees an interactive
// geometry change, so both stay at their "nothing in progress" value.
int sk_window_gesture(int id) { (void)id; return 0; }
int sk_window_pointer_down(void) { return 0; }
int sk_window_start_move(int id) { (void)id; return 0; }
int sk_window_start_resize(int id, const char* edge) { (void)id; (void)edge; return 0; }
// A browser tab's close button is the browser's to own: the page never sees it, so
// there is never a pending request -- but the generated C asks once per frame, so
// the stub has to exist for this backend to link.
int sk_window_take_close_request(int id) { (void)id; return 0; }
// NativeApplication.exit(): ask the frame loop to end. A page cannot end its own
// browser process, but this backend DOES define ASC_USE_WINDOW=1 (src/air-app.ts,
// examples/web/hello-web.build.json), so the generated C really does compile the
// call -- leaving this a silent no-op would swallow NativeApplication.exit(),
// which the project's "a capability gap is never silent" rule forbids. This is the
// web analogue of window_glue.cc's g_exit_requested flag that ends the SDL pump:
// emscripten_cancel_main_loop() stops the loop sk_window_show started with
// emscripten_set_main_loop(main_loop, 0, 1), whose simulate_infinite_loop=1 is
// what keeps main() from returning.
void sk_window_request_exit(void) {
  emscripten_cancel_main_loop();
}
// Composed-text seam (native window_glue.cc drains SDL_TEXTINPUT/SDL_TEXTEDITING
// through these). on_key_evt fills g_web_text and immediately raises the reserved
// "textInput" callback, which synchronously drains it here into Stage_dispatchText
// — the same one-event-one-commit contract as native's c->text. IME marked-text
// composition (textEditing) is still unimplemented on web: sk_window_text_edit_take
// keeps answering "nothing pending" and sk_window_set_text_input_rect stays a no-op
// (tracked in TODO.md's composition row) — no fake composition events.
int sk_window_text_take(int id, char* buf, int cap) {
  (void)id;
  if (buf == NULL || cap <= 0) return 0;
  buf[0] = '\0';
  int n = g_web_text_len;
  if (n > cap - 1) n = cap - 1;
  if (n > 0) memcpy(buf, g_web_text, (size_t)n);
  buf[n] = '\0';
  g_web_text_len = 0;
  g_web_text[0] = '\0';
  return n;
}
int sk_window_text_edit_take(int id, char* buf, int cap, int* start, int* length) {
  (void)id; (void)buf; (void)cap; (void)start; (void)length; return 0;
}
void sk_window_set_text_input_rect(int id, double x, double y, double w, double h) {
  (void)id; (void)x; (void)y; (void)w; (void)h;
}
// The page's canvas is the only window; the generated boot code uses this id for
// Stage.showWindow, so it must be 0 rather than "none".
int sk_window_main(void) { return 0; }

// ---- flash.desktop menu seam (stage 255) ----
// A browser page has no application menu bar and no Dock, so the whole seam is
// inert here: the AS3 model (flash.display.NativeMenu / NativeMenuItem) still
// works, and NativeApplication.supportsMenu / .supportsDockIcon answer false
// because ASC_HAS_APP_MENU / ASC_HAS_DOCK are 0 outside ASC_USE_WINDOW && __APPLE__.
// These definitions must still EXIST: the generated C references them
// unconditionally under ASC_USE_WINDOW, so leaving them out is a wasm-ld
// "undefined symbol: sk_menu_install_app", not a graceful degradation.
typedef struct sk_menu_item_t { int kind; const char* label; int enabled; int checked; const char* key; int mods; int submenu; int tag; } sk_menu_item_t;
typedef struct sk_menu_t { const char* title; int first; int count; } sk_menu_t;
int sk_menu_supported(void) { return 0; }
// These two are declared `void` in the generated C (src/runtime.ts's menu seam), so
// they must be `void` here too: as `int` wasm-ld reports "function signature
// mismatch: sk_menu_install_app" on EVERY web build (measured 2026-11-13, emcc
// 3.1.44). Harmless while the caller ignores the result, but it is a real type
// disagreement in the one place the wasm linker cannot paper over.
void sk_menu_install_app(const sk_menu_t* menus, int nmenus, const sk_menu_item_t* items, int nitems, int root, void (*cb)(int)) {
  (void)menus; (void)nmenus; (void)items; (void)nitems; (void)root; (void)cb;
}
void sk_menu_install_dock(const sk_menu_t* menus, int nmenus, const sk_menu_item_t* items, int nitems, int root, void (*cb)(int)) {
  (void)menus; (void)nmenus; (void)items; (void)nitems; (void)root; (void)cb;
}
void sk_dock_bounce(int critical) { (void)critical; }
// ---- context-menu popup (阶段二百八十九) ----
// A browser page has no native popup menu, and no thread to block on: the popup is
// a DOM overlay and the selection comes back asynchronously, so
// sk_menu_popup answers 0 (pending) and the generated C polls
// sk_menu_popup_take once per frame. That is a REAL cross-platform difference
// against AIR, where the menu is modal: on the web the rightMouseUp/rightClick that
// follow the menu arrive BEFORE the selection instead of after it. Only the ROOT
// menu's items are rendered (an item whose NativeMenuItem.submenu is set shows as a
// plain, inert row) -- nested popups are registered as a web divergence in TODO.md.
//
// The picked tag lives in window.__skMenu (a plain JS object) so no C function has to
// be exported back to JS: `done`/`result` are the handshake, result -1 = dismissed.

static void sk_menu_dom_init(void) {
  // Plain emscripten_run_script with a raw string, not EM_ASM: EM_ASM stringifies its
  // one macro argument, so a top-level comma (an object or array literal, e.g.
  // { items: [], done: 0 }) splits the JS into extra macro arguments and the build
  // fails with "use of undeclared identifier" (measured with emsdk 3.1.44). Commas
  // inside parentheses/strings are safe, top-level ones are not.
  emscripten_run_script(R"SKJS(
(function () {
  if (window.__skMenu) return;
  var m = {};
  m.items = [];
  m.done = 0;
  m.result = -1;
  m.el = null;
  m.outside = null;
  window.__skMenu = m;
  function close() {
    if (m.outside) { document.removeEventListener('mousedown', m.outside, true); m.outside = null; }
    if (m.el && m.el.parentNode) m.el.parentNode.removeChild(m.el);
    m.el = null;
  }
  m.open = function (x, y) {
    close();
    m.items = [];
    m.done = 0;
    m.result = -1;
    var el = document.createElement('div');
    el.style.cssText = 'position:fixed;z-index:2147483647;background:#f5f5f5;border:1px solid #a8a8a8;' +
      'border-radius:5px;box-shadow:0 5px 14px rgba(0,0,0,.28);padding:4px 0;' +
      'font:13px -apple-system,BlinkMacSystemFont,Helvetica,Arial,sans-serif;color:#111;' +
      'min-width:130px;user-select:none;-webkit-user-select:none;';
    el.style.left = x + 'px';
    el.style.top = y + 'px';
    el.addEventListener('contextmenu', function (ev) { ev.preventDefault(); });
    document.body.appendChild(el);
    m.el = el;
  };
  m.add = function (label, enabled, checked, tag) {
    if (!m.el) return;
    var row = document.createElement('div');
    row.textContent = (checked ? '\u2713 ' : '') + label;
    row.style.cssText = 'padding:4px 22px 4px 16px;white-space:nowrap;cursor:default;' +
      (enabled ? '' : 'opacity:.4;');
    if (enabled) {
      row.addEventListener('mousedown', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        m.done = 1;
        m.result = tag;
        close();
      });
    }
    m.el.appendChild(row);
  };
  m.sep = function () {
    if (!m.el) return;
    var hr = document.createElement('div');
    hr.style.cssText = 'height:1px;background:#c8c8c8;margin:4px 0;';
    m.el.appendChild(hr);
  };
  m.show = function () {
    if (!m.el) return;
    // Keep the menu inside the viewport: AppKit does the same on the native side.
    var r = m.el.getBoundingClientRect();
    if (r.right > window.innerWidth) m.el.style.left = Math.max(0, window.innerWidth - r.width) + 'px';
    if (r.bottom > window.innerHeight) m.el.style.top = Math.max(0, window.innerHeight - r.height) + 'px';
    // The press that opened the menu is still in flight: an outside-click listener
    // installed now would fire for it, so install it on the next turn.
    setTimeout(function () {
      if (!m.el) return;
      m.outside = function (ev) {
        if (m.el && m.el.contains(ev.target)) return;
        m.done = 1;
        m.result = -1;
        close();
      };
      document.addEventListener('mousedown', m.outside, true);
    }, 0);
  };
})();
)SKJS");
}

int sk_menu_popup(int win, const sk_menu_t* menus, int nmenus, const sk_menu_item_t* items, int nitems, int root, double x, double y, int* tag, double* outx, double* outy) {
  // A page owns one canvas: the window id is always 0 and unused here.
  (void)win; (void)menus; (void)nmenus;
  if (tag != NULL) *tag = 0;
  // Never used: this backend answers "pending", so the dismissal point the emitter
  // replays the right release at is not asked for here. The browser has already
  // delivered rightMouseUp/rightClick by then (that is the documented divergence).
  if (outx != NULL) *outx = x;
  if (outy != NULL) *outy = y;
  if (items == NULL || root < 0 || root >= nmenus) return 0;
  sk_menu_dom_init();
  EM_ASM({ window.__skMenu.open($0, $1); }, x, y);
  int first = menus[root].first;
  for (int i = 0; i < menus[root].count; i++) {
    int k = first + i;
    if (k < 0 || k >= nitems) break;
    if (items[k].kind == 1) { EM_ASM({ window.__skMenu.sep(); }); continue; }
    EM_ASM({ window.__skMenu.add(UTF8ToString($0), $1, $2, $3); },
           items[k].label != NULL ? items[k].label : "", items[k].enabled, items[k].checked, items[k].tag);
  }
  EM_ASM({ window.__skMenu.show(); });
  return 0;  // pending: resolved by sk_menu_popup_take from a later frame
}

int sk_menu_popup_take(int* tag) {
  if (tag != NULL) *tag = 0;
  // -2 = "not open / still open", anything else is the outcome.
  int code = EM_ASM_INT({
    if (!window.__skMenu || !window.__skMenu.done) return -2;
    return window.__skMenu.result | 0;
  });
  if (code == -2) return 0;
  EM_ASM({ window.__skMenu.done = 0; window.__skMenu.result = -1; });
  if (tag != NULL) *tag = code > 0 ? code : 0;
  return 1;
}
// autoExit: a page cannot "exit", and the requestAnimationFrame loop is owned by
// the host, so there is nothing to keep alive here. Accepted and ignored.
void sk_window_set_auto_exit(int on) { (void)on; }
// DockIcon.bitmaps: a browser tab has no Dock icon. Exists only so a build that
// flips ASC_HAS_DOCK_IMAGE later still links.
void sk_dock_set_icon_image(const void* argb, int w, int h) { (void)argb; (void)w; (void)h; }

}  // extern "C"
