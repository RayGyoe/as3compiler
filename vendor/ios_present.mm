// iOS present path: Skia pixels -> a CALayer on the SDL window's UIWindow.
//
// Why this file exists: SDL2's UIKit video driver has no framebuffer path at all
// (there is no CreateWindowFramebuffer / UpdateWindowFramebuffer under
// src/video/uikit), and its RENDERER path -- which is what window_glue.cc uses on
// every other platform -- was measured on the Simulator to accept every call
// (SDL_UpdateTexture and SDL_RenderCopy both answered 0, the Skia surface held the
// right pixels) while nothing reached the screen. The standalone probe in
// build-tools/ios-probe had already shown that a UIView + CALayer fed with a
// CGImage does present, so iOS gets its own present path instead of the SDL
// renderer.
//
// The copy is required, not an optimization: Skia rewrites the surface on the
// next frame while CoreAnimation still holds the image.

#import <UIKit/UIKit.h>
#import <QuartzCore/QuartzCore.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// ASC_TRACE_PRESENT=1 answers the two questions a black iOS window leaves open:
// did the host view really land in a visible hierarchy, and did CGImageCreate
// actually hand back an image for layer.contents?
static int asc_trace_present = -1;
static int asc_trace_frames = 0;

static int asc_trace_on(void) {
  if (asc_trace_present < 0) asc_trace_present = (getenv("ASC_TRACE_PRESENT") != NULL) ? 1 : 0;
  return asc_trace_present;
}

typedef struct {
  UIView *view;
  CALayer *layer;
} AscIosHost;

static void asc_free_pixels(void *info, const void *data, size_t size) {
  (void)info;
  (void)size;
  free((void *)data);
}

// The three entry points are declared `extern "C"` in window_glue.cc (which is
// plain C++); defined without it here they would be C++-mangled and never link.
extern "C" {

void *sk_ios_present_attach(void *uiwindow) {
  if (uiwindow == NULL) return NULL;
  UIWindow *win = (__bridge UIWindow *)uiwindow;
  UIView *root = win.rootViewController != nil ? win.rootViewController.view : win;
  if (root == nil) return NULL;

  // C++ new/delete, not calloc/free: under ARC a struct that holds strong
  // Objective-C references has a destructor, and calloc would skip it.
  AscIosHost *host = new AscIosHost();
  // Present through the ROOT view's own layer, not a subview of ours: the probe in
  // build-tools/ios-probe did exactly this and presented on this Simulator, while
  // a subview added here measured to be in the window, unhidden and holding its
  // contents -- yet nothing composited. SDL also owns that view's subview order,
  // so a subview can end up underneath whatever SDL adds later.
  host->view = root;
  host->layer = root.layer;
  // The frame's own geometry is set per frame in sk_ios_present_frame (bounds
  // sized to the frame, top-left pinned to the view's origin). Setting only
  // contentsGravity here measured as bottom-alignment, which cropped the TOP of
  // an oversized stage -- see the comment there.
  // Measured: SDL's window stayed `key=0` under our scene host. SDL2's UIKit
  // driver builds its UIWindow with -initWithFrame:, so in a scene-based app that
  // window is not attached to the active UIWindowScene and cannot become key.
  // Re-parent it onto the foreground-active scene, then make it key.
  UIWindowScene *activeScene = nil;
  for (UIScene *sc in [UIApplication sharedApplication].connectedScenes) {
    if ([sc isKindOfClass:[UIWindowScene class]] &&
        sc.activationState == UISceneActivationStateForegroundActive) {
      activeScene = (UIWindowScene *)sc;
      break;
    }
  }
  if (activeScene != nil && win.windowScene != activeScene) {
    win.windowScene = activeScene;
  }
  [win makeKeyAndVisible];
  if (asc_trace_on()) {
    // 3) window trace: a view can be in a window and unhidden while the WINDOW
    // itself is hidden / not key / covered by a sibling view.
    fprintf(stderr,
            "trace-ios: window hidden=%d alpha=%.2f key=%d level=%.1f subviews=%lu\n",
            win.hidden ? 1 : 0, win.alpha, win.keyWindow ? 1 : 0, win.windowLevel,
            (unsigned long)root.subviews.count);
    // Every window the app owns: a hidden temp window (the glue measures borders
    // and scale through one) can be the KEY window, and then ours never is.
    NSArray<UIWindow *> *wins = [UIApplication sharedApplication].windows;
    for (UIWindow *w in wins) {
      fprintf(stderr,
              "trace-ios:   appWindow %s frame=(%.1f,%.1f,%.1f,%.1f) hidden=%d key=%d level=%.1f\n",
              [NSStringFromClass([w class]) UTF8String],
              w.frame.origin.x, w.frame.origin.y, w.frame.size.width, w.frame.size.height,
              w.hidden ? 1 : 0, w.keyWindow ? 1 : 0, w.windowLevel);
    }
    for (UIView *sub in root.subviews) {
      CGRect f = sub.frame;
      int covers = (f.origin.x <= 0 && f.origin.y <= 0 &&
                    f.size.width >= root.bounds.size.width &&
                    f.size.height >= root.bounds.size.height) ? 1 : 0;
      fprintf(stderr,
              "trace-ios:   subview %s frame=(%.1f,%.1f,%.1f,%.1f) hidden=%d alpha=%.2f covers=%d\n",
              [NSStringFromClass([sub class]) UTF8String],
              f.origin.x, f.origin.y, f.size.width, f.size.height,
              sub.hidden ? 1 : 0, sub.alpha, covers);
    }
    // 1) attach trace: what we attached to, and whether the view is in a window.
    fprintf(stderr,
            "trace-ios: attach root=%s rootBounds=(%.1f,%.1f,%.1f,%.1f) rootVC=%s viewFrame=(%.1f,%.1f,%.1f,%.1f) inWindow=%d\n",
            [NSStringFromClass([root class]) UTF8String],
            root.bounds.origin.x, root.bounds.origin.y, root.bounds.size.width, root.bounds.size.height,
            win.rootViewController != nil ? "yes" : "nil",
            host->view.frame.origin.x, host->view.frame.origin.y,
            host->view.frame.size.width, host->view.frame.size.height,
            host->view.window != nil ? 1 : 0);
  }
  return host;
}

void sk_ios_present_frame(void *host_, const void *pixels, int w, int h, int rowBytes) {
  AscIosHost *host = (AscIosHost *)host_;
  if (host == NULL || pixels == NULL || w <= 0 || h <= 0 || rowBytes <= 0) return;

  size_t bytes = (size_t)rowBytes * (size_t)h;
  void *copy = malloc(bytes);
  if (copy == NULL) return;
  memcpy(copy, pixels, bytes);

  // Skia's N32 on iOS is RGBA with alpha last (measured: the surface reports
  // kRGBA_8888), premultiplied -- the CG image is built to match, so no channel
  // swap happens on the way to the screen.
  CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
  CGDataProviderRef provider = CGDataProviderCreateWithData(NULL, copy, bytes, asc_free_pixels);
  CGImageRef image = CGImageCreate((size_t)w, (size_t)h, 8, 32, (size_t)rowBytes, cs,
                                   kCGImageAlphaPremultipliedLast | kCGBitmapByteOrderDefault,
                                   provider, NULL, false, kCGRenderingIntentDefault);
  if (image != NULL) {
    // Place the frame's pixel grid EXPLICITLY instead of trusting contentsGravity.
    // Measured on the Simulator: with a 440x956 frame in a 402x874 layer,
    // `kCAGravityTopLeft` + masksToBounds put the image BOTTOM-aligned, so the
    // top 82 pt (frame height - layer height) fell off the screen and anything
    // drawn in the upper part of the stage never appeared -- an app that only
    // drew text at y=40 looked like "text does not render on iOS". Sizing the
    // layer to the frame and pinning its top-left to the view's origin maps
    // stage (0,0) to the screen's top-left 1:1, which is what the SDL renderer
    // blit does on every other backend, and lets an oversized stage clip at the
    // right/bottom edge (AIR's behaviour) rather than at the top.
    host->layer.masksToBounds = NO;
    host->layer.contentsGravity = kCAGravityTopLeft;
    host->layer.bounds = CGRectMake(0, 0, (CGFloat)w, (CGFloat)h);
    host->layer.position = CGPointMake((CGFloat)w / 2.0, (CGFloat)h / 2.0);
    host->layer.contents = (__bridge id)image;
    CGImageRelease(image);
  } else {
    free(copy);
  }
  if (asc_trace_on() && asc_trace_frames < 3) {
    // 2) frame trace: was an image created, and what is the layer's state?
    asc_trace_frames++;
    fprintf(stderr,
            "trace-ios: frame#%d image=%s w=%d h=%d rowBytes=%d viewFrame=(%.1f,%.1f,%.1f,%.1f) inWindow=%d hidden=%d layerBounds=(%.1f,%.1f,%.1f,%.1f) contents=%d\n",
            asc_trace_frames, image != NULL ? "ok" : "NULL", w, h, rowBytes,
            host->view.frame.origin.x, host->view.frame.origin.y,
            host->view.frame.size.width, host->view.frame.size.height,
            host->view.window != nil ? 1 : 0,
            host->view.hidden ? 1 : 0,
            host->layer.bounds.origin.x, host->layer.bounds.origin.y,
            host->layer.bounds.size.width, host->layer.bounds.size.height,
            host->layer.contents != nil ? 1 : 0);
  }
  CGDataProviderRelease(provider);
  CGColorSpaceRelease(cs);

  // The AS3 frame loop blocks the main thread, so UIKit's run loop never gets a
  // turn on its own and CoreAnimation never commits what we just set. One short
  // run-loop slice per frame is what puts the frame on screen.
  [[NSRunLoop mainRunLoop] runMode:NSDefaultRunLoopMode
                         beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.002]];
}

void sk_ios_present_detach(void *host_) {
  AscIosHost *host = (AscIosHost *)host_;
  if (host == NULL) return;
  host->layer.contents = nil;
  delete host;
}

// Screen.safeArea (AIR 50.0): the UIKit window's safeAreaInsets in POINTS, plus the
// window's own size in points so the caller can scale them into whatever space its
// display rectangle lives in (SDL's sk_screen_bounds is not necessarily in points).
// Answers 0 when there is no usable window yet -- the caller then falls back to
// visibleBounds, which is what AIR documents for a display with nothing cut out.
// Read on the main thread like every other UIKit query in this file.
int ios_safe_area_insets(double* top, double* left, double* bottom, double* right, double* winW, double* winH) {
  UIWindow *best = nil;
  double bestScore = -1;
  for (UIWindow *w in [UIApplication sharedApplication].windows) {
    CGSize sz = w.bounds.size;
    if (asc_trace_on()) {
      UIEdgeInsets ins = w.safeAreaInsets;
      fprintf(stderr, "trace-ios: safearea window hidden=%d key=%d level=%.1f scene=%d bounds=%.0fx%.0f insets=%.0f/%.0f/%.0f/%.0f\n",
              w.hidden ? 1 : 0, w.keyWindow ? 1 : 0, w.windowLevel,
              w.windowScene != nil ? (int)w.windowScene.activationState : -1,
              sz.width, sz.height, ins.top, ins.left, ins.bottom, ins.right);
    }
    if (sz.width <= 0 || sz.height <= 0) continue;
    // The presenting window is the full-screen one. The glue also owns a temporary
    // window it measures borders and scale through, and that one can be the KEY
    // window while ours never is (measured) -- so key-ness alone must not win.
    // Area decides, then scene activity, then key-ness, and a HIDDEN window is NOT
    // disqualifying: measured on the Simulator, SDL's window stayed hidden under
    // our scene host while the CALayer present path still composited, and it is the
    // only window the app owns. Skipping it answered the bounds instead of the
    // real insets (62 top / 34 bottom on an iPhone 16 Pro).
    double score = sz.width * sz.height;
    if (w.windowScene != nil && w.windowScene.activationState == UISceneActivationStateForegroundActive) score += 1.0;
    if (w.keyWindow) score += 0.5;
    if (best == nil || score > bestScore) { best = w; bestScore = score; }
  }
  if (best == nil) return 0;
  UIEdgeInsets insets = best.safeAreaInsets;
  CGSize size = best.bounds.size;
  if (size.width <= 0 || size.height <= 0) return 0;
  if (top) *top = insets.top;
  if (left) *left = insets.left;
  if (bottom) *bottom = insets.bottom;
  if (right) *right = insets.right;
  if (winW) *winW = size.width;
  if (winH) *winH = size.height;
  return 1;
}

// Screen.contentsScaleFactor (AIR 50.0) on iOS: UIKit's points-to-pixels ratio
// (3.0 on a 3x device, 2.0 on a 2x one). Read on the main thread like every other
// UIKit query in this file. Answers 0 when there is no screen, and the caller then
// falls back to 1.0 rather than inventing a ratio.
double ios_screen_scale(void) {
  UIScreen *s = [UIScreen mainScreen];
  return s != nil ? (double)s.scale : 0.0;
}

}  // extern "C"
