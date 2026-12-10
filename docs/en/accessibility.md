# Accessibility (`flash.accessibility`)

> **Status banner (2026-12-06 stage 473, v0.4.455 → v0.4.456; same day stage 474, v0.4.456 → v0.4.457)**: the **AS3 API surface** of
> `flash.accessibility` is implemented in full — `Accessibility` (final, static-only),
> `AccessibilityProperties` (six public fields), `AccessibilityImplementation` (`stub`/`errno`
> plus the twelve overridable methods), `ISearchableText`, `ISimpleTextSelection`, and the two
> hooks AIR declares on the display classes (`DisplayObject.accessibilityProperties`,
> `InteractiveObject.accessibilityImplementation`).
> **Platform bridge: Windows has one, macOS still does not.** Stage 474 added the **Windows MSAA
> `IAccessible` bridge** (`vendor/a11y_win.cc` + `vendor/a11y_ops.h`; `ASC_USE_A11Y=1` is defined
> **only for a Windows native desktop build**, see §4): `Accessibility.active` reads
> `sk_a11y_is_active()` (`true` after the first `WM_GETOBJECT`), `sendEvent` goes through
> `NotifyWinEvent`, `updateProperties` raises `EVENT_OBJECT_NAMECHANGE`, and
> `Capabilities.hasAccessibility` asks `as_cap_has_accessibility()` (`true` when the bridge is linked).
> **macOS `NSAccessibility` is still unimplemented**: a darwin build links no bridge, so
> `Accessibility.active` is always `false`, neither static method calls back into any
> `AccessibilityImplementation` (exactly what adl does with no screen reader attached), and
> `Capabilities.hasAccessibility` honestly answers `false` (AIR desktop answers `true`) —
> **no capability is simulated** (AGENTS.md §1.5). Non-native / non-Windows targets (wasm, web,
> plain C) have no bridge either.
>
> Acceptance: `examples/accessibility.as` (63 assertions, end-to-end against the real output) plus
> `test/unit/accessibility.ts` (generated-C structural pins and two negative cases). Every
> semantic below was **measured on adl 51.4.1** (`temp/accprobe/adl/Probe{,2..8,10,11,12}.as`),
> not copied from the published reference.

---

## 1. The implemented surface

| Type | Shape | Notes |
|---|---|---|
| `flash.accessibility.Accessibility` | `final`, **static members only** | `active:Boolean` (read-only getter), `updateProperties():void`, `sendEvent(source:DisplayObject, eventType:uint, childID:uint, nonStandard:Boolean = false):void` |
| `flash.accessibility.AccessibilityProperties` | subclassable, six public fields | `name`/`description`/`shortcut` (default `""`), `silent`/`forceSimple`/`noAutoLabeling` (default `false`) |
| `flash.accessibility.AccessibilityImplementation` | subclassable, `stub:Boolean` + `errno:uint` + twelve overridable methods | the base bodies are AIR's measured defaults, **not** `as_shell_unsupported` stubs |
| `flash.accessibility.ISearchableText` | read-only `searchText:String` | interface; a dynamic write is `#1074` naming the **receiver's** class |
| `flash.accessibility.ISimpleTextSelection` | read-only `selectionActiveIndex:int` / `selectionAnchorIndex:int` | same |
| `DisplayObject.accessibilityProperties` | nullable, identity-preserving | AIR declares it on **`DisplayObject`**, so a `Shape` has it |
| `InteractiveObject.accessibilityImplementation` | nullable, identity-preserving | AIR declares it on **`InteractiveObject`**, so a `Shape` does **not** |

Where it lives: `src/symbols.ts` (class / interface / field declarations) and `src/emit.ts`
(the three empty-string defaults in `SHELL_CTOR_EXTRA`, the twelve base bodies in
`emitAccessibilityImplMethod`, `Accessibility`'s `_new` and static bodies, and
`hasAccessibility` in `emitCapabilitiesConst`). Both hooks are `isAccessor` fields: reflection
prints them as `<accessor … access="readwrite">` like AIR, the write site carries a
`gc_write_barrier`, and the GC scans them precisely through the props table (tag 11).

## 2. Measured on adl 51.4.1

### 2.1 `Accessibility`

- `new Accessibility()` **compiles under `mxmlc`** and throws `ArgumentError #2012`
  `Error #2012: Accessibility$ class cannot be instantiated.` at run time (the `$` is AIR's
  spelling for a class with no instantiable constructor).
- Subclassing is rejected: `mxmlc` reports `Error: Base class is final.`
- `active` is a **read-only** static getter: a typed write is a compile-time error, a dynamic one
  is `ReferenceError #1074: Illegal write to read-only property active on class flash.accessibility.Accessibility.`
- `updateProperties()` does **not** throw when no screen reader is attached (see §3).
- `sendEvent`: three required arguments plus an optional fourth `Boolean`; `source == null` throws
  `TypeError #2007: Error #2007: Parameter source must be non-null.`; every other value is
  accepted (on-stage or not, any `eventType`/`childID`) and **zero callbacks** follow.
- `describeType(Accessibility)`: `active` appears at the **class level** (not inside the factory),
  `sendEvent` carries `<metadata name="Inspectable"><arg key="environment" value="none"/></metadata>`,
  and the factory is empty (no instance members).

### 2.2 `AccessibilityProperties`

- All six fields are writable; `name = null` is accepted and **reads back `null`** (not `""`).
- The three `String` fields default to `""`, the three `Boolean` fields to `false`.
- The spelling is **`noAutoLabeling`** (`noAutoLabel` does not exist).
- Subclassable: a subclass keeps every field and its instance is still assignable to
  `DisplayObject.accessibilityProperties`.
- `describeType` prints all six as `<variable>` (not accessors).

### 2.3 `AccessibilityImplementation`

- Fields: `stub:Boolean` (default `false`) and `errno` — **measured as `uint`**, not the `int`
  the reference documents (`describeType` prints `type="uint"`; `-1` reads back `4294967295`
  and `4294967296` reads back `0`).
- Base answers (**ten are silent**):

  | Method | Base behaviour |
  |---|---|
  | `get_accName` / `get_accValue` / `get_accDefaultAction` | `null` |
  | `get_accSelection` / `getChildIDArray` | `null` (**not** an empty Array) |
  | `accLocation` | `null` |
  | `get_accFocus` | `0` |
  | `isLabeledBy` | `false` |
  | `accDoDefaultAction` / `accSelect` | return normally (no-op) |
  | `get_accRole` | **throws `Error #2143`** `AccessibilityImplementation.get_accRole() must be overridden from its default.` |
  | `get_accState` | **throws `Error #2144`** `AccessibilityImplementation.get_accState() must be overridden from its default.` |

- `stub = true` does **not** change `#2143`/`#2144`, and a caught `#2143` leaves `errno` at `0`.
- No argument is validated: `get_accName(-1)` and `get_accName(4294967295)` both answer `null`,
  and `isLabeledBy(null)` answers `false`.
- All twelve methods are overridable; `super.get_accName(0)` reaches the base body (`null`) while
  `super.get_accRole(0)` rethrows the base `#2143`.
- The class is **sealed**: creating an unknown dynamic property is `#1056` and reading one is
  `#1069`, each naming `flash.accessibility.AccessibilityProperties` / `…Implementation`; a
  declared field is dynamically readable/writable and coerced to its declared type
  (`p["name"] = 5` → `"5"`, `p["silent"] = "x"` → `true`, `p["silent"] = ""` → `false`).

### 2.4 The two hooks

- `accessibilityProperties` is declared by **`flash.display::DisplayObject`** (`describeType`'s
  `declaredBy`), so a `Shape` has it; it defaults to `null`, accepts `null`, preserves identity
  and accepts a subclass instance.
- `accessibilityImplementation` is declared by **`flash.display::InteractiveObject`** and a `Shape`
  does **not** have it: a typed access is an `mxmlc` compile error
  (`Access of possibly undefined property accessibilityImplementation.`), a dynamic read is `#1069`
  and a dynamic write `#1056`.
- A wrong-typed write (a number) is `#1034 TypeError`:
  `Error #1034: Type Coercion failed: cannot convert 5 to flash.accessibility.AccessibilityProperties.`

## 3. Three points where the published reference disagrees (measurement wins)

| The reference says | adl 51.4.1 measures | This build |
|---|---|---|
| `AccessibilityImplementation.errno` is an `int` | `uint` (`-1` → `4294967295`) | `uint` |
| `Accessibility` has only `active` and `updateProperties` | it also has `sendEvent(source, eventType, childID, nonStandard = false)` | `sendEvent` implemented |
| `updateProperties()` throws `IllegalOperationError` without an active screen reader | it does **not** throw | it does not throw |

## 4. The platform bridge (stage 474)

### 4.1 Windows: the MSAA `IAccessible` bridge is in

`vendor/a11y_win.cc` + `vendor/a11y_ops.h` implement a full MSAA `IAccessible`.
`withNativeDesktopBackends` links it, together with `oleacc` / `oleaut32`, into every
**Windows native** build, so **no build manifest has to change**; the generated side learns
that a bridge exists from `ASC_USE_A11Y=1` (`generateC` has no target parameter, so it is a
define).

- **Why MSAA and not a hand-written UIA provider**: AIR's twelve methods ARE `IAccessible`
  vocabulary (`get_accRole` / `accLocation` / `accDoDefaultAction` …), and Windows ships a
  UIA↔MSAA bridge that translates MSAA clients for Narrator / NVDA / JAWS. A UIA provider
  would have to re-invent mappings AIR never defined.
- **WndProc subclassing**: `WM_GETOBJECT` has to answer with an LRESULT, which SDL's
  `SDL_SetWindowsMessageHook` cannot do (it returns `void`). So the bridge
  `SetWindowLongPtr(GWL_WNDPROC)` and forwards every other message to SDL's original
  procedure with `CallWindowProc`, restoring it **before** `SDL_DestroyWindow`.
- **The ops contract (`asc_a11y_ops`)**: 33 function pointers carrying only scalars,
  `const char*` and opaque `void*` -- the bridge understands nothing about `as_array`,
  `as_value`, generated vtables or class structs. `src/emit.ts`'s `emitA11yBridge()` emits
  the **same table** and registers it with `sk_a11y_register`; the bridge reads the table
  **by position**, so `test/unit/a11y-bridge.ts` pins both halves field for field, in order.
- **Exception isolation lives on the generated side**: every op that can run AS3 does its own
  `as_jmp_push` + `AS_SETJMP`, and the catch path restores both depths in
  `as_a11y_note_error()` -- `as_jmp_pop()` and `as_astack_depth` (a throw skips every
  callee's own pops, so without this **each guarded call leaks a frame**). The bridge never
  touches `as_jmp_stack`, and no `longjmp` crosses a COM boundary.
- **A node stores a PATH, never a `DisplayObject*`**: a screen reader holds an `IAccessible`
  for a long time, and a cached GC-managed pointer would dangle; every call re-resolves
  through the stage-root child-index path.
- **Exposure rule**: an element takes part when it has an `AccessibilityImplementation`, or an
  `AccessibilityProperties` that is not `silent`. An unexposed CONTAINER is transparent rather
  than a dead end, so its exposed descendants are lifted past it.
- **`accLocation`** composes the component's stage rect, AIR's component-relative
  `accLocation` and the HWND client origin into **screen** coordinates.
- **`Capabilities.hasAccessibility`** answers "can this runtime talk to a screen reader at all"
  (`true` when a bridge is linked); **`Accessibility.active`** answers "has a client asked for
  an accessible object yet" (`true` after the first `WM_GETOBJECT`). Different questions,
  neither of them silent.
- **The text contracts' platform boundary**: `ISearchableText` / `ISimpleTextSelection` are AIR
  interfaces with **no corresponding `IAccessible` COM members**. They are exposed through ops
  (`has_search_text` / `search_text` / `has_text_selection` / `selection_anchor` /
  `selection_active`), with the generated side probing interfaces via `cls_ifaces` and reading
  getters via `as_dyn_get`. The platform-side MSAA probe therefore does **not** cover them --
  a platform boundary, not a gap.

**Three MSAA defects the in-process probe found, and their fixes:**

| Defect | Symptom | Fix |
|---|---|---|
| COM was never initialised | `LresultFromObject` fails on the window's thread, `WM_GETOBJECT` answers 0, and a client gets no object at all | `OleInitialize(NULL)` in `sk_a11y_attach_window` (reference counted, so a host that already initialised COM is unaffected) |
| `get_accChild` indexed 0-based | MSAA numbers children **from 1** and reserves `CHILDID_SELF=0` for the container; the first child was unreachable, `AccessibleChildren` fell back to a bare childID, and a client then asked the **window** with that id and got the window's own role/state/name | `CHILDID_SELF` answers with the container itself (`AddRef`), everything else uses `entries[child - 1]` |
| No `IEnumVARIANT` | oleacc's fallback enumeration can only hand back the ordinal (1..N), while AIR's childID space comes from `getChildIDArray` (e.g. `[7]`) | the bridge implements `IEnumVARIANT`: the window's children come back as `VT_DISPATCH`, an implementation's children as `getChildIDArray`'s real childIDs |

### 4.2 What this build still does **not** do (reported honestly)

- **macOS `NSAccessibility` is not implemented**: a darwin build links no bridge, `ASC_USE_A11Y`
  is not defined, `Capabilities.hasAccessibility === false` and `active` is always `false`.
- **Non-native / non-Windows** (wasm, web, plain C) has no bridge either, with the same behaviour.
- The `<metadata name="Inspectable">` node on `Accessibility.sendEvent` is not emitted (built-ins
  emit no metadata).

## 5. Known residuals (all **pre-existing** general gaps, not introduced here)

| Residual | Today | adl 51.4.1 |
|---|---|---|
| `describeType` emits no **static members** (for any class) | a user class's `static var/method/getter` are all absent | class level prints `<accessor>`/`<method>`/`<variable>` |
| `describeType(interface)` shape | type form, no `<factory>`, no members, no `uri=` | class-object form plus `<factory>` with the read-only accessors (`uri="flash.accessibility:ISearchableText"`) |
| `describeType` member order | declaration order | AIR's hash order (e.g. `forceSimple, description, shortcut, name, silent, noAutoLabeling`) |
| Creating a dynamic property on a Class object | `K["zzz"] = 7` is a `CodegenError` | allowed, and reads back `7` |
| Reading a **static method** through a Class value | the generated C references an undeclared `*_call` symbol → **invalid C** (user classes and built-ins alike) | returns a callable Function |
| Writing a **read-only static** through a Class value | `#0 Error: Writing X through a Class value is not supported by this subset` | `#1074 ReferenceError … on class <FQN>.` |

## 6. A shared defect this stage had to fix: `String === null`

The nullable `String` fields of `flash.accessibility` exposed a **shared semantic defect**:
`var s:String = null; s === null` was **folded to `false` at compile time** (and `!==` to `true`),
because the strict-equality "different type family → false" rule treated `null` and `String` as
different families. Measured on adl (`temp/accprobe/adl/Probe12.as`), `s === null` / `s !== null` /
`null === s` / `t.fs === null` are `true` / `false` / `true` / `true`; the loose `==` was always
correct. The fix lives in the comparison branch of `src/emit.ts`: **only** the strict comparison
between a `String` and `null` becomes a pointer test; primitives (`int`/`Number`/`Boolean`) still
fold to `false` (they are never null) and side effects are preserved (`f() === null` still calls
`f`). The change affects every `String` null guard and is covered by the full regression.

## 7. Example and unit pins

- `examples/accessibility.as`: 63 assertions covering defaults / writes / `null` / subclassing, the
  two hooks (including `Shape`'s `#1069`/`#1056` and the `#1034` coercion), GC survival (an object
  reachable only through a hook survives `System.gc()`), the twelve base bodies, `#2143`/`#2144`,
  `errno`'s uint wrap, virtual dispatch and `super`, `sendEvent` with 3/4 arguments plus `#2007`,
  `new Accessibility()`'s `#2012`, both interfaces' `is` / interface calls / `#1074`,
  `describeType` fragments, and `Capabilities.hasAccessibility`.
- `test/unit/accessibility.ts`: generated-C structural pins (both class objects and their FQNs,
  props-row tags, the twelve reflection signatures, base bodies that are not
  `as_shell_unsupported`, the hooks' tag-11 props rows and `gc_write_barrier`, both interfaces'
  class objects and interface vtable, `hasAccessibility` now asking the bridge gate instead of
  folding a constant, and the three emission shapes of `String === null`) plus two negatives
  (final inheritance, the missing `Shape` trait).
- `test/unit/a11y-bridge.ts`: the bridge's structural pins -- the two ops halves agreeing field
  for field, the initializer count, the guard's pop / `as_astack_depth` restore plus the
  "a catch block never pops itself" negative, COM initialisation, the childID base,
  `IEnumVARIANT`, WndProc subclassing and restoration, build wiring, window lifecycle, the
  generated-side API hooks and the generated C's `ASC_USE_A11Y` gate. An ops ABI drift is
  invisible on a host that does not link the bridge, so these pins are **structural** rather
  than runtime assertions.
- An in-process MSAA white-box probe (`temp/a11y-probe/`, verification only, not committed):
  it sends `WM_GETOBJECT` itself, resolves the LRESULT with `ObjectFromLresult`, and asserts
  role / name / value / state / defaultAction / location / focus / selection / childCount /
  childID / doDefaultAction / select method by method, confirming that the two void methods
  really reach AS3 (`clicks=1` / `selects=1`) and that a second `WM_GETOBJECT` still answers.
  **30 pass / 0 fail**. UI automation cannot see an AIR window on this host and no screen
  reader is installed, so this is the only thing that can falsify the bridge.
