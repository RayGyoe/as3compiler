# Cookbook — tested AS3 / AOT recipes

All snippets below use only AIR-standard APIs (plus `var x:*` / subset rules noted in `api-subset.md`). Run commands from the compiler repo root (`as3compiler/`) with Node ≥22.18 (for `src/index.ts`; installed `as-aot` runs on Node ≥18). Put every `-o` under `<repo>/temp/`.

## 1. Multi-file console app (explicit file list, top-level script)

`util.as` (default-package class in an explicitly listed file):

```as3
package {
    public class Greeter {
        public function greet(name:String):String {
            return "Hello, " + name + "!";
        }
    }
}
```

`main.as` (top-level statements, NOT `function main()`):

```as3
function check(cond:Boolean, label:String):void {
    if (!cond) {
        throw new Error("SELFTEST FAIL: " + label);
    }
}
var s:* = "text";
s = 7;
check(s == 7, "dynamic var s:*");
check(new Greeter().greet("AOT") == "Hello, AOT!", "Greeter");
System.output("SELFTEST OK\n");
```

Build and run (list every `.as` explicitly; all run from one merged script scope so avoid duplicate top-level `var` names across files):

```bash
cd /path/to/as3compiler
node src/index.ts /abs/util.as /abs/main.as -o "$PWD/temp/demo/app" --run
# exit 0, prints SELFTEST OK
```

Package-level free function in a named package (verified):

```as3
// file listed on CLI, e.g. src/util/funcs.as — in mxmlc projects name the file after the public function (twice.as).
package util {
    public function twice(n:int):int { return n * 2; }
}
```
Use in `main.as`: add `import util.twice;` at the top of the merged program / another file — with plain multi-file script merging, imports from any input file are merged into `program.imports`, and calling `twice(21)` prints `42`. For **named-package classes** import normally (`import util.MathBox;`).

## 2. `Vector.<T>` vs `Array` without tripping `#1063`

```as3
import __AS3__.vec.Vector;

var v:Vector.<int> = new Vector.<int>();
v.push(10);
v.push(20);

// Vector.forEach / map / filter exist; callbacks receive (value, index, vector).
var doubled:Vector.<int> = v.map(function(x:int, i:int, arr:Vector.<int>):int {
    return x * 2;
});
doubled.forEach(function(x:int, i:int, arr:Vector.<int>):void {
    trace(i, x);
});

// Array equivalent: map exists, forEach does NOT -> indexed loop or for each.
var arr:Array = [1, 2, 3];
for (var i:int = 0; i < arr.length; i++) {
    trace("arr", i, arr[i]);
}
for each (var item:int in arr) {
    trace("each", item);
}

// Convert Vector -> Array with a loop (always works, type-safe):
var plain:Array = [];
for (var j:int = 0; j < doubled.length; j++) {
    plain.push(doubled[j]);
}
```

## 3. `Dictionary` (reference keys + string keys), `in`, `delete`

```as3
import flash.utils.Dictionary;

var d:Dictionary = new Dictionary(); // pass true for weakKeys (param accepted; keys held strongly here)
var keyObj:Object = {id: 1};
d["name"] = "Ada";
d[keyObj] = "object-keyed value";

trace(d["name"], d[keyObj]);        // Ada, object-keyed value
trace("name" in d);                 // true (in works on Dictionary)
for (var k:* in d) {                // k is the actual key (string or object reference)
    trace("key", k, "val", d[k]);
}
delete d["name"];                   // supported
trace("name" in d);                 // false
```

Note `d[keyObj]` on a plain `{}` object (`Object`, not `Dictionary`) converts the key to a string — use `Dictionary` when keys are object references.

## 4. JSON roundtrip (1-argument `JSON.stringify`)

```as3
var obj:Object = JSON.parse('{"name":"Ada","count":2}');
// obj fields are dynamic on Object: cast numeric values back out explicitly.
var count:Number = Number(obj["count"]) + 1;
obj["count"] = count;
var text:String = JSON.stringify(obj); // ONLY 1 argument — no replacer/space
trace(text); // {"name":"Ada","count":3}
```

If you want strict compile-time field types, map the parsed object into your own typed class/fields manually after checking `obj["field"] != null`.

## 5. Local file read/write (`File` + `FileStream`)

```as3
import flash.filesystem.File;
import flash.filesystem.FileMode;
import flash.filesystem.FileStream;

var f:File = File.applicationStorageDirectory.resolvePath("notes.txt");
var out:FileStream = new FileStream();
out.open(f, FileMode.WRITE);
out.writeUTFBytes("hello\n");
out.close();

var inp:FileStream = new FileStream();
inp.open(f, FileMode.READ);
var content:String = inp.readUTFBytes(inp.bytesAvailable);
inp.close();
trace(content); // hello\n
```

Also verified: `f.exists`, `f.deleteFile()`, `FileMode.APPEND` / `UPDATE` constants, and `File` static directories `applicationStorageDirectory`/`applicationDirectory` (see `docs/en/filesystem.md` before using less common methods). Prefer `applicationStorageDirectory` for app data — its per-app location is stable and derived from `<id>`.

## 6. Pure AIR window + display list + `ENTER_FRAME` (works in AOT and `adl`)

Skeleton (same pattern as `templates/air-window/src/pkg/Main.as`):

```as3
package pkg {
    import flash.display.Sprite;
    import flash.display.StageAlign;
    import flash.display.StageScaleMode;
    import flash.events.Event;
    import flash.system.System;

    public class Main extends Sprite {
        private var tickCount:int = 0;

        public function Main() {
            addEventListener(Event.ADDED_TO_STAGE, onStage);
        }

        private function onStage(e:Event):void {
            removeEventListener(Event.ADDED_TO_STAGE, onStage);
            stage.scaleMode = StageScaleMode.NO_SCALE;
            stage.align = StageAlign.TOP_LEFT;
            graphics.beginFill(0x333366);
            graphics.drawRect(16, 16, 200, 120);
            graphics.endFill();
            stage.addEventListener(Event.ENTER_FRAME, onFrame);
            System.output("BOOT OK\n");
        }

        private function onFrame(e:Event):void {
            tickCount++;
            // Keep per-frame work small; do not allocate huge buffers in arena-backed loops.
        }
    }
}
```

Build/run (`--main-class` explicit):

```bash
node src/index.ts --air-app /abs/app.xml --main-class pkg.Main -o "$PWD/temp/win/App"
# smoke run (7s window loop timeout is EXPECTED):
(cd "$PWD/temp/win"; ./App > run.log 2>&1 & p=$!; sleep 7; kill -9 $p 2>/dev/null; wait $p 2>/dev/null; cat run.log); grep 'BOOT OK' "$PWD/temp/win/run.log"
```

`Stage.showWindow(width, height, title)` is the AOT-specific helper to rasterize a `Stage` tree and block on the SDL event loop (in non-window/offscreen builds it renders and returns without opening a window). **It is NOT in AIR** — never put it in code meant to compile with `mxmlc`. For dual AOT+AIR code use `--air-app` + standard `Sprite`/`DisplayObject` like above.

## 7. Scanning missing members in one pass (recommended first compile)

```bash
cd /path/to/as3compiler
node src/index.ts /abs/util.as /abs/main.as --member-gaps --dry -o "$PWD/temp/scan/app"
# stderr ends with a sorted, de-duplicated block:
#   === AS3_GAPS ===
#   Array method: Array.forEach
#   ...
#   === /AS3_GAPS ===
# Process exits 0 (unless an unrelated hard error occurred), writes temp/scan/app.c, does NOT run cc.
```

Fix every listed gap in one editing pass, then re-run `--member-gaps --dry` until the block is empty, then build normally. Original environment variable `AS3_MEMBERGAPS=1 node src/index.ts ...` still works. For UI code ALSO run the UI static checks (`check-app.cjs`, `callback-arity`, `demo-options` from `asaotui` — see the `asaotui` skill) because `--member-gaps` does not check untyped `opts` keys or closure callback arity.
