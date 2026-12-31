# AS3 Semantic Verification Baseline

> This document is the **authoritative semantic verification checklist** consulted before implementing any
> new feature in this compiler. It completes the specification sources that AGENTS.md §2.4 ("semantic red
> lines") depends on, eliminating "reverse-engineering AS3 semantics from memory or C behavior".
>
> **Before implementing any new feature, first consult the authoritative source in the table below, write the
> AS3-vs-C semantic differences into comments, and only then code.**
>
> Structure: §1 authoritative sources, §2 red-line quick reference, and §3 decision divergence points
> (**how to align with AIR**) form the body; §4 fidelity-and-enhancement principles and §5 pending
> enhancements supply the other half (**what counts as an enhancement beyond alignment**).

---

## 1. Authoritative Specification Sources (Tiered)

### Tier 1: Language Canon (Syntax + Type System + Semantics)

| Source | Coverage | Purpose |
|------|---------|------|
| [ES4 draft spec (2006-01)](http://archives.ecma-international.org/2006/misc/es4lang-Jan06.pdf) | Syntax, type system, name resolution, coercion semantics | **Primary reference** — the canon for AS3 syntax and type system |
| [ECMA-262 3rd Edition (ES3, 1999)](https://ecma-international.org/wp-content/uploads/ECMA-262_3rd_edition_december_1999.pdf) | The ES baseline (on which AS3 is built) | Origin of numeric conversion rules `ToInt32`/`ToNumber`/`NaN`/`Infinity` |

### Tier 2: Object Model and Runtime Semantics

| Source | Coverage | Purpose |
|------|---------|------|
| [AVM2 Overview (Adobe, 2007)](http://hackipedia.org/raw/File%20formats/Containers/F4V,%20Flash%20Video/ActionScript%20Virtual%20Machine%202%20(AVM2)%20Overview%20by%20Adobe%20(2007-05).pdf) | Object model: trait/slot, multiname, dispatch, verifier-era semantics | We borrow only the **semantics**, not the ABC bytecode |
| [avmplus source](https://github.com/adobe/avmplus) (or [adobe-flash mirror](https://github.com/adobe-flash/avmplus)) | The reference implementation's "actual behavior" | **Tie-breaker**: final arbitration when the spec is ambiguous |
| [Ruffle source](https://github.com/ruffle-rs/ruffle) (`core/src/events.rs` / `display_object/interactive.rs` / `avm2/events.rs`, etc.; local snapshot at [`as3-docs/`](as3-docs/README.md)) | Reference implementation of **event flow, hit testing, focus** for `flash.events.*` / `flash.display.*` | **GUI/event-semantics tie-breaker**: ES4/AVM2 Overview do not cover display-list event flow; in this domain Ruffle and avmplus arbitrate at the same level |

### Tier 3: Standard Library and Practical Semantics

| Source | Coverage | Purpose |
|------|---------|------|
| [AS3 Language Reference (AIR SDK)](https://airsdk.dev/reference/actionscript/3.0/) | Standard-library surface and builtin-class behavior | Already cited by AGENTS.md §2.4; this compiler's existing convention |
| [AS3 Developer Guide PDF](https://help.adobe.com/en_US/as3/dev/as3_devguide.pdf) | Builtin-class behavior, language usage | Auxiliary |
| [Apache Royale AS3 docs](https://apache.github.io/royale-docs/features/as3) | Modern, Flash-free AS3 usage | Reference for "no Flash dependency" practical semantics |

### Priority on Source Conflict

```
AGENTS.md §2.4 semantic red lines (already-decided hard rules)
  > ES4 draft  >  AVM2 Overview  >  avmplus behavior  >  AS3 reference docs
```

> For the **display-list event flow, hit testing, and focus** semantics of `flash.display.*` / `flash.events.*`,
> neither the ES4 draft nor the AVM2 Overview provides detailed coverage. In this domain, **Ruffle source and
> avmplus arbitrate at the same level** (Ruffle is the community-recognized most faithful open-source
> implementation; algorithms such as the `Avm2MousePick` three-state machine in `interactive.rs` and the
> inside-out dispatch in `handle_clip_event` are boundary semantics that documentation cannot clarify and can
> only be aligned by reading the implementation). The mapping draft is at
> [`as3-docs/mapping.md`](as3-docs/mapping.md).

This project has **no "deviate from AS3" decision layer** — the iron rule is "AS3 semantics take precedence
over C semantics"; it introduces no null-safety, generic reification, or any other deviation from AS3
semantics.

---

## 2. AS3 Semantic Decision Quick Reference (Against Red Lines)

The following are the high-risk points in AS3 semantics that "must be faithfully implemented", directly
corresponding to the AGENTS.md §2.4 red-line table (status as of v0.4.2).

| AS3 semantics | Spec source | Our red line | Status |
|---------|---------|-----------|------|
| `/` is always `Number` (`int/int` is also floating-point) | ES4 draft + ECMA-262 §9 | Always promote to `double` before dividing | ✅ Implemented |
| `%`'s **zero divisor** is defined (AVM2 `OP_remainder` does not trap): `5 % 0` yields **`NaN`** (a `Number`), while `var r:int = 5 % 0` yields **`0`** (NaN coerced to 0 on `int` receipt); `INT_MIN % -1` yields **`0`**; with a non-zero divisor `int % int` **is `int`** (`(7 % 3) is int` == true), `-7%3=-1`, `7%-3=1` | ES4 draft + AVM2; measured with adl (AIR 51.4.1, divisor taken from an array element to keep it opaque to the compiler) | `int % int` → `as_int_rem`, `uint % uint` → `as_uint_rem` (`b==0` → 0, `INT_MIN % -1` → 0); mixed/`Number` operands go through `fmod` (`fmod(x,0)` is itself NaN, matching AS3) | ✅ Implemented (stage eighty-nine / thirty-one) |
| `+` auto-boxes to string concatenation when a string is involved | ES4 draft (ToPrimitive: concatenate if either side is a String; object default hint → toString) | If either side is statically a `String`, go through `as_str_concat`/`as_str_from_*`; if either side is `any`/`null` (including `*`, array elements, dynamic properties), go through the **runtime** helper `as_add_v` (decides concat-vs-add by runtime tag, boxing the result to `any`). **Never** treat a dynamic value as a number to add — `var a:Array=["x","y"]; a[0]+a[1]` once yielded `0`, now yields `"xy"` | ✅ Implemented (stage eighty-nine / thirty-four; since stage one-hundred-twelve an **object**'s text is dispatched through the virtual `toString()`, see next row; the `Array`/`Function` boxes still use `as_v_str_val`'s simplified name, so `[Array] + 1` = `[Array]1` ≠ AS3's `1,21` — a known simplification) |
| **Object → string** always goes through the virtual `toString()`; an unoverridden one yields AIR's `[object <local class name>]` (not the C identifier) | AS3 reference `Object.toString` + adl, 12 cases compared verbatim (`temp/strprobe/`) | `as_obj_to_str` dispatches through the **vtable's `toString` slot** (the `as_vtable_header` aligns verbatim with the tail of the existing vtable, so the same reader serves both generated-class and preset-box vtables); the default `Object.toString` = `as_obj_default_str` (taking the part after `::` of the `fqn`); `as_v_str_val`'s object branch dispatches likewise; `String(x)`/`x+"b"`/`x.toString()`/array elements/Dictionary values all hit the same path | ✅ Implemented (stage one-hundred-twelve; `examples/strcoerce.as`, 12 cases verbatim-identical to adl) |
| String `==/!=` is value comparison | ES4 draft | `strcmp` | ✅ Implemented |
| **String indices are UTF-16 code units**: `length`/`charCodeAt`/`charAt`/`substr`/`substring`/`slice`/`indexOf`/`lastIndexOf`/`split("")` share ONE index space; an astral character is **2** units, and `charAt` of either half is a 1-unit string | AS3 reference + `adl 51.4.1` same-source A/B, **44 assertions** (`temp/g38u16/air/AirT2.as`, both arms line-for-line identical) | The **backing store stays UTF-8**; only the index space is translated: `as_str_len` (word-wise ASCII fast path, and **memoised per pointer** -- which is why `for (...; i < s.length; ...)` stays linear with no loop-invariant hoisting in the emitter), the two-slot cursor `as_u16_locate` (one ascending pass), `as_u16_take` (a cut inside an astral character emits half on each side, CESU-8 in C), and `as_u16_decode`'s 4-byte branch **must not add 0x10000** (the payload IS the code point; adding it turns U+1F600 into U+2F600). Byte-offset slicing survives as `as_str_substring_b` for the two callers whose index domain really is bytes: the regex engine's match spans and the `TextField` line table. Both caches (cursor + length memo) are dropped **on every sweep free** and at cycle end -- a recycled address would otherwise let a stale entry answer for a new string | ✅ Implemented (stage 390; `examples/string-utf16-index.as` with 44 assertions + `unit: emit/StringUtf16Index`, 23 pins). Measured (`temp/g38/bench2.c`, 200-character strings): `.length` ASCII **1.3ns** (was 1.5), CJK **1.25ns** (was 1.3 -- but the old answer was WRONG: 600 instead of 200), full CJK scan **591ns** (was 808), CJK tokenise **328ns** (was 316). **Remaining**: `TextField` editing indices (`caretIndex`/selection/line table) are still byte-based; see the recorded gap in §3.2. **The representation change is settled (2026-11-19, stage 446 close-out review): no switch to UTF-16 storage** -- `benchmarks/strings` is 202 ms here versus 904 ms on AIR (which stores UTF-16), and that gap *is* the two representations; the semantic tax of emulating code units over UTF-8 (G38's +18%) has already been paid back by the ASCII fast path (-12.3%) and `gc_find_block` probe depth 8->32 (-17%) |
| `Number` uninitialized default = **`NaN`** | ES4 draft + AVM2 | `defaultInit`'s `number` branch outputs `NAN` | ✅ Implemented (emit.ts `defaultInit`) |
| `int`/`uint` default = `0`, `Boolean` = `false` | ES4 draft | Type immutable once inferred | ✅ Implemented |
| `String` default = `null`, reference types = `null` | ES4 draft | Handled as `null` | ✅ Implemented |
| **Editable-text typing is "event before edit"** (`keyDown` → `textInput` → insert → `change`), and both events are **cancelable**: canceling `keyDown` ⇒ no text is dispatched at all; canceling `textInput` ⇒ no insert and no `change`; rewriting `e.text` does **not** change the text actually inserted | AS3 reference (`TextEvent.TEXT_INPUT` is dispatched before insertion, `Event.CHANGE` after the text really changes) + `adl 51.4.1` measurement | `Stage_dispatchKey` (keyDown suppression bit `as_key_text_suppressed`) → `as_tf_insert_text` (dispatch `textInput`, check `cancelled`, truncate the insert by `maxChars`, `change`); `EventDispatcher_dispatchEvent` returns `!cancelled` | ✅ Implemented (emit.ts; evidence `temp/editprobe/`) |
| Keyboard and text are **two separate channels**: `KeyboardEvent.keyCode/charCode` is the keystroke; composed characters (non-US layout/Option/IME) go through `TextEvent.TEXT_INPUT` | AS3 reference (`KeyboardEvent` vs `TextEvent`) | The glue sends `SDL_KEYDOWN` to `on_key` and `SDL_TEXTINPUT` to the reserved `textInput` type (with `sk_window_text_take` fetching the bytes); `Stage_dispatchText` enters the same insertion path | ✅ Implemented (native); **residual**: keyDown's `charCode` is still approximated from the US base key (see `TODO.md`) |
| `is`/`as` are **runtime type tests** (based on real class identity) | ES4 draft + AVM2 | RTTI via vtable `super` chain + primitive `any` tag runtime | ✅ Implemented (objects + primitives + `any`) |
| `switch` falls through natively only for `int`/`uint`; others degrade to `if/else` | ES4 draft + AS3 reference | Non-integer discriminants degrade to strict-equality chain | ✅ Implemented |
| A default parameter value is evaluated in the **DECLARING scope** and must be a compile-time constant: in `function f(x:int = K)` the `K` is the CALLEE class\'s const / instance `const` / file-level `const` / constant arithmetic / `Math.PI`; a caller-local or caller-class const of the same name does NOT take part; instance fields, getters, method calls and `this.v` are compile errors | `mxmlc` + `adl 51.4.1` measured (`temp/refdefault/probe.cjs` c1-c20, `probe2.cjs` d1-d12) | `emitDefaultValue` switches to the declaring class scope for the duration (local stack cleared, `this` refused, no receiver); an instance `const` folds to its initializer | ✅ Implemented (stage 498) |
| `a && b` / `a \|\| b` return the **value of an operand** (not a C bool), and the short-circuit pass-through operand **must not be coerced to the other side's static type** (`var r:* = (ow > 1 && c && s && s.length > 1)` with `ow=0` yields the Boolean `false` itself) | ES4 draft (§11.11/§11.12 logical-operator semantics, same as ECMA-262) + `adl 51.4.1`, **4 rounds / 26 cases** dual-end measurement (`temp/logicrepro/`, `adl-truth.txt`) | `emit.ts`'s `&&`/`\|\|` branch unifies to a concrete C type **only** for same-kind (`bool && bool` / `int && int` / `Object \|\| Object`) and numeric pairs; **if either side is `any`, both are boxed to `as_value`** (passed through verbatim, not unboxed); `bool && bool` still takes the C `&&` fast path (avoiding exponential expansion of a left-nested chain). **Never** unify `any` with a concrete type — `unifyType(any, T)` picks the **narrower** `T`, which unboxes the pass-through value plus a runtime type check, so `bool && Array` throws `#1034 cannot convert false to Array` (the guard chain at `TweenLite.as:399`, the real root cause of the air-native TweenDemo crash) | ✅ Implemented (stage one-hundred-twenty-five; `examples/logical-value.as` + unit group `logical/OperandPassThrough`) |
| **The empty string is falsy** (`Boolean("")` is false, and `("" && "hi")` yields `""`), uniformly across the whole family of condition contexts | ES4 draft (ToBoolean) + `adl 51.4.1` measurement (`temp/logicrepro/adl-truth2.txt`, `adl-truth3.txt`) | A static `String` condition goes through **`as_str_truthy(const char* s)`** (`s != NULL && s[0] != 0`), the same rule as `as_v_truthy`'s tag-3 case; covers `if`/`while`/`do-while`/`for` conditions, `!`, `?:`, `&&`/`\|\|`. The **helper takes an argument rather than inlining** (inlining mentions the operand twice ⇒ `if (f())` would call it twice). **Never** test the C `char*` for non-null directly (`""` is a non-null pointer ⇒ judged true; before the fix `("" && "hi")` yielded `"hi"`) | ✅ Implemented (stage one-hundred-twenty-five; `examples/string-truthy.as` + unit group `logical/StringTruthy`) |
| Method closures **correctly bind `this`** (extracting `obj.method` yields a closure permanently bound to `obj`) | ES4 draft | `as_fn_make(..., __bound, (void*)obj)` binds the receiver | ✅ Implemented (emit.ts method value / closure) |
| Classes are **sealed** by default; `dynamic class` allows expando | ES4 draft + AVM2 | Sealed classes have a fixed shape (flattened fields + vtable, undeclared expando write throws `#1056`); user `dynamic class` (and its subclasses, `isDynamic` propagates along super chain) appends an `as_object* _dyn` expando table routed through `as_dyn_get/set/del/has` | ✅ Implemented (general `dynamic class` mechanism since stage 89-36; `examples/dyn-prop.as` and `scripts/probe-subset.ts` verify expando property writes) |
| Numeric coercion: `int↔uint↔Number` wrapping, `Number→int` truncation; `NaN`/`±Infinity` → 0 | ES4 draft + ECMA-262 §9 | `as_to_int32`/`as_to_uint32` map to AS3 `ToInt32`/`ToUint32` (NaN/Inf → 0, avoiding the UB of the C `(int)` cast on NaN) | ✅ Implemented (emit.ts bitwise/coercion + runtime.ts helper) |
| The collection expression of `for-in`/`for-each` is **evaluated once** | ES4 draft | Emit a temporary once (`hoistCollection`), otherwise a getter re-executes and can even loop forever | ✅ Implemented (stage eighty-nine / nineteen) |
| `typeof` is a **runtime** operator reading the value's dynamic type (`var o:Object = 1` → `"number"`; a function value → `"function"`) | ES4 draft | `Object`/interface slots go through `as_ptr_typeof` (deciding by vtable), `any` goes through `as_v_typeof`; **not folded by static type** | ✅ Implemented (stage eighty-nine / nineteen) |
| `super.m` used **as a value** binds the superclass implementation (`var f:Function = super.m` is not the same as `this.m`) | ES4 draft + AVM2 | Emit a `${owner}_${mname}__superbound` thunk, casting `env` to the superclass pointer, bypassing the receiver's vtable | ✅ Implemented (stage eighty-nine / nineteen) |
| **A script has only one scope**: a `var`/`const` at any top-level position (block / `if` / `for` init / `switch` case / `try`) is a script-scope property just like a top-level declaration, a single slot per name; a closure reads the **property** (shared), not a snapshot at creation time | ES4 draft (script scope ≈ global-object properties) + AVM2 | `collectScriptDecls()` scans **the entire top-level statement tree** and hoists to C file-scope globals, serving as the single source for both `emitModuleVars` and closure `scriptVarNames`; at emit time "top-level and a module global → assign only" | ✅ Implemented (stage eighty-nine / thirty-four). Exception: the **loop variable** of a top-level `for-in`/`for-each` stays a block local (its element type is only known at emit time) |
| `hasOwnProperty`/`in` are `true` for any trait (field, accessor (getter or setter), method) declared on **this class and all superclasses** | AS3 reference (compared against `mxmlc`+`adl` measurement) | `Object_hasOwnProperty` delegates to `as_dyn_has` (which walks props/getters/methods/**setters**), ensuring the two operators never contradict | ✅ Implemented (stage eighty-nine / nineteen) |
| **Instance-member references resolve to the "nearest declaration" along the super chain** — a class's own **accessor** (getter or method) hides an ancestor's **same-named field**; a nearer **setter** governs only **writes** and does not shadow **reads** | ES4 draft (resolve along the trait chain) + AVM2 trait resolution | `src/symbols.ts`'s `shadowedForRead(cls, fieldOwner, name)` decides **layer by layer** along the super chain (down to the class declaring the field; a getter/method declared on an **intermediate** layer counts too ⇒ static types such as `Entity`/`Mesh` also work), and the five resolution points in `src/emit.ts` (3 read sites: member access `obj.p` / bare identifier `p` inside a class / `Class`-typed slot; the other 2 on the `walkInferType` inference side, making inference and emit agree) skip the **flattened** entries in `fields` on a hit. The **read side deliberately excludes setters**: builtin classes keep AIR's **accessor pairs** as **storage fields** (`DisplayObject.x/y`), so when only a nearby setter exists there is **no** ancestor getter to fall back to (which is exactly why away3d's `View3D` **reads** `x` inside the body after `override set x`). **Triggering instance**: `Intermediate_MD5Animation`'s `#1009` — `ObjectContainer3D.get parent()` was shadowed by the builtin `EventDispatcher`'s **same-named field `parent`** (the display-list ancestor link; AIR's `EventDispatcher` has no such member), and away3d never assigns that slot | ✅ Implemented (stage one-hundred-twenty-three; example `examples/member-shadow.as` + unit group `reflection/MemberShadow`) |
| **When the first segment of a dotted chain is a variable in scope, the whole chain is a member walk on that VALUE, not a package path** (`var pkg:Object = null; pkg.C.field` ⇒ `#1009`) | ES4 draft (a declared name shadows a package name) + measured on `adl 51.4.1` (`temp/fqnadl/`) | One predicate, `chainRootIsValue` (`scopes` + `moduleScope`), gates all three entry points: the fully-qualified static read, the fully-qualified Class-value resolution, and the bare-name branch of `classRefName`. Resolving such a chain as a class reference **silently answers the static's value** — the worst kind of wrong. 6 pins in `unit: fqn/BracketAndShadowing` | ✅ Implemented (stage three hundred and twenty-six) |
| **`Cls["name"]` and `Cls.name` are the same trait query** (AIR resolves both through the class object) | AS3 reference | A **literal** string key is folded to the dotted form at compile time (before the receiver is emitted); a **computed** key keeps the runtime `as_class_member_value` path, whose table only holds names the emitter typed, so a user class's computed key reads `undefined` (registered in the `TODO.md` backlog) | ✅ Literal keys implemented (stage three hundred and twenty-six); computed keys are a registered residual |
| **A class name in value position is always a real Class value**: the `String`/`Number`/`int`/`uint`/`Boolean` wrappers, interfaces (`IEventDispatcher`), `Vector.<T>` and `Function`/`Class` can all be read, stored in a `Class` slot, and pass `is Class`; each is a **distinct class object** (`V.<int> !== V.<uint>`) and `getQualifiedClassName` returns its reflective name (`__AS3__.vec::Vector.<int>`, `flash.events::IEventDispatcher`) | AS3 reference (a class name is an expression) + measured on `adl 51.4.1` (`temp/gprobe` A/B/C/N series, `Main6`/`Main7`) | The `VectorClass` node in `ast.ts` plus the `iface`/`vecfqn` slots of `as_class`; wrappers and `Function`/`Class` are ordinary registry entries. `is` against a numeric class value is a **value-range** test (`5.5 is <int class>` is false, not "the box tag is Number"); an interface class value goes through the object's interface list; `Vector.<T>` matches by exact reflective name | ✅ Implemented (stage three hundred and thirty-three; `examples/builtin-class.as` sections 10-13 + `unit: reflection/ClassValues`) |
| **A number's reflective name answers by VALUE, not by its static type**: `getQualifiedClassName` reports `"int"` for an integral value inside **[-2^28, 2^28-1]** and `"Number"` outside it, whatever the slot's declared type was; `-0.0` is the one exception inside the window (it answers `"Number"` while `+0.0` answers `"int"`); `"uint"` **never appears** (`uint(5)` is `int`, `uint.MAX_VALUE` is `Number`) even though `5 is uint` is true. A `Dictionary` answers `flash.utils::Dictionary` (still extending `Object`), and a `Vector.<interface>` element is spelled with its package (`flash.events::IEventDispatcher`), exactly like a class element | measured on `adl 51.4.1` (`temp/qcn/` Main/Main2/Main4-Main7/Main12: literals, variables, dynamic slots, array elements and computed doubles all answer by value; the 268435455 / 268435456 / 2147483647 window edges were each measured) | The window is **2^28**, not int32: AVM2 tags int atoms with three low bits in a 32-bit word, so its int probe saturates at `2^28` -- an int32 test would disagree with AIR for every int variable above it. Implemented in the tag-1 branch of `as_get_qualified_class_name` (`d == floor(d)` + window + a `signbit` test to exclude negative zero); `x is int` keeps its own int32 value-domain caliber (`as_v_is_int32`), which AIR itself answers differently. `GCT_DICT` answers the AS3 name for `qcn` while `qscn` keeps `Object`; an interface vector element now reads `reflectFqn` from the `interfaces` table; `describeType(1).@name` uses the same test (`int`) while `1.5`/`2^28` stay `Number` | ✅ Implemented (stage three hundred and thirty-four; `examples/reflection-name.as` + `unit: reflection/NumericNameCaliber`) |
| **`Math.round` is ES3's `floor(x + 0.5)`, not C's `round()`**: `round(-0.5)` is **+0** (C says -1), `round(-2.5)` is **-2** (C says -3) and `round(0.49999999999999994)` is **1** (C says 0, because x+0.5 first rounds up to 1.0 in double); `NaN` and `±Infinity` pass through unchanged | measured on `adl 51.4.1` (`temp/qcn/Main8.as`: 14 rounding samples plus the sign of `1/r`, compared line by line) | The `round` branch of `emitMathMethod` emits `floor((x) + 0.5)`. It is the **only** rounding caliber that differs: `ceil`/`floor` already agree with AIR on negative zero (`ceil(-0.5)` and `floor(-0.0)` are both `-0`) | ✅ Implemented (stage three hundred and thirty-four; `examples/math-round.as`) |
| **A class's interface set is every interface its supertypes declare**: `EventDispatcher implements IEventDispatcher`, so `new Sprite() is IEventDispatcher` and `x as IEventDispatcher` are true for every display object | AS3 reference (inheritance includes interfaces) + measured on `adl 51.4.1` (`temp/gprobe` B series) | `symbols.ts` records the built-in `EventDispatcher` as `implements: ['IEventDispatcher']`, and `info.implements`'s `[...super, ...own]` merge propagates it down the chain; **each class emits its own** interface vtables (slots resolve to the nearest implementation on the *runtime* class) while `as_iface_lookup` stays **shallow** and never walks `super` -- walking it would reach the parent's implementation after a subclass override (silent mis-dispatch) | ✅ Implemented (stage three hundred and thirty-three; fixes a real bug where AIR said true and we said false) |
| **When the receiver of a bracket read is an instance PROPERTY (accessor), the read is still a dynamic read on that value**: `base["nope"](...)` (`get base():TextureBase`) throws `ReferenceError #1069` on AIR, which the caller catches; treating `base` as a class reference is a **compile-time** error | AS3 reference (a bare name resolves to the class's own trait first — a property is a value) + measured on `adl 51.4.1`; triggered by Starling's `ConcretePotTexture.uploadAsync` | `varInScope` also accepts **instance accessors** (`findGetter`/`findSetter`, walking super), so the `chainRootIsValue` gate keeps a literal key from folding to the dotted form and the read goes through `as_dyn_get` | ✅ Implemented (stage three hundred and thirty-two; 7 pins in `unit: fqn/BracketAndShadowing` + section ⑧ of `examples/fqn-static`) |
| **A dynamic read resolves per chain level to the nearest declaration**, whatever kind of trait it is: the first level that declares the name (field / accessor / method) stops the walk, so **a base field never shadows a derived getter** | measured on `adl 51.4.1` (`f["parent"] === f.parent`; `File.parent` is a getter while `EventDispatcher.parent` is an internal link field) | `as_dyn_get` consults `props` → `getters` → `methods` at each vtable level and returns on the first hit, with **one chain back-edge**; the Proxy / `Object` / Array-subclass backing / `_dyn` fallbacks stay after the walk. `unit: reflection/DynGetTraitPriority` pins "the chain is walked once" so it cannot regress into "all fields of the chain, then all getters" | ✅ Implemented (stage three hundred and twenty-four) |
| Accessor properties can be **dynamically written** (`o["alpha"] = v`, `o:Object`) | AS3 reference | The vtable head carries a `setters` reflection table; `as_dyn_set` checks props then goes through setters before falling back to a dynamic slot | ✅ Implemented (stage eighty-nine / nineteen) |
| **A dynamic write to a name that exists but cannot be assigned has its own error** (measured on `adl 51.4.1`): a read-only accessor (own or inherited) → `ReferenceError #1074 "Illegal write to read-only property <key> on <receiver class>."`; a method name → `ReferenceError #1037 "Cannot assign to a method <key> on <receiver class>."`; neither (a genuinely unknown name on a sealed class) → the existing `#1056 "Cannot create property …"`. All three name the **receiver's** class (writing `type` on a `ScreenMouseEvent` reports `ScreenMouseEvent`, even though `Event` declares it) | AS3 reference + measured on `adl 51.4.1` (`temp/smeprobe/adl4.txt`, ten cases) | `as_dyn_set`, right after the per-layer field/accessor walk and **before** the `_dyn`/Array/proxy fallbacks, consults the `getters` then `methods` reflection tables and raises `as_throw_readonly_set` / `as_throw_method_assign` (both reported against `hv->fqn`); a statically typed write is rejected by codegen with `cannot assign to read-only property 'X' of 'Y'` (mxmlc's "property X is read-only") | ✅ Implemented (stage two hundred and fifty-eight; three pins in `unit: emit/ScreenMouseEvent` + `examples/screen-mouse-event.as`). **Closed in stage three hundred and twenty-five**: `Event.type`/`bubbles`/`cancelable`/`target`/`currentTarget`/`eventPhase` are private storage behind read-only accessors, so a dynamic write takes the same `#1074` path and a static write is rejected at compile time; the only **residual** is the three internal propagate flags (`cancelled`/`propStopped`/`immStopped`, in `TODO.md`) |
| Primitive values in `Object`/interface slots (`var o:Object = 1`) must be **auto-boxed**, and unboxed when read back | ES4 draft + `adl 51.4.1` 26-case truthiness A/B (`asaotui/probes/g9-adl/`) | `as_value_to_obj`/`as_obj_to_value` in pairs; each boxed type has its own `GCT_*` marker and `gc_scan` branch | ✅ Implemented (stage eighty-nine / nineteen, including boxed `Boolean`/`Function`) · ⚠️ **condition contexts AND `Boolean(o)` unbox first** (stage two-hundred-forty-eight closed the `Boolean()` entry point): a boxed `false`/`0`/`NaN`/`""` is a **non-NULL object**, so a pointer test calls it true; after the fix both arms agree **26/26**, pinned by `examples/object-truthy.as` + `unit: emit/ObjectTruthy` |
| **A one-argument class call `Type(expr)` is not a C cast**: the native Error family (`Error`/`TypeError`/`RangeError`/`ArgumentError`/`SyntaxError`/`ReferenceError`/`DefinitionError`/`VerifyError`/`EvalError`/`URIError`/`UninitializedError`/`SecurityError`), `RegExp` and `Namespace` **construct** (equivalent to `new`: `TypeError(5).name == "TypeError"`, `RegExp("a").source == "a"`, `Namespace("u") is Namespace`), while the `flash.errors.*` subclasses (`IOError`/`EOFError`/…) and **user Error subclasses** -- and every other class -- are a **runtime coercion** (`null`/`undefined` → `null`, an instance of the class or a subclass → that very instance, anything else → `#1034`) | AS3 reference (the `Object`/`Error` constructor family) + `adl 51.4.1` measurement (`temp/errcall`·`errcall4`·`errsub`·`errnew`; the constructing set is an **explicit name table**, **not** the superclass chain -- every subclass measured coerces) | `constructsOnCall()` in `emit.ts` splits the two: construction goes through `emitNew(...)`, everything else through **`((T*)as_v_req_inst(box(arg), &T_vt, "fqn"))`** (the **same** runtime rule a dynamic value landing in a typed slot uses, not a second implementation). **Never** emit a bare pointer cast -- `(Error*)("msg")` boxes a string body as an object, so the first `catch (e:Error)` reads it as a vtable and **SIGSEGVs** (the real root cause of acme-app's "crash on close"; **473 sites** of no-`new` `Error(` in the repo; the no-`new` `Date(…)` is **refused loudly at compile time** per §2.5, since `Date.toString` is a pre-existing gap) | ✅ Implemented (stage one-hundred-fifty-two; `examples/error-call.as`, 38 assertions, 38/38 PASS on the adl side + unit group `unit: emit/ClassCall`, 16 pins) |
| **`new RegExp(<uncompilable pattern>)` does not throw; it yields a never-matching object** (ES3 says SyntaxError, AIR does not): the object still exists, `source` is verbatim, `test`→`false`, `exec`→`null`, and `String.replace/match/search` behave as "no match" | AS3 reference + avmplus source: `core/RegExpObject.cpp::completeInitialization` calls `RegExp::compile()` (`core/RegExp.cpp` stores the PCRE2 error into `*errorptr`) and **never reads it back**, leaving `m_compiledData` null ⇒ `exec()` takes the PCRE1 branch, gets `PCRE_ERROR_NULL` ⇒ `< 0` ⇒ no match | Never throw at construction: `RegExp_ctor` only records `as_regex.err`, and every consumer must **check err first** (`as_regex_search` starts with `if (re == NULL \|\| re->err) return -1;`, same for `RegExp_exec`/`RegExp_test`) — otherwise the zero-instruction program "matches at offset 0". Also: a **stray top-level `)` must be a compile error** (PCRE2 `unmatched closing parenthesis`); a sequence compiler that silently stops there degrades to "matches the empty string everywhere", so `replace` would splice the replacement between every pair of characters | ✅ Done (`examples/regexp.as`, 14 assertions + unit group `unit: runtime/RegExpInertConstruction`, 8 pins). Real-app evidence: talkmed-meeting's real-time translation calls `AISubTitleSetupWindow.sqliteEscape`, which builds `new RegExp("[")` for **every** recognised sentence; the thrown `SyntaxError` aborted the recognition message, so subtitles never appeared |
| If AS3 defines a builtin property as an **accessor** (e.g. `ByteArray.length`), assignment must trigger the side effect (reallocation) | AS3 reference | Register in both `fields` (needed by the C struct) and `getters`/`setters`, hand-writing the getter/setter | ✅ Implemented (stage eighty-nine / nineteen) |
| Constructor arguments (including side effects) are **evaluated once** (`new XML(ba.readUTF())`) | ES4 draft | A single-evaluation C helper (`as_xml_parse_str_checked`), without temporary hoisting (which would change evaluation timing inside short-circuits/ternaries/loop conditions) | ✅ Implemented (stage eighty-nine / nineteen) |
| GC: pointers written to **freshly allocated GC blocks** (especially a growing `memcpy`) must be re-grayed | This project's GC invariant | `gc_write_barrier`/`gc_write_barrier_value`; see [`gc.md`](gc.md) §6.5.1 | ✅ Implemented (Dijkstra write barrier for stage-fifty-seven GC-4 incremental marking; `src/runtime.ts`'s `gc_write_barrier`/`gc_write_barrier_value`, design in [`gc.md`](gc.md) §6) |
| `Context3DClearMask` is a **uint bitmask** (COLOR=1/DEPTH=2/STENCIL=4/ALL=7), not a string | AS3 reference (adl measurement, `temp/refcheck/Mask.as`) | `intConstClass('Context3DClearMask', {...})`; `clear(..., mask)` ANDs bitwise | ✅ Implemented (stage eighty-nine / twenty; `intConstClass('Context3DClearMask', {COLOR:1, DEPTH:2, STENCIL:4, ALL:7})` in `src/symbols.ts`, `examples/stage81.as` asserting adl's measured values) |
| `Context3D.clear(..., depth, stencil, mask)`'s `stencil` is the **stencil clear value** (Starling uses `DEFAULT_STENCIL_VALUE=127`, not 0) | AS3 reference + Starling `Painter`/`RenderUtil` | The clear value must be forwarded layer by layer to the rendering backend (`as_s3d_clear` → `clearStencilValue`); hard-coding 0 breaks the whole scene's masking | ✅ Implemented (stage eighty-nine / twenty; both native `vendor/stage3d_glue.mm` and web `vendor/stage3d_webgl.cc` forward the clear value layer by layer — before `v0.3.116` it was hard-coded to 0, which once left Starling's `Masks` scene entirely blank) |
| Stage3D clip space is **Y-down**, opposite to Metal (Y-up) ⇒ the geometry winding is overall reversed, and `cullMode=Back` would cull the faces that should be kept | Backend adaptation (not an AS3 semantic difference, but likewise "must not be silently passed through") | `setFrontFacingWinding:MTLWindingClockwise` per draw; `FRONT_AND_BACK` ≈ Metal `None` (no culling) | ✅ Implemented (stage eighty-nine / twenty; native sets `setFrontFacingWinding:MTLWindingClockwise` per draw, web inverts clip-space Y at the GLSL vertex level + `glFrontFace(GL_CCW)`) |
| Per-draw state setters (`setDepthTest`/`setStencilActions`/`setSamplerStateAt`) are called every batch ⇒ **compare first, then mark dirty** | Performance invariant (not semantics) | Blindly rebuilding `MTLDepthStencilState`/sampler on every call = one driver-object allocation per draw, dropping rendering to unusable | ✅ Implemented (stage eighty-nine / nineteen, 8 allocation sites) |
| `DisplayObject.transform.matrix` and `x/y/rotation/scaleX/scaleY` are **two views of the same transform**: the getter **returns a copy** (mutating it does not touch the object), the setter **decomposes the matrix back into fields** | AS3 reference + `adl 51.4.1` measurement (`temp/xformcmp/Probe.as`, 25 cases; `adl` writes `/tmp/xform_adl.txt`) | Read = **synthesize a fresh `Matrix`** from the fields plus the skew residue (`Matrix_new`); write = decompose back into fields via `rotation=atan2(b,a)`, `scaleX=hypot(a,b)`, `scaleY=hypot(c,d)` (negative when `det<0`), leaving undecomposable skew in a residue slot; `X.transform.matrix = m` used **as a value** yields `m` (including chaining) | ✅ Implemented (stage eighty-nine / seventy-six). Measurement highlights: assigning `get()->rotate(30deg)` to an object at `(90,18)`, adl lands at `(68.94228634059948, 60.58845726811989)`; `[2,0.5,0.4,3,11,13]` → `rot=14.036…`, `sx=2.061…`, `sy=3.026…`; a zero matrix → `rot=0/sx=0/sy=0` and round-trips; zero-determinant and assign-as-value are both aligned. **Known divergence** (affecting only the **field-decomposition choice**; the matrix round-trip and rendering are both exact): pure flipX and "zero first column with non-zero first row" — see `TODO.md`'s leftover table (with evidence that adl contradicts itself) |
| **Display-list add/remove events match AIR verbatim**: `addChild`/`addChildAt` dispatch `added` (`bubbles=true`) → `ADDED_TO_STAGE` (`bubbles=false`, **one per object of the whole subtree**, parent first); `removeChild`/`removeChildAt` dispatch `removed` (bubbling, **while the child is still listed in the parent** — a handler sees the old `parent`/`numChildren`/`getChildIndex`) → `REMOVED_FROM_STAGE` (subtree); a container **off the stage** dispatches only the non-stage events; `childAdded`/`childRemoved` are **never** dispatched by the player; `addChild` of an object that **already has a parent** dispatches `removed` (+ subtree `removedFromStage`) through the **old** parent first, and only then `added` | AS3 reference (`Event.ADDED`/`Event.REMOVED`) + 10 verbatim `adl 51.4.1` measurements (`temp/dlprobe/`) | `DisplayObjectContainer_addChild`/`addChildAt`/`removeChild`/`removeChildAt` + `as_disp_stage_walk` (pre-order subtree, `as_is` to detect a container) + `as_on_stage` (**no `ASC_root_stage` fallback**: an orphan Sprite is not on the stage in AIR, so `addChild` on it dispatches no `addedToStage`); `removeChildAt` delegates to `removeChild`, so the event sequence and the re-entrancy guard cannot drift between the two entry points; during `removed` the child is **not** detached yet and is re-found by identity afterwards (a handler may re-parent in place — `ViewControl.removeAt()` disposes itself from that very event), the parent pointer being cleared only while it is still ours. **Never** test "on stage" with `DisplayObject_get_stage != NULL` (it falls back to the root Stage for orphans, which would treat an off-stage container as on stage) | ✅ Implemented (stage one hundred and fifty-five; `examples/displaylist-events.as` 10 cases verbatim against adl + unit group `unit: display/ListEvents`, 6 pins) |

| **Listener registration identity and the target phase**: ① `addEventListener` is **idempotent** -- "the same listener" means the same function + the same receiver + the same `useCapture` (the very same closure added twice runs once; `this.m` added twice -- two distinct closures over one method+receiver -- also runs once, so the test is **fn + env**); add twice + `removeEventListener` once ⇒ **zero** runs; `removeEventListener` is likewise bucketed by `useCapture` (removing with `false` does not detach the one registered with `true` on a parent). ② **`AT_TARGET` consults the non-capture list only** -- AIR's capture phase walks from the root down to the target's **parent**, so a `useCapture` listener registered on the target itself **never** runs (capture-only on a bare dispatcher: 0 runs; dispatching from `c` on a `p→c` chain: `p.cap@1, c.bub@2, p.bub@3`) | AS3 reference (`EventDispatcher.addEventListener`'s "the same listener is not added twice" + the three-phase definition) + **9 two-sided `adl 51.4.1` measurements** (`temp/dupprobe/`, `result.txt`) | `EventDispatcher_addEventListener` in `emit.ts` scans the existing entries before pushing (`a->fn == listener->fn && a->env == listener->env` ⇒ `return`); `as_disp_target` queries `as_listeners_get(..., false)` only, the capture list being consumed solely by the ancestor walk (`as_disp_phase(event, ancestors[i], true)`). **Never** append blindly: duplicate entries make a handler run twice, and `removeEventListener` removes just one of them, so the leftover **keeps running after this event has ended** (real app: `ViewControl`'s subclassed `ADDED_TO_STAGE` installs `MOUSE_DOWN` again ⇒ two stage `mouseMove`/`mouseUp` pairs, one `mouseUp` detaches a single pair, and the leftover pair keeps setting the scrolled container's `mouseEnabled=false` ⇒ the drag never springs back) | ✅ Implemented (stage one hundred and sixty-one; `examples/listener_identity.as` 9 cases + unit group `unit: emit/ListenerIdentity`; 6 of those cases went red before the fix) |

| **The class half of the `#1063` qname comes from the receiver's RUNTIME class** — the nearest class in the super chain that declares the method; the static type plays no part (`var a:A = new B()` reports `B/m`; `var c:C = new C()` with `m` declared only in `A` reports `A/m`; a Sprite's inherited `dispatchEvent` reports `flash.events::EventDispatcher/dispatchEvent`; an interface-typed reference to `W implements IFoo` reports `W/n`) | AS3 reference + 18-form dual-side measurement on `adl 51.4.1` (`temp/qname/`, reading `adl-out.txt`) | `as_method_owner_fqn(recv, name)` starts at `((as_object_header*)recv)->vtable` and walks `as_vtable_header.super`, searching each level's **own** `as_method` name table (first hit is the declaring class); `as_fn_arity_error_recv` uses it to build `<owner>/<member>` and falls back to the static qname passed in when the walk finds nothing. **No new metadata**: class objects already carry `super` + `fqn`, and the per-class method name tables were already emitted. Both the bound-method thunk and the interface-method thunk take this path (`env` is the receiver) | ✅ Implemented (stage 327; `examples/fn-qname.as`, 12 runtime assertions + unit group `unit: emit/FunctionArityQName` with 14 pins). **Two forms deliberately not verbatim**: AIR prints `Function/<file>.as$N:anonymous` for an anonymous closure, where `N` is a **per-file method index** (measured: the first is `$0`, then `$2`/`$3` — `$1` was taken by a named sibling function), so it is unreproducible by construction ⇒ we keep `Function/anonymous`; a package-level function value is rejected outright by `mxmlc` (Access of possibly undefined property), so AIR's form cannot be measured ⇒ we keep `Function/<name>`. **Also fixed**: a nested **named** function used to be emitted as anonymous (`Function/anonymous`) while AIR prints `Function/inner`; it now uses its declared name |
| **`String(Number)` must emit the shortest decimal that READS BACK**: fixed notation can need more DECIMALS than a double's 17 significant digits (leading zeros after the point eat into them) — 1.2e-4 only round-trips at 20 places | ECMAScript `Number::toString` + a 9-value dual-side measurement on `adl 51.4.1` (`temp/rtprobe2/`, `rt2-out.txt` vs `rt2-ours.txt`) | `as_str_from_double`'s binary-search interval gains one decimal per decade below 1 (`t < 1` → `hi++`); the predicate and the format strings are untouched (still `%.*e`/`%.*f` + the `strtod` round-trip test), so every output that already round-tripped is byte-identical. `String(0.00001*12)` printed `0.00012000000000000` (a string that parses to a **different** double) and now prints `0.00012000000000000002`, verbatim AIR | ✅ Implemented (stage 328; `examples/num-to-string.as` asserts the round-trip of 9 values + the widened interval is pinned in `unit: runtime/Dtoa`). **AIR is deliberately not copied in three cases**: on DBL_MAX / `1e+100` / `1.0000000000000002e-5` the string AIR prints does not read back; all nine of ours do |
| **`is int` / `is uint` are value-range tests, not type identity**: an `int 5` is both, an `int -1` is int but not uint, a `Number 5` is both, a `Number 5.5` is neither, `2^32` is not uint, `null` is neither; a `*` slot follows the same rule | AS3 reference + 13 forms measured on `adl 51.4.1` (`temp/rtprobe2/Lit.as`, `lit-out.txt`) | For a numeric operand the emitter calls `as_num_is_int32((double)x)` / `as_num_is_uint32(...)` (`floor`-equal + range); for a `*` operand it calls `as_v_is_int32` / `as_v_is_uint32` (numeric tag first, then the range). `is Number` stays a tag test. The old static-type fold answered false for `int 5 is uint` and true for `Number 5.5 is int` — both opposite to AIR | ✅ Implemented (stage 328; `examples/num-to-string.as` covers int/uint/Number operands and literals) |
| A digit-only integer literal is typed by its **value**, not its spelling: `<= 2^31-1` is `int`, `2^31..2^32-1` is `uint`, `>= 2^32` is `Number` | AS3 reference + measurement on `adl 51.4.1` (same `Lit.as`: `2147483647` passes both `is` tests, `2147483648` is not int, `4294967296` is a Number) | `emit.ts`'s `case 'Num'` splits on `expr.isInt` + value: `int` emits a bare decimal, `uint` emits `<v>u`, `Number` goes through `formatDouble`. **The old rule declared every digit-only literal an `int`** ⇒ `3000000000` became a NEGATIVE int and `is uint` answered false, and `123456789012345680000` was printed as a C integer constant that clang rejects ("integer literal is too large to be represented in any integer type") — valid AS3 that would not compile | ✅ Implemented (stage 328; `examples/num-to-string.as`, compiled and run) |
| **Implicit coercion is refused exactly where mxmlc refuses it**: a `*` source, an `Object` target and a `Boolean` target are the permissive corners; the numeric family interconverts but does **not** meet String; every other pair needs a real subtype relation (`Object→Array/Number/String`, `DisplayObject→Sprite`, `XML→XMLList` are all errors) | Measured with `mxmlc 51.4.1`: the 12-target × 10-source matrix in `temp/coerce/`, `Q.as` (the `return` position) and `X.as` (the E4X exception) | New `checkImplicitCoercion`, called only at the **declared-type coercion points** (variable initializer, assignment to a declared slot, `return`, field/static initializer). It is NOT inside `convert()`: that is also the internal unification path (merging ternary branches), where it turned `cond ? "s" : 5` into a hard error. E4X exception: XML/XMLList→String is allowed (measured). Interface targets are deliberately unchecked (our built-in interface tables are narrower than playerglobal's, so a verdict there could reject valid AIR code). **Argument-position class gate (stage 470)**: `emitArgs` argument binding also calls `checkImplicitCoercion` for **class (`object`) targets** — an unrelated-class argument (`String→File`) used to be pointer-cast by `convert()` and dereferenced as a `File*` at run time ⇒ 0xC0000005 (CutPilot R4); the object-target branch also gains "a non-Object class rejects scalar/unrelated sources" (`record`/`dict`/`interface` sources stay permissive). **Surgical: only class pointer targets are gated** — scalar targets keep `convert()`'s legitimate run-time coercions (the `Error.message` Object slot, the geom no-new conveniences, Object→Number ToNumber); those are not pointer casts and are unrelated to the segfault (mxmlc calibration `temp/coercearg/mx/`) | ✅ Implemented (stage 329; 5 negative + 4 positive pins in `unit: diagnostics/Codegen`; stage 470 adds the argument-position class gate + 8 pins, 81 in the group). The check immediately classified two of our own examples as invalid AS3 and they were rewritten: `var removed:Sprite = s.removeChildAt(0)` → `DisplayObject`, `var s0:String = emptyList` → `String(emptyList)` |
| **A script-level assignment to an undeclared name creates a global** (non-strict): after `gvar = 42;` the name reads back, starting at `undefined`; **class/package scopes stay strict** (the same statement inside a class method is a hard error) | The **strict half** was measured on `mxmlc 51.4.1` (`temp/implicit/`: `gvar = 42` inside a class method reports "Access of possibly undefined property gvar"); a frame script (the **non-strict half**) cannot be produced by mxmlc at all — timeline scripts only come out of a `.fla` — so it follows ES3's own rule. This is the one place where the referee is the spec, not an adl reading | `collectImplicitGlobals` scans by **fnDepth/withDepth**: script-level assignments always count, inside a closure only assignments **lexically inside a `with` body** count (a bare closure assignment is a local, not a global), and each hit registers as a `*`-typed module variable initialized to `(as_value){5,…}` (**undefined**, not the `*` default null — AS3's `===` tells them apart). Names bound to a function, a class or a core class are excluded (moduleScope is consulted before those tables, so registering would shadow the real binding). A `with` body writing a name the object does not have falls through to the same slot (ES3 gives the reference to the `with` object only when it HAS the property), and it is **visible across closures** (`temp/with3n`: closure A's with body writes, closure B's with body reads it — measured on AIR as a module-level shared slot, not a closure local) | ✅ Done (stage 330 script level / stage 345 function bodies; 5 assertion groups in `examples/implicit-global.as` + 3 implicit-global assertions in `examples/with-fn-class-regexp.as` + 6 pins in `unit: emit/ImplicitGlobal`) |
| **`TextFormat`'s member table is AIR's full table (19 fields) and its constructor takes AIR's 13 parameters IN THE SAME ORDER** | Same-source dual-side measurement on `adl 51.4.1` (`temp/implicit/Main.as`: one file compiled by mxmlc and by us, every field read back once) | Added `url`/`target`/`indent`/`blockIndent`/`bullet`/`display`/`tabStops`; the constructor is now `font,size,color,bold,italic,underline,url,target,align,leftMargin,rightMargin,indent,leading`. **The old 6th parameter was `leading`, AIR's is `underline`** — the same call meant two different things, so the one 6-argument call site in `examples/textrich.as` was rewritten as an explicit `lf.leading = 8`. The C side (`TextFormat_ctor`/`TextFormat_new`) grew to 13 parameters and `clone`/`empty` carry the new fields | ✅ Done (stage 331). **Still open**: a zero-argument `new TextFormat()` is all-null in AIR and merges field by field when assigned to `defaultTextFormat`; we still fill in this build's historical defaults — see the row below |
| **`Vector.<T>(v)` with the SAME element type is the identity conversion** (`Vector.<Number>(nv) === nv`, write-through visible; Number / int / String / Object / class / nested Vector alike), and **a different element type still copies element by element** (`Vector.<Number>(intVec)`, `Vector.<int>(numVec)`) | Measured on `mxmlc` + `adl 51.4.1` (`temp/vec-cast/`) | The emitted `as_vector_<T>_coerce_any` first checks `v.tag == 4 && v.ptr != NULL && as_heap_kind(v.ptr) == GCT_CUSTOM && *(void**)v.ptr == (void*)as_vector_<T>_mark` and returns the original pointer; everything else (other element types, Array, objects) still converts element by element | ✅ Implemented (stage 500; `examples/vector-coerce.as` + unit group `vector/Coerce`) |

---

## 3. Decision Divergence Points (Need Project-internal Resolution)

| Divergence | AS3 semantics | Current approach | Recommendation |
|------|---------|-----------|------|
| `var x;` (untyped, no initializer) default type | `*` (any) / `undefined` | Untyped still treated as `int` (`symbols.ts` convention); explicit `*` is modeled as `any` (`as_value` boxing) | **Keep as-is** — untyped defaults to `int` is a minimal convention; but since stage fifteen, assigning a reference type to an inferred `int` throws `CodegenError` instead of silently truncating |
| **An `Error` instance's `.message`** | AIR performs **no conversion at all**: the argument is stored verbatim in an **untyped** slot (`Error(5).message === 5`, `Error(null).message === null`, `Error(undefined).message === undefined`, `typeof` follows the original value; it only stringifies when **used**) | Converted at construction into a `char*` String slot (`NULL` → the literal `"null"`) ⇒ `Error(5).message` is `"5"` (a String), `Error(undefined).message` is `"null"` | **Keep as-is (registered in the `TODO.md` legacy table)** -- switching to an `as_value` slot would ripple into hundreds of `e.message` read sites across the repo (dynamic boxing + a new `#1009` surface), whereas the String slot is exactly what keeps `e.message` **never `NULL`**, avoiding the downgrade of AIR's `#1009` into `strlen(NULL)` |
| `Object(null)`/`Object(undefined)` and `typeof <XML>` | AIR: the former yields a **new empty Object** (not `null`), the latter yields **`"xml"`** (E4X has its own typeof case) | ✅ Aligned (stage one-hundred-sixty-four, v0.4.135): `Object(null|undefined)` goes through the new `as_obj_conv` (null/undefined -> a fresh empty Object, everything else the **value itself**, so `new (Object Class)(5) === 5`); `typeof` gained an XML/XMLList case both in the static fold and in the two runtime dispatchers `as_v_typeof`/`as_ptr_typeof` | **Nothing to do** -- ground truth is the `adl 51.4.1` numeric oracle (`temp/d31probe/`, eight same-source outputs byte-identical line by line); pinned by `examples/typeof-xml.as` + `examples/object-box.as` section 7 + `unit: e4x/TypeofXml` (6 nails) |
| `Number` default value | `NaN` | ✅ Fixed (`defaultInit` outputs `NAN`) | No action needed |
| `%` zero divisor with the result landing in a **dynamic** type use site (`var x:* = a % 0`) | `NaN` (a `Number`) | the guarded int/uint `0` (before the guard it was UB: `-O2` folds to the dividend `5`, and wasm traps) | **Keep as-is** — emitting `NaN` would require turning `int % int` into `double` wholesale, but then `7 % 3 is int` would become false (adl measures it **true**), making the static type less faithful; a zero divisor is itself an app defect, and AS3 also yields 0 at int/uint receipt sites (including `var r:int = 5 % 0`) |
| **Frame-rate contract** (presentation tick vs logical frame rate) | `Stage.frameRate` is the **logical frame rate**: `ENTER_FRAME` dispatches at that frequency and **does not follow the display refresh rate** — measured on adl in stages sixty-one/sixty-two: after moving the window to a 50 Hz external display, adl's FPS readout is still about **120** (animation speed maintained via delta time), whereas our implementation's readout drops to **50** | **Follows vsync**: native enables `SDL_RenderSetVSync(1)` so `SDL_RenderPresent` blocks until the refresh period; web paces by **whole ticks** (`skip = round(1000/frameRate / rAF period)`, presenting one frame per `skip` vsyncs, stage eighty-nine / twenty-nine). So the frame interval is always an integer multiple of the refresh period, and a `frameRate` above the refresh rate is capped to the refresh rate (stages forty-seven/sixty-one/sixty-two) | **Keep as-is** — on a 50 Hz panel this is the only physically correct approach without beat frequency (disabling vsync to chase 120 fps produces a 120-vs-50 beat, with frame intervals swinging between 8/20 ms → judder); native and web are now consistent, and **this is a presentation contract, not an AS3 semantic** (the `frameRate` read-back value, the `ENTER_FRAME` callback behavior, and delta-time-driven animation speed are all still correct). **The cap is now governed by `Stage.vsyncEnabled`** (landed in stage one-hundred-twenty-nine; AIR has this writable switch, measured default `true`): when `true`, cap as in the table; when `false`, **drop the cap** and tick at the requested `frameRate` (AIR: "the player does not wait for the display's vertical refresh") — i.e. the beat-frequency tradeoff this row could formerly only "keep as-is" is now handed back to AIR's own escape hatch. **The visible contract difference** is only in two places: (a) rates the panel cannot produce are quantized to the nearest integer fraction (on a 60 Hz panel `frameRate=24` → 20 fps; see also [`html5-web.md`](html5-web.md) §6.4); (b) the FPS readout is "presented frames" rather than adl's "`ENTER_FRAME` dispatch count". Fully aligning with adl would require decoupling the **dispatch count** from the **present count** (dispatching `ENTER_FRAME`/timers on wall-clock deadlines while still presenting once per vsync), at the cost of introducing a new semantic surface of "multiple dispatches within one frame" or "dispatch out of sync with presentation" (the `gc_step()` safepoint at the head of `Stage_dispatchFrame`, `as_timer_tick`, and dirty-rect/incremental repaint would all need re-verification) — not worth the benefit, so explicitly not done |
| **Frame dispatch under multiple windows** (the scope of `Stage.frameRate`) | `Stage.frameRate` is **one value for the entire application** (AS3 reference: changing any `Stage` affects all `Stage`s; `adl 51.4.1` measurement: after setting the main window to `4`, a newly opened `NativeWindow.stage.frameRate` also reads 4), and `ENTER_FRAME`/timers/`MovieClip` each advance once per **application frame** — **not multiplied by the number of windows** | ✅ Aligned (stage eighty-nine / seventy-three): the generated C has only one `static double ASC_app_frame_rate`, and every `Stage`'s `frameRate` accessor proxies it; `vendor/window_glue.cc`'s `sk_run_loop` runs **one application frame** per tick (one rolling deadline + one `on_frame` + marking each visible window dirty), after which each window only does its own rasterization and presentation | **No action needed** — before the fix there were two independent deviations: `NativeWindow_ctor` hard-wrote `stage.frame_rate = 24` (mistaking "the value at the time of the application" for a per-window default), and `Stage_dispatchFrame` ignored the passed-in Stage and broadcast to the process-wide `as_ef_objs` while the glue **called `on_frame` once per window** (N windows = N broadcasts; measured main 120 + 2×24 = **168**, matching the user's screenshot). Now pinned by 5 nails in `[native-window]` (31 → 36 items) |
| **`Stage.frameRate`'s default and the `[SWF]` metadata** | Before any assignment it is **24** (measured on `adl 51.4.1`: `stage.frameRate` inside the document class's constructor reads 24); `[SWF(frameRate = N)]` on the document class (acme-app's `src/Main.as:105` carries `frameRate = 60`) is the **initial application value**, which later `stage.frameRate = x` assignments change; writes are **clamped to 0.01..1000** (measured: `-5`/`0` -> 0.01, `2000`/`1e9` -> 1000, while `0.005`/`0.01`/`12.5`/`1000` pass through verbatim and `NaN` is kept) | ✅ aligned (stage one-hundred-forty-eight): the parser records `[SWF(frameRate=...)]` in `Program.swfFrameRate` (all three spellings `60` / `"60"` / `12.5` are accepted), codegen seeds `ASC_app_frame_rate` from it, defaults to 24 and applies the same clamp; `Stage_set_frameRate` clamps and passes `NaN` through, and the window pacer guards with `if (!(fr > 0.0))` (`NaN` fails both `<=` and `>`, so only a negated comparison keeps the deadline from becoming NaN) | **Nothing to do** |
| **The `flash.net` network-loading surface** | AIR's `URLLoader`/`URLRequest` support the `http`/`https`/`file`/`app-storage`/`app` schemes, GET/POST (any method and any request header within the application sandbox), 7 events (`complete`/`open`/`progress`/`ioError`/`httpStatus`/`httpResponseStatus`/`securityError`), `bytesLoaded`/`bytesTotal`, and a real-abort `close()`; `URLRequestMethod` has 6 constants (GET/POST/PUT/DELETE/HEAD/OPTIONS) | This project is a **local-file reader wrapped in an HTTP-API shell**: a URL is always `fopen`ed as a filesystem path (`URLLoader.load`); `URLRequest.method`/`.data`/`.contentType` are writable but **never read** (**dead fields**); the four classes `URLRequestMethod`/`URLRequestHeader`/`URLRequestDefaults`/`URLStream` **do not exist**; `open`/`httpStatus`/`httpResponseStatus`/`securityError` are **never dispatched**; `close()` is an **empty function**; `bytesLoaded`/`bytesTotal` are missing; **GET/POST are entirely absent** (measured: after setting `method="POST"` + `data`, `load()` still reads the URL as a local path) | **An explicitly recorded gap (to implement, not "keep as-is")** — **its bulk was closed in stages eighty-nine / forty-eight through fifty-three** (A/B semantic surface and contract → forty-eight; G + native probe → forty-nine; build-layer `targets` → fifty; C core + D/E/F/H → fifty-one; AIR-fidelity correction + acceptance I → fifty-two; **`Socket`/`ServerSocket`/`XMLSocket` + static self-containment + proxy/cookie/HTTP-2 → fifty-three**; still remaining are preview2 `wasi:http`, AMF, `SecureSocket` TLS, `DatagramSocket`, see `TODO.md`'s leftover table). The full official API surface, current-deviation table, 8-stage roadmap, and acceptance plan are in [`flash-net.md`](flash-net.md) (whose **§4.1.2** gives libcurl's **integration method**: zero vendoring initially, using the system library directly; for static self-containment go through `build-tools/`→`vendor/`). **A (semantic-layer completion: constant classes/fields/`decode()`) + B (contract completion: `bytesLoaded`/`open`/`close` real abort) have no network dependency and are low-risk, recommended first** (eliminating **misleading** deviations like "setting `POST` does nothing" and "`close()` is an empty function"); **C (HTTP/1.1 + TLS client) onward is an independent re-engineering effort**, whose difficulty is HTTPS/TLS and the three-target fork (native socket / web `fetch` / WASI no-socket → honest `ioError`) |
| **Where async I/O executes and when it drains** | AIR is single-threaded + frame-driven: I/O really runs **concurrently** in the background and events are dispatched as soon as they arrive; `URLLoader`/`FileStream` dispatch `PROGRESS` (possibly multiple times, with a watermark) before the terminal event; `Loader.load()` dispatches `IOErrorEvent` for both an unreadable URL and a non-image payload (#2124 "Loaded file is an unknown type"), **not** `COMPLETE`, and data/content is only visible with the terminal event (`LoaderInfo.complete` = "dispatched when data has loaded successfully"); re-`load()`ing the same target restarts the load, and the old request no longer dispatches events | **Execution location**: native (macOS/Linux pthread) uses a 4-worker pool for genuinely background read+decode (`ASC_ASYNC_THREADS`); a worker never touches the GC heap, and input is copied to malloc on submit; the web/WASI/Windows targets are **synchronously inlined** (`as_async_submit` runs in place, only deferring events). **Drain timing**: results land in a malloc staging area and are only moved into AS3-visible state at the **next frame boundary** by the finish thunk (`Stage_dispatchFrame` runs `as_async_tick()` then `as_timer_tick()`); headless `tickTimers()` = wait for workers to drain + drain all DONE at once (keeping the routines deterministic). `PROGRESS` currently fires **only once** (`loaded == total`; the read is not chunked, so there is no intermediate watermark); `LoaderInfo.PROGRESS` is still not dispatched (what Starling listens for is `URLLoader`); `LoaderInfo.bytesTotal` is non-zero only at the terminal event | **Keep as-is** — (a) frame-boundary dispatch is the closest implementation of AIR's frame-driven model, and "enter the table → do not remove the job before the thunk has run" is a GC-root invariant (removing early means sweep clears it, measured SIGSEGV); (b) the only native-vs-web difference is "does read/decode occupy the main thread", and no web worker is a given tradeoff (under wasm's single-thread model, pthread needs COOP/COEP, see [`html5-web.md`](html5-web.md)); (c) a single `PROGRESS` is a direct consequence of "the read is not chunked"; reporting a watermark would require chunked reading (N reads + per-chunk retry semantics), not worth the benefit; (d) a pure C build has no decoder (`as_skia_image_decode_bytes_argb` is a stub returning NULL) → image loading reports IO_ERROR, and the successful-decode path is covered by the skia backend (native demo acceptance). See stage eighty-nine / forty-five and `examples/async-io.as` |
| `adl` quantizes `DisplayObject.x/y` to **1/20 px (twips)** | The AS3 spec **has no such contract** (an avmplus internal storage detail): `Matrix.rotate` computes `tx=68.94228634059948`, which becomes `68.9` once it comes back through `transform.matrix =`; `ty` likewise (`60.58845726811989` → `60.55`) | Keep full precision (`x/y` is just a `double`) | **Keep as-is** — twip quantization is an implementation detail, not spec semantics; replicating it would **lower** precision and truncate all layout values pointlessly; for verification use tolerances (`x/y ±0.05`, `rotation/scale ±2e-4`) rather than comparing literals. Also: adl's decomposition intermediates go through single precision (`scaleX 1.6` → `1.5999908447265625`), likewise an internal contract |
| **Hit-test edge tightness** (not a "half-pixel tolerance" but a position-dependent rasterization phase) | The AS3 spec defines a hit as "the point falling inside the object's **bounding box / shape**", but does not define the floating-point contract for the boundary | This implementation uses **strict geometry** (bounding box `l <= x <= r && t <= y <= b`, the same contract for the shape test, all `double`) | **Keep as-is; the difference is now measured to an upper bound** (stage two hundred forty-one, see §3.4) — adl's boundary carries a **position-dependent** sawtooth against the geometric edge: on the box side adl is **always looser** (-0.41…0.00 px), on the region side both signs occur (-0.11…+0.31 px), period ~0.5 px. It is a **pure function** (repeats / ascending vs descending sweeps / reordering / neighbouring queries all agree) yet **not a copyable rule**: sliding a 20x20 fill's left edge by 1 twip six times (`getBounds` confirms the edge really moved) makes adl report the **same** left boundary six times (it is pinned to an absolute grid). Replicating it would only inject half-pixel fuzz into hit testing, and the observable difference is ≤ half a pixel and confined to the "boundary ±0.5 px" band (a measure-zero set) ⇒ examples/regressions always assert with an **interior point** (e.g. `(328,142)` → local `(49.49,9.88)`). The old claim "only within ~0.05px of the edge" was overturned by this stage (it came from a single rotated square sampled in `temp/c1probe/`) |
| **AMF trait member order** | The member order in AMF3's `traits` is **unspecified** in the spec (member names and values appear in the same order and the reader pairs them by name; `describeType` also does not specify `variable` order) | This implementation uses **declaration order** (the generated `Class_amf_members[]`; deterministic and reproducible across builds) | **Keep as-is (measured and settled: no alignable target)** — the order on the `adl 51.4.1` side is **not** declaration order and is **unalignable**: ① declaring the same four members **in reverse order**, adl gives an order **verbatim identical** to the forward order (⇒ determined solely by the member-name set); ② the same SWF run three times is consistent (⇒ determined by the build artifact, not runtime randomness); ③ adding **one unreferenced class** to the source leaves the order unchanged, but adding **3 unrelated classes (referenced by `registerClassAlias`)** drifts the order of an **untouched** class `Mix` from `n1 u1 s1 o1 s2 i2 i1 b1` to `o1 n1 s1 u1 i2 b1 i1 s2`, and rebuilding from the restored source restores it (⇒ a byproduct of AVM2's internal trait/multiname table layout). Even adl itself cannot stay stable as the source evolves ⇒ **no alignable semantic target exists**; interoperability is unaffected (traits carry their member names). Evidence: `temp/a6probe/`, `examples/stage94e.as`, `test.ts` `[amforder]`. ⚠️ Hence stage ninety-four/four's "AMF3 byte-identical to `adl`" should be read as "the **encoding form of trait member names/values** is byte-identical" |

---

### 3.1 Editable Text and Keyboard (stage ninety-four · seven · C2 measurement)

The following are **AIR-internal implementation details** that the AS3 spec does not specify, but the two ends
must agree on to achieve zero cross-end difference; this implementation chooses to **replicate `adl` verbatim**
(rather than the "more reasonable" behavior). Reading it follows the same approach as §3's divergence points:
**keep as-is** or **record faithfully**.

| Divergence | Spec/intuitive behavior | `adl 51.4.1` measurement | This implementation |
|--------|--------------|------------------|--------|
| `setSelection(0, 0)` | "collapse the caret to 0" (isomorphic to `(n,n)`) | **no-op**: the existing selection is unchanged (reproduced 4/4 from four prior states) | replicated verbatim (`begin==0 && end==0` returns directly); `(3,3)`/`(0,1)` etc. take effect as usual |
| `Shift+Home` / `Shift+End` | symmetric: both "drag the selection + move the caret to the endpoint" | **asymmetric**: `Shift+Home` only drags the selection start to 0, **leaving the caret in place**; `Shift+End` extends the selection to the end of the text and **drops the caret to the end** | replicated verbatim (`as_tf_edit_key` special-cases the two separately) |
| `Shift+Delete` | equivalent to Apple's "cut" (delete the selection and write the clipboard) | **does nothing at all**: keyDown is **not dispatched**, text and selection unchanged (the paired keyUp is still dispatched) | replicated verbatim: swallow that keyDown when the input field has focus |
| `keyUp` under a menu accelerator | `Cmd+←/→/Z` are ordinary keys, so down/up should pair up | keyDown for letter/arrow keys does arrive (`ctrlKey=true`, and the caret really moves), but their **keyUp does not**; Cmd's own keyUp does arrive | replicated verbatim: under `mod & ASC_MOD_CMD`, the keyUp of any non-modifier key is swallowed |
| `new TextField().text` | returns `null` when unset | the **empty string** `""` (`.length == 0`) | give it an empty string at construction (giving C `NULL` would make `text == ""` false and dereference a null pointer for `.text.length`) |
| `new TextField().tabEnabled` | unrelated to editability, default `false` | follows `(type == "input")` only when `type` **really changes**; re-assigning the same value **does not touch** a manually changed value | default `false` (the original `true` was a misreading — the `true` in the probe came from the probe itself setting `type=INPUT`); and `type`'s **setter** replicates the linkage (writes `tabEnabled` only when the value really changes; re-assigning the same value does not overwrite a manual value) |

**Recorded approximations/gaps** (evidence and fix per item in `TODO.md`'s leftover table): the edit index is
by **UTF-8 byte** (AIR uses UTF-16 code units), `Tab`/`Shift+Tab` **do not do focus traversal** (the sole
unaligned point in the whole Ed2 round), `PageUp`/`PageDown` only dispatch without moving the caret, the
visible row/column for `Up`/`Down` under `wordWrap`, the IME composing state (marked text),
`restrict`/`displayAsPassword` are stored but inert, `MouseEvent.DOUBLE_CLICK` is never dispatched
(double-click word selection goes through an engine-internal reserved channel and does not produce a
`MouseEvent`). ⚠️ This section once had a **misjudgment**: C2 at the time wrote "mouse drag-selection only
works when `type='input'`" into the measured contract, but that was concluded after **only one synthetic
drag**; stage ninety-four/eight **overturned** it with a per-event probe (`Ed5`) — see §3.2 below.

---

### 3.2 Text Border and Mouse Selection (stage ninety-four · eight measurement)

Likewise an implementation detail that the spec does not specify but the two ends must agree on. **The key
point is a correction to one contract**: AIR judges "pressing inside a selection" not by "the closed interval
between character gaps", but by the **pixel highlight rectangle** — the highlight covers the pixels
`[x(begin), x(end))`, with the left edge inside and the right edge outside. In index terms this is the
**half-open interval** `[begin, end)`.

| Divergence | Spec/intuitive behavior | `adl 51.4.1` measurement | This implementation |
|--------|--------------|------------------|--------|
| Drag-selection gating | "only a truly editable field can have a selection" (C2 once allowed only `type='input'` on this basis) | a `dynamic + selectable=true` field **also** supports drag-selection, and after `mouseUp` `Cmd+C` can copy the selected text away | gating is only `selectable`; **typing** is still restricted to `input` (`as_tf_is_input`) |
| Drag anchor | anchor = the character where the drag started; the selection extends with the drag | `mouseDown` **collapses** the caret to the hit index and sets it as the anchor; during the drag `begin=min(anchor,idx)`/`end=max(anchor,idx)`/`caret=end` (forward and backward give the **same** selection) | replicated verbatim |
| "Pressing inside an existing selection" | judged by character gaps, both ends closed | by the **pixel highlight rectangle**: `idx >= begin && idx < end` (**left edge kept, right edge collapsed**, locked case by case in Ed5 steps 8/11a/13b/13c) | replicated verbatim (half-open interval) |
| Order of double-click word selection vs "pressing inside a selection" | if a double-click lands inside an existing selection, collapsing first and then selecting the word is harmless | the second `mouseDown` of a double-click goes through the "pressing inside a selection" branch first, and unless the pending-collapse state is disabled, the following `mouseUp` collapses **the word just selected** | clear the pending-collapse state when the reserved channel `wordSelect` bridges (`drag_tf`/`drag_anchor` promoted to file-scope statics) |
| `border` default / geometry | "a 1px border is drawn inside the box" (common UI intuition) | default `false`; four 1px fully opaque **non-antialiased** solid lines fall on the field box's **outer edge pixels** (`x∈{0,width}`, `y∈{0,height}`), so the `BitmapData.draw` source surface is `width+1 × height+1` | replicated verbatim: four **pixel-aligned filled rectangles** (not `stroke`, which would half-cover the outer edge pixels), with `as_render_bounds`/`draw` synced to +1; does not affect `textWidth`/`textHeight` |
| Bit width of the color properties | "`uint` is 32 bits, alpha should be preserved" (this implementation did not mask before C2) | all three color properties (`backgroundColor`/`textColor`/`borderColor`) are **24-bit RGB**: writing **discards the alpha byte**, which is also invisible on read-back (`0x8000FF00` → `0xff00`, `0xFFFFFFFF` → `0xffffff`) | write-mask `& 0xFFFFFFu` (rendering already uses a separate alpha argument, so only read-back is affected) |

**Recorded approximations/gaps**: with `scale != 1`, the border line width **scales with the object** (adl is
always 1 physical px; at `scale=1` the two ends are identical); the caret-position metric difference (adl
21/26 vs ours 18/23) is the same source as §3.1's font-metrics row. Evidence and fix per item in `TODO.md`'s
leftover table.

---

### 3.3 Built-in Signature Argument Alignment (stage ninety-five · whole-table measurement)

AIR's built-in parameter lists **cannot be copied from the documentation**: the AS3 reference pages omit real defaults (`DisplayObject.getBounds`, `IndexBuffer3D.uploadFromVector` show "no default" while `mxmlc` happily accepts the short call) and mis-describe others (`Context3D.configureBackBuffer`'s `antiAlias` looks optional but is **required**). The rule adopted here is therefore: **optionality (may the argument be omitted at all?) is decided solely by what `mxmlc 51.4.1` accepts** -- it reads the real traits in `airglobal.swc` -- while **the default VALUE is the one the documentation gives**. Method: for every built-in class, every instance method / static method / constructor, and **every argument count** `j = 0..n+1`, one cell is generated and fed to both `mxmlc` (acceptance) and this compiler (acceptance), then compared cell by cell (4964 cells; scripts, raw verdicts and per-class signatures kept in `temp/optarg/` and `temp/asdoc/`).

| Class | Symptom | Count | Examples | Disposition |
|-------|---------|-------|----------|-------------|
| A | AIR accepts, **we demanded the argument** | 300 → 0 | `ctx.drawTriangles(ib)`, `ctx.configureBackBuffer(1, 1, 0)`, `new NativeMenuItem()`, `hasOwnProperty()` | ✅ fixed: defaults added from the documented values (the `greq`/`gopt` parameter helpers) |
| B | **We invented defaults AIR does not have** | 48 → 0 | `g.moveTo(1)`, `m.rotate()`, `r.inflate(1)`, `p.normalize()`, `new ShaderData()` | ✅ fixed: required again (a tightening -- programs `mxmlc` rejects are no longer accepted) |
| C | We declare **extra parameters** (AIR forbids that many) | 9 → 6 | `File.moveTo`'s `force` (removed stage 298), `FileListEvent`'s `directory` (removed stage 299), `BitmapData.encode`'s `byteArrayOffset` (back to 3 params, stage 421) | the three named cases are fixed; the remaining 6 await a per-case C-side signature review |
| D | AIR accepts **more arguments** (`...rest` or a longer parameter list) | 27+ | `NetConnection.connect(…rest)`; `MouseEvent`'s constructor lacks `commandKey`/`controlKey`/`clickCount`; `TextFormat`'s constructor lacks 7 trailing parameters | left over (the C side must accept and ignore the surplus arguments) |
| E | The member is **not implemented at all** (unrelated to arity) | 3 | `BitmapData.floodFill`/`merge`, `SharedObject.name` | left over |

**Measured conclusions** (classes A and B are now zero cell by cell; C/D/E are itemised):

1. `Context3D.drawTrianglesInstanced`'s parameter order is `(indexBuffer, numInstances, firstIndex = 0, numTriangles = -1)` -- `numInstances` comes **second**, unlike `drawTriangles`' `firstIndex`-second order. Ours was wrong too, so AIR's legal two-argument call `drawTrianglesInstanced(ib, 3)` was read as `firstIndex = 3` (a silent geometry bug); the parameter order **and** the C-side signature are now aligned, and a pin asserts that the two-argument call emits `numInstances`.
2. `Object.hasOwnProperty()`/`propertyIsEnumerable()` accept the **empty** call (`mxmlc` raises nothing), so their parameter may be omitted and defaults to null; both are declared once on `Object` and inherited by every class, and the first audit misread the 145 inherited copies as 145 independent defects (one edit at the declaring class is enough).
3. `Stage3D.requestContext3D`'s parameter is called `context3DRenderMode` and defaults to `"auto"`; AIR has a second parameter `profile = "baseline"` that this backend does not consume (left over).
4. **The documentation is not an optionality oracle**: copy the default VALUE from it, but measure optionality. By the same token, a parameter list that is **skewed** (shorter or longer than AIR's) is invisible to a sweep that generates cells from *our* parameter count -- class D only surfaced from a cross-check of documented parameter counts against ours.
5. **When a class value is called, the argument count IS the construct/coerce discriminator** (stage three hundred and fourteen). `flash.geom`'s `Point`/`Rectangle`/`Matrix`/`ColorTransform`/`Transform` are constructible **without `new`** in AIR (this compiler's deliberate leniency), but **the one-argument form is not a construction, it is a coercion**: `mxmlc` rejects `Point(1, 2)` with "Incorrect number of arguments. No more than 1 required" -- a class value used as a callable takes **at most one argument**, and that slot is the `Number(o)`/`String(o)`-style coercion. Measured on `adl 51.3.2`, `Point(o).x` reads the `x` of **that very object** (probe `temp/perf-b3/src/GeomProbe.as`, 40 lines byte-identical with AOT); the old code fed the one-argument form to `emitGeomConstructor` too, emitting `Point_new(as_v_to_number(o), 0.0)` so `.x` was permanently `NaN` and `.y` permanently `0` -- **no error, no warning**. Pinned by `unit: emit/ValueClassCoercion` (12 checks, 4 of which assert the generated C contains `as_v_req_inst(..., &Point_vt, "flash.geom::Point")` and not `Point_new(...)`; `Point(o, 3)` still constructs -- that leniency is not withdrawn).

---

### 3.4 The Hit-Test Boundary's Rasterization Fuzz Band (stage two hundred forty-one · three probe sets)

Two leftover-table rows ("the box still hits 0.25px outside the stroke's outer edge", "inconsistent within
~0.05px of the edge") had only one narrow piece of evidence ("2 of 42 compared rows differ"). This stage
measures it properly with `temp/hitprobe3/`; **the conclusion is that neither row needs replicating**, but
the **old magnitude was wrong** -- it is not a 0.05px/0.25px tolerance but a position-dependent sawtooth.

**Probe 1: the boundary is not a tolerance but an absolute-grid phase.** A `(100,100)` 20x20 fill's
boundary was swept on a 1-twip (0.01px) ladder; then the **left edge itself** was slid by 1 twip from
`100.00` to `100.25` (`getBounds` confirming the edge really moved each time), and adl reported the
**same** left boundary all six times (box `100.05`, region `100.20`). The boundary does not follow the
object -- it is pinned to an **absolute position**.

**Probe 2: it is a pure function.** The same query point asked six times, an ascending vs a descending
sweep, two passes, two objects interleaved with shuffled order, a third object queried in between -- all
identical. This rules out a "the previous query affects the next one" cache/state bug (which would have
made it a fixable defect rather than a platform contract).

**Probe 3: four-edge error matrix (upper bound).** 16 40x40 fills (left edges `200.13 + k*0.13`), each
edge swept ±1.2px in 0.01 steps, recording `boundary − geometric edge` (negative = adl looser):

| Edge / predicate | Deviation range |
|---|---|
| box left | −0.41 … 0.00 |
| region left | −0.11 … +0.31 |
| box top | −0.40 … 0.00 |
| region top | −0.40 … +0.25 |

On the box side adl is **always looser or equal** (shaped like a `floor` onto a 0.5px grid); on the region
side both signs occur (anti-aliased coverage judging shifts by a few hundredths of a pixel); the period is
about **0.5px**, with a longer drift superimposed. The same geometry under `-default-size 500 375` (stage
scaled into an 800x600 window, scale 1.6) and `-default-size 800 600` (1:1) measures the **same order** of
sawtooth ⇒ unrelated to stage scale / device pixels.

**Probe 4: interactive picking already asks about the content region** (the decisive evidence for the
third leftover row). Six real mouse clicks: a `Sprite` that paints nothing is not a target **anywhere
inside its own box but outside its children** (horizontal gap `(250,220)`, vertical gap `(210,260)`) --
`e.target` lands on the stage; a container that paints a backing plate **is** the target in the very same
gaps; a `Shape` (`Shape extends DisplayObject`, not `InteractiveObject`) can never be a target itself, and
the event goes to the nearest **interactive ancestor**. This matches this implementation's stage
two hundred thirty-three fix point for point; the pin is `examples/hit-pick-layer.as` (sections A/B/C/D).

**Ruling**: keep strict geometry; both leftover rows are closed as "a rasterization fuzz band on the
platform side that is not copyable", keeping only the **upper bound** in the table above. Replicating it
would need an absolute-grid table and would turn "edge miss" into an "edge hit" false positive. Our own
boundary rule (closed interval, stroke included) is pinned by `examples/hit-boundary.as` so that nobody
later changes it into a fuzzy test without knowing about this measurement.

---
### 3.8 `with` scoping, `in` membership, and `this` inside function values (stages 338-341, measured on adl 51.4.1)

All three answer "which layer does a name resolve in". Probes live in `temp/proxyany/` (`MainW.as` for the
`with` receiver matrix, `MainI2/3/4.as` for `in`, `wcap/Main{,2}.as` for closure capture, `thisbp/Main.as`
for `this`), each with an `ours*.as` mirror.

**1. `with` only rebases names.** `with (obj) { x }` gives the reference base to `obj` **only** when `obj`
actually has `x`; otherwise resolution falls back to the lexical scope (ES3). The receiver's member surface
therefore decides everything: Array / `Dictionary` / interfaces go through the runtime `as_dyn_*` path,
`String` / `Vector` use a compile-time closed set (names + the static emitters; write forms not yet wired,
tracked in `TODO.md`), and the **Function / class / RegExp receiver surfaces all landed in stage 345**
(evidence `temp/with3/`, Main1..14 probes + the `ourall.as` mirror, dual-side diff IDENTICAL):

- **Function receiver** (`with (f2)`): `length` = declared arity; `toString()` = `"function Function() {}"`;
  `call`/`apply` are methods **bound to the receiver** (arity 1; a missing argument reports the receiver's
  `#1063`); `valueOf()` is the function itself (`valueOf() == f2` is true); `hasOwnProperty('length'/
  'prototype')` = true, `propertyIsEnumerable` is always false; `prototype` is a **per-function** empty
  dynamic Object (two reads of the same function are identical, different functions are not -- cached by
  (fn, env) identity, the same keys the equality compare uses); `"call" in f2` recognizes exactly the eight
  members call/apply/length/toString/valueOf/hasOwnProperty/propertyIsEnumerable/prototype (`name`/
  `arguments` are NOT members); an unknown name is `#1065`; writing `length` is `#1074` ("on Function.");
  writing a method is `#1037`.
- **Class receiver** (`with (KC)`): static fields/methods/getters/setters/consts all resolve at compile
  time; instance fields are invisible (`#1065`); `toString()` = `"[class KC]"`, `valueOf()` is the class
  itself; `hasOwnProperty('toString')` = true and **declared statics count as own** (`hasOwnProperty('sv')`
  = true); `propertyIsEnumerable` is always false; a const write is `#1074` ("on class <fqn>."), a method
  write `#1037`, a getter-only write `#1074`; `delete` on a static member is **false** (not a compile
  error); a null Class receiver is `#1009`; `with (KC) { var t:Function = toString; t() }` is `#1006` (the
  detached value is not callable -- only the in-body call form is `"[class KC]"`; the `* -> Function`
  implicit coercion is UNCHECKED, matching AIR).
- **RegExp receiver** (`with (re)`): `source`/`global`/`ignoreCase`/`multiline`/`dotall`/`extended` are six
  **read-only getters** (write `#1074`; previously plain fields that accepted writes); `lastIndex` is
  writable; `exec`/`test` share lastIndex state; `toString()` = `"/ab/gi"` (no flags keeps the slash:
  `"/cd/"`); **`flags` is not a member at all** (`#1065` -- we used to expose `flags`/`compiled` as
  readable fields; they moved to the internal `_flags`/`_compiled` slots); a method write is `#1037`.

Same-batch measurements beyond the three receivers: `f2.call`/`f2.apply` as VALUES are bound methods
(`c(1,2,3)` calls the receiver with `(2,3)`, `c.length` = 1, `f2.toString.length` = 0,
`f2.call == f2.call` = true, an apply value's second argument that is neither an Array nor null/undefined
is `#1116`); `KC.prototype`/`f2.prototype` are distinct empty dynamic Objects per class/function; Function
equality now compares **(fn, env, arity)** identity (it used to compare the `as_fn` pointers, so two
materializations of one function were always unequal); a sealed receiver's `valueOf()` static path returns
the receiver itself (`Object` slots still route through `as_dyn_call` to keep §3.9's boxed-primitive
contract). **A `with`-body assignment to a name nobody owns is an implicit global** (`with (KC) {
noSuchStatic = 5 }` does not throw and is visible across closures; see the implicit-global row).

**2. `key in value` asks the value's *runtime class*, not its static type.** `adl` reads: `"0" in "abc"`
and `"x" in "abc"` are both **false** (a `String` has methods plus `constructor`), `"2" in [1,2]` is false
(an `Array` has methods and `length`, **not** indices), `"bar" in obj` flips to true only after
`obj["bar"] = 1`, `"x" in null` throws `#1009`, `"x" in undefined` throws `#1010`, and `"toString" in 5` is
**true**. This also fixed a real **segfault**: a boxed `String` used to be handed to `as_dyn_has` as if its
body were a record.

**3. A closure created inside a `with` body captures the OBJECT, not a snapshot of names.** After
`with (o) { f = function(){ return x } }`: later writes to `o.x` are visible to `f()`, an assignment inside
`f` lands on `o`, nested `with` blocks are all captured with the inner one winning, and the closure
outlives the block. Variables declared with `var` in the body stay ordinary function locals, and `this`
stays the **creation-site** receiver (see next).

**4. `this` inside a function value is decided by the CALL SITE — we do not match it (registered).**
`adl`: `o.cb()` gives `this = o`, a bare `fn()` gives the **global object**, `fn.call(a)`/`apply(a, ...)`
give `a` (plain functions honour `thisArg`), and `with (d) { cb() }` gives `d`. Unqualified names inside
the same closure still resolve lexically at the creation site, so `name` and `this.name` can differ. This
subset captures `this` lexically into `env->this`, so all nine probes differ. Matching AIR needs a self
slot in the `as_fn` calling convention **plus** a global object; tracked in `TODO.md` (not swept under the
rug: `examples/proxy.as` section 12 pins only our own behaviour, it does not pretend to match).

### 3.9 Boxed primitives: one value, two representations, one door (stage 344, measured on adl 51.4.1)

Evidence bench `temp/dynnum/`: `body.inc` is one shared probe body of 90 assertions, and `mk.sh` wraps
that same body into an AIR package class and into our script file so both runtimes execute the same source
and the outputs are `diff`ed (this stage: **byte identical**). `body5.inc` / `ours5b.as` add 27 probes for
`toFixed` rounding.

**1. A `*` slot and an `Object` slot hold the same value and must answer the same way.** This runtime has
two representations: a raw box tag inside `as_value` (what `*` and Array slots hold) and a heap box behind
`as_number_vt` / `as_boolean_vt` / `as_string_vt` / `as_function_vt` (what an `Object` slot holds). AIR's
rule is that the CLASS decides the member surface: `var o:Object = 12.345; o.toFixed(2)` is `"12.35"` and
`o.toString(16)` is `"c"`, exactly like `var n:* = 12.345`. Both doors (`as_any_call` and `as_dyn_call`)
therefore open onto the single `as_prim_call`; there must never be two implementations.

**2. The box's own DATA traits are `length` (plus a function's `prototype`).** `("abc" as Object).length`
is 3, `hasOwnProperty("length")` is **true**, `hasOwnProperty("0")` is **false** (a character index is not
an own property), and `propertyIsEnumerable` is always false. A function value's `length` is its declared
parameter count (`hasOwnProperty("prototype")` true, `"name"` false) and `toString()` is the constant
`"function Function() {}"`. These reads must be answered BEFORE walking the property table, or the call
ends in `#1069`.

**3. The formatting contract is enforced by argument validation, never clamped.** A `toString(radix)` radix
outside 2..36 is `RangeError #1003` (the message names the value); `toFixed`/`toExponential` take 0..20
digits and `toPrecision` 1..21, and an out-of-range **or absent** count is `RangeError #1002` (one shared
message across the three formatters; absent means 0). `toPrecision` must pad to the requested digit count
(`(1.5).toPrecision(3)` is `"1.50"`; `%g` eats the trailing zeros), AIR keeps FIXED notation for every
small magnitude (`(1e-20).toPrecision(3)` is `"0.0000000000000000000100"`) and only switches to the
exponent form once the decimal exponent reaches the digit count, and negative zero prints as `"0.00"`, not
`"-0.00"`.

**4. A missing String argument means the documented default, not `null`.** `("abc":*).charAt()` is `"a"`,
`substring()` is `"abc"`, `indexOf()` is `-1` (it searches the text `"undefined"`), and `replace("a")` is
`"undefinedbc"` — an `undefined` stand-in reproduces all of them through the ordinary coercions, with no
per-method special case.

**5. An uninitialized `*` is `undefined`, not `null`.** `var u:*;`, a class field, a static field and a
hole in `new Array(n)` are all `undefined` on AIR (`u === undefined` is true), while an `Object`-typed slot
stays `null`; that difference decides whether `var x:Object; x.foo` raises `#1009` or `#1010`.

**6. The `in` operator answers a primitive receiver's wrapper-class member set (from 2026-11-08, v0.4.357).**
`"toString" in 5`, `"toFixed" in 5`, `"constructor" in 5`, `"valueOf" in true` and `"apply" in f` are all true on
AIR — `in` queries the receiver's wrapper-class member surface, the same members as the method calls above:
`Number/int/uint` add `toFixed`/`toExponential`/`toPrecision` (Boolean does not), and all share
`toString`/`toLocaleString`/`valueOf`/`constructor`/`hasOwnProperty`/`propertyIsEnumerable`/`isPrototypeOf`;
`Function` adds `apply`/`call`/`length`/`prototype` (`name` is false). `as_number_has_member`/
`as_bool_has_member`/`as_fn_has_member` mirror `as_str_has_member`; `as_in_v` dispatches on the box tag, and the
static `Number/int/uint`/`Boolean` paths share these tables with the dynamic `as_in_v` (`examples/in-primitive.as`
matches adl verbatim).

**7. `toFixed` rounds half-up on the exact binary expansion, with leading-zero truncation (stage 419, avmplus
source + adl 51.4.1).** Three earlier rounds (314 / 344 / 350) reverse-engineered from decimal strings and
concluded "neither banker's nor half-up, the rule cannot be named"; this round obtained the avmplus source
(`core/MathUtils.cpp` `convertDoubleToString`/`kFixedFraction` + `core/d2a.cpp`) and settled three rules:
① AVM2 rounds on the double's **exact value**, not on the decimal literal — every double is a finite-digit
binary rational, `snprintf("%.1100f")` prints its exact expansion on UCRT/glibc/musl, and rounding that digit
string half-up (carry when the first discarded digit is `>= '5'`) explains `2.675→2.67`, `9.995→9.99` (true
value just below the tie) and `2.5→3`, `0.25→0.3` (exact tie goes up); ② **bugzilla513039**: when `|v|<1` and
every requested place is a leading zero, rounding is **disabled** (`kFixedFraction`'s
`if (precision == 0 && exp10 != 0) round = false;`), explaining `0.5.toFixed(0)→0`, `0.05.toFixed(1)→0.0`;
③ the sign comes from the original value (`-0.05.toFixed(1)→-0.0`), while `-0` itself normalizes to `0`.
`as_num_toFixed` implements exactly these three rules; **all 693 cells of the dual-end matrix agree**
(`temp/tofixed3/`), pinned by `examples/tofixed-round.as` + `unit: prim/PrimMethods`. **Leftover**: for huge
values (`Number.MAX_VALUE`) AIR's D2A emits only about "shortest round-trip digits + precision" significant
digits and zero-pads the rest (with an off-by-one/two), while we emit every exact digit — a separate
"significant-digit truncation" behavior that needs a port of D2A's BigInteger stopping bounds, registered
separately (same D2A root as the "number parsing/formatting extremes" row, different surface).


**8. `int`/`uint` `+ - *` is computed in double and wraps only on store to an int/uint slot (stage 455, adl 51.4.1).**
AIR integer arithmetic does not wrap on int32 overflow: `2147483647 + 1` is `2147483648`, `2000000000 * 2` is
`4000000000`, `4294967295u + 1` is `4294967296`, and `-1 * 0` is `-0` (`1/(-1*0)` is `-Infinity`). In every Number
context (boxing / comparison / division / `String()` / a `Number` slot) these values are **unwrapped**; only assignment
to an `int`/`uint` slot (including compound assignment, indices, and bitwise operands) wraps via ES3 `ToInt32`/`ToUint32`
(`var x:int = 2147483647 + 1` is `-2147483648`). `is int`/`is uint` are **value-domain checks** (`2147483648 is int` is
false, `is uint` is true; `-0 is int` is true), independent of the atom tag. The implementation uses a "reverse dual
value": the default emitted form is double (result type `number`, correct in every Number context), and an `intCode`
(the native int32 unsigned-wrap form, **defined C**, replacing the old signed-overflow UB) rides along for int/uint
stores / indices / bitwise consumers. `intForm` propagates through nested int chains (`h*31+k`); a real `Number`
operand breaks the chain, so the stage-451 integer fast loops and the `(h*31+k)|0` hash hot path keep **zero perf
regression** (measured vecint 1ms, inthash 0–1ms). Unary minus on a `uint` also goes through double (`-2147483649u` no
longer wraps to `2147483647`); `int` unary minus keeps the readable native `-1` form. Pinned by `unit: emit/IntArithOverflow`
(8 checks) + `examples/int-overflow.as`, oracle `temp/qcn/adl`.

### 3.10 Generated C compiles with zero default warnings (stage 364, clang default diagnostics + mxmlc 51.4.1)

A real 414k-line product file (`bin-aot/TalkMED Meeting.c`) produced **725 warnings** under plain
`clang -O2`. None of them was noise: every **default-on** diagnostic
(`-Wparentheses-equality`, `-Wreturn-type`, `-Wunused-value`, `-Wnull-character`,
`-Wpointer-integer-compare`, `-Wmacro-redefined`) marked a place where we translated into C
semantics instead of AS3 semantics, and two of them hid real bugs (`false == null` has the opposite
truth value in C, and `Number == null` does not compile at all). The fix therefore lives in the
emitter, not in a `-Wno-*` flag.

725 -> **0** (what remains in a build log is this compiler's own SWC bake notes, not C warnings).

| Warning | Count | Root cause | Fix |
|---|---|---|---|
| `-Wparentheses-equality` | 650 | the clause condition already carries its own parentheses, and we added another -> `if ((a == b))` | emit a clause only after checking whether the text is already a single balanced group |
| `-Wpointer-integer-compare` | 38 | `false == null` / `1 == null` became C's `false == NULL` (opposite truth) and `0.0 == NULL` (a **compile error**) | when one side is a `null` literal and the other a primitive, **constant-fold** (AS3: a primitive never equals `null`/`undefined`; measured on adl: `bf==null` false, `i==null` false, `n==null` false), keeping side effects as `((expr), false)` |
| `-Wreturn-type` | 114 | ① a typed function can reach `}`; ② an untyped one (SWC frame scripts return `any`) falls off the end; ③ an indexed `switch` lowered to an `if/else` chain has no `default` | ① reject at compile time with **mxmlc's own rule** (below); ② append `return as_v_undefined();`; ③ append `default: return <zero>;` in non-void functions (the chain always matches; clang just cannot prove it) |
| `-Wunused-value` | 30 | in statement position the value is discarded, yet a temp was still materialised: `x[i]++`, `x[i] ||= v`, `x[i] &&= v`, `?:` statements, pure reads, a `for (i; …)` init clause | statement position takes the **discard path** (one bare store, no temp, no element re-read); `?:`/pure-read statements and `for` inits get a `(void)` cast |
| `-Wnull-character` | 5 | a TS source `'\0'` was written with one backslash, so the generated C carried a **real NUL byte** inside a char literal | spell it with two characters |
| `-Wincompatible-pointer-types-discards-qualifiers` | 2 | `Capabilities` is implemented with `const char*` while the AS3 side holds `char*` | explicit `(char*)` cast; the concat array becomes `const char* parts[]` (`as_str_concat_n` takes `const char**`) |
| `-Wmacro-redefined` | 3 | one translation unit defined two same-named macros with different meanings (keyboard modifier bits vs AppKit's `NSEventModifierFlag`) | renamed the latter to `SK_KEM_*` |

**The acceptance set for "a non-void function must return on every path" is copied verbatim from
mxmlc** (`temp/warnprobe/mxmlcchk/RL1..RL8`):

- falling off the end after `if (x) { return 1; }`, or a `switch` with no `default` -> **error**
  (mxmlc: 「函数没有返回值。」);
- `try { return } catch { return }`, and a `switch` whose `default: throw`s -> **accepted**;
- loops are **asymmetric**, and that asymmetry must be copied too: `for (;;)` (condition omitted)
  counts as "never falls through" and is accepted, while `while (true) {}`, `do {} while (true)` and
  `for (; true; )` are all **errors** -- the reference compiler does not reason about loop
  conditions, and accepting `while (true)` would mean compiling a program mxmlc refuses;
- untyped and `*`/`any` returns are **exempt** (AS3 defines falling off the end as `undefined`) and the
  emitter appends `return as_v_undefined();`, so C no longer reads a stale register.

The link-time `ld: warning: ignoring duplicate libraries: '-lz'` is gone as well: an `--air-app`
manifest names `z` while the fixed link table also passes `-lz`; the dedupe **keeps the manifest's**,
because its position is what the user asked for.

Regression pins: `test/unit/c-warnings.ts` (all the shapes above in one program, compiled with clang's
**default** warning set, asserting zero warnings -- `-Wall` is deliberately not used, or the runtime's
C89 struct initialisers would dominate the report) and `r1..r9` in `test/unit/diagnostics.ts` for the
return-path acceptance set.

### 3.12 An `import` belongs to its BLOCK, and a free function's signature belongs to the scope that DECLARES it (stage 471, measured on mxmlc 51.4.1)

An AS3 `import` is not a file-level directive: one written inside `package p { ... }` is visible only
there, one written outside the package block only to the file-level declarations, and neither leaks into
the other. It also applies to the WHOLE block, so an import written after a declaration still reaches it.
Seven probes (`temp/impscope/adl/`) measured on mxmlc 51.4.1:

| probe | shape | mxmlc 51.4.1 |
|---|---|---|
| a | `import alt.DisplayObject` in the package + `import flash.display.DisplayObject` at file level; the file-level helper takes a flash `Stage` | **accepted** |
| b | a file-level function using a short name imported INSIDE the package | error: type `DisplayObject` not found |
| c | a package class using a short name imported OUTSIDE the package | error: type `DisplayObject` not found |
| d | handing the package's `alt.DisplayObject` to the file-level helper | error: implicit coercion from `DisplayObject` to the unrelated type `DisplayObject` |
| e | a file-level import written BEFORE `package`, used inside it | error: type not found (position does not change ownership) |
| f | a file-level helper CLASS using a package import | error: type not found |
| g / h | the import written AFTER the declaration (file level / inside the package) | **accepted** (hoisted within the block) |

This is not academic: Starling's `starling/core/Starling.as` is exactly shape (a) -- the package block
imports `starling.display.DisplayObject`, and the file tail imports `flash.display.DisplayObject` for the
file-level helper `isNativeDisplayObjectEmpty` ("put here to avoid naming conflicts", says the source).

We had two mismatches:

1. **the parser kept ONE flat per-file import list**, merging both scopes, so a duplicated short name was
   resolved last-wins;
2. **a free function carried no import context** (`FuncInfo` kept only the raw parameter type names), so
   its parameter types were resolved in the CALLER's scope -- prototype, definition, thunk and call site
   all agreeing on the caller's class.

Together they turned `helper(_nativeStage)` into an implicit coercion from `Stage` to
`starling.display.DisplayObject`. Note this was **not** introduced by stage 470 (the argument
class-compatibility gate): the gate merely EXPOSED a resolution bug that was already there -- the
previously generated C spelled `starling_display_DisplayObject*` in the helper's parameter, in the thunk's
`as_v_req_inst` and in the call-site cast, four places consistently wrong, which of course compiles.

Now aligned with AIR: the parser keeps one list per scope and SEALS it when the block closes (covering
every declaration in it, which is what implements hoisting); `FuncDecl` carries its scope's import
snapshot just like `ClassDecl`/`InterfaceDecl`; and `FuncInfo.importAlias` makes the prototype, definition,
thunk and every call site resolve through the DECLARING scope. This is the same rule methods already
followed (`declAliasOf`) -- only the free-function half was missing.

**Not fixed (stated honestly)**: when a short name is absent from the current scope's import table,
`resolveType` still falls back to the global short-name table, so the four LEAK shapes b/c/e/f are still
ACCEPTED by us where mxmlc rejects them. That is "accepting an invalid program", not "mistranslating a
valid one", and the global fallback is load-bearing for script scope and many existing examples;
tightening it is separate work, registered in `TODO.md`'s leftover table.

Regression: `examples/import-scope.as` (6 assertions, each PASS on adl 51.4.1),
`unit: parser/ImportScope` (9 pins), `unit: emit/FreeFunctionImportScope` (8 pins),
`unit: diagnostics/ImportScope` (3 pins, including d's rejection text and a's acceptance).

### 3.13 Default parameter values are evaluated in the DECLARING scope and must be compile-time constants (stage 498, measured on mxmlc + adl 51.4.1)

In `function f(x:int = K)` the `K` belongs to the CALLEE (the declaration), not the call site. AIR folds
a default to a constant at compile time: `mxmlc 51.4.1` accepts only a compile-time constant expression of
the declaring scope (an instance field, a getter, a method call or `this.v` is rejected as "not a
compile-time variable"), and `adl 51.4.1` reads the values back (`temp/refdefault/probe.cjs` c1-c20,
`probe2.cjs` d1-d12):

| Shape | AIR result | Probe |
|---|---|---|
| own `static const` / const arithmetic (`K * 2 + 1`) / `String` const (incl. `A + "b"`) / `int.MAX_VALUE` / `uint` const | accepted (5 / 7 / `"hi"` / `"ab"` / 2147483647 / 17) | c1 c2 c3 c13 c15 c17 |
| `Math.PI`, another class\'s `public static const` (`Holder.HK`), file-level `const`, `null` | accepted (3.141592653589793 / 21 / 11 / null) | c4 c5 c10 c16 |
| instance `const` (`private const IK:int = 14`) | accepted (14, folded to the initializer) | c14 |
| caller has a **local of the same name** / caller class has a **`static const` of the same name** | the CALLEE const wins (c18 = 18, not the caller local 999; c19 = 190, not the caller class const 555) | c18 c19 |
| dynamic call (`*` receiver / `Function` value) | the callee default is applied there too | c20 d7 d8 d9 |
| constructor defaults (direct `new`, the `_new_default` shell, the `ctorfn` thunk) and `super()` (explicit and implicit) | read the BASE class\'s / own const (4 / 6) | d1 d2 d3 d4 d5 |
| instance field, getter, method call, `this.v` | **rejected**: not a compile-time constant | c6 c7 c8 c9 |

We used to emit the default expression in the CALL SITE\'s scope: `DynMesh(..., shape:int = SHAPE_BOX)`
failed with `undefined variable 'SHAPE_BOX' in class city_Crowd`; a caller local `K = 777` made
`new Callee().f()` silently return 777 instead of 5; a default using `this` was emitted as
`this->IK` inside the `_dyn` thunk, whose receiver is named `_this` (the C did not compile).
Stage 109 only added the thunk-side half ("re-enter the owner class while emitting a thunk"); call sites
(`emitArgs`), `super()`, the constructor shell and the static-method-value thunk still resolved in
the caller\'s scope.

Now aligned with AIR: the new `Emitter.emitDefaultValue(p, rt, declOwner, declAlias)` temporarily switches to
the **declaring scope** while emitting the default expression -- `currentClass = declOwner` (an owner that is
neither a class nor an interface, such as an anonymous function\'s C name, answers "no class" = module scope),
local `scopes` empty, closure captures cleared, `withScopes` empty, `funcAlias` = the declaring side\'s
import table (a free function\'s `FuncInfo.importAlias`) -- and sets `inDefaultValue`: `this` raises a
`CodegenError` (the caller\'s receiver is never emitted), an instance member is accepted only when it is a
`const` (folded to its initializer) and otherwise refused (field / getter / method value), and the message
gains `(default value of a parameter of <declaring class>)` (the position stays that of the enclosing
statement, AGENTS §2.5). All six default-emission sites route through it (`emitArgs`, the method `_dyn` thunk,
the generic thunk, the built-in factory `_new_default`, the constructor shell, the constructor
`_new_default`); every `emitArgs` call site now passes the declaring owner (constructor call sites,
`super(...)`, instance / static methods, `null` for a free function); the constructor thunk and the
static-method-value thunk pass `declOwner` (the former used "owner == declaring class", the latter named the
class the reference was written on). `emitVarLexical` computes `self` lazily so a static-const lookup
inside a default no longer calls `emitVar('this')` on its way past the instance branches.

**Honest note**: the four mxmlc-rejected shapes are refused here too, but the wording is ours, not AIR\'s;
the method-call shape lands on `undefined variable '<name>' in class <Cls>` (a bare name does not resolve
an instance method in the declaring scope) plus the context suffix.

Regression: `examples/default-arg-scope.as` (every c1-c20 / d1-d12 assertion), `unit: emit/DefaultArgScope`
(14 pins: call site / caller-class const / instance-`const` folding and the `_dyn` thunk / constructor shell and
`ctorfn` / explicit and implicit `super()` / free-function file-level `const` / the four refusals with
their context suffix / the static-method-value thunk\'s declaring owner).

## 4. Fidelity and Enhancement Principles

§2's red lines and §3's divergence points both answer "**how to align with AIR**". This section supplies the
other half: **beyond alignment, what counts as an "enhancement"**.

1. **Fidelity is the bottom line (non-negotiable).** AIR-defined semantics must be aligned **verbatim** —
   error numbers, error text, event order and count, boundary values, API shape, all per `adl` measurement.
   An enhancement **must not** rewrite any AIR-defined behavior: whatever the same `.as` is under `adl`, it
   must be the same in our output.
2. **An enhancement is a gain (whitelisted, must be argued).** An enhancement is allowed only when AIR
   **does not define / explicitly does not support / has no counterpart** it, and it **must be opt-in**; a
   default output that declares no switch stays isomorphic to AIR.

**The criterion (very useful, and very hard)**: for the same input, if `adl` produces a correct result and we
cannot → that is a **legacy defect** (goes into `TODO.md`'s `### 遗留待开发`); if `adl` **itself errors** on
the same input, or the API does not exist in AIR at all → only then does our building it count as an
**enhancement** (goes into `### 增强待做`).

Example: `Loader.load("*.svg")` on `adl 51.4.1` is measured to be `Error #2124: Loaded file is an unknown
type.` — AIR's `Loader` spec is consistent in three places that only SWF / JPG / PNG / GIF are supported,
**SVG is never in scope**. So "supporting SVG" is an **enhancement**, not closing a gap.

**The five criteria for an enhancement** (falls outside AIR semantics, never silent, cross-end differences
explicitly listed, opt-in without bloating the default output, passes DoD — each with counterexamples) are in
[`enhancements.md`](enhancements.md) §1.2. **Why an enhancement is worth it here** (linking the mature
ecosystem, reaping compiler benefits, interop with the host C, stepping beyond browser/desktop) is in the
same document's §1.3.

**An easy-to-misjudge "looks like an enhancement but isn't"**: `--air-app`'s **compile surface** (stage
one-hundred-twenty-four). It used to compile every `.as` under `src/`, and now narrows the surface to the
**transitive closure of the main class** (`src/reach.ts`) — this is **not** an enhancement but **stopping
over-approximating AIR**: `mxmlc`/`adl` already link only the transitive closure reachable from the document
class (`-link-report` measured away3d's six demos at 158–246 defs each, while 198 of the 485 files are
touched by no demo). The criterion is still the one above, just in the opposite direction: `adl` never packs
those resources and never errors on a bad `[Embed]` in an unreachable class, whereas **we previously did** ⇒
narrowing the surface is **fixing an over-approximation**. Making the output range **exceed** AIR (e.g.
forcing the whole tree to be compiled in) is what needs a named switch like `--all-sources`.

**Another easy-to-misjudge "looks like new semantics but isn't"**: `&&`/`||`'s **operand pass-through** and
**empty-string-falsy** (stage one-hundred-twenty-five). Both are AIR/ES3 **already-defined** behaviors that we
previously translated wrongly (`bool && Array` unboxed the pass-through value and threw `#1034`; a static
`String` condition used a non-null `char*` test, judging `""` true) — by this section's criterion, this is a
**legacy defect fixed correctly**, neither an enhancement nor a newly added gap. The mnemonic: **anything
`adl` can produce a result for while we cannot is treated as a legacy issue first**, and only when `adl`
itself errors or the API does not exist in AIR at all does it enter §5's enhancement list.

## 5. Pending Enhancements (beyond AIR)

Each item below satisfies the premise "AIR does not define / does not support" it, being a **gain** rather
than a debt; the list itself contains no rewrite of any AIR semantics. Full motivation, dependencies, cost,
target ends, and per-item description are in [`enhancements.md`](enhancements.md) §3/§4.

| Enhancement | AIR status | Target ends | Cost |
|--------|---------|--------|------|
| SVG runtime decoding (`Loader.load("*.svg")`) | ✗ never supported (measured `#2124`) | native: library already built + linked, missing glue; web: needs Skia rebuilt with expat | medium |
| Lottie vector animation (Skottie) | ✗ no counterpart | native: library already built + linked, missing player API; web: needs rebuild | medium |
| WebP / BMP / ICO and other format decoding | partial (only JPG/PNG/GIF) | both ends (`SkCodec` already compiled in, **to be measured**) | low |
| Camera RAW / DNG decoding | ✗ | native: `libpiex`/`libdng_sdk` already built; web: needs rebuild | low-medium |
| Raw shader passthrough (GLSL ES 3.00 source → MSL/HLSL) | ✗ (only the AGAL register language) | **in progress**: the native path and M3's capability surface are verified on device (`shader-m30`/`shader-m31`); **the web passthrough (M4) has landed** (wasm consumes the ES 3.00 source verbatim; all five demos green in a real browser); only D3D12 (M5) remains | medium |
| FFI: directly calling host C functions | ✗ | native (the unique gain of "direct-to-C") | medium |
| LTO / PGO build switches | — | both ends | low |

(The table above is an excerpt; the full list in `enhancements.md` §3 is **15 items**, also covering vector
graphics on-screen, general-purpose GPU compute, windowless/server-side rendering, 64-bit integers,
`Vector.<Number>` SIMD, truly-concurrent `Worker`, frame recording/deterministic replay, and readable C as a
first-class deliverable.)

---

## 6. Usage

1. Before implementing a new feature, consult the corresponding authoritative source in §1 to confirm the real AS3 semantics;
2. Cross-reference the §2 red-line table and write the "AS3-vs-C differences" into code comments;
3. On a §3 divergence point, first confirm the decision within the project;
4. Before an enhancement beyond AIR, first pass §4's two principles + [`enhancements.md`](enhancements.md) §1.2's five criteria
   (especially "falls outside AIR semantics" and "opt-in without bloating the default output");
5. If `AIRSDK_HOME` is available, use `$AIRSDK_HOME/bin/mxmlc` on the same `.as` input for **cross-validation** (already agreed in AGENTS.md §2.4).