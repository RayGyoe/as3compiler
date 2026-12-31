# `--air-app`, reachability and manifests

Two build modes exist and they have different entry semantics. Do not mix their assumptions.

## 1. Plain builds vs `--air-app`

| | Plain build | `--air-app` build |
|---|---|---|
| Command | `node src/index.ts util.as main.as -o /abs/temp/app --run` (from compiler root) | `node src/index.ts --air-app app.xml --main-class pkg.Main -o /abs/temp/App` |
| Sources compiled | **Exactly** the `.as` files listed on the CLI, merged into ONE script AST (`program.body.push(...)`). No directory scan, no class-path search. | Bootstrap generated from `app.xml` + main class, plus source files chosen by reachability from `src/` and `--as-class-path` roots (skips `com/org/net` under `src/` unless `--include-third-party`). |
| Entry point | **Top-level statements** of the merged script run inside C `main()`. A top-level `function main()` is renamed to `asc_user_main` and **not called** as entry. | Generated bootstrap instantiates `--main-class` (document class). Constructor runs; `stage` may still be null until `Event.ADDED_TO_STAGE`. |
| Imports | Package classes need `import pkg.Cls;`. Package-level functions need `import pkg.fnName;` (verified: `package util { public function twice... }` + `import util.twice;` works). Default-package classes need no import. | Same. Also named ONLY by `getDefinitionByName("...")` strings? Needs `--extra-roots` (see §3). |
| `--as-class-path` | **Rejected** with an explicit error. | Allowed, repeatable. Adds source roots and `--air-app` closure candidates. |
| Build outputs | `<-o>.c` is written beside `<-o>` (and kept after compile); binary at `<-o>`. Point `-o` into `temp/` so source dirs stay clean. | Also regenerates `<filename>.build.json` **next to `app.xml`** on every run (see §2), plus binary/C at `<-o>`. |

Rules for `--air-app` source collection:
- `--main-class pkg.Main` should **always be explicit**. Automatic inference (only when flag omitted) looks for `basename === 'Main.as'` across `src/` and all `--as-class-path` roots and fails unless there is **exactly 1** — then derives package from `package ...` header. `AppMain.as` gives `found 0 Main.as`.
- `--as-class-path <dir>` paths are resolved **relative to current working directory** (so run from compiler root with an absolute path, or a path relative to it). Declaring the same class under two roots is a hard error (never last-wins).
- `walk` uses `readdirSync(..., { withFileTypes: true })` and `e.isDirectory()`: **symlinked package subdirectories are skipped** (their children are never walked). A symlink passed **itself** as `--as-class-path` works because the walk root is opened directly. Do not `ln -s kit/asaot src/asaot` — pass `--as-class-path /abs/kit` instead.
- `--all-sources` skips closure pruning and compiles every `.as` under `src/` (+ `--as-class-path`). Escape hatch only: unreachable classes with broken `[Embed]` or unsupported syntax then fail your build. Prefer fixing `--extra-roots`.

## 2. `<filename>.build.json` is REGENERATED on every `--air-app` run

`prepareAirApp` writes `<dirname(app.xml)>/<filename from app.xml>.build.json` in full each run, then `src/index.ts` loads THAT freshly written file and applies `--manifest` (if any) and CLI overrides on top.

**Carried over from the previous generated file (only these two):**
- `features` (`--features none` clears and persists the empty set; passing `--features a,b` replaces it)
- `gpu-backend` (`--gpu-backend auto` clears)

**Everything else hand-edited in `<Main>.build.json` is wiped before it is read** — including `extra-roots`, `link-libs`, `sources`, `defines`, `c-flags`. Every run writes a dim stderr note (never on stdout):

```
note: AotWin.build.json is regenerated on each --air-app build (carried over: features, gpu-backend; pass --extra-roots / --as-class-path / -D / --cflag via CLI or a separate --manifest overlay)
```

Three supported ways to supply custom flags, in order of convenience:
1. **CLI flags on every run**: `--extra-roots pkg.A,pkg.B` (repeatable or comma-separated), `--as-class-path /abs/dir` (repeatable), `-D MACRO=1`, `--cflag -f...`, `-l lib`, `-I dir`, `-L dir`, `--features svg` (persisted). Note: CLI `--extra-roots` affects the reachability closure directly; `airManifest` does not write `extra-roots` back into `<Main>.build.json`, so do not expect to see it there.
2. **Separate hand-written overlay manifest** (`overlay.json` beside your project, passed via `--manifest /abs/overlay.json`): applied AFTER the generated manifest (`src/index.ts` merges it after `loadManifest(air.manifestPath)`). Verified working with `"extra-roots"` on `--air-app`. Top-level allowed keys include:
   - `extra-roots`: `["pkg.LazyPlugin"]` (string[] — FQNs, top level only)
   - `sources` (C/C++ source files), `objects`, `include-paths`, `link-paths`, `link-libs`, `defines`, `c-flags` (array of strings — note manifest key is `c-flags`, CLI flag is `--cflag`), `frameworks`, `features`, `swc-paths`, `ane-paths`, `opt`, `video`, `gpu-backend` (note: `gpu-backend` non-`auto` must match generated defines, so prefer CLI `--gpu-backend`).
   - Unknown keys are **rejected loudly** (typo guard) — do not invent keys. See `ManifestFields` in `src/build.ts` or `docs/en/compile.md` §4.
3. **Plain build with `--manifest`**: on plain builds `--manifest file.json` supplies the base config (`manifest first, CLI overrides win`), then CLI flags override it.

## 3. Reachability and `--extra-roots` (measured)

Default `--air-app` computes `computeReachable(parsedFiles, mainClass, [...swcBaseRoots, ...cfg.extraRoots])` and only passes `keptFiles` to `collectEmbeds` and codegen (`src/index.ts`).

Measured on stage 514 (`pkg.Main` referencing a `LazyPlugin` ONLY via `getDefinitionByName("pkg.LazyPlugin")`):
- Without `--extra-roots`: **build succeeds**; running the binary exits 1 with `Uncaught exception: Error #1065: Variable LazyPlugin is not defined.`
- With CLI `--extra-roots pkg.LazyPlugin` OR a separate `--manifest overlay.json` containing `{"extra-roots": ["pkg.LazyPlugin"]}`: runs and instantiates the class (`LAZY=lazy-ok`).
- Hand-editing `"extra-roots"` into `<Main>.build.json`: wiped on the next run before it is read.

Use `--extra-roots` for reflection-only classes, renderers registered by string name, and plugin registries. Do NOT statically `import` a class you intend to keep optional solely by string name (a static reference makes it reachable anyway and pulls its link requirements in).

## 4. `app.xml` fields that matter to AOT builds

- `<filename>AotWin</filename>`: names `<filename>.build.json`, packaging identity and default output name.
- `<content>AotWin.swf</content>`: SWF path embedded as `ASC_SWF_PATH` (SharedObject path) and resolved by `adl` **relative to the descriptor's directory**. When running AIR `adl` against a build in `temp/`, **copy `app.xml` into that same temp directory** and put the `.swf` beside it (see `templates/air-window/build.sh air`).
- `<visible>true</visible>`: `false` builds offscreen (good for headless CI smoke; note some GPU/backend checks require `visible` + `renderMode`).
- `<renderMode>cpu</renderMode>` (or omit → `auto`): Skia CPU-composited window on desktop, simplest and most portable. `direct`/`gpu` maps to `ASC_RENDER_GPU=1` (Metal on macOS, D3D12/GL on Windows). `<renderMode>` has no bearing on AOT class semantics.
- `<extensions>`: requires `--extdir` (or default `ext-aot`, `lib`, `ext-folder` under app dir) — see `docs/en/ane.md`.
- `<id>`: application id (`ASC_APP_ID`) → `File.applicationStorageDirectory` location (AIR and AOT resolve the same per-app id path).

## 5. AIR oracle: `mxmlc` + `adl` (not AOT)

Use AIR `adl` to check what standard AIR does — never claim AIR behavior from memory. Rules:
- Cap `adl` wall time at **≤10s** (Linux `timeout -k 2 8 ...`; macOS has no GNU `timeout` — run `... & p=$!; sleep 8; kill -9 $p` or Node `spawnSync` with `timeout`). Persistent window apps get killed at the cap — judge by **captured logs**, not exit code.
- **macOS `adl` swallows `trace()`**: call `System.output("BOOT OK\n")` (verified to appear on captured adl stdout AND native AOT stdout), or write an explicit absolute/`applicationStorageDirectory` path via `FileStream`. For portable smoke checks prefer `System.output` on captured stdout (verified working on both AOT and adl).
- Keep code passed to `mxmlc` free of AOT-only syntax (`Function(x)` is invalid in AIR too; trailing comma in calls passes AOT but fails `mxmlc`; private AOT hooks like `Stage.dispatchMouse` or `new Stage()` are NOT AIR-clean).

Verified commands for `templates/air-window`:

```bash
export AIRSDK_HOME=/path/to/AIRSDK_51.4.1
./templates/air-window/build.sh air
# produces as3compiler/temp/templates/air-window/air/{app.xml,AotWin.swf}
(cd temp/templates/air-window/air; "$AIRSDK_HOME/bin/adl" app.xml > adl.log 2>&1 & p=$!; sleep 8; kill -9 $p 2>/dev/null; wait $p 2>/dev/null; cat adl.log)
grep 'BOOT OK' temp/templates/air-window/air/adl.log   # found on stdout capture
```

`build.sh air` itself invokes `mxmlc` as:

```bash
"$SDK/bin/mxmlc" \
  -external-library-path+="$SDK/frameworks/libs/air/airglobal.swc" \
  -source-path+="$DIR/src" \
  -output="$OUT/AotWin.swf" \
  "$DIR/src/pkg/Main.as"
```
