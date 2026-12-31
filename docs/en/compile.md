# as-aot Compilation Guide

> This document explains the complete compilation pipeline, command-line arguments, build manifest, and
> multi-target backends of `as-aot` (as3compiler). It is aimed at users and collaborators who want to
> **compile, link, and produce an executable (or a WASI `.wasm`)**.

## Installation

`as-aot` is published as an npm package (package name `as3compiler`). After installation, the `as-aot`
command is automatically added to PATH:

```bash
# Install globally from the npm registry
npm install -g as3compiler

# Or local development: create a global symlink in the project directory (equivalent to global install)
npm link
```

After installation you can invoke it directly (all examples in this document use the `as-aot` command):

```bash
as-aot examples/hello.as --run
```

When not installed, use an equivalent form (the two are equivalent; note that npm script argument passing
requires a `--` separator):

```bash
node src/index.ts examples/hello.as --run
npm run compile -- examples/hello.as --run
```

## 1. Compilation Pipeline Overview

The `as-aot` frontend only does "translation": it compiles an ActionScript 3 subset into **readable C**, and
hands optimization and machine-code generation to a mature C compiler (`cc`/`clang -O2`), not reinventing the
wheel (same idea as TypePHP).

```
ActionScript source (.as)
        │  lexer.ts      lexical analysis (tokens)
        ▼
        │  parser.ts     recursive-descent parsing (AST)
        ▼
        │  codegen.ts    semantics + C code generation
        ▼
       C source (.c)                    ← kept on disk, for reading
        │  build.ts      build orchestration (build manifest JSON + -I/-L/-l/-D + --target)
        ▼
  ┌──────┴────────┐
  │ native          │  cc/clang -O2 -lm             → native executable (Mach-O / ELF / PE)
  │ wasm            │  clang --target=wasm32-wasip1   → WASI .wasm
  └────────────────┘
```

Key division of labor (see `AGENTS.md` §2.8, the project's development-conventions document):

| Module | Responsibility |
|---|---|
| `src/index.ts` | CLI argument parsing, pipeline orchestration, error handling |
| `src/build.ts` | Build orchestration: build-manifest parsing, link configuration, multi-target compile-command generation |
| `src/codegen.ts` + `src/emit.ts` + `src/runtime.ts` | Semantic analysis + C emission (frontend; does not touch linking) |

## 2. Environment Dependencies

- **Node ≥ 18**: the package published to npm is **already-transpiled JavaScript** (`dist/`), so no type stripping is
  needed. Running **from source** (`node src/index.ts`, the checkout form) needs **Node ≥ 22.18** — as does running
  `npm run build:dist` yourself. `dist/` is produced by `scripts/build-dist.ts` (wired to `prepare`, so `npm pack` /
  `npm publish` run it); `bin` must **not** point back at `src/index.ts`, because Node refuses to strip types for files
  under `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), which makes every install crash on first run.
  The conversion blanks annotations in place, so line numbers map 1:1 onto `src/` and the emitted C is byte-identical to
  running the `.ts` directly; pinned by `unit: npm-package/PublishForm` (19 checks).
- **C compiler**: `cc` / `clang` (native target defaults to `cc`; override with `--cc`).
- **Prebuilt dependency libraries**: `vendor/` ships **four** sets -- macos-arm64 / windows-x64 /
  windows-x86 / wasm. A host that is not one of those (Linux, Intel Mac) makes `--air-app` **fail loudly**,
  naming the sets that do exist, instead of quietly pointing `-I`/`-L` at an ARM64 archive set plus Cocoa
  frameworks.
  - How those artifacts are produced lives in `vendor/provision/` (`windows.ps1` / `macos.sh`; the artifacts
    themselves and the glue sources stay under `vendor/`); to find out what this machine is missing, run
    `as-aot doctor` (§3.6).
- **WASI toolchain** (only needed for `--target wasm`): WASI SDK or LLVM clang with a `wasm32-wasip1` backend.
  - By convention the environment variable `WASI_SDK_HOME` points to the SDK root; the compiler is at
    `$WASI_SDK_HOME/bin/clang`, and the sysroot at `$WASI_SDK_HOME/share/wasi-sysroot`.
  - When not installed, an actual `--target wasm` compile reports a clear "WASI toolchain missing" message
    (with install instructions) instead of leaking clang's low-level `'stdio.h' file not found`; `--dry` can
    still preview the compile command.
  - AS3 exceptions (`throw`/`try`/`catch`/`finally`) map to `setjmp`/`longjmp` in the generated C, and on
    WASI that machinery rides on the WebAssembly exception-handling proposal, so a wasm compile appends three
    switches:
    - `-mllvm -wasm-enable-sjlj` — LLVM lowers `setjmp`/`longjmp` to `__wasm_setjmp`/`__wasm_longjmp`
      (`longjmp` throws a tag; the frame that called `setjmp` catches it). wasip1's libc has no such symbols;
    - `-mllvm -wasm-use-legacy-eh=false` — use the **standard** EH instructions (`try_table`). The lowering
      defaults to the legacy `try`, which wasmtime rejects by default (`legacy_exceptions feature required
      for try instruction`) and which browsers never implemented;
    - `-lsetjmp`, placed after the objects — wasi-libc keeps `__wasm_setjmp`/`__wasm_longjmp`/
      `__wasm_setjmp_test` in a **separate** `libsetjmp.a`, not in libc.a.
    The latter two are added only when the build layer finds `lib/wasm32-wasip1/libsetjmp.a` in the sysroot;
    without it the historical flags are kept and a program that really needs exceptions still fails **loudly**
    (`wasm-ld: undefined symbol __wasm_setjmp`) rather than degrading silently.
  - The artifact needs a runtime with the **standard** exception-handling proposal: wasmtime ≥ 24 works out of
    the box, as do Chrome/Edge 119+, Firefox 131+ and Safari 18.4+; wasm3 and legacy-EH-only runtimes cannot
    run programs with exceptions (programs without exceptions are unaffected — see below).
  - Programs without exceptions are **byte-for-byte** as before: `-lsetjmp` is a static archive, so unreferenced
    members never enter the artifact (`examples/hello.as` produces an identical code section with or without
    the new switches).

## 3. Command-line Usage

```text
Usage: as-aot <input.as> [more.as ...] [options]
       as-aot doctor [options]        report whether this machine can build what the flags ask
       as-aot version                 print the compiler version (same as --version / -V)

Options:
  -o <path>      output path (native: executable; wasm: .wasm appended); also the base
                 for every sibling artifact — the generated .c, the .o/.lib, aot-icudtl.dat
                 and the staged extensions/ all land beside it, so `-o bin-aot/App.exe`
                 keeps the source tree free of build output
  --run          run the compiled output after building
  --cc <name>    C compiler to use (default: cc)
  --target <t>   native (default) | wasm (WASI) | ios (iOS Simulator / device)
  --package <p>  raw (default) | app | dmg | exe | xcode-project | android-project | web (browser)
  --ios-device   --target ios: paired physical iPhone instead of Simulator
  --ios-headless --target ios: console program (runs and exits), not a UIKit app
  --ios-window   --target ios: link SDL2+Skia window arm (excludes --ios-headless)
  --manifest <f> build manifest JSON (extra sources / include / link libs)
  --air-app <xml> AIR app descriptor: generate bootstrap + build manifest
  --main-class <n> main class for --air-app (default: infer src/**/Main.as)
  --all-sources  --air-app: compile every .as under src/ instead of the main class
                 reachable closure (see §3.5; pre-stage one-hundred-twenty-four behaviour)
  -I <dir>       include path (repeatable)
  -L <dir>       library search path (repeatable)
  -l <lib>       link library (repeatable)
  -D <macro>     preprocessor define (repeatable)
  --framework <n> link a macOS framework (repeatable; distinct from clang -F, which is a search path)
  --source <f>   extra C/C++ source to compile and link (repeatable)
  --swc <f>      .swc library: bake its named bitmap resources, vector shapes and
                 display tree at compile time (repeatable; see docs/en/swc.md §5/§6/§9)
  --as-class-path <dir> --air-app ONLY (rejected on plain builds): EXTRA source root alongside src/, so a
                 library shared by several apps lives in one place (repeatable; paths
                 are cwd-relative; a class declared under two roots is an error, never
                 last-wins — see §3.5.2)
  --gpu-backend <b>  --air-app: which native API composites the window: auto (default:
                 D3D12 on Windows, Metal on macOS) | d3d12 | gl (WGL/OpenGL).
                 Persisted in the generated manifest, so it survives later --air-app
                 runs; `auto` clears it (see §3.4.6)
  --features <list> enable an AIR-superset enhancement (comma-separated, repeatable;
                 `none` clears). Default builds stay AIR-identical (see §3.4.2)
  --extra-roots <fqns> --air-app: keep classes that only a STRING names (a
                 getDefinitionByName lookup) out of the reachability pruning
                 (comma-separated; same as the manifest field, and needed because
                 --air-app rewrites <Main>.build.json on every run)
  --export <name> export a C symbol into the .wasm export table (repeatable)
  --opt <flags>  optimization flags (default: -O2)
  --cflag <f>    extra C compiler flag for every compile AND link step (repeatable;
                 passed through verbatim, e.g. --cflag -fno-strict-aliasing)
  -w             shorthand for --cflag -w (silence warnings)
  --debug-info   keep DWARF: add -g to every backend and stop stripping it from the
                 default wasm build (default: off — artifacts carry no debug info; see §4.3)
  --member-gaps  scan mode: report missing members and call-arity gaps in one pass
                 (substitutes placeholder nulls; ALWAYS pair with --dry, never ship).
                 Prints === AS3_GAPS === block on stderr (alias for AS3_MEMBERGAPS=1)
  --dry          emit C and print the compile command without compiling
  -V, --version  print the compiler version (read from package.json) and exit
  -h, --help     show this help
```

`as-aot --version` (or `-V`, or the `version` subcommand) prints the compiler version. There is
**one source** for it -- `package.json`, which the report header also carries -- so please include it in a
bug report. On failure the FIRST stderr line is the red error message (`err.message` is unchanged). After
it stderr may carry a separate yellow **`hint: ...`** line covering the top-5 traps: asaotui `too many
arguments` factory groups, missing Array `forEach`/`every`/`some`/`reduce` and general undefined
method/property/field hints (all ending with exact phrase `rerun with --member-gaps --dry to list all
missing members at once`), `Function(x)` -> `value as Function`, untyped `var x;` -> `int` coercion
(`var x:*;`), and main-class inference failure -> explicit `--main-class pkg.Main`. Multi-file parse
errors also print a separate **`  in <abs-file>`** stderr line naming the file `line:col` belongs to.
`--air-app` runs print a dim stderr `note:` about `<filename>.build.json` regeneration (never stdout).
Set `AS3_TRACE=1` to get the Node stack (what reporting a *compiler* bug wants). `--json` is ONLY for `doctor`.

A mistyped flag is answered with a **next step**, not just a repeat of the name you typed: a near miss
of a real flag (`--versoin`, `--feat`) gets `did you mean --version?`, and one nothing resembles
(`--sss`) gets pointed at `as-aot --help`. A flag left without a value -- `-o` at the end of the
command line, or `-o --dry` swallowing the next flag as its value -- is refused rather than guessed
at; a value that merely *starts* with a dash (`--opt -O3`, `-D FOO=-1`) is still a value.

### 3.1 Basic Compilation

#### Recommended agent loop: `--member-gaps --dry` before the first build

By default codegen stops at the **first** missing member or call-arity mismatch. `--member-gaps --dry`
(or legacy env `AS3_MEMBERGAPS=1`) collects all of them in one pass and prints a sorted, de-duplicated
`=== AS3_GAPS ===` … `=== /AS3_GAPS ===` block on stderr:

```bash
# Plain builds compile EXACTLY the listed .as files (list every file explicitly; keep -o in temp/):
node src/index.ts /abs/util.as /abs/main.as --member-gaps --dry -o "$PWD/temp/scan/app"
# Compile normally once the gap list is empty:
node src/index.ts /abs/util.as /abs/main.as -o "$PWD/temp/app" --run
node src/index.ts --air-app /abs/app.xml --main-class pkg.Main --member-gaps --dry -o "$PWD/temp/app/A"
```

**Always pair `--member-gaps` with `--dry`** — it substitutes placeholder `null`s for missing members so
analysis can continue, so its C is diagnostic-only, never for linking or shipping. Plain builds merge
listed files into one script: write top-level statements as entry, never `function main()` (renamed
`asc_user_main` and never called as entry). Copy starting points from `templates/` rather than `examples/`
probes: [`templates/hello-console`](../../templates/hello-console) (console `SELFTEST OK`) and
[`templates/air-window`](../../templates/air-window) (pure AIR window for AOT and `mxmlc`/`adl`). Full agent
guide: [`skills/as3-aot/SKILL.md`](../../skills/as3-aot/SKILL.md) (present in source checkouts and npm package).

```bash
# Compile: generate the same-named .c and produce an executable (default output = path with .as suffix removed)
as-aot examples/hello.as

# Compile and immediately run
as-aot examples/fib.as --run

# Specify output name / specify C compiler
as-aot examples/class.as -o build/class --cc clang --run
```

Every compilation leaves a same-named `.c` file next to the input `.as` (with `-o`, a `<output-name>.c` is
left), which can be read directly — this is the core selling point of "generating readable C".

### 3.2 Multi-file Compilation

Multiple `.as` files are merged into **one translation unit** (parsed, ASTs merged, then emitted together):

```bash
as-aot a.as b.as -o prog --run
```

`package` / `import` namespace isolation and cross-file symbol resolution are handled by codegen.

### 3.3 WASM Target

```bash
# Produce .wasm (requires WASI SDK, or clang with a wasm32 backend)
as-aot examples/hello.as --target wasm

# Only print the compile command, don't actually compile (verify command correctness without a toolchain)
as-aot examples/hello.as --target wasm --dry
```

`--run` under the wasm target runs the artifact with a WASI runtime, probing in the order
`wasmtime → wasmer → wasm3`, and errors out if none is installed. Because the wasm artifact declares the
exception-handling feature (see §2), it requires wasmtime/wasmer to run; wasm3 does not support the
exception-handling proposal.

#### WASI imports the host stub must provide

The generated `.wasm` is a WASI module, so the host (browser / custom runtime) must provide functions for its
**entire** import set, otherwise `WebAssembly.instantiate` fails outright (measured in a browser as
`function import requires a callable`). The current runtime reads `getenv` for GC/IO debug switches and uses
`fopen` for file jobs, so every wasm module imports **18** `wasi_snapshot_preview1` functions, including
`environ_get`/`environ_sizes_get` and the filesystem family
(`path_open`/`fd_read`/`fd_readdir`/`path_filestat_get`/`fd_fdstat_set_flags`). When running a program in the
browser that **does not touch files/environment**, these stubs may honestly return "empty environment /
`EBADF` / `ENOENT`" — see the **per-entry explicit stubs** in `examples/wasm-native/fib.html` and
`index.html`, or the **Proxy wildcard stub** in `fib-export.html` and `export-meta.html` (the latter is immune
to changes in the import set). To list a given `.wasm`'s actual import set:
`node temp/regen/imports.mjs <file.wasm>`.

#### Exporting functions for direct JS calls

By default `--target wasm` produces a **WASI command module** that only exports `memory` and `_start`
(`_start` runs once, then calls `proc_exit` to end the instance). To let browser JS call a function
repeatedly (mirroring Emscripten's `cwrap`), use `--export <name>` to add the corresponding C symbol to the
export table:

```bash
as-aot examples/wasm-native/fib.as --target wasm --export fib -o fib-export
```

The top-level AS3 function `function fib(n:int):int` generates a same-named C global function, and
`--export fib` makes it appear in `instance.exports.fib`. JS directly calls `instance.exports.fib(40)`,
without needing `_start`, without capturing stdout, and can call it repeatedly (provided the function does
not depend on global state established by libc constructors in `_start` — pure computational functions
naturally satisfy this). See the example page `examples/wasm-native/fib-export.html`.

**Declarative export `[WasmExport]`**: when crossing multiple libraries/namespaces, manually spelling out the
long C symbol name (e.g. `foo_bar_Baz_twice`) is error-prone. Instead, declare it in source via AS3 metadata;
the compiler collects it automatically and injects `--export`, so you don't have to remember symbol names on
the command line:

```as3
package mathlib {
    [WasmExport]                    // JS calls it by the C symbol name
    function add(a:int, b:int):int { return a + b; }

    [WasmExport("multiply")]        // JS calls it by the alias multiply
    function mul(a:int, b:int):int { return a * b; }

    class Calc {
        [WasmExport("twice")]       // static method exported as twice (symbol mathlib_Calc_twice)
        public static function twice(a:int):int { return a * 2; }
    }
}
```

```bash
as-aot export-meta.as --target wasm
```

Semantics and limitations:
- Can only mark **functions with no `this`** — top-level functions and static methods; instance methods carry
  a `void* _this` (and JS cannot construct GC-heap class instances), and getter/setter signatures are special,
  so marking them is a **compile-time error** rather than silent ignoring.
- Marking `[WasmExport]` without arguments exports by the generated C symbol name; `[WasmExport("alias")]`
  additionally generates a same-named forwarding wrapper that JS calls by `alias`.
- The `--export` command-line argument and `[WasmExport]` marks are **merged** (deduplicated) and can be used
  together.
- On successful compilation, a `*.exports.json` export manifest is generated next to the `.wasm`, recording
  `name` (JS export name), `symbol` (C symbol), `returnType`, and `params` item by item, for the host to read
  the calling contract. See `examples/wasm-native/export-meta.as`.

### 3.4 Linking Third-party Libraries

The frontend only translates; heavy lifting like graphics (skia/cairo/SDL) and regex is brought in by
**linking**, not embedded into the `.c`:

```bash
# Declare include paths / library paths / libraries / macro defines on the command line (all repeatable)
as-aot app.as -I vendor/include -L vendor/lib -l skia -D USE_SKIA=1

# macOS system frameworks (e.g. Security / SystemConfiguration needed by static curl) and extra C sources
as-aot app.as -I vendor/curl/include -L vendor/curl/lib/macos-arm64 \
  -l curl -l nghttp2 -l z -D ASC_HAVE_CURL \
  --framework Security --framework SystemConfiguration --source vendor/sysproxy_glue.c

# Or use a build manifest (recommended; versionable and reusable)
as-aot app.as --manifest examples/skia-link.build.example.json
```

#### 3.4.1 The `flash.net` network backend is an **opt-in macro**, not the default

The transport backend for `http(s)://` is **not linked by default**: without declaring the macro the build
remains zero-dependency, self-contained and network-free, and a remote URL dispatches a **distinguishable**
honest `ioError` (sharing no wording with "file does not exist"). The two macros each govern one target:

| Target | Macro | Also needs | Capability gained |
|---|---|---|---|
| native | `ASC_HAVE_CURL` | `link-libs: ["curl"]` (system libcurl or the static `vendor/curl` of §3.4.4) | real transport for `URLLoader`/`URLStream` (HTTP/1.1 + TLS + redirects), `navigateToURL` launches the system browser, `Socket`/`ServerSocket`/`XMLSocket` (`ASC_SOCK_POSIX`, on by default) |
| web (`--package web`) | `ASC_HAVE_FETCH` | none (the browser's built-in `fetch`) | as above (subject to CORS/forbidden headers/opaque redirects, see [`html5-web.md`](html5-web.md) §6 item 10) |
| wasm32-wasip1 | — (no backend) | — | preview1 has no socket primitives; honestly reports `ioError` |

> **`--air-app` is the auto-mounted exception.** A hand-written `.as` project opts in explicitly per the
> table above; but for an AIR project going through `--air-app`, the network dependency is **inferred from
> source** — `src/air-app.ts`'s `detectNetworking()` scans whether `src/**/*.as` mentions `URLRequest` (the
> same shape as `detectStage3D`, zero configuration), and on a hit writes the native
> `-l curl -l nghttp2` + `vendor/curl/{include,lib}` paths + `Security`/`SystemConfiguration` +
> `ASC_HAVE_CURL=1` into the generated manifest; for the web target it writes `ASC_HAVE_FETCH=1` (the only
> usable HTTP client in a browser is the page's own `fetch()`). The reason is that `--air-app` **rewrites
> `<filename>.build.json` on every run**, so a hand-edited manifest does not survive the next build, and the
> link set must therefore come from the generator (stage eighty-nine / fifty-five). The symptom of missing it
> is not a compile failure but "it compiles and runs, yet every request lands the distinguishable honest
> `ioError`" (`AS_JOB_ERR_UNSUPPORTED`). An AIR project that does not touch the network keeps the
> zero-dependency default form; under native, a missing `vendor/curl` **errors out immediately** and points
> to `build-tools/curl-src/build-static.sh`, rather than degrading silently. The criterion is `URLRequest`
> and **not** `import flash.net.*`: that package also holds `SharedObject`/`FileReference`/`LocalConnection`
> and other classes that never touch HTTP, so matching by package name would needlessly pull 1.4 MB of
> static curl into the link set, and would also stall an app that uses local storage on an error when
> `vendor/curl` has not been built locally.

**Per-target extra switches** (all off by default, opted in item by item):

| Macro | Default | Effect |
|---|---|---|
| `ASC_HTTP2` | off (pinned to HTTP/1.1) | allows TLS to negotiate h2. **Off by default is the fidelity choice**: h2 normalizes response header names and omits connection-level headers, both visible on the AS3 side (AIR's transport is HTTP/1.1 to begin with) |
| `ASC_SYSTEM_PROXY` | off | reads the macOS system proxy (`SCDynamicStoreCopyProxies`) and hands it to libcurl. **Must be paired with `--source vendor/sysproxy_glue.c`**: `<SystemConfiguration/SystemConfiguration.h>` drags in `MacTypes.h`'s `struct Point`, which conflicts with the generated C's `flash.geom.Point` struct, so that system call can only live in a separate translation unit (the generated C keeps only an `extern` declaration) |
| `ASC_SOCK_POSIX` | **on** (auto-defined for POSIX targets) | the TCP socket base (`Socket`/`ServerSocket`/`XMLSocket`). Targets without POSIX sockets (WASI/Web/Windows) degrade automatically: honestly dispatching `ioError` |
| `ASC_HAVE_FETCH` | off (web target) | the browser `fetch` backend |

Environment-variable proxies (`http_proxy`/`https_proxy`/`all_proxy`, either case) need **no macro**: libcurl
consumes them natively, and the seam skips the system-proxy query when these variables are detected (avoiding
two proxy configurations overriding each other).

To serve three targets with one manifest, use the `targets` override block (§4.1):

```json
{
  "link-libs": ["curl"],
  "defines": ["ASC_HAVE_CURL"],
  "targets": {
    "wasm": { "link-libs": [], "defines": [] }
  }
}
```

#### 3.4.2 Named enhancement switches (`--features` / manifest `features`)

One level above `-D`: it turns on an **AIR-superset capability** by name instead of making the user
hand-write the macro behind it. The name only declares what it is (an enhancement, non-AIR behavior); the
macro is resolved by the compiler.

```bash
as-aot app.as --air-app app.xml --features svg      # equivalent to -D ASC_USE_SVG=1
as-aot app.as --air-app app.xml --features none     # clear (see below: this clears the persisted choice too)
```

| Name | Macro | Available targets | Description |
|---|---|---|---|
| `svg` | `ASC_USE_SVG=1` | `native` only | see §3.4.3 |
| `formats` | `ASC_ALLOW_EXTRA_FORMATS=1` | `native` / `wasm` | extra image formats WebP / BMP / ICO (AIR reports `#2124` for them, hence **denied by default** — see §3.4.3.1) |
| `raw` | `ASC_ALLOW_RAW_FORMATS=1` | `native` only | camera RAW / DNG (denied by default — see §3.4.3.1; the web-side Skia has no piex/dng_sdk archive, so it errors when the target is unsupported) |
| `tray` | `ASC_USE_TRAY=1` | `native` only, **and the host must be macOS** | `SystemTrayIcon` behind a real `NSStatusItem` (see §3.4.5). AIR on macOS has no system tray at all (`supportsSystemTrayIcon=false`, `#2012`), hence off by default |
| `native-shader` | `ASC_USE_NATIVE_SHADER=1` | `native` + `wasm` | Registers `flash.display3D.Context3DNative` / `NativeProgram3D`. The native side cross-compiles the author's GLSL ES 3.00 → glslang + SPIRV-Cross → MSL and links the 14 static archives under `vendor/shader`; **the wasm side is a passthrough** — the same ES 3.00 text goes straight to WebGL2 for compilation and driver reflection, so neither `shader_compiler.cc` nor those two archives are built. AIR only has the AGAL register language, hence off by default — **those two classes do not exist in a default build**, and `getDefinitionByName` throws `#1065` exactly as `adl` does. See [`native-shader.md`](native-shader.md) |
| `yuv420` | `ASC_USE_YUV420=1` | `native` + `wasm` | `BitmapData.setYuv420(rect, inputByteArray)`: store compact I420 planar YUV and render it as a GPU texture (BT.601 video range). AIR's `BitmapData` has no such member, hence off by default — **with it off the symbol surface is byte-for-byte AIR**. GPU backends (Metal / D3D12 / WGL / WebGL2) render directly; the CPU backend keeps the method but **renders black with one warning** (loud, not silent). See [`yuv-direct-render.md`](yuv-direct-render.md) |
| `lottie` | `ASC_USE_LOTTIE=1` | `native` + `wasm` | Registers `flash.display.Lottie`: a Skottie-backed Bodymovin JSON vector-animation player. AIR has no vector-animation player, hence off by default — **with it off the class does not exist at all** (whole-class gate, same as `native-shader`). Vector ops are **painted straight into the display canvas**, with no BitmapData detour; embedded base64 image assets and text layers are supported. The web arm needs an injected font (`font-urls`) and gates its three archives on this switch. See [`lottie.md`](lottie.md) |

This table is the **complete** list of named enhancement switches: `--features` only registers "AIR-superset
capabilities" — off by default, and turning one on changes what the artifact means. The window GPU backend is
**not** in it: `--features gl` reports an unknown name. The backend is its own switch, `--gpu-backend`
(§3.4.6); the two merely **happen to be stored in the same generated manifest** (§3.4.2.1). On the CLI they are
independent and do not share a clear-out spelling (`--features none` clears the enhancement set only,
`--gpu-backend auto` clears the backend only).

The same-named field in the manifest is a **string array** with CLI-identical semantics:

```json
{ "features": ["svg"] }
```

Rules (all three exist to **not be silent**, AGENTS.md §1.5):

- **All off by default**: when not enabled the artifact is **byte-for-byte identical** to before and
  isomorphic with `adl`. When enabled it prints a line
  `== enhancements: svg (-D ASC_USE_SVG=1) ==` and states in the hint that it is an AIR superset.
- **An unknown name errors**, not silently ignored: `--features sgg` reports
  `unknown feature 'sgg' (known: formats, lottie, native-shader, raw, svg, tray, yuv420)` and exits **before generating any code** (only
  capabilities already implemented in the manifest are registered; a registered-but-unimplemented switch
  would give the user something that "looks enabled but was never compiled in"). `--features none` cannot be
  combined with other names. **Planned but not yet registered names** (`ffi`) are rejected as
  unknown too — see [`ffi.md`](ffi.md); when it lands it must add a row to the table above
  **at the same time**.
- **An unsupported target errors**: `--target wasm --features svg` directly reports
  `feature 'svg' is not available with --target wasm`, rather than leaving `undefined symbol: sk_svg_*` to the
  linker.

A `native` build targets **this** machine, so a host-specific channel is checked one level tighter:
`--features tray` off macOS reports `feature 'tray' needs a darwin host: ...` (otherwise the user gets a switch
that "works" and does nothing on the very platform it exists for).

The difference between `--features` and `-D`: `-D` **appends** one macro, while `--features` **replaces** the
whole enhancement set — only replace semantics can express "svg was on, but I want only something else".

#### 3.4.2.1 `--air-app` **persists** the enhancement choice

`--air-app` **rewrites in full** the generated `<filename>.build.json` on every run (it is a build artifact
derived from app.xml + a src scan). So a chosen enhancement must survive that rewrite, otherwise "turn on SVG"
could only be repeated on the command line every time — exactly the reason this switch exists.

- `--features svg` writes `"features": ["svg"]` into the generated manifest; **the next run without the flag
  still takes effect**, and prints `enhancements carried over from ...: svg` (**not silent**).
- To turn it off: `--features none` (clears and persists likewise).
- Only `features` and `gpu-backend` (§3.4.6) are inherited: the other fields are functions of the descriptor and
  the source, and reviving a stale generated value (a macro that has been removed, an old link library) would be
  a silent incorrect build. These two exceptions express an **explicit user choice** rather than a derived fact
  (the descriptor has no place to put them and the source cannot imply them), and each has its own clear-out:
  `--features none` for the enhancement set, `--gpu-backend auto` for the backend.
- Every `--air-app` run prints a dim **stderr** note (`carried over: features, gpu-backend`; never stdout).
  `extra-roots` is NOT carried (and is not written by the generator): pass `--extra-roots` on the CLI every
  run, or put `"extra-roots"` in a separate hand-written `--manifest` overlay JSON.

#### 3.4.3 Image decoding's SVG channel is also an opt-in macro (`ASC_USE_SVG`)

Of encoded images, **only PNG/JPEG/GIF need no macro** — they are formats AIR supports (`adl` decodes them).
For BMP/WebP/ICO, both sides' Skia has the corresponding codec compiled in, but AIR reports `#2124` for them,
hence **denied by default, requiring an explicit switch** (`--features formats`, see §3.4.3.1).
**SVG is different**: it is not a `SkCodec` format but goes through an independent channel (`SkSVGDOM` parse →
`SkSurface` rasterize), and AIR's `Loader` **never supported SVG**, so by §1.5 it is made **opt-in**:

```bash
# native: one command (libsvg/libsksg/libexpat are already in the manifest's link-libs)
as-aot app.as --air-app app.xml --features svg

# equivalent spelling (the named switch is just resolving this macro for you)
as-aot app.as --air-app app.xml -D ASC_USE_SVG=1
```

| Build | `Loader.load("x.svg")` |
|---|---|
| default | `ioError #2124 Error #2124: Loaded file is an unknown type.` — word-for-word identical to `adl` |
| `--features svg` (= `-D ASC_USE_SVG=1`) | decodes successfully (`<text>` renders normally via `SkFontMgr`; a document with no absolute size defaults to 300×150 per spec) |

**Not supported on web**: `vendor/skia/lib/wasm` has no `libsvg.a`/`libsksg.a`/`libexpat.a` (the wasm
`args.gn`'s `skia_use_expat=false` gates the whole svg target out), so defining the macro fails at **link
time** — an explicit error, not a silent degradation. Supporting it would require changing the wasm
`args.gn` and **rebuilding wasm Skia**. See [`enhancements.md`](enhancements.md) §4.1 and
[`skia.md`](skia.md) §9.1.

#### 3.4.3.1 Image formats and camera RAW are **denied by default** (`formats` / `raw`)

Two more instances of the same reasoning: our Skia ships more codecs than AIR, and "more" must be opt-in
(AGENTS.md §1.5) — otherwise the default artifact would be **broader than AIR**: inputs `adl` would reject
would be accepted by us, exactly the shape forbidden by criterion (d).

| Input | Default build | Switch |
|---|---|---|
| PNG / JPEG / GIF | decodes normally (same as AIR) | not needed |
| **BMP / WebP / ICO** | `ioError #2124 Error #2124: Loaded file is an unknown type.` (word-for-word identical to `adl`) | `--features formats` (= `-D ASC_ALLOW_EXTRA_FORMATS=1`, available on both targets) |
| **camera RAW / DNG / CR2 / NEF / ARW / ORF / RW2… / RAF** | same `#2124` | `--features raw` (= `-D ASC_ALLOW_RAW_FORMATS=1`, **native only**) |
| SVG | same `#2124` | `--features svg` (§3.4.3) |

The implementation is a **magic-number interception** in the glue layer (`vendor/skia_glue.cc`'s
`sk_extra_format_refused`, checked by all four decode entry points): `RIFF....WEBP`, `BM`, `ICO/CUR`, a TIFF
header (`II*\0`/`MM\0*`, the common header of TIFF-family RAW such as DNG/CR2/NEF/ARW/ORF/RW2), and
`FUJIFILMCCD-RAW` (RAF). On a hit it is treated as a decode failure, so it **automatically** takes the
existing `#2124` path at the layer above — the error reported stays consistent with `adl` without separate
maintenance. On a miss (an unrecognized header) it is still handed to Skia as before, with the same behavior
as always.

`--features raw --target wasm` is **rejected up front** (`the wasm Skia has no piex/dng_sdk archive ...`);
`--features formats` is available on both targets. `WBMP` (`SkWbmpCodec` is compiled in) is **deliberately
not intercepted**: its header is a bare multi-byte type field with no reliable magic number, and rather than
guess a criterion that might hit real formats by mistake, it is recorded here honestly.

#### 3.4.4 Static self-containment (`vendor/curl`)

`link-libs: ["curl"]` **dynamically links the system libcurl** (on macOS `/usr/lib/libcurl.4.dylib`), so the
artifact is no longer a single self-contained file. For self-containment,
`build-tools/curl-src/build-static.sh` builds `libcurl.a`/`libnghttp2.a`/`libz.a` from source into
`vendor/curl/{include,lib/macos-arm64}`, and the manifest just points there
([`examples/flash-net-layered.build.example.json`](../../examples/flash-net-layered.build.example.json) is
exactly this shape):

```json
{
  "target": "native",
  "targets": {
    "native": {
      "link-libs": ["curl", "nghttp2", "z"],
      "link-paths": ["../vendor/curl/lib/macos-arm64"],
      "include-paths": ["../vendor/curl/include"],
      "frameworks": ["CoreFoundation", "CoreServices", "Security", "SystemConfiguration"],
      "defines": ["ASC_HAVE_CURL"]
    }
  }
}
```

> The `frameworks` field is equivalent to the CLI's `--framework` (links `-framework <name>`). `libz.a` has
> the same name as the system `libz`, and a static hit is ensured by **library search-path order**. When a
> manifest names `z`, the fixed link table's `-lz` is **dropped** (the manifest's position wins), so the
> `ld: warning: ignoring duplicate libraries: '-lz'` notice no longer appears (stage 364). Acceptance
> criterion: the output of `otool -L` **should not** contain `libcurl.4.dylib`/`libz.dylib`.
> **The default build (not declaring these macros/libraries) is entirely unaffected.**

#### 3.4.5 Menu-bar status item (`tray` / `ASC_USE_TRAY`)

`flash.desktop.SystemTrayIcon` **does not exist in AIR on macOS**: measured on `adl 51.4.1`,
`NativeApplication.supportsSystemTrayIcon == false` and `new SystemTrayIcon()` throws
`Error #2012: SystemTrayIcon$ class cannot be instantiated.` So this channel is a **superset enhancement**
(see [`enhancements.md`](enhancements.md) §4.11), off by default, and the default artifact is
**isomorphic with AIR down to the wording**.

```bash
# default: nothing appears in the menu bar, supportsSystemTrayIcon is false, construction throws #2012
as-aot app.as --air-app app.xml

# enabled: the same AS3 gets a real NSStatusItem
as-aot app.as --air-app app.xml --features tray
```

| Build | `NativeApplication.supportsSystemTrayIcon` | `new SystemTrayIcon()` |
|---|---|---|
| default | `false` (as in `adl`) | `#2012` (as in `adl`) |
| `--features tray` | `true` | constructs; an icon appears in the menu bar |

**Availability**: `--target native` **and a macOS host** — both validated before any code is generated
(see §3.4.2). Same rule as `raw`/`svg`: a switch that cannot be compiled in is worse than no switch.

**Behaviour once enabled** (details and measured evidence in [`enhancements.md`](enhancements.md) §4.11):

- The first valid `BitmapData` in `bitmaps` becomes the image (ARGB straight through, premultiplied once in
  the glue); `tooltip` is applied verbatim; `menu` is flattened into an `NSMenu` whose item clicks go through
  the **same tag channel** as the app / Dock menus (`Event.SELECT`).
- A click dispatches `flash.events.ScreenMouseEvent`: left -> `MouseEvent.CLICK`, right ->
  `MouseEvent.RIGHT_CLICK`, with `screenX`/`screenY` = the **clicked point** in screen points (top-left
  origin; the y flip uses the **primary** display's height — `[NSScreen mainScreen]` is the
  keyboard-focus screen and gets this wrong on a second display).
- **One status item per process**: constructing a second one reuses the same slot, and the last constructed
  icon owns it (AIR has no macOS behaviour to copy, so this is fixed and documented).

Manifest field: `{ "features": ["tray"] }`; `examples/status-item.as` + `examples/status-item.build.json` are
the minimal working example.

#### 3.4.6 Window GPU backend (`--gpu-backend`, Windows)

Windows has **two** window compositing backends: the default **D3D12** (`vendor/d3d_glue.cc`, stage
one-hundred-twenty-six) and **WGL/OpenGL** (`vendor/gl_glue.cc`). Both are “Skia draws straight into the swap
chain”; the only difference is the layer that hands the frame to the compositor.

```bash
# default auto: D3D12 on Windows, Metal on macOS
as-aot --air-app app.xml

# pin it explicitly (byte-for-byte the same artifact as auto; the choice is just recorded)
as-aot --air-app app.xml --gpu-backend d3d12

# switch to WGL: same source, same Skia tree, through opengl32
as-aot --air-app app.xml --gpu-backend gl
```

| Value | Windows | macOS | Notes |
|---|---|---|---|
| `auto` (default) | D3D12 | Metal | **byte-for-byte identical** to before this switch existed |
| `d3d12` | D3D12 | — | pinned, so it will not drift if `auto` later means something else |
| `gl` | WGL / OpenGL | — | see every constraint in this section |

##### Why it is NOT in `app.xml` (measured, not assumed)

The AIR descriptor's `<windows>` does have a precedent of the same kind — `<maxD3D>` picks the D3D version. But
the descriptor **cannot** carry a third-party backend name. That is measured:

- In `Descriptor.51.4.xsd`, `<windows>` is an `xs:all` whose children are exactly `UseWebView2` / `maxD3D` /
  `localAppData` / `useDirectDrawFonts`; the **whole XSD contains no `xs:any`**, i.e. there is no extension point.
- Measured with `adt -package` (fixtures in `temp/descext/`, self-signed `test.p12`): adding `<gpuBackend>` gives
  `FAIL(12): error 103: application.windows.gpuBackend is an unexpected element/attribute`; replacing it with a
  **foreign-namespace** element (one inside `<windows>`, one top-level) or a foreign-namespace **attribute** on
  `<application>` — all four spellings give **error 103**.
- `adl` stays silent on all four, but that is **not** schema acceptance — `adl` only does a hand-rolled subset
  check, and it equally accepts `<maxD3D>abc</maxD3D>` (which `adt` rejects). `adl`'s exit codes 0/6/7/8 only
  cover “descriptor not found / missing `content` / missing `initialWindow`”.

So the choice travels in **our generated manifest** (the `gpu-backend` field, §4), which AIR never reads. Note
this is only the same **storage** as `features` (§3.4.2.1) — on the CLI it is an **independent switch**, not part
of `--features` (`--features gl` reports an unknown name): an enhancement switch changes the capability, a
backend switch changes which native API the same semantics are drawn through.

##### Precedence and persistence

```
--gpu-backend (this invocation) > the gpu-backend in the previously generated manifest > ASC_GPU_BACKEND env > auto
```

- `--gpu-backend gl` **writes the choice into `<filename>.build.json`**, so rerunning without the flag keeps it
  (otherwise every incremental build would have to remember a flag).
- `--gpu-backend auto` **clears** the field — “absent” *is* `auto`, so no stale value can survive.
- `ASC_GPU_BACKEND` is the prototype-era switch, **kept** as a lowest-precedence alias (existing scripts should
  not break overnight), but when it loses to a pinned value it prints a warning saying which one won — it never
  gives way silently.

##### Five combinations are **refused**, not “honoured but ineffective”

Per [`AGENTS.md`](../../../.talkmed-agentpilot/AGENTS.md) (in parent workspace, outside this repo) §1.5/§2.5: a switch that looks honoured and changes nothing is worse than no
switch at all.

| Situation | Error says |
|---|---|
| `--gpu-backend` without `--air-app` | `only applies to --air-app` (a bare `.as` build has no descriptor to read; `-D` decides there) |
| `--target wasm --package web` | `a web build has no window backend to choose` (browsers only have WebGL2) |
| host is not Windows | `Windows-only`, and names `metal_glue.mm` as the macOS counterpart |
| the descriptor compiles no GPU window (`<renderMode>` is `auto`/`cpu`, or `visible=false`) | `does not ask for one`, and says to use `renderMode>direct` |
| `--gpu-backend gl` + Stage3D | `no Stage3D backend` (`vendor/stage3d_d3d.cc` is HLSL/`vs_5_1` and cannot run on GL; refused rather than linked in to become a black stage) |

The manifest's `gpu-backend` and `defines` are **cross-checked** by `applyManifest`, never re-derived: `gl` must
carry `ASC_RENDER_GL=1`, `d3d12` must carry `ASC_RENDER_D3D=1`, and both macros at once is
`one binary links one window GPU backend`. Whoever hand-edits a manifest therefore cannot believe a one-line edit
switched the backend.

##### Measured: switching backends **does not raise the frame rate**

Same `GalleryApp` (1500×1050 @150% DPI, Win11 26200, RTX 4090 D), reading “graphics work per frame” with
`ASC_GPU_STATS=1` (blocks on vsync excluded):

| Backend | Frame time | fps | Graphics work | With auto-bake off |
|---|---|---|---|---|
| `cpu` (CPU raster + `SDL_UpdateTexture`) | 42.00 ms | 23.8 | — | — |
| `d3d12` | 42.00 ms | 24.0 | 1.28 ms | 2.30 ms |
| `gl` | 42.00 ms | 24.1 | **0.55 ms** | 1.00 ms |

Stated plainly: **all three have the same frame time**; the bottleneck is the AS3/layout side (graphics is only
1.3–5.5%). What GL saves is the **submission path** (~1.1–1.3 ms/frame), not total frame time. Pixel equivalence
was measured too: the same frame differs by 1026 px (0.067%), all inside a 9–10 px band at y=84..92 — and the same
exe run twice differs by 114 px inside that same band (animation timing jitter), so it is not a backend difference.

##### Measured: the 1M-pixel automatic-cache cap and static-window present skip

Same executable, meeting and interaction path under D3D12; process medians over 10 seconds (the AIR run yielded
15 actual samples):

| Configuration | CPU | GPU | Private | Working Set | Meeting-window cache pixels |
|---|---:|---:|---:|---:|---:|
| Unlimited automatic-cache size | 0.088% | 4.655% | 369.3 MB | 409.3 MB | 43.7 MB |
| `ASC_AUTO_BAKE_MAX_PIXELS=250000` | 0.104% | 7.972% | 239.1 MB | 277.5 MB | 4.7 MB |
| **`ASC_AUTO_BAKE_MAX_PIXELS=1000000` (current default)** | **0.105%** | **3.743%** | **254.4 MB** | **292.9 MB** | **11.1 MB** |
| `ASC_NO_AUTO_BAKE=1` | 0.140% | 9.736% | 229.9 MB | 267.9 MB | 0.3 MB (explicit caches only) |
| AIR 51.4.1 | 0.190% | 7.321% | 292.4 MB | 216.9 MB | — |

The default therefore caps only **our automatic snapshots** at 1,000,000 pixels: large subtrees paint live and
small caches remain. An explicit AS3 `cacheAsBitmap` request is not capped by this internal policy;
`ASC_AUTO_BAKE_MAX_PIXELS=0` restores the unlimited behavior for A/B runs. This is not a resolution reduction:
an over-cap subtree is rasterized live at the destination device resolution instead of magnifying a cached image.

A window also skips redundant rasterization and Present when its display-tree fingerprint, **its own** Stage3D
serial (one per window — see `display3d.md` §11), GPU generation and OS redraw generation all match. `ENTER_FRAME`, timers and input still run at their normal rates;
`ASC_NO_PRESENT_SKIP=1` provides a same-binary A/B switch. A static CPU-window probe skipped 512/512 presents;
a second run where a timer moved a shape skipped 511/512 while logic still completed 600 frames. The meeting
window's FPS/MS text changes every frame, so its fingerprint correctly changes too — dynamic nodes are never
ignored to manufacture hits.

##### Known limits (untested items listed as such)

- **Different present model**: D3D12 uses `FLIP_DISCARD` (the only swap model on Win10+ that can reach independent
  flip); WGL's `SwapBuffers` is the blt model, so windowed mode **always goes through DWM compositing**. Frame time
  showed no difference, but compositing latency was not measured (needs a frame-capture tool).
- **Only run on Win11 26200 + RTX 4090 D + a single display.** WGL behaviour on old Intel/AMD drivers, Remote
  Desktop and VMs, and the availability of fast paths like `glTexStorage2D` under a compat profile are **all
  untested**.
- Stage3D with GL is a **build-time refusal** (last row above), not “runs a bit worse”.
- The link still needs the `d3d12` and `d3dcompiler` import libraries (`dxgi` and `d3d12allocator` are not
  needed): `vendor/skia/lib/windows-x64/skia.lib` is built with `skia_use_direct3d=true`, and lld-link pulls
  archive members for an already-loaded object's undefined symbols **before** it runs `/OPT:REF`, so the two D3D
  references of `MakeDirect3D` (same object) must be resolved first. Measurements and the byte-for-byte
  comparison: [`win32.md`](win32.md) §3.1.1. The artifact's **import table is clean** (measured: only
  `OPENGL32` + system DLLs, **no** `d3d12.dll`/`dxgi.dll`/`d3dcompiler_47.dll`): **a link-time dependency is
  not a runtime dependency**.
- The context is **deliberately a compat profile**: the AGAL→GLSL generator emits ES 1.00 (`attribute`/`varying`/
  `texture2D`), and moving to core would touch the generator shared with the web backend — a much larger
  regression surface.

Platform trade-offs and Windows-specific details: [`win32.md`](win32.md) §3.1.1.

### 3.5 AIR Application Descriptor (--air-app)

Parse an AIR `app.xml`, automatically generate bootstrap startup code + build manifest, and migrate a
pure-AS AIR project to as-aot in one step:

```bash
# One command: parse app.xml -> generate bootstrap + manifest -> compile/link into a windowed executable
as-aot --air-app examples/air-native/air-native-app.xml

# Explicitly specify the main class (app.xml has no document class; default scans src/**/Main.as to infer)
as-aot --air-app examples/air-native/air-native-app.xml --main-class demo.Main

# The shared library as an extra source root (stage two-hundred-fifty): air-native's GreenSock
# now lives in examples/as-library, so a copy under src/ is no longer required (see §3.5.2)
as-aot --air-app examples/air-native/air-native-app.xml --main-class Main --as-class-path examples/as-library

# Compile the same AIR project directly to the browser (--target wasm --package web): auto-switch to the web backend
as-aot --air-app examples/air-native/air-native-app.xml --target wasm --package web
```

Flow: parse `<id>/<filename>/<initialWindow>` (`title`/`width`/`height`/`visible`/`resizable`/
`requestedDisplayResolution`/`renderMode`/`maximizable`/`minimizable`/`systemChrome`/`transparent`/`x`/`y`/`minSize`/`maxSize`) →
generate bootstrap code equivalent to `boot-gui.as` (`new Stage()` → preset `stageWidth/stageHeight` →
`new Main()` → `addChild` → `showWindow`; when `visible=false`, use offscreen `render` to output PNG) →
recursively scan `src/**/*.as` (skip reverse-domain third-party library directories `com/org/net`; a shared
library root joins the compile surface through `--as-class-path <libroot>` instead, see §3.5.2 -- air-native's
GreenSock core now lives in `examples/as-library`, not copied into `src/`) →
write `<filename>.build.json` in the same directory as app.xml (linking Skia + SDL2) →
compile/link into the `<filename>` executable (**both the artifact name and the location of every
artifact** are overridable with `-o`: `-o` decides `base`, so the generated `.c`, `aot-icudtl.dat`
and the staged `extensions/` + `asaot.dll` all follow it — `-o bin-aot/App.exe` leaves the
source tree free of build output. The `.o` files are the exception: they are **intermediates**, not
artifacts, and since stage 223 they live in a scratch directory **private to one build**
(`$TMPDIR/as-aot-obj/<config key>-<pid>/`, real paths printed by `--dry`), which a successful link
removes entirely (a failed build keeps it deliberately — that is the state a post-mortem wants).
Two guards, two distinct silent failures: an object's contents are a function of the compile flags, so
two builds with different flags sharing one path would leak into each other, and — even when the bytes
are *identical* — `cc -o` truncates in place, so two builds sharing one path hand a **linking** build an
empty file (measured: six concurrent text builds in the example suite, `ld: file is empty in
.../icudtl_flutter.o`, two runs in three red).

**Object cache (stage 397)**: that guard says two builds must not write one path — not that identical
objects must be recomputed. Compiled objects are now **reused**: entries live in
`$TMPDIR/as-aot-obj-cache/<key>.o`, where the key is the full compile command **minus the `-o` path**
(where an object is written does not change what is in it) plus the SHA-256 of the source bytes plus
the compiler binary's own size/mtime (so a toolchain swap invalidates). It does **not** loosen the
guard: a compile still writes only into this build's private scratch, and only **finished** objects
enter the cache, by hardlink to a pid-named temp name followed by an atomic `rename` — a reader can
therefore see either no entry or a complete file, never half of one. A failed write or an entry
trimmed by a concurrent build degrades to recompiling, never to a wrong result; total size is capped
at 1 GB with oldest-created eviction. `ASC_OBJ_CACHE=0` disables it — that is the clean reproduction
to run when a build looks like it linked a stale object.

Measured on `examples/native-window.as` (this machine): cold cache **8.10 s**; identical rebuild
**0.70 s**; one line of user code changed with glue hits **5.65 s** (was 8.66 s). The saving is the
four glue objects' **3.10 s** (`skia_glue.cc` 0.92 / `metal_glue.mm` 0.82 / `file_dialog_macos.mm`
~0.70 / `native_drag_macos.mm` ~0.70), none of which depend on the `.as` you edited. The pure-C
single-command path (`hello.as` and friends: compile and link in one command, no `-c`) stays
uncached — that would mean caching a **finished artifact**, a different promise. at run time `File.applicationDirectory` and
`extensions/` resolve against the
**executable's own directory**, so the artifacts move as a unit).

#### 3.5.0 Native extensions come from the descriptor (no hand-written `--ane`)

The descriptor's `<extensions><extensionID>` entries are read, resolved by ID against
`<appDir>/ext-aot`, `<appDir>/lib`, `<appDir>/ext-folder` (or `--extdir <dir>`, repeatable and
**replacing** those three defaults) into package paths, and written into `<filename>.build.json`'s
`ane-paths`:

```bash
as-aot --air-app app.xml                        # packages come from <appDir>/ext-aot, lib, ext-folder
as-aot --air-app app.xml --extdir vendor/anes   # look elsewhere (once given, the three above are not scanned)
```

Four hard rules (full text in [`ane.md`](ane.md) §3.6 / §3.7):

1. **Resolve by declaration, do not scan the directory** -- whatever happens to sit in a directory does
   not count. Measured on a real project: `lib/` holds 14 `.ane` files, the descriptor wants 5, and the
   other 9 (Android-only packages, tooling packages, shared-dependency packages) must not come in.
2. **With several roots, first hit wins** -- it is normal for one and the same extension to exist both in
   `lib/` (packaged form) and in `ext-folder/` (unpacked tree): the former is what `adt -package -extdir`
   consumes, the latter what `adl -extdir` consumes.
3. **The AOT-rebuilt one goes in `<appDir>/ext-aot/`, ordered ahead of the default roots** -- it declares
   the same `<extensionID>` as the original AIR build, so *which one is used* is decided **entirely by
   root order**; this has to be a named directory, never a gamble on name sorting inside one directory
   (measured: within a single root the AOT copy wins only because its directory name happens to sort
   first -- rename that directory and the original AIR package wins instead). An ID that is not in
   `ext-aot` still comes from `lib/`, so a migration can be pushed one extension at a time.
4. **Declared but not found => a hard error**, listing the directories searched and what each contains,
   following `adl`'s line. **There is no escape hatch**: `adl` refuses to start in the same situation
   (measured: exit 5), and silently dropping one extension is worse than an error.

`--extdir` on its own (without `--air-app`) is rejected -- it says *where the packages the descriptor
declares live*, and with no descriptor there is nothing to resolve. When you still want a hand-written
manifest or command line, `--ane <package>` remains available.

#### 3.5.1 Compile face = the main class's transitive closure (stage one-hundred-twenty-four)

Which `.as` files `--air-app` compiles is decided by the **class-reference closure from the main class**
(`src/reach.ts`), matching `mxmlc`/`adl`: AIR links only the transitive closure reachable from the
document class — `mxmlc -link-report` measures **158/162/171/171/175/246** defs for the six away3d
demos, while `src/` holds **485** files of which **198** are reached by no demo. `--air-app` used to
compile the whole tree, over-approximating AIR: other demos' `[Embed]` assets were bundled **and
survived into the binary**, and a broken `[Embed]` in an unreachable class failed our build where
`adl` was fine.

Closure edges are the **class-name references** in the source: `new X`, type annotations (including a
`Vector.<T>` element type), `extends`/`implements`, `is`/`as` targets, `catch (e:T)`, parameter and
return types, and **bare identifiers** (which covers `X.staticM()`). Resolution **deliberately
over-approximates** — an unresolved short name maps to **every** candidate of that name — so our
closure is a superset of AIR's (otherwise pruning would itself be a new fidelity gap). Always kept:
the main class, `[WasmExport]`-marked classes (JS entry points with no AS3 reference), and files
carrying **non-class top-level statements** (module statements / free functions), which are emitted
for the whole program and cannot be pruned per class.

Classes referenced **only by a `getDefinitionByName("…")` string** are not kept, matching AIR (mxmlc
cannot resolve the string either). To keep one, name it explicitly: the manifest field
`extra-roots: ["a.b.C", ...]` or CLI `--extra-roots a.b.C,d.E` (see the §4 `extra-roots` row) — it only
seeds the root set, **does not widen the closure and does not resolve paths**, deduplicates, and silently
ignores a class name that does not exist. Typical case: `asaot3d`'s `NativeShaderRenderer` is referenced
only by `RendererFactory`'s string probe, and forgetting to list it degrades **silently** (the probe misses
and the factory falls back to the default backend) instead of failing. The class registry
`as_class_registry[]` stays eager (it also
serves `is Class`, `new x()`, `getDefinitionByName` and the GC roots) — what shrinks is the
**emission** face, not the runtime table.

**A forced file's references are followed too** (stage two-hundred-forty-nine): the "always kept"
files above are **seeded into the queue before it is drained**, so both the classes they declare and
the classes their non-class code names are **enqueued and expanded**. Those two passes used to run
**after** the drain loop and marked classes reachable without expanding them, so a class whose only
entry point is a free function (every widget in the UI kit arrives via a `chip.as → ChipNode`
factory) was emitted while its superclass and referenced classes were pruned — the build then died
with `unknown superclass 'Control' of …`. `--all-sources` used to mask that as "working normally"
and is no longer needed. Regression pin: the `unit: reach/forced` group; the reproduction probe is
`asaotui/probes/reach-freefn/` (closure 5/5, both compilation faces build and run, and two
independent mutants prove the pins have teeth).

To restore the old whole-tree face:

```bash
as-aot --air-app app.xml --all-sources     # compile every .as under src/ (pre-stage one-hundred-twenty-four behaviour)
```

Measured (away3d `Basic_SkyBox`, same sources, `--all-sources` vs default): sources **485 → 165**,
`[Embed]` assets **40 → 6**, generated `.c` **31,324,486 → 9,105,166 B (−71%)**, binary
**34,134,472 → 25,456,904 B (−25%)**, full build **37.03 → 15.94 s (−57%)**. The build log reports the
result: `(main Basic_SkyBox, 165/485 sources reachable from Basic_SkyBox)`, and the per-demo asset
count equals AIR's **for every demo** (6/2/0/2/1/27). Design, soundness argument and per-mechanism
evidence: `src/reach.ts` header and the `unit: reach/*` groups.

**Web target** (under `--air-app ... --target wasm --package web`): the `--air-app` adapter automatically
switches to the browser backend — the build manifest switches to `web_glue.cc` (replacing `window_glue.cc`)
+ the wasm build of Skia (`vendor/skia/lib/wasm`), drops the macOS frameworks SDL2/`objc`/Cocoa, and fonts are
provided by `app.xml`'s `<embedFonts>` (reads each `<font><fontPath>` to generate `font-urls` for runtime
injection; when no `<embedFonts>` is written it automatically scans the app directory for `.ttf/.otf/.ttc`,
`findAppFonts()`, with no descriptor change needed). The rest of the flow (parsing app.xml, scanning src,
generating bootstrap code) is identical to native, and the artifacts are `<filename>.html` + `.js` + `.wasm`.

**Font warning (same reasoning as the network auto-mount: the failure is silent)**: the wasm sandbox has no
enumerable system fonts and only recognizes fonts injected by the page; an app that uses `flash.text` but has
no font at all in its app directory will get an empty `font-urls` list, so the TextField's **background is
still drawn while every glyph is missing** — it compiles and the page runs, only the text is invisible
(native/adl enumerate installed fonts via CoreText and are unaffected, so this is a web-only pitfall). The
adapter scans `src/**/*.as` for `flash.text` (`detectText()`) to decide whether the app draws text, and on a
hit with an empty `font-urls` prints a yellow warning to stderr, naming the symptom and the two fixes (drop
in a font yourself, or write `<embedFonts>`). It does not throw: the rest (layout, bitmaps) previews fine, and
blocking the build would not make the font appear. See [`html5-web.md`](html5-web.md) §4 and §6 item 1.

**Network transport auto-mount**: an AIR project does not need hand-written curl arguments. The adapter scans
`src/**/*.as` for `URLRequest` to decide whether the app uses the network (`detectNetworking()`, the same
shape as `detectStage3D`), and on a hit writes the static `vendor/curl`'s `-I/-L` paths +
`-l curl -l nghttp2` + `Security`/`SystemConfiguration` into the native manifest and defines
`ASC_HAVE_CURL=1`; the web target defines `ASC_HAVE_FETCH=1` instead. This is required automation rather than
convenience: the manifest is regenerated on every build, so a hand edit cannot survive. An app that does not
touch the network is unaffected (still the zero-dependency default form).
(`ASC_HAVE_CURL` itself is still an opt-in macro; the design rationale is in §3.4.1.)

Four key behaviors aligned with adl:
- `<resizable>false</resizable>` → build manifest adds `ASC_WINDOW_FIXED=1`; window creation omits
  `SDL_WINDOW_RESIZABLE`, yielding a fixed-size window consistent with adl. **It applies only to the "first
  window" the descriptor describes**: a window the program creates itself with
  `new NativeWindow(NativeWindowInitOptions)` is governed by its own `resizable`, and the build-wide define does
  not leak out (same for `ASC_WINDOW_NOT_MAXIMIZABLE` / `ASC_WINDOW_NOT_MINIMIZABLE` / `ASC_WINDOW_NOCHROME`).
- `<maximizable>` / `<minimizable>` / `<systemChrome>` / `<x>` / `<y>` / `<minSize>` / `<maxSize>` → likewise
  **build defines + main window only**: the first three decide win32's `WS_MAXIMIZEBOX`/`WS_MINIMIZEBOX` and
  whether there is a non-client area, while the last four are the initial window's top-left corner (`xs:int`,
  negatives allowed) and its size bounds (`BoundsSizeType`: two whitespace-separated unsigned integers — giving
  only one is an **error**, not a default). `WS_MAXIMIZEBOX` is not cosmetic: it decides whether maximizing
  fills the **work area** or the **whole monitor**, taskbar included (see `win32.md` §5 item 21).
- `<transparent>true</transparent>` → the build manifest adds `ASC_WINDOW_TRANSPARENT=1`, and **both halves have
  to move** (stage two-hundred-fifty-seven): ① the glue makes the native window non-opaque — on macOS that is
  `-[NSWindow setOpaque:NO]` + a `clearColor` background **and setting every layer of the content view and its
  subviews non-opaque** (SDL's own `SDLView`/`SDL_cocoametalview` lives inside the content view, and if it stays
  opaque CoreAnimation paints a black rectangle behind the drawn content); ② **the compose step clears to
  alpha 0 instead of the stage colour** (`as_skia_canvas_clear_transparent`), otherwise the "nobody painted
  here" area is cleared to one opaque slab. Measured on `adl 51.4.1`: a window with
  `<transparent>true</transparent>` reports `nativeWindow.transparent` = `true` while `stage.color` **still
  answers `0xFFFFFFFF`** (i.e. `color` is a stage property, independent of window transparency), and pixels
  nothing painted are genuinely transparent on screen. **It applies only to the descriptor's main window**: a
  window the program creates with `new NativeWindow(opts)` follows `opts.transparent` (through
  `sk_window_set_transparent`), which is also how a panel-style overlay gets there. **Platform matrix**: real
  transparency on macOS; Windows and the other backends **do not implement it** (`WS_EX_LAYERED` plus per-frame
  alpha would be needed), so they **report it loudly once** instead of handing back an opaque window that
  silently ignores the flag; wasm has no desktop compositor and is an inert stub.
- `<requestedDisplayResolution>high</requestedDisplayResolution>` → build manifest adds `ASC_DISPLAY_HIGH=1`;
  the window opens `SDL_WINDOW_ALLOW_HIGHDPI` and the surface is created with physical pixels at device scale
  (Retina is not blurry); `standard` or omitted keeps 1x (consistent with adl, stretched by the compositor).
  - **Only a window that opened `ALLOW_HIGHDPI` has "physical pixels != logical points"** (stage 353):
    `sk_client_size_live` / `sk_window_device_scale` divide SDL's sizes by the NSWindow backing scale to
    fold them back to logical points, and that divide is for high-dpi windows only; doing it to a 1x window
    **halves** it — measured on this box, a `standard` `new NativeWindow(new Rectangle(220,220,400,300))`
    read back `200x166` (a 200x150 client plus half a title bar) and the stage was half the window. Both
    sites are now gated on `SDL_WINDOW_ALLOW_HIGHDPI`.
- `<renderMode>` controls the GPU/CPU rendering split: `direct`/`gpu` → the build manifest adds a GPU define,
  and the backend switches the Skia surface from `SkSurfaces::Raster` to Ganesh `GrDirectContext`, compositing
  the whole frame on the GPU (efficiency-first, not aligning with AIR's official "direct = CPU compositing +
  GPU blit" split). The web target goes through WebGL2, adding `ASC_RENDER_GPU=1`, and presentation is just
  `GrDirectContext::flush`; the native target goes through Metal (`GrDirectContext(Metal)` +
  `SDL_Metal_CreateView`/`CAMetalLayer`), adding `ASC_RENDER_METAL=1` and additionally linking
  `vendor/metal_glue.mm` (Objective-C++), taking a one-shot drawable from `CAMetalLayer` each frame, wrapping
  it into a `GrBackendRenderTarget` to render, and after `flushAndSubmit` doing `presentDrawable`+`commit`.
  `cpu`/`auto` (default) keep pure software raster (web uses `putImageData`, native uses an SDL streaming
  texture).
  - **`ASC_RENDER_METAL` applies to every window** (stage eighty-nine / seventy-five): the main window
    always goes through Metal; at runtime `new NativeWindow()` also defaults to Metal — AIR's
    `NativeWindowRenderMode.AUTO` is exactly "use the GPU when there is one". Backend state
    (layer/drawable/surface) is **slotted per window**, sharing only
    `MTLDevice`/`MTLCommandQueue`/`GrDirectContext`; opening N windows means N per-window Metal
    initializations (log `metal_glue: window <id> layer bounds=…`).
  - To get a software window in the same build, set `NativeWindowInitOptions.renderMode = "cpu"` (the main
    window has no such knob; it is fixed by app.xml). Measured (two secondary windows): changing only this
    one line in the same binary took CPU from an average **32.8% → 14.0%**.
  - **Stage3D/StageVideo only composite inside Metal windows**: AIR's documentation explicitly says software
    windows do not support StageVideo/Stage3D compositing, and under a Metal build there is no CPU readback
    buffer (exposing the render-target texture is precisely to save the per-frame readback) — handled as AIR
    behaves, not a silent degradation.
- The bootstrap code presets `stage.stageWidth/stageHeight` **before** `new Main()`, so that during document
  class construction `trace(stage.stageWidth, stage.stageHeight)` returns the window size (e.g. `1000 680`)
  rather than `0 0` outside adl.

#### 3.5.2 Multiple source roots: `--as-class-path` (stage two-hundred-fifty)

`--air-app` collects `.as` from **one** directory: `<appDir>/src`. A library shared by several
apps therefore had to be **copied in** — the three `asaotui/ui-demo` demos each carried a
byte-identical 91-file copy of the UI kit under `src/asaot/` (same md5 aggregate), refreshed by
`stage-air.cjs` before every build. A junction under `src/` is not a workaround: the directory
walker skips symlinked entries (measured, see `CONTRIBUTING-widget.md` §4).

`--as-class-path <dir>` (repeatable, **`--air-app` only**) adds extra source directories to the
**same** compile face: `src/` **plus** every named root. The three copies are gone: there is one
`kit/` + `seam/` on disk, compiled where it lives.

```bash
as-aot --air-app app.xml --as-class-path ../seam --as-class-path ../kit
```

- Paths are resolved against the **current working directory** and must be **existing directories**;
  a `.as` file, a missing directory, or `<appDir>/src` itself is refused with an error naming the flag.
- Unrelated to `--source`, which adds **C/C++** sources; `.as` files stay positional arguments.
- Passing it without `--air-app` is an error — there is no closure to widen.

**File identity** (header note "MULTIPLE SOURCE ROOTS" in `src/reach.ts`) — a shared root must keep
class names and C symbols from drifting with the build directory:

| Rule | Why |
|---|---|
| A file belongs to the **deepest** root containing it | With both `src/` and `src/shared` declared, `src/shared/X.as` is named after the **inner** root; membership uses `relative`, not a string prefix, so `…/src2/x.as` is not mistaken for a member of `…/src` |
| `fileId` = path relative to **its own** root | `kit/ui/Chip.as` gets the same id from any app directory ⇒ same anonymous-namespace key, same C symbol |
| The same relative path under two roots ⇒ `_2`/`_3` suffix | Two **packageless** `Control.as` in different roots would otherwise share one anonymous namespace and collide as the same class |
| The same qualified class under **two roots** ⇒ **hard error** naming both files | That is the migration trap: adding `--as-class-path ../kit` while `src/asaot` still holds a copy would otherwise be decided silently by walk order (§2.5 forbids that); duplicates **within** one root keep the pre-existing last-wins behaviour |

**Migration recipe**: (1) move the library out of the app's `src/`; (2) add
`--as-class-path <libroot>` to the build; (3) **delete the old copy under `src/`** (otherwise the hard
error above fires); (4) rebuild.

**`[Embed]` paths** still resolve relative to the **declaring file's** directory (AIR's measured rule,
see [`embed.md`](../zh-cn/embed.md)); a `source` with a leading `/` still resolves against
`<appDir>/src` — inside a shared root that `/` means the app's `src/`, not the shared root.

**It is not a fix for G13**: "the closure does not expand a class first discovered by a forced file"
is a separate defect, fixed in stage two-hundred-forty-nine. Fix the closure first and add roots
second, or classes entering through a shared root take the very same unexpanded path.

**Verification (measured)**: each of the three `asaotui/ui-demo` demos went from **97 `.as`** under
`src/` (91 copied + 6 own) to **6**; `kit/`+`seam/` compile in place. The gallery (`--air-app`
default face) keeps **94/97** sources and its four-page tour prints `RESULT: PASS`; the login demo
prints `RESULT: PASS` (8 assertions). `node tools/reach-dump.cjs ui-demo/air-gallery/src
demo.GalleryMain seam kit` recomputes `kept 94/97 edges 68`, matching the compiler's own line. Pins:
`unit: reach/as-class-path` (14 checks: identity rules + the error text) and
`unit: reach/as-class-path-cli` (8 checks that **really build**: no flag ⇒ fails loudly, with the flag
⇒ builds and the shared root's class appears in the emitted `.c`, a `.as` file is refused as a root, the
flag is refused without `--air-app`, a `Chart3DMain.as` in the shared root does not disturb main-class
inference, two real `Main.as` are both named, a shell-mangled drive path gets a quoting hint); four
mutations, all caught.

**Keep the root small, and make it a PACKAGE-tree root** (two rules measured in stage two-hundred-fifty-one):

- **Main-class inference compares the basename, not a suffix**: with exactly one `Main.as` under `src/`, an
  extra `Chart3DMain.as` in the shared root (real libraries ship one:
  `com/fiCharts/charts/chart3D/Chart3DMain.as`) **does not** affect it; only two real `Main.as` are refused,
  and then **both are named**. This is the same convention as "the unique `src/**/Main.as` is the document
  class" -- do not expect it to guess at `Chart3DMain`.
- **Do not point it at a source dump**: a named root is swept **whole** (deliberately, see above), so aiming it
  at an old 2000+ file library repo (with `-examples/`, `com.rar`, `starling`, several greensock copies) makes
  every library file that carries **module-level statements or free functions** a "forced" seed (measured here:
  `away3d/debug/Debug.as`, `com/ObjectPool/construct.as`,
  `io/asnetty/.../DefaultMessageSizeEstimator.as` and `InternalLoggerFactory.as`), and the closure then fans out
  into unrelated classes -- one of which, `io/asnetty/util/TraceLogger.as`, references
  `flash.globalization.DateTimeFormatter` (not implemented by this backend) ⇒ a hard `unknown type`. Give it a
  small root holding just the package tree you need (move the dozen scattered files into one root) instead of
  the whole library.

### 3.6 Build-environment self-check (`as-aot doctor`)

When a build will not start, the first question is what this machine is missing. `doctor` gathers the checks
that would otherwise be scattered across the build path into **one read-only report**, and it shares **one
check table** (`src/checks.ts`) with the build itself -- what the report says is what a compile says, so
"doctor is green but the build explodes" cannot happen.

```bash
as-aot doctor                                   # can this repository build its default shape?
as-aot doctor --air-app path/to/app.xml         # can this app build? (trimmed to what it actually touches)
as-aot doctor --manifest hello.build.json       # can this manifest build?
as-aot doctor --json                            # machine-readable output
as-aot doctor --fix                             # only sub-second idempotent repairs (e.g. staging aot-icudtl.dat)
as-aot doctor --check-update                    # read-only: ask the registry whether a newer release exists
```

Worth knowing:

- **With no configuration it synthesises the default desktop app**, through the very same `airManifest`
  `--air-app` uses, so the rules exist once. It synthesises for `--target native` only: a
  `--target wasm --package raw` build is a bare WASI module that links no vendor library at all, so reporting
  SDL2/Cocoa for it would be pure noise.
- **CLI beats the manifest**, the same rule compilation follows: `doctor --air-app app.xml --target wasm`
  judges the wasm shape.
- **Windows Skia builds also check MSVC STL binary compatibility**: `host.msvc-stl` derives the selected
  toolset from `VCToolsInstallDir` or `clang -###`, then checks that the vectorised `__std_*` imports in
  `skia.lib` exist in the matching-architecture `libcpmt.lib`. An all-files-present build that would otherwise
  fail only at `lld-link` now fails here with the toolset version, missing symbols and remedies. A Skia rebuilt
  with the older local toolset, which no longer imports those symbols, is not rejected by a version-number floor.
- **The report header carries the compiler version** (`as-aot doctor -- <version> darwin/arm64, node v24.14.1`,
  and `compiler: { name, version }` under `--json`). Same single source (`package.json`), so it can never
  disagree with `as-aot --version`.
- **`--check-update` is read-only, and off by default**: it asks the registry `npm_config_registry` names
  (npmjs unless a mirror is configured) once for `as3compiler/latest` and prints the upgrade command
  (`npm i -g as3compiler@latest`) -- it **never installs anything**, because replacing a user's compiler is a
  hard-to-reverse action that belongs to the user rather than to the tool. A lookup that cannot complete
  (offline, mirror down, HTTP error) is **reported, not fatal**, and it never touches the exit code (0/1/2 mean
  build-readiness; a machine that cannot reach the registry may still build perfectly). The lookup happens
  **only when the flag is given**, so the default path sends no request at all. Under `--json` it lands in the
  `update` key, which is **absent** when the flag was not given -- "not asked" and "asked, unreachable" are
  different states on purpose.
- **Three verdicts**: `ok` / `warn` (it builds, but the output is wrong -- e.g. a web build whose text has no
  font to draw with) / `fail` (it does not build). `--fix` handles sub-second idempotent items only; for a
  dependency library the report prints the command that builds it.
- **`--air-app` writes the manifest** (`<app>/<filename>.build.json`, the same file and the same generation
  as a build), then reads it back and judges that -- so the configuration being checked is the configuration
  that will be built.

## 4. Build Manifest

A JSON file, analogous to TypePHP's `project.yml`, used to fix reusable, versionable build configuration. JSON
was chosen over YAML to keep **zero third-party dependencies** (Node parses JSON natively). Field names use
kebab-case.

| Field | Type | Description |
|---|---|---|
| `target` | `"native" \| "wasm"` | Target platform, default `native` |
| `package` | `"raw" \| "app" \| "dmg" \| "exe" \| "xcode-project" \| "android-project" \| "web"` | Distribution form, default `raw` (§6); `app`/`dmg` require a macOS host and `exe` a Windows host (see [`release-packaging.md`](release-packaging.md)); `web` requires `target=wasm` (see [`html5-web.md`](html5-web.md)) |
| `architecture` | `"32" \| "64" \| "arm64"` | Target bit width (Windows-only; defaults to the host). Decides the dependency directory (`vendor/*/windows-xN`) and the target triple (`i686-` / `x86_64-` / `aarch64-pc-windows-msvc`); an unknown value **errors loudly** instead of falling back to x86_64. **`arm64` serves only non-AIR Windows-on-ARM artifacts**: AIR has no Windows ARM64 runtime, so `--air-app`'s descriptor `<architecture>` still accepts only `32`/`64` (see [`win32.md`](win32.md) §1/§2.11) |
| `c-compiler` | string | C compiler, default `cc` |
| `opt` | string | Optimization flags, default `-O2` |
| `debug-info` | boolean | Whether to keep debug info, default `false`. By default artifacts carry **no DWARF** on any of the three backends (the wasm link therefore adds `-Wl,--strip-debug`, see §4.3); setting `true` adds `-g` to all three and stops stripping wasm (CLI `--debug-info`) |
| `lto` | boolean | Default `false`. When `true`, adds `-flto` to **every compile step and the link step** (see §4.2); leaving it unset keeps the command and the artifact byte-for-byte what they were |
| `pgo` | `"generate" \| "use"` | Phase of profile-guided optimization, off by default. `generate` builds an **instrumented** binary (running it writes profile data); `use` rebuilds with the data from the same directory (see §4.2) |
| `pgo-dir` | string | Profile directory shared by the two `pgo` phases (relative to the manifest dir). Clang reads `<dir>/default.profdata`, so both phases **must name the same one** |
| `sources` | string[] | Extra C/C++ source files (compiled together with the generated `.c`) |
| `swc-paths` | string[] | `.swc` libraries (paths resolve relative to the manifest dir). Both halves are processed at **compile time**: **named bitmap resources** are extracted (`DefineBitsLossless/2` de-premultiplied and re-encoded as PNG, `DefineBitsJPEG2/3` copied byte-for-byte) and synthesized as `dynamic class X extends BitmapData` (constructor `(width, height)` but the **arguments are ignored**), while the **vector shapes and display tree** (`DefineShape*`/`DefineSprite`/`PlaceObject*`, `clipDepth` masks, `PlaceObject3` visibility, the **nine-slice** `DefineScalingGrid`, the **button four states** `DefineButton2`) are baked into runtime drawing calls and their exported symbols synthesized as AST classes. Thus both reference paths work — `new logo(0, 0)` and `getDefinitionByName("logo")`; the asset bytes are embedded into the generated `.c` and decoded by Skia at runtime (zero new runtime API on the vector side). Implementation and measurements: [`swc.md`](swc.md) §5/§6/§9; semantics/limits: [`swc.md`](swc.md) §10 |
| `ane-paths` | string[] | AIR native extensions (`.ane`), paths resolved relative to the manifest dir. Turning it on makes the generated program an **FRE host** (`ASC_HAVE_FRE`), settles each ANE's platform entry from its `extension.xml` at **compile time**, and in a **post-link step** drops the native library together with the host library `asaot` into `<exe's own directory>/extensions/<extensionID>/<platform>/` (**one directory per extension**: when several extensions each carry a library of the same name they are not merged into one file). **With `--air-app` you normally do not fill this in by hand**: the descriptor's `<extensions><extensionID>` drives resolution -- the package is found under `<appDir>/ext-aot`, `<appDir>/lib`, `<appDir>/ext-folder` (or `--extdir <dir>`) and its **manifest-relative path** is written into this field in descriptor order (declared but not found => a hard error, following `adl`'s line, see `ane.md` §3.6; which root an AOT-rebuilt extension goes in, and why it must be ordered first, see §3.7). **Preconditions**: the host library has to be built first -- `as3compiler/lib/build-asaot.bat` on Windows (producing the two widths `lib/bin/windows-x86`/`windows-x64` by default) or `as3compiler/lib/build-asaot.sh` on macOS (producing `lib/bin/macos-x86-64/libasaot.dylib`, a universal binary by default) -- and **the ANE has to be one rebuilt against the host library** (its FRE imports must resolve to `asaot.dll` / `libasaot.dylib`, not to a hard-coded `Adobe AIR.dll`). A build that does not set this field is **byte-for-byte unaffected**. Full contract in [`ane.md`](ane.md) (migration flow + gap list); overview in [`../../README.md`](../../README.md) (the `--ane` block) |
| `ane-platform` | string | Overrides the ANE platform entry name (`Windows-x86-64` / `Windows-x86` / `MacOS-x86-64` / `iPhone-ARM`); defaults to the one derived from the build host. It also decides **which bit width of host library is taken** (`lib/bin/<lower-case directory name>/`); an unknown key **errors** instead of guessing, and naming an entry the ANE does not declare errors too, listing the platforms it does declare. **There is no key for a Windows ARM64 host** (AIR has no Windows ARM runtime), so on such a machine this value has to be passed explicitly as `Windows-x86-64` plus a 64-bit build. **macOS's key does not encode the architecture**: the runtime is a universal binary and the ANE key is `MacOS-x86-64` in both slices (measured), so darwin's arm64/x64 **return the same key** and the architecture is decided by the ANE's `.dylib`; `MacOS-AOT` is not an AIR key. **Platform keys and `lib/bin/` directories are two separate vocabularies** (the former a ZIP subdirectory inside the `.ane`, the latter a host-library artifact); the mapping table is in [`ane.md`](ane.md) §3.4 |
| `include-paths` | string[] | Header search paths (→ `-I`) |
| `link-libs` | string[] | Libraries to link (→ `-l`) |
| `link-paths` | string[] | Library search paths (→ `-L`) |
| `defines` | string[] | Preprocessor macros (→ `-D`) |
| `c-flags` | string[] | Flags forwarded **verbatim** to the C/C++ compiler (the manifest form of `--cflag <f>` / `-w`). They land on **every** compile step and the link step (C source, C++ glue, link), positioned **before** the objects and `-l` libraries (link flags such as `-Wl,--as-needed` are order sensitive). There is **no allow-list**: a flag the compiler does not understand must fail the build loudly — that is the only proof the flag really reached the compiler. Empty by default, so a build that names none is byte-for-byte what it was. Top level appends (so CLI and manifest can coexist); a `targets.<target>` block replaces (§4.1's rule) |
| `features` | string[] | **Named enhancement switches** (§3.4.2), e.g. `["svg"]`. Empty by default. An unknown name is an error; when on, the build banner names it, and when off the artifact matches `adl`. On the CLI `--features` **replaces** the whole set (`-D` is the one that appends) |
| `extra-roots` | string[] | **Extra closure roots** (§3.5.1): fully-qualified names of classes that only a **string** names (`getDefinitionByName("…")`) and that therefore have no AST reference edge (e.g. `["asaot.three.NativeShaderRenderer"]`). Only seeds the root set — no path resolution, no semantic widening; deduplicated; a name that does not exist is **ignored, not an error**. Valid in a hand-written `--manifest` file/overlay, **top level only**. Generated `<Main>.build.json` does **not** write it and wipes hand-edits before reading — pass CLI `--extra-roots` on every `--air-app` run. Builds without the field are **byte-for-byte unchanged** |
| `gpu-backend` | `"auto" \| "d3d12" \| "gl"` | Windows' **window GPU backend** (§3.4.6); absent = `auto` (D3D12). Written by `--air-app --gpu-backend`, and **top level only** (inside a `targets.<target>` block it is an error: the backend is decided by the descriptor plus the host, not a per-target quantity). Builds without the field are **byte-for-byte unchanged**. It is **cross-checked** against `defines`: `gl` must carry `ASC_RENDER_GL=1`, `d3d12` must carry `ASC_RENDER_D3D=1`, and both macros at once is a hard error |
| `objects` | string[] | Precompiled `.o` added directly to the link |
| `frameworks` | string[] | macOS frameworks (→ `-framework X`, needed for Skia's CoreText/CoreGraphics backend) |
| `font-urls` | string[] | Font byte-stream URL list (`--package web` writes it into `index.html`, network-loaded and injected into Skia at runtime; see [`html5-web.md`](html5-web.md) §4) |
| `preload-paths` | string[] | Data roots packed into the wasm FS image, `src@dest` or a bare path (`--package web` only; the browser sandbox starts with an empty FS, so `File`/`FileStream` would see nothing at all) |
| `preload-excludes` | string[] | Host paths or fnmatch patterns **removed** from that image (→ `emcc --exclude-file`; also `--package web` only). A directory preload has no per-file opt-out, so files that must not ship are named here instead; patterns match the **host path** the preload walk yields (absolute), so they resolve relative to the manifest dir too. A path containing `*?[` is a PATTERN, not a literal (`weird[1].png` drops the unrelated `weird1.png`); escape it as `[[]` `[]]` `[*]` `[?]` to match literally. A pattern that matches nothing is silently ignored. `--air-app` uses it to pull the page-fetched fonts back out of the FS (see [`html5-web.md`](html5-web.md) §6), and automatically excludes the **current build's output directory** pointed to by `-o` — otherwise `-o temp/<x>` would preload the very `.c`/`.o`/artifact being written into the image (measured on Flappy-Starling: 1.9 MB → 36 MB); with no `-o` specified it makes no guesses at all |
| `bundle-id` | string | App identifier (`app`/`dmg`/`xcode-project` fill `CFBundleIdentifier`, default `com.example.<product>`) |
| `display-name` | string | App display name (fills `CFBundleName` / Windows resources, default product name) |
| `company-name` | string | Windows VERSIONINFO `CompanyName`; `--air-app` inherits `<publisher>`, default empty (never a fabricated vendor) |
| `legal-copyright` | string | Windows VERSIONINFO `LegalCopyright`; `--air-app` inherits `<copyright>`. A non-ASCII source adds `/C 65001` to the resource command |
| `windows-subsystem` | `"console"` \| `"windows"` | PE subsystem. Inferred from the artifact when absent: `package: "exe"` and `--air-app` builds get `windows` (no console window is allocated), everything else stays `console` (so `as-aot foo.as --run` is still a command-line program). `windows` adds both `/SUBSYSTEM:WINDOWS` and `/ENTRY:mainCRTStartup` |
| `trace` | `"on"` \| `"off"` | Whether the artifact carries `trace()`. Inferred from the artifact when absent: `off` for `exe`/`app`/`dmg`, `on` otherwise. `off` emits `ASC_TRACE 0`: no `printf`/`fflush` and no format strings, but **every argument is still evaluated** (`trace(++i)` still increments). `on` additionally wraps the call in a runtime gate, so `ASC_TRACE=0` in the environment silences it without a rebuild |
| `icon` | string | Finished platform icon: `.icns` on macOS or `.ico` on Windows; relative to the manifest |
| `air-icons` | `{ "imageNNxNN": string }` | AIR descriptor PNG set; converted to `.icns` for `app`/`dmg` or PNG-compressed ICO for `exe` |
| `deployment-target` | string | macOS minimum version (`LSMinimumSystemVersion` / `MACOSX_DEPLOYMENT_TARGET`, default `12.0`) |
| `version` | string | Release version; `CFBundleShortVersionString` on macOS, VERSIONINFO on Windows |
| `build-version` | string | macOS `CFBundleVersion`; AIR `<versionLabel>` supplies the default |
| `signing-identity` | string | DMG Developer ID or exe Authenticode subject/thumbprint; overridden by `ASC_SIGN_IDENTITY` |
| `notary-profile` | string | `notarytool` Keychain profile; overridden by `ASC_NOTARY_PROFILE` |
| `entitlements` | string | Entitlements plist for DMG signing, relative to the manifest |
| `timestamp-server` | string | Authenticode RFC 3161 timestamp service, default `http://timestamp.digicert.com` |
| `targets` | `{ native?, wasm? }` | **Per-target override block** (§4.1): top-level fields are the shared default, and the `targets.<target>` block **replaces wholesale** the fields it declares for the **matching target**, letting one manifest serve multiple targets with mutually exclusive link sets |

> **On-demand Web asset loading (stage 515, v0.4.497)**: for an `--air-app` web build, an optional
> `preload-excludes.txt` beside the AIR descriptor (one path or glob relative to the descriptor directory per
> line; `#` comments and blank lines ignored) appends those entries (and their `/**/` subtrees) to
> `preload-excludes` so they stay out of the packed `.data` FS image. Combined with an explicit relative URL
> `"./assets/..."` in `URLLoader` (only under `__EMSCRIPTEN__` it goes through the `fetch()` HTTP seam, resolved
> by the browser against the page URL; `app:/assets/...` and native paths are unchanged), large asset trees
> download on demand instead of inflating startup `.data` into MEMFS.

Path-type fields (`sources` / `swc-paths` / `include-paths` / `link-paths` / `objects` / `preload-excludes` / `icon` / `air-icons` / `entitlements`)
resolve **relative to the directory containing the manifest file** (same as TypePHP's YAML path rule). See
[`examples/skia-link.build.example.json`](../../examples/skia-link.build.example.json):

```json
{
  "target": "native",
  "c-compiler": "clang",
  "opt": "-O2",
  "sources": ["../vendor/skia_glue.cc"],
  "include-paths": ["../vendor/skia"],
  "link-libs": ["skia", "skparagraph", "skshaper", "skunicode", "skottie",
    "sksg", "svg", "skresources", "bentleyottmann", "skcms", "wuffs",
    "png", "jpeg", "webp", "webp_sse41", "dng_sdk", "piex", "expat",
    "freetype2", "harfbuzz", "icu", "zlib", "z"],
  "link-paths": ["../vendor/skia/lib/macos-arm64"],
  "frameworks": ["CoreFoundation", "CoreGraphics", "CoreText", "CoreServices",
    "ApplicationServices", "ImageIO", "Accelerate"],
  "defines": ["ASC_USE_SKIA=1"],
  "objects": []
}
```

**Priority**: CLI arguments override same-named manifest fields (mirroring TypePHP's "CLI beats YAML").
Merge order: default config → manifest top level → manifest `targets.<final target>` (§4.1) → CLI overrides.

> **A source may be added even when `sources` does not name it**: `skia_glue.cc` is the **graphics half**
> and `vendor/skia_text_glue.cc` the **text half**. When the manifest names only the former, the build
> layer **adds the latter** together with `ASC_HAVE_TEXT` whenever the program uses `flash.text`
> (stage 221; see [`rust-text-backend.md`](rust-text-backend.md) §2) — a program that draws no text
> therefore does **not link** SkParagraph/HarfBuzz/ICU at all (measured 19.43 MB → 6.53 MB). Conversely,
> a manifest that **explicitly** names `skia_text_glue.cc` always gets it linked (the manifest wins).
> The decision is printed during the build: `+ flash.text: text engine linked (...)` or
> `- flash.text: no text in this program -- ...`.

> **A host template and `--air-app` can collide on the file name** (stage four-hundred-fifty-seven):
> `--air-app` writes its generated manifest to `<filename>.build.json` beside the descriptor. If the
> project also hand-maintains a **same-named** host template (`${host}` / `${lib:}` / `${win:}` /
> `${mac:}`; the placeholder table lives in the Chinese edition, §4), every `--air-app` run overwrites
> it with a **single-host** version — `examples/yuv420-gpu/` was clobbered twice that way, and because
> its regression runs `--air-app`, once per full-suite run. Two ways out: ① **gitignore the generated
> file** (what `examples/air-native/air-native.build.json` does); ② when the template is a **tracked
> artifact**, copy the descriptor + `src/` into scratch and run `--air-app` there (what the regression
> now does, pinned by `unit: build/Yuv420HostManifest`). Note that `build/ExampleManifestHosts`
> **cannot** catch this regression: it deliberately **skips** manifests that spell a platform key
> literally, so "must not spell a platform key" needs its own pin.

### 4.1 Per-target layering (`targets`)

Top-level fields are the **shared default**; the `targets.<target>` block takes effect only for the
**matching target** and **replaces wholesale** (replace, not append) the same-named top-level values. This
lets **one manifest** serve multiple targets with mutually exclusive link sets — the typical scenario being
`flash.net`'s HTTP backend: native links curl, whereas WASI preview1 has no socket/TLS and `-lcurl` would make
`wasm-ld` fail outright (`unable to find library -lcurl`), so it must be removed for wasm.

Example [`examples/flash-net-layered.build.example.json`](../../examples/flash-net-layered.build.example.json)
(current shape: native points at the static `vendor/curl`; wasm has no block so no curl-related field is
added):

```json
{
  "target": "native",
  "opt": "-O2",
  "targets": {
    "native": {
      "link-libs": ["curl", "nghttp2", "z"],
      "link-paths": ["../vendor/curl/lib/macos-arm64"],
      "include-paths": ["../vendor/curl/include"],
      "frameworks": ["CoreFoundation", "CoreServices", "Security", "SystemConfiguration"],
      "defines": ["ASC_HAVE_CURL"]
    }
  }
}
```

- `as-aot app.as --manifest m.json` (native by default) → links `-l curl -l nghttp2 -l z -D ASC_HAVE_CURL` +
  the four `-framework`;
- `as-aot app.as --manifest m.json --target wasm` (wasm) → **neither is added** (no `native` block matches).

Rules:

- Fields **omitted** in the block fall back to the top-level default; to **remove** a top-level shared library,
  write `"link-libs": []` in that target's block — **only replace semantics can "subtract"** (append can only
  "add", never drop).
- The only selectable targets are `native` / `wasm`, and **an unknown target name errors**; inside the block
  **`target`/`package` are not allowed** (the target is decided by the block selecting it, and cannot be
  redefined inside) nor nested `targets`; **an unknown field inside the block errors** (AGENTS.md §2.5, to
  keep typos from being silently ignored).
- Path-type fields inside the block (`sources`/`include-paths`/`link-paths`/`objects`/`icon`) resolve
  **relative to the manifest dir**, like the top level.
- The override block is selected by the **final target** (including the effect of CLI `--target`) and is
  applied **before** the CLI overrides, so the CLI's `-l/-I/-L/-D` still stack on top of the layered result —
  "CLI beats manifest" is unchanged.

### 4.2 Link-time and profile-guided optimization (`lto` / `pgo`)

These two are **build-level switches, not language features**: the frontend still only translates AS into
readable C and hand-writes no optimization at all (§1.1); `-flto` and the profile data are consumed by the
system `cc/clang -O2 -flto`. They therefore sit at the same layer as `opt` and are settable both from the
manifest and from the CLI (`--lto` / `--pgo` / `--pgo-dir`). **Both default to off** — unset, the artifact is
exactly what it was.

```bash
# LTO only (one command)
as-aot Main.as --air-app app.xml --lto

# PGO: instrument -> run to collect -> merge -> rebuild with the profile
as-aot bench.as --pgo generate --pgo-dir prof -o bench.gen
./bench.gen                                    # run writes prof/default_*.profraw
llvm-profdata merge -o prof/default.profdata prof/*.profraw
as-aot bench.as --lto --pgo use --pgo-dir prof -o bench
```

The manifest spelling is equivalent:

```json
{ "opt": "-O2", "lto": true, "pgo": "use", "pgo-dir": "prof" }
```

Points that matter:

- **`-flto` must be on the compile steps AND the link step**: the compile step emits bitcode, and the
  cross-module inlining happens at link time. Emitting it on only one side does not error — it just
  **silently does nothing** — so `perfFlags()` is the single source and all four command builders take it from
  there, with per-step assertions plus a reverse control (drop any step and the suite fails immediately).
- **Both phases must name the same `pgo-dir`**: clang's directory form reads `<dir>/default.profdata`. A
  missing profile is a **hard build error** (`Error in reading profile ...: No such file or directory`), never a
  silent fallback to an unprofiled build.
- **No `-fprofile-correction` is emitted**: that is a GCC flag; clang only warns
  `not supported [-Wignored-optimization-argument]` and ignores it, so emitting it would add noise to every
  PGO build for nothing.
- **Valid on both backends**: native (`cc`/`clang`) and web (`emcc`) both accept `-flto`, and the suite
  asserts it on **every step** of each. The `--target wasm` (raw WASI) path passes the flags through as well,
  but **no WASI SDK is installed on this machine, so it is untested there**.

Measured (`temp/perf/`, a call-heavy 900k-iteration loop, median of five runs):

| Build | Checksum | Wall time | Artifact |
|---|---|---|---|
| `-O2` (default) | −1664902176 | ~30.6 ms | 33464 B |
| `-O2 -flto` | −1664902176 | ~25.6 ms | 33456 B |
| `-O2 -flto -fprofile-use` | −1664902176 | ~25.5 ms | 33464 B |

All three checksums are **identical** (faster, not different), and `-flto` is about 16% faster on this
single-translation-unit call-heavy workload. Layering PGO on top showed no measurable gain here (within
noise) — this workload's branches are simple, and PGO pays off on programs with **many branches / indirect
calls**; it should not be sold as a general speedup.

### 4.3 Debug info (`debug-info`)

Also a **build-level switch** orthogonal to `opt`/`lto`/`pgo`, but pointing the other way: it governs
**whether the artifact carries a debug section**. It defaults to `false`, meaning "no DWARF on any of the
three backends", consistent with C-toolchain convention:

| Backend | DWARF by default? | Why |
|---|---|---|
| native (`cc -O2`) | no | clang emits no `.debug_*` without `-g` (the executable has only a regular symbol table) |
| web (`emcc -O2`) | no | emcc strips on its own under `-O2` (a trivial program measures 2010 B with 0 custom sections; only with `-g` does it reach 28243 B) |
| wasm (WASI raw) | **yes, hence explicitly stripped by default** | wasi-sdk's `libc.a` **ships DWARF** and `wasm-ld` keeps it by default — a trivial `printf` drags in ~62 KB of debug section |

So with `debugInfo=false`, **only the wasm link** needs the mirror-image `-Wl,--strip-debug` (native/web need
no compensating flag). Using `--strip-debug` rather than `--strip-all` is deliberate: it removes only
`.debug_*` and keeps the `name` section (function names) ⇒ even without debug info, a trap still prints a
**symbolized stack**, losing only source line numbers / variable-level info.

```bash
# default: wasm artifact 133 KB (fib.wasm, with 288 KB of debug section stripped)
as-aot examples/wasm-native/fib.as --target wasm

# keep debug info: -g on all three, wasm no longer stripped (fib.wasm ~640 KB)
as-aot examples/wasm-native/fib.as --target wasm --debug-info
```

With `debugInfo=true`, `-g` is added to **every compile step** (not just the link), so DWARF covers the `.c`
we generated ourselves — browser DevTools can source-step through the C that the AS3 lowered to
(`llvm-dwarfdump --debug-line` will show the file name of our generated `.c`).
Manifest spelling: `{ "debug-info": true }`, overridable per target by `targets.<target>` (§4.1).

> The default behavior of not emitting `-g` on native/web is **completely unchanged**; the suite has an
> assertion for the **default command** of each of the three backends (`[debuginfo]`), and a reverse control
> proves they really pin down this policy.

### 4.4 Unknown fields are a hard error (stage two-hundred-fifty-two)

Every **top-level key** must be spelled correctly: after parsing, `loadManifest` checks them one by one and
**fails loudly**, naming the file, instead of accepting a name it will never read. The `targets.<target>`
blocks have enforced exactly this since stage 89·50 (`TARGET_LAYER_FIELDS`, §4.1); this round only closed the
**top level**, which was the loosest layer of all.

```text
$ as-aot examples/hello.as --manifest bad.json
build manifest: unknown field 'link-lib' (did you mean 'link-libs'?)
  (known: target, package, c-compiler, …, architecture, targets) — bad.json
```

It gets its own section because **a misspelled key does not fail the build, it silently makes the build do
less**:

| Misspelled key | What used to happen |
|---|---|
| `"link-lib": ["skia"]` (one `s` short) | the library never reached the link line → a later `undefined symbol` that says nothing about the typo |
| `"define": ["ASC_USE_SKIA=1"]` | the macro never arrived → the C still compiles with the wrong constant and the wrong branch (the "compiles but wrong" outcome AGENTS.md §2.5 forbids) |
| `"preload-path"` / `"font-url"` | the assets/fonts never enter the artifact → only the runtime notices |
| `"as-class-path"` | it is simply never read, with no feedback at all (it is an AS-side input, see §3.5.2) |

The message annotates each unknown key in one of three ways, tried in this order:

1. **A near miss**: `link-lib` → `did you mean 'link-libs'?`. Closeness is measured **relative** to the
   key's own length, and a unique prefix also counts — one edit away or a prefix, otherwise no guess (a
   confident wrong suggestion costs more than none);
2. **A command-line option**: `as-class-path` / `main-class` / `all-sources` / `include-third-party` have
   **no manifest spelling**, and the error says so instead of guessing at a field;
3. Everything else is just named, with the full list of accepted keys appended so no doc lookup is needed.

Two deliberate gaps: `$`-prefixed keys (metadata such as `$schema`) pass untouched, and the inside of a
`targets.<target>` block is still validated by `TARGET_LAYER_FIELDS` (§4.1), which is stricter — it does not
even allow `target`/`package`.

> This guarantees the **name is known**, not that the field does anything in the current shape: `font-urls` is
> inert for `target=native` and is not rejected. All 31 manifests shipped in this repo (hand-written examples
> and `--air-app` snapshots alike) load cleanly; the pin is `unit: build/ManifestUnknownKeys`.

### 4.5 Versioned element loops (`Vector`/`Array` per-element access, stage four-hundred-fifty-one)

This is a **shape transformation** in the sense of §1.1, not the front end doing optimization: it
changes *where* the bounds/null checks live, not *whether* they run; vectorization itself is still
left to `-O2`. The motivation is backlog item #65 — the per-element access guards on `Vector`/`Array`
kept loops out of the vectorizer (several times slower than the equivalent bare C).

**Why the guards block it**: a body like `c[j]=a[j]+b[j]` contains a `set` ⇒ it may alias the input
`Vector` ⇒ `v->length` cannot be proven loop-invariant ⇒ the per-element `#1125` bounds check and
`as_req_obj` null guard must stay inside the loop, so LLVM refuses to vectorize. A reduction loop
(`s+=a[j]`, no store) is *not* slow precisely because, with no aliasing, clang hoists the checks itself.

**Approach (loop versioning)**: for a *qualified* numeric element loop, emit **two versions** —

```c
int _fastok = (start >= 0);
_fastok = _fastok && (a != NULL) && (bound <= ((as_vector_number*)a)->length);  /* once per receiver */
/* Array READ receivers add: _fastok && as_array_all_num(a, bound)  ([0,bound) all tag-1 numbers) */
if (_fastok) {
  double* _fastp = a->data;            /* hoist the data pointer into a C local (bounds analysis) */
  int _fastj = start;                  /* induction in a C local shadow (LLVM ignores memory IVs) */
  for (; _fastj < bound; _fastj = _fastj + 1) { /* header form, not for(;;)+break (early-exit loops */
    /* raw _fastj] reads/writes, no per-element guards */   /* are not vectorized) */
  }
  g_j = _fastj;                        /* write back to the AS3 var (var is function-scoped) */
} else {
  /* unchanged: per-element as_vector_number_set/get + as_req_obj, #1125/#1009 timing verbatim */
}
```

"Qualified" (`analyzeFastLoop`; all must hold, otherwise the per-element checks are kept **as-is**):
the init is an `int`/`uint` loop var (`var j:int=0` or a reused `for (j=0;…)`), cond is `j < bound`,
update is `j++`/`j+=1`; start/bound are **pure numeric reads**; the body contains only numeric var
decls/assignments, `recv[j]` element reads/writes and `+ - * / %` arithmetic, with **no calls** and no
writes to the loop var/bound/receivers. The pre-check is **pure** (mutates nothing); only when it
passes does the fast branch run. Any failure (out of bounds, negative start, mixed Array, null
receiver) falls back to the slow branch, with exception timing and partial side effects identical
to AIR.

**Same-machine measurements** (Windows, `24 × 1M` elements, `clang -O2 -ffp-contract=off`, `temp/review65/`):

| shape | before | after | bare C | `-Rpass` |
|---|---|---|---|---|
| `Vector.<Number>` `c[j]=a[j]+b[j]*1.5` | 24 ms | **12–13 ms** | 10–12 ms | width 2 / interleave 2 |
| `Vector.<int>` `ic[j]=ia[j]+ib[j]` | 19–20 ms | **3–5 ms** | 4–6 ms | width 4 / interleave 2 |
| `Array`(Number) same shape | 122–134 ms | **84–87 ms** | — (boxed repr) | not vectorized |

Both `Vector` shapes are now **at parity with bare C** (the win comes from `-O2` auto-vectorization,
so enhancement E10 explicit SIMD is not scheduled). `Array` stays slower because of a
**representation tax**: elements are 24-byte boxed `as_value` (tag+num+ptr), a non-power-of-two
stride LLVM will not vectorize; going further requires changing the `as_value` layout (touches
GC/semantics, out of scope here).

**Pins**: `unit: emit/FastLoop` 14 pins (pre-check / shadow / hoisted pointer / write-back / raw fast
branch / guarded slow branch / negative-start gate / read-Array pre-scan / write-only Array length
check / no versioning with a call / no versioning when the bound is mutated / reused loop var);
`examples/fast-element-loop.as` pins the **observable semantics** of both branches (identical
results, identical `#1125` timing, loop var visible afterwards, null→0 coercion in a mixed Array).
Non-qualified loops and every non-element-access path are **byte-identical** to before.

## 5. Multi-target Backends

| Target | Compile command | Artifact |
|---|---|---|
| `native` (default, `--package raw`) | `cc -O2 -lm -lz -o <out> <c> [sources] -I... -D... [objects] -L... -l... [-framework X]` | Mach-O / ELF / PE executable |
| `wasm` (`--package raw`) | `clang --target=wasm32-wasip1 [--sysroot=...] -mllvm -wasm-enable-sjlj -O2 [-g] -mllvm -wasm-use-legacy-eh=false [-Wl,--strip-debug] -o <out>.wasm <c> ... -lsetjmp` | WASI `.wasm` (debug section stripped by default; `--debug-info` removes `-Wl,--strip-debug` and adds `-g`, see §4.3) |
| `native` + `--package app` / `dmg` | Same native compile/link, then bundle construction and signing; `dmg` also notarizes and creates the image | macOS `.app` / signed, notarized and stapled `.dmg` (§6.1) |
| `native` + `--package exe` | Same Windows native link, with the `llvm-rc`-generated `.res` added to objects | `.exe` with icon, VERSIONINFO and application manifest |
| `native` + `--package xcode-project` | generates `.xcodeproj` (§6.5), driven by Xcode/xcodebuild | macOS `.app` bundle (`Contents/MacOS/<bin>` + `Info.plist`) |
| `wasm` + `--package web` | `emcc` (Emscripten, requires `EMSDK_HOME`) compiles C/C++ sources + links the wasm Skia, `INVOKE_RUN=0` | `.wasm` + `.js` + `index.html` (browser HTML5 rendering, see [`html5-web.md`](html5-web.md)) |

> When link libraries/macros must differ per target (e.g. native links curl while wasm cannot), use the
> manifest's `targets` block (§4.1) — one manifest then covers several backends from the table above, with no
> need to maintain one manifest per target.

**A build that links `vendor/metal_glue.mm` also carries one extra link flag,
`-Wl,-exported_symbol,_sk_mtl_shared_queue`** (ELF spelling `-Wl,--export-dynamic`; Windows does not get it — a PE
exports through `dllexport`). It is not an optional
optimization: the Metal Stage3D backend adopts Skia's `MTLCommandQueue` **by name** at runtime
(`dlsym(RTLD_DEFAULT, "sk_mtl_shared_queue")`; one queue is what gives Metal's hazard tracking, otherwise the 2D
composite samples a half-written Stage3D pass), and a main executable's globals are **not** in the dynamic symbol
table by default ⇒ without the export the lookup always fails and silently falls back to a private queue. It is
gated to builds that actually link the Metal glue: every other artifact therefore stays byte-for-byte identical, and
a headless Stage3D build (no glue, hence no symbol to export) does not fail the link on a named-undefined symbol.
**darwin names only that one symbol instead of exporting every global**: the broad form works too but pushes
Skia/ICU globals into the export table (measured on `air-starling-demo`: 11,319,104 B → 12,202,688 B), while the
named export costs 8 KB. `--package xcode-project` puts the same flag on `OTHER_LDFLAGS`. Pin: `build/ExportDynamic`.

Platform coupling points are isolated in `runtime.ts`'s `RUNTIME_PREAMBLE`, using `#ifdef __wasi__`
conditional compilation. The only current platform difference is `as_now_ms()`:

- native: `gettimeofday`, millisecond precision
- WASI: `time(NULL)`, degraded to second precision (wasi-libc folds libm, so no separate `-lm` needed)

> If the local machine uses Apple clang (no `wasm32-wasip1` target) and WASI SDK is not installed, wasm can
> only `--dry` to verify the command; actual compilation requires installing the toolchain first (see §2).

## 6. Compile Backend vs Distribution Form

> This section answers: `--target native` already produces a bare executable, so how should `.app` /
> `.dmg` / Windows `.exe` / Xcode projects / Android projects be handled — by flattening them into more
> `--target` values, or by splitting them out? Conclusion: **split into two orthogonal dimensions**.
> `app`/`dmg`/`exe`, `xcode-project` and `web` are implemented; mobile project generators remain planned.

The current pipeline's mental model is "one AS → one readable C → one bare executable". Half of those
artifacts are "switching the compile backend"; the other half are "how to organize after compiling". These
should not be conflated in a single `--target`.

### 6.1 Two orthogonal dimensions

| Dimension | Argument | Governs | Underlying action |
|---|---|---|---|
| Compile backend | `--target` | Machine-code ABI: which clang triple, which sysroot/SDK | changes the `cc/clang` command |
| Distribution form | `--package` | How to organize after compiling (bundle, image, project file) | a **post-processing step** in the build layer |

**Dimension A: `--target` (compile backend)** keeps existing semantics, only extending values:

| Value | Meaning | Underlying |
|---|---|---|
| `native` (default) | host-system executable | existing `cc -O2 -lm -lz` |
| `wasm` | WASI `.wasm` | existing |
| `ios` (planned) | iOS / simulator | `clang --target=arm64-apple-ios / arm64-apple-ios-simulator` + iPhone SDK |
| `android` (planned) | Android | NDK clang `--target=aarch64-linux-android` + NDK sysroot |

**Dimension B: `--package` (distribution form)**:

| Value | Artifact | Description | Status |
|---|---|---|---|
| `raw` (default) | bare executable / bare `.wasm` | unchanged, zero behavior change (quick CLI verification, local debugging) | implemented |
| `app` | macOS `.app` | Compile directly into the bundle, inherit AIR metadata/icons and ad-hoc sign | **implemented (stage 306)** |
| `dmg` | signed, notarized and stapled `.app` + `.dmg` | Developer ID, Hardened Runtime, two notarization passes and final Gatekeeper checks | **implemented (stage 307)** |
| `exe` | Windows `.exe` | ICO, VERSIONINFO, DPI/long-path manifest and optional Authenticode | **implemented (stage 308)** |
| `xcode-project` | `.xcodeproj` | Generate a macOS application project for Xcode builds and breakpoint debugging | **implemented (macOS application, §6.5)** |
| `android-project` | Gradle + NDK project | generate `build.gradle` + `CMakeLists.txt` + JNI/native-activity bridge | planned |
| `web` | `.wasm` + `.js` + `index.html` | use emcc to produce a browser HTML5 rendering page (`target=wasm`, see §6.6 and [`html5-web.md`](html5-web.md)) | **implemented (§6.6)** |

**`app` / `dmg` / `exe` are the scripted release route**: they reuse the same `cc/clang` compile/link and then
call platform tools to produce final artifacts for CI and one-command packaging. See
[`release-packaging.md`](release-packaging.md) for commands, credentials and verification. **`xcode-project` is
the IDE route**, retained for development and breakpoints rather than release packaging; `web` directly produces
browser-loadable artifacts.

**`xcode-project` currently produces a macOS application**: `--package xcode-project` only supports
`--target native` for now (macOS application); the iOS/Android project generators are not yet implemented.
When it later grows to multiplatform, the platform range moves into the manifest's `deployment-targets`,
selected by Xcode's destination, and `--target` no longer pins the platform for the project — but it is still
macOS-only today (the SDL2/Skia static libraries only have macOS arm64 builds).

### 6.2 Why split this way

1. **`xcode-project` / `android-project` are "generate project files", not "one cc invocation"**. The compile
   backend still produces Mach-O / ELF; the project generator organizes the compile command + dependencies +
   resources into an `.xcodeproj` / Gradle skeleton. So they are an independent generation step in the build
   layer, rather than being stuffed into `cc/clang`'s compile arguments.
2. **Windows `raw` and `exe` share the same PE backend**. `raw` remains the original bare executable; choose
   `--package exe` when you need an icon, VERSIONINFO, a DPI/long-path application manifest or Authenticode.
   The resource compiler emits a `.res` for the existing link. Both forms retain the Windows rule that appends
   `.exe` to `-o app`.
3. **Project metadata goes into the manifest, not flattened into CLI flags**. The generator needs a lot of
   metadata: bundle id, icon, signing identity, min SDK, permissions, resource directory… these are **not
   arguments, they are project configuration**. The project already has a manifest mechanism analogous to
   TypePHP's `project.yml` (see §4), which should be extended to carry these fields rather than flattening
   them into a pile of CLI flags.

### 6.3 Recommended CLI form

```bash
# unchanged behavior
as-aot examples/hello.as --run

# macOS development .app (direct packaging + ad-hoc signing)
as-aot --air-app app.xml --package app -o build/Main

# macOS Developer ID + notarized DMG (credentials in release-packaging.md)
as-aot --air-app app.xml --package dmg -o build/Main

# Windows resources and optional Authenticode (Windows host)
as-aot --air-app app.xml --cc clang --package exe -o build/Main

# macOS IDE project (generate .xcodeproj for Xcode debugging)
as-aot src/Main.as --target native --package xcode-project --manifest macos.json

# iOS project (switch backend + generate project, complex metadata via manifest; planned)
as-aot src/Main.as --target ios     --package xcode-project --manifest ios.json

# Android project (planned)
as-aot src/Main.as --target android --package android-project --manifest android.json
```

### 6.4 manifest extension fields (partially implemented)

Complex project metadata is added to the §4 build manifest (kebab-case, path-type fields resolve relative to
the manifest directory). Scripted releases and Xcode projects share these fields; `--air-app` supplies descriptor
defaults and explicit manifest values win:

| Field | Description | Status |
|---|---|---|
| `bundle-id` | app identifier (fills `CFBundleIdentifier`, default `com.example.<product>`) | ✅ implemented |
| `display-name` | display name (fills `CFBundleName`, default product name) | ✅ implemented |
| `icon` | `.icns` path (copied into `Resources` + fills `CFBundleIconFile`) | ✅ implemented |
| `deployment-target` | macOS minimum version (fills `MACOSX_DEPLOYMENT_TARGET`, default `12.0`) | ✅ implemented |
| `permissions` | Android `AndroidManifest.xml` permissions / iOS `Info.plist` usage descriptions | planned |
| `resources` | extra files to copy into the bundle / project resource directory | planned |
| `ndk-abi` | Android target ABI list (e.g. `arm64-v8a`) | planned |
| `air-icons` | AIR PNG set converted to `.icns` / ICO during packaging | ✅ implemented |
| `company-name` / `legal-copyright` | Windows VERSIONINFO company and copyright (inherited from AIR `<publisher>` / `<copyright>`) | ✅ implemented |
| `windows-subsystem` | Windows PE subsystem (`windows` = a packaged build opens no console window; inferred from `package: "exe"` / `--air-app` when absent) | ✅ implemented |
| `trace` | Whether a release artifact carries `trace()` (`off` by default for `exe`/`app`/`dmg`; a runtime `ASC_TRACE` gate sits on top) | ✅ implemented |
| `version` / `build-version` | Release version and macOS build version | ✅ implemented |
| `signing-identity` | DMG Developer ID / exe Authenticode certificate | ✅ implemented |
| `notary-profile` / `entitlements` | Apple notary Keychain profile / signing entitlements | ✅ implemented |
| `timestamp-server` | Authenticode timestamp service | ✅ implemented |

`xcode-project` continues to consume its IDE metadata subset; formal signing, notarization and DMG creation use
`--package dmg`.

### 6.5 `xcode-project` (implemented, macOS application)

`--target native --package xcode-project` organizes the generated **readable C** plus the manifest's extra
sources, include paths, link libs, frameworks and defines into a macOS **application** `.xcodeproj` (the
artifact is an `.app` bundle) for an IDE developer to open, build, and debug — a "generate project" step, not
a single `cc` invocation:

```bash
as-aot src/Main.as --target native --package xcode-project -o build/Main
# generates build/Main.xcodeproj + build/Main/Info.plist + a shared scheme

open build/Main.xcodeproj                          # open the project
# or build from the command line (no need to open Xcode)
xcodebuild -project build/Main.xcodeproj -scheme Main -configuration Debug build
# the artifact is build/…/Debug/Main.app (Contents/MacOS/Main + Contents/Info.plist + resources)
open build/…/Debug/Main.app                        # double-click / command-line launch
```

Upgrading from "command-line tool" to "application" turns the artifact from a bare Mach-O into a real macOS
App with bundle identity, Dock icon, menu bar, and sign-for-distribution capability. The generated AS3 C is
still `int main(void)` — the SDL2 event loop (`ASC_USE_WINDOW=1`) runs from `main`, and the bundle +
`Info.plist` only add an app identity, with runtime behavior identical to raw.

Implementation notes (`src/xcode-project.ts`):

- **Target type**: `com.apple.product-type.application` (`wrapper.application`), `buildPhases` includes
  Sources + Frameworks + **Resources**; artifact `Contents/MacOS/<bin>` + `Contents/Info.plist`.
- **`Info.plist` generation**: writes `<outDir>/<product>/Info.plist`; `CFBundleIdentifier`/
  `CFBundleExecutable`/`LSMinimumSystemVersion` are injected via `$(PRODUCT_BUNDLE_IDENTIFIER)`/
  `$(EXECUTABLE_NAME)`/`$(MACOSX_DEPLOYMENT_TARGET)` to stay in sync with build settings; `CFBundleName` is
  filled with `display-name` (default product name); `CFBundleIconFile` is only written when the manifest
  provides `icon`.
- **App metadata from the manifest** (§6.4): `bundle-id`/`display-name`/`icon`/`deployment-target` fall into
  `PRODUCT_BUNDLE_IDENTIFIER`/`CFBundleName`/Resources phase + `CFBundleIconFile`/`MACOSX_DEPLOYMENT_TARGET`;
  `icon` (absolute-path file ref) is added to the Resources phase and copied into `Contents/Resources/` at
  build time.
- **Ad-hoc signing**: `CODE_SIGN_STYLE = Manual` + `CODE_SIGN_IDENTITY = "-"`, so `xcodebuild` produces a
  runnable `.app` with no provisioning profile or Apple ID (ad-hoc). Formal Developer ID signing, notarization
  and DMG creation use `--package dmg`, leaving this IDE path unchanged.
- **Compile config mirrors the raw link**: `OTHER_LDFLAGS` always contains `-lm -lz` plus the platform's
  own native lib (macOS's `platformLinkLibs()` `-liconv`; without it any app whose charset path survives
  `-O2` fails with `Undefined symbol: _iconv`), then the manifest's `link-libs`/`objects`/`frameworks` and
  `platformFrameworks`; the compile-side flags (`perfFlags`/`fpFlags`/`debugInfoFlags`) land on **both**
  `OTHER_CFLAGS` and `OTHER_LDFLAGS`, matching the raw build's single command that both compiles and links.
  `-ffp-contract=off` in particular is a **semantic** flag, not a perf knob: AS3 arithmetic is one IEEE
  rounding per operation, and clang's default contraction changes observable results (AIR's
  `SoundTransform.pan` computes `1 - ltl*ltl` and gives `0.2604000000000001` uncontracted vs `0.2604`
  contracted). `HEADER_SEARCH_PATHS`/`LIBRARY_SEARCH_PATHS` mirror `include-paths`/`link-paths`;
  `GCC_PREPROCESSOR_DEFINITIONS` mirrors `effectiveDefines` (including the `--features` macros, e.g.
  `svg`→`ASC_USE_SVG=1`, rather than dropping them silently); `GCC_OPTIMIZATION_LEVEL` is mapped from
  `--opt`'s `-O{0,1,2,3,s}`. Path-type fields are written as absolute paths so Xcode resolves them from any
  working directory.
- **Disable `-fmodules` (critical)**: the generated C uses bare type names (`Point`/`Rectangle`…) that collide
  with macOS SDK types (e.g. `MacTypes.h`'s `Point`). Raw `cc` is fine because `-fmodules` is off by default;
  Xcode enables it by default and would let the SDK's `Point` shadow the generated struct, causing
  `no member named 'x' in 'struct Point'`. So the project explicitly sets `CLANG_ENABLE_MODULES = NO` to
  guarantee semantics identical to the command-line build.
- **C/C++ layering**: the generated `.c` stays C99 (`GCC_C_LANGUAGE_STANDARD = c99`); C++ glue layers
  (`skia_glue.cc` etc.) use C++17 (`CLANG_CXX_LANGUAGE_STANDARD = "c++17"` + `CLANG_CXX_LIBRARY = "libc++"`),
  with the compiler dispatched by file extension.
- **Shared scheme**: generates `xcshareddata/xcschemes/<NAME>.xcscheme` (`BuildableName = <NAME>.app`) so
  `xcodebuild -scheme NAME` resolves without opening Xcode.

#### 6.5.1 Smart merge (preserving Xcode hand edits)

The generator does **not** overwrite an existing `.xcodeproj` by default. IDE developers hand-edit build
settings, schemes, and add files/resources inside Xcode; regenerating the whole project on every recompile
would clobber those edits. So the generator performs an **object-level smart merge**:

- **First run** (project absent): fully generate `.xcodeproj` + `Info.plist` + a shared scheme, and record the
  managed source set (the generated `.c` + manifest `sources`) into a `.as3aot-managed.json` sidecar inside
  the project.
- **Later runs** (project present): parse the existing `project.pbxproj` (`src/pbxproj.ts`) and **only add/remove
  the source files we manage** (diffing the sidecar's old set against the new set). Every other object — the
  developer's hand-edited build settings, schemes, self-added files/resources — is preserved as-is.
  - Source list unchanged → no file write; prints `unchanged; hand edits preserved`.
  - Source list changed (added/removed `.c` or manifest `sources`) → updated in place; prints
    `source list updated; hand edits preserved`.
- **Identification is by absolute path**: only `sourceTree = "<absolute>"` file refs are managed; user-added
  relative-path files are left alone. Xcode's `/* comments */` are dropped by the parser (pure readability
  hints, no semantic weight) and regenerated on Xcode's next save.
- The extra `.as3aot-managed.json` (recording the managed source set) is ignored by Xcode and does not affect
  the build. It is **generated output** (written on every create/merge) and is **not tracked in the repo**;
  when it is absent (a fresh clone, or a hand-made project), the merge only **adds** managed sources and
  **never removes** any existing source.

To force a full regeneration, delete the `.xcodeproj` and re-run.

### 6.6 `web` (implemented, browser HTML5 rendering)

`--target wasm --package web` compiles the generated **readable C** + C++ glue layer with Emscripten `emcc`
into browser artifacts (`.wasm` + `.js` + `index.html`), running Skia CPU rasterization + the event loop
inside `<canvas>`:

```bash
export EMSDK_HOME=/path/to/emsdk   # emcc is at $EMSDK_HOME/upstream/emscripten/emcc

as-aot examples/web/hello-web.as \
  --manifest examples/web/hello-web.build.json
# artifacts: hello-web.html + hello-web.js + hello-web.wasm
```

Browsers cannot `file://`-load wasm directly; serve over HTTP (`python3 -m http.server`) and open the `.html`.

Differences from a native manifest (§4):

- **`package = "web"`** with `target = "wasm"` (`web` hard-requires wasm).
- **`font-urls`**: font byte-stream URL list, written into `index.html`'s bootstrap script, `fetch`-loaded and
  injected into Skia at runtime (the wasm sandbox has no system fonts; see [`html5-web.md`](html5-web.md) §4).
- **No `zlib`**: web linking uses `-s USE_ZLIB=1` (Emscripten provides zlib headers and symbols); an explicit
  `-l zlib` may conflict.

Implementation notes (`src/build.ts` `buildWebCompileSteps()` + `src/index.ts` `writeWebIndex()`):

- **emcc location**: `EMSDK_HOME` points at the emsdk root, emcc is its `upstream/emscripten/emcc`.
- **C/C++ split**: the generated `.c` goes through the C path; `skia_glue.cc`/`web_glue.cc` use `-std=c++17`.
- **`SK_TRIVIAL_ABI` matching**: the wasm `libskia.a` is built with `is_trivial_abi=true`, so the C++ glue
  must carry `-D SK_TRIVIAL_ABI=[[clang::trivial_abi]]` (added automatically by `build.ts`); otherwise a
  runtime `unreachable` crash occurs.
- **`EXPORTED_FUNCTIONS`**: explicitly exports `_main`/`_malloc`/`_free`/`_sk_fontmgr_register_data` (the font
  injection bootstrap depends on them; omitting them fails font injection or leaves main unstarted).
- **`INVOKE_RUN=0`**: JS calls `Module._main()` only after font injection completes.
- **The canvas follows the page size**: the emitted page marks its canvas with `data-asc-fill`, and
  `web_glue.cc` then subscribes to `emscripten_set_resize_callback`, mirroring the canvas' CSS box into the
  stage (rebuild the drawable, update `stageWidth`/`Height`, dispatch `Event.RESIZE`). An embedding page that
  wants AIR's fixed `<width>/<height>` box just drops the attribute. Why it is opt-in per page, plus the four
  implementation rules, are in [`html5-web.md`](html5-web.md) §3.7.

Full architecture, font-injection flow, and known limitations are in [`html5-web.md`](html5-web.md).

## 7. Windowing (SDL2 backend)

Under `--target native` there are three build forms, jointly determined by **source + build manifest** (the
GUI switch is not in `--target`, but in `Stage.showWindow(...)` in source and the `ASC_USE_WINDOW=1` macro in
the manifest):

| Form | Compile command | Key `defines` | Key `sources` / `-l` |
|---|---|---|---|
| Pure command-line (no graphics) | `as-aot examples/hello.as --run` | none | none (default `cc -O2 -lm`) |
| Offscreen rendering (Skia outputs PNG, no window) | `as-aot app.as --manifest examples/skia-link.build.example.json` | `ASC_USE_SKIA=1` | `skia_glue.cc` + `-l skia ...` |
| GUI window (SDL2 blit + event loop) | `as-aot examples/window_click.as --manifest examples/window_click.build.example.json` | `ASC_USE_SKIA=1` + `ASC_USE_WINDOW=1` | `skia_glue.cc` + `window_glue.cc` + `-l SDL2 -l objc` |

Core mechanism: `ASC_USE_WINDOW=1` decides whether `Stage.showWindow(...)` actually pops a window and enters
the event loop, or degrades to a no-op (see the conditional compilation in `runtime.ts` below). So the same
`.as` can switch between "offscreen PNG" and "GUI window" simply by changing the manifest, without modifying
source.

> **The offscreen row links Skia only**: no `window_glue.cc` in `sources`, no `SDL2` in `link-libs`, and no
> SDL2 include/library path (with `ASC_USE_WINDOW` undefined, `Stage.showWindow()` degrades to a no-op).
> Both documented manifests are backed by `build/DocumentedLinkSets` in `test/unit/build.ts`, which compiles
> the generated C once using the manifest's **own `defines`**: if a combination the docs advertise stops
> compiling, the suite goes red (which is exactly what happened on 2026-10-06, when the offscreen row lacked
> `AS_CURSOR_*` and failed silently — now fixed by defining those kinds once, outside every backend branch).

> **The two GPU macros must not be mixed up** (mixing them misjudges `Context3D.driverInfo`'s backend):
>
> | Macro | Meaning | Defined by |
> |---|---|---|
> | `ASC_RENDER_METAL` | **window compositing** goes through Metal: `metal_glue.mm`'s `CAMetalLayer` + Ganesh, compositing the whole frame on the GPU (for 2D on-screen). **One state per window** (slotted by window id, sharing only device/queue/context); both the main window and a runtime `NativeWindow` use it (the latter unless `renderMode="cpu"`) | `air-app.ts` adds it under `<renderMode>direct/gpu` + a visible window |
> | `ASC_RENDER_WINGPU` | **window compositing on Windows**, a **backend-neutral** switch: it only says “this window runs on the GPU”, not which one. `window_glue.cc` calls `sk_attach_gpu()` because of it, and that function dispatches to `d3d_glue.cc` (`ASC_RENDER_D3D`) or `gl_glue.cc` (`ASC_RENDER_GL`) | `air-app.ts` adds it under the same conditions, on a Windows host |
> | `ASC_RENDER_STAGE3D` | **Stage3D's `Context3D` connected to the real GPU**: links `stage3d_glue.mm`, and the `as_s3d_*` wrappers change from no-ops to real Metal calls | the build manifest (`air-app.ts` adds it when `usesStage3D`) |
>
> The two are **mutually independent**: defining only the former leaves `Context3D` a pure C state machine
> (`driverInfo` returns `"Software (state machine)"`); defining only the latter leaves the window on CPU
> raster (e.g. `examples/stage82.build.json`). A project that is both a GPU window and uses Stage3D (Starling,
> shmup) needs both.

> **Which backend Windows uses is decided by `--gpu-backend`** (§3.4.6): `ASC_RENDER_D3D` and `ASC_RENDER_GL` are
> **mutually exclusive**, and both present is a **build-time** error (`one binary links one window GPU backend`) —
> rather than letting the linker or preprocessor pick one for you. With no `ASC_RENDER_WINGPU` neither is added and
> the window goes back to CPU raster (exactly as before stage one-hundred-twenty-six).

**Frame-rate diagnostic knobs** (appended with `-D`, not compiled into the artifact by default):

| Knob | Target | Form | Description |
|---|---|---|---|
| `ASC_FRAME_STATS` | native | runtime env (`getenv`) | every 512 frames prints frame-time `p50/p95/p99/max` + GC share + RSS/segment count + cumulative `presentskip`/four `keychg` counters (see [`gc.md`](gc.md)) |
| `ASC_NO_PRESENT_SKIP` | native window | runtime env | `1` disables static-window raster/Present skipping for a same-binary A/B; it does not change the logic frame rate |
| `ASC_AUTO_BAKE_MAX_PIXELS` | native renderer | runtime env | overrides the automatic cache's default 1,000,000-pixel cap; `0` restores unlimited size. Internal automatic caches only; explicit `cacheAsBitmap` is not capped |
| `ASC_FRAME_STATS` | **web** | **compile-time define** (`-D ASC_FRAME_STATS=1`) | browsers have no env; every second it posts `frames`/`loopcalls`/`skips`/`renderMs`/`rafPeriodMs`/`skip` to `window.__ascFrameStats` (see [`html5-web.md`](html5-web.md) §3.2) |

On the web side, the difference between `loopcalls` and `frames` directly distinguishes "rAF itself is slow
(refresh-rate ceiling)" from "a cadence defect": the latter is the root cause of only reaching 66 fps on a
120 Hz screen (a timestamp-deadline cadence dropping/gaining alternately under rAF jitter, halving the rate),
now fixed as a whole-tick cadence ([`html5-web.md`](html5-web.md) §3.2).

`--target native` by default produces a **command-line executable** (offscreen CPU raster → PNG, then exit).
To pop a real native window on macOS and enter the event loop, use `Stage.showWindow(width, height, title)`;
it blits the offscreen Skia surface's pixels to an SDL2 window via `vendor/window_glue.cc` (the event loop
handles `SDL_QUIT`/redraw, and forwards mouse input via function-pointer callbacks back to the AS3 event
system, supporting click interaction and post-event re-rendering).

**Environment requirement**: SDL2 must be **arm64** (matching the arm64 Skia static library). If the local
machine already has x86_64 `brew install sdl2` (Intel Homebrew, installed at `/usr/local`), linking directly
will report `file built for macOS-x86_64`; reinstall with arm64 Homebrew (`/opt/homebrew`), or, as this project
does, **compile an arm64 static library from source** into `vendor/sdl2/{include,lib}/macos-arm64/`,
`configure --host=arm64-apple-darwin --disable-shared`).

Compile (equivalent to the build manifest below):

```bash
as-aot examples/window.as --manifest examples/window.build.example.json
```

The build manifest [`examples/window.build.example.json`](../../examples/window.build.example.json)
additionally declares, on top of Skia:

- `sources` adds `../vendor/window_glue.cc` (SDL2 window + blit + event loop);
- `include-paths` adds `../vendor/sdl2/include/macos-arm64`, `link-paths` adds `../vendor/sdl2/lib/macos-arm64`;
- `link-libs` adds `SDL2`, `objc` (SDL2 static linking needs the Objective-C runtime);
- `frameworks` adds `CoreVideo`/`Cocoa`/`Carbon`/`IOKit`/`Metal`/`QuartzCore` (SDL2's macOS video/Metal
  rendering backend dependencies);
- `defines` adds `ASC_USE_WINDOW=1` (`ASC_USE_SKIA=1` still required); Retina hi-DPI additionally adds
  `ASC_DISPLAY_HIGH=1`.

Retina hi-DPI rendering (`ASC_DISPLAY_HIGH=1`):

- SDL2 by default does not give the window a native-resolution drawable (drawable == logical size), so Skia
  frames drawn at logical points get stretched 2x by the macOS compositor → blurry text. This is exactly AIR's
  `standard` behavior; `high` requires actively enabling `ALLOW_HIGHDPI`.
- `window_glue.cc`'s `sk_window_probe_scale(w, h, highdpi, &pw, &ph)` first opens a hidden +
  `ALLOW_HIGHDPI` window and reads the physical pixel size and scale via `SDL_GL_GetDrawableSize` — because
  the Skia surface must be created with physical pixels **before** the window exists. Both `Stage.render` and
  `Stage.showWindow` get the scale via `as_window_device_scale()`, and draw in logical coordinates after
  `scale(scale, scale)` on the canvas, so the coordinate system in AS3 code is unchanged.
- `Stage.contentsScaleFactor` returns the measured scale (2.0 on Retina, 1.0 under `standard`). Note it is
  only written during `render`/`showWindow`; the document class reads the initial `1.0` during construction.
- `Stage.nativeWindow` is **already non-`null`** during the document class's construction (aligned with AIR's
  "the OS window exists before the document class"): our window would only be created at `showWindow`, so
  `Stage_get_nativeWindow` **lazily binds** `ASC_wins[0]` while the root `Stage` has no window slot yet
  (`ASC_win_claim_main` correspondingly became a non-destructive claim), after which `showWindow` claims the
  same slot without losing the binding; a read of `nativeWindow` during construction is a real wrapper
  (`nativeWindow === nativeWindow` is identity), and writes (`bounds`/`title`) on an OS window that does not
  exist yet are a safe no-op in the glue layer.
- Verification: `screencapture -x -o -l<windowid> out.png` then check the size; a 2x window should be twice
  the logical size (e.g. a 1000×712 window → 2000×1424 image).

Key implementation points:

- `vendor/skia_glue.cc` exposes `sk_surface_peek_pixels` (the pixel buffer of a CPU raster surface);
  `window_glue.cc` wraps that buffer directly with `SDL_CreateRGBSurfaceFrom` (zero-copy), and blits via
  `SDL_Texture` + `SDL_RenderCopy`.
- Skia's `kN32` premul in little-endian macOS memory order is R,G,B,A (each uint32 pixel reads as
  0xAABBGGRR), so the SDL channel masks are `R=0x000000FF`/`G=0x0000FF00`/`B=0x00FF0000`/`A=0xFF000000`
  (R/B reversed); using 0xAARRGGBB order would swap red and blue.
- `window_glue.cc`'s top has `#define SDL_MAIN_HANDLED` to prevent SDL from redefining the generated
  `int main(void)` as `SDL_main`.
- When `ASC_USE_WINDOW` is not defined, `Stage.showWindow` degrades to a no-op (pure-C builds still compile
  and run; see `as_skia_surface_show_window` conditional compilation in `runtime.ts`).
- **Mouse event bridging**: `sk_window_show` adds two function-pointer parameters `on_mouse`/`on_redraw` (the
  glue layer is compiled as C++ and doesn't know the generated C function names, so callbacks decouple them).
  Left-button `mouseDown`/`mouseUp`/`click` are forwarded via `on_mouse` (window-relative coordinates + event
  type string); `ASC_window_on_mouse` emitted by `emit.ts` routes to `Stage_dispatchMouse` (hit testing +
  bubbling); after each event `on_redraw` (`ASC_window_on_redraw`) re-rasterizes the display tree and rebuilds
  the SDL texture for blitting, so listener-driven color changes reflect immediately in the window. See
  `examples/window_click.as`.
- **Window resize control (stage forty-five)**: `present_frame` uses an explicit `SDL_Rect dst={0,0,w,h}`
  rather than `dst=NULL` — the latter stretches the texture to fill the render target, so after a window
  resize the target size changes while the surface doesn't, distorting content non-uniformly. The event loop
  handles `SDL_WINDOWEVENT_SIZE_CHANGED`, re-queries logical/physical sizes, then calls the `on_resize`
  callback, and the AS3 side rebuilds the physical-pixel surface and re-renders (surface ownership is on the
  AS3 side, and the callback returns the new pointer). `scaleMode`/`align` are implemented as real canvas
  transforms (`noScale` fixes content, `showAll`/`noBorder` scale uniformly, `exactFit` scales non-uniformly;
  align's eight values allocate leftover space); under `noScale`, `stageWidth/Height` track the real window
  size and dispatch `Event.RESIZE`. Mouse/wheel coordinates need the inverse transform `(x-ox)/cx` to hit
  correctly after scaling/offsetting. **The design size content scales against (`design_w/h`, stage 461)**:
  the initial window takes the descriptor size, but a secondary `NativeWindow` is always **AIR's fixed 72×72**
  (the Adobe dev guide's "72:1" relationship: a 10×10 rect draws at 10×10 in a 72×72 window and scales to
  20×20 in a 144×144 one; independent of the creation size and the SWF metadata, adl `temp/nwsize` measured);
  `showAll`/`noBorder`/`exactFit` scale against it, `noScale` does not scale but still positions by align.
  **The default `align=""` (empty, used by secondary windows) CENTERS the content**; an explicit `StageAlign`
  eight-value pins from the top-left baseline (`TL`→0,0; the initial window uses `TL`, unaffected). All four
  scaleModes' rendered geometry matches adl pixel-for-pixel (`temp/nwsize` red/green marker bbox).
- **Mouse wheel (stage forty-five)**: `SDL_MOUSEWHEEL` is forwarded via `on_wheel` (`SDL_GetMouseState`
  fetches coordinates, because wheel events carry no position); `ASC_window_on_wheel` routes to
  `Stage_dispatchWheel`: when a TextField is hit, it auto-scrolls (measured in adl: 1 delta = 1 line,
  `scrollV -= delta`, clamped to `[1,maxScrollV]`), then dispatches a bubbling `MouseEvent.MOUSE_WHEEL`. See
  `examples/wheel.as` (pure-C regression, driven directly by `stage.dispatchWheel(...)`).

> The windowed artifact in `raw` form is still a Mach-O executable (runnable from the command line and pops a
> window); for a "double-click-to-run" macOS `.app` (`MyApp.app/Contents/MacOS/...` + `Info.plist`), use
> `--package app` directly, or `--package xcode-project` when Xcode breakpoint debugging is needed (§6.5).

## 8. Related Documents

- [`README.md`](../../README.md) — project overview, supported language subset, type mapping
- [`TODO.md`](../../TODO.md) — staged roadmap (stage twenty-nine is "build manifest + multi-target backend")
- [`as3-semantics.md`](as3-semantics.md) — AS3 semantic-fidelity red lines and specification sources
- [`html5-web.md`](html5-web.md) — browser rendering target (`--target wasm --package web`) implementation and usage
- [`win32.md`](win32.md) — Windows native backend (`<architecture>` bit width, `vendor/provision/windows.ps1`, Skia D3D12 direct GPU, first-run checklist)
- [`skia.md`](skia.md) — rendering backend (Skia rasterization + wasm font injection)
- `AGENTS.md` — development conventions (§2.9 build & link); kept with the project's developer documentation, not inside this repo