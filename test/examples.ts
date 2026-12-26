// Test module: the end-to-end example regression (compile -> link -> run every
// example under examples/) as one node:test case per unit.
//
// Moved out of test.ts in 阶段九十六·一. The per-example PASS/FAIL lines and the
// `-o temp/regress-out/<seq>-<label>` routing are unchanged; only the driver
// changed (node:test instead of a hand-rolled pass/failed counter), which is what
// makes `node --test --test-name-pattern=dyn-prop test/examples.ts` possible.
//
// 阶段一百五十一: the units now run CONCURRENTLY (bounded pool, see JOBS below).
// This layer is pure I/O — every unit waits on a `node src/index.ts … --run`
// child, which itself waits on `cc -O2` — so overlapping them is nearly free
// wall-clock. It is the whole reason `node test.ts` used to take minutes: the
// unit groups are in-process CPU work (~35 s serial, and JS is single-threaded
// so fanning them out would buy nothing), while these ~190 subprocess units were
// awaited one at a time.
import { execFile } from 'node:child_process';
import { readdirSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, chmodSync, cpSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, resolve, relative, dirname, basename } from 'node:path';
import { promisify } from 'node:util';
import { test, describe, after } from 'node:test';
import assert from 'node:assert';
import { root } from './harness.ts';
import { aneHostDirName, aneHostLibName, currentAnePlatform, readAne } from '../src/ane.ts';

const runAsync = promisify(execFile);

// The throwaway HOME that `move-to-trash.as` runs against (see EXAMPLE_ENV).
const trashHome = join(root, 'temp', 'trash-home');
mkdirSync(trashHome, { recursive: true });

// The symlink fixture that `file-symlink.as` runs against (EXAMPLE_ENV points HOME here
// too). Git can store symlinks, but not a symlink to `.` reliably, and the tree has to be
// recreated from scratch anyway so a half-finished earlier run cannot leave it wrong: the
// example asserts exact counts, so it must never see leftovers. `fx/` holds a real dir, a
// real file, a link to each of those, a dangling link, and a link to `fx` itself -- the
// cycle that is the difference between a guarded walk and one that runs away.
const symHome = join(root, 'temp', 'sym-home');
const symFx = join(symHome, 'fx');
// WINDOWS ACCOUNT CAPABILITY, not a missing build step: creating a symlink needs
// Developer Mode or SeCreateSymbolicLinkPrivilege, and a plain (non-elevated, non-dev-mode)
// account gets `EPERM` on every call. This used to be fatal at MODULE LOAD, so one EPERM
// took all ~190 example units down with it -- the suite reported nothing about the other
// examples, which is a worse outcome than two loudly skipped units. The two units that
// read a tree of links now skip with the reason (see SYMLINK_NEEDS_FIXTURE below); every
// other unit is unaffected, and on any host that CAN create links (macOS CI, a Windows box
// with Developer Mode) nothing changes.
let symlinkSkipReason: string | null = null;
function tryLink(target: string, path: string): void {
  if (symlinkSkipReason !== null) return;
  try { symlinkSync(target, path); }
  catch (e) {
    const code = (e as { code?: string }).code || String(e);
    symlinkSkipReason = `this host's account cannot create symlinks (${code}): Windows needs Developer Mode
         or SeCreateSymbolicLinkPrivilege`;
    console.log('NOTE  unable to build the symlink fixture: ' + symlinkSkipReason);
  }
}
rmSync(symFx, { recursive: true, force: true });
mkdirSync(join(symFx, 'sub'), { recursive: true });
writeFileSync(join(symFx, 'real.txt'), 'hello');       // 5 bytes
writeFileSync(join(symFx, 'sub', 'inner.txt'), 'xyz'); // 3 bytes
tryLink('real.txt', join(symFx, 'link-file.txt'));
tryLink('sub', join(symFx, 'link-dir'));
tryLink('nope', join(symFx, 'dangling'));
tryLink('.', join(symFx, 'loop'));

// The example units whose assertions count entries in a tree of LINKS. They need the
// fixture above, so they are the only ones the capability gate below may skip.
const SYMLINK_NEEDS_FIXTURE = new Set(['file-symlink.as', 'file-listing-async.as', 'file-ops.as']);

// The fixture that `file-listing-async.as` runs against (EXAMPLE_ENV points HOME here for
// the same reason as file-symlink: the example reaches the tree through File.userDirectory).
// It is rebuilt from scratch every run because the example asserts exact counts. `noread/`
// is chmod 000 on purpose: an unreadable directory is the one odd shape that is NOT an
// error in AIR -- measured on adl 51.4.1, both the sync and the async listing answer an
// empty array -- so the example pins it, and it is the shape a real cleaner meets most.
// IMPORTANT: a 000 directory cannot be removed (`rm -rf` reports EACCES and leaves it),
// so the mode must not outlive the run. It is restored (a) here, which heals a leftover
// from a killed run, and (b) in the after() hook below, so an ordinary run leaves temp/
// removable. The directory is left EMPTY so that even a leftover is a one-rmdir fix.
const listingHome = join(root, 'temp', 'listing-home');
const listingFx = join(listingHome, 'fx');
const listingNoread = join(listingFx, 'noread');
try { chmodSync(listingNoread, 0o755); } catch { /* not there: first run */ }
rmSync(listingFx, { recursive: true, force: true });
mkdirSync(join(listingFx, 'sub'), { recursive: true });
mkdirSync(listingNoread, { recursive: true });
writeFileSync(join(listingFx, 'a.txt'), 'a');
writeFileSync(join(listingFx, 'b.txt'), 'bb');
writeFileSync(join(listingFx, 'sub', 'inner.txt'), 'xyz');
tryLink('a.txt', join(listingFx, 'link-file.txt'));
chmodSync(listingNoread, 0o000);
after(() => { try { chmodSync(listingNoread, 0o755); } catch { /* already gone */ } });

// The fixture `file-ops.as` runs against (阶段二百九十八): the link shapes its deletion
// assertions need. `linkdir` points at `dir`, which must still be there after the
// link is deleted -- that is the whole difference between deleting a link and
// following it. `work/` is NOT built here: the example creates and removes it on
// its own, and a fresh one every run keeps a half-finished previous run from
// making the assertions race.
const fileOpsHome = join(root, 'temp', 'fileops-home');
const fileOpsFx = join(fileOpsHome, 'fx');
rmSync(fileOpsFx, { recursive: true, force: true });
rmSync(join(fileOpsHome, 'work'), { recursive: true, force: true });
mkdirSync(join(fileOpsFx, 'dir'), { recursive: true });
writeFileSync(join(fileOpsFx, 'dir', 'inner.txt'), 'x');
tryLink('dir', join(fileOpsFx, 'linkdir'));
tryLink('nope', join(fileOpsFx, 'dangle'));

// The fixture `file-audit.as` runs against (阶段二百九十九): nothing but its own
// HOME. The example creates and removes `audit-work/` under it, and it must not be
// the repo's HOME or another unit's, because it copies trees around inside that
// tree. It is rebuilt from scratch every run so a killed previous run cannot leave
// a directory that makes `createDirectory()` throw #3003.
const auditHome = join(root, 'temp', 'audit-home');
rmSync(auditHome, { recursive: true, force: true });
mkdirSync(auditHome, { recursive: true });

const dir = join(root, 'examples');
const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));

// Example builds must not litter the source tree. With no `-o` the compiler
// derives the `.c` and executable paths from the FIRST input file's directory,
// so the air-native directory unit (whose sorted-first source is
// src/demo/ArrayDemos.as) wrote ArrayDemos.c (1.3 MB) and the ArrayDemos Mach-O
// binary straight into examples/air-native/src/demo/ on every run — files that
// no example references and that `git status` never shows (the tree-wide
// `*.c` / `examples/*` ignore rules hide them). Route every unit's output to a
// scratch directory under temp/ (gitignored) instead, so the build products are
// a deliberate, discoverable location rather than a side effect on the sources.
const SCRATCH = join(root, 'temp', 'regress-out');
mkdirSync(SCRATCH, { recursive: true });
let unitSeq = 0;
function scratchOut(label: string): string {
  unitSeq++;
  const slug = label.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80);
  return join(SCRATCH, `${String(unitSeq).padStart(3, '0')}-${slug}`);
}

// GUI entry points that open a window are not part of the automated regression:
// a directory must have exactly one top-level entry, and boot-gui.as duplicates
// boot.as (offscreen). They still compile standalone in pure-C mode, but the
// directory unit already uses the offscreen entry.
// air-native's Main instantiates TweenDemo, which depends on the GreenSock core
// (a third-party library directory excluded by SKIP_DIRS below). Those specific
// sources live in the shared root examples/as-library and are named by
// GREENSOCK_CORE; the app reaches them through `--as-class-path` when the build
// goes through --air-app, and as explicit file inputs in this pool.
// `entry-ui.as` is textfield's second entry: it is the same probe with the UI grid
// turned on (`new Main(true)`), which writes a 4 MB raw bitmap on top of the
// numeric report. The directory unit must keep the single numeric entry, so the
// UI variant is compiled only by examples/textfield/run-aot-ui.sh.
//
// `system-exit-status.as` is here for a third reason: the pool runs every example
// expecting status 0 (node:test turns a non-zero exit into a failure), and this
// example's whole point is that `System.exit(7)` makes the process exit 7. It is
// compiled and run by the serial case below instead (阶段二百四十五).
// `s3d-multiwindow.as` is the fourth: it needs a real window AND a GPU context for
// every assertion it makes (two stages, two Context3Ds, pixel readback), so it is
// compiled+linked by the serial case below with its own Metal manifest.
const SKIP_FILES = new Set(['boot-gui.as', 'entry-ui.as', 'system-exit-status.as', 's3d-multiwindow.as', 's3d-multiviewport.as']);
// Third-party library directories (e.g. com/greensock) ship with full AIR apps
// but depend on features outside this compiler's subset; they are not part of
// the regression suite's input. `shmup-stage3d` is the stage 79-83 end-to-end
// acceptance demo — it needs the full Stage3D/Context3D surface (plus the `package {}`
// no-name form) that lands across stages 80-83, so it is skipped until then.
// `air-starling-demo` is the full Starling framework (142 files) used as a
// read-only reference for API-surface research (e.g. the stage-86 reflection
// functions). It needs namespace/XML/E4X and the full Starling Stage3D surface —
// features that land in later stages — so it is skipped rather than treated as a
// passing regression unit. As of 阶段一百九十八 the directory is an external,
// untracked clone like Flappy-Starling (.gitignore `examples/air-starling-demo`);
// see examples/EXTERNAL-FIXTURES.md.
// `Flappy-Starling` (Josh Tynjala's Starling game, cloned into examples/ on
// 2026-09-26) is the same kind of third-party, read-only reference. It now builds
// and runs end to end (stage 89·33 named function expressions, 89·36 the NULL
// factory, 89·40 SharedObject — its only flash API gap), so the skip is purely a
// suite-cost decision: 127 sources plus the full Metal/Stage3D link take minutes,
// far more than any other unit. The manual acceptance procedure and the two
// remaining rendering residuals (Stage3D layer at contentScaleFactor 2, and
// fullScreenWidth/Height having no `-screensize` equivalent) are recorded in
// examples/Flappy-Starling/AOT-NOTES.md and the TODO.md 遗留待开发 table.
// `away3d-core` is the away3d-core-fp11 engine itself (479 .as files, the
// 2017-02-07 snapshot, Apache-2.0), dropped in on 2026-10-07 as the *adl
// reference* for the Stage3D / native-shader work (enhancement E6): its
// build-and-run.sh compiles a demo with mxmlc and runs it under AIR, which is
// the "what AIR actually renders" baseline our AOT Stage3D output is measured
// against. It is not regression input — the engine's own sources use language
// features outside the subset, so compiling all 479 files as one dir unit fails.
// As of 阶段一百零八 the whole tree *parses* (479/479, after the class-body
// multi-declarator and E4X computed-name fixes) and the wall has moved into
// codegen: `Vector.<Class>` (AssetLibrary.enableParsers), a type-model gap, not
// a language one. Like air-starling-demo / Flappy-Starling
// this is a third-party read-only reference, skipped rather than treated as a
// passing unit. The directory is gitignored (.gitignore `examples/away3d-core`).
// `ane-app` is here rather than in the pool because it is not an ordinary native
// build: its whole point is an AIR descriptor's <extensions>, which only --air-app
// reads, so compiling its .as files the way this pool does would produce a program
// whose createExtensionContext() answers null for the very id under test. Its own
// serial case is registered after the pool (see "example: ane-app" below), the same
// arrangement air-native has.
//
// `url-test` is here because it is an EXTERNAL, gitignored probe app
// (.gitignore `examples/url-test`), like the third-party trees above. It is listed
// even though its two sources compile fine, because listing it is what makes the
// corpus deterministic: without the entry, a local clone WAS compiled as a
// directory unit (`example: url-test/ (dir unit)`) while a fresh clone / CI never
// ran it -- so one `node test.ts` tested different things on different machines.
// A gitignored directory must not silently be a regression input; see
// examples/EXTERNAL-FIXTURES.md.
//
// `audio` is here for the same reason as `ane-app`, one step weaker: its single
// entry (`AudioPlayer.as`) is a WINDOWED program (it prints its self-check from
// inside a real window, because SoundChannel's soundComplete is dispatched at the
// frame boundary -- see src/runtime.ts as_audio_tick), so running it as a
// directory unit would open a window and sit there until the 60 s budget killed
// it. Compile+link is what matters for the suite -- the case is registered after
// the pool as "example: audio/ (windowed: compile+link only)". Note this is NOT
// the same as examples/audio.as (a top-level file, run normally): that one drives
// synthesized PCM through loadPCMFromByteArray with no window at all.
// `yuv420-gpu` is a windowed GPU-verify demo (--air-app + renderMode=direct +
// --features yuv420): the directory unit would compile Main.as WITHOUT the
// yuv420 switch (undefined method 'setYuv420') and --run would open a Metal
// window. Like air-native it is registered after the pool as compile+link only.
//
// `video` is `audio`'s exact twin, and it was a FALSE GREEN until 阶段三百九十九:
// its player is windowed AND it stays open after the scripted checks (it is a
// player -- the Open-file button belongs to the user), so the pool's 60 s budget
// killed it. But the pool also compiled it WITHOUT `examples/video/video.build.json`
// -- no Skia window, no audio glue, no D3D backend -- and in that shape
// showWindow() returns immediately, the summary printed `8 passed, 5 failed`, the
// exit status was 0, and `PASS video/ (VideoPlayer.as)` was reported. A unit that
// prints FAILED lines and is green is worse than no unit: it also hid that the
// manifest nobody exercised had grown a Windows-only D3D backend. It is now
// compile+link only, with the real manifest, and the assertions are a manual
// windowed run (source header has the command).
const SKIP_DIRS = new Set(['com', 'org', 'net', 'shmup-stage3d', 'air-starling-demo', 'Flappy-Starling', 'away3d-core', 'url-test', 'ane-app', 'audio', 'yuv420-gpu', 'transparent-gpu', 'video', 'touch', 'touch-web', 'ios', 'lottie-window']);
// The shared AS3 library root (阶段二百五十四). air-native used to VENDOR its
// third-party sources inside its own source root (examples/air-native/src/com,
// 352 tracked files), which made a library part of one app and forced this file
// to name seven of them by hand. They now live in examples/as-library and enter
// the build through `--as-class-path` -- the shared-source-root feature added in
// 阶段二百五十 -- so one copy serves every app.
const AS_LIBRARY = join(dir, 'as-library');
// GreenSock core files that air-native's TweenDemo actually reaches. Only these
// are pulled in; the rest of com/greensock (easing/loading/other plugins) stays
// outside the subset and is not compiled. Paths are relative to AS_LIBRARY.
const GREENSOCK_CORE = [
  'com/greensock/TweenLite.as',
  'com/greensock/core/TweenCore.as',
  'com/greensock/core/SimpleTimeline.as',
  'com/greensock/core/PropTween.as',
  'com/greensock/plugins/TweenPlugin.as',
  'com/greensock/easing/Quad.as',
  'com/greensock/easing/Cubic.as',
];

// Recursively collect .as files so nested multi-file projects (e.g.
// air-native/src/demo/*.as plus its boot.as entry) compile as one unit.
function collectAsFiles(path: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(path, { withFileTypes: true })) {
    const full = join(path, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      out.push(...collectAsFiles(full));
    }
    else if (e.name.endsWith('.as') && !SKIP_FILES.has(e.name)) out.push(full);
  }
  return out.sort();
}

// Per-example timeout (ms). A compiler regression that hangs (e.g. a parser
// infinite loop) must fail loudly instead of freezing the whole suite, so each
// example is killed after this budget.
const EXAMPLE_TIMEOUT_MS = 60_000;

// Examples that are meaningless without a runtime diagnostic knob. gc_seg_reap
// is the regression for the segment-release accounting: it only asserts the
// heap invariants while the runtime cross-checks every segment's free_bytes
// against the object list, and ASC_GC_AUDIT_STRICT makes a broken invariant a
// non-zero exit instead of a report line (see src/runtime.ts gc_audit_fail).
const EXAMPLE_ENV: Record<string, Record<string, string>> = {
  'gc_seg_reap.as': { ASC_GC_AUDIT_STRICT: '1' },
  // File.moveToTrash needs a home whose Trash it may write to and then clean up.
  // The suite must not fill the developer's own Trash with one file per run, and
  // it must not depend on TCC: a terminal-launched process can stat a known name
  // inside the real ~/.Trash but cannot enumerate or remove it, so a real-HOME
  // run could not assert on its result or delete it afterwards. HOME therefore
  // points at a scratch directory under temp/ (same volume as the repo, which the
  // trash layout depends on), and the example creates its candidate file inside
  // that HOME so the two cannot land on different volumes.
  'move-to-trash.as': { HOME: trashHome },
  // File.isSymbolicLink needs a tree that actually contains links, and the example
  // reaches it through File.userDirectory (there is no environment API in AS3 to pass a
  // path in). Both HOME and USERPROFILE point at the fixture because that is the pair of
  // names `as_home_dir()` reads on POSIX and Windows respectively; on a Windows HOST the
  // key below is not what AIR's File.userDirectory reads, so there the example reports
  // itself skipped instead of asserting nothing (see the fixture check in the source).
  'file-symlink.as': { HOME: symHome, USERPROFILE: symHome },
  // Same shape of fixture problem as file-symlink (the example reaches its tree through
  // File.userDirectory, and a directory listing cannot be asserted on an empty one). This
  // one additionally needs a directory it cannot OPEN, since an unreadable directory is the
  // input that separates "empty listing" from "ioError" (see the fixture comment above).
  'file-listing-async.as': { HOME: listingHome, USERPROFILE: listingHome },
  // file-ops (阶段二百九十八) pins the DELETION rules, and the rule that needs a
  // fixture is the link one: AIR deletes the LINK, never its target, so a link to
  // a directory must survive as a target while the link itself goes away. The tree
  // is rebuilt from scratch every run for the same reason as the other two, and it
  // is its own home so the example's deletes cannot race another unit that walks
  // temp/ concurrently.
  'file-ops.as': { HOME: fileOpsHome, USERPROFILE: fileOpsHome },
  // file-audit (阶段二百九十九) pins the FileStream IDataInput/IDataOutput surface and
  // the File members that came with it, and it moves whole directory trees around;
  // it gets a home of its own for the same reason file-ops does.
  'file-audit.as': { HOME: auditHome, USERPROFILE: auditHome },
  // The out-of-memory path needs a 32-bit address space that has actually run out,
  // which no CI runner and no fresh test process has. Making the segment carve fail
  // on request is the only way this unit can assert the same thing everywhere.
  'oom-error.as': { ASC_FORCE_OOM_MIN: '4194304' },
  // The C++ half of the same wall (阶段二百八十): Skia and the STL answer a
  // refused allocation by throwing std::bad_alloc, which reached std::terminate
  // and aborted with 0xC0000409. Forcing the first operator new after startup to
  // fail is what makes that path assertable where memory is plentiful.
  'oom-cxx.as': { ASC_FORCE_CXX_OOM: '1' },
};

// Per-example extra CLI arguments. The SWC example needs a resource library on
// the command line (`--swc`); every other unit is driven by EXAMPLE_ENV or by a
// build manifest it names explicitly. The sample is the repo-TRACKED
// `examples/embed-assets/skin.swc` — an out-of-tree `../temp/skin.swc` would make
// every fresh clone (and CI) skip the three swc units silently, which is exactly
// the coverage shortfall the loud skip below exists to surface. If the fixture is
// absent the unit is skipped loudly rather than silently passing.
const EXAMPLE_ARGS: Record<string, string[]> = {
  'swc-bitmap.as': ['--swc', join(dir, 'embed-assets', 'skin.swc')],
  'swc-shape.as': ['--swc', join(dir, 'embed-assets', 'skin.swc')],
  // The audio backend is a build-layer choice: audio.build.json compiles
  // vendor/audio_glue.c (miniaudio) in and defines ASC_HAVE_AUDIO, which is what
  // turns the as_audio_* seam into a real device. Without it the example cannot
  // decode at all, and the run is about the no-backend report instead. A CI
  // runner links the same glue but has no device, so the example branches on
  // SoundMixer.areSoundsInaccessible() and passes either way.
  'audio.as': ['--manifest', join(dir, 'audio.build.json')],
  // Dynamic playback (Sound + SampleDataEvent): the app is the decoder, so the
  // example needs the same real device seam as audio.as. It branches on
  // SoundMixer.areSoundsInaccessible(), so a CI runner with no sound card still
  // passes -- on the honest "null channel, no events" answer.
  'sound-sampledata.as': ['--manifest', join(dir, 'sound-sampledata.build.json')],
  // G46: the PCM registry must grow past the old fixed 64-slot cap. Same audio
  // glue as audio.as; registers 80 PCM images and asserts none throws #2068.
  'audio-pcm-registry.as': ['--manifest', join(dir, 'audio-pcm-registry.build.json')],
  // The video seam is the same shape of build-layer choice (阶段三百九十九): the
  // manifest is what links vendor/video_glue.c + FFmpeg, defines ASC_HAVE_VIDEO and
  // carries the Windows GPU-window backend. Without it this example can say nothing
  // about decoding -- `NetStream.play()` would loudly refuse the stream instead
  // (which is itself pinned in test/unit/video.ts). Headless on purpose: it pumps
  // Stage.dispatchFrame() itself, so the whole file/container/clock matrix runs in
  // the pool. The windowed player (examples/video/VideoPlayer.as) is compile+link
  // only -- see SKIP_DIRS.
  'video-headless.as': ['--manifest', join(dir, 'video', 'video.build.json')],
  // The menu-bar status item only exists when the build asked for it
  // (`--features tray`, stage 二百六十): without that manifest the same AS3 must
  // fail exactly like AIR (#2012), which is the unit pin's job, not this example's.
  'status-item.as': ['--manifest', join(dir, 'status-item.build.json')],
  // E6 native shader passthrough: the feature switch plus the manifest that links
  // vendor/shader_compiler.cc and the two cross-compilers.
  'native-shader-probe.as': ['--features', 'native-shader', '--manifest', join(dir, 'native-shader-probe.build.json')],
  // E20 setYuv420: the method only exists under the switch, so the probe names it.
  // It asserts the byte-read contract (cursor / short-buffer #2030 / odd-size #2004 /
  // partial-rect #2004 / no-overlap) which is pure CPU and runs headless; the GPU
  // direct-render half is covered by yuv420.build.json (Skia) rather than this unit.
  'yuv420-probe.as': ['--features', 'yuv420'],
  // E20 setYuv420 render side: the same switch + the Skia raster manifest. The
  // probe above pins the byte-read contract headless; this one proves the Skia
  // link (sk_image_from_yuv / TextureFromYUVAPixmaps) and the CPU backend's
  // loud-black fallback — draw is red before setYuv420 and black after, which a
  // pure-C build cannot produce (its draw is a no-op, so the positive control
  // fails). GPU direct render is manual (--air-app + renderMode=gpu), see
  // docs/zh-cn/yuv-direct-render.md.
  'yuv420-render.as': ['--features', 'yuv420', '--manifest', join(dir, 'yuv420.build.json')],
  // [Embed]: an embedded image is decoded through Skia and an embedded mp3 through
  // the audio seam, so the example links both backends. It is about the AS3
  // contract of the generated classes (Kind, Class-value identity, decoded
  // pixels), which only exists once those seams are real.
  'embed.as': ['--manifest', join(dir, 'embed.build.json')],
  // screen-bounds.as（阶段四百六十三）读 flash.display.Screen 的 AIR 空间矩形，需要
  // 窗口后端（ASC_USE_WINDOW + window_glue）才有真查询；纯 C 构建下 bounds 是零桩。
  // 不开窗、只查询后退出，故可进并发池。
  'screen-bounds.as': ['--manifest', join(dir, 'screen-bounds.build.json')],
  // screen-mode.as（阶段四百八十八·十一）读 Screen.contentsScaleFactor / mode / modes：只有窗口
  // 后端才有真实的显示模式枚举（纯 C 构建答 null/1.0，示例对两种形态都断言）。同样不开窗、
  // 只查询后退出，故可进并发池。
  'screen-mode.as': ['--manifest', join(dir, 'screen-mode.build.json')],
  // 阶段一百二十八：bakecrisp 断言的**是像素**（`BitmapData.draw` 的 `getPixel32` 墨迹包围盒
  // /边框线宽/`pixdiff`），而纯 C 构建没有光栅后端（draw 是空桩 ⇒ 墨迹 0x0），故必须链 Skia。
  // 与 autobake.as 的区别正在此：那个只 trace、不做像素断言，三种构建下都能「过」。
  'bakecrisp.as': ['--manifest', join(dir, 'bakecrisp.build.json')],
  // pixels-views.as（PV，v0.4.453）钉三视图同步契约：live view oracle 走显示列表光栅化，
  // 纯 C 构建 as_skia_* 是空桩 ⇒ live 视图恒空、断言必红，故必须链 Skia。
  'pixels-views.as': ['--manifest', join(dir, 'pixels-views.build.json')],
  // lottie.as（E2，阶段四百七十五）钉 Skottie 矢量动画：像素期望值来自 Skottie 自己的
  // 参考渲染（AIR 无对照物），纯 C 构建没有 Skia ⇒ 必须链 Skia + --features lottie。
  // web 侧已另行实机验收（浏览器 36/36），不进本并发池：它需要 emsdk 与 HTTP 服务。
  'lottie.as': ['--manifest', join(dir, 'lottie.build.json')],
  // lottie-stage.as（阶段四百九十一）钉的是**上屏（显示列表）那一半**：把 Lottie 放上 Stage、
  // 用 stage.render 跑每帧指纹 pass 进入自动烘焙态，再断言合成后的 stage 像素在
  // gotoAndStop / seekTime / play+tickLotties / dispose 之后都真的变了。lottie.as 走的是
  // 对象级 BitmapData.draw，不经合成器的烘焙与失效，所以它对阶段四百九十那个缺陷全绿。
  'lottie-stage.as': ['--manifest', join(dir, 'lottie-stage.build.json')],
  // s3d-mrt.as（MRT，v0.4.454）钉 setRenderToTexture 第 5 参的多附件路由与错误门；
  // 像素断言只钉 D3D12（Metal/WebGL 已实现但未实机定标，示例内报明跳过）。
  's3d-mrt.as': ['--manifest', join(dir, 's3d-mrt.build.json')],
  // s3d-native-mrt.as 钉原生通道（Context3DNative.setRenderTargets）的多附件绑定、
  // 8 附件上限、以及「程序写得比绑得多 ⇒ 丢 draw」这条与 AGAL 臂方向相反的规则；
  // 它要真实 GPU 后端与 shader 库，所以 manifest 是 s3d-mrt + shader_compiler 的合并。
  's3d-native-mrt.as': ['--features', 'native-shader', '--manifest', join(dir, 's3d-native-mrt.build.json')],
  // oom-cxx.as needs a C++ allocation to refuse, i.e. the Skia glue -- the only
  // place C++ enters the link -- so it takes the same manifest shape as bakecrisp.
  'oom-cxx.as': ['--manifest', join(dir, 'oom-cxx.build.json')],
  // scrollrect-clip.as 断言的也是**像素**（scrollRect 窗口的着色包围盒与窗口左上角
  // 色条），纯 C 构建没有光栅后端（draw 是空桩），故与 bakecrisp.as 一样链 Skia。
  'scrollrect-clip.as': ['--manifest', join(dir, 'scrollrect-clip.build.json')],
  // scrollrect-round.as（阶段三百四十九）断言的是窗口**尺寸取整**（四舍六入五成双、对象坐标）
  // 与小数位置上边列的**部分覆盖**——两者都只能看着像素判断，纯 C 构建下 `draw` 是空桩，
  // 示例会自行 skip。故与 scrollrect-clip.as 共用同一份 Skia 清单。
  'scrollrect-round.as': ['--manifest', join(dir, 'scrollrect-clip.build.json')],
  // overflow-clip.as（阶段三百四十三 · G29）断言的是「把子树裁到盒子里」这条编译器能力：
  // 120 宽父盒里的 200 宽子件在 scrollRect/mask 下都只画到第 120 像素，且**整棵子树**
  // （孙件）、跨界描边、BlurFilter 外溢、cacheAsBitmap、嵌套裁剪、TextField 子件一并被裁，
  // 半透明 mask 不削弱内容。全部数字与 adl 51.4.1 逐像素相同（temp/g29/ 四份探针双端比对），
  // 纯 C 构建没有光栅后端，示例自行 skip。故与 scrollrect-clip.as 一样链 Skia。
  'overflow-clip.as': ['--manifest', join(dir, 'overflow-clip.build.json')],
  // scrollrect-coordinates.as 必须真的执行 stage.render，坐标 API 才会读到 AIR 的
  // 「下一帧串接矩阵」；纯 C 的 surface 空桩会提前 return，故同链 Skia。
  'scrollrect-coordinates.as': ['--manifest', join(dir, 'scrollrect-coordinates.build.json')],
  // autobake-scrollrect.as 断言的是**自动烘焙失效**后的像素（祖先烘焙 → 改 scrollRect →
  // draw 必须变），而且它要靠 `stage.render` 跑每帧指纹 pass 才会真的进入烘焙态，
  // 两者都只在 Skia 构建下存在，故同样链 Skia。
  'autobake-scrollrect.as': ['--manifest', join(dir, 'autobake-scrollrect.build.json')],
  // autobake-origin.as（阶段一百九十一）断言的是**自动烘焙的原点口径**：分数坐标上的对象被烘焙
  // 后必须与活态逐像素相同（真机上这是用户报的「按钮鼠标悬停抖动」）。同 autobake-scrollrect 一样，
  // 它要靠 `stage.render` 跑每帧指纹 pass 才会真的进入烘焙态，而且断言是像素 —— 纯 C 构建没有
  // 光栅后端，故同样链 Skia。
  'autobake-origin.as': ['--manifest', join(dir, 'autobake-origin.build.json')],
  // bake-bitmap-swap.as（阶段二百八十一）断言的是**换 BitmapData 之后的像素**：祖先烘焙后把
  // bitmap.bitmapData 换成同尺寸、同造法的另一张图，探针必须变色（真机症状＝幻灯片停在第
  // 一页，只有 resize 才动）。断言是像素、且要靠 stage.render 跑指纹 pass，故同
  // autobake-origin.as 一样链 Skia。
  'bake-bitmap-swap.as': ['--manifest', join(dir, 'bake-bitmap-swap.build.json')],
  // png-encode.as（阶段四百二十一，plan A1）断言的是 BitmapData.encode 的 PNG 回环像素
  // 与写入语义，编码/解码都要 Skia（SkPngEncoder + 解码器），纯 C 构建无图像后端，故链 Skia。
  'png-encode.as': ['--manifest', join(dir, 'png-encode.build.json')],
  // jpeg-encode.as（阶段四百二十二，plan A2）钉的是 BitmapData.encode 的 JPEG 契约（quality
  // uint 默认 80、>100 抛 #2006、premul-over-black 去 alpha）与回环；编码走 libjpeg-turbo C API、
  // 解码走 Skia，纯 C 构建无图像后端，故链 Skia。
  'jpeg-encode.as': ['--manifest', join(dir, 'jpeg-encode.build.json')],
  // bake-draw-cache.as（阶段二百八十二）钉的是**draw 这条渲染路径自己**：离屏子树只经由
  // `BitmapData.draw` 进入渲染时，窗口绘制的指纹遍历根本不覆盖它，于是显式 cacheAsBitmap
  // 烘一次就永远重放那张图（真机：presenter 模式下大图 = pBitmapData.draw(skinView.view) 的
  // 输出，翻页不换图）。断言是像素、且要链 Skia，故同 bake-bitmap-swap.as。
  'bake-draw-cache.as': ['--manifest', join(dir, 'bake-draw-cache.build.json')],
  // gc-image-free.as（阶段二百八十三）钉的是**被丢弃对象持有的 C++ 资源**：渲染路径给
  // BitmapData 缓存的 SkImage 视图（8.3 MB/页，1920x1080）不在 GC 堆里，对象被直接丢弃
  // （不 dispose，应用每页都这样）时没人释放它 —— 真机 39 页 × 8.3 MB 把 32 位地址空间
  // 推到 1.1 GB，下一页的 gc_alloc 在 Loader COMPLETE 里抛 #1000，于是「翻到最后一页就不
  // 换图」。断言是**进程常驻内存**（System.privateMemory），要有光栅后端才会真的建那张
  // 视图，故同 bake-draw-cache.as 一样链 Skia。ASC_NO_FINAL=1 可让这条断言变红（A/B）。
  'gc-image-free.as': ['--manifest', join(dir, 'gc-image-free.build.json')],
  // display-mask.as（阶段三百一十八）钉的是 DisplayObject.mask 的**像素**契约：遮罩对象是一块
  // 二值模板（alpha 与 visible 都被忽略），按它**自己的**祖先链落在父空间，遮罩本身不绘制、
  // 不参与命中，遮罩没有墨迹就什么都画不出来。adl 51.4.1 实测值（temp/mask/MaskProbe*.as）
  // 逐条比对，故与 draw-over.as 一样必须链 Skia。
  'display-mask.as': ['--manifest', join(dir, 'display-mask.build.json')],
  // pixel-mask.as（阶段四百二十七，plan D1）钉的是 Bitmap/TextField 遮罩的**像素 alpha**契约：
  // content 设 cacheAsBitmap 时遮罩按像素裁剪——mask 也 cacheAsBitmap 为软 alpha、仅 content
  // 缓存为二值模板、content 不缓存则 draw() 不施像素遮罩。adl 51.4.1 实测（temp/maskprobe），
  // 需光栅后端，故与 display-mask.as 一样链 Skia。
  'pixel-mask.as': ['--manifest', join(dir, 'pixel-mask.build.json')],
  // cache-matrix.as（阶段四百二十八，plan D2）钉的是 cacheAsBitmapMatrix 的**画面恒等**契约：
  // AIR 按矩阵缓存再以逆变换 blit，最终画面不变（仅缓存分辨率随矩阵缩放），adl 51.4.1 实测
  // （temp/cabmprobe）scale/translate/identity 都与无矩阵逐像素一致。需光栅后端，链 Skia。
  'cache-matrix.as': ['--manifest', join(dir, 'cache-matrix.build.json')],
  'filter-shadow-glow.as': ['--manifest', join(dir, 'filter-shadow-glow.build.json')],
  // textcolor-run.as（阶段四百三十二，G48）钉 textColor 覆盖全段 run 颜色的**像素**契约
  // （adl 51.4.1 temp/g48：textColor setter 等价全段 color-only 格式）。需光栅后端，链 Skia。
  'textcolor-run.as': ['--manifest', join(dir, 'textcolor-run.build.json')],
  // draw-over.as 断言的也是**像素**（draw() 的 SourceOver 合成值），同样需要光栅后端。
  'draw-over.as': ['--manifest', join(dir, 'draw-over.build.json')],
  // roundrect.as（阶段二百六十七 · G19）断言的也是**像素**：drawRoundRect 的两个半径必须
  // 真的变成四条椭圆圆角（旧实现是 `(void)ew; (void)eh; drawRect(...)`）。纯 C 构建没有光栅
  // 后端，故与 draw-over.as 一样链 Skia。
  'roundrect.as': ['--manifest', join(dir, 'roundrect.build.json')],
  // alpha-sibling.as（阶段二百一十四）断言「半透明子件不能把父对象的位移留给同帧里
  // 之后画的东西」：Skia 的 save/restore 是一叠栈，漏一次 restore 会被父对象的 restore
  // 顶掉，于是半透明兄弟之后的**所有**内容都被平移到它的位置上。真应用里这是「拖列表
  // 后刷新，上面的卡片跳下来再恢复」。断言是像素（白色画布上蓝块的落点），纯 C 构建
  // 没有光栅后端（draw 是空桩），故与 draw-over.as 一样链 Skia。
  'alpha-sibling.as': ['--manifest', join(dir, 'alpha-sibling.build.json')],
  // bd-draw-root-aspect.as（阶段三百六十一）断言的是「draw() 忽略参数对象**自己**的
  // visible/alpha，但子对象照常生效」——逐像素 ink / alpha 和，与 adl 51.4.1 实测
  // （temp/svgaprobe/VisProbe.as，15 项）逐条一致。真应用里 com.svgaplayer.Player
  // 把 rootLayer 设成 visible=false 再 bitmapData.draw，修前整帧为空（「高级礼物」不报错
  // 也不出画面）。纯 C 构建 draw() 是空桩，故与 alpha-sibling.as 一样链 Skia。
  'bd-draw-root-aspect.as': ['--manifest', join(dir, 'bd-draw-root-aspect.build.json')],
  // autosize-metrics.as 断言的是**字体度量**（`textWidth`/`textHeight`/`numLines`）与
  // 「反复 `BitmapData.draw` 后字段宽度不得自噬」，两者都只在 Skia 文本后端下存在，
  // 故与 bakecrisp.as 一样链 Skia（阶段一百六十八的 autoSize/字族兜底回归）。
  'autosize-metrics.as': ['--manifest', join(dir, 'autosize-metrics.build.json')],
  // settextformat-runs.as（阶段二百六十八 · G20）断言的是 setTextFormat 对同一范围是**替换**
  // 而不是叠加：判据全是 Skia 文本后端下的关系式（textWidth / 墨迹宽），修前「每重绘一次就把
  // 字符排一遍」。故与 autosize-metrics.as 共用同一份 Skia 清单。
  'settextformat-runs.as': ['--manifest', join(dir, 'autosize-metrics.build.json')],
  // textwidth-trailing.as（阶段三百三十六 · D-T22）断言的是 textWidth / getLineMetrics().width
  // 对**行尾空白**的口径（adl 含尾空格，Skia 的 getLongestLine 不含），全是 Skia 文本后端下的
  // 关系式；纯 C 构建下 textWidth 恒 0，示例自行 skip。同样共用这份 Skia 清单。
  'textwidth-trailing.as': ['--manifest', join(dir, 'autosize-metrics.build.json')],
  // text-letterspacing.as (阶段三百八十六 · G32): TextFormat.letterSpacing must reach the
  // shaper -- Δwidth = characters × letterSpacing -- and the paragraph cache must follow
  // the format. Needs the same Skia text backend as the metric examples above.
  'text-letterspacing.as': ['--manifest', join(dir, 'autosize-metrics.build.json')],
  // sound-nobackend.as（阶段三百九十四）钉「没有音频后端」时的**载入**口径：无解码器不再
  // 被翻成 #2068（那是「数据坏」的罪名），载荷照样记账、length 为 0、play() 返 null；只有
  // 空 Sound 的 play() 才抛。默认构建就是无后端，所以不需要额外清单；带 audio.build.json
  // 的构建里示例整组自跳过。
  'sound-nobackend.as': [],
  // password-stars.as（阶段三百九十三）钉 displayAsPassword 的星号个数按 UTF-16 **码元**：
  // 星号串是布局文本，其宽度就是 N 颗星的宽度，所以只要把 masked "中文ab" 的 textWidth
  // 与字面 "****"/"********" 比一下就能区分码元与字节口径，不需要截图。判据来自 adl 51.4.1
  // （temp/pwd/air/AirPwd.as：20.00 == "****"，8 字节会是 40.00；"😀" == "**"）。同 Skia 文本后端。
  'password-stars.as': ['--manifest', join(dir, 'autosize-metrics.build.json')],
  // text-edit-api.as（阶段三百三十七）钉 replaceText/replaceSelectedText 的区间与
  // 选区口径、赋 .text 重置光标、setSelection(0,0) 收缩；与字体无关，无特殊清单。
  'text-edit-api.as': [],
  // htmltext-metrics.as（阶段三百三十六 · D-T23/D-T24）断言 getLineText、htmlText 块级行高、
  // 规则 leading 与「尾部空行不计 textHeight」，行高相关部分只在 Skia 后端成立（示例自行跳过）。
  'htmltext-metrics.as': ['--manifest', join(dir, 'autosize-metrics.build.json')],
  // text-underline.as（阶段三百四十二 · G28）断言 TextFormat.underline / HTML `<u>` 真的
  // 被**画出来**：1 设备像素、落在 2+ascent+descent/2（12px `_typewriter` 即 y=15）、覆盖该
  // 范围的整个前进宽度（含行尾空格）、每个视觉行一条、leading 不移动它、局部范围与
  // underline=false 的断口、取 run 自己的颜色、混排行按**行盒**落。判据全部来自 adl 51.4.1
  // 逐像素实测（temp/g28/）。纯 C 构建没有文本/光栅后端，示例自行 skip。
  'text-underline.as': ['--manifest', join(dir, 'autosize-metrics.build.json')],
  // tf-scale-metrics.as 断言的是**字体度量 + 字形光栅**（缩放字段的 textWidth/textHeight 口径，
  // 以及「字形按 scaleY 整体缩放、scaleX 不拉宽」的 ink 宽），两者都只在 Skia 文本后端下存在，
  // 故与 bakecrisp.as 一样链 Skia（阶段一百六十九的缩放口径回归）。
  'tf-scale-metrics.as': ['--manifest', join(dir, 'tf-scale-metrics.build.json')],
  // tf-autosize-empty.as（阶段二百三十七）断言的是**空 autoSize 字段的文本度量**：Skia 对
  // 「没有 run 的空段落」把 longestLine 设成 FLT_MIN - FLT_MAX（-3.4028e38），autoSize 把它
  // 写进 _fieldWidth 后整个子树（含 Stage）的 getBounds 变成 +-3.4028235e38。度量只在 Skia
  // 文本后端下存在，故与 autosize-metrics.as 一样链 Skia。
  'tf-autosize-empty.as': ['--manifest', join(dir, 'tf-autosize-empty.build.json')],
  // tf-metrics-cache.as（阶段四百三十八）钉的是 TextField 派生度量缓存的**失效**：
  // 对每一次改动，改动字段的 textWidth/textHeight/maxScrollH/numLines 必须与「按最终
  // 状态新建的孪生字段」逐项相等（含原地改 defaultTextFormat 在 adl 上不重排已排文本、
  // 只有重新赋 .text 才用新格式——temp/dtfprobe/Air 实测）。判据要读真实度量，纯 C 构建
  // textWidth 恒 0 时示例自行 skip，故与 autosize-metrics.as 共用同一份 Skia 清单。
  'tf-metrics-cache.as': ['--manifest', join(dir, 'autosize-metrics.build.json')],
  // tf-grow-bake.as（G34）断言的是**像素**：`tf.text` 变长后，改后的**第一次**重画必须已经完整
  // —— 烘焙/滤镜表面的尺寸来自 as_render_bounds，而它曾直接读还没被 autoSize 更新的 `_fieldWidth`，
  // 于是保留面按上一段文字建、新文字右端被裁，下一次重画才补上（真机「最后一截字晚一点才出现」）。
  // 断言要读回真实字形，纯 C 构建没有光栅后端（draw 是空桩），故与 tf-scale-metrics.as 一样链 Skia。
  'tf-grow-bake.as': ['--manifest', join(dir, 'tf-scale-metrics.build.json')],
  // sbtn-null-up.as 断言的也是**像素**（`upState==NULL` 时 `BitmapData.draw` 什么都不能画、
  // 有 up 态时画的正是 up 态），而纯 C 构建没有光栅后端（draw 是空桩），故与 bakecrisp.as 一样链 Skia。
  'sbtn-null-up.as': ['--manifest', join(dir, 'sbtn-null-up.build.json')],
  // swc-mc-button.as（阶段一百七十一）是 MovieClip 按钮态的渲染层回归：状态在绘制 pass 里结算，
  // 必须真的走一帧（`stage.render`）才观察得到，而且要用像素差断言「状态真的画出来了」——两者都
  // 只在 Skia 构建下存在，故链 swc-bitmap.build.json（它已经带上了 examples/embed-assets/skin.swc，与 swc-shape.as
  // 的渲染层变体同一路子）。
  'swc-mc-button.as': ['--manifest', join(dir, 'swc-bitmap.build.json')],
  // swc-morph.as（阶段三百一十四）钉的是 morph（DefineMorphShape）烘焙后的**显示盒**契约：
  // AIR 把 MorphShape 的 width/height/getBounds/getRect 钉在 ratio 0 的起始形上（实测），
  // 而几何本身随 Ratio 插值。它同样要读 skin.swc，故与 swc-bitmap.as 用同一份清单。
  'swc-morph.as': ['--manifest', join(dir, 'swc-bitmap.build.json')],
  // swc-mask-frames.as（阶段三百一十九）钉的是 clipDepth 遮罩的**逐帧**契约：遮罩不再是
  // 烘焙期算好的静态轮廓，而是每帧从活着的遮罩兄弟对象重建 —— 所以 morph 当遮罩会随
  // PlaceObject2 的 Ratio 变形，帧 100 换字符后新遮罩照样生效，且换字符那一帧不再丢掉
  // 一个子件（AIR 两端都是 4 个子件）。它读 skin.swc，复用 swc-bitmap.as 的清单。
  'swc-mask-frames.as': ['--manifest', join(dir, 'swc-bitmap.build.json')],
  // bitmap-setpixels-endian.as（阶段二百一十六）断言两件事：setPixels 必须按
  // `ByteArray.endian` 解析 32 位字（真应用 ANEVideo 的摄像头帧是 libyuv 的
  // B,G,R,A，靠 littleEndian 声明），以及「`new BitmapData` + setPixels 填出来的
  // 位图在显示列表里必须真的画出像素、改像素后必须跟着变」。前半段是纯算术，
  // 后半段要像素 —— 纯 C 构建没有光栅后端（draw 是空桩），示例自带 TextField 探针
  // 判断后端是否存在并跳过显示列表段，故与 bakecrisp.as 一样链 Skia，保证 CI 真的
  // 跑到后半段。
  'bitmap-setpixels-endian.as': ['--manifest', join(dir, 'bitmap-setpixels-endian.build.json')],
  // bitmap-smoothing.as（阶段二百三十）断言的是 Bitmap.smoothing 的**采样结果**：
  // 16x1 黑白相间的位图按 0.25 缩到 4x1，最近邻只能取到纯 0x00/0xFF，双线性必然混出一个
  // 中间灰。这只有真的跑光栅后端才观察得到（纯 C 构建 draw() 是空桩），故与 bakecrisp.as
  // 一样链 Skia —— 否则这条 pin 在 CI 上会走「skipped」，等于没钉。
  'bitmap-smoothing.as': ['--manifest', join(dir, 'bitmap-smoothing.build.json')],
  // examples/textfield/ 是 TextField 显示矩阵探针（docs/zh-cn/flash-text.md §3）：它报的
  // `textWidth`/`textHeight`/`getLineMetrics` 只有在 Skia 文本后端下才存在，故目录单元
  // 与 bakecrisp.as 一样链 Skia。键带尾部 `/` 以区分目录单元与同名 .as。
  'textfield/': ['--manifest', join(dir, 'textfield', 'textfield.build.json')],
  // ane/ is the FRE host end-to-end: a real ExtensionContext.call() crossing into a
  // native extension and back (docs/zh-cn/ane.md). The manifest is what turns --ane
  // on, and what it points at is a STAGING TREE (ext-aot/com.example.probe), not a
  // packed .ane -- §4.6's default shape. Without either, the build is an ordinary
  // native build and createExtensionContext correctly answers null. The unit is
  // SKIPPED loudly on hosts that cannot load a native extension at all (see
  // aneHostSkipReason). Its --air-app twin is examples/ane-app/, whose own case is
  // registered below the pool.
  'ane/': ['--manifest', join(dir, 'ane', 'ane.build.json')],
  // cache-patch.as（阶段三百七十一 · RepaintBoundary 阶段 C 第三步）钉的是**边界内增量重烘**：
  // cacheAsBitmap 边界第一次 render 全量 rebuild（bake_rebuild），随后同一 bounds 内追加一个
  // drawRect 只带精确脏矩形，第二次 render 必须走 bake_patch（保留 raster surface 局部重绘）
  // 而不是整边界 rebuild。判据是像素（中心先蓝后红），故与 bake-bitmap-swap.as 一样链 Skia。
  'cache-patch.as': ['--manifest', join(dir, 'cache-patch.build.json')],
  // show-redraw-regions.as（阶段三百七十二 · RepaintBoundary 阶段 C）钉的是 showRedrawRegions
  // 真画出脏矩形描边：边界比脏矩形大（右下角静态子对象），首次 draw 整边界重建描边覆盖
  // 整个边界，改左上角图形后再次 draw 增量重烘只描脏矩形。判据是像素，故链 Skia。
  'show-redraw-regions.as': ['--manifest', join(dir, 'show-redraw-regions.build.json')],
  // fps-counter.as（阶段三百七十二 · RepaintBoundary 阶段 C 验收）钉的是「重绘面积降幅」：
  // 静止的大背景 auto-bake 只烘一次、之后 blit，每帧变化的小块走 live。像素断言大背景多帧
  // 不变 + 小块每帧更新。链 Skia。
  'fps-counter.as': ['--manifest', join(dir, 'fps-counter.build.json')],
  // scroll-header-pin.as（阶段三百七十二 · RepaintBoundary 阶段 C 验收）钉的是「滚动列表只重绘
  // 滚动内容，固定 header 一帧不动」：header 在列表容器之外，滚动只改 list.scrollRect（脏只冒泡
  // list 及其祖先），header 像素逐点不变。判据是像素，故链 Skia。
  'scroll-header-pin.as': ['--manifest', join(dir, 'scroll-header-pin.build.json')],
};
// Examples that need an input file absent from the tree. Skipped loudly so the
// suite never reports coverage it did not exercise.
const EXAMPLE_REQUIRES: Record<string, string> = {
  'swc-bitmap.as': join(dir, 'embed-assets', 'skin.swc'),
  'swc-shape.as': join(dir, 'embed-assets', 'skin.swc'),
  'swc-mc-button.as': join(dir, 'embed-assets', 'skin.swc'),
  'swc-morph.as': join(dir, 'embed-assets', 'skin.swc'),
  'swc-mask-frames.as': join(dir, 'embed-assets', 'skin.swc'),
  // E6: the glslang / SPIRV-Cross archives are BUILT, not vendored (they are 14
  // static libraries, ~30 MB, and `build-tools/shader/build.sh` produces them for
  // THIS host). A fresh clone has no such directory, so the unit skips loudly with
  // the command that creates it rather than failing at the linker.
  'native-shader-probe.as': join(dir, '..', 'vendor', 'shader', 'lib'),
  's3d-native-mrt.as': join(dir, '..', 'vendor', 'shader', 'lib'),
  // The FFmpeg archives are VENDORED per platform (vendor/ffmpeg/lib/<key>) and only
  // exist where someone ran the provisioning script; the manifest's link-paths would
  // otherwise fail at the linker instead of saying why.
  'video-headless.as': join(dir, '..', 'vendor', 'ffmpeg'),
};

// Why the extension-bearing example units (`ane/`, `ane-app/`) are skipped instead
// of run on some hosts.
//
// Loading a native extension needs THREE things to agree at once, and all three
// are host-specific: an AIR platform key for this host (currentAnePlatform), a
// built FRE host library for that key's directory (lib/bin/<dir>/asaot.*), and a
// package that actually declares that key. On the arm64 macOS CI runner the second
// one is missing -- only the Windows host library is built today -- and on a
// Windows x86 host the third one is (the fixture ships a Windows-x64 DLL).
// Returning the reason here, rather than hardcoding 'skip on darwin', keeps the
// gate derived from the SAME three decisions the build itself makes: a host that
// can build the example is a host the build would not reject.
//
// `pkg` is whatever the build would be handed as `--ane`: either a package or, for
// a staging tree, the directory holding extension.xml. Both examples share ONE
// fixture tree (examples/ane/build-ane.{bat,sh} writes both copies), so they answer this
// question identically -- but the path is a parameter rather than a constant so a
// future example cannot silently reuse another's answer.
//
// Names the same file the BUILD names when it decides a host library is present
// (src/index.ts stages `asaot.dll` next to the executable and errors if it is not
// in lib/bin/<dir>/), so the gate cannot disagree with the build. Deliberately
// not `asaot.lib`: that is the IMPORT library for linking, not the runtime the
// executable loads.
//
// The NAME is no longer a constant here: it comes from aneHostLibName, the same
// place src/index.ts and `as-aot doctor` get it, so a host whose library is called
// something else (`libasaot.dylib` on macOS) cannot be gated on the Windows name
// and skipped for a file that is right there. The Windows/macOS split is in
// docs/zh-cn/ane.md §3.5.
function aneHostSkipReason(pkg: string): string | null {
  const key = currentAnePlatform();
  if (key === '') return 'this host has no AIR platform key (see docs/zh-cn/ane.md §3.4)';
  const dirName = aneHostDirName(key);
  let hostLib: string;
  try {
    hostLib = join(root, 'lib', 'bin', dirName, aneHostLibName(key));
  } catch (e) {
    // A key that exists but has no host library (iOS links its extensions into the
    // application image) is a host fact, not a missing build step, so it skips with
    // the header's own wording instead of "build it first".
    return String((e as Error).message);
  }
  if (!existsSync(hostLib)) return `the FRE host library (lib/bin/${dirName}/${basename(hostLib)}) is not built for this host`;
  let declares = false;
  try {
    declares = readAne(pkg).platforms.some((p) => p.name === key);
  } catch {
    return 'the ANE fixture could not be read';
  }
  if (!declares) return `the ANE fixture declares no <platform name="${key}"> entry`;
  return null;
}
// The fixture both extension examples are built against. Named once so the two
// units cannot drift onto different trees.
const ANE_FIXTURE = 'com.example.probe';

// The concurrency the example suite actually runs at.
//
// node:test executes TOP-LEVEL tests strictly serially (each is awaited before
// the next one starts), so a per-test `concurrency` option cannot help here —
// the lever is a parent suite, hence the `describe(…, { concurrency })` below.
// Measured on 24 spread-out examples: 91.8 s at jobs=1 vs 13.6 s at jobs=8.
//
// Cap at 12 rather than the core count: each child is a `cc -O2` link over up to
// ~20 MB of static libraries (Skia/SDL2/curl), so unbounded fan-out trades wall
// time for memory pressure on the linker. The cap was 8 until 阶段四百八十二;
// measured on a 12-core host the 364-example pool takes 419.7 s at jobs=8 and
// 263.1 s at jobs=12 (364/364 pass both times), which is why it is 12 now — the
// memory caveat is why it is still a cap and not `availableParallelism()`.
// `ASC_TEST_JOBS=1` restores the exact original fully serial order (the fallback
// to reach for if a future red is ever suspected of being concurrency-induced);
// any other positive integer overrides.
const JOBS = (() => {
  const raw = process.env.ASC_TEST_JOBS;
  if (raw) {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1) return n;
  }
  return Math.min(availableParallelism(), 12);
})();

// Run one example unit: compile -> link -> run. node:test turns a non-zero exit
// into a test failure, so this only surfaces the captured output and rethrows.
//
// The spawn must be ASYNC (`execFile`, not `execFileSync`). A synchronous spawn
// pins the single JS thread for the child's whole lifetime, which is what kept
// this file serial no matter what concurrency the runner was given: with the
// sync form the pool below would still run one unit at a time. `out` is passed
// in (rather than computed here) so the `temp/regress-out/<seq>-<label>` paths
// stay deterministic under concurrency — they are numbered in registration
// order, not completion order.
async function runExample(label: string, args: string[], out: string, env?: Record<string, string>): Promise<void> {
  try {
    await runAsync('node', ['src/index.ts', ...args, '-o', out, '--run'], {
      cwd: root,
      timeout: EXAMPLE_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, ...env },
    });
    console.log(`PASS  ${label}`);
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; signal?: string | null };
    console.log(`FAIL  ${label}`);
    if (e.stdout) process.stdout.write(e.stdout);
    if (e.stderr) process.stderr.write(e.stderr);
    if (e.signal === 'SIGTERM') console.log(`  (timed out after ${EXAMPLE_TIMEOUT_MS}ms)`);
    throw err;
  }
}

// One node:test case per example unit, so a single example can be re-run with
// e.g. `node --test --test-name-pattern=dyn-prop test/examples.ts`. The wrapper
// suite only adds a `describe` level to the report; the case names are unchanged,
// so `--test-name-pattern` still matches them directly.

// Examples whose AS3 code uses a FIXED path under the user's home directory as
// scratch space, so two of them running at once fight over the same directory.
//
// Measured 2026-11-05 in a full `node test.ts` at jobs=8: `file-ops.as` died with
// `Uncaught exception: Error #3003: File or directory does not exist.` because it
// starts with `if (work.exists) work.deleteDirectory(true); work.createDirectory();`
// on `~/work` while `file-listing-async.as` (which also resolves `~/work`) was
// reading it. It passes on its own and in the three-file group; only the full
// suite's interleaving hits it -- the classic flake, now with a named cause.
//
// They are NOT made unique per run: the examples double as adl-oracle transcripts
// whose paths are part of the measured behaviour. They get their own serial lane
// instead, which is also the right home for any future example that touches host
// state outside temp/regress-out.
const HOST_STATE_FILES = new Set([
  'file-ops.as',
  'file-listing-async.as',
  'file-symlink.as',
  // move-to-trash.as creates a uniquely named dir but then trashes files under
  // ~/.Trash, which a concurrent trash-listing example could observe mid-flight.
  'move-to-trash.as',
]);

// Examples whose build asks for a HOST-SPECIFIC feature. Elsewhere the compiler's
// answer is already correct and loud -- `--features tray` refuses with "feature
// 'tray' needs a darwin host: the status item is an NSStatusItem (AppKit)" -- and
// test/unit pins that wording, so treating the refusal as a failing unit would
// report the right behaviour as a bug. The unit skips instead, with the reason.
const EXAMPLE_HOSTS: Record<string, string> = {
  'status-item.as': 'darwin',
};

function registerFileExample(name: string): void {
  const required = EXAMPLE_REQUIRES[name];
  const out = scratchOut(name);
  test(`example: ${name}`, async (t) => {
    const needHost = EXAMPLE_HOSTS[name];
    if (needHost && process.platform !== needHost) {
      const why = `needs a ${needHost} host (this one is ${process.platform})`;
      console.log(`SKIP  ${name} (${why})`);
      t.skip(why);
      return;
    }
    if (SYMLINK_NEEDS_FIXTURE.has(name) && symlinkSkipReason !== null) {
      console.log(`SKIP  ${name} (${symlinkSkipReason})`);
      t.skip(symlinkSkipReason);
      return;
    }
    if (required && !existsSync(required)) {
      console.log(`SKIP  ${name} (needs ${resolve(required)}, not present)`);
      t.skip(`needs ${resolve(required)}, not present`);
      return;
    }
    await runExample(name, [join(dir, name), ...(EXAMPLE_ARGS[name] ?? [])], out, EXAMPLE_ENV[name]);
  });
}

describe(`examples (jobs=${JOBS})`, { concurrency: JOBS }, () => {
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    if (e.isDirectory()) {
      // Multi-file example: compile every .as in the subdirectory (recursively) as one unit.
      const subDir = join(dir, e.name);
      const subFiles = collectAsFiles(subDir);
      if (subFiles.length === 0) continue;
      if (e.name === 'air-native') {
        for (const g of GREENSOCK_CORE) subFiles.push(join(AS_LIBRARY, g));
      }
      // The library files are NOT under subDir, so their label is written relative to
      // examples/ (e.g. `as-library/com/greensock/TweenLite.as`): the old
      // `slice(subDir.length + 1)` would have printed a truncated absolute path.
      const names = subFiles.map((f) => (f.startsWith(subDir) ? f.slice(subDir.length + 1) : relative(dir, f)));
      const label = `${e.name}/ (${names.join(', ')})`;
      const out = scratchOut(label);
      test(`example: ${e.name}/ (dir unit)`, async (t) => {
        if (e.name === 'ane') {
          const why = aneHostSkipReason(join(subDir, 'ext-aot', ANE_FIXTURE));
          if (why) {
            console.log(`SKIP  ${label} (needs a platform that can load a native extension: ${why})`);
            t.skip(why);
            return;
          }
        }
        // Live guard: the directory unit must leave its source tree untouched.
        // Snapshot before/after so the assertion covers whatever the compiler
        // happens to write (a future `-o` default change would show up here, not in
        // a structural grep of this file).
        //
        // The snapshot MUST be recursive: the litter that motivated this guard
        // landed in a NESTED directory (air-native's sorted-first source is
        // src/demo/ArrayDemos.as, so with no `-o` the default output path put
        // ArrayDemos.c + the ArrayDemos binary into examples/air-native/src/demo/).
        // A top-level-only readdir would have watched the one directory the bug
        // never touched and reported PASS.
        const before = readdirSync(subDir, { recursive: true }).sort();
        await runExample(label, [...subFiles, ...(EXAMPLE_ARGS[`${e.name}/`] ?? [])], out);
        const after = readdirSync(subDir, { recursive: true }).sort();
        assert.deepStrictEqual(after, before,
          `[no-src-litter] ${e.name}/ wrote into its own source dir: ${after.filter((n) => !before.includes(n)).join(', ')}`);
      });
    } else if (e.name.endsWith('.as') && !SKIP_FILES.has(e.name)) {
      // Host-state examples run in the serial lane below, never here.
      if (HOST_STATE_FILES.has(e.name)) continue;
      registerFileExample(e.name);
    }
  }
});

// The serial lane. Top-level suites run one after another, so nothing here
// overlaps the pool above -- which is the whole point.
describe('examples (host-state, serial)', { concurrency: 1 }, () => {
  for (const name of HOST_STATE_FILES) {
    if (!existsSync(join(dir, name)) || SKIP_FILES.has(name)) continue;
    registerFileExample(name);
  }
});

// The AIR-app GPU window path (阶段一百二十六). The directory unit above compiles
// air-native's .as files WITHOUT --air-app, so ASC_RENDER_WINGPU is never defined
// there — which means the whole GPU-window code path (the sk_gpu_* seam and the
// metal_glue.mm / d3d_glue.cc backends behind it) was compiled by NO test at all.
// That blindness is not theoretical: on 2026-10-09 the backend-neutral seam was
// implemented on D3D12 only, so every macOS AIR app failed to LINK
// (`_sk_gpu_begin_frame` / `_sk_gpu_flush`, referenced from _ASC_window_render)
// while the whole suite stayed green.
// This case builds the demo the way a user does and checks only that it COMPILES
// AND LINKS: --run would open a real window and never return (and the smoke run is
// covered by the air-native directory unit above, which is the same program).
// It carries its own timeout: this is the only case that compiles Skia, SDL2 and
// curl glue from source and links ~20 MB of static libraries.
test('example: air-native (--air-app + renderMode=direct: compile+link only)', async (t) => {
  const xml = join(dir, 'air-native', 'air-native-app.xml');
  const vendorLibs = ['skia', 'sdl2', 'curl'].map((v) => join(root, 'vendor', v));
  if (!existsSync(xml) || !vendorLibs.every((p) => existsSync(p))) {
    console.log('SKIP  air-native (--air-app: needs the native Skia/SDL2/curl vendor libs)');
    t.skip('needs vendor/skia, vendor/sdl2 and vendor/curl');
    return;
  }
  // Deliberately OUTSIDE the concurrent suite above (it is registered after it,
  // and top-level tests are serial): this one compiles Skia/SDL2/curl glue from
  // source and links ~20 MB of static libraries, so it wants the machine to
  // itself rather than one of the six pool slots.
  // `--as-class-path` is how the app reaches its library now (阶段二百五十四): the
  // GreenSock sources left examples/air-native/src/com for examples/as-library.
  // Without it the reach closure cannot resolve `Cubic` and codegen fails with
  // "undefined variable 'Cubic'" -- which is the correct, loud failure, not a SKIP:
  // a missing library must never quietly downgrade this case to a pass.
  await runAsync('node', ['src/index.ts', '--air-app', xml, '--main-class', 'Main',
    '--as-class-path', AS_LIBRARY,
    '--target', 'native', '-o', scratchOut('air-native-app')],
    { cwd: root, timeout: 240_000, maxBuffer: 64 * 1024 * 1024 });
  console.log('PASS  air-native (--air-app)');
});

// E20 GPU direct-render verify demo (--air-app + renderMode=direct + --features
// yuv420). Its Main.as names BitmapData.setYuv420, which only exists under the
// yuv420 switch, and --run would open a Metal window -- so, like air-native above,
// this is compile+link only (the GPU colour verify itself is a manual run, see
// examples/yuv420-gpu/README.md). Serial: it compiles Skia/SDL2/Metal glue from
// source and links ~20 MB of static libraries.
test('example: yuv420-gpu/ (--air-app + --features yuv420: compile+link only)', async (t) => {
  const xml = join(dir, 'yuv420-gpu', 'app.xml');
  const vendorLibs = ['skia', 'sdl2'].map((v) => join(root, 'vendor', v));
  if (!existsSync(xml) || !vendorLibs.every((p) => existsSync(p))) {
    console.log('SKIP  yuv420-gpu (--air-app: needs the native Skia/SDL2 vendor libs)');
    t.skip('needs vendor/skia and vendor/sdl2');
    return;
  }
  // --air-app REGENERATES <filename>.build.json beside the descriptor, and this
  // example's tracked manifest is a hand-maintained HOST TEMPLATE (${mac:}/${win:}).
  // Running it in place therefore overwrote the dual-platform template with a
  // single-host one on every full-suite run -- measured: a macOS run turned it back
  // into metal_glue.mm/macos-arm64, and the committed Windows-only version failed a
  // macOS --manifest build at SDL_syswm.h's `#include <windows.h>` (阶段四百五十七).
  // air-native sidesteps this by gitignoring its generated manifest; here the file
  // is a tracked artifact, so the descriptor + sources are copied into scratch and
  // the generator writes THERE.
  const fx = join(SCRATCH, 'yuv420-gpu-fixture');
  rmSync(fx, { recursive: true, force: true });
  mkdirSync(fx, { recursive: true });
  cpSync(xml, join(fx, 'app.xml'));
  cpSync(join(dir, 'yuv420-gpu', 'src'), join(fx, 'src'), { recursive: true });
  await runAsync('node', ['src/index.ts', '--air-app', join(fx, 'app.xml'), '--main-class', 'Main',
    '--features', 'yuv420',
    '--target', 'native', '-o', scratchOut('yuv420-gpu-app')],
    { cwd: root, timeout: 240_000, maxBuffer: 64 * 1024 * 1024 });
  console.log('PASS  yuv420-gpu (--air-app + --features yuv420)');
});

// GPU transparent window (阶段四百五十八). Compile+link only, for the same reason as
// yuv420-gpu above: the assertion is the COMPOSITED window's alpha, which only a real
// window capture can read (BitmapData.draw reads the display list, not the window
// server). The measured numbers and the capture recipe live in the example's README
// and docs/zh-cn/skia.md §6.8. macOS-only: the fix is the Cocoa layer-hosting step,
// and Windows' transparent present is UpdateLayeredWindow on the CPU path.
test('example: transparent-gpu/ (--air-app: compile+link only)', async (t) => {
  const xml = join(dir, 'transparent-gpu', 'app.xml');
  const vendorLibs = ['skia', 'sdl2'].map((v) => join(root, 'vendor', v));
  if (process.platform !== 'darwin' || !existsSync(xml) || !vendorLibs.every((p) => existsSync(p))) {
    const why = process.platform !== 'darwin' ? 'needs a darwin host' : 'needs vendor/skia and vendor/sdl2';
    console.log(`SKIP  transparent-gpu (${why})`);
    t.skip(why);
    return;
  }
  // In place is safe here: the generated manifest is gitignored (like air-native's),
  // so --air-app rewriting it cannot clobber a tracked artifact.
  await runAsync('node', ['src/index.ts', '--air-app', xml, '--main-class', 'Main',
    '--target', 'native', '-o', scratchOut('transparent-gpu-app')],
    { cwd: root, timeout: 240_000, maxBuffer: 64 * 1024 * 1024 });
  console.log('PASS  transparent-gpu (--air-app)');
});

// Multi-touch dispatch (阶段四百八十三 M1). Compile+link only for the same reason as
// the two above: the assertions are the DISPATCHED events, which need a real window
// and a running event pump (the probe injects synthetic SDL_TouchFingerEvents through
// Stage.dispatchTouch and reads them back in a later frame). The measured sequence and
// the capture recipe live in examples/touch/README.md.
test('example: touch/ (--air-app: compile+link only)', async (t) => {
  const xml = join(dir, 'touch', 'app.xml');
  const vendorLibs = ['skia', 'sdl2'].map((v) => join(root, 'vendor', v));
  if (!existsSync(xml) || !vendorLibs.every((p) => existsSync(p))) {
    console.log('SKIP  touch (--air-app: needs the native Skia/SDL2 vendor libs)');
    t.skip('needs vendor/skia and vendor/sdl2');
    return;
  }
  // Copied into scratch for the same reason as yuv420-gpu: --air-app REGENERATES
  // <filename>.build.json beside the descriptor, and this example has no tracked
  // template to clobber -- but running in place would still drop an untracked
  // build.json into the source tree on every full-suite run.
  const fx = join(SCRATCH, 'touch-fixture');
  rmSync(fx, { recursive: true, force: true });
  mkdirSync(fx, { recursive: true });
  cpSync(xml, join(fx, 'app.xml'));
  cpSync(join(dir, 'touch', 'src'), join(fx, 'src'), { recursive: true });
  await runAsync('node', ['src/index.ts', '--air-app', join(fx, 'app.xml'), '--main-class', 'Main',
    '--target', 'native', '-o', scratchOut('touch-app')],
    { cwd: root, timeout: 240_000, maxBuffer: 64 * 1024 * 1024 });
  console.log('PASS  touch (--air-app)');
});

// The WINDOWED Lottie demo. examples/lottie.as is headless (it only draws into a
// BitmapData), so it cannot tell a working display-list Lottie from one whose
// frames advance while the compositor keeps a stale bake -- that gap is exactly what
// this example exists for (see TODO stage 490). Automated coverage is compile+link
// only: a window must not be opened by the suite, and the on-screen motion is verified
// by hand (two screenshots a second apart, plus a stage-level pixel readback compared
// against a Skottie direct-drive reference).
test('example: lottie-window/ (--air-app: compile+link only)', async (t) => {
  const xml = join(dir, 'lottie-window', 'app.xml');
  const assets = join(dir, 'lottie-assets');
  const vendorLibs = ['skia', 'sdl2'].map((v) => join(root, 'vendor', v));
  if (!existsSync(xml) || !existsSync(assets) || !vendorLibs.every((p) => existsSync(p))) {
    console.log('SKIP  lottie-window (--air-app: needs the native Skia/SDL2 vendor libs)');
    t.skip('needs vendor/skia, vendor/sdl2 and examples/lottie-assets');
    return;
  }
  // Copied into scratch for the same reason as touch: --air-app REGENERATES the
  // build.json beside the descriptor. The fixture keeps the SAME depth as
  // examples/lottie-window so the [Embed] paths (../../lottie-assets/...) resolve,
  // which is why the assets are staged next to the fixture rather than inside it.
  const fx = join(SCRATCH, 'lottie-window-fixture');
  const fxAssets = join(SCRATCH, 'lottie-assets');
  rmSync(fx, { recursive: true, force: true });
  rmSync(fxAssets, { recursive: true, force: true });
  mkdirSync(fx, { recursive: true });
  cpSync(xml, join(fx, 'app.xml'));
  cpSync(join(dir, 'lottie-window', 'src'), join(fx, 'src'), { recursive: true });
  cpSync(assets, fxAssets, { recursive: true });
  await runAsync('node', ['src/index.ts', '--air-app', join(fx, 'app.xml'), '--main-class', 'Main',
    '--features', 'lottie', '--target', 'native', '-o', scratchOut('lottie-window-app')],
    { cwd: root, timeout: 240_000, maxBuffer: 64 * 1024 * 1024 });
  console.log('PASS  lottie-window (--air-app)');
});

// iOS window-arm probe (阶段四百八十八). Compile+link only, on the NATIVE target: what
// it reports is the stage size, the presented frames and the dispatched touches, all
// of which need an iOS Simulator or a device. The measured iOS runs and the recipe
// live in examples/ios/README.md; the iOS build layer itself (triples, entry shim,
// window arm, signing, --package ipa) is pinned in test/unit/ios.ts.
test('example: ios/ (--air-app: compile+link only)', async (t) => {
  const xml = join(dir, 'ios', 'app.xml');
  const vendorLibs = ['skia', 'sdl2'].map((v) => join(root, 'vendor', v));
  if (!existsSync(xml) || !vendorLibs.every((p) => existsSync(p))) {
    console.log('SKIP  ios (--air-app: needs the native Skia/SDL2 vendor libs)');
    t.skip('needs vendor/skia and vendor/sdl2');
    return;
  }
  // Copied into scratch for the same reason as touch: --air-app regenerates
  // <filename>.build.json beside the descriptor, and running in place would drop
  // an untracked build.json into the source tree on every full-suite run.
  const fx = join(SCRATCH, 'ios-fixture');
  rmSync(fx, { recursive: true, force: true });
  mkdirSync(fx, { recursive: true });
  cpSync(xml, join(fx, 'app.xml'));
  cpSync(join(dir, 'ios', 'src'), join(fx, 'src'), { recursive: true });
  await runAsync('node', ['src/index.ts', '--air-app', join(fx, 'app.xml'), '--main-class', 'Main',
    '--target', 'native', '-o', scratchOut('ios-app')],
    { cwd: root, timeout: 240_000, maxBuffer: 64 * 1024 * 1024 });
  console.log('PASS  ios (--air-app)');
});

// Web-arm touch probe (阶段四百八十五 M3). Compile+link only, and on the NATIVE target:
// its assertions are the DOM touch events it waits for, which need a browser (the
// measured run + the drive recipe are in examples/touch/README.md). Building it
// natively still keeps the AS3 half compiling and linking; the web glue itself is
// pinned structurally in test/unit/touch.ts (the seam both backends must define).
test('example: touch-web/ (--air-app: compile+link only)', async (t) => {
  const xml = join(dir, 'touch-web', 'app.xml');
  const vendorLibs = ['skia', 'sdl2'].map((v) => join(root, 'vendor', v));
  if (!existsSync(xml) || !vendorLibs.every((p) => existsSync(p))) {
    console.log('SKIP  touch-web (--air-app: needs the native Skia/SDL2 vendor libs)');
    t.skip('needs vendor/skia and vendor/sdl2');
    return;
  }
  const fx = join(SCRATCH, 'touch-web-fixture');
  rmSync(fx, { recursive: true, force: true });
  mkdirSync(fx, { recursive: true });
  cpSync(xml, join(fx, 'app.xml'));
  cpSync(join(dir, 'touch-web', 'src'), join(fx, 'src'), { recursive: true });
  await runAsync('node', ['src/index.ts', '--air-app', join(fx, 'app.xml'), '--main-class', 'Main',
    '--target', 'native', '-o', scratchOut('touch-web-app')],
    { cwd: root, timeout: 240_000, maxBuffer: 64 * 1024 * 1024 });
  console.log('PASS  touch-web (--air-app)');
});

test('example: native-window.as (windowed: compile+link only)', async (t) => {
  // A windowed program is not part of the run suite -- native-window.as opens a real
  // window, ticks on the application frame clock and only returns when
  // nativeApplication.exit() is reached -- but it is where every NativeWindow pin in
  // test/unit/platform.ts is read from, so it has to keep COMPILING and LINKING.
  // (Manual run: `node src/index.ts examples/native-window.as
  //  --manifest examples/window.build.example.json --run`.)
  const manifest = join(dir, 'window.build.example.json');
  const vendorLibs = ['skia', 'sdl2'].map((v) => join(root, 'vendor', v));
  if (!existsSync(manifest) || !vendorLibs.every((p) => existsSync(p))) {
    console.log('SKIP  native-window (needs the native Skia/SDL2 vendor libs)');
    t.skip('needs vendor/skia and vendor/sdl2');
    return;
  }
  // Serial, like the air-native case above: it links ~20 MB of static libraries.
  await runAsync('node', ['src/index.ts', 'examples/native-window.as',
    '--manifest', manifest, '-o', scratchOut('native-window')],
    { cwd: root, timeout: 240_000, maxBuffer: 64 * 1024 * 1024 });
  console.log('PASS  native-window (compile+link)');
});

test('example: s3d-multiwindow.as (windowed GPU: compile+link only)', async (t) => {
  // 阶段四百三十六: Stage3D's composite surface stopped being a process-wide
  // singleton. The example asserts what is observable from AS3 -- two stages with
  // their own stage3Ds, two Context3Ds with their own back buffers and their own
  // content, Stage3D.x/y bounds (#2006) and visible -- and it must keep compiling
  // and linking against a window GPU backend PLUS a stage3d backend, which no other
  // example walks in this direction (two simultaneous contexts).
  //
  // The manifest is host-portable (${mac:} Metal + stage3d_glue.mm, ${win:} D3D12 +
  // stage3d_d3d.cc), because this suite runs on both. It used to spell the macOS
  // inputs literally, so on Windows the same case compiled macOS SDL headers and died
  // at `SDL_config.h: #error` -- a red that said nothing about the product. The
  // compile+link half is what a suite can check on either host; the pixel half needs
  // a real window on either.
  // (Manual run: `node src/index.ts examples/s3d-multiwindow.as
  //  --manifest examples/s3d-multiwindow.build.json --run`; the pixel-level
  //  "each window shows its own surface" evidence lives in TODO.md's stage section.)
  // (Manual run: `node src/index.ts examples/s3d-multiwindow.as
  //  --manifest examples/s3d-multiwindow.build.json --run`; the pixel-level
  //  "each window shows its own surface" evidence lives in TODO.md's stage section.)
  const manifest = join(dir, 's3d-multiwindow.build.json');
  const vendorLibs = ['skia', 'sdl2'].map((v) => join(root, 'vendor', v));
  if (!existsSync(manifest) || !vendorLibs.every((p) => existsSync(p))) {
    console.log('SKIP  s3d-multiwindow (needs the native Skia/SDL2 vendor libs)');
    t.skip('needs vendor/skia and vendor/sdl2');
    return;
  }
  await runAsync('node', ['src/index.ts', 'examples/s3d-multiwindow.as',
    '--manifest', manifest, '-o', scratchOut('s3d-multiwindow')],
    { cwd: root, timeout: 240_000, maxBuffer: 64 * 1024 * 1024 });
  console.log('PASS  s3d-multiwindow (compile+link)');
});

test('example: s3d-multiviewport.as (windowed GPU: compile+link only)', async (t) => {
  // 阶段四百六十八: AIR's desktop runtime provides FOUR Stage3D viewports (adl 51.4.1
  // measures stage.stage3Ds.length == 4); the runtime used to lazily create one and
  // composite only [0]. The example asserts what AS3 can observe -- length 4, two
  // distinct Stage3D/Context3D on ONE stage, each viewport keeping its own rendered
  // colour, Stage3D.x/y bounds (#2006) and visible -- and must keep compiling and
  // linking against a window GPU backend plus a stage3d backend with two simultaneous
  // contexts in the SAME window. The pixel-level "[1] obscures [0] in the overlap"
  // half needs a real window (screenshot evidence in TODO.md's stage section).
  const manifest = join(dir, 's3d-multiviewport.build.json');
  const vendorLibs = ['skia', 'sdl2'].map((v) => join(root, 'vendor', v));
  if (!existsSync(manifest) || !vendorLibs.every((p) => existsSync(p))) {
    console.log('SKIP  s3d-multiviewport (needs the native Skia/SDL2 vendor libs)');
    t.skip('needs vendor/skia and vendor/sdl2');
    return;
  }
  await runAsync('node', ['src/index.ts', 'examples/s3d-multiviewport.as',
    '--manifest', manifest, '-o', scratchOut('s3d-multiviewport')],
    { cwd: root, timeout: 240_000, maxBuffer: 64 * 1024 * 1024 });
  console.log('PASS  s3d-multiviewport (compile+link)');
});

// The encoded-audio path: Sound.load(URLRequest) over a real .mp3 fixture, then
// SoundChannel playback and soundComplete.
//
// Neither existing audio example covers it. `examples/audio.as` feeds synthesized
// PCM to loadPCMFromByteArray and `examples/embed.as` decodes an mp3 embedded at
// compile time -- so the whole FILE-loading route (bytesLoaded/bytesTotal/url/id3
// after an asynchronous load) had no regression input at all, and the three pins
// that used to assert it were reading a THIRD-PARTY Starling sample's AssetManager
// (deleted with the external fixtures in 阶段一百九十八). This one is self-owned.
//
// It is WINDOWED and therefore compile+link only: soundComplete is dispatched by
// as_audio_tick() from the window frame loop, so the example must run inside a real
// window -- which is also why `audio/` is in SKIP_DIRS above. The 38 self-checks run
// on a manual windowed launch (`--run`, see the source header for the command);
// fifteen of them are the filesystem half (File metadata, FileStream read ->
// loadCompressedDataFromByteArray, createTempFile -> WAV write -> header read back ->
// deleteFile), which is the only place the flash.filesystem write path is exercised
// from an example rather than a probe.
// Serial like the two cases above: it compiles the Skia/SDL2/miniaudio glue from
// source and links ~20 MB of static libraries.
test('example: video/ (windowed: compile+link only)', async (t) => {
  // The player, not a test fixture: it runs 31 assertions and then hands the window
  // to the user (Open file.../Pause/Seek), so there is no exit to wait for. What the
  // suite can honestly check is that the manifest a USER builds actually compiles and
  // links -- that is the half the old false green never touched (it built without
  // this manifest at all, see SKIP_DIRS above). The video-in-window assertions are a
  // manual run: `node src/index.ts examples/video/VideoPlayer.as
  // --manifest examples/video/video.build.json -o temp/video-player.exe --run`.
  const entry = join(dir, 'video', 'VideoPlayer.as');
  const manifest = join(dir, 'video', 'video.build.json');
  const fixtures = ['media/clip.mp4', 'media/clip.flv', 'media/clip.ts', 'media/clip.mkv']
    .map((f) => join(dir, 'video', f));
  const vendorLibs = ['skia', 'sdl2', 'ffmpeg'].map((v) => join(root, 'vendor', v));
  if (!existsSync(entry) || !existsSync(manifest) || !fixtures.every((p) => existsSync(p))
      || !vendorLibs.every((p) => existsSync(p))) {
    console.log('SKIP  video/ (needs the Skia/SDL2/FFmpeg vendor libs and examples/video/media/{clip.mp4,clip.flv,clip.ts,clip.mkv})');
    t.skip('needs vendor/skia, vendor/sdl2, vendor/ffmpeg and the four media fixtures');
    return;
  }
  // Serial, like the three cases above: Skia/SDL2/FFmpeg glue from source and ~20 MB
  // of static libraries.
  await runAsync('node', ['src/index.ts', entry,
    '--manifest', manifest, '-o', scratchOut('video-player')],
    { cwd: root, timeout: 240_000, maxBuffer: 64 * 1024 * 1024 });
  console.log('PASS  video/ (compile+link)');
});

test('example: audio/ (windowed: compile+link only)', async (t) => {
  const entry = join(dir, 'audio', 'AudioPlayer.as');
  const manifest = join(dir, 'audio', 'player.build.json');
  const fixture = join(dir, 'audio', 'movers-vol2.mp3');
  const vendorLibs = ['skia', 'sdl2'].map((v) => join(root, 'vendor', v));
  if (!existsSync(entry) || !existsSync(manifest) || !existsSync(fixture)
      || !vendorLibs.every((p) => existsSync(p))) {
    console.log('SKIP  audio/ (needs the native Skia/SDL2 vendor libs and examples/audio/movers-vol2.mp3)');
    t.skip('needs vendor/skia, vendor/sdl2 and examples/audio/{AudioPlayer.as,player.build.json,movers-vol2.mp3}');
    return;
  }
  await runAsync('node', ['src/index.ts', entry,
    '--manifest', manifest, '-o', scratchOut('audio-player')],
    { cwd: root, timeout: 240_000, maxBuffer: 64 * 1024 * 1024 });
  console.log('PASS  audio/ (compile+link)');
});

// The DESCRIPTOR-to-extension chain, end to end: an app whose app.xml declares
// `<extensions><extensionID>` and knows no path at all.
//
// Four separate mechanisms have to agree, and each one is invisible to every other
// test in this file:
//   1. parseAirApp() reads the <extensions> id out of the descriptor.
//   2. --air-app resolves that id over the app directory's ext-aot/ (then lib/, then
//      ext-folder/) -- unit: air-app/Extensions pins the resolution itself, but only
//      against temp directories it writes.
//   3. the resolved path reaches the MANIFEST as `ane-paths`, which is what turns
//      --ane on and makes the generated C carry as_ane_descs[].
//   4. the build stages the library as <out>/extensions/<id>/<platform>/ and the
//      program actually loads it -- the only step that proves a real tree rather
//      than a well-shaped path.
//
// Unlike air-native's case directly above, this one CAN run: the descriptor is
// <visible>false</visible>, so the program renders one frame offscreen and exits
// instead of opening a window that never returns. That is what makes the assertions
// inside examples/ane-app/src/Main.as (a context for the declared id, native code
// answering, a native status event, dispose) part of the coverage rather than prose.
//
// Serial, and gated three ways, all of which are host facts rather than
// preferences: the native Skia vendor libs (this compiles skia_glue.cc and links
// ~20 MB of static libraries -- and `needs a real GDI` is what the two src/air-app.ts
// link-set defects above were), the FRE host library, and a fixture that declares
// this host's AIR platform key. On the arm64 macOS CI runner the last two fail, so
// the case SKIPS loudly there instead of pretending to have covered it.
test('example: ane-app (--air-app + "<extensions>" id -> ext-aot: build+stage+run)', async (t) => {
  const appDir = join(dir, 'ane-app');
  const xml = join(appDir, 'ane-app.xml');
  const vendorLibs = ['skia', 'sdl2', 'curl'].map((v) => join(root, 'vendor', v));
  if (!existsSync(xml) || !vendorLibs.every((p) => existsSync(p))) {
    console.log('SKIP  ane-app (--air-app: needs the native Skia/SDL2/curl vendor libs)');
    t.skip('needs vendor/skia, vendor/sdl2 and vendor/curl');
    return;
  }
  const fixture = join(appDir, 'ext-aot', ANE_FIXTURE);
  const why = aneHostSkipReason(fixture);
  if (why) {
    console.log(`SKIP  ane-app (needs a platform that can load a native extension: ${why})`);
    t.skip(why);
    return;
  }
  const out = scratchOut('ane-app');
  await runAsync('node', ['src/index.ts', '--air-app', xml, '--main-class', 'aneapp.Main',
    '--target', 'native', '-o', out, '--run'],
    { cwd: root, timeout: 240_000, maxBuffer: 64 * 1024 * 1024 });

  // The two artifacts of step 3/4 above, asserted where they land. The run already
  // proves the library loaded (a null context throws no Error but fails an assertion
  // -- see Main.as), so these two exist to catch the quieter shape of the same
  // failure: a manifest that records the path but a `load` that resolves somewhere
  // else (the runtime resolves `extensions/` next to the EXECUTABLE, so an -o that
  // puts the executable outside the build directory is a real trap).
  const manifest = JSON.parse(readFileSync(join(appDir, 'ane-app.build.json'), 'utf8')) as Record<string, unknown>;
  assert.deepStrictEqual(manifest['ane-paths'], [`ext-aot/${ANE_FIXTURE}`],
    'the descriptor id must resolve to the ext-aot staging tree');
  // Next to the EXECUTABLE, which on Windows means the same directory with a `.exe`
  // appended to the basename -- so the directory is `dirname(out)`, not `out`.
  const staged = join(dirname(out), 'extensions', ANE_FIXTURE);
  assert.ok(existsSync(staged), `the extension was not staged beside the executable: ${staged}`);
  console.log('PASS  ane-app (--air-app)');
});
// flash.system.System.exit(code:uint) -- the STATUS half (阶段二百四十五).
//
// The pool above runs `examples/system-exit.as`, which proves the ZERO-code case
// (and is only runnable at all because the status main() returns really is the
// recorded one). A non-zero code cannot live there -- node:test reads any
// non-zero exit as a failure -- so its twin is in SKIP_FILES and driven here,
// where the status is asserted directly. Without this, `return as_exit_status;`
// could regress to `return 0;` and every other test would still pass.
test('example: system-exit-status.as (process status = the System.exit code)', async () => {
  const out = scratchOut('system-exit-status');
  await runAsync('node', ['src/index.ts', join(dir, 'system-exit-status.as'), '-o', out],
    { cwd: root, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
  // Windows appends `.exe` to an extensionless -o (lld-link's output name); POSIX
  // has no such convention, so the executable is the path as given there.
  const exe = process.platform === 'win32' && !out.toLowerCase().endsWith('.exe') ? `${out}.exe` : out;
  // execFile RESOLVES only on status 0, so a non-zero exit arrives as a rejection
  // whose `code` is the status and whose `stdout` is what the program printed.
  let status = 0;
  let printed = '';
  try {
    const r = await runAsync(exe, [], { timeout: 60_000, maxBuffer: 1024 * 1024 });
    printed = r.stdout;
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    status = typeof err.code === 'number' ? err.code : -1;
    printed = `${err.stdout ?? ''}${err.stderr ?? ''}`;
  }
  // The example's own output is checked BEFORE the status: a program that never
  // reached the call would also exit 0, and `before` is what proves it did.
  assert.match(printed, /system-exit-status: before/);
  assert.strictEqual(status, 7,
    `System.exit(7) must become the process status; got ${status} (stdout=${printed})`);
  // The teardown is DEFERRED to the frame boundary (same as NativeApplication.exit),
  // so the statements after the call still run -- a documented choice, not an
  // accident, and it is what makes `after` observable at all.
  assert.match(printed, /system-exit-status: after/);
  console.log('PASS  system-exit-status (status 7)');
});
