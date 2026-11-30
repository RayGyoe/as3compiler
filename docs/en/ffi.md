# FFI: directly calling host C functions (E11 — design plan)

> **Status: not scheduled / zero implementation. This document is a design plan, not a usage guide.**
>
> As of v0.4.447 there is **no** `[Native]` metadata in `src/`, **no** `ffi` named feature, **no** FFI
> example; `TODO.md:21093` reads "not scheduled". This document gives the **proposed** contract, the
> routing between the existing channels, a milestone-by-milestone landing path, and the safety
> boundaries that cannot be backstopped. Every judgement that has not been measured is marked
> **to be measured**; the only measured evidence is the three `mxmlc` probes in §1.2 and the current
> code landmarks in §3 (each verified by grep).
>
> The only prior prose is the 4 lines of [`enhancements.md`](enhancements.md) §4.6. This document
> expands it and does not replace it; the criteria and the five admission standards remain those of
> that document's §1/§2.

---

## 1. The criterion: why this is an enhancement, not a debt

### 1.1 The hard criterion

[`enhancements.md`](enhancements.md) §2: **for the same input, if `adl` gets it right and we do not ⇒
a legacy defect; if `adl` already errors on it, or the API does not exist in AIR at all ⇒ only then is
it an enhancement.**

FFI falls in the latter, and not merely at the level of "AIR is missing a class" — **a bytecode
interpreter structurally cannot do this**: AVM2's capability ceiling is locked by the classes baked
into the runtime, and there is no channel for "declare an arbitrary host symbol and call it directly".
AIR's only orthodox native interop is **ANE**, and it requires packaging (§2).

### 1.2 Measured on `mxmlc 51.4.1` (three probes)

Probe sources are in `temp/ffidoc/P{1,2,3}.as`, command `mxmlc +configname=air -output … <file>`:

| Probe | Shape | `mxmlc` result |
|---|---|---|
| **P1** | file-level `[Native("sin")] function sin(x:Number):Number;` (no body) | **rejected**, two errors: `错误: 函数没有返回值。` (the metadata line) + `错误: 函数没有过程体。` (the declaration line) |
| **P2** | class method `[Native("sin")] public function sin(x:Number):Number;` (no body) | **rejected**: `错误: 函数没有过程体。` |
| **P3** | same as P2 but **with a body** `{ return 0; }` | **compiles** (440-byte swf) |

Two conclusions:

1. **A bodyless function declaration is illegal in AS3** (interfaces excepted) ⇒ the very input we
   intend to accept is one `mxmlc` already rejects. Standard (a) holds.
2. **P3 passing ⇒ `mxmlc` ignores unknown metadata** (`[Native]` is not an error). This matters: the
   metadata name itself is **not** grounds for rejection on the AIR side; the real rejection comes
   from "no body". So the default-off behaviour in §4.10 must be **reported by us**, and cannot rely
   on AIR's semantics to backstop it.

### 1.3 The five admission standards, item by item

| # | Standard | How FFI satisfies it |
|---|---|---|
| a | Outside AIR semantics | §1.2 measured: `mxmlc` rejects a bodyless declaration; AIR has no "call an arbitrary host symbol" API |
| b | Never silent | **Hard error** naming the switch when off (§4.10); **up-front refusal** on wasm/web with the reason (§7); callback slot exhaustion is **reported**, never degraded (§4.7) |
| c | Cross-backend differences stated explicitly | native only; the wasm/web refusal text must say "the sandbox has no host symbols to resolve" (§7) |
| d | Opt-in, default product does not grow | `--features ffi` off by default; **source that writes no `[Native]` produces a byte-for-byte identical product** (no new glue, no new link entries) |
| e | Passes DoD | every milestone ships `examples/*.as` + assertion regression + bilingual docs + version bump (§8) |

---

## 2. Three routes: FFI / ANE-FRE / manifest linking

**The project already has two working native-interop channels.** FFI is the third, not the first.
Their relationship must be settled first, otherwise we end up with two overlapping mechanisms.

| | **ANE / FRE** | **Manifest linking + `vendor/*_glue`** | **FFI (this document, unimplemented)** |
|---|---|---|---|
| Identity | **AIR-orthodox** (`adl` accepts it too) | our implementation detail | **pure superset** (no AIR counterpart) |
| Packaging | `.ane` + `extension.xml` + initializer | none | **none** |
| Who writes the C | the extension author (separate project) | us (`vendor/*_glue.c`) | **nobody**: declare an existing symbol |
| ABI | the narrow `FREObject` ABI, across a DLL boundary | our internal `as_*` / `sk_*` narrow ABI | **the host C library's real ABI** |
| Types | converted through `FREObject` (lossy / has overhead) | we define them | written down explicitly by the developer |
| Redistributable | ✅ can ship as an `.ane` to other AIR projects | ✗ bound to this repo | ✗ bound to the target machine's libraries |
| Status | **implemented** ([`ane.md`](ane.md), 920 lines) | **implemented** (Skia/SQLite/FFmpeg/curl/glslang all use it) | **not scheduled** |
| Document | [`ane.md`](ane.md) | [`compile.md`](compile.md) §4 | this one |

### 2.1 Routing table

| What you want to do | Route | Why |
|---|---|---|
| Support existing `.ane` assets / redistribute to other AIR projects | **ANE** | only it has AIR-orthodox identity |
| Wire up a mature library (Skia, SQLite, libcurl…) | **manifest linking + glue** | needs real `#include`s, C++, cross-platform conditional compilation — **the generated C is header-free** (§5.1) and cannot hold that |
| Call a few existing C symbols (`sin`/`getenv`/`SDL_GetTicks`/your own `.dylib`) | **FFI** | zero packaging, zero glue, one declaration |
| Need a `struct` layout that matches the real header | **glue** (FFI can only self-check, §4.6) | header-free ⇒ the real `sizeof` is unavailable |
| Targets include web / wasm | **none of them** | the sandbox has no host symbols; FFI refuses up front (§7) |

**In one sentence**: **ANE owns "redistributable native extensions", glue owns "heavy lifting and real
headers", FFI owns "zero-packaging direct calls to existing symbols".** FFI replaces neither, and must
not be used to rewrite the Skia integration.

---

## 3. Existing foundations (six blocks, each verified)

FFI is far less work than "building interop from scratch", because most of the mechanism is already
in the repo.

### 3.1 "Directly calling host C" is already happening

`src/runtime.ts` has **358 lines containing `extern`**. Among them, `:751–754` declares and calls IOKit
directly:

```c
extern const void* CFStringCreateWithCString(const void* alloc, const char* cStr, unsigned encoding);
extern void CFRelease(const void* obj);
extern int IOPMAssertionCreateWithName(const void* type, unsigned level, const void* name, unsigned* assertionId);
extern int IOPMAssertionRelease(unsigned assertionId);
```

`as_set_idle_mode` (`:757`) inhibits idle sleep exactly this way. **What FFI has to do is not invent a
mechanism, but hand this existing channel to the user.**

Even the "a macro constant in a header exports no symbol" trap has already been hit and written down
(`:738–743`): `kIOPMAssertPreventUserIdleSystemSleep` is a `CFSTR(...)` compile-time constant, the
framework **exports no symbol** for it, so the code builds the `CFString` at runtime and releases it
immediately. That experience applies directly to §4.9's "what cannot be declared".

### 3.2 The metadata carrier already exists

`src/ast.ts:44` `Metadata { name; args: string[]; named?: Record<string,string> }`; the parser already
handles `[X]` before a declaration (`parser.ts:362`, `:456` for both positional and `key=value`
forms), and `[WasmExport("alias")]` is the positional precedent. **`[Native(...)]` needs no new
parsing mechanism.**

### 3.3 The named-feature gate already exists, and must be used

The `FEATURES` registry at `src/build.ts:1177`: `{ macro, targets, why, host? }`, six names registered
(`svg`/`formats`/`raw`/`native-shader`/`tray`/`yuv420`). Three hard constraints are already in place:
an unknown name is a **hard error before codegen** (`featureSpec`, `:1278`), an unsupported target is
refused up front (`validateFeatures`), and the build banner names the choice. `--air-app` persists the
selection into the generated manifest.

**FFI can only be the seventh name**, otherwise standard (d) is violated.

### 3.4 The link surface already exists; no new field is needed

Manifest `sources` / `objects` / `link-libs` / `link-paths` / `include-paths` / `frameworks` /
`defines` (`build.ts:61–118`). Skia, SQLite, FFmpeg, curl and glslang all go through it. **FFI reuses
`link-libs`** (§4.9).

### 3.5 `int64`/`uint64` are done ⇒ opaque pointers have a ready carrier

E9 has landed (`runtime.ts:2189–2190`, box tags **8 / 9**). Carrying `void*` in a `uint64` **completely
avoids** the red line that "a new box tag must be synced into all four of
`as_v_typeof`/`as_v_truthy`/`as_v_eq`/`as_v_str_val` plus `gc_mark_value`" (AGENTS §2.4). This is a real
synergy between FFI and E9, not a coincidence.

### 3.6 `vendor/*_glue` is the escape hatch

When real headers, C++ or platform conditional compilation are needed, the right move is a glue TU
(the **only** translation unit that `#include`s the third-party header) exposing a narrow ABI.
`vendor/sqlite_glue.c` in [`flash-data.md`](flash-data.md) §10.1 is the model. **Anything FFI cannot
hold goes here** — do not break header-free in order to squeeze it into FFI.

---

## 4. Proposed contract

> Everything below is **design**, not current behaviour. Names and shapes may still change during
> implementation; any change must be written back into this document.

### 4.1 Declaration shape

```as3
// Minimal: symbol name only; C types follow the fixed mapping in §4.2 from the AS3 types
[Native("sin")]
function sin(x:Number):Number;

// Explicit: symbol name + C return type + each C parameter type (overrides the fixed mapping)
[Native("SDL_GetTicks", "uint32_t")]
function sdlTicks():uint;

// Named arguments for irregular ABIs (§4.7 callbacks, §4.8 varargs)
[Native("qsort", callback="compare")]
function qsort(base:ByteArray, n:uint64, size:uint64, compare:Function):void;
```

Rules:

- **No function body** is the dividing line (this is exactly what `mxmlc` rejects, §1.2). With a body
  ⇒ an ordinary function and the metadata is ignored (same shape as AIR).
- The first positional argument is the **symbol name**, required; the remaining positional arguments
  are C types spelled out, overriding the return type and parameter types in order.
- **The signature is written down explicitly by the developer; there is no inference.** The C ABI has
  no type introspection; inference would mean either parsing headers (equivalent to writing our own C
  front end, violating the responsibility boundaries of AGENTS §2.1) or guessing (forbidden by §2.5).
  **This is not negotiable.**
- A declaration may appear at file level or inside a package; scoping follows ordinary free functions
  (including stage 471's block-scoped imports).

### 4.2 Type boundary table (full)

| AS3 type | C type | Direction | Notes |
|---|---|---|---|
| `Number` | `double` | in / out | passed directly, never boxed |
| `int` | `int32_t` | in / out | |
| `uint` | `uint32_t` | in / out | |
| `Boolean` | `int` | in / out | the C ABI has no `bool`; normalised to 0/1 |
| `int64` | `int64_t` | in / out | already exists (E9) |
| `uint64` | `uint64_t` | in / out | already exists (E9); **opaque pointer carrier** (§4.5) |
| `String` | `const char*` | **in only** | borrowed UTF-8; NUL termination is guaranteed (§4.3) |
| `String` | `const char*` | out | **copied immediately** into a GC string (§4.3) |
| `ByteArray` | `void*` | in / out | borrows the `data` pointer; **the length is passed explicitly by the caller** (§4.4) |
| opaque pointer | `void*` ↔ `uint64` | in / out | §4.5 |
| struct | custom POD | in / out | by value or by pointer, §4.6 |
| callback | function pointer | in | compile-time stub, §4.7 |
| `void` | `void` | **return only** | |
| `Object` / `Array` / `Class` / bare `Function` / `Dictionary` | — | **forbidden** | a GC-heap pointer means nothing outside the C world; hard error, never silent |

**`float` is not in the table**: AS3 has no 32-bit floating type, `Number` is always `double`. To call
a C function taking `float`, you must spell `"float"` explicitly and accept the **precision loss**
(`double`→`float` rounding); that belongs to the un-backstoppable boundary of §6.1, and both the docs
and the build banner must name it. **To be measured**: whether the metadata must carry an explicit
`lossy` marker to permit it.

### 4.3 Strings

**Input**: the `GCT_STRING` payload is a bare `char*`, and **every producer writes its own trailing
NUL** (the comment and the `memset` exemption at `runtime.ts:1634–1639` state this verbatim) ⇒ it can
be borrowed directly, no copy needed. Validity is **limited to the call** (§6.2).

**Return value**: a `const char*` returned by C is **copied immediately** into a GC string. Reason: we
have no way to know the lifetime of the C-side buffer (`getenv` points into the environment block,
`strerror` may be a static buffer, `inet_ntoa` is overwritten on the next call); copying is the only
sane default.

**Consequently one class of function cannot be expressed**: those returning a `malloc`ed buffer that
the caller must `free` (e.g. `strdup`). Declaring it as `String` would **leak**. The correct form
returns `uint64` plus an explicit `free` declaration:

```as3
[Native("strdup")] function strdup(s:String):uint64;
[Native("free")]   function cfree(p:uint64):void;
```

This limitation belongs in the error text: **when the C return type is `char*` and the AS3 return type
is `String`, hint "if the caller must free that buffer, use uint64 + an explicit free instead"**.

### 4.4 `ByteArray`

Mapped to a **single `void*` parameter**, not a "pointer + length" pair. Reason: real C APIs differ
wildly in their length semantics (`fread`'s `size*count`, `snprintf`'s `n-1`, `write`'s `n`);
auto-expanding into two parameters would **mismatch** the vast majority of signatures. The caller
passes the length explicitly:

```as3
[Native("fread", "size_t", "void*", "size_t", "size_t", "void*")]
function fread(buf:ByteArray, size:uint64, count:uint64, stream:uint64):uint64;
```

Three boundaries that must be reported:

1. **The compiler cannot validate the length.** Passing `size*count` larger than `buf.length` is a
   buffer overflow, and it cannot be caught (§6.1).
2. **The `length` setter reallocs** ⇒ a previously borrowed pointer becomes invalid. C must not hold
   it across calls.
3. **An empty `ByteArray`'s `data` may be `NULL`** ⇒ passing it to a C function that does not accept
   `NULL` is UB. **To be measured**: whether a "report if empty" guard should be inserted at the
   borrow point (leaning yes; the cost is one branch).

### 4.5 Opaque pointers

Carry `void*` in a `uint64`, converting via `(void*)(uintptr_t)p` / `(uint64)(uintptr_t)p`.
`uintptr_t` needs `<stdint.h>` — **but the generated C is header-free**, so follow the way
`runtime.ts` already defines `int64_t`/`uint64_t` (it already uses those types, so an equivalent
definition exists in the preamble). **To be verified**: whether `uintptr_t` is already there; if not,
convert through `uint64_t` directly (native targets have pointers ≤ 64 bits).

```as3
[Native("fopen")]  function fopen(path:String, mode:String):uint64;
[Native("fclose")] function fclose(stream:uint64):int;
```

**This is not a safe pointer**: unvalidated, not a GC root, and `fclose` on a garbage value is UB. The
docs must say plainly that "a pointer in a `uint64` is exactly as dangerous as a pointer in C" — do not
package it as a "safe handle".

### 4.6 Structs

**This is the most fragile block in the full scope**, because header-free (§5.1) ⇒ the real
`sizeof`/`offsetof` are unavailable.

**Proposed approach: byte layout + declarative checking, no AS3 object.**

```as3
// Declare the layout: field names + C types + the declared total size
[NativeStruct(name="timespec", size=16)]
class Timespec {
    public var tv_sec:int64;    // offset 0
    public var tv_nsec:int64;   // offset 8
}
```

- The struct **does not enter the GC heap**: it is bytes inside a `ByteArray` (POD), accessed at
  offsets through `ByteArray`'s `readInt`/`readUnsignedInt`/`readDouble`/`writeUTFBytes` + `endian`.
  This means **zero new boxing, zero new GC types**, and avoids the conflict between "a class instance
  carries a `gc_header`" and POD.
- The compiler emits its own `typedef struct { … } asc_ffi_timespec;` from the declaration, plus a
  **layout self-check** (§5.3).
- By-value passing emits the real struct type; by-pointer passing borrows `ByteArray.data`.

**Limitations that must be reported honestly**:

| Limitation | Consequence | What to do |
|---|---|---|
| No real header available | the self-check can only verify "the struct we emitted == the layout you declared", **not "your declaration == the library's"** | for real verification write a glue TU (§3.6) and `_Static_assert` against the real header there |
| Alignment/padding is decided by the platform ABI | the same declaration may have a different `sizeof` on x86-64 / arm64 / win32 | the self-check catches our own emission drift **at compile time**; cross-platform differences must be measured per end and registered |
| Bit fields, `#pragma pack`, flexible array members | cannot be expressed | **explicitly unsupported**, reported and pointed at glue |
| Nested structs / array members | not in the first version | to be evaluated after milestone M3 |

**Optional verification aid** (not in the first version): a probe TU compiled by the build layer that
`#include`s the real header and does `_Static_assert(sizeof(T) == N)`, to check the developer's
declaration. It is a **tool**, not part of the product.

### 4.7 Callbacks (C function pointer ← AS3 closure)

**No libffi, no runtime codegen needed**: generate fixed-arity C stubs **at compile time** per
signature.

The hard part is **context passing**: `qsort`'s comparator has **no user-data parameter**, so "one
generic stub + a `void* ctx`" does not work. Proposed approach: **a stub pool + a slot table**.

- Generate N stubs at compile time (N proposed as 64), each hard-wired to slot `i`;
- Passing a closure occupies a slot; the slot table holds that closure; the slot is released after the
  call;
- **Slots exhausted ⇒ loud error** (`FFI callback slots exhausted (64)`), no degradation, no silent
  drop.

Four red lines:

1. **GC roots**: a closure in the slot table must be a **permanent root** while registered (otherwise
   it is collected while C holds it).
2. **Exceptions must not cross C frames**: if an AS3 exception `AS_LONGJMP`s past C frames holding
   locks/resources, the consequences are uncontrolled. The stub must **catch at the boundary** and
   convert to an error return or a loud termination. **The two halves of `setjmp`/`longjmp` must not
   be mixed** (AGENTS §2.4: `_setjmp`/`_longjmp` on POSIX, the original pair on Windows/wasm).
3. **Concurrency**: the existing 4-worker pool serves only async I/O; a C library may call back from
   **another thread** (e.g. FFmpeg's log callback). The first version **supports same-thread callbacks
   only**; cross-thread is reported as unsupported.
4. **Closed compilation surface**: a callback is a new AS3 entry point. As long as it goes through the
   existing `as_fn_apply_v` dynamic dispatch, the callee set stays closed; but **the devirtualization
   direct-call proofs must be re-examined** (AGENTS §2.4 explicitly requires re-examination when a new
   entry point is introduced). **To be reviewed**, not "confirmed unaffected".

### 4.8 varargs

The `printf` family. Because the product is C, **the call site can emit `printf(fmt, a, b)` directly**,
each argument converted by its static type.

- The metadata marks `varargs=true`; fixed parameters are declared as usual, and the variadic part is
  decided by **the arguments at the call site**.
- **Default argument promotions** (C ABI): `float`→`double`, `int8/16`→`int`. Our `Number` is already
  `double` and our `int` is already `int32_t`, so the common paths align naturally.
- **A format string that disagrees with the arguments is UB** (`%d` with a `double`). clang has
  built-in format checking for **known names** like `printf`, but not for arbitrary varargs functions,
  and AGENTS §2.6 **forbids `__attribute__((format))`** ⇒ no check can be added to an arbitrary
  function. **To be measured**: whether clang's built-in check for `printf` still fires under a
  header-free declaration. If it does, it is a free safety net; if not, this boundary can only be
  reported honestly.

### 4.9 Symbols and linking

- **Libraries go through the existing `link-libs`**; no new field. An optional library name in the
  metadata is for **diagnostics and readability only** and takes no part in the link decision.
- Platform differences must be stated: macOS's `libm` lives in `libSystem` (**no `-lm` needed**),
  Linux needs it.
- A symbol that cannot be resolved at link time ⇒ a linker error (already loud). Improvement: put an
  **AS3 source-location comment** above the generated `extern` so the user can trace a linker error
  back to the declaration (§5.5).
- **Collision guard** (new, mandatory): if the symbol name falls inside our own runtime identifier
  space (`as_*` / `sk_*` / `gc_*` etc., the reserved-name table, see [`c-naming.md`](c-naming.md)) ⇒
  **hard error**. Otherwise one `[Native("as_alloc")]` from a user could quietly rewrite the runtime.
- **Two different signatures for the same symbol ⇒ hard error** (conflicting declarations are already
  an error in C).
- **What cannot be declared**: macro constants in headers (`#define`), `static inline` functions,
  C++ mangled names. IOKit's `CFSTR` constant is the concrete instance (§3.1). All of these point at
  glue.

### 4.10 Behaviour when the feature is off

A `[Native]` bodyless declaration in the source while `--features ffi` is off ⇒ **hard error**, naming
the switch:

```
Codegen error at 12:1: [Native] requires the 'ffi' feature (an AIR-superset enhancement).
  enable it with --features ffi  (native only; see docs/zh-cn/ffi.md)
```

**It must not be silently ignored**: `mxmlc` ignores unknown metadata (§1.2 P3), but once ignored that
bodyless function is already illegal in AIR; if we ignored it silently we would produce C that
"compiles but whose call site has no definition" — exactly the shape §2.5 forbids.

---

## 5. The shape of the generated C

### 5.1 header-free is a hard constraint

AGENTS §2.6: the generated C **writes no `__attribute__`, no inline assembly**, and stays header-free.
So FFI **cannot** `#include <stdio.h>` to obtain the real prototype — it can only emit its own `extern`
declaration. This constraint is what decides the struct approach of §4.6 and the "what cannot be
declared" list of §4.9.

### 5.2 Naming exemption and disambiguation

An FFI symbol must be emitted **verbatim**, bypassing the sanitize channel (otherwise `sin` would be
renamed and the link would fail). This is a **new exemption category** in
[`c-naming.md`](c-naming.md) and must be registered there. An exemption is not a free-for-all: the
collision guard of §4.9 is its counterpart.

### 5.3 C99 layout self-check

The discipline at `build.ts:2322` is "the generated `.c` stays **C99**" (only the C++ glue uses
`-std=c++17`). `_Static_assert` is C11 and **cannot be used**. Use the C99 negative-array-size trick:

```c
/* [NativeStruct] timespec: declared size 16 */
typedef struct { int64_t tv_sec; int64_t tv_nsec; } asc_ffi_timespec;
typedef char asc_ffi_timespec_size_check[(sizeof(asc_ffi_timespec) == 16) ? 1 : -1];
```

A declared size that disagrees ⇒ a **compile-time** error (negative array size), no need to wait for
runtime memory corruption. Note it verifies "what we emitted == what you declared", **not** "what you
declared == the library's" (§4.6).

### 5.4 Interaction with `static` tree-shaking

AGENTS §2.6: non-exported file-scope functions are uniformly marked `static` so `-O2` can prune the
call graph from `main`. An `extern` declaration is **unaffected** (it is not a definition), but **the
call site must be reachable**, otherwise the whole FFI call is pruned — which is correct behaviour,
not a defect. The docs must state that "a `[Native]` declaration nobody calls does not enter the
product".

### 5.5 Readability

Every `extern` carries a provenance comment so a C programmer can trace it back to the AS3:

```c
/* [Native("sin")] declared at examples/ffi-math.as:7 */
extern double sin(double);
```

---

## 6. Red lines and the safety boundaries that cannot be backstopped

**This is the most important section of this document. FFI is inherently unsafe, the compiler cannot
backstop it, and that must be reported honestly rather than papered over as "safe".**

### 6.1 A wrong signature = UB, and it cannot be caught

The C ABI has no type introspection. Declaring `sin` as taking `int` when it actually takes `double`
still compiles and links, and the runtime result is garbage or a segfault. **All we can do** is: arity
checks, legality checks within the type table, the collision guard, the layout self-check. **What we
cannot do**: verify that the declaration agrees with the real library.

The docs, `--help` and the build banner must all say this plainly. **Do not** advertise FFI as "safe
native interop".

### 6.2 GC: the validity window of a borrowed pointer

- The GC is a **non-moving** Mark-Sweep ⇒ a borrowed pointer's address is stable while the object is
  alive.
- During a synchronous C call the `ByteArray`/`String` is on the AS3 stack ⇒ the **conservative C stack
  scan** keeps it alive.
- **But a pointer held long-term on the C side is not a GC root**: the conservative scan walks the C
  stack, not pointer variables in the C heap. Once the object is collected, that pointer dangles.
- ⇒ **A borrow is valid only for the duration of the call**; to hold it across calls you must keep the
  reference alive on the AS3 side yourself (and even then a copy in the C heap is not guaranteed to be
  traced).

### 6.3 Callback re-entry and the exception boundary

See the four items of §4.7. The core: **exceptions must not cross C frames**, and the two halves of
`setjmp`/`longjmp` must not be mixed.

### 6.4 Closed compilation surface / devirtualization

See item 4 of §4.7. **To be reviewed**; "unaffected" must not be presumed.

### 6.5 Floating-point discipline

`-ffp-contract=off` is a **semantic flag**, not an optimisation knob (AGENTS §2.4). FFI does not change
this: the floating-point behaviour inside a C function is decided by **that library**, we cannot
control it and should not pretend to. `Number`↔`double` passes directly and introduces no extra
rounding; a `float` parameter does (§4.2).

### 6.6 Platform ABI differences

| Difference | Impact |
|---|---|
| x86-64 SysV vs Windows x64 calling convention | the first 4/6 integer parameters go in registers vs RCX/RDX/R8/R9; **handled by the C compiler**, we write none of it |
| `long` width | 64-bit on Linux/macOS, 32-bit on Windows ⇒ **always declare `size_t`/`long` explicitly as `uint64` and measure per end** |
| Struct alignment/padding | §4.6 |
| 32-bit targets (windows-x86) | pointers are 32-bit; the `uintptr_t` conversion must be correct |
| Whether `libm` is separate | on macOS it is inside `libSystem` |

**Every end must be measured**; "unchanged by construction" is not a licence to claim alignment (this
is existing project discipline).

---

## 7. Cross-backend: native only

| Target | Behaviour |
|---|---|
| `native` | supported (once the feature is on) |
| `wasm` (WASI) | **refused up front**: the WASI sandbox has no host symbols to resolve |
| `web` (emcc) | **refused up front**: the browser sandbox, same reason |

The refusal text follows the `svg`/`raw` precedent (`FEATURES.why`) and exits **before codegen**, saying
what is missing:

```
feature 'ffi' is not available with --target wasm
  a wasm sandbox has no host symbols to resolve; [Native] declarations cannot link there
```

**Not** a screenful of `undefined symbol`. This is exactly what standard (c) requires.

---

## 8. Milestones

Each milestone passes DoD independently (AGENTS §4): `examples/*.as` + assertion regression + bilingual
doc sync + version bump. **One milestone, one stage number**, taken as the highest already used +1 per
the `TODO.md` numbering convention.

| Milestone | Scope | Acceptance example (proposed) | Key pins |
|---|---|---|---|
| **M1** | scalars (`Number`/`int`/`uint`/`Boolean`/`int64`/`uint64`) + `String` in/out + `void`; the `--features ffi` gate; the collision guard; hard error when off | `examples/ffi-math.as`: call `sin`/`pow`/`fabs` and reconcile against AS3 `Math` | hard error when the feature is off, wasm up-front refusal, verbatim `extern` emission, call site survives `static` pruning |
| **M2** | `ByteArray` borrowing + opaque pointers (`uint64`) + returned-string copying | `examples/ffi-file.as`: `fopen`/`fread`/`fclose` to read a file, reconciled against `FileStream` | borrowed pointer is not copied, returned string is a copy, empty-`ByteArray` guard |
| **M3** | structs (byte layout + C99 self-check) | `examples/ffi-struct.as`: `clock_gettime` filling a `timespec`, reconciled against `Date` | negative layout case (wrong declared size ⇒ compile-time red), per-end `sizeof` measurement table |
| **M4** | callbacks (stub pool) + varargs | `examples/ffi-callback.as`: `qsort` sorting int32s in a `ByteArray` with an AS3 comparator | slot exhaustion reported, exceptions do not cross C frames, the slot table is a GC root, varargs promotions |

**Two things must happen before M1**:

1. **An `adl` runtime baseline**: §1.2 of this document only measured `mxmlc`'s **compile-time**
   rejection. The runtime comparison (how the AIR side computes the same mathematical result) must be
   established in M1, otherwise "reconcile" has nothing to stand on.
2. **Devirtualization re-examination** (§6.4): a conclusion must be reached before M4, not deferred
   until after implementation.

**Doc sync at the end of every milestone**: besides this document and `enhancements.md` §4.6, you
**must** add an `ffi` row to the named-feature table in [`compile.md`](compile.md) §3.4.2, check that
the section's unknown-name error example lists the same names as `knownFeatures()`, and sync §3.4.2.1
(`--air-app` persistence), §4 (the manifest `features` value list), the table in `enhancements.md`
§1.4, both READMEs and `TODO.md`. The full checklist and the reasoning are in
[`lottie.md`](../zh-cn/lottie.md) §8.2 (Chinese only for now) — both enhancements share the same sync
obligations.

---

## 9. Risks and the to-be-measured list

| # | Item | Nature | Where |
|---|---|---|---|
| 1 | Declaration disagrees with the real library ⇒ UB | **cannot be backstopped**, can only be reported | §6.1 |
| 2 | Struct declaration disagrees with the real header | **cannot be backstopped** (header-free); glue is the only real verification path | §4.6 |
| 3 | Whether `float` precision loss needs an explicit `lossy` marker | **to be measured / decided** | §4.2 |
| 4 | Whether an empty `ByteArray`'s `data` is `NULL`, and whether to insert a guard | **to be measured** | §4.4 |
| 5 | Whether the preamble already has an equivalent `uintptr_t` definition | **to be verified** | §4.5 |
| 6 | Whether clang's built-in format check for `printf` fires under a header-free declaration | **to be measured** | §4.8 |
| 7 | Callback impact on the closed compilation surface / devirtualization | **to be reviewed** | §6.4 |
| 8 | Cross-thread callbacks | **explicitly unsupported in the first version** | §4.7 |
| 9 | Bit fields / `#pragma pack` / flexible arrays / nested structs | **explicitly unsupported in the first version** | §4.6 |
| 10 | `long`/`size_t` width and struct alignment per end | **measure per end**, never claim by construction | §6.6 |
| 11 | Whether the callback slot bound N=64 is enough | **to be measured** (settle from real use cases) | §4.7 |
| 12 | The `adl` runtime baseline | **must be established before M1** | §8 |

**Explicitly not doing** (out of scope, not "deferred"): `dlopen`/dynamic loading, libffi, runtime
trampolines, direct calls to C++ mangled names, automatic header parsing. The first three violate
zero-third-party-dependency or header-free; the last two violate the responsibility boundaries.

---

## 10. File index and relationship to the existing docs

| File | Relationship |
|---|---|
| [`enhancements.md`](enhancements.md) §4.6 | **the prior prose** (4 lines). This document expands it; the criteria and five standards remain those of that document's §1/§2 |
| [`enhancements.md`](enhancements.md) §1.4 | named-feature rules (`--features`); FFI is the seventh name |
| [`ane.md`](ane.md) | the complete ANE/FRE account (920 lines). Routing in §2 |
| [`compile.md`](compile.md) **§3.4.2** | **the named-feature table + the unknown-name error example: landing `--features ffi` requires adding a row and checking the `known:` list**. That table calls itself "complete", so a missing row makes the prose lie (same as [`lottie.md`](../zh-cn/lottie.md) §8.2) |
| [`compile.md`](compile.md) §4 | build manifest fields (`link-libs` etc.). FFI reuses them, adds none |
| [`c-naming.md`](c-naming.md) | reserved-name table and disambiguation. An FFI symbol is a **new exemption category**, to be registered at implementation time |
| [`flash-data.md`](flash-data.md) §10.1 | the `vendor/sqlite_glue.c` model — how to write the glue escape hatch |
| `TODO.md:21093` | the E11 list row (not scheduled). Update per stage at implementation time |
| `src/build.ts:1177` | the `FEATURES` registry — where the `ffi` name is registered |
| `src/ast.ts:44` | `Metadata` — the carrier for `[Native]` |
| `src/runtime.ts:751` | the IOKit `extern` precedent — "directly calling host C" is already happening |
| `temp/ffidoc/P{1,2,3}.as` | the `mxmlc` probes of §1.2 |

**This document does not copy** drift-prone full lists (the reserved-name table, the complete manifest
field table, the GC type ledger) — each has its own authoritative document, and this one only points at
them.