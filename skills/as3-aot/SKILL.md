---
name: as3-aot
description: Write/compile AS3 with as-aot - as-aot, node src/index.ts, --air-app, manifest, --features, Codegen error, Parse error, undefined method.
---

# as3-aot

AS3 subset -> readable C -> native / wasm / iOS. **Not JS/TS, not full AIR.** For `asaot.ui` or `asaot.three` also load `../asaotui/skills/asaotui/SKILL.md` or `../asaot3d/skills/asaot3d/SKILL.md`.

## 1. Read once vs search-only

- **Read once**: this file, one `templates/` dir, only needed `references/*.md`.
- **Search-only, never whole-read**: `README.md` (~205 KB), `README-CN.md` (~203 KB), `TODO.md` (~3.18 MB milestone logs; top version stale). Grep `^#` or a flag/API, read only that section; same for `docs/en/as3-semantics.md`.
- **`examples/` = probes**: 354+ top-level `.as` whose flags live in **`EXAMPLE_ARGS` in `test/examples.ts`** (bare `audio.as` misses `--manifest examples/audio.build.json` -> no-audio stub path). `examples/air-native/build-and-run.sh` runs AIR `mxmlc`+`adl`, **not AOT**.
- **`npm i -g` package** has no `examples/` or `vendor/` (Skia/window builds need checkout `vendor/` + right cwd/abs paths).

## 2. The loop

`cd` to compiler root (source needs Node ≥22.18; `as-aot` ≥18). Put `-o` in `temp/`.

1. **All gaps at once**: `node src/index.ts /abs/a.as /abs/main.as --member-gaps --dry -o "$PWD/temp/scan/app"`. Fix everything in stderr's **`=== AS3_GAPS ===` ... `=== /AS3_GAPS ===`**. It substitutes `null` placeholders — **always pair with `--dry`**, never build/ship it. (`AS3_MEMBERGAPS=1` env also works.)
2. **Compile**:
   - Plain: `node src/index.ts /abs/util.as /abs/main.as -o "$PWD/temp/app/a" --run` (or `as-aot ...`) — list **every `.as` explicitly**; `--as-class-path` is invalid here.
   - App: `node src/index.ts --air-app /abs/app.xml --main-class pkg.Main -o "$PWD/temp/app/A" [--as-class-path /abs/lib] [--extra-roots pkg.Cls]`
   - `--json` is **doctor-only** (`as-aot doctor --json`), not a build flag.
3. **Run capped, judge logs**: console → exit 0 + `SELFTEST OK`. Window apps loop forever → use `build.sh`'s printed `Smoke run:` line or Node `spawnSync(exe,[],{timeout:7000,killSignal:"SIGKILL"})` (macOS lacks GNU `timeout`): `BOOT OK` and no `#1009`/`#1063`/uncaught errors is success. macOS `adl` (**≤10s**) swallows `trace()` → `System.output(msg + "
")` (reaches adl stdout). Dim stderr `note:` = manifest rewrite.
4. **Fix**: red `... error at L:C:` keeps `err.message`; yellow **`hint: ...`** gives rewrites; multi-file parse errors add a separate **`  in <abs-file>`** stderr line. see `references/errors.md`.

**Anti-cheat**: no deleting features/assertions or fake success banners; no silent `null`/`0` stub replacements; no weakening types/semantics to hide errors. Report real backend gaps (`docs/en/stubs.md`).

## 3. Complete minimal app (verbatim)

Byte-identical to `templates/`; import blocks complete, scripts `cd` to compiler root.

`templates/hello-console/main.as`:
```as3
// Top-level script statements are the entry point for plain builds.
// Do NOT wrap this in `function main()`: a top-level function named `main` is
// renamed by the compiler and is never called as the program entry point.

function check(cond:Boolean, label:String):void {
    if (!cond) {
        throw new Error("SELFTEST FAIL: " + label);
    }
}

// `var x;` without `:type` defaults to `int` in this compiler — use `:*` for dynamic slots.
var s:* = "dynamic-value";
s = 42;
check(typeof s == "number" && s == 42, "var s:* can change dynamic type");

var g:Greeter = new Greeter();
check(g.greet("AOT") == "Hello, AOT!", "Greeter.greet from util.as");

var nothing:* = null;
check((nothing ?? "fallback") == "fallback", "?? nullish operator is supported");

// Array.map passes (value, index, array); declaring all 3 parameters avoids #1063.
var upper:Array = ["b", "a"].map(function(v:String, i:int, arr:Array):String { return v.toUpperCase(); });
check(upper.join(",") == "B,A", "Array.map with 3-parameter callback");

for each (var item:String in upper) {
    check(item.length == 1, "for each loop over Array");
}

trace("SELFTEST OK");
System.output("SELFTEST OK\n");
```

`templates/hello-console/util.as`:
```as3
// Plain builds merge the explicitly listed .as files into one top-level script;
// list util.as BEFORE main.as on the command line. (No import is needed for a
// default-package class, and listing it explicitly never duplicates symbols.)
package {
    public class Greeter {
        public function greet(name:String):String {
            return "Hello, " + name + "!";
        }
    }
}
```

`templates/hello-console/build.sh`:
```bash
#!/usr/bin/env bash
# Compile and run hello-console with AOT. All outputs land in as3compiler/temp/.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$DIR/../.." && pwd)"
OUT="$ROOT/temp/templates/hello-console"

mkdir -p "$OUT"
cd "$ROOT"
node src/index.ts \
  "$DIR/util.as" \
  "$DIR/main.as" \
  -o "$OUT/app" \
  --run
```

`templates/air-window/app.xml`:
```xml
<?xml version="1.0" encoding="UTF-8"?>
<application xmlns="http://ns.adobe.com/air/application/51.0">
  <id>com.example.aotwin</id>
  <versionNumber>1.0</versionNumber>
  <filename>AotWin</filename>
  <initialWindow>
    <content>AotWin.swf</content>
    <title>AOT Window Template</title>
    <visible>true</visible>
    <width>640</width>
    <height>360</height>
    <resizable>true</resizable>
    <renderMode>cpu</renderMode>
  </initialWindow>
</application>
```

`templates/air-window/src/pkg/Main.as`:
```as3
package pkg {
    import flash.display.Sprite;
    import flash.display.StageAlign;
    import flash.display.StageScaleMode;
    import flash.events.Event;
    import flash.system.System;
    import flash.text.TextField;

    // Pure AIR display-list code: runs under both adl (mxmlc) and as-aot --air-app.
    public class Main extends Sprite {
        public function Main() {
            addEventListener(Event.ADDED_TO_STAGE, onAddedToStage);
        }

        private function onAddedToStage(e:Event):void {
            removeEventListener(Event.ADDED_TO_STAGE, onAddedToStage);
            stage.scaleMode = StageScaleMode.NO_SCALE;
            stage.align = StageAlign.TOP_LEFT;

            graphics.beginFill(0x2B6CB0);
            graphics.drawRect(24, 24, 240, 96);
            graphics.endFill();

            var label:TextField = new TextField();
            label.textColor = 0xFFFFFF;
            label.text = "AOT window booted";
            label.x = 36;
            label.y = 60;
            label.width = 220;
            label.height = 32;
            addChild(label);

            // macOS adl swallows trace(); System.output reaches stdout in adl and AOT.
            System.output("BOOT OK\n");
        }
    }
}
```

`templates/air-window/build.sh`:
```bash
#!/usr/bin/env bash
# Usage:
#   ./build.sh aot   build native AOT executable into as3compiler/temp/templates/air-window/aot/
#   ./build.sh air   compile AIR SWF with mxmlc into .../air/ (set AIRSDK_HOME first)
# Window apps loop forever: use the printed bounded background-PID smoke command
# (works on macOS/Linux without GNU `timeout`); BOOT OK in run.log/adl.log is a pass.
set -euo pipefail

MODE="${1:-aot}"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$DIR/../.." && pwd)"

if [[ "$MODE" == "aot" ]]; then
  OUT="$ROOT/temp/templates/air-window/aot"
  mkdir -p "$OUT"
  cd "$ROOT"
  node src/index.ts \
    --air-app "$DIR/app.xml" \
    --main-class pkg.Main \
    -o "$OUT/AotWin"
  echo "Built $OUT/AotWin"
  echo "Smoke run: (cd \"$OUT\"; ./AotWin > run.log 2>&1 & p=\$!; sleep 7; kill -9 \$p 2>/dev/null; wait \$p 2>/dev/null; cat run.log)"
elif [[ "$MODE" == "air" ]]; then
  SDK="${AIRSDK_HOME:-}"
  if [[ -z "$SDK" || ! -x "$SDK/bin/mxmlc" ]]; then
    echo "error: set AIRSDK_HOME to an AIR SDK root containing bin/mxmlc and bin/adl" >&2
    exit 1
  fi
  OUT="$ROOT/temp/templates/air-window/air"
  mkdir -p "$OUT"
  cp "$DIR/app.xml" "$OUT/app.xml"
  "$SDK/bin/mxmlc" \
    -external-library-path+="$SDK/frameworks/libs/air/airglobal.swc" \
    -source-path+="$DIR/src" \
    -output="$OUT/AotWin.swf" \
    "$DIR/src/pkg/Main.as"
  echo "Built $OUT/AotWin.swf"
  echo "Smoke run: (cd \"$OUT\"; \"$SDK/bin/adl\" app.xml > adl.log 2>&1 & p=\$!; sleep 8; kill -9 \$p 2>/dev/null; wait \$p 2>/dev/null; cat adl.log)"
else
  echo "usage: $0 [aot|air]" >&2
  exit 1
fi
```

## 4. Translation table

Measured by `node scripts/probe-subset.ts` (27/27; `references/api-subset.md`):

| Habit | Verdict -> write instead |
|---|---|
| `a?.b` | **No** -> `(a == null ? null : a.b)` (`??` **yes**) |
| `for each`, `namespace` | **Yes** (`dynamic class` too; sealed default -> `#1056` on expando) |
| `enum` | **No** -> `public static const RED:int = 0;` |
| Backticks | **No** -> `'a ' + x` |
| `Array` methods | `map/filter/includes/sortOn` **yes** (3-arg `(v:T, i:int, arr:Array)` callback else `#1063`); `forEach/every/some/reduce` **no** (`Vector` HAS `forEach/map/filter`) |
| `var x;` | Local untyped `var x;` = **`int`** -> `var x:*;` (params/class fields untyped = `*`) |
| `Function(x)` | **No** -> `value as Function` (`x as Function`) |
| Call trailing comma | AOT ok, **`mxmlc` errors** (~25 lines off) -> omit |
| `Date.now()` | **Not implemented** -> `new Date().getTime()` or `getTimer()` |
| AS3->C FFI | **None** (`docs/en/ffi.md` design) -> ANE or vendor glue (`sources`/`-I`/`-L`/`-l`) |

## 5. Domain rules

- **Two entry modes**: plain merges listed `.as` into **one top-level AST script** — top-level statements run; top-level `function main()` renamed `asc_user_main`, never called; script `var` scope shared. `--air-app` bootstrap instantiates `--main-class`; do stage work in `Event.ADDED_TO_STAGE` (ctor `stage` can be null -> `#1009`). Package functions need `import pkg.fnName;`. `--as-class-path` is `--air-app`-only, cwd-relative (symlink package subdirs skipped).
- **`--main-class` explicit**: inference only accepts one file literally named `Main.as` -> pass `--main-class pkg.Main`.
- **Reachability + `--extra-roots`**: only transitive closure compiles; `getDefinitionByName`-only classes pruned -> runtime **`Error #1065`**. Pass `--extra-roots pkg.X` on **CLI every run** or `"extra-roots"` in a separate `--manifest` overlay (`--all-sources` escape hatch).
- **`.build.json` rewritten each run**: carries over **only `features` and `gpu-backend`**; hand-edited `extra-roots` wiped before read -> CLI every run or separate `--manifest` overlay (`c-flags` JSON key). `--features none` clears.
- **Shell vs backend-gated**: shell classes (`docs/en/stubs.md`) print `[as3-aot] not implemented...` **max 5 lines/process**, then return `null`/`0`/`false` (`isSupported` false). Backend-gated calls (e.g. `NetStream.play()` no FFmpeg) throw/report loudly. Compiled != backed.
- **`Stage.showWindow()`**: blocks — does **not** return while window open (non-window builds render and return); AOT-only. macOS `adl` eats `trace()` -> `System.output` / `FileStream`.

## 6. Habits that fail

- From JS: `?.`, backticks, `Array.forEach`, `Date.now()`, `var x;` as `any`. From Rust: `enum`/`match`, `Option` chaining, closure arity adaption. From C: top-level `function main()` as entry.
- Short callbacks (`#1063` swallowed by UI frame guards -> dead clicks); call trailing commas breaking `mxmlc`; `examples/` without `EXAMPLE_ARGS`; hand-edited `.build.json`; subdir cwd breaking relative `vendor/` paths.

## 7. What to copy

Verified from `as3compiler/` root:

| Task | Path | Verified command | Result |
|---|---|---|---|
| Console | `templates/hello-console` | `./templates/hello-console/build.sh` | exit 0, `SELFTEST OK` |
| AOT window | `templates/air-window` | `./templates/air-window/build.sh aot`; run the `Smoke run:` line printed by `build.sh aot` | `BOOT OK` (7s kill expected) |
| AIR window | `templates/air-window` | `AIRSDK_HOME=/abs/sdk ./templates/air-window/build.sh air`; run the `Smoke run:` line printed by `build.sh air` | `BOOT OK` in stdout |
| Script | `examples/hello.as` | `node src/index.ts examples/hello.as -o "$PWD/temp/copy-examples/hello" --run` | exit 0 |
| `Vector` | `examples/vector-coerce.as` | `node src/index.ts examples/vector-coerce.as -o "$PWD/temp/copy-examples/vector-coerce" --run` | exit 0 |
| `dynamic` | `examples/dyn-prop.as` | `node src/index.ts examples/dyn-prop.as -o "$PWD/temp/copy-examples/dyn-prop" --run` | assertions passed |

## 8. Where to read more

- `references/errors.md` (`Seen | Cause | Write`, `--member-gaps` blind spots), `cookbook.md` (recipes), `air-app-and-manifests.md` (roots, `extra-roots`, manifests, `mxmlc`/`adl`), `api-subset.md` (`node scripts/probe-subset.ts --check`).
- `docs/en/compile.md`, `docs/en/enhancements.md` (`--features`), `docs/en/stubs.md`, `docs/en/as3-semantics.md` (grep only).
- Compiler dev spec (outside git): `<workspace>/.talkmed-agentpilot/AGENTS.md` (root `AGENTS.md` §"Developing this compiler").
