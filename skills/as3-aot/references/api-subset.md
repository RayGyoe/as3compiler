# Measured AS3 / AOT subset truth table

Do not hand-copy this list from stale notes or pretraining. Re-verify it in memory against the current checkout:

```bash
node scripts/probe-subset.ts          # prints the table below + probe-subset: 27/27 expectations matched
node scripts/probe-subset.ts --check   # concise assertion mode; exit 1 on any drift
```

The script is read-only: it calls `lex` → `parse` → `generateC` in memory (never writes `.c` or invokes `cc`). The table below is its measured output on stage 514 (`0.4.496`):

| Feature / API | Result | Phase / diagnostic |
|---|---|---|
| `a?.b` optional chaining | Rejected | `Parse error at 1:36: unexpected token '.' in expression` |
| `a ?? b` nullish coalescing | Supported | compiles through `generateC` |
| `for each (var v:* in arr)` | Supported | compiles through `generateC` |
| `for (var k:String in obj)` | Supported | compiles through `generateC` |
| `namespace ns1` + qualified member | Supported | compiles through `generateC` |
| `dynamic class` expando property | Supported | compiles through `generateC` |
| `enum Color { ... }` | Rejected | `Parse error at 1:6: expected ';' but found 'Color'` |
| Backtick template string | Rejected | `Lex error ... unexpected character '`'` (backtick in string) |
| `Array.map` | Supported | compiles through `generateC` |
| `Array.filter` | Supported | compiles through `generateC` |
| `Array.includes` | Supported | compiles through `generateC` |
| `Array.sortOn` | Supported | compiles through `generateC` |
| `Array.forEach` | Rejected | `Codegen error at 1:20: undefined Array method 'forEach'` |
| `Array.every` | Rejected | `Codegen error at 1:20: undefined Array method 'every'` |
| `Array.some` | Rejected | `Codegen error at 1:20: undefined Array method 'some'` |
| `Array.reduce` | Rejected | `Codegen error at 1:20: undefined Array method 'reduce'` |
| `Vector.<int>.forEach` | Supported | compiles through `generateC` |
| `Vector.<int>.map` | Supported | compiles through `generateC` |
| `Vector.<int>.filter` | Supported | compiles through `generateC` |
| `var x;` then `x = "s"` (defaults to int) | Rejected | `Codegen error at 1:8: implicit coercion of a value of type String to a possibly unrelated type int` |
| `var x:*` then `x = "s"` | Supported | compiles through `generateC` |
| Untyped parameter `function f(x)` defaults to `*` | Supported | compiles through `generateC` |
| `Function(x)` call-style cast | Rejected | `Codegen error at 1:36: undefined function 'Function'` |
| `value as Function` cast | Supported | compiles through `generateC` |
| Trailing comma in call `f(1, 2,)` (AOT only) | Supported | compiles through `generateC` |
| `Date.now()` static | Rejected | `Codegen error at 1:1: undefined static method 'now' on class 'Date'` |
| `new Date().getTime()` | Supported | compiles through `generateC` |

## Fine print that the table alone does not show

- **Untyped defaults depend on position**:
  - Local `var x;` inside a script/function body (no `:type`) defaults to **`int`** and its type is locked once inferred — `x = "s"` fails codegen with `implicit coercion ... type String ... type int`. Write `var x:*;`.
  - Function parameters without `:type` (`function f(x)`) and class fields without `:type` (`public var f;`) default to **`*`** (`any`, boxed dynamic) and accept strings/objects (both verified via `generateC`). Prefer explicit `:*` in code anyway so intent is obvious to both humans and AIR.
- **`Array.map` / `filter` / `forEach` and `Vector` equivalents pass 3 arguments** `(value, index, collection)`. A callback declaring fewer parameters throws `Error #1063` at runtime (measured: 1-arg `map` callback threw `#1063 Expected 1, got 3`). Always declare `(v:T, i:int, arr:Array)` or `(v:T, i:int, vec:Vector.<T>)`.
- **`Array` has** `push/pop/shift/unshift/splice/slice/indexOf/includes/join/concat/map/filter/sort/sortOn/reverse` and `.length` — **not** `forEach/every/some/reduce`. Use an indexed `for` loop, `for each`, or `Vector.<T>` when you want `forEach`.
- **`enum` is not syntax**: `enum` lexes as an identifier, so the error is the confusing `Parse error at ...: expected ';' but found '<Name>'`. Use `public class Color { public static const RED:int = 0; ... }` (or a String const) and `public static const` typed constants on the class.
- **Optional chaining `?.` fails in the parser** (`unexpected token '.' in expression`). Write an explicit guard: `var x:* = (o == null ? null : o.a);`.
- **`Date.now()` is not implemented** (`undefined static method 'now' on class 'Date'`). Use `new Date().getTime()` (epoch ms, verified) or `flash.utils.getTimer()` (ms since startup, monotonic).
- **Function values**: `Function` is a type, not a function cast. `Function(x)` fails with `undefined function 'Function'` and assigning a `String` to a `Function` slot fails implicit coercion. Use `value as Function` (or `is Function` guard). A `null`/`undefined` `Function` slot called as a function throws `TypeError #1006`.
- **Trailing comma in calls**: `f(1, 2,)` is accepted by AOT's parser, **rejected by `mxmlc`** (whose error line can point ~25 lines later). Never rely on it in code that must also compile under AIR.
- **Entry point**: plain builds run **top-level script statements** in `main()` of the generated C. A user-written top-level `function main()` is renamed to `asc_user_main` (so it cannot collide with C `main`) and is **never called as the entry point**.
- **`for each` / `for-in` / `namespace` / `dynamic class` all work.** Dynamic class expando properties live in an `_dyn` slot table (`examples/dyn-prop.as` verified via `--run`). Sealed classes throw `ReferenceError #1056` on undeclared dynamic writes (AIR rule).
- **String concatenation vs `+` on `any`**: dynamic `+` goes through runtime ToPrimitive (`as_add_v`), but explicit string building with `String(v)` or `"" + v` when you want text is clearer. Strings have **no backtick template literals** — use `'...' + value + '...'`.
- **Callbacks and AIR parity**: where AIR itself throws `#1063` for wrong callback arity, AOT matches it — do not expect AOT to "forgive" sloppy JS-style callbacks. Cross-check unknown APIs in `docs/en/as3-semantics.md` (grep the class/method heading first; do not read the whole file) or probe with `generateC` as `scripts/probe-subset.ts` does.
