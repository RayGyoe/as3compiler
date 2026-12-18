// iOS UIKit host for programs that do not link SDL2.
//
// Why this file exists: `vendor/ios_entry.c` is a console shim -- it calls the
// generated `asc_generated_main()` and returns. That is what `--ios-headless`
// wants (output through `simctl launch --console`, the process exits, an
// automated run can assert on it), but it is NOT an iOS app: with no
// `UIApplicationMain` there is no run loop, so a tap on the Home screen icon
// starts the process, the program runs, the process ends, and SpringBoard
// drops back to the Home screen -- which reads as a crash even though the exit
// code is 0.
//
// This host is the other half: it owns the UIKit bootstrap, keeps the process
// alive, runs the AS3 program once the window is up, and mirrors everything the
// program writes to stdout/stderr onto the screen (and to the original console,
// so `devicectl --console` still sees it).
//
// Scene lifecycle is mandatory, not stylistic: a real device on iOS 27 traps
// with EXC_BREAKPOINT in `___UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption`
// when an app runs `UIApplicationMain` without `UIApplicationSceneManifest`
// (the Simulator only logs the runtime issue, which is why this went unnoticed
// until it was installed on a phone). Hence the scene delegate below and the
// manifest `createIosApp` writes for this shape.
//
// The SDL2 arm is untouched: with SDL linked, SDL's own UIKit `main`
// (libSDL2main.a) owns the app delegate and this file is not compiled in at
// all -- `buildIosSteps` picks `ios_entry.c` for that shape.

#import <UIKit/UIKit.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

// The generated C defines this with C linkage; this file is Objective-C++, so
// without `extern "C"` the reference would be C++-mangled and never link.
extern "C" int asc_generated_main(void);

static UITextView *g_text = nil;
static NSMutableString *g_buf = nil;
static int g_console_fd = -1;
static BOOL g_started = NO;

// Append to the on-screen log. `write` to the saved console descriptor first so
// an attached console (`devicectl --console`) still receives the bytes in order.
static void asc_append(const char *s, size_t n) {
  if (g_console_fd >= 0) {
    ssize_t written = write(g_console_fd, s, n);
    (void)written;
  }
  NSString *str = [[NSString alloc] initWithBytes:s length:n encoding:NSUTF8StringEncoding];
  if (str == nil) return;
  dispatch_async(dispatch_get_main_queue(), ^{
    [g_buf appendString:str];
    g_text.text = g_buf;
    if (g_text.text.length > 0) {
      [g_text scrollRangeToVisible:NSMakeRange(g_text.text.length - 1, 1)];
    }
  });
}

// stdout/stderr -> a pipe this process drains, so `trace` output lands on screen
// as well as on the console. Line buffered: a program that prints and then
// blocks must not sit on a full stdio buffer.
static void asc_capture_output(void) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  setvbuf(stderr, NULL, _IOLBF, 0);
  int fds[2];
  if (pipe(fds) != 0) return;
  g_console_fd = dup(STDOUT_FILENO);
  dup2(fds[1], STDOUT_FILENO);
  dup2(fds[1], STDERR_FILENO);
  close(fds[1]);
  // A block cannot capture a C array, so the read end travels as a scalar.
  const int readFd = fds[0];
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    char buf[4096];
    ssize_t n;
    while ((n = read(readFd, buf, sizeof buf)) > 0) asc_append(buf, (size_t)n);
  });
}

// Run the AS3 program exactly once, off the main thread: the main thread
// belongs to the UIKit run loop, and a program that blocks must not freeze the
// window. A scene can be reconnected (the window comes back after the app is
// backgrounded), and the program must not run twice.
static void asc_start_program_once(void) {
  if (g_started) return;
  g_started = YES;
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    int rc = asc_generated_main();
    // The exit notice goes through stdout (the same pipe the drain reads), not
    // straight to the screen: appended directly it can overtake the program's
    // own last line, because the drain runs on another queue.
    fflush(stdout);
    fflush(stderr);
    fprintf(stdout, "\n[as-aot] program exited with code %d\n", rc);
    fflush(stdout);
  });
}

@interface AscSceneDelegate : UIResponder <UIWindowSceneDelegate>
@property (nonatomic, strong) UIWindow *window;
@end

#if defined(ASC_IOS_WINDOW)
static BOOL g_window_started = NO;
#endif

@implementation AscSceneDelegate

- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)connectionOptions {
  if (![scene isKindOfClass:[UIWindowScene class]]) return;
  UIWindowScene *windowScene = (UIWindowScene *)scene;
  self.window = [[UIWindow alloc] initWithWindowScene:windowScene];

  UIViewController *vc = [[UIViewController alloc] init];
  vc.view.backgroundColor = UIColor.blackColor;

#if defined(ASC_IOS_WINDOW)
  // The windowed arm: SDL creates and owns THE window -- this host must not put
  // one of its own up, or that one becomes key and covers SDL's (measured: host
  // window key=1 while the SDL window stayed key=0, so nothing SDL drew showed).
  // The program starts from -sceneDidBecomeActive:, NOT here: measured, a frame
  // loop that takes over the main thread during scene connection keeps the scene
  // from ever reaching foreground-active, and then no window can become key
  // (SDL's stayed key=0 with every frame correctly built and assigned).
  (void)vc;
  return;
#else
  g_text = [[UITextView alloc] initWithFrame:vc.view.bounds];
  g_text.translatesAutoresizingMaskIntoConstraints = NO;
  g_text.backgroundColor = UIColor.blackColor;
  g_text.textColor = UIColor.greenColor;
  g_text.font = [UIFont monospacedSystemFontOfSize:13 weight:UIFontWeightRegular];
  g_text.editable = NO;
  g_text.selectable = NO;
  [vc.view addSubview:g_text];
  // Keep the log inside the safe area: a full-screen frame puts the first lines
  // underneath the status bar (time/battery) on every modern iPhone.
  UILayoutGuide *safe = vc.view.safeAreaLayoutGuide;
  [NSLayoutConstraint activateConstraints:@[
    [g_text.topAnchor constraintEqualToAnchor:safe.topAnchor],
    [g_text.bottomAnchor constraintEqualToAnchor:safe.bottomAnchor],
    [g_text.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor],
    [g_text.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor],
  ]];

  self.window.rootViewController = vc;
  [self.window makeKeyAndVisible];

  if (g_buf == nil) {
    g_buf = [NSMutableString stringWithString:@"as-aot (iOS)\n"];
    g_text.text = g_buf;
    asc_capture_output();
    asc_start_program_once();
  } else {
    g_text.text = g_buf;
  }
#endif
}

#if defined(ASC_IOS_WINDOW)
- (void)sceneDidBecomeActive:(UIScene *)scene {
  // The app is active now, so SDL's window can actually become key; from here the
  // AS3 frame loop owns the main thread (ios_present.mm pumps the run loop per
  // frame so CoreAnimation can commit).
  if (g_window_started) return;
  g_window_started = YES;
  dispatch_async(dispatch_get_main_queue(), ^{
    int rc = asc_generated_main();
    NSLog(@"[as-aot] program exited with code %d", rc);
  });
}
#endif

@end

@interface AscAppDelegate : UIResponder <UIApplicationDelegate>
@end

@implementation AscAppDelegate

- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)options {
  return YES;
}

- (UISceneConfiguration *)application:(UIApplication *)application configurationForConnectingSceneSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options {
  UISceneConfiguration *cfg = [[UISceneConfiguration alloc] initWithName:@"Default Configuration" sessionRole:session.role];
  cfg.delegateClass = [AscSceneDelegate class];
  return cfg;
}

@end

int main(int argc, char *argv[]) {
  @autoreleasepool {
    return UIApplicationMain(argc, argv, nil, NSStringFromClass([AscAppDelegate class]));
  }
}
