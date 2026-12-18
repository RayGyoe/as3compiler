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
  // Top-left at natural size: the stage's pixel grid must not be resampled to the
  // window, exactly like the 1:1 blit the SDL renderer path does elsewhere.
  host->layer.contentsGravity = kCAGravityTopLeft;
  host->layer.masksToBounds = YES;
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

}  // extern "C"
