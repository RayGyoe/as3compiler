// Semantic symbols and types: registers classes/functions, maps AS3 source
// types to C types, flattens inheritance, and answers visibility queries.

import type { Program, ASType, Param, Expr, Stmt, Visibility, Metadata } from './ast.ts';
import { C_RESERVED_HEADERS } from './c-reserved.gen.ts';

// Semantic type representation used during code generation.
export type CType =
  | { kind: 'int' }
  | { kind: 'uint' }
  // 64-bit integers: an opt-in enhancement (AIR has no such types, so accepting
  // the names can never change how an AIR-valid program compiles). They are
  // Number subtypes for `is` purposes, like int/uint, but keep full 64-bit width
  // in their own arithmetic.
  | { kind: 'int64' }
  | { kind: 'uint64' }
  | { kind: 'number' }
  | { kind: 'bool' }
  | { kind: 'string' }
  | { kind: 'null' }
  | { kind: 'object'; className: string }
  | { kind: 'interface'; name: string }
  | { kind: 'array' }
  | { kind: 'vector'; elem: CType }
  | { kind: 'record' }
  | { kind: 'any' }
  | { kind: 'function' }
  | { kind: 'class' }
  | { kind: 'dict' }
  | { kind: 'regexp' }
  | { kind: 'xml' }
  | { kind: 'xmllist' }
  | { kind: 'void' };

// `name` is the AS3 member name; `cName` is the C storage slot it occupies in
// the flattened struct. They differ only when a field shadows an inherited field
// of the same name: AS3 scopes a private member to its declaring class, so the
// two declarations are DISTINCT slots that must not be collapsed into one C
// member (see expandInheritance). `cName` is undefined until flattening runs for
// its class, since `name` alone cannot tell whether a collision will occur.
export interface FieldInfo { type: CType; init: Expr | null; visibility: Visibility; owner: string; isStatic: boolean; isConst: boolean; name?: string; cName?: string;
  // TRUE for a built-in property that AIR declares as an ACCESSOR PAIR (`get p` /
  // `set p`) even though our C representation stores it as a plain field (direct
  // member access is the faster, semantically-equivalent form). It matters only to
  // the interface-conformance check and the interface vtable: a class that
  // inherits e.g. `DisplayObject.y` DOES satisfy an interface's `get y`/`set y`,
  // while a USER `public var y` does not. Measured on adl 51.4.1 (temp/accprobe*):
  // `class T extends Sprite implements I{get/set x}` compiles, `extends Sprite`
  // with `name`/`visible`/`alpha`/`rotation`/`scaleX`/`scaleY`/`blendMode`/
  // `transform` all compile too, as do the `InteractiveObject` properties; but
  // `extends Point`/`extends Rectangle` (x is a var), `Event.bubbles`/
  // `cancelable`/`target` (vars, unlike `Event.type`) and a user `public var` are
  // all REJECTED by AIR.
  isAccessor?: boolean; }
export interface MethodInfo { returnType: CType; params: Param[]; owner: string; visibility: Visibility; isStatic: boolean; isFinal: boolean; isGetter: boolean; isSetter: boolean; metadata?: Metadata[]; isProxyNs?: boolean; ns?: string; }
// A free function's signature belongs to the SCOPE that declares it, exactly like
// a class's members: `importAlias` is that scope's import table (see
// Parser.activeImports), so every consumer of `params` resolves the type names the
// way the declaring file spells them instead of the caller's meaning.
export interface FuncInfo { returnType: CType; params: Param[]; metadata?: Metadata[]; importAlias: Map<string, string>; }

// The ten interceptor methods of flash.utils.Proxy, which AIR declares in the
// `flash_proxy` namespace rather than the public one. They are still registered as
// methods (so `flash_proxy override function ...` passes override checking and
// fills a vtable slot) but they are NOT public traits: a public-namespace access on
// a proxy receiver is a MISS that goes through the proxy's own callProperty /
// getProperty instead (measured on adl 51.4.1: `p.getProperty("x")` on a subclass
// that overrides everything returns callProperty's value, while on a bare subclass
// it throws #2090 callProperty — NOT #2088 getProperty). The distinction is kept in
// the emitted code by storing these reflection-table entries under the mangled name
// `flash_proxy::<name>`, which as_proxy_invoke looks up but a public dynamic access
// (`p["getProperty"]`, `p.getProperty`) never matches.
export const PROXY_NS_METHODS = new Set<string>([
  'getProperty', 'setProperty', 'deleteProperty', 'hasProperty', 'callProperty',
  'getDescendants', 'nextNameIndex', 'nextName', 'nextValue', 'isAttribute',
]);

// A single ordered slot in a class vtable. Methods, getters, and setters share one
// flattened list so overrides replace an inherited slot in place and new members
// append — this keeps a subclass vtable layout-identical (prefix-stable) to its
// superclass vtable, which is what lets a base-typed reference (`Texture* t`)
// dispatch a virtual getter/setter to the runtime subclass implementation.
export interface VtableSlot { kind: 'method' | 'getter' | 'setter'; name: string; info: MethodInfo; }

// A function/method marked [WasmExport] that must be exposed in the .wasm export
// table. `symbol` is the generated C symbol name; `alias` is the optional
// [WasmExport("alias")] override for the JS-facing export name (a C wrapper with
// that name is emitted and exported). `returnType`/`params` carry the resolved C
// signature so the emitter can generate the alias wrapper and index.ts can write
// the export manifest.
export interface ExportedSymbol {
  symbol: string;
  alias: string | null;
  returnType: CType;
  params: { name: string; type: CType }[];
}
export interface ConstructorInfo { params: Param[]; }
export interface InterfaceInfo {
  // Plain methods only (public-namespace traits). Accessors live in their own maps
  // below: AS3 lets `get x` and `set x` coexist under the SAME name, and a single
  // name-keyed map let whichever came last in source silently overwrite the other
  // — `interface ISound3DDriver { function get sourceSound():Sound; function set
  // sourceSound(v:Sound):void; }` lost the getter, so every read of that property
  // through the interface threw "setter ... used as a value".
  methods: Map<string, MethodInfo>;
  getters: Map<string, MethodInfo>;
  setters: Map<string, MethodInfo>;
  importAlias?: Map<string, string>;
  // Parent interfaces of `interface I extends A, B`, resolved to FQNs. Recorded so
  // the method maps can be merged transitively and so a class implementing I is
  // also treated as an instance of every parent.
  extends?: string[];
  // AVM2-spelled interface name for user-visible messages (`foo.IFoo` ->
  // `foo::IFoo`, package-less -> `IFoo`), mirroring the `pkg::Class` shape AIR
  // prints for a method qname. The map KEY is the sanitized C identifier
  // (`foo_IFoo`), which must never leak into an error message; without this the
  // Function-value #1063 path printed `foo_IFoo/m()` instead of an AS3 name.
  reflectFqn?: string;
}
export interface ClassInfo {
  // Instance storage slots, keyed by C member name (see FieldInfo.cName). Exactly
  // one entry per DECLARATION, so a shadowing field appears under its own
  // mangled key next to the inherited slot it shadows. Use `fieldSlot()` to look
  // a slot up by AS3 name.
  fields: Map<string, FieldInfo>;
  // AS3 instance-field name → key into `fields`. Built by expandInheritance for
  // every class so a shadowed name resolves to the innermost declaration.
  fieldKeys?: Map<string, string>;
  methods: Map<string, MethodInfo>;
  staticFields: Map<string, FieldInfo>;
  staticMethods: Map<string, MethodInfo>;
  getters: Map<string, MethodInfo>;
  setters: Map<string, MethodInfo>;
  // Static getters/setters are kept separate from instance ones so a class may
  // declare `get context()` (instance) and `static get context()` together — AS3
  // allows the same name in both namespaces, but a single Map keyed by name
  // would let one silently overwrite the other.
  staticGetters?: Map<string, MethodInfo>;
  staticSetters?: Map<string, MethodInfo>;
  constructor: ConstructorInfo;
  superClass: string | null;
  isFinal: boolean;
  // Dynamic class: instances may gain arbitrary string-keyed properties at
  // runtime (AS3 `dynamic class`). The struct gets an extra `as_object* _dyn`
  // slot table and undeclared member access routes through as_dyn_get/set.
  isDynamic?: boolean;
  // A "shell" class: registered for API SHAPE only, with no native backend behind
  // it. emit.ts generates its `_ctor`/`_new`/method bodies from this registration
  // (see emitShellClasses): every method is a no-op stub returning the type's zero
  // value, and one loud one-time warning is printed to stderr the first time such a
  // stub is reached. Used for the AIR surface a real project imports but this
  // build cannot implement (NativeProcess, StageWebView, Microphone, ...) so the
  // sources still type-check and compile; see README-CN.md "Shell classes".
  shell?: boolean;
  // Array-backed subclass (`class X extends Array`, e.g. com.hurlant.util.der.
  // Sequence). There is no C struct for `Array` to inherit from, so the subclass
  // carries a hidden `as_array* _arr` slot allocated in `X_new`, and every
  // operation Array would serve (index get/set, `length`, the Array methods,
  // for-in/for-each) is emitted against that slot. The flag is INHERITED along
  // the super chain (`Set extends Sequence`), exactly like isDynamic.
  arrayBacked?: boolean;
  // Proxy subclass (`extends flash.utils.Proxy`). Dynamic property access on
  // such an instance is INTERCEPTED by the ten flash_proxy methods instead of
  // falling back to the `_dyn` slot table: a miss routes to getProperty /
  // setProperty / hasProperty / deleteProperty / callProperty, and enumeration
  // runs the nextNameIndex/nextName/nextValue protocol (measured on adl 51.4.1,
  // temp/proxyprobe/). The flag is INHERITED along the super chain like
  // `isDynamic` — AIR's base Proxy methods exist only to throw #2088..#2093 /
  // #2105..#2107, so a bare `extends Proxy` subclass is a proxy all the same.
  implements: string[];
  packageName: string | null;
  // AS3 fully-qualified class name (`包::类`, e.g. "starling.display::DisplayObject").
  // Filled at registration for user classes (so getQualifiedClassName can return
  // it without reverse-engineering the sanitized C name); undefined for built-ins
  // (which have no package, and are also excluded from the getDefinitionByName
  // registry). Doubles as the "user class" marker for that registry.
  fqn?: string;
  // The name AIR PRINTS for a class that is not a user class: the `flash.*`
  // built-ins (measured on adl 51.4.1, temp/pkgA/fqn-result.txt). It feeds the
  // vtable's reflectable fqn slot -- so TypeError #1034 / #1056 / #1069 messages,
  // getQualifiedClassName, getQualifiedSuperclassName, describeType and the
  // Vector element name all spell "flash.display::Sprite" the way AIR does --
  // while staying SEPARATE from `fqn`, which gates the class-VALUE machinery
  // (`_cls` objects + the getDefinitionByName registry): built-ins have no
  // constructor thunk, so marking them with `fqn` would emit `X_cls` objects that
  // reference a missing `X_new` and fail to link.
  reflectFqn?: string;
  // Import-aware short-name -> C class key resolution for THIS class's file.
  // Populated from the `import` statements preceding the class, so that
  // `flash.display.Sprite` and `starling.display.Sprite` can coexist across files
  // even though the global typeAlias short-name table can only hold one of them.
  importAlias?: Map<string, string>;
  // Source-file identifier (set in --air-app mode): a per-file anonymous-namespace
  // key used for same-file `internal` visibility.
  fileId?: string;
  // Unified ordered vtable slot list (methods + getters + setters), flattened
  // super-first in expandInheritance. Used by the emitter to declare vtable struct
  // function-pointer fields and to fill the static vtable instance in the same
  // order. See VtableSlot.
  vtableSlots?: VtableSlot[];
}

// Source position of the construct the semantic layer is CURRENTLY processing.
//
// AGENTS.md §2.5: every error must carry a line:col. The semantic layer throws
// from 150+ sites, most of which are deep inside a walk and have no token in hand.
// Rather than threading a position through all of them, the emitter/symbols layer
// publishes the position of the statement/member it is visiting (`setGenPos`,
// stamped by the parser onto those nodes) and `CodegenError` reads it as its
// default. A site that DOES know a better position can still pass one explicitly.
let genLine: number | undefined;
let genCol: number | undefined;

export function setGenPos(line?: number, col?: number): void {
  genLine = line;
  genCol = col;
}

// The message WITHOUT the `Codegen error at L:C: ` prefix. Callers that inspect or
// re-wrap a message (the `with` lexical fallback, the constructor-argument
// rethrow) must work on the bare text -- otherwise the prefix breaks their anchors
// or gets prepended twice.
export function codegenBareMessage(error: CodegenError): string {
  return error.message.replace(/^Codegen error at \d+:\d+: /, '');
}

export class CodegenError extends Error {
  line?: number;
  col?: number;
  constructor(message: string, line: number | undefined = genLine, col: number | undefined = genCol) {
    // Same shape as LexError/ParseError (`Lex error at 1:16: ...`), so the CLI's
    // top-level handler prints a locatable message for all three layers. A throw
    // from outside any stamped construct keeps the bare message rather than
    // inventing a position.
    super(line === undefined ? message : `Codegen error at ${line}:${col}: ${message}`);
    this.line = line;
    this.col = col;
  }
}

// AS3 source type -> C semantic type. `null` (untyped) defaults to `int`.
// Interface names resolve to `interface` (a reference = object pointer + vt).
// Namespaced types carry a package prefix: `foo.bar.Baz` -> C identifier `foo_bar_Baz`.
const interfaceNames = new Set<string>();
// short class/interface name -> sanitized fully-qualified name (C identifier).
const typeAlias = new Map<string, string>();
// package -> (short name -> sanitized FQN) for the USER classes/interfaces of this
// program. AS3 resolves a bare type name against the file's OWN PACKAGE, so a file
// in `com.svgaplayer` that says `FrameEntity` means `com.svgaplayer.FrameEntity`
// even when another package (`com.svgaplayer.proto`) declares a class of the same
// name. The global `typeAlias` above is last-wins across ALL files and cannot
// express that, so this table is what `buildImportAlias` seeds a file's alias map
// from (measured on the talkmed-meeting AIR app: `com/svgaplayer/SpriteEntity.as`
// has no import for FrameEntity, so `new FrameEntity(spec)` bound to the proto
// class -- which declares no constructor -- and failed "too many arguments").
const packageTypes = new Map<string, Map<string, string>>();

// Full C reserved-word table: C keywords plus libc/libm/POSIX/stdio/string.h/
// dirent/sys*/time.h/setjmp symbols that the generated C links against (Skia/
// SDL2/libc/libm). This is far wider than the C-keyword-only set the emitter
// previously guarded, so common AS3 identifiers like `index`/`time`/`log`/`data`
// (frequent variable/field/method names) can no longer collide with library
// symbols at file scope. See docs/zh-cn/c-naming.md §4.
//
// TWO parts, and the split is deliberate:
//   * `C_RESERVED_SEED` below is hand-written and carries the names the current
//     machine's header sweep cannot see -- above all the POSIX surface
//     (`fork`/`getpid`/`dup2`/...) that MSVC has no header for.
//   * `C_RESERVED_HEADERS` is generated by `scripts/gen-c-reserved.ts` from the
//     header surface the generated C actually includes. It exists because a
//     hand-written list is always one forgotten family away from a hard error:
//     `bind` was missing from the seed while its neighbours `div`/`free`/`time`
//     were present, so a public `function bind()` was emitted verbatim and
//     collided with <winsock.h>'s `bind(SOCKET, sockaddr*, int)` --
//     `conflicting types for 'bind'` on Windows, and the same name is declared by
//     <sys/socket.h> on POSIX. See asaotui/compiler-gaps.md G8.
// The union is a superset of either, which is what matters: over-inclusion only
// renames a name nobody would have collided on, under-inclusion is a compile
// error in a user's program.
const C_RESERVED_SEED = new Set<string>([
  // C keywords + extensions
  'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do',
  'double', 'else', 'enum', 'extern', 'float', 'for', 'goto', 'if', 'inline',
  'int', 'long', 'register', 'restrict', 'return', 'short', 'signed', 'sizeof',
  'static', 'struct', 'switch', 'typedef', 'union', 'unsigned', 'void',
  'volatile', 'while', '_Bool', '_Complex', '_Imaginary', 'asm', 'typeof', 'main',
  // Leading-underscore keyword aliases: MSVC also recognises `_restrict`, and both
  // GCC/Clang/MSVC recognise `__restrict` — so `restrict` (TextField.restrict) must
  // keep gaining underscores past both (→ `___restrict`) to be a valid field name
  // on every platform, not just on GCC/Clang where `_restrict` happens to be legal.
  '_restrict', '__restrict',
  // type names / macros
  'NULL', 'NAN', 'INFINITY', 'bool', 'true', 'false', 'unix', 'linux',
  // stdio
  'stdin', 'stdout', 'stderr', 'FILE', 'EOF', 'printf', 'fprintf', 'putchar',
  'puts', 'fputs', 'fgetc', 'fputc', 'getc', 'putc', 'getchar', 'scanf', 'sscanf',
  'fscanf', 'snprintf', 'sprintf', 'vsnprintf', 'vsprintf', 'vprintf', 'vfprintf',
  'fopen', 'freopen', 'fclose', 'fread', 'fwrite', 'fseek', 'fseeko', 'ftell',
  'ftello', 'rewind', 'perror', 'tmpfile', 'tmpnam', 'setbuf', 'setvbuf', 'fflush',
  'ungetc', 'feof', 'ferror', 'clearerr', 'fileno', 'fdopen', 'popen', 'pclose',
  // stdlib
  'exit', 'abort', 'atexit', 'getenv', 'calloc', 'malloc', 'realloc', 'free',
  'memcpy', 'memmove', 'memset', 'strlen', 'memchr', 'memcmp', 'memccpy', 'swab',
  'random', 'srandom', 'rand', 'srand', 'system', 'abs', 'labs', 'div', 'ldiv',
  'qsort', 'bsearch', 'atoi', 'atol', 'atof', 'gets', 'remove', 'rename',
  'strtol', 'strtoul', 'strtoll', 'strtoull', 'strtod', 'strtof', 'strtold',
  'mblen', 'mbtowc', 'wctomb', 'mbstowcs', 'wcstombs', 'realpath', 'mkstemp',
  'mkdtemp', 'mktemp', 'setenv', 'unsetenv', 'putenv', 'posix_memalign',
  'aligned_alloc', 'arc4random', 'valloc', 'alloca',
  // math / libm
  'log', 'log2', 'log10', 'log1p', 'pow', 'sqrt', 'cbrt', 'exp', 'exp2', 'expm1',
  'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2', 'sinh', 'cosh', 'tanh',
  'fabs', 'floor', 'ceil', 'round', 'trunc', 'fmod', 'hypot', 'remainder',
  'acosh', 'asinh', 'atanh', 'erf', 'erfc', 'tgamma', 'lgamma', 'fmax', 'fmin',
  'fma', 'fdim', 'copysign', 'nearbyint', 'rint', 'lrint', 'llrint', 'lround',
  'llround', 'frexp', 'ldexp', 'modf', 'scalbn', 'scalbln', 'ilogb', 'logb',
  'nan', 'nanf', 'nextafter', 'nexttoward', 'remquo', 'j0', 'j1', 'jn', 'y0',
  'y1', 'yn', 'gamma', 'drem', 'finite', 'significand',
  // unistd / POSIX
  'fork', 'sleep', 'usleep', 'sync', '_exit', 'pipe', 'dup', 'dup2', 'pause',
  'alarm', 'getpid', 'getppid', 'open', 'link', 'unlink', 'access', 'kill',
  'raise', 'read', 'write', 'close', 'signal', 'time', 'lseek', 'chdir', 'fchdir',
  'getcwd', 'isatty', 'ttyname', 'execv', 'execve', 'execvp', 'execl', 'execlp',
  'execle', 'getuid', 'geteuid', 'getgid', 'getegid', 'setuid', 'setgid', 'seteuid',
  'setegid', 'getpgrp', 'setpgid', 'setsid', 'getsid', 'truncate', 'ftruncate',
  'rmdir', 'chown', 'fchown', 'lchown', 'readlink', 'symlink', 'nice', 'crypt',
  'encrypt', 'brk', 'sbrk', 'gethostname', 'sethostname', 'getlogin', 'fsync',
  'fdatasync', 'pread', 'pwrite', 'environ', 'getopt', 'optarg', 'optind', 'opterr',
  'optopt', 'confstr', 'pathconf', 'fpathconf', 'sysconf', 'chroot', 'vfork',
  'daemon', 'setgroups', 'getgroups',
  // poll.h / sys/select.h. MISSING FROM BOTH TABLES until a probe named an AS3
  // function `poll()` and the emitted `static void poll()` collided with the header's
  // non-static declaration ("static declaration of 'poll' follows non-static
  // declaration"). `poll.h` IS in gen-c-reserved.ts's POSIX_HEADERS, so the sweep
  // should have carried it -- it did not reach the committed table, and the seed is
  // the documented place for "the names one platform's sweep cannot see".
  'poll', 'ppoll', 'select', 'pselect', 'pollfd', 'nfds_t', 'fd_set',
  'FD_SET', 'FD_ZERO', 'FD_ISSET', 'FD_CLR', 'timeval',
  // string.h / strings.h (legacy BSD aliases)
  'index', 'rindex', 'bcopy', 'bzero', 'bcmp', 'ffs', 'ffsl', 'ffsll', 'fls',
  'flsl', 'flsll', 'strcasecmp', 'strncasecmp', 'strcpy', 'strncpy', 'strcat',
  'strncat', 'strcmp', 'strncmp', 'strchr', 'strrchr', 'strstr', 'strtok', 'strdup',
  'strndup', 'strerror', 'strspn', 'strcspn', 'strpbrk', 'strcoll', 'strxfrm',
  'strsep', 'stpcpy', 'stpncpy', 'strnlen', 'strlcpy', 'strlcat',
  // dirent / sys/mman / sys/stat / sys/wait / signal / setjmp
  'opendir', 'readdir', 'closedir', 'rewinddir', 'seekdir', 'telldir', 'scandir',
  'alphasort', 'dirfd', 'fdopendir', 'mmap', 'munmap', 'mprotect', 'madvise',
  'msync', 'mlock', 'munlock', 'mlockall', 'munlockall', 'mincore', 'shm_open',
  'shm_unlink', 'stat', 'fstat', 'lstat', 'fstatat', 'chmod', 'fchmod', 'fchmodat',
  'mkdir', 'mkdirat', 'mkfifo', 'mknod', 'umask', 'futimens', 'utimensat', 'wait',
  'waitpid', 'wait3', 'wait4', 'sigaction', 'sigaddset', 'sigdelset', 'sigemptyset',
  'sigfillset', 'sigismember', 'sigprocmask', 'sigsuspend', 'sigpending', 'sigwait',
  'killpg', 'psignal', 'setjmp', 'longjmp', '_setjmp', '_longjmp', 'sigsetjmp',
  'siglongjmp', 'errno',
  // time.h
  'clock', 'times', 'gmtime', 'localtime', 'mktime', 'ctime', 'asctime', 'strftime',
  'strptime', 'difftime', 'timegm', 'timelocal', 'tzset', 'daylight', 'timezone',
  'tzname', 'nanosleep', 'clock_gettime', 'clock_settime', 'clock_getres',
  'ctime_r', 'asctime_r', 'gmtime_r', 'localtime_r', 'gettimeofday',
]);

export const C_RESERVED = new Set<string>([...C_RESERVED_SEED, ...C_RESERVED_HEADERS]);

// The BLOCK-SCOPE table (locals, fields, params): the hand-written seed ONLY.
//
// Deliberately NOT the header sweep, and this is a hard constraint, not caution:
// the built-in classes are emitted with hand-written C bodies that spell their own
// fields literally -- `o->_time`, `o->socket`, `tf->___restrict`. A struct field
// and the body that touches it are renamed by the SAME `cIdent` call, but the body
// is a literal string, so growing the table silently disconnects them:
//   struct ServerSocketConnectEvent { ... int socket; }   // cIdent says `_socket`
//   static void ...(ServerSocketConnectEvent* o) { o->socket = socket; }
//   error: no member named 'socket' in 'struct ServerSocketConnectEvent'
// measured the moment `socket` entered the sweep. Block scope has no collision to
// fix anyway: `int time;` legally shadows `time()` inside its own function, and an
// object-like host macro rewrites the declaration and every use identically. The
// full table is needed only where C has ONE namespace for the whole file.
export const C_RESERVED_SCOPE = C_RESERVED_SEED;

// MS-compat KEYWORDS: spellings clang/MSVC treat as keywords (not function names),
// reachable only through `cIdent`'s leading-underscore escape -- `w64` -> `_w64` ->
// `__w64`. A keyword is not in the header sweep (it is never declared as a
// function) and the seed's keyword block cannot learn it from `-dM` either, so it
// needs its own list; `Emitter.cIdent` gives such a candidate a `_` suffix instead
// of a third leading underscore. Measured on windows-x64: the 65th `with` temp of
// examples/with-fn-class-regexp.as emitted `as_class* __w64 = ...` and clang
// answered `error: expected identifier or '('`, while macOS compiled the same
// source (`__w64` is an ordinary identifier without MS extensions).
export const C_MS_COMPAT_KEYWORDS = new Set<string>([
  '__w64', '__int8', '__int16', '__int32', '__int64',
  '__ptr32', '__ptr64', '__sptr', '__uptr', '__unaligned', '__forceinline',
  '__declspec', '__cdecl', '__stdcall', '__fastcall', '__thiscall', '__vectorcall',
  '__asm', '__inline', '__based', '__segment', '__try', '__except', '__finally',
]);

// FUNCTION-LIKE host macros: a `#define f(a,b) ...` rewrites only a BARE CALL of
// that exact spelling, never a plain use of the identifier. That makes them a
// different hazard class from C_RESERVED — and it means the fix belongs in a
// different place: in the generated C the only bare `name(...)` calls are
// file-scope FREE FUNCTIONS (instance methods are `Class_method(...)`, a Function
// value is called through `as_fn`), so renaming just the free-function C symbol is
// both sufficient and side-effect-free. A local/field spelled `isnan` is emitted
// verbatim and is harmless precisely because it is never followed by `(`.
//
// Measured with the linked header surface (`clang -dM -E` over <math.h>/
// <string.h>/<stdlib.h>/<stdio.h>/<time.h>/<zlib.h>/<sys/types.h>) — every name
// below really is a function-like macro there. `min`/`max` are the Windows ones:
// <windef.h> defines them unless NOMINMAX is set, and the preamble does not set it.
// Object-like host macros (`near`/`far`/`small`/`_timezone`…) are NOT here: they
// rewrite the identifier everywhere (struct bodies included), so they cannot be
// solved by renaming a function — the preamble's `#undef` block handles those.
// See docs/zh-cn/c-naming.md §4.10.
export const C_FN_MACRO_RESERVED = new Set<string>([
  // <math.h> classification macros, all called with one argument like a user helper
  'isnan', 'isinf', 'isfinite', 'isnormal', 'signbit', 'fpclassify',
  'isgreater', 'isgreaterequal', 'isless', 'islessequal', 'islessgreater',
  'isunordered',
  // <stddef.h>
  'offsetof',
  // <sys/types.h> (Darwin reaches these through <zlib.h>)
  'major', 'minor',
  // Windows <windef.h>
  'min', 'max',
]);

// Sanitize an AS3 identifier into a valid, collision-free C identifier for a
// BLOCK-SCOPE declaration (local, field, param): prefixes `_` incrementally until
// the name is neither reserved nor (when a `used` set is supplied) already emitted
// in this translation unit — Porffor's `exit -> _exit -> __exit` loop. The `used`
// set (P2) makes distinct AS3 names map to distinct C names even when the reserved
// table alone would alias them (e.g. `exit` and `_exit` both want `__exit`).
export function sanitizeCIdent(name: string, used?: Set<string>): string {
  return sanitizeWith(name, used, C_RESERVED_SCOPE, 'prefix');
}

// Sanitize an AS3 identifier landing on a FILE-SCOPE C symbol (a top-level free
// function or a class typedef). Two differences from `sanitizeCIdent`, both
// required by G8 part B:
//   * the full table (seed + generated header sweep), because file scope is the
//     one namespace a system declaration really shares with us;
//   * `__` SUFFIX, because a `_` prefix is defeated by the host's own macros:
//     MSVC's <sys/stat.h> has `#define _stat _stat64i32`, so "renaming" `stat` to
//     `_stat` expands to `_stat64i32` and collides harder than the original name
//     did (`conflicting types for '_stat64i32'`, measured). C reserves the `__`
//     PREFIX, not the suffix, so `stat__` is legal, unreserved, and no object-like
//     macro spells it.
export function sanitizeFileCIdent(name: string, used?: Set<string>): string {
  return sanitizeWith(name, used, C_RESERVED, 'suffix');
}

function sanitizeWith(
  name: string,
  used: Set<string> | undefined,
  table: Set<string>,
  style: 'prefix' | 'suffix',
): string {
  // SWF `SymbolClass` linkage names routinely carry CJK identifiers (a
  // Chinese-authored FLA exports its auto-generated symbols as `元件1_3`). Raw
  // non-ASCII bytes in a C identifier are only a compiler extension, so escape
  // every code point above ASCII to `_uXXXX`. Pure-ASCII names — including AS3's
  // legal `$` — are left byte-identical, so existing output never changes.
  let out = '';
  for (const ch of name) {
    const cp = ch.codePointAt(0) as number;
    out += cp > 0x7f ? '_u' + cp.toString(16) : ch;
  }
  while (table.has(out) || (used !== undefined && used.has(out))) {
    out = style === 'suffix' ? out + '__' : '_' + out;
  }
  if (used !== undefined) used.add(out);
  return out;
}

export function sanitizePkg(pkg: string): string {
  return pkg.replace(/\./g, '_');
}

// Fully-qualified C identifier for a namespaced type: `foo.bar.Baz` -> `foo_bar_Baz`.
// The result is sanitized so a package-less class named after a libc/libm symbol
// (e.g. `index`, `log`) cannot collide with the linked libraries. Package-prefixed
// names (`foo_bar_Baz`) are already collision-free.
export function qualifiedName(name: string, pkg: string | null): string {
  const base = pkg ? `${sanitizePkg(pkg)}_${name}` : name;
  // A class name lands on a file-scope typedef, so it takes the macro-proof
  // suffix style against the full table (a package-less `class stat` must not
  // become `_stat`).
  return sanitizeFileCIdent(base);
}

// Human-readable name for a resolved C type, used in the export manifest so the
// JS-facing contract of an exported function is documented (AS3-flavoured names
// where a direct analogue exists; C struct identifiers otherwise).
export function ctypeToString(t: CType): string {
  switch (t.kind) {
    case 'int': return 'int';
    case 'uint': return 'uint';
    case 'int64': return 'int64';
    case 'uint64': return 'uint64';
    case 'number': return 'Number';
    case 'bool': return 'Boolean';
    case 'string': return 'String';
    case 'null': return 'void*';
    case 'object': return t.className;
    case 'interface': return t.name;
    case 'array': return 'Array';
    case 'vector': return `Vector.<${ctypeToString(t.elem)}>`;
    case 'record': return 'Object';
    case 'any': return '*';
    case 'function': return 'Function';
    case 'class': return 'Class';
    case 'dict': return 'Dictionary';
    case 'regexp': return 'RegExp';
    case 'xml': return 'XML';
    case 'xmllist': return 'XMLList';
    case 'void': return 'void';
  }
}

export function resolveType(t: ASType | null, importAlias?: Map<string, string> | null): CType {
  if (t === null) return { kind: 'int' };
  // Vector.<T> — type-safe generic array (encoded as the string "Vector.<T>").
  if (t.startsWith('Vector.<')) {
    const inner = t.slice('Vector.<'.length, -1);
    return { kind: 'vector', elem: resolveType(inner as ASType, importAlias) };
  }
  switch (t) {
    case 'int': return { kind: 'int' };
    case 'uint': return { kind: 'uint' };
    case 'int64': return { kind: 'int64' };
    case 'uint64': return { kind: 'uint64' };
    case 'Number': return { kind: 'number' };
    case 'Boolean': return { kind: 'bool' };
    case 'String': return { kind: 'string' };
    case 'void': return { kind: 'void' };
    case 'Array': return { kind: 'array' };
    case 'Function': return { kind: 'function' };
    case 'Class': return { kind: 'class' };
    case 'Dictionary': return { kind: 'dict' };
    case 'XML': return { kind: 'xml' };
    case 'XMLList': return { kind: 'xmllist' };
    case 'any': return { kind: 'any' };
    default: {
      // Import-aware resolution: a short name imported via `import a.b.C` (or
      // `a.b.*`) resolves to that specific class before the global short-name
      // alias table, so `flash.display.Sprite` and `starling.display.Sprite` can
      // coexist across files.
      let fqn = importAlias?.get(t) ?? typeAlias.get(t);
      if (fqn === undefined) {
        const dot = t.lastIndexOf('.');
        if (dot >= 0) {
          const pkg = t.slice(0, dot);
          const short = t.slice(dot + 1);
          // flash.* built-in classes are keyed by their SHORT name in classMap
          // ('Stage', not 'flash_display_Stage'); user classes are keyed by the
          // sanitized C FQN (dots -> underscores).
          fqn = pkg.startsWith('flash.') ? short : qualifiedName(short, pkg);
        } else {
          fqn = t;
        }
      }
      if (interfaceNames.has(fqn)) return { kind: 'interface', name: fqn };
      return { kind: 'object', className: fqn };
    }
  }
}

// 批次1c — reject a type ANNOTATION that names neither a class nor an interface.
//
// `resolveType` is a pure function with no symbol table, so for a name it cannot
// classify it must answer `{kind:'object', className}`. That used to sail all
// the way to `cc`, which failed with `error: unknown type name 'Nope'` — no AS3
// line:col, and no hint that the annotation itself was the problem (measured:
// `var x: NoSuchType = null;` on the pre-stage compiler). AIR rejects such a
// program outright, so this is a missing compile-time error, not an enhancement.
//
// Callers only pass genuine annotation sites (field/param/return/local/for-each/
// catch), never a name probe: `rt()` in emit.ts is also used to ask "is this name
// a class?" (e.g. the `Type(expr)` cast syntax), where an unknown name is legal.
// A `Vector.<T>` carries its element annotation inside the name, so it recurses
// to report the ELEMENT type (`Vector.<Nope>` must say `Nope`, not the whole name).
export function checkTypeAnnotation(
  t: ASType | null,
  importAlias: Map<string, string> | null | undefined,
  known: { hasClass(name: string): boolean; hasInterface(name: string): boolean },
): void {
  if (t === null) return;
  const ct = resolveType(t, importAlias);
  if (ct.kind === 'vector') {
    const inner = t.startsWith('Vector.<') ? t.slice('Vector.<'.length, -1) : null;
    if (inner !== null) checkTypeAnnotation(inner as ASType, importAlias, known);
    return;
  }
  if (ct.kind === 'object' && !known.hasClass(ct.className)) {
    throw new CodegenError(`unknown type '${t}'`);
  }
  if (ct.kind === 'interface' && !known.hasInterface(ct.name)) {
    throw new CodegenError(`unknown interface '${t}'`);
  }
}

// Build an import-aware short-name -> C class-key map for one file's `import`
// list. Handles `import a.b.C;` (short "C" -> C key of a.b.C) and
// `import a.b.*;` (every known class in package a.b). flash.* built-ins are keyed
// by their short name; user classes by their sanitized FQN.
//
// `packageName` is the package the referring FILE declares. Its own package's
// definitions are visible without an import, which is the precedence AS3 uses:
// a same-package name beats a wildcard import, and an explicit single-type import
// beats both (see the seed order below).
function buildImportAlias(imports: string[], classMap: Map<string, ClassInfo>, packageName?: string | null): Map<string, string> {
  const alias = new Map<string, string>();
  // 1. On-demand (wildcard) imports, lowest precedence.
  for (const imp of imports) {
    if (!imp.endsWith('.*')) continue;
    const pkg = imp.slice(0, -2);
    for (const [cname, info] of classMap) {
      // User classes name their package in `packageName`/`fqn`; a flash built-in
      // carries the AIR-printed `reflectFqn` ('flash.events::Event') instead.
      // Without the built-in half, `import flash.events.*` added NO aliases and a
      // bare `Event` fell through to the global last-wins short-name table — which
      // picks starling.events.Event when a project also ships starling, making
      // `Event.INIT` (a flash-only constant) a compile error (measured on the
      // talkmed-meeting AIR app: svgaplayer's Player.as/VideoEntity.as import
      // flash.events.* and use Event.INIT).
      const q = info.fqn ?? info.reflectFqn;
      if (q === undefined || !q.startsWith(pkg + '::')) continue;
      alias.set(q.slice(q.lastIndexOf('::') + 2), cname);
    }
  }
  // 2. The referring file's OWN PACKAGE: visible with no import at all, and it
  //    wins over an on-demand import (`packageTypes` is filled in pass -1, before
  //    any name is resolved).
  if (packageName) {
    const same = packageTypes.get(packageName);
    if (same !== undefined) for (const [short, key] of same) alias.set(short, key);
  }
  // 3. Explicit single-type imports, highest precedence: the file asked for THIS
  //    class by name, so it beats a same-package class of the same short name.
  for (const imp of imports) {
    if (imp.endsWith('.*')) continue;
    const dot = imp.lastIndexOf('.');
    const short = dot >= 0 ? imp.slice(dot + 1) : imp;
    const pkg = dot >= 0 ? imp.slice(0, dot) : '';
    // flash.* built-ins are keyed by short name; everything else by FQN.
    alias.set(short, pkg.startsWith('flash.') ? short : qualifiedName(short, pkg));
  }
  return alias;
}

// ---- all-paths-return validation ------------------------------------------
//
// mxmlc REJECTS a non-void function whose body can fall off the end ("函数没有
// 返回值", measured on AIR SDK 51.4.1: temp/warnprobe/adl/Ret2.as). Our emitter
// used to accept it and emit a C function that reaches `}` without a `return`,
// which is undefined behaviour and also a `-Wreturn-type` warning ("non-void
// function does not return a value in all control paths") in every build.
//
// The analysis below is deliberately CONSERVATIVE in the accepting direction: it
// reports a fall-through only when there is provably a path to the closing brace.
// Shapes it cannot prove (a `break` hidden in a nested block of a switch case, a
// label it cannot match) are treated as "may fall through", i.e. an error -- but
// every construct checked here (block, if/else, loops, switch, try) is handled
// with the real AS3 rules, so valid AIR code is never rejected.

// Does this statement contain a `break` that would leave the construct at THIS
// nesting level? Nested loops/switches own their own `break`, so the walk stops
// there; a LABELED break is assumed to escape (conservative: it makes the
// enclosing loop fall through, so we never wrongly call a loop infinite).
function breaksOutOfHere(s: Stmt): boolean {
  switch (s.kind) {
    case 'Break': return true;
    case 'Block': return s.body.some(breaksOutOfHere);
    case 'If': return breaksOutOfHere(s.then) || (s.else !== null && breaksOutOfHere(s.else));
    case 'Try':
      return s.tryBody.body.some(breaksOutOfHere)
        || s.catches.some((c) => c.body.body.some(breaksOutOfHere))
        || (s.finallyBody !== null && s.finallyBody.body.some(breaksOutOfHere));
    case 'With': return breaksOutOfHere(s.body);
    case 'Label': return breaksOutOfHere(s.body);
    // `while`/`do`/`for`/`for-in`/`switch` bodies own their breaks, and a nested
    // function body is never reached from here.
    default: return false;
  }
}

// Can execution reach the end of this switch? True when the discriminant may not
// match any label (no `default`), when some entry can run off the end of the last
// case, or when some entry breaks out of the switch.
function switchFallsThrough(s: Extract<Stmt, { kind: 'Switch' }>): boolean {
  const hasDefault = s.cases.some((c) => c.test === null);
  if (!hasDefault) return true;
  for (let i = 0; i < s.cases.length; i++) {
    let terminated = false;
    for (let j = i; j < s.cases.length && !terminated; j++) {
      for (const stmt of s.cases[j].body) {
        if (stmt.kind === 'Break') return true; // falls to after the switch
        if (!stmtCompletesNormally(stmt)) { terminated = true; break; }
      }
      // Reaching the end of the LAST case body falls out of the switch.
      if (!terminated && j === s.cases.length - 1) return true;
    }
  }
  return false;
}

// Can this statement complete normally (fall through to whatever follows it)?
// Exported because the emitter needs the same answer for an untyped function:
// AS3 defines falling off the end as returning `undefined`, so the C function
// must end in `return as_v_undefined();` instead of reaching `}` with a struct
// result (-Wreturn-type).
export function stmtCompletesNormally(s: Stmt): boolean {
  switch (s.kind) {
    case 'Return': case 'Throw': case 'Break': case 'Continue': return false;
    case 'Block': return s.body.every(stmtCompletesNormally);
    case 'If':
      return s.else === null ? true : stmtCompletesNormally(s.then) || stmtCompletesNormally(s.else);
    // MEASURED against mxmlc 51.4.1 (temp/warnprobe/mxmlcchk/RL1..RL7): only an
    // omitted `for` condition counts as "never falls through". `while (true)`,
    // `do … while (true)` and `for (; true; )` with the same body are all rejected
    // with 「函数没有返回值」— the reference compiler does not reason about loop
    // conditions at all. Matching it exactly keeps our acceptance set identical to
    // AIR's (accepting more would mean compiling a program mxmlc refuses).
    case 'While': case 'DoWhile':
      return true;
    case 'For':
      return !(s.cond === null && !breaksOutOfHere(s.body));
    case 'Switch': return switchFallsThrough(s);
    case 'Try': {
      // A `finally` that never completes wins over both branches.
      if (s.finallyBody !== null && !s.finallyBody.body.every(stmtCompletesNormally)) return false;
      if (s.tryBody.body.every(stmtCompletesNormally)) return true;
      // The try body always returns/throws: only a handler can fall through.
      if (s.catches.length === 0) return false;
      return s.catches.some((c) => c.body.body.every(stmtCompletesNormally));
    }
    case 'With': return stmtCompletesNormally(s.body);
    case 'Label': return stmtCompletesNormally(s.body);
    // for-in/for-each and plain statements: a loop may run zero times.
    default: return true;
  }
}

// Reject a non-void function whose body can reach its closing brace, exactly as
// mxmlc does. `*`-typed and `void` functions are exempt: AS3 lets an untyped
// function return `undefined` (and a void function has no value at all).
export function checkAllPathsReturn(program: Program): void {
  // `void` has no value; an untyped/`*`/`any` return (SWC-generated frame scripts
  // and hand-written `: *` alike) may legitimately be `undefined`.
  const isNonVoid = (t: ASType | null): boolean =>
    t !== null && t !== 'void' && t !== '*' && t !== 'any';
  const check = (body: Stmt, returnType: ASType | null, what: string): void => {
    if (!isNonVoid(returnType)) return;
    if (!stmtCompletesNormally(body)) return;
    throw new CodegenError(`function ${what} must return a value on every path (the return type is ${returnType}, and this body can reach its closing brace)`);
  };
  for (const stmt of program.body) {
    if (stmt.kind === 'FuncDecl') {
      setGenPos(stmt.line, stmt.col);
      check(stmt.body, stmt.returnType, `'${stmt.name}'`);
    } else if (stmt.kind === 'ClassDecl') {
      const owner = stmt.packageName ? `${stmt.packageName}.${stmt.name}` : stmt.name;
      for (const m of stmt.members) {
        if (m.kind !== 'Method') continue;
        setGenPos(m.line, m.col);
        const kind = m.isGetter ? ' getter ' : m.isSetter ? ' setter ' : ' method ';
        check(m.body, m.returnType, `${kind}'${m.name}' of '${owner}'`);
      }
    }
  }
}

// Pass 1 of the generator: collect all class/function symbols so forward
// references resolve, then flatten inheritance for layout-compatible structs.
export class SymbolTable {
  private classMap = new Map<string, ClassInfo>();
  // ClassDecl starting position per FQN, so pass-2 walks that only see a class
  // NAME (expandInheritance) can still publish a CodegenError position.
  private classPos = new Map<string, { line?: number; col?: number }>();
  private funcMap = new Map<string, FuncInfo>();
  private interfaceMap = new Map<string, InterfaceInfo>();
  private exportList: ExportedSymbol[] = [];
  // `<class FQN>#<field>` -> generated class FQN, for `[Embed]` fields: an
  // embedded asset field is declared without an initializer, so its value is
  // supplied here as a synthetic Class-value reference (see collect).
  private embedFieldInits = new Map<string, string>();

  /**
   * The key an `[Embed]` field is looked up by: the declaring class's AS3 FQN
   * (`a.b::C`) plus the field name. `embed.ts` builds the map with the same key,
   * so the two cannot drift.
   */
  static embedFieldKey(ownerName: string, ownerPackage: string | null, field: string): string {
    return `${ownerPackage ? `${ownerPackage}::${ownerName}` : ownerName}#${field}`;
  }

  get classes(): ReadonlyMap<string, ClassInfo> { return this.classMap; }
  get funcs(): ReadonlyMap<string, FuncInfo> { return this.funcMap; }

  // The `--features` names in effect for THIS compilation (E6 gating). Populated by
  // generateC before collect() runs. Empty means a default build, whose symbol
  // surface must stay byte-for-byte AIR's -- so anything gated here simply does not
  // exist, and `getDefinitionByName` throws #1065 the way adl does.
  features: readonly string[] = [];
  private hasFeature(name: string): boolean { return this.features.includes(name); }
  get interfaces(): ReadonlyMap<string, InterfaceInfo> { return this.interfaceMap; }
  get exports(): ReadonlyArray<ExportedSymbol> { return this.exportList; }

  collect(program: Program, embedFieldInits?: ReadonlyMap<string, string>): void {
    this.embedFieldInits = new Map(embedFieldInits ?? []);
    // pass -1: build the short-name -> FQN alias table so type references can
    // resolve across namespaces, and reset module-level resolution state.
    const fqn = (name: string, pkg: string | null) => qualifiedName(name, pkg);
    interfaceNames.clear();
    typeAlias.clear();
    packageTypes.clear();
    this.classPos.clear();
    for (const stmt of program.body) {
      if (stmt.kind === 'InterfaceDecl' || stmt.kind === 'ClassDecl') {
        setGenPos(stmt.line, stmt.col);
        typeAlias.set(stmt.name, fqn(stmt.name, stmt.packageName));
        if (stmt.packageName) {
          let byName = packageTypes.get(stmt.packageName);
          if (byName === undefined) { byName = new Map<string, string>(); packageTypes.set(stmt.packageName, byName); }
          // First definition wins: two files cannot declare the same name in the
          // same package in AIR, so a collision is already a broken program.
          if (!byName.has(stmt.name)) byName.set(stmt.name, fqn(stmt.name, stmt.packageName));
        }
        if (stmt.kind === 'ClassDecl') this.classPos.set(fqn(stmt.name, stmt.packageName), { line: stmt.line, col: stmt.col });
      }
    }
    // A top-level SCRIPT has no per-file import context: buildImportAlias is built
    // per class/interface, and a script's statements resolve through the global
    // short-name table alone. flash.* built-ins survived that by accident (they are
    // keyed by their SHORT name, so `import flash.net.Socket` + `var s:Socket` hit
    // the 'Socket' key), but a package class keyed by its sanitized FQN does not:
    // `import air.net.WebSocket` + `var w:WebSocket` failed with "unknown type
    // 'WebSocket'" because the only key is `air_net_WebSocket`. Publish the script's
    // imports into the same table, never overwriting an alias a user class of the
    // same short name already claimed.
    for (const [short, key] of buildImportAlias(program.imports ?? [], this.classMap, null)) {
      if (!typeAlias.has(short)) typeAlias.set(short, key);
    }
    // pass 0: register interfaces. Two loops on purpose: ALL interface names are
    // published before any interface's member types are resolved. AS3 allows a
    // same-package type to be referenced without an import, and resolveType only
    // recognizes an interface through `interfaceNames` -- resolving inline meant a
    // file processed before its sibling (away3d.paths.IPath before IPathSegment)
    // resolved the sibling to an unknown OBJECT, emitting `IPathSegment*` in the
    // vtable slot while the implementation returns the interface struct by value.
    for (const stmt of program.body) {
      if (stmt.kind === 'InterfaceDecl') interfaceNames.add(fqn(stmt.name, stmt.packageName));
    }
    for (const stmt of program.body) {
      setGenPos(stmt.line, stmt.col);
      if (stmt.kind === 'InterfaceDecl') {
        const iname = fqn(stmt.name, stmt.packageName);
        const importAlias = buildImportAlias(stmt.imports, this.classMap, stmt.packageName);
        const methods = new Map<string, MethodInfo>();
        const getters = new Map<string, MethodInfo>();
        const setters = new Map<string, MethodInfo>();
        for (const m of stmt.methods) {
          // NOTE: annotations are NOT validated here — see "pass 2.1" below. At this
          // point no user class shell exists yet (pass 1 registers those), so a legal
          // interface method naming a user class (starling's `getTexture(): Texture`)
          // would be falsely rejected. Registration is what pass 0 is for; validation
          // waits until every class/interface is known.
          const mi: MethodInfo = { returnType: resolveType(m.returnType, importAlias), params: m.params, owner: iname, visibility: 'public', isStatic: false, isFinal: false, isGetter: m.isGetter, isSetter: m.isSetter };
          if (m.isGetter) getters.set(m.name, mi);
          else if (m.isSetter) setters.set(m.name, mi);
          else methods.set(m.name, mi);
        }
        // `interface I extends A, B` — resolve parents with this file's import
        // context, same as a class's `implements` list.
        const parents = stmt.extendsList.map((i) => {
          const t = resolveType(i, importAlias);
          return t.kind === 'interface' ? t.name : (t.kind === 'object' ? t.className : i);
        });
        const reflectFqn = stmt.packageName ? `${stmt.packageName}::${stmt.name}` : stmt.name;
        this.interfaceMap.set(iname, { methods, getters, setters, importAlias, extends: parents, reflectFqn });
      }
    }
    // pass 0.5: inject the built-in Object root class (every class's implicit base).
    this.classMap.set('Object', {
      fields: new Map(),
      methods: new Map([
        ['toString', { returnType: { kind: 'string' }, params: [], owner: 'Object', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        // AIR accepts `hasOwnProperty()` with NO argument (mxmlc 51.4.1 does not reject
        // the empty call), so the parameter carries a null default rather than being
        // required -- measured in the stage-195 arity sweep.
        ['hasOwnProperty', { returnType: { kind: 'bool' }, params: [{ name: 'name', type: 'String', defaultValue: { kind: 'Null' }, isRest: false }], owner: 'Object', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        // Object.propertyIsEnumerable(name): TRUE only when `name` is a DYNAMIC
        // property of the receiver -- an instance trait (field, accessor, method) is
        // never enumerable in this sense, unlike hasOwnProperty. Measured on adl
        // 51.4.1 (temp/airref/Main.as): a sealed class answers false for its field,
        // getter and method AND true for hasOwnProperty of the same field; a dynamic
        // class answers false for its declared fields and true for an added one; a
        // record answers true for a key, false for 'toString'; an Array answers true
        // for an index and an added named property but FALSE for 'length'; a Vector
        // and a String answer false. Implemented by as_dyn_enumerable (runtime.ts),
        // i.e. hasOwnProperty minus the trait walk.
        ['propertyIsEnumerable', { returnType: { kind: 'bool' }, params: [{ name: 'name', type: 'String', defaultValue: { kind: 'Null' }, isRest: false }], owner: 'Object', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: null,
      isFinal: false,
      implements: [],
    });
    // flash.utils.Proxy (stage 94a): the AVM2 property-interception base class.
    // The ten flash_proxy methods are registered with their real signatures so
    // subclass overrides (`flash_proxy override function getProperty(...)`) match
    // a vtable slot; the base implementations are NOT emitted — calling one that
    // a subclass did not override throws AIR's error (see as_proxy_throw in
    // emit.ts). Signatures per airglobal.abc's describeType(Proxy) dump (measured:
    // temp/proxyprobe/proxy-traits.txt), which is authoritative over the docs —
    // it lists getDescendants, NOT the widely-documented getPropertyKeys.
    {
      const pm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'Proxy', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false, isProxyNs: true, ns: 'flash_proxy' });
      // '*' is the AS3 untyped type; the parser normalizes source-level `*` to
      // 'any', so the built-in signatures must use the same spelling (a raw '*'
      // would resolve to the CType for a class literally named '*').
      const pName: Param = { name: 'name', type: 'any', defaultValue: null, isRest: false };
      const pIdx: Param = { name: 'index', type: 'int', defaultValue: null, isRest: false };
      this.classMap.set('Proxy', {
        fields: new Map(),
        methods: new Map([
          ['getProperty', pm({ kind: 'any' }, [pName])],
          ['setProperty', pm({ kind: 'void' }, [pName, { name: 'value', type: 'any', defaultValue: null, isRest: false }])],
          ['deleteProperty', pm({ kind: 'bool' }, [pName])],
          ['hasProperty', pm({ kind: 'bool' }, [pName])],
          ['callProperty', pm({ kind: 'any' }, [pName, { name: 'rest', type: 'Array', defaultValue: null, isRest: true }])],
          ['getDescendants', pm({ kind: 'any' }, [pName])],
          ['nextNameIndex', pm({ kind: 'int' }, [pIdx])],
          ['nextName', pm({ kind: 'string' }, [pIdx])],
          ['nextValue', pm({ kind: 'any' }, [pIdx])],
          ['isAttribute', pm({ kind: 'bool' }, [pName])],
        ]),
        staticFields: new Map(),
        staticMethods: new Map(),
        getters: new Map(),
        setters: new Map(),
        constructor: { params: [] },
        superClass: 'Object',
        isFinal: false,
        isProxy: true,
        implements: [],
      });
    }
    // flash.display graphics-data classes (stage 93): Starling's Canvas legacy
    // drawGraphicsData path. Modeled as plain value bundles + an empty marker
    // interface; only the field reads/writes Canvas performs are needed.
    interfaceNames.add('IGraphicsData');
    this.interfaceMap.set('IGraphicsData', { methods: new Map(), getters: new Map(), setters: new Map(), reflectFqn: 'flash.display::IGraphicsData' });
    // flash.display.IBitmapDrawable — the declared type of BitmapData.draw()'s
    // `source` (and of Graphics.beginBitmapFill's bitmap is NOT it: that one really
    // is BitmapData). AIR's implementors are exactly BitmapData and DisplayObject —
    // in AVM2 BitmapData is NOT a DisplayObject, so the two are unrelated roots —
    // which is why the parameter cannot be typed as either one: typed as BitmapData
    // a MovieClip throws #1034, typed as DisplayObject a BitmapData throws #1034.
    // Measured symptom: the real app's ppt-share capture
    // (ShareWindowView/FilePreviewView `pBitmapData.draw(skinView.view, ...)`,
    // where `view` is a dynamic child read) threw
    // "Error #1034: cannot convert [object MovieClip] to flash.display.BitmapData"
    // on every capture tick, so the shared-document frame was never produced.
    // Marker interface like IGraphicsData: it declares no members, so nothing can
    // dispatch through the `vt` half of the pair (see emit.ts as_v_req_drawable).
    interfaceNames.add('IBitmapDrawable');
    this.interfaceMap.set('IBitmapDrawable', { methods: new Map(), getters: new Map(), setters: new Map(), reflectFqn: 'flash.display::IBitmapDrawable' });
    const gsff = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'GraphicsSolidFill', isStatic: false, isConst: false });
    this.classMap.set('GraphicsSolidFill', {
      fields: new Map([
        ['color', gsff({ kind: 'uint' })],
        ['alpha', gsff({ kind: 'number' })],
      ]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'color', type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
        { name: 'alpha', type: 'Number', defaultValue: { kind: 'Num', value: 1, isInt: false }, isRest: false },
      ] },
      superClass: 'Object',
      isFinal: false,
      implements: ['IGraphicsData'],
    });
    const gpathf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'GraphicsPath', isStatic: false, isConst: false });
    this.classMap.set('GraphicsPath', {
      fields: new Map([
        ['commands', gpathf({ kind: 'vector', elem: { kind: 'int' } })],
        ['data', gpathf({ kind: 'vector', elem: { kind: 'number' } })],
        ['winding', gpathf({ kind: 'string' })],
      ]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'commands', type: 'Vector.<int>', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'data', type: 'Vector.<Number>', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'winding', type: 'String', defaultValue: { kind: 'Str', value: 'evenOdd' }, isRest: false },
      ] },
      superClass: 'Object',
      isFinal: false,
      implements: ['IGraphicsData'],
    });
    this.classMap.set('GraphicsEndFill', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: ['IGraphicsData'],
    });
    this.classMap.set('GraphicsPathCommand', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map([
        // NO_OP (0) is the placeholder AIR documents for a command slot that draws
        // nothing and consumes no data (measured on adl 51.4.1, temp/g242526/
        // air-sem.txt: NO_OP=0 MOVE_TO=1 LINE_TO=2 CURVE_TO=3 WIDE_MOVE_TO=4
        // WIDE_LINE_TO=5 CUBIC_CURVE_TO=6).
        ['NO_OP', { type: { kind: 'int' }, init: { kind: 'Num', value: 0, isInt: true }, visibility: 'public', owner: 'GraphicsPathCommand', isStatic: true, isConst: true }],
        ['MOVE_TO', { type: { kind: 'int' }, init: { kind: 'Num', value: 1, isInt: true }, visibility: 'public', owner: 'GraphicsPathCommand', isStatic: true, isConst: true }],
        ['LINE_TO', { type: { kind: 'int' }, init: { kind: 'Num', value: 2, isInt: true }, visibility: 'public', owner: 'GraphicsPathCommand', isStatic: true, isConst: true }],
        ['CURVE_TO', { type: { kind: 'int' }, init: { kind: 'Num', value: 3, isInt: true }, visibility: 'public', owner: 'GraphicsPathCommand', isStatic: true, isConst: true }],
        ['WIDE_MOVE_TO', { type: { kind: 'int' }, init: { kind: 'Num', value: 4, isInt: true }, visibility: 'public', owner: 'GraphicsPathCommand', isStatic: true, isConst: true }],
        ['WIDE_LINE_TO', { type: { kind: 'int' }, init: { kind: 'Num', value: 5, isInt: true }, visibility: 'public', owner: 'GraphicsPathCommand', isStatic: true, isConst: true }],
        ['CUBIC_CURVE_TO', { type: { kind: 'int' }, init: { kind: 'Num', value: 6, isInt: true }, visibility: 'public', owner: 'GraphicsPathCommand', isStatic: true, isConst: true }],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    // flash.display.GraphicsPathWinding: the two accepted `winding` values of
    // Graphics.drawPath (and GraphicsPath's last constructor parameter). Measured
    // on adl 51.4.1 (temp/g242526/air-sem.txt): EVEN_ODD = "evenOdd", NON_ZERO =
    // "nonZero", and any other value is ArgumentError #2008 ("Parameter winding
    // must be one of the accepted values."). No constructor: AIR's own is not
    // public, so the class only ever appears as a bag of constants.
    this.classMap.set('GraphicsPathWinding', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map([
        ['EVEN_ODD', { type: { kind: 'string' }, init: { kind: 'Str', value: 'evenOdd' }, visibility: 'public', owner: 'GraphicsPathWinding', isStatic: true, isConst: true }],
        ['NON_ZERO', { type: { kind: 'string' }, init: { kind: 'Str', value: 'nonZero' }, visibility: 'public', owner: 'GraphicsPathWinding', isStatic: true, isConst: true }],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: true,
      implements: [],
    });
    // inject the built-in Error class (used by throw/catch).
    this.classMap.set('Error', {
      fields: new Map([
        ['message', { type: { kind: 'string' }, init: null, visibility: 'public', owner: 'Error', isStatic: false, isConst: false }],
        ['errorID', { type: { kind: 'int' }, init: null, visibility: 'public', owner: 'Error', isStatic: false, isConst: false }],
        // AIR's Error also exposes `name` (read/write, default "Error"); every
        // subclass except flash.errors.IOError/EOFError/IllegalOperationError
        // overrides it with its own class name. Measured on adl 51.4.1 in
        // temp/errprobe. Appended LAST so the { vtable; message } view the
        // uncaught-exception printer uses (as_error_view) keeps its offsets.
        ['name', { type: { kind: 'string' }, init: null, visibility: 'public', owner: 'Error', isStatic: false, isConst: false }],
        // The captured AS3 stack behind getStackTrace(): Error_ctor fills it at
        // CONSTRUCTION time (AIR captures there, not at throw -- temp/stackprobe).
        // Private, so it is not an AS3-visible member; appended AFTER `name` so
        // the { vtable; message } offsets as_error_view relies on never move.
        ['_stacktrace', { type: { kind: 'string' }, init: null, visibility: 'private', owner: 'Error', isStatic: false, isConst: false }],
      ]),
      methods: new Map([
        // Error overrides Object.toString: the name alone when the message is
        // empty, "name: message" otherwise (`new Error()` -> "Error",
        // `new Error("boom")` -> "Error: boom"; measured).
        ['toString', { returnType: { kind: 'string' }, params: [], owner: 'Error', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        // AIR's Error.getStackTrace() (a real method on Error, inherited by every
        // subclass). The C body is hand-written next to Error_toString: it returns
        // the _stacktrace captured at construction, or null when no frame was live
        // (AIR's release-player "no stack information" answer).
        ['getStackTrace', { returnType: { kind: 'string' }, params: [], owner: 'Error', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        // AIR's default message is the EMPTY string, not "Error" (`new Error()`
        // reports message "" and toString() "Error"; measured).
        { name: 'message', type: 'String', defaultValue: { kind: 'Str', value: '' }, isRest: false },
        { name: 'id', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
      ] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    // built-in Error subclasses: share Error's { vtable; message } layout, but
    // each has its own vtable so `catch (e:TypeError)` can match precisely.
    for (const sub of ['TypeError', 'RangeError', 'ArgumentError', 'SyntaxError', 'ReferenceError', 'DefinitionError', 'VerifyError', 'EvalError', 'URIError', 'UninitializedError', 'IllegalOperationError', 'IllegalArgumentError', 'SecurityError', 'EOFError', 'IOError']) {
      this.classMap.set(sub, {
        fields: new Map(),
        methods: new Map(),
        staticFields: new Map(),
        staticMethods: new Map(),
        getters: new Map(),
        setters: new Map(),
        constructor: { params: [
          // Both defaults are AIR's: the message is empty and the id 0, and the
          // class NAME is not the message (`new TypeError()` -> message "", name
          // "TypeError"; measured in temp/errprobe).
          { name: 'message', type: 'String', defaultValue: { kind: 'Str', value: '' }, isRest: false },
          { name: 'id', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
        ] },
        superClass: 'Error',
        isFinal: false,
        implements: [],
      });
    }
    // flash.errors.SQLError (AIR 1.0): the Error subclass a failed SQL operation
    // throws or carries in a SQLErrorEvent. AIR declares the four SQL-specific
    // values READ-ONLY (getters) and gives the class a custom toString; measured on
    // adl 51.4.1 (temp/airref/Main.as): `name` stays "Error" (SQLError does NOT
    // override it, unlike TypeError), detailArguments is always an Array (empty for
    // a null/omitted argument), a NULL operation stringifies to "null", and the
    // toString detailID segment appears only once detailID leaves its -1 default.
    // The SQL layer itself is still deferred (see the flash.filesystem note above),
    // so a SQLError can only ever reach the app through a `catch (e:SQLError)`
    // clause of its own wrapper -- which is exactly why the class must exist.
    const sqlField = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'private', owner: 'SQLError', isStatic: false, isConst: false });
    const sqlGet = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'SQLError', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    this.classMap.set('SQLError', {
      fields: new Map([
        ['_operation', sqlField({ kind: 'string' })],
        ['_details', sqlField({ kind: 'string' })],
        ['_detailID', sqlField({ kind: 'int' })],
        ['_detailArguments', sqlField({ kind: 'array' })],
      ]),
      methods: new Map([
        ['toString', { returnType: { kind: 'string' }, params: [], owner: 'SQLError', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['operation', sqlGet({ kind: 'string' })],
        ['details', sqlGet({ kind: 'string' })],
        ['detailID', sqlGet({ kind: 'int' })],
        ['detailArguments', sqlGet({ kind: 'array' })],
      ]),
      setters: new Map(),
      // AIR's PUBLIC SQLError constructor is (message:String, id:int = 0) --
      // measured: `new SQLError()` does not compile ("requires 1"), because message
      // has no default. The four SQL-specific properties are filled in by the engine
      // layer through as_sql_mk_error(), which is what keeps this ctor shape equal to
      // AIR's instead of exposing our internal six-argument form.
      constructor: { params: [
        { name: 'message', type: 'String', defaultValue: null, isRest: false },
        { name: 'id', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
      ] },
      reflectFqn: 'flash.errors::SQLError',
      superClass: 'Error',
      isFinal: false,
      implements: [],
    });
    // built-in Date class: wraps a millisecond timestamp and exposes calendar accessors.
    const dm = (ret: CType): MethodInfo => ({
      returnType: ret, params: [], owner: 'Date', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false,
    });
    this.classMap.set('Date', {
      fields: new Map([['time', { type: { kind: 'number' }, init: null, visibility: 'public', owner: 'Date', isStatic: false, isConst: false }]]),
      methods: new Map([
        ['getTime', dm({ kind: 'number' })],
        ['getFullYear', dm({ kind: 'int' })],
        ['getMonth', dm({ kind: 'int' })],
        ['getDate', dm({ kind: 'int' })],
        ['getDay', dm({ kind: 'int' })],
        ['getHours', dm({ kind: 'int' })],
        ['getMinutes', dm({ kind: 'int' })],
        ['getSeconds', dm({ kind: 'int' })],
        ['toDateString', dm({ kind: 'string' })],
        ['toUTCString', dm({ kind: 'string' })],
        ['toTimeString', dm({ kind: 'string' })],
        ['toLocaleTimeString', dm({ kind: 'string' })],
      ]),
      staticFields: new Map(),
      staticMethods: new Map([
        ['parse', { returnType: { kind: 'number' }, params: [{ name: 's', type: 'String', defaultValue: null, isRest: false }], owner: 'Date', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      getters: new Map([
        // The LOCAL-time component accessors (AIR's Date properties, inherited from
        // the ES3 Date): each is read-write and mirrors the getX()/setX() method pair.
        // `day` is read-only -- there is no setDay in AIR either.
        ['fullYear', { returnType: { kind: 'int' }, params: [], owner: 'Date', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['month', { returnType: { kind: 'int' }, params: [], owner: 'Date', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['date', { returnType: { kind: 'int' }, params: [], owner: 'Date', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['day', { returnType: { kind: 'int' }, params: [], owner: 'Date', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['hours', { returnType: { kind: 'int' }, params: [], owner: 'Date', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['minutes', { returnType: { kind: 'int' }, params: [], owner: 'Date', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['seconds', { returnType: { kind: 'int' }, params: [], owner: 'Date', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        // milliseconds / millisecondsUTC (AIR 2+ extensions of the ES3 Date): the
        // millisecond component of the local / UTC time. Both are read-write;
        // setting one replaces the component and keeps the rest of the value.
        ['milliseconds', { returnType: { kind: 'int' }, params: [], owner: 'Date', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['millisecondsUTC', { returnType: { kind: 'int' }, params: [], owner: 'Date', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      setters: new Map([
        ['fullYear', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'Number', defaultValue: null, isRest: false }], owner: 'Date', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
        ['month', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'Number', defaultValue: null, isRest: false }], owner: 'Date', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
        ['date', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'Number', defaultValue: null, isRest: false }], owner: 'Date', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
        ['hours', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'Number', defaultValue: null, isRest: false }], owner: 'Date', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
        ['minutes', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'Number', defaultValue: null, isRest: false }], owner: 'Date', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
        ['seconds', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'Number', defaultValue: null, isRest: false }], owner: 'Date', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
        ['milliseconds', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'Number', defaultValue: null, isRest: false }], owner: 'Date', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
        ['millisecondsUTC', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'Number', defaultValue: null, isRest: false }], owner: 'Date', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
      ]),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    // built-in RegExp class: wraps a compiled regex program plus source/flags
    // metadata. `exec` returns an Array (or null) and `test` a Boolean; both take
    // the subject string. `lastIndex` is writable and drives `g` matching.
    //
    // AIR surface (measured on adl 51.4.1, temp/with3/): source/global/ignoreCase/
    // multiline/dotall/extended are READ-ONLY (`re.source = "zz"` is an mxmlc
    // compile error, a dynamic write is #1074), lastIndex is writable, and there
    // is NO `flags` member (it falls through to #1065 in a with body). The
    // read-only six and the internal storage (compiled program, flag chars) live
    // in C-runtime-only slots (see emitBaseClassSlots) behind getter-only
    // accessors -- declared fields would accept the write AIR rejects and show up
    // as writable in describeType.
    const rf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'RegExp', isStatic: false, isConst: false });
    this.classMap.set('RegExp', {
      fields: new Map([
        ['lastIndex', rf({ kind: 'int' })],
      ]),
      methods: new Map([
        ['exec', { returnType: { kind: 'array' }, params: [{ name: 's', type: 'String', defaultValue: null, isRest: false }], owner: 'RegExp', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        ['test', { returnType: { kind: 'bool' }, params: [{ name: 's', type: 'String', defaultValue: null, isRest: false }], owner: 'RegExp', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        // AIR: /ab/gi.toString() is "/ab/gi" (source + "/" + flags; no flags
        // prints a trailing slash, "/cd/"), not Object's "[object RegExp]".
        ['toString', { returnType: { kind: 'string' }, params: [], owner: 'RegExp', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      getters: new Map([
        ['source', { returnType: { kind: 'string' }, params: [], owner: 'RegExp', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['global', { returnType: { kind: 'bool' }, params: [], owner: 'RegExp', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['ignoreCase', { returnType: { kind: 'bool' }, params: [], owner: 'RegExp', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['multiline', { returnType: { kind: 'bool' }, params: [], owner: 'RegExp', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['dotall', { returnType: { kind: 'bool' }, params: [], owner: 'RegExp', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['extended', { returnType: { kind: 'bool' }, params: [], owner: 'RegExp', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'pattern', type: 'String', defaultValue: { kind: 'Str', value: '' }, isRest: false },
        { name: 'flags', type: 'String', defaultValue: { kind: 'Str', value: '' }, isRest: false },
      ] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    // built-in Event class (flash.events.Event): the base event object. The AS3
    // read-only properties (type/bubbles/cancelable/target/currentTarget/eventPhase)
    // are modeled as fields; three extra internal flags (cancelled/propStopped/
    // immStopped) drive preventDefault/stopPropagation/stopImmediatePropagation.
    // target/currentTarget are Object* (any dispatcher or display object).
    // The six AS3 read-only properties are stored PRIVATELY and exposed through
    // real getters (stage 325). As plain public fields, `e["type"] = 1` and even
    // `e.type = 1` were accepted, while adl 51.4.1 throws ReferenceError #1074
    // ("Illegal write to read-only property type on <receiver class>") for a
    // dynamic write and rejects the static form at compile time -- measured in
    // temp/smeprobe/adl4.txt. A field cannot throw on write, so the stored names
    // carry an underscore and the getter is the only way in; the internal writers
    // (Event_ctor, the dispatcher, clone) touch the underscore names directly.
    // The three propagate flags stay ordinary private fields (they are not AS3
    // properties at all).
    const evp = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'private', owner: 'Event', isStatic: false, isConst: false });
    const evg = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'Event', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    const evm = (ret: CType, params: Param[] = []): MethodInfo => ({ returnType: ret, params, owner: 'Event', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    const evc = (value: string): FieldInfo => ({ type: { kind: 'string' }, init: { kind: 'Str', value }, visibility: 'public', owner: 'Event', isStatic: true, isConst: true });
    this.classMap.set('Event', {
      fields: new Map([
        ['_type', evp({ kind: 'string' })],
        ['_bubbles', evp({ kind: 'bool' })],
        ['_cancelable', evp({ kind: 'bool' })],
        ['_target', evp({ kind: 'object', className: 'Object' })],
        ['_currentTarget', evp({ kind: 'object', className: 'Object' })],
        ['_eventPhase', evp({ kind: 'int' })],
        ['cancelled', evp({ kind: 'bool' })],
        ['propStopped', evp({ kind: 'bool' })],
        ['immStopped', evp({ kind: 'bool' })],
      ]),
      methods: new Map([
        ['toString', evm({ kind: 'string' })],
        ['clone', evm({ kind: 'object', className: 'Event' })],
        ['preventDefault', evm({ kind: 'void' })],
        // AIR reports the prevented state through isDefaultPrevented() (there is
        // NO `defaultPrevented` property: assigning it throws #1056; measured in
        // temp/evtdefprobe). The state itself lives in the `cancelled` slot, which
        // preventDefault only sets when the event is cancelable.
        ['isDefaultPrevented', evm({ kind: 'bool' })],
        ['stopPropagation', evm({ kind: 'void' })],
        ['stopImmediatePropagation', evm({ kind: 'void' })],
        // AIR's protected Event.formatToString(className, ...propertyNames). The C
        // body is hand-written (it reads each named property back through the dynamic
        // reader), so the rest parameter has to be declared the way the call site
        // packs it (an Array of boxed values). Registered `public` because our
        // visibility table has no `protected` tier: accepting a call that AIR would
        // reject is the harmless direction, rejecting a legal one is not.
        ['formatToString', { returnType: { kind: 'string' }, params: [
          { name: 'className', type: 'String', defaultValue: null, isRest: false },
          { name: 'arguments', type: 'Array', defaultValue: null, isRest: true },
        ], owner: 'Event', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      staticFields: new Map([
        ['ACTIVATE', evc('activate')],
        ['ADDED', evc('added')],
        ['ADDED_TO_STAGE', evc('addedToStage')],
        // The AIR constant set (reference/actionscript/3.0/flash/events/Event.html,
        // "Constant detail"). Completed in one go: these are pure string constants,
        // so a missing one only ever shows up as `undefined static field` on an
        // otherwise valid AIR program (measured: Event.CLOSING in a window-closing
        // handler and Event.INIT in greensock's loaders).
        ['BROWSER_ZOOM_CHANGE', evc('browserZoomChange')],
        ['CANCEL', evc('cancel')],
        ['CHANGE', evc('change')],
        ['CHANNEL_MESSAGE', evc('channelMessage')],
        ['CHANNEL_STATE', evc('channelState')],
        ['CLEAR', evc('clear')],
        ['CLOSE', evc('close')],
        ['CLOSING', evc('closing')],
        ['COMPLETE', evc('complete')],
        ['CONNECT', evc('connect')],
        ['CONTEXT3D_CREATE', evc('context3DCreate')],
        ['COPY', evc('copy')],
        ['CUT', evc('cut')],
        ['DEACTIVATE', evc('deactivate')],
        ['DISPLAYING', evc('displaying')],
        ['ENTER_FRAME', evc('enterFrame')],
        ['EXIT_FRAME', evc('exitFrame')],
        ['EXITING', evc('exiting')],
        ['FRAME_CONSTRUCTED', evc('frameConstructed')],
        ['FRAME_LABEL', evc('frameLabel')],
        ['FULLSCREEN', evc('fullScreen')],
        ['HTML_BOUNDS_CHANGE', evc('htmlBoundsChange')],
        ['HTML_DOM_INITIALIZE', evc('htmlDOMInitialize')],
        ['HTML_RENDER', evc('htmlRender')],
        ['ID3', evc('id3')],
        ['INIT', evc('init')],
        ['LOCATION_CHANGE', evc('locationChange')],
        ['MOUSE_LEAVE', evc('mouseLeave')],
        ['NETWORK_CHANGE', evc('networkChange')],
        ['OPEN', evc('open')],
        ['PASTE', evc('paste')],
        ['PREPARING', evc('preparing')],
        ['REMOVED', evc('removed')],
        ['REMOVED_FROM_STAGE', evc('removedFromStage')],
        ['RENDER', evc('render')],
        ['RESIZE', evc('resize')],
        ['SCROLL', evc('scroll')],
        ['SELECT', evc('select')],
        ['SELECT_ALL', evc('selectAll')],
        ['SOUND_COMPLETE', evc('soundComplete')],
        ['STANDARD_ERROR_CLOSE', evc('standardErrorClose')],
        ['STANDARD_INPUT_CLOSE', evc('standardInputClose')],
        ['STANDARD_OUTPUT_CLOSE', evc('standardOutputClose')],
        ['SUSPEND', evc('suspend')],
        ['TAB_CHILDREN_CHANGE', evc('tabChildrenChange')],
        ['TAB_ENABLED_CHANGE', evc('tabEnabledChange')],
        ['TAB_INDEX_CHANGE', evc('tabIndexChange')],
        ['TEXT_INTERACTION_MODE_CHANGE', evc('textInteractionModeChange')],
        ['TEXTURE_READY', evc('textureReady')],
        ['TEXTURES_RESTORED', evc('texturesRestored')],
        ['UNLOAD', evc('unload')],
        ['USER_IDLE', evc('userIdle')],
        ['USER_PRESENT', evc('userPresent')],
        ['VIDEO_FRAME', evc('videoFrame')],
        ['WORKER_STATE', evc('workerState')],
        ['CONTEXT', evc('context')],
        ['ERROR', evc('error')],
        ['FATAL_ERROR', evc('fatalError')],
        ['IO_ERROR', evc('ioError')],
        ['KEY_DOWN', evc('keyDown')],
        ['KEY_UP', evc('keyUp')],
        ['MOUSE_DOWN', evc('mouseDown')],
        ['MOUSE_MOVE', evc('mouseMove')],
        ['MOUSE_UP', evc('mouseUp')],
        ['PARSE_ERROR', evc('parseError')],
        ['PROGRESS', evc('progress')],
        ['RENDER_COMPLETE', evc('renderComplete')],
        ['SECURITY_ERROR', evc('securityError')],
        ['TIMER', evc('timer')],
        ['TOUCH', evc('touch')],
        ['TOUCH_BEGIN', evc('touchBegin')],
        ['TOUCH_END', evc('touchEnd')],
        ['TOUCH_MOVE', evc('touchMove')],
      ]),
      staticMethods: new Map(),
      getters: new Map([
        ['type', evg({ kind: 'string' })],
        ['bubbles', evg({ kind: 'bool' })],
        ['cancelable', evg({ kind: 'bool' })],
        ['target', evg({ kind: 'object', className: 'Object' })],
        ['currentTarget', evg({ kind: 'object', className: 'Object' })],
        ['eventPhase', evg({ kind: 'int' })],
      ]),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        { name: 'bubbles', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        { name: 'cancelable', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
      ] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    // built-in EventDispatcher (flash.events.EventDispatcher): holds a listener
    // table (as_object: "type#cap"/"type#bub" -> as_array of as_fn) plus a parent
    // pointer (used by the display list in later stages to walk the ancestor chain).
    const dpf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'EventDispatcher', isStatic: false, isConst: false });
    const dpm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'EventDispatcher', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    this.classMap.set('EventDispatcher', {
      fields: new Map([
        ['listeners', dpf({ kind: 'record' })],
        ['parent', dpf({ kind: 'object', className: 'Object' })],
        // AIR's `new EventDispatcher(target)`: the object that becomes event.target
        // for events dispatched through this dispatcher (null = the dispatcher).
        ['_evtarget', { type: { kind: 'object', className: 'Object' }, init: null, visibility: 'private', owner: 'EventDispatcher', isStatic: false, isConst: false }],
      ]),
      methods: new Map([
        ['addEventListener', dpm({ kind: 'void' }, [
          { name: 'type', type: 'String', defaultValue: null, isRest: false },
          { name: 'listener', type: 'Function', defaultValue: null, isRest: false },
          { name: 'useCapture', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
          { name: 'priority', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
          { name: 'useWeakReference', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        ])],
        ['removeEventListener', dpm({ kind: 'void' }, [
          { name: 'type', type: 'String', defaultValue: null, isRest: false },
          { name: 'listener', type: 'Function', defaultValue: null, isRest: false },
          { name: 'useCapture', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        ])],
        ['hasEventListener', dpm({ kind: 'bool' }, [
          { name: 'type', type: 'String', defaultValue: null, isRest: false },
        ])],
        ['willTrigger', dpm({ kind: 'bool' }, [
          { name: 'type', type: 'String', defaultValue: null, isRest: false },
        ])],
        ['dispatchEvent', dpm({ kind: 'bool' }, [
          { name: 'event', type: 'Event', defaultValue: null, isRest: false },
        ])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      // AIR signature: EventDispatcher(target:IEventDispatcher = null). The single
      // optional argument is what `new EventDispatcher(this)` passes; being
      // optional keeps the implicit `super()` of every subclass legal.
      constructor: { params: [{ name: 'target', type: 'Object', defaultValue: { kind: 'Null' }, isRest: false }] },
      superClass: 'Object',
      isFinal: false,
      // AIR's flash.events.EventDispatcher IMPLEMENTS flash.events.IEventDispatcher,
      // so every dispatcher -- and every display object, since Sprite extends
      // EventDispatcher -- is an IEventDispatcher. Measured on adl 51.4.1
      // (temp/gprobe): `new Sprite() is IEventDispatcher` is true for the static,
      // Object-typed and `*` forms, and `new EventDispatcher()` likewise; without
      // this entry the interface list was empty and every such test answered false
      // (the `_ifaces` array only carries a class's own (transitively inherited)
      // `implements` list, and as_iface_lookup does not walk the super chain).
      implements: ['IEventDispatcher'],
    });
    // flash.events.IEventDispatcher (AIR): the interface EventDispatcher
    // implements, and the declared parent of user interfaces
    // (`interface ILoader extends IEventDispatcher`). Registered with its five
    // real AIR signatures — the same ones the built-in EventDispatcher carries —
    // so a class that extends EventDispatcher (or any dispatcher) satisfies an
    // `implements`/`extends` check against it. Without this, a perfectly legal
    // `interface X extends IEventDispatcher` was rejected at the NEW
    // interface-extends resolution (the parse error used to hide it).
    {
      const ied = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'IEventDispatcher', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
      interfaceNames.add('IEventDispatcher');
      this.interfaceMap.set('IEventDispatcher', {
        // IEventDispatcher is an event bus with no accessors, but the empty maps
        // keep the InterfaceInfo shape uniform (see the accessor split in pass 0).
        reflectFqn: 'flash.events::IEventDispatcher',
        getters: new Map(),
        setters: new Map(),
        methods: new Map([
          ['addEventListener', ied({ kind: 'void' }, [
            { name: 'type', type: 'String', defaultValue: null, isRest: false },
            { name: 'listener', type: 'Function', defaultValue: null, isRest: false },
            { name: 'useCapture', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
            { name: 'priority', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
            { name: 'useWeakReference', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
          ])],
          ['removeEventListener', ied({ kind: 'void' }, [
            { name: 'type', type: 'String', defaultValue: null, isRest: false },
            { name: 'listener', type: 'Function', defaultValue: null, isRest: false },
            { name: 'useCapture', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
          ])],
          ['hasEventListener', ied({ kind: 'bool' }, [{ name: 'type', type: 'String', defaultValue: null, isRest: false }])],
          ['willTrigger', ied({ kind: 'bool' }, [{ name: 'type', type: 'String', defaultValue: null, isRest: false }])],
          ['dispatchEvent', ied({ kind: 'bool' }, [{ name: 'event', type: 'Event', defaultValue: null, isRest: false }])],
        ]),
      });
    }
    // flash.desktop.NativeApplication: AIR's native-application singleton (window
    // activate/deactivate notifications). AOT keeps one global instance reachable
    // through the static `nativeApplication` getter; it inherits the EventDispatcher
    // listener table so addEventListener works for ACTIVATE/DEACTIVATE.
    this.classMap.set('NativeApplication', {
      fields: new Map(),
      methods: new Map([
        // exit(): end the application now, tearing down every window. AIR's
        // autoExit does this on the last window's close; exit() is the explicit
        // form (adl 51.4.1: exit() and the last-window CLOSE teardown are the
        // same shutdown, ours just starts it with windows still open).
        ['exit', { returnType: { kind: 'void' }, params: [], owner: 'NativeApplication', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['systemIdleMode', { returnType: { kind: 'string' }, params: [], owner: 'NativeApplication', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        // activeWindow is an INSTANCE property, not a static one: AIR's reference
        // compiler rejects `NativeApplication.activeWindow` as "possibly undefined"
        // and only accepts `NativeApplication.nativeApplication.activeWindow`
        // (measured: mxmlc AIRSDK 51.4.1 on temp/awprobe/Aw.as). The C getter was
        // always the instance shape (NativeApplication_get_activeWindow(void*)), so
        // the old staticGetters entry was the wrong half of the pair -- and it made a
        // Class-value read of `activeWindow` emit a call to a nonexistent _static
        // symbol. The focused-window / as_win_active semantics are unchanged.
        ['activeWindow', { returnType: { kind: 'object', className: 'NativeWindow' }, params: [], owner: 'NativeApplication', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        // applicationDescriptor: the descriptor document itself, as XML. The C getter
        // (NativeApplication_get_applicationDescriptor, emitted next to
        // as_app_descriptor_xml) has existed since `--air-app` did, but WITHOUT an
        // entry here it was reachable only through a STATICALLY typed receiver. A
        // program that resolves the class at runtime -- Config.CurrentAppVersion in
        // talkmed-meeting does `getDefinitionByName("flash.desktop.NativeApplication")
        // as Class` and then reads `.applicationDescriptor` -- has an `any` receiver,
        // so the read goes through as_dyn_get -> the per-class getter table, found
        // nothing, and raised #1069 ("Property applicationDescriptor not found on
        // flash.desktop.NativeApplication and there is no default value"). Config's
        // try/catch then swallowed it and the getter answered null, which sent the
        // version check into appVersion(null, ...) and an uncaught #1009.
        // Measured on adl 51.4.1 (temp/apv/adl): the same expression returns the
        // descriptor XML, xml.namespace() its namespace, and xml.ns::versionNumber
        // the version string — and AIR's missing-property error is #1069 with the
        // exact wording above, so only this member-table entry was missing.
        ['applicationDescriptor', { returnType: { kind: 'xml' }, params: [], owner: 'NativeApplication', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        // openedWindows: every window the application currently has open, as a
        // plain Array in window-slot order (adl 51.4.1: `openedWindows.length`
        // tracks new/close, `open[0]` is the initial window and is the SAME
        // object as `stage.nativeWindow`). Built by reverse lookup over the
        // generated C's ASC_wins[] table, so it can never drift from the windows
        // the glue actually has.
        ['openedWindows', { returnType: { kind: 'array' }, params: [], owner: 'NativeApplication', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        // icon: READ-ONLY (mxmlc 51.4.1 rejects `na.icon = ...` with "属性 icon 为只读";
        // a runtime write through a dynamic path is #1074 "Illegal write to read-only
        // property icon"). On macOS it IS a DockIcon instance; on a backend with no
        // dock the same object exists but `supportsDockIcon` is false.
        ['icon', { returnType: { kind: 'object', className: 'Icon' }, params: [], owner: 'NativeApplication', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        // menu: the application menu bar. Measured on adl 51.4.1 / macOS
        // (temp/deskprobe2/probe3-log.txt): reading it hands back adl's own four-item
        // menu and ASSIGNING a menu really rewrites the Cocoa menu bar (the AX tree
        // of the process then reads ["Apple","PruneAlphaMenu"]). `na.menu = null`
        // CRASHES adl on macOS (the process dies at the assignment), so a null write
        // is a no-op here and is reported once rather than replicated.
        ['menu', { returnType: { kind: 'object', className: 'NativeMenu' }, params: [], owner: 'NativeApplication', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        // autoExit: AIR's default true. Measured: with autoExit=false and only a
        // HIDDEN window the app keeps running (temp/deskprobe2/probe5-log.txt), which
        // is the Dock-only shape the Prune demo needs.
        ['autoExit', { returnType: { kind: 'bool' }, params: [], owner: 'NativeApplication', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        // startAtLogin: air reports "false" only for an INSTALLED app; under adl the
        // read throws #2014 "Feature is not available at this time." and this build
        // has no login-item backend at all, so it reports the same #2014.
        ['startAtLogin', { returnType: { kind: 'bool' }, params: [], owner: 'NativeApplication', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      staticGetters: new Map([
        // nativeApplication: the application singleton (AIR's static getter that
        // Application.NativeApplication resolves through).
        ['nativeApplication', { returnType: { kind: 'object', className: 'NativeApplication' }, params: [], owner: 'NativeApplication', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false }],
        // The capability bits. AIR answers them from the OS; so does this build, but
        // from what the BACKEND actually implements (runtime.ts ASC_HAS_DOCK /
        // ASC_HAS_APP_MENU): advertising a capability the backend lacks would turn a
        // documented `if (supportsDockIcon)` guard into a silent no-op.
        ['supportsDockIcon', { returnType: { kind: 'bool' }, params: [], owner: 'NativeApplication', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false }],
        ['supportsSystemTrayIcon', { returnType: { kind: 'bool' }, params: [], owner: 'NativeApplication', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false }],
        ['supportsMenu', { returnType: { kind: 'bool' }, params: [], owner: 'NativeApplication', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false }],
        ['supportsStartAtLogin', { returnType: { kind: 'bool' }, params: [], owner: 'NativeApplication', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false }],
        ['supportsDefaultApplication', { returnType: { kind: 'bool' }, params: [], owner: 'NativeApplication', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      setters: new Map([
        // systemIdleMode: a stored String (AIR default "normal"). This build never
        // inhibits the OS idle timer, so the setter reports a KEEP_AWAKE request
        // once on stderr instead of silently pretending the machine stays awake.
        ['systemIdleMode', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'String', defaultValue: null, isRest: false }], owner: 'NativeApplication', visibility: 'public', isFinal: false, isGetter: false, isSetter: true }],
        ['menu', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'NativeMenu', defaultValue: null, isRest: false }], owner: 'NativeApplication', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
        ['autoExit', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'Boolean', defaultValue: null, isRest: false }], owner: 'NativeApplication', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
      ]),
      constructor: { params: [] },
      superClass: 'EventDispatcher',
      isFinal: false,
      implements: [],
    });
    // built-in display list (flash.display). DisplayObject extends EventDispatcher,
    // so the parent link and listener table are inherited; it adds the transform
    // properties (name/x/y/width/height/visible/alpha/rotation/scaleX/scaleY).
    //
    // width/height are ACCESSORS, not fields (stage 94·5, measured on adl 51.4.1):
    // AIR derives them from the content bounds transformed by the object's own
    // matrix (§ examples/stage94f.as). A stored field would make every "draw and
    // never assign width" object 0x0 (which is what the old code did, and it also
    // broke hit testing). Measured rules:
    //   get: AABB(contentBoundsInLocalSpace, ownMatrix) size -- so rotation and
    //        both scales participate (100x20 rotated 45deg -> 84.85 x 84.85,
    //        scaleX=2 -> double the content width).
    //   set: scaleX = scaleX * value / currentWidth (0 when the content is empty,
    //        measured: setting width=50 on an empty Shape leaves scaleX=0), which
    //        is why `width` is a property and not a slot.
    // TextField is the one class that overrides both accessors: it keeps real
    // stored width/height fields and the setter writes the field (measured:
    // scaleX=2 + width=200 -> field 200, scaleX stays 2, reported width 400).
    const dof = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'DisplayObject', isStatic: false, isConst: false, isAccessor: true });
    const dog = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'DisplayObject', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    const dos = (pt: ASType): MethodInfo => ({ returnType: { kind: 'void' }, params: [{ name: 'value', type: pt, defaultValue: null, isRest: false }], owner: 'DisplayObject', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true });
    const dom = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'DisplayObject', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    // The geometry/coordinate family (stage 94·9, measured on adl 51.4.1
    // temp/geoprobe/). ALL of them live on DisplayObject (so Shape gets them too,
    // which is where AIR puts them):
    //   * getRect(target)/getBounds(target) — content AABB in TARGET's coordinate
    //     space; getBounds adds the stroke half-thickness, getRect does not;
    //     target == null means the object's own (local) space (measured).
    //   * localToGlobal/globalToLocal(point) — Stage <-> local, via the full
    //     ancestor matrix chain; return a NEW Point, never mutate the argument;
    //     a null point throws TypeError #2007.
    //   * hitTestObject(obj) — intersection of the two STAGE AABBs (stroke
    //     inclusive, i.e. getBounds-like: measured a stroked shape overlapping an
    //     unstroked one only through its stroke still returns true).
    const tfTarget = (): Param => ({ name: 'targetCoordinateSpace', type: 'DisplayObject', defaultValue: null, isRest: false });
    const ptParam = (): Param => ({ name: 'point', type: 'Point', defaultValue: null, isRest: false });
    this.classMap.set('DisplayObject', {
      fields: new Map([
        ['name', dof({ kind: 'string' })],
        ['x', dof({ kind: 'number' })],
        ['y', dof({ kind: 'number' })],
        ['visible', dof({ kind: 'bool' })],
        ['alpha', dof({ kind: 'number' })],
        ['rotation', dof({ kind: 'number' })],
        ['scaleX', dof({ kind: 'number' })],
        ['scaleY', dof({ kind: 'number' })],
        ['filters', dof({ kind: 'array' })],
        // BlendMode name (flash.display.BlendMode constants). A plain String slot,
        // like AIR's property; default "normal" (measured on adl 51.4.1, see
        // docs/zh-cn/swc.md §9.2 F4). The renderer reads it in as_render_object.
        ['blendMode', dof({ kind: 'string' })],
        ['transform', dof({ kind: 'object', className: 'Transform' })],
        // Nine-slice grid, AS3-visible since stage 101. AIR truncates the four
        // numbers toward zero on store, hands back a FRESH Rectangle on every read
        // (never the assigned instance) and validates the grid against the object's
        // current bounds -- anything not STRICTLY inside throws #2004, though the
        // truncated value stays stored (all measured on adl 51.4.1, temp/s9probe/).
        // The rect is kept in the private `_s9*` C slots the renderer already
        // consumes (DefineScalingGrid path), so `scale9Grid` is an accessor pair
        // backed by those private C slots (emitted literally in emitStructs), not an
        // AS3 field -- adding one here would emit a DUPLICATE `double _s9x`.
        // NOT a public slot: AIR's cacheAsBitmap getter reports true for any
        // object with filters (measured, temp/attrsprobe), so a plain field read
        // would diverge. The backing flag is private (C-runtime + accessor only),
        // exactly like Sprite._graphics, so `c.cacheAsBitmap` resolves to the
        // DisplayObject_get_cacheAsBitmap accessor instead of the slot.
        ['_cache_flag', { type: { kind: 'bool' }, init: null, visibility: 'private', owner: 'DisplayObject', isStatic: false, isConst: false }],
        // clipDepth mask object (SWC): AIR keeps the mask in the display list but
        // never paints it, so this C-runtime-only flag carries "child, not a
        // painter" to as_render_object / as_pick_hit_m. Private like _cache_flag so
        // an AS3 `visible` read still sees AIR's value (true). (_mask_src was taken
        // by TextField's cached-mask source text.)
        ['_mask_object', { type: { kind: 'bool' }, init: null, visibility: 'private', owner: 'DisplayObject', isStatic: false, isConst: false }],
        // The Flash DEPTH a baked SWC timeline child sits at (item ③): 0 = the
        // object was not placed by a timeline (a user-added child), so the timeline
        // ops never address it and a rewind never claims or prunes it. A plain int,
        // so no GC write barrier is involved.
        ['_tl_depth', { type: { kind: 'int' }, init: null, visibility: 'private', owner: 'DisplayObject', isStatic: false, isConst: false }],
        // The SWC character this object was instantiated from (0 = not a baked
        // character). Set by `as_swc_new` for EVERY character kind, so a backward
        // timeline jump can tell whether the object sitting at a depth is still
        // the character the target frame places there: AIR keeps that instance
        // (and everything AS3 wrote into it) and only instantiates the ones whose
        // character changed -- measured on adl 51.4.1, temp/btnprobe/Rewind2.as.
        // It lives on DisplayObject, not MovieClip, because the instances that
        // must survive are the non-MovieClip ones too (a card's two labels are
        // TextFields).
        ['_tl_char', { type: { kind: 'int' }, init: null, visibility: 'private', owner: 'DisplayObject', isStatic: false, isConst: false }],
        // DisplayObject.mask: the object that masks this one. A private backing slot
        // (the accessor pair below is what AS3 sees), because the value must also be
        // READ by the renderer: as_mask_path turns the mask's ink into the stencil the
        // masked object is clipped to. Kept private so `c.mask` resolves
        // to the accessor rather than to a raw field read, exactly like _mask_object.
        ['_mask_ref', { type: { kind: 'object', className: 'DisplayObject' }, init: null, visibility: 'private', owner: 'DisplayObject', isStatic: false, isConst: false }],
        // "This object is somebody's mask" (阶段三百一十八). AIR never paints a mask
        // object and never picks it off the mouse, wherever it hangs, so the paint and
        // pick paths skip it exactly like a baked clipDepth mask (_mask_object) does.
        // Kept as a flag on the MASK rather than a search of every sibling's _mask_ref:
        // the renderer would otherwise walk the whole tree per object per frame. A
        // plain bool, so it never holds a GC pointer and needs no write barrier.
        ['_mask_user', { type: { kind: 'bool' }, init: null, visibility: 'private', owner: 'DisplayObject', isStatic: false, isConst: false }],
        // The clipDepth mask that clips this object (阶段三百一十九): a SIBLING in the
        // same parent, whose ink becomes this object's stencil. A baked outline used
        // to live here instead (_clip_path, a non-GC SkPath); a reference to the LIVE
        // mask object replaces it so a MorphShape mask follows its PlaceObject2 Ratio,
        // a sprite mask contributes the union of its children, and a mask the
        // timeline moves drags its clip along. Declared as a DisplayObject pointer
        // (not `void*`) on purpose: the props table is what the GC scans, so the mask
        // is marked through this field, and every write site pairs it with
        // gc_write_barrier.
        ['_clip_src', { type: { kind: 'object', className: 'DisplayObject' }, init: null, visibility: 'private', owner: 'DisplayObject', isStatic: false, isConst: false }],
        // DisplayObject.cacheAsBitmapMatrix: the Matrix the caller last set (NULL
        // when never set). A private backing slot for the same reason as _mask_ref --
        // the AS3-visible property is the accessor pair. Unlike _mask_ref this one
        // is not even read by the renderer (see the note in the accessor pair):
        // cacheAsBitmap bakes at the object's own resolution here.
        ['_cache_matrix', { type: { kind: 'object', className: 'Matrix' }, init: null, visibility: 'private', owner: 'DisplayObject', isStatic: false, isConst: false }],
        // DisplayObject.opaqueBackground (Object, default null): AIR backs the
        // object with an OPAQUE bitmap (no alpha channel) whose background is this
        // colour, so the colour shows through wherever the content is transparent.
        // The app uses it in earnest -- alternating item/row backgrounds
        // (`itemRenderer.opaqueBackground = 0xf1f1f1`) and solid scrollbar
        // surfaces -- so it is IMPLEMENTED, not stubbed. A plain `any` slot holds
        // null or the colour Number, and the renderer paints it as a fill behind
        // the object's tight local bounds (emit.ts, as_render_object). AIR's
        // region is not hit-tested and takes no mouse events, which is automatic
        // here: as_pick_hit_m never consults this slot. AIR declares the property
        // as an accessor pair; a field is observationally identical (no app class
        // overrides it) and the renderer can read it directly.
        ['opaqueBackground', { type: { kind: 'any' }, init: null, visibility: 'public', owner: 'DisplayObject', isStatic: false, isConst: false }],
        // DisplayObject.scrollRect: the clip rectangle (NULL when unset). Private
        // backing slot like _mask_ref; the RENDERER and the hit test both read it,
        // which is why it is a field rather than a codegen-side table entry. The
        // accessor stores its own copy (see emit.ts).
        ['_scroll_rect', { type: { kind: 'object', className: 'Rectangle' }, init: null, visibility: 'private', owner: 'DisplayObject', isStatic: false, isConst: false }],
        // AIR keeps scrollRect's contribution to local/global coordinates in the
        // last-rendered concatenated transform: assignment alone leaves the old
        // answer until the next frame. These numeric slots snapshot that offset
        // in as_render_object; as_to_stage_matrix consumes them, never the live rect.
        ['_scroll_render_x', { type: { kind: 'number' }, init: null, visibility: 'private', owner: 'DisplayObject', isStatic: false, isConst: false }],
        ['_scroll_render_y', { type: { kind: 'number' }, init: null, visibility: 'private', owner: 'DisplayObject', isStatic: false, isConst: false }],
        // DisplayObject.accessibilityProperties (flash.accessibility, stage 473).
        // AIR declares it as a readwrite accessor ON DisplayObject -- measured on
        // adl 51.4.1 (temp/accprobe/adl/Probe7.as): describeType lists it with
        // declaredBy="flash.display::DisplayObject" and a Shape (a plain
        // DisplayObject) has it too. Defaults to null, keeps the assigned instance
        // by identity, accepts null, and a wrong-typed dynamic write is #1034
        // (as_v_req_inst through the tag-11 props row). `isAccessor` marks the slot
        // as AIR's accessor pair; a plain field is observationally identical since
        // no app class overrides it.
        ['accessibilityProperties', dof({ kind: 'object', className: 'AccessibilityProperties' })],
      ]),
      methods: new Map([
        ['getBounds', dom({ kind: 'object', className: 'Rectangle' }, [tfTarget()])],
        ['getRect', dom({ kind: 'object', className: 'Rectangle' }, [tfTarget()])],
        ['localToGlobal', dom({ kind: 'object', className: 'Point' }, [ptParam()])],
        ['globalToLocal', dom({ kind: 'object', className: 'Point' }, [ptParam()])],
        ['hitTestObject', dom({ kind: 'bool' }, [{ name: 'obj', type: 'DisplayObject', defaultValue: null, isRest: false }])],
        ['hitTestPoint', dom({ kind: 'bool' }, [
          { name: 'x', type: 'Number', defaultValue: null, isRest: false },
          { name: 'y', type: 'Number', defaultValue: null, isRest: false },
          { name: 'shapeFlag', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        ])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['root', dog({ kind: 'object', className: 'DisplayObject' })],
        ['stage', dog({ kind: 'object', className: 'Stage' })],
        ['filters', dog({ kind: 'array' })],
        ['cacheAsBitmap', dog({ kind: 'bool' })],
        ['scale9Grid', dog({ kind: 'object', className: 'Rectangle' })],
        ['width', dog({ kind: 'number' })],
        ['height', dog({ kind: 'number' })],
        ['mask', dog({ kind: 'object', className: 'DisplayObject' })],
        // cacheAsBitmapMatrix: AIR's "cache the object once, at this matrix"
        // (AIR 2+). Stored and reported back -- AIR's accessor reads back what was
        // set -- but NOT applied: this runtime bakes a cacheAsBitmap subtree at the
        // object's own resolution (see as_render_cached), so the cached bitmap is
        // the same picture; what is lost is AIR's fixed-resolution cache for an
        // object animated through that matrix. The setter reports that once.
        ['cacheAsBitmapMatrix', dog({ kind: 'object', className: 'Matrix' })],
        ['scrollRect', dog({ kind: 'object', className: 'Rectangle' })],
        // DisplayObject.mouseX/mouseY (read-only Number): AIR declares these on
        // DisplayObject, NOT on InteractiveObject (official reference, property
        // summary "Defined by DisplayObject"), so a DisplayObject-typed reference
        // reads them (`_drawTarget:DisplayObject; _drawTarget.mouseX` in the
        // talkmed-meeting app compiles under mxmlc). InteractiveObject inherits
        // them -- registering them here therefore serves BOTH receiver types
        // through the normal super-chain lookup. The values are the live pointer
        // position in the object's own space (C bodies in emit.ts).
        ['mouseX', dog({ kind: 'number' })],
        ['mouseY', dog({ kind: 'number' })],
        // DisplayObject.parent (AIR: `parent:DisplayObjectContainer`, read-only).
        // This MUST be an accessor, not just the EventDispatcher `parent` field the
        // display list already keeps: reading that field types the expression as
        // Object, so `obj.parent.mouseX` became a DYNAMIC lookup
        // (as_dyn_get(parent, "mouseX") -> null -> NaN) instead of the static
        // DisplayObject_get_mouseX. Measured on the talkmed-meeting AOT build
        // (bin-aot/TalkMED Meeting.c, MyTip.onMouseMove): mousex/mousey were NaN,
        // so every tooltip was moved to (NaN,NaN) -- visible=true, painted nowhere,
        // never hittable -- which is why the three "i" icons in the settings window
        // showed at most a flicker of a tip. shadowedForRead() lets this accessor
        // shadow the inherited field (nearest declaration wins, as in AS3).
        ['parent', dog({ kind: 'object', className: 'DisplayObjectContainer' })],
      ]),
      setters: new Map([
        ['filters', dos('Array')],
        ['cacheAsBitmap', dos('Boolean')],
        ['scale9Grid', dos('Rectangle')],
        ['width', dos('Number')],
        ['height', dos('Number')],
        ['mask', dos('DisplayObject')],
        // cacheAsBitmapMatrix is stored, not applied: see the getter.
        ['cacheAsBitmapMatrix', dos('Matrix')],
        // scrollRect is applied by the renderer and the hit test (see emit.ts).
        ['scrollRect', dos('Rectangle')],
      ]),
      constructor: { params: [] },
      superClass: 'EventDispatcher',
      isFinal: false,
      // AIR: DisplayObject implements IBitmapDrawable (see the interface's
      // registration). Registered HERE rather than on every display subclass so
      // describeType, which walks the vtable super chain, still reports it once for
      // the whole family.
      implements: ['IBitmapDrawable'],
    });
    // InteractiveObject adds mouse/focus interaction flags (mouseEnabled/mouseChildren
    // drive the hit-test three-state machine, mouseChildren=false makes a parent
    // absorb its children's clicks).
    const iof = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'InteractiveObject', isStatic: false, isConst: false, isAccessor: true });
    // `contextMenu` is an accessor pair on InteractiveObject (AIR shape) backed by
    // a private slot; measured on adl 51.4.1 (temp/constprobe): a fresh display
    // object reports null and a stored ContextMenu round-trips by identity.
    const iog = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'InteractiveObject', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    const ios = (pt: ASType): MethodInfo => ({ returnType: { kind: 'void' }, params: [{ name: 'value', type: pt, defaultValue: null, isRest: false }], owner: 'InteractiveObject', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true });
    this.classMap.set('InteractiveObject', {
      fields: new Map([
        ['mouseEnabled', iof({ kind: 'bool' })],
        ['mouseChildren', iof({ kind: 'bool' })],
        // AIR: `buttonMode` (default false) turns the object into a "button" for
        // cursor purposes and `useHandCursor` (default TRUE) is the switch that
        // actually selects the hand shape. The hand shows only when both are set
        // (documented rule, applied by ASC_window_update_cursor).
        ['buttonMode', iof({ kind: 'bool' })],
        ['useHandCursor', { type: { kind: 'bool' }, init: { kind: 'Bool', value: true }, visibility: 'public', owner: 'InteractiveObject', isStatic: false, isConst: false }],
        ['doubleClickEnabled', iof({ kind: 'bool' })],
        ['tabEnabled', iof({ kind: 'bool' })],
        ['tabIndex', iof({ kind: 'int' })],
        ['focusRect', iof({ kind: 'bool' })],
        ['hasFocus', iof({ kind: 'bool' })],
        ['_contextMenu', { type: { kind: 'object', className: 'ContextMenu' }, init: null, visibility: 'private', owner: 'InteractiveObject', isStatic: false, isConst: false }],
        // Press generation of the mouse button this object was pressed on
        // (as_mc_button_state): AIR latches `_down` to the object the press
        // STARTED on, so a press that began outside and was dragged in shows
        // `_over` instead. A generation counter rather than a pointer, because a
        // stored pointer would have to be a GC root; 0 = "never/not pressed"
        // because the counter starts at 1. Plain int, no write barrier.
        ['_btn_press_gen', { type: { kind: 'int' }, init: null, visibility: 'private', owner: 'InteractiveObject', isStatic: false, isConst: false }],
        // InteractiveObject.accessibilityImplementation (flash.accessibility, stage
        // 473). AIR declares it on INTERACTIVEOBJECT, NOT DisplayObject: measured
        // on adl 51.4.1 (temp/accprobe/adl/Probe7.as) describeType lists it with
        // declaredBy="flash.display::InteractiveObject", and a Shape has no such
        // trait at all -- a typed access is an mxmlc compile error ("Access of
        // possibly undefined property accessibilityImplementation.") and a dynamic
        // one is #1069 on read / #1056 on write. Registering it here and nowhere
        // else reproduces all three. Same null / identity / #1034 contract as
        // DisplayObject.accessibilityProperties.
        ['accessibilityImplementation', iof({ kind: 'object', className: 'AccessibilityImplementation' })],
        // AIR 2.6 needsSoftKeyboard: whether a VIRTUAL keyboard should be raised
        // when this object takes focus. Default false. AIR does not support the
        // property on iOS, and no backend here raises a virtual keyboard at all,
        // so the flag is stored and read back faithfully while requestSoftKeyboard()
        // answers false -- AIR's documented answer for a client system that does
        // not support virtual keyboards.
        ['needsSoftKeyboard', { type: { kind: 'bool' }, init: { kind: 'Bool', value: false }, visibility: 'public', owner: 'InteractiveObject', isStatic: false, isConst: false }],
      ]),
      methods: new Map([
        // AIR 2.6 requestSoftKeyboard():Boolean -- "A value of true means that the
        // soft keyboard request was granted; false means that the soft keyboard was
        // not raised." A keyboard is not raised when a hardware keyboard is
        // available or the client system does not support virtual keyboards, and
        // AIR does not support the method on iOS at all; every backend here is one
        // of those cases, so it answers false and no softKeyboard* event is ever
        // dispatched. It also does NOT assign focus, which AIR says calling it
        // does -- registered as a known difference in TODO.md.
        ['requestSoftKeyboard', { returnType: { kind: 'bool' }, params: [], owner: 'InteractiveObject', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['contextMenu', iog({ kind: 'object', className: 'ContextMenu' })],
        // mouseX/mouseY are NOT declared here: AIR defines them on DisplayObject and
        // this class inherits them (see the pair registered on DisplayObject).
      ]),
      setters: new Map([
        ['contextMenu', ios('ContextMenu')],
      ]),
      constructor: { params: [] },
      superClass: 'DisplayObject',
      isFinal: false,
      implements: [],
    });
    // DisplayObjectContainer holds the child list (render order = depth order).
    const dcf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'DisplayObjectContainer', isStatic: false, isConst: false });
    const dcm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'DisplayObjectContainer', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    const dcChild = (name: string): Param => ({ name, type: 'DisplayObject', defaultValue: null, isRest: false });
    this.classMap.set('DisplayObjectContainer', {
      fields: new Map([
        ['children', dcf({ kind: 'array' })],
      ]),
      methods: new Map([
        ['addChild', dcm({ kind: 'object', className: 'DisplayObject' }, [dcChild('child')])],
        ['addChildAt', dcm({ kind: 'object', className: 'DisplayObject' }, [dcChild('child'), { name: 'index', type: 'int', defaultValue: null, isRest: false }])],
        ['removeChild', dcm({ kind: 'object', className: 'DisplayObject' }, [dcChild('child')])],
        ['removeChildAt', dcm({ kind: 'object', className: 'DisplayObject' }, [{ name: 'index', type: 'int', defaultValue: null, isRest: false }])],
        ['getChildAt', dcm({ kind: 'object', className: 'DisplayObject' }, [{ name: 'index', type: 'int', defaultValue: null, isRest: false }])],
        ['getChildByName', dcm({ kind: 'object', className: 'DisplayObject' }, [{ name: 'name', type: 'String', defaultValue: null, isRest: false }])],
        ['contains', dcm({ kind: 'bool' }, [dcChild('child')])],
        ['setChildIndex', dcm({ kind: 'void' }, [dcChild('child'), { name: 'index', type: 'int', defaultValue: null, isRest: false }])],
        // removeChildren(beginIndex = 0, endIndex = 0x7FFFFFFF): removes the range,
        // endIndex exclusive (AIR's documented default). Implemented for real (the
        // app clears skins with `stage.removeChildren()`), see emit.ts.
        ['removeChildren', dcm({ kind: 'void' }, [
          { name: 'beginIndex', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
          { name: 'endIndex', type: 'int', defaultValue: { kind: 'Num', value: 2147483647, isInt: true }, isRest: false },
        ])],
        // getChildIndex(child): AIR throws ArgumentError #2025 when the object is not
        // a child of this container; implemented for real (greensock's BlitMask /
        // AutoFitArea re-insert a child at its own index).
        ['getChildIndex', dcm({ kind: 'int' }, [dcChild('child')])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['numChildren', { returnType: { kind: 'int' }, params: [], owner: 'DisplayObjectContainer', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'InteractiveObject',
      isFinal: false,
      implements: [],
    });
    // Stage is the outermost container (root of the display tree). It also
    // exposes a non-standard dispatchMouse(x, y, type) test hook that runs the
    // inside-out hit test + dispatch (no window system in this subset). Stage 41
    // adds the desktop AIR stage properties (size/fullscreen/quality/color/align/
    // scaleMode/frameRate) as plain fields with getter/setter accessors.
    const stgf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'Stage', isStatic: false, isConst: false });
    const stgg = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'Stage', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    const stgs = (pt: ASType): MethodInfo => ({ returnType: { kind: 'void' }, params: [{ name: 'value', type: pt, defaultValue: null, isRest: false }], owner: 'Stage', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true });
    // Private Stage slots (never visible to AS3): the per-Stage pointer state.
    const stgp = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'private', owner: 'Stage', isStatic: false, isConst: false });
    this.classMap.set('Stage', {
      fields: new Map([
        ['stage_w', stgf({ kind: 'int' })],
        ['stage_h', stgf({ kind: 'int' })],
        ['stage_color', stgf({ kind: 'uint' })],
        ['quality', stgf({ kind: 'string' })],
        ['align', stgf({ kind: 'string' })],
        ['scale_mode', stgf({ kind: 'string' })],
        // NOTE: no `frame_rate` field — in AIR the frame rate is APPLICATION-wide,
        // not per-Stage. It lives in the generated C as the single static
        // ASC_app_frame_rate that every Stage's frameRate getter/setter proxies.
        // See emit.ts's Stage accessors.
        ['stage_scale', stgf({ kind: 'number' })],
        ['display_state', stgf({ kind: 'string' })],
        ['stage_focus_rect', stgf({ kind: 'bool' })],
        ['show_default_context_menu', stgf({ kind: 'bool' })],
        ['tab_children', stgf({ kind: 'bool' })],
        ['stage3ds', stgf({ kind: 'vector', elem: { kind: 'object', className: 'Stage3D' } })],
        // Live pointer state OF THIS STAGE. AIR keeps one pointer per Stage (each
        // NativeWindow owns its own Stage), so these must NOT be process-wide
        // statics: when they were, a mouse move over a secondary window left the
        // main window's paint pass reading the OTHER window's client coordinates,
        // so the main window hovered and reported mouseX/mouseY for a pointer that
        // was never over it (measured: pointer parked inside a secondary window
        // turned the main window's button to its over state -- see temp/mouse2w,
        // and the fix note in emit.ts's Stage_dispatchMouse block).
        // `_mouse_has` is false until THIS stage's first mouse event, which keeps
        // an untouched stage (and any off-list object) on its up state.
        ['_mouse_x', stgp({ kind: 'number' })],
        ['_mouse_y', stgp({ kind: 'number' })],
        ['_mouse_has', stgp({ kind: 'bool' })],
        // Whether the pointer is inside THIS window right now. Distinct from
        // `_mouse_has` because AIR keeps reporting the last in-window mouseX/mouseY
        // after the pointer leaves (measured: 179.9,203.6 once it had crossed into the
        // other window) while the roll-over state rolls back to up -- so the hover
        // gate is this flag and the coordinate gate is `_mouse_has`.
        ['_mouse_in', stgp({ kind: 'bool' })],
      ]),
      methods: new Map([
        ['dispatchMouse', { returnType: { kind: 'void' }, params: [
          { name: 'x', type: 'Number', defaultValue: null, isRest: false },
          { name: 'y', type: 'Number', defaultValue: null, isRest: false },
          { name: 'type', type: 'String', defaultValue: null, isRest: false },
        ], owner: 'Stage', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        // Native-backend hook for multi-touch (阶段四百八十三). Unlike dispatchMouse
        // this one does NOT dispatch directly: it pushes a synthetic
        // SDL_TouchFingerEvent into SDL's queue, so the event still travels the real
        // pump (sk_run_loop -> on_touch -> Stage) and the glue's coordinate
        // conversion and primary-finger latch are exercised too. `finger` becomes
        // touchPointID; `type` is "touchBegin" / "touchMove" / "touchEnd". Not part
        // of AIR's Stage API -- it exists so a probe can drive touch on a machine
        // with no touch hardware.
        ['dispatchTouch', { returnType: { kind: 'void' }, params: [
          { name: 'finger', type: 'int', defaultValue: null, isRest: false },
          { name: 'x', type: 'Number', defaultValue: null, isRest: false },
          { name: 'y', type: 'Number', defaultValue: null, isRest: false },
          { name: 'pressure', type: 'Number', defaultValue: null, isRest: false },
          { name: 'type', type: 'String', defaultValue: null, isRest: false },
        ], owner: 'Stage', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        // Native-backend hook: feeds a key event through the same path the SDL2
        // event loop uses. `mod` is the ASC_MOD_* bit mask (1=ctrl, 2=alt,
        // 4=shift, 8=cmd), the same one Stage_dispatchKey receives from the glue.
        // Not part of AIR's Stage API; exposed so tests can drive the keyboard
        // (and, via Tab, focus traversal) the same way dispatchMouse drives clicks.
        ['dispatchKey', { returnType: { kind: 'void' }, params: [
          { name: 'type', type: 'String', defaultValue: null, isRest: false },
          { name: 'keyCode', type: 'int', defaultValue: null, isRest: false },
          { name: 'charCode', type: 'int', defaultValue: null, isRest: false },
          { name: 'mod', type: 'int', defaultValue: null, isRest: false },
        ], owner: 'Stage', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        // Native-backend hook: feeds a committed character string through the same
        // path SDL_TEXTINPUT uses (AIR's TextEvent.TEXT_INPUT pipeline: dispatch
        // textInput, then insert unless cancelled). Not part of AIR's Stage API;
        // exposed so tests can drive typing the same way dispatchKey drives keys.
        ['dispatchText', { returnType: { kind: 'void' }, params: [
          { name: 'text', type: 'String', defaultValue: null, isRest: false },
        ], owner: 'Stage', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        // Native-backend hook: feeds an IME COMPOSITION (marked text) into the
        // focused editable TextField through the same path SDL_TEXTEDITING uses.
        // The marked text is a PREVIEW: it is not committed (`.text`, the caret and
        // the selection stay put and no change fires) and is painted at the caret
        // with an underline; the commit arrives as a plain textInput. An empty
        // `text` ends the composition. `start`/`length` are the IME's selection
        // inside the composition (-1/0 when it has none) and only feed the
        // candidate-window placement. Not part of AIR's Stage API -- and on adl
        // 51.4.1 the composition cannot be driven from AS3 at all
        // (IME.setCompositionString throws Error #2063), so this hook is the only
        // way to exercise the state.
        ['dispatchTextEditing', { returnType: { kind: 'void' }, params: [
          { name: 'text', type: 'String', defaultValue: null, isRest: false },
          { name: 'start', type: 'int', defaultValue: { kind: 'Num', value: -1, isInt: true }, isRest: false },
          { name: 'length', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
        ], owner: 'Stage', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        // Native-backend hook: feeds a wheel notch into the TextField under (x,y)
        // and dispatches a bubbling MouseEvent.MOUSE_WHEEL. Not part of AIR's Stage
        // API (there the player does this internally); exposed so tests and the SDL2
        // event loop can drive scrolling the same way dispatchMouse drives clicks.
        ['dispatchWheel', { returnType: { kind: 'void' }, params: [
          { name: 'x', type: 'Number', defaultValue: null, isRest: false },
          { name: 'y', type: 'Number', defaultValue: null, isRest: false },
          { name: 'delta', type: 'Number', defaultValue: null, isRest: false },
        ], owner: 'Stage', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        // Native-backend hook: broadcasts the ENTER_FRAME event to every display
        // object once per rendered frame. Not part of AIR's Stage API (there the
        // player drives the frame loop internally); exposed so the SDL2 event loop
        // can advance the frame clock the same way dispatchMouse drives clicks.
        ['dispatchFrame', { returnType: { kind: 'void' }, params: [
        ], owner: 'Stage', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        ['render', { returnType: { kind: 'void' }, params: [
          { name: 'width', type: 'Number', defaultValue: null, isRest: false },
          { name: 'height', type: 'Number', defaultValue: null, isRest: false },
          { name: 'path', type: 'String', defaultValue: null, isRest: false },
        ], owner: 'Stage', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        ['showWindow', { returnType: { kind: 'void' }, params: [
          { name: 'width', type: 'Number', defaultValue: null, isRest: false },
          { name: 'height', type: 'Number', defaultValue: null, isRest: false },
          { name: 'title', type: 'String', defaultValue: null, isRest: false },
        ], owner: 'Stage', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['stageWidth', stgg({ kind: 'int' })],
        ['stageHeight', stgg({ kind: 'int' })],
        ['fullScreenWidth', stgg({ kind: 'uint' })],
        ['fullScreenHeight', stgg({ kind: 'uint' })],
        ['displayState', stgg({ kind: 'string' })],
        ['quality', stgg({ kind: 'string' })],
        ['color', stgg({ kind: 'uint' })],
        ['align', stgg({ kind: 'string' })],
        ['scaleMode', stgg({ kind: 'string' })],
        ['frameRate', stgg({ kind: 'number' })],
        ['stageFocusRect', stgg({ kind: 'bool' })],
        ['showDefaultContextMenu', stgg({ kind: 'bool' })],
        ['tabChildren', stgg({ kind: 'bool' })],
        ['allowsFullScreen', stgg({ kind: 'bool' })],
        ['allowsFullScreenInteractive', stgg({ kind: 'bool' })],
        ['contentsScaleFactor', stgg({ kind: 'number' })],
        ['browserZoomFactor', stgg({ kind: 'number' })],
        // Stage.vsyncEnabled (AIR): whether the player synchronizes frame
        // presentation to the display's vertical refresh. Application-wide like
        // frameRate (one clock for the whole app), backed by the generated
        // ASC_app_vsync_enabled; default true, exactly as adl 51.4.1 reports.
        ['vsyncEnabled', stgg({ kind: 'bool' })],
        ['stage3Ds', stgg({ kind: 'vector', elem: { kind: 'object', className: 'Stage3D' } })],
        // Stage.nativeWindow (AIR, read-only): the NativeWindow the stage is
        // displayed in. The window table (ASC_wins) owns the connection; the
        // wrapper is created on first access and kept there (see emit.ts), so
        // `stage.nativeWindow` is the SAME object every time, as in AIR.
        ['nativeWindow', stgg({ kind: 'object', className: 'NativeWindow' })],
        // Stage.focus: the InteractiveObject that currently has the keyboard focus,
        // or null. Backed by the generated as_focus_obj rather than a struct field,
        // because a focus change also dispatches FocusEvent.FOCUS_OUT/FOCUS_IN.
        ['focus', stgg({ kind: 'object', className: 'InteractiveObject' })],
      ]),
      setters: new Map([
        ['stageWidth', stgs('int')],
        ['stageHeight', stgs('int')],
        ['displayState', stgs('String')],
        ['quality', stgs('String')],
        ['color', stgs('uint')],
        ['align', stgs('String')],
        ['scaleMode', stgs('String')],
        ['frameRate', stgs('Number')],
        ['stageFocusRect', stgs('Boolean')],
        ['showDefaultContextMenu', stgs('Boolean')],
        ['tabChildren', stgs('Boolean')],
        ['vsyncEnabled', stgs('Boolean')],
        ['focus', stgs('InteractiveObject')],
      ]),
      constructor: { params: [] },
      superClass: 'DisplayObjectContainer',
      isFinal: false,
      implements: [],
    });
    // flash.display.Screen (stage 89·71): read-only display enumeration. AIR hands
    // out a FRESH wrapper on every access — measured on adl 51.4.1,
    // `Screen.mainScreen === Screen.mainScreen` is false and
    // `Screen.screens[0] === Screen.mainScreen` is false — so both static getters
    // allocate. `bounds` (full display rectangle) and `visibleBounds` (usable area,
    // menu bar and Dock excluded) are two DIFFERENT quantities on the same display,
    // which is why they are separate queries rather than one size. The Rectangle a
    // getter returns is the Screen's own live object, not a copy: mutating the value
    // read from `s.bounds` is visible on the next `s.bounds` (also measured), so the
    // runtime caches one Rectangle per Screen instead of rebuilding it per call.
    // Screen has no public constructor: `new Screen()` throws Error #2012 in AIR.
    {
      const scrg = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'Screen', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
      const scrgstatic = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'Screen', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false });
      this.classMap.set('Screen', {
        fields: new Map(),
        methods: new Map(),
        staticFields: new Map(),
        staticMethods: new Map([
          // AIR's shape is a static method taking ONE Rectangle — there is no
          // `getScreens()` (mxmlc rejects it as undefined).
          ['getScreensForRectangle', { returnType: { kind: 'array' }, params: [
            { name: 'rect', type: 'Rectangle', defaultValue: null, isRest: false },
          ], owner: 'Screen', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: false }],
        ]),
        getters: new Map([
          ['bounds', scrg({ kind: 'object', className: 'Rectangle' })],
          ['visibleBounds', scrg({ kind: 'object', className: 'Rectangle' })],
          // AIR 50.0: the rectangle in which content is guaranteed visible —
          // display cut-outs (notch / camera / speaker) and curved edges excluded.
          // A display with rectangular corners and no cut-out answers its
          // visibleBounds, which is exactly what every non-iOS backend returns.
          ['safeArea', scrg({ kind: 'object', className: 'Rectangle' })],
          ['colorDepth', scrg({ kind: 'int' })],
          // AIR 50.0 contentsScaleFactor: the screen's scale factor (device pixels
          // per point) -- 2.0 on a Retina display, 1.5 on a 150% Windows desktop.
          ['contentsScaleFactor', scrg({ kind: 'number' })],
          // AIR 31.0 mode / modes. On MOBILE both answer null and setting `mode`
          // has no effect (AIR reference, verbatim). On DESKTOP `mode` is
          // read/write and -- MEASURED on adl 51.4.1 -- setting it NEITHER throws
          // NOR changes anything, in normal AND in full-screen state (the mode
          // reads back unchanged both times); the reference's "throws outside
          // full-screen" wording did not hold on this host, and §2.4 makes adl the
          // authority. `mode` is also the SAME object on every read of one Screen
          // (`ms.mode === ms.mode` is true, measured), so emit.ts caches it.
          ['mode', scrg({ kind: 'object', className: 'ScreenMode' })],
          ['modes', scrg({ kind: 'array' })],
        ]),
        staticGetters: new Map([
          ['mainScreen', scrgstatic({ kind: 'object', className: 'Screen' })],
          ['screens', scrgstatic({ kind: 'array' })],
        ]),
        setters: new Map([
          // AIR 31.0: read-write on desktop, and the assignment is a measured no-op
          // (no throw, mode unchanged) on adl 51.4.1 -- see the `mode` getter note.
          // emit.ts therefore reports once on stderr and leaves the mode alone
          // instead of throwing, which would diverge from AIR.
          ['mode', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'ScreenMode', defaultValue: null, isRest: false }], owner: 'Screen', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
        ]),
        constructor: { params: [] },
        superClass: 'Object',
        isFinal: false,
        implements: [],
      });
    }
    // ---- flash.display.ScreenMode (AIR 31.0) ----
    // Four read-only int properties. The constructor is MEASURED on adl 51.4.1
    // (temp/g54-air): `new ScreenMode()` COMPILES (mxmlc accepts a zero-argument
    // call) and throws at run time -- ArgumentError, errorID 2012, message exactly
    // "Error #2012"; any argument makes mxmlc reject the call ("参数的数量不正确。
    // 要求不超过 0 个"), which our own codegen already does ("too many arguments
    // (expected 0, got N)"). So the class keeps a zero-parameter constructor whose
    // runtime body throws AIR's #2012 -- see ScreenMode_new in emit.ts.
    {
      const smg = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'ScreenMode', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
      this.classMap.set('ScreenMode', {
        fields: new Map(),
        methods: new Map(),
        staticFields: new Map(),
        staticMethods: new Map(),
        getters: new Map([
          ['width', smg({ kind: 'int' })],
          ['height', smg({ kind: 'int' })],
          // "The return value is 0 when a display device does not support refresh
          // rate" -- the glue passes SDL's 0 straight through for exactly that.
          ['refreshRate', smg({ kind: 'int' })],
          ['colorDepth', smg({ kind: 'int' })],
        ]),
        setters: new Map(),
        constructor: { params: [] },
        superClass: 'Object',
        isFinal: false,
        implements: [],
      });
    }
    // ---- flash.display.NativeWindow family (阶段八十九·七十一) ----
    // AIR's multi-window API. Every default and constant below was read off
    // adl 51.4.1 (temp/nw-probe/), not guessed: the init-option defaults are
    // standard/normal/auto/transparent=false/maximizable=true/minimizable=true/
    // resizable=true/owner=null, and NativeWindowResize.NONE really is the EMPTY
    // STRING (the other members are the same "T"/"BR" codes StageAlign uses).
    // The token classes (NativeWindowType etc.) are registered with the other
    // const classes further down, where constClass() is defined.
    {
      // The per-window AS3 state lives in the generated C's ASC_wins[] table,
      // indexed by the glue window id stored in the object's single `_win` slot
      // (a plain int, so no props-table/GC entry is needed for it). Everything
      // else about a window is a query into that table.
      const nwField = (owner: string, t: CType, init: Expr | null): FieldInfo => ({ type: t, init, visibility: 'public', owner, isStatic: false, isConst: false });
      const nwMethod = (owner: string, ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner, visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
      const nwGet = (owner: string, ret: CType): MethodInfo => ({ returnType: ret, params: [], owner, visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
      const nwGetStatic = (owner: string, ret: CType): MethodInfo => ({ returnType: ret, params: [], owner, visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false });
      const nwSet = (owner: string, pt: ASType): MethodInfo => ({ returnType: { kind: 'void' }, params: [{ name: 'value', type: pt, defaultValue: null, isRest: false }], owner, visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true });

      // NativeWindowInitOptions: a plain data bag whose defaults are the adl ones.
      const opt = (t: CType, init: Expr): FieldInfo => nwField('NativeWindowInitOptions', t, init);
      this.classMap.set('NativeWindowInitOptions', {
        fields: new Map<string, FieldInfo>([
          ['systemChrome', opt({ kind: 'string' }, { kind: 'Str', value: 'standard' })],
          ['type', opt({ kind: 'string' }, { kind: 'Str', value: 'normal' })],
          ['renderMode', opt({ kind: 'string' }, { kind: 'Str', value: 'auto' })],
          ['transparent', opt({ kind: 'bool' }, { kind: 'Bool', value: false })],
          ['maximizable', opt({ kind: 'bool' }, { kind: 'Bool', value: true })],
          ['minimizable', opt({ kind: 'bool' }, { kind: 'Bool', value: true })],
          ['resizable', opt({ kind: 'bool' }, { kind: 'Bool', value: true })],
          ['owner', opt({ kind: 'object', className: 'NativeWindow' }, { kind: 'Null' })],
        ]),
        methods: new Map(),
        staticFields: new Map(),
        staticMethods: new Map(),
        getters: new Map(),
        setters: new Map(),
        constructor: { params: [] },
        superClass: 'Object',
        isFinal: false,
        implements: [],
      });

      this.classMap.set('NativeWindow', {
        // No plain fields: every NativeWindow property is an accessor on the AS3
        // side, because AIR's getters compute or clamp (minSize/maxSize are
        // clamped against each other and against the OS's own floor) rather than
        // hand back a stored slot.
        fields: new Map<string, FieldInfo>([
        ]),
        methods: new Map<string, MethodInfo>([
          // close() only REQUESTS teardown; the window is retired at the next
          // frame boundary, which is why `closed` is still false for the rest of
          // the call that invoked it (measured against adl).
          ['close', nwMethod('NativeWindow', { kind: 'void' }, [])],
          ['activate', nwMethod('NativeWindow', { kind: 'void' }, [])],
          ['minimize', nwMethod('NativeWindow', { kind: 'void' }, [])],
          ['maximize', nwMethod('NativeWindow', { kind: 'void' }, [])],
          ['restore', nwMethod('NativeWindow', { kind: 'void' }, [])],
          ['orderToFront', nwMethod('NativeWindow', { kind: 'void' }, [])],
          ['orderToBack', nwMethod('NativeWindow', { kind: 'void' }, [])],
          // notifyUser(type): AIR asks the OS to draw attention to the window (a
          // flashing taskbar button on Windows, a bouncing Dock icon on macOS).
          // Purely cosmetic, so it is accepted and does nothing (see emit.ts).
          ['notifyUser', nwMethod('NativeWindow', { kind: 'void' }, [{ name: 'type', type: 'String', defaultValue: null, isRest: false }])],
          // startMove()/startResize(edgeOrCorner="BR"): AIR hands the drag over to
          // the window manager and answers true when the drag began. Both are real
          // here: the glue drives them from the pointer's global position until the
          // button comes up (window_glue.cc sk_window_start_move/_resize), and the
          // false cases are AIR's own -- a window with no window manager (the
          // browser), one that is not resizable, or one that is minimized/maximized
          // and therefore has no frame to drag.
          ['startMove', nwMethod('NativeWindow', { kind: 'bool' }, [])],
          ['startResize', nwMethod('NativeWindow', { kind: 'bool' }, [{ name: 'edgeOrCorner', type: 'String', defaultValue: { kind: 'Str', value: 'BR' }, isRest: false }])],
          // resizeToScreen(screen): move + size the window to the screen's visible
          // bounds. AIR's documented contract is "the window is resized to the
          // screen's visibleBounds" (the menu bar / Dock are not covered); measured
          // on adl 51.4.1 (temp/nwmac/): a 400x260 frame at (120,120) became
          // (0,39,900,584) on a 1800x1169 display, i.e. the usable area, with the
          // frame's own borders subtracted from the client size.
          ['resizeToScreen', nwMethod('NativeWindow', { kind: 'void' }, [{ name: 'screen', type: 'Screen', defaultValue: null, isRest: false }])],
          // listOwnedWindows(): the windows whose NativeWindowInitOptions.owner is
          // this window. AIR answers a Vector.<NativeWindow> (measured: the returned
          // object's class is __AS3__.vec::Vector.<flash.display::NativeWindow>).
          ['listOwnedWindows', nwMethod('NativeWindow', { kind: 'vector', elem: { kind: 'object', className: 'NativeWindow' } }, [])],
          ['toString', nwMethod('NativeWindow', { kind: 'string' }, [])],
          // orderInFrontOf(window)/orderInBackOf(window): reorder relative to
          // another window; adl 51.4.1 answers true for a normal pair. Ours maps
          // onto the same backend raise/lower that orderToFront/orderToBack use.
          ['orderInFrontOf', nwMethod('NativeWindow', { kind: 'bool' }, [{ name: 'window', type: 'NativeWindow', defaultValue: null, isRest: false }])],
          ['orderInBackOf', nwMethod('NativeWindow', { kind: 'bool' }, [{ name: 'window', type: 'NativeWindow', defaultValue: null, isRest: false }])],
          // globalToScreen(point): window-local -> screen coordinates. adl 51.4.1
          // measured globalToScreen(0,0) = (34,57) for a window whose bounds are
          // (26,26): the frame origin plus the non-client border (8,31), i.e. the
          // CLIENT area's top-left rather than the frame's.
          ['globalToScreen', nwMethod('NativeWindow', { kind: 'object', className: 'Point' }, [{ name: 'point', type: 'Point', defaultValue: null, isRest: false }])],
        ]),
        staticFields: new Map<string, FieldInfo>([
          ['isSupported', { type: { kind: 'bool' }, init: { kind: 'Bool', value: true }, visibility: 'public', owner: 'NativeWindow', isStatic: true, isConst: true }],
          ['supportsTransparency', { type: { kind: 'bool' }, init: { kind: 'Bool', value: true }, visibility: 'public', owner: 'NativeWindow', isStatic: true, isConst: true }],
          ['supportsMenu', { type: { kind: 'bool' }, init: { kind: 'Bool', value: false }, visibility: 'public', owner: 'NativeWindow', isStatic: true, isConst: true }],
          ['supportsNotification', { type: { kind: 'bool' }, init: { kind: 'Bool', value: false }, visibility: 'public', owner: 'NativeWindow', isStatic: true, isConst: true }],
        ]),
        staticMethods: new Map(),
        getters: new Map<string, MethodInfo>([
          ['stage', nwGet('NativeWindow', { kind: 'object', className: 'Stage' })],
          ['bounds', nwGet('NativeWindow', { kind: 'object', className: 'Rectangle' })],
          ['x', nwGet('NativeWindow', { kind: 'number' })],
          ['y', nwGet('NativeWindow', { kind: 'number' })],
          ['width', nwGet('NativeWindow', { kind: 'number' })],
          ['height', nwGet('NativeWindow', { kind: 'number' })],
          ['title', nwGet('NativeWindow', { kind: 'string' })],
          ['visible', nwGet('NativeWindow', { kind: 'bool' })],
          ['closed', nwGet('NativeWindow', { kind: 'bool' })],
          ['active', nwGet('NativeWindow', { kind: 'bool' })],
          ['displayState', nwGet('NativeWindow', { kind: 'string' })],
          ['alwaysInFront', nwGet('NativeWindow', { kind: 'bool' })],
          ['resizable', nwGet('NativeWindow', { kind: 'bool' })],
          ['maximizable', nwGet('NativeWindow', { kind: 'bool' })],
          ['minimizable', nwGet('NativeWindow', { kind: 'bool' })],
          ['systemChrome', nwGet('NativeWindow', { kind: 'string' })],
          ['type', nwGet('NativeWindow', { kind: 'string' })],
          ['renderMode', nwGet('NativeWindow', { kind: 'string' })],
          ['transparent', nwGet('NativeWindow', { kind: 'bool' })],
          ['owner', nwGet('NativeWindow', { kind: 'object', className: 'NativeWindow' })],
          // menu: AIR hands back the window's NativeMenu. This runtime has no
          // NativeMenu subsystem at all (a registered lingering gap outside the
          // AOT closure), so there is never one to hand back and the declared
          // type is Object rather than inventing a NativeMenu class that answers
          // nothing. Measured on adl 51.4.1 / macOS: a window's menu is null AND
          // assigning one does not take (NativeWindow.supportsMenu is false),
          // so answering null matches AIR exactly. (NativeApplication.menu is a
          // different story -- it is a real 4-item menu there; see emit.ts and
          // TODO.md 遗留待开发 2026-10-23.)
          ['menu', nwGet('NativeWindow', { kind: 'object', className: 'Object' })],
          // minSize/maxSize: AIR's window size limits (Points, clamped --
          // see emit.ts and window_glue.cc sk_window_size_floor). Measured on adl
          // 51.4.1 (temp/nwmac/limits-out.txt): macOS starts at (78,32) and
          // (107374182,107374182); `minSize = (0,0)` reads back (2,32), the OS's
          // minimum content size; `maxSize = (0,0)` reads back the current minSize;
          // each read returns a FRESH Point (identity is never preserved).
          ['minSize', nwGet('NativeWindow', { kind: 'object', className: 'Point' })],
          ['maxSize', nwGet('NativeWindow', { kind: 'object', className: 'Point' })],
        ]),
        // systemMinSize/systemMaxSize are STATIC getters in AIR, not instance
        // properties (measured on adl 51.4.1: `NativeWindow.systemMinSize` answers
        // (2,2), while `w.systemMinSize` is both an mxmlc error -- "possibly
        // undefined" -- and a runtime #1069, and assigning either one is a compile
        // error because both are read-only). Their values describe the OS, not the
        // window: (2,2) here against the (2,32) floor a minSize write is clamped to,
        // because that floor is about the CONTENT area (see sk_window_size_floor).
        staticGetters: new Map<string, MethodInfo>([
          ['systemMinSize', nwGetStatic('NativeWindow', { kind: 'object', className: 'Point' })],
          ['systemMaxSize', nwGetStatic('NativeWindow', { kind: 'object', className: 'Point' })],
        ]),
        setters: new Map<string, MethodInfo>([
          // x/y/width/height write straight through to bounds (measured: setting
          // x=100 moved bounds.x to 100 and left y/width/height alone).
          ['bounds', nwSet('NativeWindow', 'Rectangle')],
          ['x', nwSet('NativeWindow', 'Number')],
          ['y', nwSet('NativeWindow', 'Number')],
          ['width', nwSet('NativeWindow', 'Number')],
          ['height', nwSet('NativeWindow', 'Number')],
          ['title', nwSet('NativeWindow', 'String')],
          ['visible', nwSet('NativeWindow', 'Boolean')],
          ['displayState', nwSet('NativeWindow', 'String')],
          ['alwaysInFront', nwSet('NativeWindow', 'Boolean')],
          ['minSize', nwSet('NativeWindow', 'Point')],
          ['maxSize', nwSet('NativeWindow', 'Point')],
        ]),
        constructor: { params: [{ name: 'options', type: 'NativeWindowInitOptions', defaultValue: null, isRest: false }] },
        // AIR: flash.display.NativeWindow extends EventDispatcher (it dispatches
        // Event.CLOSE / ACTIVATE / DEACTIVATE). This is not cosmetic: the
        // superclass fixes the STRUCT layout. With Object as the super, the
        // generated struct was { vtable; int _win; } and EventDispatcher's
        // listeners/parent fields were absent — so dispatchEvent() read the
        // pointer at offset 8 (which was really `_win`, an int) as a listener
        // table and read `parent` at offset 16, past the end of the 16-byte
        // allocation. Closing a NativeWindow therefore crashed with SIGSEGV.
        superClass: 'EventDispatcher',
        isFinal: false,
        implements: [],
        isDynamic: false,
      });
    }

    // Sprite is a drawable container. Its Graphics is stored PRIVATE and handed
    // out by the public `graphics` getter, which creates it on first use: AIR
    // semantics (never null) at the cost of one NULL pointer per untouched
    // container (a Starling-scale tree allocates thousands of Sprites). Letting
    // the accessor be a getter instead of a slot also keeps `s.graphics` working
    // through the inherited member lookup, and Shape keeps its eager field.
    const spMethod = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'Sprite', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    this.classMap.set('Sprite', {
      fields: new Map([
        ['_graphics', { type: { kind: 'object', className: 'Graphics' }, init: null, visibility: 'private', owner: 'Sprite', isStatic: false, isConst: false }],
      ]),
      // hitTestPoint lives on DisplayObject (AIR's owner); Sprite keeps only the
      // lazy `graphics` accessor of its own.
      methods: new Map([
        // startDrag(lockCenter = false, bounds = null) / stopDrag(): the pointer
        // drag. Implemented for real in the mouse runtime (emit.ts, as_drag_follow):
        // the object's x/y follow the pointer in its PARENT's space until stopDrag()
        // -- a mouseUp does not end it, matching AIR. bounds clamps the object's box
        // inside the rectangle; the app's scrollbar thumbs are the main user.
        ['startDrag', spMethod({ kind: 'void' }, [
          { name: 'lockCenter', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
          { name: 'bounds', type: 'Rectangle', defaultValue: { kind: 'Null' }, isRest: false },
        ])],
        ['stopDrag', spMethod({ kind: 'void' }, [])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['graphics', { returnType: { kind: 'object', className: 'Graphics' }, params: [], owner: 'Sprite', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'DisplayObjectContainer',
      isFinal: false,
      implements: [],
    });
    // flash.display additions (stage 62): MovieClip / SimpleButton / Loader / LoaderInfo.
    //
    // MovieClip: a frame timeline. currentFrame/totalFrames are the timeline
    // position/length; play/stop/gotoAndPlay/gotoAndStop drive an internal
    // `playing` flag. Playing clips are advanced one frame per frame tick by the
    // runtime's as_mc_* pool (see runtime.ts), wrapping currentFrame back to 1
    // when it passes totalFrames. There is no symbol-timeline system in this
    // subset, so `totalFrames` is writable (default 1) to let examples model a
    // multi-frame clip — a documented deviation from AIR's read-only totalFrames.
    const mcf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'MovieClip', isStatic: false, isConst: false });
    const mcm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'MovieClip', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    const mcg = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'MovieClip', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    const mcs = (pt: ASType): MethodInfo => ({ returnType: { kind: 'void' }, params: [{ name: 'value', type: pt, defaultValue: null, isRest: false }], owner: 'MovieClip', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true });
    this.classMap.set('MovieClip', {
      fields: new Map([
        ['currentFrame', mcf({ kind: 'int' })],
        ['totalFrames', mcf({ kind: 'int' })],
        // Private: AIR's MovieClip exposes `isPlaying`, not `playing` (measured on
        // adl 51.4.1, temp/tlprobe), so the flag must not be a readable field.
        ['_playing', { type: { kind: 'bool' }, init: null, visibility: 'private', owner: 'MovieClip', isStatic: false, isConst: false }],
        // The baked SWC timeline this clip runs, as a character id: 0 = none (a
        // hand-made `new MovieClip()`, which keeps the frameless behaviour). It is
        // an int, not a function pointer, because every timeline entry point is an
        // emitted `as_swc_tl_*(int charId, ...)` switch over the baked characters.
        // Declared on DisplayObject (see there): a baked child of any kind must be
        // able to answer "which character am I".
      ]),
      methods: new Map([
        ['play', mcm({ kind: 'void' }, [])],
        ['stop', mcm({ kind: 'void' }, [])],
        // AIR's signatures take `frame:Object` because a FrameLabel name is just as
        // valid as a frame number: `gotoAndStop("_over")` is the whole point of the
        // rollover skins in this library (measured, temp/tlprobe).
        ['gotoAndPlay', mcm({ kind: 'void' }, [{ name: 'frame', type: 'any', defaultValue: null, isRest: false }])],
        ['gotoAndStop', mcm({ kind: 'void' }, [{ name: 'frame', type: 'any', defaultValue: null, isRest: false }])],
        ['nextFrame', mcm({ kind: 'void' }, [])],
        ['prevFrame', mcm({ kind: 'void' }, [])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['currentFrame', mcg({ kind: 'int' })],
        ['totalFrames', mcg({ kind: 'int' })],
        ['isPlaying', mcg({ kind: 'bool' })],
        ['currentLabel', mcg({ kind: 'string' })],
        ['currentFrameLabel', mcg({ kind: 'string' })],
        ['currentLabels', mcg({ kind: 'array' })],
      ]),
      setters: new Map([
        ['totalFrames', mcs('int')],
      ]),
      constructor: { params: [] },
      superClass: 'Sprite',
      isDynamic: true,
      isFinal: false,
      implements: [],
    });
    // FrameLabel: the `name`/`frame` pair AIR hands back from
    // `MovieClip.currentLabels` (measured, temp/tlprobe: `currentLabels[i].name` /
    // `.frame`). AIR does not expose a public constructor for it, but the class is
    // created on demand by the getter, so a plain two-field class is enough.
    this.classMap.set('FrameLabel', {
      fields: new Map([
        ['name', { type: { kind: 'string' }, init: null, visibility: 'public', owner: 'FrameLabel', isStatic: false, isConst: false }],
        ['frame', { type: { kind: 'int' }, init: null, visibility: 'public', owner: 'FrameLabel', isStatic: false, isConst: false }],
      ]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [{ name: 'name', type: 'String', defaultValue: null, isRest: false }, { name: 'frame', type: 'int', defaultValue: null, isRest: false }] },
      superClass: 'Object',
      isDynamic: false,
      isFinal: false,
      implements: [],
    });
    // SimpleButton: an InteractiveObject whose visual is four DisplayObject state
    // references (upState/overState/downState/hitTestState). Visual state switching
    // on mouse events is deferred; the class models the state bundle and is
    // hit-tested via its own bounds (as_pick_hit treats non-containers as leaves).
    const sbf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'SimpleButton', isStatic: false, isConst: false });
    this.classMap.set('SimpleButton', {
      fields: new Map([
        ['upState', sbf({ kind: 'object', className: 'DisplayObject' })],
        ['overState', sbf({ kind: 'object', className: 'DisplayObject' })],
        ['downState', sbf({ kind: 'object', className: 'DisplayObject' })],
        ['hitTestState', sbf({ kind: 'object', className: 'DisplayObject' })],
        // Last settled state (set in as_render_states); a hover/press flip marks the
        // button render-dirty since its state is read-time computed, not written.
        ['_sbtn_prev', { type: { kind: 'object', className: 'DisplayObject' }, init: null, visibility: 'private', owner: 'SimpleButton', isStatic: false, isConst: false }],
      ]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'upState', type: 'DisplayObject', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'overState', type: 'DisplayObject', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'downState', type: 'DisplayObject', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'hitTestState', type: 'DisplayObject', defaultValue: { kind: 'Null' }, isRest: false },
      ] },
      superClass: 'InteractiveObject',
      isFinal: false,
      implements: [],
    });
    // LoaderInfo: load metadata + event constants. bytesLoaded/bytesTotal/url are
    // plain fields; COMPLETE/INIT/OPEN/UNLOAD mirror Event, PROGRESS/IO_ERROR mirror
    // ProgressEvent/IOErrorEvent (same string values).
    const lif = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'LoaderInfo', isStatic: false, isConst: false });
    const lig = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'LoaderInfo', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    const lic = (owner: string, value: string): FieldInfo => ({ type: { kind: 'string' }, init: { kind: 'Str', value }, visibility: 'public', owner, isStatic: true, isConst: true });
    this.classMap.set('LoaderInfo', {
      fields: new Map([
        ['bytesLoaded', lif({ kind: 'uint' })],
        ['bytesTotal', lif({ kind: 'uint' })],
        ['url', lif({ kind: 'string' })],
        // Back-reference to the owning Loader (AS3 LoaderInfo.loader). Set by
        // Loader_ctor; NULL when the LoaderInfo is constructed standalone. Stored
        // as a field (not a getter) so e.currentTarget.loader's dynamic access
        // (as_dyn_get) finds it in the props reflection table.
        ['loader', lif({ kind: 'object', className: 'Loader' })],
      ]),
      methods: new Map(),
      staticFields: new Map([
        ['COMPLETE', lic('LoaderInfo', 'complete')],
        ['INIT', lic('LoaderInfo', 'init')],
        ['OPEN', lic('LoaderInfo', 'open')],
        ['UNLOAD', lic('LoaderInfo', 'unload')],
        ['PROGRESS', lic('LoaderInfo', 'progress')],
        ['IO_ERROR', lic('LoaderInfo', 'ioError')],
      ]),
      staticMethods: new Map(),
      getters: new Map([
        // AS3 LoaderInfo.content returns the loaded content (a DisplayObject — for
        // image loads, a Bitmap). The content is stored on the owning Loader and
        // reached via the back-reference set in Loader_ctor.
        ['content', lig({ kind: 'object', className: 'DisplayObject' })],
      ]),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'EventDispatcher',
      isFinal: false,
      implements: [],
    });
    // Loader: a DisplayObjectContainer that holds loaded content. load(url) /
    // loadBytes(bytes) submit an async decode job (阶段八十九·四十五); it builds a
    // LoaderInfo, records the URL, and returns with content == NULL. INIT then
    // COMPLETE arrive from the job's finish thunk with the content already
    // published (阶段三百二十一, measured on adl 51.4.1: a listener reading
    // loader.content during INIT gets the Bitmap).
    const ldf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'Loader', isStatic: false, isConst: false });
    const ldg = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'Loader', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    this.classMap.set('Loader', {
      fields: new Map([
        ['content', ldf({ kind: 'object', className: 'DisplayObject' })],
        ['contentLoaderInfo', ldf({ kind: 'object', className: 'LoaderInfo' })],
      ]),
      methods: new Map([
        ['load', { returnType: { kind: 'void' }, params: [{ name: 'request', type: 'URLRequest', defaultValue: null, isRest: false }], owner: 'Loader', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        ['loadBytes', { returnType: { kind: 'void' }, params: [{ name: 'bytes', type: 'ByteArray', defaultValue: null, isRest: false }, { name: 'context', type: 'LoaderContext', defaultValue: { kind: 'Null' }, isRest: false }], owner: 'Loader', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        ['unload', { returnType: { kind: 'void' }, params: [], owner: 'Loader', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        // unloadAndStop(gc:Boolean = true): 'unload AND stop' -- drops the content
        // and everything the loaded clip was running. Our content is a baked
        // display object with no timeline playback of its own, so dropping the
        // child is the whole observable effect (see the body in emit.ts).
        ['unloadAndStop', { returnType: { kind: 'void' }, params: [{ name: 'gc', type: 'Boolean', defaultValue: { kind: 'Bool', value: true }, isRest: false }], owner: 'Loader', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['content', ldg({ kind: 'object', className: 'DisplayObject' })],
        ['contentLoaderInfo', ldg({ kind: 'object', className: 'LoaderInfo' })],
      ]),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'DisplayObjectContainer',
      isFinal: false,
      implements: [],
    });
    // flash.media (阶段九十六): Sound / SoundChannel / SoundTransform /
    // SoundMixer / SoundLoaderContext / ID3Info / AudioPlaybackMode.
    // Stage 93 left five compiling stubs (play() returned a silent channel); this
    // is the real surface backed by vendor/audio_glue.c through the as_audio_*
    // seam. AIR 51.4.1 measurements are in docs/zh-cn/audio.md §13; the numbers
    // quoted below are from temp/audioprobe (adl1/2/3.txt).
    //
    // Storage shape, measured rather than guessed:
    //   * SoundTransform stores the four channel gains and derives `pan` from
    //     them: pan = 1 - leftToLeft*leftToLeft when both cross terms are 0,
    //     else 0 (setting any gain directly drops the pan shorthand). That is
    //     why AIR reports `new SoundTransform(0.5, 0.25).pan` as
    //     0.2500000000000001 and not 0.25 -- the drift is the derivation.
    //   * A SoundChannel's transform holds the gains the MIXER uses, which AIR
    //     quantizes to 2 decimals (play(0,0,new SoundTransform(1,0.6)) reads
    //     back leftToLeft = 0.63, not 0.6324555320336759).
    //   * soundTransform getters return a fresh object each call (measured:
    //     `c.soundTransform == c.soundTransform` is false).
    const stGain = (owner: string, name: string): [string, FieldInfo] => [name, { type: { kind: 'number' }, init: null, visibility: 'private', owner, isStatic: false, isConst: false }];
    const stG = (ret: CType, name: string): [string, MethodInfo] => [name, { returnType: ret, params: [], owner: 'SoundTransform', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }];
    const stS = (name: string, pt: ASType): [string, MethodInfo] => [name, { returnType: { kind: 'void' }, params: [{ name: 'value', type: pt, defaultValue: null, isRest: false }], owner: 'SoundTransform', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }];
    const numT: CType = { kind: 'number' };
    this.classMap.set('SoundTransform', {
      fields: new Map([
        stGain('SoundTransform', '_st_volume'),
        stGain('SoundTransform', '_st_ltl'),
        stGain('SoundTransform', '_st_ltr'),
        stGain('SoundTransform', '_st_rtl'),
        stGain('SoundTransform', '_st_rtr'),
      ]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        stG(numT, 'volume'), stG(numT, 'pan'), stG(numT, 'leftToLeft'),
        stG(numT, 'leftToRight'), stG(numT, 'rightToLeft'), stG(numT, 'rightToRight'),
      ]),
      setters: new Map([
        stS('volume', 'Number'), stS('pan', 'Number'), stS('leftToLeft', 'Number'),
        stS('leftToRight', 'Number'), stS('rightToLeft', 'Number'), stS('rightToRight', 'Number'),
      ]),
      constructor: { params: [
        { name: 'volume', type: 'Number', defaultValue: { kind: 'Num', value: 1, isInt: false }, isRest: false },
        { name: 'pan', type: 'Number', defaultValue: { kind: 'Num', value: 0, isInt: false }, isRest: false },
      ] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    const sndm = (ret: CType, params: Param[] = []): MethodInfo => ({ returnType: ret, params, owner: 'Sound', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    const sndF = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'private', owner: 'Sound', isStatic: false, isConst: false });
    const sndG = (name: string, ret: CType): [string, MethodInfo] => [name, { returnType: ret, params: [], owner: 'Sound', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }];
    this.classMap.set('Sound', {
      fields: new Map<string, FieldInfo>([
        ['_snd_buf', sndF({ kind: 'int' })],      // backend buffer id, -1 = no data
        ['_snd_bytesTotal', sndF({ kind: 'uint' })],
        ['_snd_bytesLoaded', sndF({ kind: 'uint' })],
        ['_snd_url', sndF({ kind: 'string' })],
        // The URL the caller asked for, kept only to fill _snd_url for a local
        // read (an HTTP transfer records its own final/redirected URL). Measured:
        // adl's url is "the final, absolute URL" and becomes non-null with the
        // open event.
        ['_snd_requrl', sndF({ kind: 'string' })],
        ['_snd_id3', sndF({ kind: 'object', className: 'ID3Info' })],
        ['_snd_buffering', sndF({ kind: 'bool' })],
        ['_snd_inaccessible', sndF({ kind: 'bool' })],
        // extract()'s cursor: its default startPosition=-1 means "continue where
        // the last extract() stopped" (language reference), so the Sound carries
        // the position. Counted in samples, like length/startPosition.
        ['_snd_xpos', sndF({ kind: 'int' })],
        // How many bytes of a still-arriving HTTP body have been handed to the
        // progressive decoder (see Sound__feed). The job keeps the whole response,
        // so this offset is what stops each frame from re-feeding it.
        ['_snd_fed', sndF({ kind: 'uint' })],
        // Dynamic playback (SampleDataEvent): the ONE ByteArray every event of this
        // Sound carries as `data`. AIR reuses the same instance for the whole stream
        // (measured), so it is created lazily on the first event and kept here.
        ['_snd_dynba', sndF({ kind: 'object', className: 'ByteArray' })],
      ]),
      methods: new Map([
        ['play', sndm({ kind: 'object', className: 'SoundChannel' }, [
          { name: 'startTime', type: 'Number', defaultValue: { kind: 'Num', value: 0, isInt: false }, isRest: false },
          { name: 'loops', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
          { name: 'sndTransform', type: 'SoundTransform', defaultValue: { kind: 'Null' }, isRest: false },
        ])],
        ['close', sndm({ kind: 'void' })],
        ['load', sndm({ kind: 'void' }, [
          { name: 'stream', type: 'URLRequest', defaultValue: null, isRest: false },
          { name: 'context', type: 'SoundLoaderContext', defaultValue: { kind: 'Null' }, isRest: false },
        ])],
        ['loadCompressedDataFromByteArray', sndm({ kind: 'void' }, [
          { name: 'bytes', type: 'ByteArray', defaultValue: null, isRest: false },
          { name: 'length', type: 'uint', defaultValue: null, isRest: false },
        ])],
        ['loadPCMFromByteArray', sndm({ kind: 'void' }, [
          { name: 'bytes', type: 'ByteArray', defaultValue: null, isRest: false },
          { name: 'samples', type: 'uint', defaultValue: null, isRest: false },
          { name: 'format', type: 'String', defaultValue: { kind: 'Str', value: 'float' }, isRest: false },
          { name: 'stereo', type: 'Boolean', defaultValue: { kind: 'Bool', value: true }, isRest: false },
          { name: 'sampleRate', type: 'Number', defaultValue: { kind: 'Num', value: 44100, isInt: false }, isRest: false },
        ])],
        ['extract', sndm(numT, [
          { name: 'target', type: 'ByteArray', defaultValue: null, isRest: false },
          { name: 'length', type: 'Number', defaultValue: null, isRest: false },
          { name: 'startPosition', type: 'Number', defaultValue: { kind: 'Num', value: -1, isInt: false }, isRest: false },
        ])],
        // 增强（非 AIR，opt-in）：按给定采样率重采样抽取；length / startPosition
        // 以该采样率的帧计，startPosition < 0 表示从头（不共用 extract 的游标）。
        ['extractAtRate', sndm(numT, [
          { name: 'target', type: 'ByteArray', defaultValue: null, isRest: false },
          { name: 'length', type: 'Number', defaultValue: null, isRest: false },
          { name: 'startPosition', type: 'Number', defaultValue: { kind: 'Num', value: 0, isInt: false }, isRest: false },
          { name: 'sampleRate', type: 'Number', defaultValue: null, isRest: false },
        ])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map<string, MethodInfo>([
        sndG('length', numT),
        ['isBuffering', { returnType: { kind: 'bool' }, params: [], owner: 'Sound', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['bytesTotal', { returnType: { kind: 'uint' }, params: [], owner: 'Sound', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['bytesLoaded', { returnType: { kind: 'uint' }, params: [], owner: 'Sound', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        sndG('url', { kind: 'string' }),
        sndG('id3', { kind: 'object', className: 'ID3Info' }),
        ['isURLInaccessible', { returnType: { kind: 'bool' }, params: [], owner: 'Sound', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      setters: new Map(),
      constructor: { params: [
        // AIR's Sound(stream, context) constructor LOADS the stream when one is
        // given ("If you pass a valid URLRequest object to the Sound constructor,
        // the constructor automatically calls the load() function"); measured on
        // adl: new Sound(new URLRequest(badPath)) dispatches ioError by itself.
        { name: 'stream', type: 'URLRequest', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'context', type: 'SoundLoaderContext', defaultValue: { kind: 'Null' }, isRest: false },
      ] },
      superClass: 'EventDispatcher',
      isFinal: false,
      implements: [],
    });
    const sctm = (ret: CType, params: Param[] = []): MethodInfo => ({ returnType: ret, params, owner: 'SoundChannel', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    const schF = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'private', owner: 'SoundChannel', isStatic: false, isConst: false });
    this.classMap.set('SoundChannel', {
      fields: new Map<string, FieldInfo>([
        // Backend voice id; -1 once the channel has stopped, is finished, or was
        // replaced by SoundMixer.stopAll(). The five gains are what AIR's mixer
        // holds (quantized to 2 decimals), not the SoundTransform object passed
        // to play(): the getter rebuilds a fresh object from them.
        ['_ch_voice', schF({ kind: 'int' })],
        ['_ch_pos', schF({ kind: 'number' })],
        ['_ch_vol', schF({ kind: 'number' })],
        ['_ch_ltl', schF({ kind: 'number' })],
        ['_ch_ltr', schF({ kind: 'number' })],
        ['_ch_rtl', schF({ kind: 'number' })],
        ['_ch_rtr', schF({ kind: 'number' })],
        // Dynamic playback (SampleDataEvent). _ch_dynbuf is the live backend buffer
        // id, or -1 for a channel that plays a loaded sound -- which is what tells
        // the two apart everywhere else (position, stop, soundComplete).
        ['_ch_dynbuf', schF({ kind: 'int' })],
        ['_ch_snd', schF({ kind: 'object', className: 'Sound' })],
        ['_ch_dynbase', schF({ kind: 'number' })],
        // Frames offered to the app so far (the SampleDataEvent.position stream),
        // and the frames a startTime offset still has to skip out of the blocks it
        // feeds. _ch_dynskip0 is the original offset, which the reported position
        // adds back once the skip has begun.
        ['_ch_dynpos', schF({ kind: 'number' })],
        ['_ch_dynskip', schF({ kind: 'number' })],
        ['_ch_dynskip0', schF({ kind: 'number' })],
        // Events dispatched, and the size of the last block the app fed: the pump
        // keeps one such block of headroom queued, which is AIR's cadence.
        ['_ch_dynev', schF({ kind: 'int' })],
        ['_ch_dynlast', schF({ kind: 'number' })],
        ['_ch_dyndead', schF({ kind: 'int' })],
      ]),
      methods: new Map([
        ['stop', sctm({ kind: 'void' })],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map<string, MethodInfo>([
        ['position', { returnType: numT, params: [], owner: 'SoundChannel', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['leftPeak', { returnType: numT, params: [], owner: 'SoundChannel', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['rightPeak', { returnType: numT, params: [], owner: 'SoundChannel', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['soundTransform', { returnType: { kind: 'object', className: 'SoundTransform' }, params: [], owner: 'SoundChannel', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      setters: new Map<string, MethodInfo>([
        ['soundTransform', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'SoundTransform', defaultValue: null, isRest: false }], owner: 'SoundChannel', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
      ]),
      constructor: { params: [] },
      superClass: 'EventDispatcher',
      isFinal: false,
      implements: [],
    });
    // SoundMixer: all-static facade over the process-wide mixer. bufferTime and
    // audioPlaybackMode are plain writable statics (AIR defaults 5 and "media",
    // measured); the transform is the same derived-gain shape as a channel's.
    const smG = (name: string, ret: CType): [string, MethodInfo] => [name, { returnType: ret, params: [], owner: 'SoundMixer', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false }];
    this.classMap.set('SoundMixer', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map<string, FieldInfo>([
        ['bufferTime', { type: { kind: 'int' }, init: { kind: 'Num', value: 5, isInt: true }, visibility: 'public', owner: 'SoundMixer', isStatic: true, isConst: false }],
        ['audioPlaybackMode', { type: { kind: 'string' }, init: { kind: 'Str', value: 'media' }, visibility: 'public', owner: 'SoundMixer', isStatic: true, isConst: false }],
        ['_mix_vol', { type: numT, init: { kind: 'Num', value: 1, isInt: false }, visibility: 'private', owner: 'SoundMixer', isStatic: true, isConst: false }],
        ['_mix_ltl', { type: numT, init: { kind: 'Num', value: 1, isInt: false }, visibility: 'private', owner: 'SoundMixer', isStatic: true, isConst: false }],
        ['_mix_ltr', { type: numT, init: { kind: 'Num', value: 0, isInt: false }, visibility: 'private', owner: 'SoundMixer', isStatic: true, isConst: false }],
        ['_mix_rtl', { type: numT, init: { kind: 'Num', value: 0, isInt: false }, visibility: 'private', owner: 'SoundMixer', isStatic: true, isConst: false }],
        ['_mix_rtr', { type: numT, init: { kind: 'Num', value: 1, isInt: false }, visibility: 'private', owner: 'SoundMixer', isStatic: true, isConst: false }],
      ]),
      staticMethods: new Map([
        ['stopAll', { returnType: { kind: 'void' }, params: [], owner: 'SoundMixer', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: false }],
        ['computeSpectrum', { returnType: { kind: 'void' }, params: [
          { name: 'outputArray', type: 'ByteArray', defaultValue: null, isRest: false },
          { name: 'FFTMode', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
          { name: 'stretchFactor', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
        ], owner: 'SoundMixer', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: false }],
        ['areSoundsInaccessible', { returnType: { kind: 'bool' }, params: [], owner: 'SoundMixer', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      getters: new Map(),
      setters: new Map(),
      staticGetters: new Map<string, MethodInfo>([
        smG('soundTransform', { kind: 'object', className: 'SoundTransform' }),
      ]),
      staticSetters: new Map<string, MethodInfo>([
        ['soundTransform', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'SoundTransform', defaultValue: null, isRest: false }], owner: 'SoundMixer', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: true }],
      ]),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    this.classMap.set('SoundLoaderContext', {
      fields: new Map<string, FieldInfo>([
        ['bufferTime', { type: numT, init: null, visibility: 'public', owner: 'SoundLoaderContext', isStatic: false, isConst: false }],
        ['checkPolicyFile', { type: { kind: 'bool' }, init: null, visibility: 'public', owner: 'SoundLoaderContext', isStatic: false, isConst: false }],
      ]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'bufferTime', type: 'Number', defaultValue: { kind: 'Num', value: 1000, isInt: false }, isRest: false },
        { name: 'checkPolicyFile', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
      ] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    // ID3Info: AIR always exposes an object (Sound.id3 is never null, measured)
    // whose fields stay null until an ID3v2 tag is present.
    const id3f = (): FieldInfo => ({ type: { kind: 'string' }, init: null, visibility: 'public', owner: 'ID3Info', isStatic: false, isConst: false });
    this.classMap.set('ID3Info', {
      fields: new Map<string, FieldInfo>([
        ['songName', id3f()], ['artist', id3f()], ['album', id3f()], ['genre', id3f()],
        ['track', id3f()], ['year', id3f()], ['comment', id3f()],
      ]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    // AudioPlaybackMode: the two String constants AIR exposes for
    // SoundMixer.audioPlaybackMode (the class itself is only a holder).
    this.classMap.set('AudioPlaybackMode', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map<string, FieldInfo>([
        ['MEDIA', stMatch('AudioPlaybackMode', 'media')],
        ['VOICE', stMatch('AudioPlaybackMode', 'voice')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    function stMatch(owner: string, value: string): FieldInfo {
      return { type: { kind: 'string' }, init: { kind: 'Str', value }, visibility: 'public', owner, isStatic: true, isConst: true };
    }
    // flash.media.Camera: B2 (stage 426) makes the device face real -- names /
    // isSupported / getCamera are hand-written overrides over the DirectShow
    // as_cam_scan seam (src/runtime.ts); getCamera(name) matches by device name or
    // index-as-string (null -> first device, out-of-range/bad -> null) and populates
    // _name/_index. Capture itself still goes through the app's ANE -- this stage is
    // enumeration only, no video stream. Starling's Texture.fromCamera /
    // ConcreteTexture.attachCamera reference Camera as a type.
    this.classMap.set('Camera', {
      fields: new Map([
        ['camName', { type: { kind: 'string' }, init: null, visibility: 'private', owner: 'Camera', isStatic: false, isConst: false }],
        ['camIdx', { type: { kind: 'int' }, init: null, visibility: 'private', owner: 'Camera', isStatic: false, isConst: false }],
      ]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map([
        ['getCamera', { returnType: { kind: 'object', className: 'Camera' }, params: [{ name: 'name', type: 'String', defaultValue: { kind: 'Null' }, isRest: false }], owner: 'Camera', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      getters: new Map([
        // flash.media.Camera.name (read-only String) -- the device's friendly name,
        // populated by getCamera from the DirectShow inventory (_name backing field).
        ['name', { returnType: { kind: 'string' }, params: [], owner: 'Camera', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        // flash.media.Camera.index (read-only int) -- the device's position in names.
        ['index', { returnType: { kind: 'int' }, params: [], owner: 'Camera', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      setters: new Map(),
      staticGetters: new Map([
        // Camera.names: an Array of the available camera names (CamMic.as:21 reads
        // it straight into a picker). Empty, not NULL, so a for-each is well-defined.
        ['names', { returnType: { kind: 'array' }, params: [], owner: 'Camera', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false }],
        // Camera.isSupported: whether any camera device exists (names.length > 0).
        ['isSupported', { returnType: { kind: 'bool' }, params: [], owner: 'Camera', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      constructor: { params: [] },
      superClass: 'EventDispatcher',
      isFinal: false,
      implements: [],
    });
    // flash.system (stage 93): LoaderContext / ImageDecodingPolicy. Starling
    // passes a LoaderContext to Loader.loadBytes to request on-load decoding;
    // these are modeled as a plain value bundle + string constants (no actual
    // policy engine — the demo only reads/writes the fields).
    const lcf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'LoaderContext', isStatic: false, isConst: false });
    this.classMap.set('LoaderContext', {
      fields: new Map([
        ['checkPolicyFile', lcf({ kind: 'bool' })],
        ['imageDecodingPolicy', lcf({ kind: 'string' })],
      ]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'checkPolicyFile', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
      ] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    this.classMap.set('ImageDecodingPolicy', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map([
        ['ON_LOAD', { type: { kind: 'string' }, init: { kind: 'Str', value: 'onLoad' }, visibility: 'public', owner: 'ImageDecodingPolicy', isStatic: true, isConst: true }],
        ['ON_DEMAND', { type: { kind: 'string' }, init: { kind: 'Str', value: 'onDemand' }, visibility: 'public', owner: 'ImageDecodingPolicy', isStatic: true, isConst: true }],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    // flash.net / flash.ui (stage 63, extended in stage 89·48): URLRequest /
    // URLLoader / Keyboard / Mouse.
    //
    // URLRequest is "all of the information in a single HTTP request" (AIR). The
    // stage-63 subset declared only url/method/data/contentType and treated
    // method/data/contentType as write-only decorations; stage 89·48 declares the
    // FULL documented property surface so the values are real instance state (and
    // so a later HTTP client has something to read).
    //
    // Defaults are the adl-measured ones: method = "GET", contentType = NULL, and
    // data = NULL. contentType is the trap -- the AS3 reference lists its default
    // as "application/x-www-form-urlencoded", but that string describes what adl
    // sends on the WIRE for a body-carrying request, not what the getter returns
    // (a local capture server, adl 51.3.4: POST with an unset contentType goes out
    // application/x-www-form-urlencoded while `req.contentType` reads NULL; a POST
    // with no body sends no Content-Type at all). requestHeaders = an empty Array
    // (Adobe's own example calls `request.requestHeaders.push(header)` on a fresh
    // object), and the six properties that URLRequestDefaults mirrors are
    // "initialized from the URLRequestDefaults.<name> property" per the official
    // docs (they default to that class's defaults, so the observable result is the
    // AIR one unless the app changes the defaults). data is `any` (boxed as_value).
    const rqf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'URLRequest', isStatic: false, isConst: false });
    const rqm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'URLRequest', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    this.classMap.set('URLRequest', {
      fields: new Map([
        ['url', rqf({ kind: 'string' })],
        ['method', rqf({ kind: 'string' })],
        ['data', rqf({ kind: 'any' })],
        ['contentType', rqf({ kind: 'string' })],
        // AIR-only properties (application security sandbox).
        ['requestHeaders', rqf({ kind: 'array' })],
        ['authenticate', rqf({ kind: 'bool' })],
        ['cacheResponse', rqf({ kind: 'bool' })],
        ['followRedirects', rqf({ kind: 'bool' })],
        ['idleTimeout', rqf({ kind: 'number' })],
        ['manageCookies', rqf({ kind: 'bool' })],
        ['useCache', rqf({ kind: 'bool' })],
        ['userAgent', rqf({ kind: 'string' })],
        // SWZ digest for the Flash Player cache; kept as inert state (this runtime
        // has no signed-file cache and does not implement SWZ loading).
        ['digest', rqf({ kind: 'string' })],
      ]),
      methods: new Map([
        // AIR 3.8. `pattern` is `*` because AIR accepts a String or a RegExp.
        ['useRedirectedURL', rqm({ kind: 'void' }, [
          { name: 'sourceRequest', type: 'URLRequest', defaultValue: null, isRest: false },
          { name: 'wholeURL', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
          { name: 'pattern', type: 'any', defaultValue: { kind: 'Null' }, isRest: false },
          { name: 'replace', type: 'String', defaultValue: { kind: 'Null' }, isRest: false },
        ])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'url', type: 'String', defaultValue: { kind: 'Null' }, isRest: false },
      ] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    // URLLoader: an EventDispatcher that asynchronously reads a local file (the
    // URL treated as a filesystem path) and dispatches COMPLETE (or IO_ERROR on
    // failure). data is the file text; dataFormat defaults to "text". Real async
    // HTTP/Socket loading is deferred (see docs/zh-cn/flash-net.md).
    //
    // Stage 89·48 completes the documented contract around that local read:
    //   * bytesLoaded/bytesTotal exist (0 = "in progress", populated at complete);
    //   * the constructor takes an optional URLRequest and begins the load
    //     immediately when one is given (AIR: "If specified, the load operation
    //     begins immediately");
    //   * dataFormat = VARIABLES decodes the payload into a URLVariables object.
    const ulf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'URLLoader', isStatic: false, isConst: false });
    const ulm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'URLLoader', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    this.classMap.set('URLLoader', {
      fields: new Map([
        ['data', ulf({ kind: 'any' })],
        ['dataFormat', ulf({ kind: 'string' })],
        ['bytesLoaded', ulf({ kind: 'uint' })],
        ['bytesTotal', ulf({ kind: 'uint' })],
      ]),
      methods: new Map([
        ['load', ulm({ kind: 'void' }, [{ name: 'request', type: 'URLRequest', defaultValue: null, isRest: false }])],
        ['close', ulm({ kind: 'void' }, [])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'request', type: 'URLRequest', defaultValue: { kind: 'Null' }, isRest: false },
      ] },
      superClass: 'EventDispatcher',
      isFinal: false,
      implements: [],
    });
    // URLStream: the streaming counterpart of URLLoader (IDataInput read side).
    // `endian`/`objectEncoding` are the interface's read-write properties, kept as
    // plain fields marked `isAccessor` (AIR declares them `get`/`set` pairs; a
    // field is the C model of the same slot — the convention DisplayObject.x
    // uses, and what pass 4 accepts for a built-in accessor).
    // `bytesAvailable`/`connected` are read-only and go through getters (the
    // latter is URLStream's own; `bytesAvailable` is IDataInput's).
    const usf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'URLStream', isStatic: false, isConst: false });
    const usm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'URLStream', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    const usg = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'URLStream', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    const u_byte = (ret: CType): MethodInfo => usm(ret, []);
    const u_len = (name: string): Param => ({ name, type: 'uint', defaultValue: null, isRest: false });
    this.classMap.set('URLStream', {
      fields: new Map([
        ['endian', { ...usf({ kind: 'string' }), isAccessor: true }],
        ['objectEncoding', { ...usf({ kind: 'uint' }), isAccessor: true }],
      ]),
      methods: new Map([
        ['load', usm({ kind: 'void' }, [{ name: 'request', type: 'URLRequest', defaultValue: null, isRest: false }])],
        ['close', usm({ kind: 'void' }, [])],
        ['readBoolean', u_byte({ kind: 'bool' })],
        ['readByte', u_byte({ kind: 'int' })],
        ['readUnsignedByte', u_byte({ kind: 'uint' })],
        ['readShort', u_byte({ kind: 'int' })],
        ['readUnsignedShort', u_byte({ kind: 'uint' })],
        ['readInt', u_byte({ kind: 'int' })],
        ['readUnsignedInt', u_byte({ kind: 'uint' })],
        ['readFloat', u_byte({ kind: 'number' })],
        ['readDouble', u_byte({ kind: 'number' })],
        ['readUTF', u_byte({ kind: 'string' })],
        ['readUTFBytes', usm({ kind: 'string' }, [u_len('length')])],
        ['readMultiByte', usm({ kind: 'string' }, [u_len('length'), { name: 'charSet', type: 'String', defaultValue: null, isRest: false }])],
        ['readObject', usm({ kind: 'any' }, [])],
        ['readBytes', usm({ kind: 'void' }, [
          { name: 'bytes', type: 'ByteArray', defaultValue: null, isRest: false },
          { name: 'offset', type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
          { name: 'length', type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
        ])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['bytesAvailable', usg({ kind: 'uint' })],
        ['connected', usg({ kind: 'bool' })],
      ]),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'EventDispatcher',
      isFinal: false,
      implements: ['IDataInput'],
    });
    // flash.utils.IDataInput / IDataOutput (AIR): the two byte-stream interfaces
    // (measured on the installed SDK: airglobal's catalog declares them as
    // `flash.utils:IDataInput`/`flash.utils:IDataOutput` — NOT flash.net, which is
    // where the paper docs used to list them; mxmlc rejects the flash.net path).
    // ByteArray and Socket implement (URLStream implements IDataInput only — it
    // is read-only). Registered by hand with AIR's FULL member list, so that a
    // user class which restates them — the real-world case being a TLSSocket
    // that `extends Socket implements IDataInput, IDataOutput` — passes the
    // pass-4 conformance check instead of being rejected for members it cannot
    // (and must not) redeclare.
    //
    // Member shapes follow the reference: `bytesAvailable` is read-only, while
    // `endian`/`objectEncoding` are read-write PROPERTIES (not methods) — which
    // is why the implementors keep them as `isAccessor` fields. pass 4 compares
    // NAME and KIND (getter/setter/method), never signatures, so an overload
    // mismatch cannot slip through this table.
    //
    // `readObject`/`writeObject` ARE in the list: ByteArray and URLStream have
    // had the AMF3 pair since stage 94-4, and Socket got one too (see
    // Socket_writeObject/Socket_readObject in emit.ts). Leaving them out would
    // make the interface laxer than AIR (accepting a class that omits them),
    // which is a silent hole; a loud "unsupported" on Socket's read side is the
    // honest alternative.
    {
      const idin = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'IDataInput', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
      const iding = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'IDataInput', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
      const idins = (type: string): MethodInfo => ({ returnType: { kind: 'void' }, params: [{ name: 'value', type, defaultValue: null, isRest: false }], owner: 'IDataInput', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true });
      const baP = (name: string): Param => ({ name, type: 'ByteArray', defaultValue: null, isRest: false });
      const uintP = (name: string): Param => ({ name, type: 'uint', defaultValue: null, isRest: false });
    // uint with AIR's explicit 0 default: IDataInput/IDataOutput declare
    // `readBytes(bytes, offset:uint = 0, length:uint = 0)` (and writeBytes likewise),
    // so a one-argument call is legal and `length == 0` means "to the end" in the
    // implementations. The prototypes for those slots are generated from these
    // registrations, so a missing default here is a hard "missing argument" error
    // at the call site (com.netease.protobuf.WritingBuffer.toNormal calls
    // output.writeBytes(this, begin) through an IDataOutput-typed parameter).
    const uintPdef = (name: string): Param => ({ name, type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false });
      interfaceNames.add('IDataInput');
      this.interfaceMap.set('IDataInput', {
        reflectFqn: 'flash.utils::IDataInput',
        getters: new Map([
          ['bytesAvailable', iding({ kind: 'uint' })],
          ['endian', iding({ kind: 'string' })],
          ['objectEncoding', iding({ kind: 'uint' })],
        ]),
        setters: new Map([
          ['endian', idins('String')],
          ['objectEncoding', idins('uint')],
        ]),
        methods: new Map([
          ['readBoolean', idin({ kind: 'bool' }, [])],
          ['readByte', idin({ kind: 'int' }, [])],
          ['readBytes', idin({ kind: 'void' }, [baP('bytes'), uintPdef('offset'), uintPdef('length')])],
          ['readDouble', idin({ kind: 'number' }, [])],
          ['readFloat', idin({ kind: 'number' }, [])],
          ['readInt', idin({ kind: 'int' }, [])],
          ['readMultiByte', idin({ kind: 'string' }, [uintP('length'), { name: 'charSet', type: 'String', defaultValue: null, isRest: false }])],
          ['readObject', idin({ kind: 'any' }, [])],
          ['readShort', idin({ kind: 'int' }, [])],
          ['readUnsignedByte', idin({ kind: 'uint' }, [])],
          ['readUnsignedInt', idin({ kind: 'uint' }, [])],
          ['readUnsignedShort', idin({ kind: 'uint' }, [])],
          ['readUTF', idin({ kind: 'string' }, [])],
          ['readUTFBytes', idin({ kind: 'string' }, [uintP('length')])],
        ]),
      });
      const idout = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'IDataOutput', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
      const idoutg = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'IDataOutput', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
      const idouts = (type: string): MethodInfo => ({ returnType: { kind: 'void' }, params: [{ name: 'value', type, defaultValue: null, isRest: false }], owner: 'IDataOutput', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true });
      const valP = (type: string): Param => ({ name: 'value', type, defaultValue: null, isRest: false });
      interfaceNames.add('IDataOutput');
      this.interfaceMap.set('IDataOutput', {
        reflectFqn: 'flash.utils::IDataOutput',
        getters: new Map([
          ['endian', idoutg({ kind: 'string' })],
          ['objectEncoding', idoutg({ kind: 'uint' })],
        ]),
        setters: new Map([
          ['endian', idouts('String')],
          ['objectEncoding', idouts('uint')],
        ]),
        methods: new Map([
          ['writeBoolean', idout({ kind: 'void' }, [valP('Boolean')])],
          ['writeByte', idout({ kind: 'void' }, [valP('int')])],
          ['writeBytes', idout({ kind: 'void' }, [baP('bytes'), uintPdef('offset'), uintPdef('length')])],
          ['writeDouble', idout({ kind: 'void' }, [valP('Number')])],
          ['writeFloat', idout({ kind: 'void' }, [valP('Number')])],
          ['writeInt', idout({ kind: 'void' }, [valP('int')])],
          ['writeMultiByte', idout({ kind: 'void' }, [{ name: 'value', type: 'String', defaultValue: null, isRest: false }, { name: 'charSet', type: 'String', defaultValue: null, isRest: false }])],
          ['writeObject', idout({ kind: 'void' }, [{ name: 'object', type: 'any', defaultValue: null, isRest: false }])],
          ['writeShort', idout({ kind: 'void' }, [valP('int')])],
          ['writeUnsignedInt', idout({ kind: 'void' }, [valP('uint')])],
          ['writeUTF', idout({ kind: 'void' }, [valP('String')])],
          ['writeUTFBytes', idout({ kind: 'void' }, [valP('String')])],
        ]),
      });
    }
    // ---- flash.net.Socket / ServerSocket / XMLSocket / SecureSocket (stage 89·54) ----
    //
    // The member list follows the ActionScript 3.0 reference class-for-class.
    // Socket implements IDataInput/IDataOutput, so its typed read side is the
    // same set URLStream exposes and its write side the same set ByteArray
    // exposes — a Socket that could write but not read (or vice versa) would be
    // useless for every documented echo pattern. The one deliberate gap is
    // readObject/writeObject: this subset has no AMF codec (ByteArray lacks the
    // pair too), and inventing one would be a silent semantic lie. See
    // docs/zh-cn/flash-net.md §7.
    //
    // `endian`/`objectEncoding`/`tcpNoDelay`/`timeout` are plain settable
    // properties (that is how the reference declares them), so they stay fields;
    // everything read-only is a getter, matching URIStream and the reference.
    // mef/mec/meBool are declared further down collect() and a `const` arrow is in
    // its temporal dead zone here, so the socket block spells its literals out.
    const skf = (t: CType, owner: string): FieldInfo => ({ type: t, init: null, visibility: 'public', owner, isStatic: false, isConst: false });
    const skc = (owner: string, value: string): FieldInfo => ({ type: { kind: 'string' }, init: { kind: 'Str', value }, visibility: 'public', owner, isStatic: true, isConst: true });
    const skBool = (name: string, def: boolean): Param => ({ name, type: 'Boolean', defaultValue: { kind: 'Bool', value: def }, isRest: false });
    const skm = (owner: string, ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner, visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    const skg = (owner: string, ret: CType): MethodInfo => ({ returnType: ret, params: [], owner, visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    const sk_byte = (owner: string, ret: CType): MethodInfo => skm(owner, ret, []);
    const sk_len = (name: string): Param => ({ name, type: 'uint', defaultValue: null, isRest: false });
    const sk_num = (name: string): Param => ({ name, type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false });
    const sk_readMethods = (owner: string): Map<string, MethodInfo> => new Map([
      ['readBoolean', sk_byte(owner, { kind: 'bool' })],
      ['readByte', sk_byte(owner, { kind: 'int' })],
      ['readUnsignedByte', sk_byte(owner, { kind: 'uint' })],
      ['readShort', sk_byte(owner, { kind: 'int' })],
      ['readUnsignedShort', sk_byte(owner, { kind: 'uint' })],
      ['readInt', sk_byte(owner, { kind: 'int' })],
      ['readUnsignedInt', sk_byte(owner, { kind: 'uint' })],
      ['readFloat', sk_byte(owner, { kind: 'number' })],
      ['readDouble', sk_byte(owner, { kind: 'number' })],
      ['readUTF', sk_byte(owner, { kind: 'string' })],
      ['readUTFBytes', skm(owner, { kind: 'string' }, [sk_len('length')])],
      ['readMultiByte', skm(owner, { kind: 'string' }, [sk_len('length'), { name: 'charSet', type: 'String', defaultValue: null, isRest: false }])],
      ['readBytes', skm(owner, { kind: 'void' }, [
        { name: 'bytes', type: 'ByteArray', defaultValue: null, isRest: false },
        sk_num('offset'),
        sk_num('length'),
      ])],
    ]);
    this.classMap.set('Socket', {
      fields: new Map([
        // IDataInput/IDataOutput declare endian/objectEncoding as read-write
        // accessors; AIR stores them as slots here, marked `isAccessor` so pass 4
        // accepts the field as the accessor pair (DisplayObject.x convention).
        ['endian', { ...skf({ kind: 'string' }, 'Socket'), isAccessor: true }],
        ['objectEncoding', { ...skf({ kind: 'uint' }, 'Socket'), isAccessor: true }],
        ['timeout', skf({ kind: 'int' }, 'Socket')],
        ['tcpNoDelay', skf({ kind: 'bool' }, 'Socket')],
      ]),
      methods: new Map([
        ['connect', skm('Socket', { kind: 'void' }, [
          { name: 'host', type: 'String', defaultValue: null, isRest: false },
          { name: 'port', type: 'int', defaultValue: null, isRest: false },
        ])],
        ['close', skm('Socket', { kind: 'void' }, [])],
        ['flush', skm('Socket', { kind: 'void' }, [])],
        ...sk_readMethods('Socket'),
        ['writeBoolean', skm('Socket', { kind: 'void' }, [{ name: 'value', type: 'Boolean', defaultValue: null, isRest: false }])],
        ['writeByte', skm('Socket', { kind: 'void' }, [{ name: 'value', type: 'int', defaultValue: null, isRest: false }])],
        ['writeShort', skm('Socket', { kind: 'void' }, [{ name: 'value', type: 'int', defaultValue: null, isRest: false }])],
        ['writeInt', skm('Socket', { kind: 'void' }, [{ name: 'value', type: 'int', defaultValue: null, isRest: false }])],
        ['writeUnsignedInt', skm('Socket', { kind: 'void' }, [{ name: 'value', type: 'uint', defaultValue: null, isRest: false }])],
        ['writeFloat', skm('Socket', { kind: 'void' }, [{ name: 'value', type: 'Number', defaultValue: null, isRest: false }])],
        ['writeDouble', skm('Socket', { kind: 'void' }, [{ name: 'value', type: 'Number', defaultValue: null, isRest: false }])],
        ['writeUTF', skm('Socket', { kind: 'void' }, [{ name: 'value', type: 'String', defaultValue: null, isRest: false }])],
        ['writeUTFBytes', skm('Socket', { kind: 'void' }, [{ name: 'value', type: 'String', defaultValue: null, isRest: false }])],
        ['writeMultiByte', skm('Socket', { kind: 'void' }, [
          { name: 'value', type: 'String', defaultValue: null, isRest: false },
          { name: 'charSet', type: 'String', defaultValue: null, isRest: false },
        ])],
        ['writeBytes', skm('Socket', { kind: 'void' }, [
          { name: 'bytes', type: 'ByteArray', defaultValue: null, isRest: false },
          sk_num('offset'),
          sk_num('length'),
        ])],
        // The AMF3 pair IDataInput/IDataOutput declare. writeObject is exact
        // (serialize, then hand the buffer to the socket's write sink).
        // readObject is the one member this subset cannot model: an AMF3 value
        // may span several packets and our socket read side consumes bytes
        // destructively (there is no push-back), so it fails loudly instead of
        // silently mis-parsing a stream — see Socket_readObject in emit.ts.
        ['writeObject', skm('Socket', { kind: 'void' }, [{ name: 'object', type: 'any', defaultValue: null, isRest: false }])],
        ['readObject', skm('Socket', { kind: 'any' }, [])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['bytesAvailable', skg('Socket', { kind: 'uint' })],
        ['bytesPending', skg('Socket', { kind: 'uint' })],
        ['connected', skg('Socket', { kind: 'bool' })],
        ['localAddress', skg('Socket', { kind: 'string' })],
        ['localPort', skg('Socket', { kind: 'int' })],
        ['remoteAddress', skg('Socket', { kind: 'string' })],
        ['remotePort', skg('Socket', { kind: 'int' })],
      ]),
      setters: new Map(),
      // Socket() and Socket(host, port) are both documented, and AIR's ctor with a
      // host connects immediately. The port is required once the host is given.
      // Socket implements both byte-stream interfaces, so its members are the
      // IDataInput/IDataOutput list (see the block above).
      constructor: { params: [
        { name: 'host', type: 'String', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'port', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
      ] },
      superClass: 'EventDispatcher',
      isFinal: false,
      implements: ['IDataInput', 'IDataOutput'],
    });
    // SecureSocket: TLS on top of Socket. The TLS half is not implemented yet,
    // and the class reports that honestly (isSupported = false, connect()
    // dispatches the socket ioError) rather than falling back to a plaintext
    // connection behind the app's back.
    this.classMap.set('SecureSocket', {
      fields: new Map(),
      methods: new Map([
        ['connect', skm('SecureSocket', { kind: 'void' }, [
          { name: 'host', type: 'String', defaultValue: null, isRest: false },
          { name: 'port', type: 'int', defaultValue: null, isRest: false },
        ])],
        ['addBinaryChainBuildingCertificate', skm('SecureSocket', { kind: 'void' }, [
          { name: 'certificate', type: 'ByteArray', defaultValue: null, isRest: false },
          { name: 'trusted', type: 'Boolean', defaultValue: null, isRest: false },
        ])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['serverCertificateStatus', skg('SecureSocket', { kind: 'string' })],
      ]),
      setters: new Map(),
      staticGetters: new Map([
        ['isSupported', { returnType: { kind: 'bool' }, params: [], owner: 'SecureSocket', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      constructor: { params: [] },
      superClass: 'Socket',
      isFinal: false,
      implements: [],
    });
// air.net.WebSocket (AIR 51.0+): the RFC 6455 client. The transport is the
    // vendored static libcurl (curl_ws_*), so an app needs no native extension --
    // see the WebSocket seam in src/runtime.ts and docs/zh-cn/flash-net.md §4.6.
    //
    // The class key is the SANITIZED FQN, not the short name: air.* is not in the
    // flash.* namespace, so resolveType() maps `air.net.WebSocket` to
    // `air_net_WebSocket` both for an explicit `import air.net.WebSocket` and for
    // `import air.net.*` (that path matches on fqn). The emitted C therefore uses
    // air_net_WebSocket_* for every member.
    //
    // The API surface, the constants and the error ids below are measured on adl
    // 51.4.1 (temp/wsapi/out-adl*.txt), not inferred from the documentation:
    // startServer(socket) exists, close(code = 0), connect(url, protocols = null),
    // sendMessage(format, data), protocol (read-write String), closeReason
    // (read-only int, -1 until a peer close frame carries a code).
    const wsM = (ret: CType, params: Param[]): MethodInfo => skm('air_net_WebSocket', ret, params);
    this.classMap.set('air_net_WebSocket', {
      fields: new Map(),
      methods: new Map([
        ['connect', wsM({ kind: 'void' }, [
          { name: 'url', type: 'String', defaultValue: null, isRest: false },
          { name: 'protocols', type: 'Vector.<String>', defaultValue: { kind: 'Null' }, isRest: false },
        ])],
        ['sendMessage', wsM({ kind: 'void' }, [
          { name: 'format', type: 'uint', defaultValue: null, isRest: false },
          { name: 'data', type: 'any', defaultValue: null, isRest: false },
        ])],
        ['close', wsM({ kind: 'void' }, [
          { name: 'code', type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
        ])],
        ['startServer', wsM({ kind: 'void' }, [
          { name: 'socket', type: 'Socket', defaultValue: null, isRest: false },
        ])],
      ]),
      // AS3's format constants are the WIRE opcodes for text/binary/close; ping
      // and pong are 9/10 here but 16/64 inside curl (the seam maps them).
      staticFields: new Map([
        ['fmtTEXT', { type: { kind: 'uint' }, init: { kind: 'Num', value: 1, isInt: true }, visibility: 'public', owner: 'air_net_WebSocket', isStatic: true, isConst: true }],
        ['fmtBINARY', { type: { kind: 'uint' }, init: { kind: 'Num', value: 2, isInt: true }, visibility: 'public', owner: 'air_net_WebSocket', isStatic: true, isConst: true }],
        ['fmtCLOSE', { type: { kind: 'uint' }, init: { kind: 'Num', value: 8, isInt: true }, visibility: 'public', owner: 'air_net_WebSocket', isStatic: true, isConst: true }],
        ['fmtPING', { type: { kind: 'uint' }, init: { kind: 'Num', value: 9, isInt: true }, visibility: 'public', owner: 'air_net_WebSocket', isStatic: true, isConst: true }],
        ['fmtPONG', { type: { kind: 'uint' }, init: { kind: 'Num', value: 10, isInt: true }, visibility: 'public', owner: 'air_net_WebSocket', isStatic: true, isConst: true }],
      ]),
      staticMethods: new Map(),
      getters: new Map([
        ['closeReason', skg('air_net_WebSocket', { kind: 'int' })],
        ['protocol', skg('air_net_WebSocket', { kind: 'string' })],
      ]),
      setters: new Map([
        ['protocol', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'String', defaultValue: null, isRest: false }], owner: 'air_net_WebSocket', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
      ]),
      constructor: { params: [] },
      superClass: 'EventDispatcher',
      isFinal: false,
      implements: [],
      fqn: 'air.net::WebSocket',
    });
    // flash.events.WebSocketEvent (AIR 51): the 'websocketData' payload. data is
    // ALWAYS a ByteArray, even for fmtTEXT, and stringData is its decoded view --
    // null for anything that is not a text message.
    this.classMap.set('WebSocketEvent', {
      fields: new Map([
        ['_format', { type: { kind: 'uint' }, init: null, visibility: 'private', owner: 'WebSocketEvent', isStatic: false, isConst: false }],
        ['_data', { type: { kind: 'object', className: 'ByteArray' }, init: null, visibility: 'private', owner: 'WebSocketEvent', isStatic: false, isConst: false }],
      ]),
      methods: new Map(),
      staticFields: new Map([
        ['DATA', { type: { kind: 'string' }, init: { kind: 'Str', value: 'websocketData' }, visibility: 'public', owner: 'WebSocketEvent', isStatic: true, isConst: true }],
      ]),
      staticMethods: new Map(),
      getters: new Map([
        ['data', { returnType: { kind: 'object', className: 'ByteArray' }, params: [], owner: 'WebSocketEvent', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['format', { returnType: { kind: 'uint' }, params: [], owner: 'WebSocketEvent', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['stringData', { returnType: { kind: 'string' }, params: [], owner: 'WebSocketEvent', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      setters: new Map(),
      // No parameter defaults: the reference requires all three, and adl's
      // constructor declaration carries no optional marker.
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        { name: 'format', type: 'uint', defaultValue: null, isRest: false },
        { name: 'data', type: 'ByteArray', defaultValue: null, isRest: false },
      ] },
      superClass: 'Event',
      isFinal: true,
      implements: [],
      fqn: 'flash.events::WebSocketEvent',
    });
    // XMLSocket: NUL-terminated messages over the same transport. `connected` and
    // `timeout` are its only state; everything else is connect/close/send.
    this.classMap.set('XMLSocket', {
      fields: new Map([
        ['timeout', skf({ kind: 'int' }, 'XMLSocket')],
      ]),
      methods: new Map([
        ['connect', skm('XMLSocket', { kind: 'void' }, [
          { name: 'host', type: 'String', defaultValue: null, isRest: false },
          { name: 'port', type: 'int', defaultValue: null, isRest: false },
        ])],
        ['close', skm('XMLSocket', { kind: 'void' }, [])],
        // `send(object:Object)` in the reference; the runtime accepts a String or
        // an XML value (and stringifies anything else, measured), so the slot is
        // dynamic rather than a String — a String slot would reject an XML
        // argument the reference accepts.
        ['send', skm('XMLSocket', { kind: 'void' }, [{ name: 'object', type: 'any', defaultValue: null, isRest: false }])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['connected', skg('XMLSocket', { kind: 'bool' })],
      ]),
      setters: new Map(),
      constructor: { params: [
        { name: 'host', type: 'String', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'port', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
      ] },
      superClass: 'EventDispatcher',
      isFinal: false,
      implements: [],
    });
    // ServerSocket: the listening side. Its ctor takes nothing, bind() chooses the
    // address, listen() starts accepting; the reference has no accept() method —
    // a connection is delivered as ServerSocketConnectEvent.CONNECT whose `socket`
    // property is the connected Socket.
    this.classMap.set('ServerSocket', {
      fields: new Map(),
      methods: new Map([
        ['bind', skm('ServerSocket', { kind: 'void' }, [
          { name: 'localPort', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
          { name: 'localAddress', type: 'String', defaultValue: { kind: 'Str', value: '0.0.0.0' }, isRest: false },
        ])],
        ['listen', skm('ServerSocket', { kind: 'void' }, [
          { name: 'backlog', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
        ])],
        ['close', skm('ServerSocket', { kind: 'void' }, [])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['bound', skg('ServerSocket', { kind: 'bool' })],
        ['listening', skg('ServerSocket', { kind: 'bool' })],
        ['localAddress', skg('ServerSocket', { kind: 'string' })],
        ['localPort', skg('ServerSocket', { kind: 'int' })],
      ]),
      setters: new Map(),
      staticGetters: new Map([
        ['isSupported', { returnType: { kind: 'bool' }, params: [], owner: 'ServerSocket', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      constructor: { params: [] },
      superClass: 'EventDispatcher',
      isFinal: false,
      implements: [],
    });
    // flash.events.ServerSocketConnectEvent / OutputProgressEvent. Both extend
    // Event; the first carries the accepted Socket, the second the socket's
    // remaining write backlog.
    this.classMap.set('ServerSocketConnectEvent', {
      fields: new Map([
        ['socket', skf({ kind: 'object', className: 'Socket' }, 'ServerSocketConnectEvent')],
      ]),
      methods: new Map(),
      staticFields: new Map([
        ['CONNECT', skc('ServerSocketConnectEvent', 'connect')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        skBool('bubbles', false),
        skBool('cancelable', false),
        { name: 'socket', type: 'Socket', defaultValue: { kind: 'Null' }, isRest: false },
      ] },
      superClass: 'Event',
      isFinal: false,
      implements: [],
    });
    this.classMap.set('OutputProgressEvent', {
      fields: new Map([
        ['bytesPending', skf({ kind: 'number' }, 'OutputProgressEvent')],
        ['bytesTotal', skf({ kind: 'number' }, 'OutputProgressEvent')],
      ]),
      methods: new Map(),
      staticFields: new Map([
        ['OUTPUT_PROGRESS', skc('OutputProgressEvent', 'outputProgress')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        skBool('bubbles', false),
        skBool('cancelable', false),
        { name: 'bytesPending', type: 'Number', defaultValue: { kind: 'Num', value: 0 }, isRest: false },
        { name: 'bytesTotal', type: 'Number', defaultValue: { kind: 'Num', value: 0 }, isRest: false },
      ] },
      superClass: 'Event',
      isFinal: false,
      implements: [],
    });
    // URLRequestMethod: the six documented HTTP method constants (final class,
    // pure String holders). Without it there was no way to spell "POST" besides a
    // raw string literal — the single most misleading gap for the old dead
    // URLRequest.method field. Built inline rather than via the `constClass`
    // helper below: that helper is declared later in collect() and a `const`
    // arrow function is in its temporal dead zone here.
    const urmsf = new Map<string, FieldInfo>();
    for (const m of ['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS']) {
      urmsf.set(m, { type: { kind: 'string' }, init: { kind: 'Str', value: m }, visibility: 'public', owner: 'URLRequestMethod', isStatic: true, isConst: true });
    }
    this.classMap.set('URLRequestMethod', {
      fields: new Map(), methods: new Map(), staticFields: urmsf, staticMethods: new Map(),
      getters: new Map(), setters: new Map(), constructor: { params: [] },
      superClass: 'Object', isFinal: false, implements: [],
    });
    // URLRequestHeader: one name/value HTTP request header (AIR: `public var`
    // fields, constructor defaults to ""/""). AIR's restricted-header list and the
    // cumulative length limit only apply OUTSIDE the application security sandbox,
    // which this desktop runtime is equivalent to, so no runtime check is made and
    // arbitrary headers are accepted (see docs/zh-cn/flash-net.md section 4.4).
    const urhf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'URLRequestHeader', isStatic: false, isConst: false });
    this.classMap.set('URLRequestHeader', {
      fields: new Map([
        ['name', urhf({ kind: 'string' })],
        ['value', urhf({ kind: 'string' })],
      ]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'name', type: 'String', defaultValue: { kind: 'Str', value: '' }, isRest: false },
        { name: 'value', type: 'String', defaultValue: { kind: 'Str', value: '' }, isRest: false },
      ] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    // URLRequestDefaults: static defaults for URLRequest properties (AIR 1.0).
    // Modeled as static getters/setters backed by C globals (the SharedObject
    // `defaultObjectEncoding` pattern) rather than static fields: a declared
    // static field with a literal initializer would be emitted as a plain C
    // initializer carrying the value, but its AS3 read would also route through
    // the lazy `<Class>_cinit()` guard — and URLRequest_ctor has to read these
    // default values reliably at (C-level) construction time. Hand-written
    // accessors keep the defaults observable with no initialization ordering.
    // `userAgent` is the one member whose setter can store a GC string, so its
    // backing global is registered as a permanent GC root (see emitGCRoots).
    // Deferred: setLoginCredentialsForHost (needs an authenticating HTTP stack).
    const urdsg = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'URLRequestDefaults', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false });
    const urdss = (pt: ASType): MethodInfo => ({ returnType: { kind: 'void' }, params: [{ name: 'value', type: pt, defaultValue: null, isRest: false }], owner: 'URLRequestDefaults', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: true });
    const urdGet = new Map<string, MethodInfo>([
      ['authenticate', urdsg({ kind: 'bool' })],
      ['cacheResponse', urdsg({ kind: 'bool' })],
      ['followRedirects', urdsg({ kind: 'bool' })],
      ['idleTimeout', urdsg({ kind: 'number' })],
      ['manageCookies', urdsg({ kind: 'bool' })],
      ['useCache', urdsg({ kind: 'bool' })],
      ['userAgent', urdsg({ kind: 'string' })],
    ]);
    const urdSet = new Map<string, MethodInfo>([
      ['authenticate', urdss('Boolean')],
      ['cacheResponse', urdss('Boolean')],
      ['followRedirects', urdss('Boolean')],
      ['idleTimeout', urdss('Number')],
      ['manageCookies', urdss('Boolean')],
      ['useCache', urdss('Boolean')],
      ['userAgent', urdss('String')],
    ]);
    this.classMap.set('URLRequestDefaults', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      staticGetters: urdGet,
      staticSetters: urdSet,
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });

    // URLLoaderDataFormat: string constants describing URLLoader.dataFormat.
    this.classMap.set('URLLoaderDataFormat', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map([
        ['TEXT', { type: { kind: 'string' }, init: { kind: 'Str', value: 'text' }, visibility: 'public', owner: 'URLLoaderDataFormat', isStatic: true, isConst: true }],
        ['BINARY', { type: { kind: 'string' }, init: { kind: 'Str', value: 'binary' }, visibility: 'public', owner: 'URLLoaderDataFormat', isStatic: true, isConst: true }],
        ['VARIABLES', { type: { kind: 'string' }, init: { kind: 'Str', value: 'variables' }, visibility: 'public', owner: 'URLLoaderDataFormat', isStatic: true, isConst: true }],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    // URLVariables: a dynamic class (AS3 `dynamic class URLVariables extends
    // Object`). Arbitrary string-keyed properties are stored in a runtime
    // `as_object* _dyn` slot table (see the dynamic-class mechanism: isDynamic
    // + vtable dyn_offset + as_dyn_get/set fallback), and toString() serializes
    // them as a URL-encoded query string (key=value&...).
    this.classMap.set('URLVariables', {
      fields: new Map(),
      methods: new Map([
        ['toString', { returnType: { kind: 'string' }, params: [], owner: 'URLVariables', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        // URLVariables.decode(source): split a URL-encoded query string into
        // dynamic properties. The constructor already calls it for a non-null
        // argument; exposing it lets a caller re-decode into an existing instance.
        // AIR throws Error when a name/value pair is not URL-encoded; this subset
        // decodes leniently instead (documented in docs/zh-cn/flash-net.md §3.1).
        ['decode', { returnType: { kind: 'void' }, params: [{ name: 'source', type: 'String', defaultValue: null, isRest: false }], owner: 'URLVariables', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [{ name: 'source', type: 'String', defaultValue: { kind: 'Null' }, isRest: false }] },
      superClass: 'Object',
      isFinal: false,
      isDynamic: true,
      implements: [],
    });
    // Keyboard: a class of static key-code constants (uint, matching AIR's Keyboard
    // constants) plus the read-only environment flags. The key-code table below is
    // the COMPLETE AIR table (flash.ui.Keyboard, verified against the language
    // reference) so a key handler can compare against any documented constant;
    // only the CharCodeStrings/KEYNAME_*/STRING_* name tables are not mapped (they
    // are OS-X text-input key NAMES, unused by desktop key handling -- a program
    // that reads one gets a loud "undefined member" error, never a wrong value).
    const kbd = (owner: string, value: number): FieldInfo => ({ type: { kind: 'uint' }, init: { kind: 'Num', value, isInt: true }, visibility: 'public', owner, isStatic: true, isConst: true });
    const kbdStatic: [string, number][] = [
      ['A', 65], ['B', 66], ['C', 67], ['D', 68], ['E', 69], ['F', 70], ['G', 71], ['H', 72],
      ['I', 73], ['J', 74], ['K', 75], ['L', 76], ['M', 77], ['N', 78], ['O', 79], ['P', 80],
      ['Q', 81], ['R', 82], ['S', 83], ['T', 84], ['U', 85], ['V', 86], ['W', 87], ['X', 88],
      ['Y', 89], ['Z', 90],
      ['NUMBER_0', 48], ['NUMBER_1', 49], ['NUMBER_2', 50], ['NUMBER_3', 51], ['NUMBER_4', 52],
      ['NUMBER_5', 53], ['NUMBER_6', 54], ['NUMBER_7', 55], ['NUMBER_8', 56], ['NUMBER_9', 57],
      ['NUMPAD_0', 96], ['NUMPAD_1', 97], ['NUMPAD_2', 98], ['NUMPAD_3', 99], ['NUMPAD_4', 100],
      ['NUMPAD_5', 101], ['NUMPAD_6', 102], ['NUMPAD_7', 103], ['NUMPAD_8', 104], ['NUMPAD_9', 105],
      ['NUMPAD_ADD', 107], ['NUMPAD_DECIMAL', 110], ['NUMPAD_DIVIDE', 111], ['NUMPAD_ENTER', 108],
      ['NUMPAD_MULTIPLY', 106], ['NUMPAD_SUBTRACT', 109],
      ['F1', 112], ['F2', 113], ['F3', 114], ['F4', 115], ['F5', 116], ['F6', 117], ['F7', 118],
      ['F8', 119], ['F9', 120], ['F10', 121], ['F11', 122], ['F12', 123], ['F13', 124],
      ['F14', 125], ['F15', 126], ['F24', 135],
      ['SPACE', 32], ['ENTER', 13], ['TAB', 9], ['ESCAPE', 27], ['BACKSPACE', 8], ['DELETE', 46],
      ['INSERT', 45], ['HOME', 36], ['END', 35], ['PAGE_UP', 33], ['PAGE_DOWN', 34],
      ['LEFT', 37], ['RIGHT', 39], ['UP', 38], ['DOWN', 40],
      ['SHIFT', 16], ['CONTROL', 17], ['ALTERNATE', 18], ['COMMAND', 15], ['FUNCTION', 14],
      ['CAPS_LOCK', 20], ['NUMPAD', 21],
      ['BACKQUOTE', 192], ['BACKSLASH', 220], ['COMMA', 188], ['EQUAL', 187], ['LEFTBRACKET', 219],
      ['MINUS', 189], ['PERIOD', 190], ['QUOTE', 222], ['RIGHTBRACKET', 221], ['SEMICOLON', 186],
      ['SLASH', 191],
      // The 0x01000000 media/TV block. AIR documents these as `undefined` on
      // non-TV platforms (Android/TV only); this build exposes the documented code
      // instead of `undefined`, which cannot inhabit a uint slot. Behaviour is
      // unchanged for a key handler because no desktop key can produce one of
      // these codes, so `keyCode == Keyboard.BACK` stays false exactly as under AIR.
      ['RED', 0x01000000], ['GREEN', 0x01000001], ['YELLOW', 0x01000002], ['BLUE', 0x01000003],
      ['CHANNEL_UP', 0x01000004], ['CHANNEL_DOWN', 0x01000005], ['RECORD', 0x01000006],
      ['PLAY', 0x01000007], ['PAUSE', 0x01000008], ['STOP', 0x01000009],
      ['FAST_FORWARD', 0x0100000A], ['REWIND', 0x0100000B], ['SKIP_FORWARD', 0x0100000C],
      ['SKIP_BACKWARD', 0x0100000D], ['NEXT', 0x0100000E], ['PREVIOUS', 0x0100000F],
      ['LIVE', 0x01000010], ['LAST', 0x01000011], ['MENU', 0x01000012], ['INFO', 0x01000013],
      ['GUIDE', 0x01000014], ['EXIT', 0x01000015], ['BACK', 0x01000016], ['AUDIO', 0x01000017],
      ['SUBTITLE', 0x01000018], ['DVR', 0x01000019], ['VOD', 0x0100001A], ['INPUT', 0x0100001B],
      ['SETUP', 0x0100001C], ['HELP', 0x0100001D], ['MASTER_SHELL', 0x0100001E],
      ['SEARCH', 0x0100001F], ['PLAY_PAUSE', 0x01000020],
    ];
    const kbdFields = new Map<string, FieldInfo>();
    // capsLock/numLock/hasVirtualKeyboard read the live OS state in AIR. This build
    // has no OS key-state backend, so they report the neutral desktop values
    // (both locks off; a physical keyboard exists since the window backend drives a
    // hardware key handler). physicalKeyboardType is the documented ALPHANUMERIC.
    for (const [k, v] of [['capsLock', false], ['numLock', false], ['hasVirtualKeyboard', false]] as [string, boolean][]) {
      kbdFields.set(k, { type: { kind: 'bool' }, init: { kind: 'Bool', value: v }, visibility: 'public', owner: 'Keyboard', isStatic: true, isConst: true });
    }
    kbdFields.set('physicalKeyboardType', { type: { kind: 'string' }, init: { kind: 'Str', value: 'alphanumeric' }, visibility: 'public', owner: 'Keyboard', isStatic: true, isConst: true });
    for (const [k, v] of kbdStatic) kbdFields.set(k, kbd('Keyboard', v));
    this.classMap.set('Keyboard', {
      fields: new Map(),
      methods: new Map(),
      staticFields: kbdFields,
      staticMethods: new Map([
        // Keyboard.isAccessible() is a METHOD in AIR (the old field-typed shape was
        // wrong): it reports whether the last key press is visible to other SWFs.
        // Single-domain native builds have no cross-domain keystroke restriction,
        // so it is always true.
        ['isAccessible', { returnType: { kind: 'bool' }, params: [], owner: 'Keyboard', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    // Mouse: static hide()/show() toggle a runtime visibility flag; cursor is a
    // writable static String (AS3 `public static var cursor:String = "auto"`).
    this.classMap.set('Mouse', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map([
        ['cursor', { type: { kind: 'string' }, init: { kind: 'Str', value: 'auto' }, visibility: 'public', owner: 'Mouse', isStatic: true, isConst: false }],
        ['supportsCursor', { type: { kind: 'bool' }, init: { kind: 'Bool', value: true }, visibility: 'public', owner: 'Mouse', isStatic: true, isConst: true }],
        ['supportsNativeCursor', { type: { kind: 'bool' }, init: { kind: 'Bool', value: true }, visibility: 'public', owner: 'Mouse', isStatic: true, isConst: true }],
      ]),
      staticMethods: new Map([
        ['hide', { returnType: { kind: 'void' }, params: [], owner: 'Mouse', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: false }],
        ['show', { returnType: { kind: 'void' }, params: [], owner: 'Mouse', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    // flash.ui.Multitouch / MultitouchInputMode (AIR input-mode constants). The
    // inputMode getter/setter wrap a global string (default "none") so
    // `Multitouch.inputMode == MultitouchInputMode.TOUCH_POINT` behaves.
    this.classMap.set('MultitouchInputMode', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map([
        ['NONE', { type: { kind: 'string' }, init: { kind: 'Str', value: 'none' }, visibility: 'public', owner: 'MultitouchInputMode', isStatic: true, isConst: true }],
        ['TOUCH_POINT', { type: { kind: 'string' }, init: { kind: 'Str', value: 'touchPoint' }, visibility: 'public', owner: 'MultitouchInputMode', isStatic: true, isConst: true }],
        ['GESTURE', { type: { kind: 'string' }, init: { kind: 'Str', value: 'gesture' }, visibility: 'public', owner: 'MultitouchInputMode', isStatic: true, isConst: true }],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      // AIR: `public final class MultitouchInputMode`.
      isFinal: true,
      implements: [],
    });
    // The AIR surface (airsdk.dev flash.ui.Multitouch), member by member:
    //   inputMode            [read-write]  default "gesture" (NOT "none")
    //   maxTouchPoints       [read-only]   int -- the maximum number of CONCURRENT
    //                                      touch points the environment supports
    //   supportsTouchEvents  [read-only]   Boolean
    //   supportsGestureEvents[read-only]   Boolean
    //   supportedGestures    [read-only]   Vector.<String>, NULL when the environment
    //                                      supports no multi-touch gestures
    //   mapTouchToMouse      [read-write]  AIR 3, default true -- DELIBERATELY ABSENT:
    //                                      it promises that touch input also dispatches
    //                                      mouse events, and this backend does not
    //                                      implement that mapping yet. Reporting it (even
    //                                      as false) would advertise a contract we cannot
    //                                      honour; it is registered in TODO.md instead.
    // The class is `public final class Multitouch` and `new Multitouch()` throws.
    this.classMap.set('Multitouch', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      staticGetters: new Map([
        ['inputMode', { returnType: { kind: 'string' }, params: [], owner: 'Multitouch', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false }],
        ['maxTouchPoints', { returnType: { kind: 'int' }, params: [], owner: 'Multitouch', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false }],
        ['supportsTouchEvents', { returnType: { kind: 'bool' }, params: [], owner: 'Multitouch', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false }],
        ['supportsGestureEvents', { returnType: { kind: 'bool' }, params: [], owner: 'Multitouch', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false }],
        ['supportedGestures', { returnType: { kind: 'vector', elem: { kind: 'string' } }, params: [], owner: 'Multitouch', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false }],
        // AIR 3. "When true, the default, the AIR runtime dispatches a mouse event in
        // addition to a touch event for touch inputs." A touch-first framework turns it
        // off: it owns tap-vs-drag, and a mapped mouse press cannot be taken back.
        ['mapTouchToMouse', { returnType: { kind: 'bool' }, params: [], owner: 'Multitouch', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      setters: new Map(),
      staticSetters: new Map([
        ['inputMode', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'String', defaultValue: null, isRest: false }], owner: 'Multitouch', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: true }],
        ['mapTouchToMouse', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'Boolean', defaultValue: null, isRest: false }], owner: 'Multitouch', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: true }],
      ]),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: true,
      implements: [],
    });
    // flash.events.TouchEventIntent (AIR 3): the values TouchEvent.touchIntent can
    // take. The AIR reference prints ERASER = "eraser" and PEN = "pen"; it does NOT
    // print UNKNOWN's literal, and this runtime's TouchEvent.touchIntent has always
    // defaulted to "unknown", so that is the value the constant carries (documented,
    // not measured -- there is no touch hardware here to measure it on).
    this.classMap.set('TouchEventIntent', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map([
        ['ERASER', { type: { kind: 'string' }, init: { kind: 'Str', value: 'eraser' }, visibility: 'public', owner: 'TouchEventIntent', isStatic: true, isConst: true }],
        ['PEN', { type: { kind: 'string' }, init: { kind: 'Str', value: 'pen' }, visibility: 'public', owner: 'TouchEventIntent', isStatic: true, isConst: true }],
        ['UNKNOWN', { type: { kind: 'string' }, init: { kind: 'Str', value: 'unknown' }, visibility: 'public', owner: 'TouchEventIntent', isStatic: true, isConst: true }],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: true,
      implements: [],
    });
    // flash.system.IMEConversionMode: the conversion-mode strings, "for use with the
    // IME.conversionMode property". The class reference lists exactly these 8 and the
    // measured Windows 51.3.2 probe (temp/imeprobe) agrees: the Flash-era extras
    // (ALPHANUMERIC / JAPANESE_KATAKANA / NONE) all read back `undefined` in AIR.
    // Here an unknown constant is a compile-time error instead of `undefined`
    // (loud beats silent, §2.5) — the same treatment Capabilities gets.
    {
      const mode = (v: string): FieldInfo => ({ type: { kind: 'string' }, init: { kind: 'Str', value: v }, visibility: 'public', owner: 'IMEConversionMode', isStatic: true, isConst: true });
      this.classMap.set('IMEConversionMode', {
        fields: new Map(),
        methods: new Map(),
        staticFields: new Map([
          ['ALPHANUMERIC_FULL', mode('ALPHANUMERIC_FULL')],
          ['ALPHANUMERIC_HALF', mode('ALPHANUMERIC_HALF')],
          ['CHINESE', mode('CHINESE')],
          ['JAPANESE_HIRAGANA', mode('JAPANESE_HIRAGANA')],
          ['JAPANESE_KATAKANA_FULL', mode('JAPANESE_KATAKANA_FULL')],
          ['JAPANESE_KATAKANA_HALF', mode('JAPANESE_KATAKANA_HALF')],
          ['KOREAN', mode('KOREAN')],
          ['UNKNOWN', mode('UNKNOWN')],
        ]),
        staticMethods: new Map(),
        getters: new Map(),
        setters: new Map(),
        constructor: { params: [] },
        superClass: 'Object',
        isFinal: false,
        implements: [],
      });
    }
    // flash.system.IME (TODO 遗留 L8148). AIR's class reference fixes the SHAPE
    // (`final`, no public constructor, three static properties + four static
    // methods); the behavior was measured at BOTH ends because the two builds
    // disagree:
    //   * macOS 51.4.1 (the repo baseline, stage 94·17): `isSupported` true,
    //     `enabled` true and writable, `conversionMode` "UNKNOWN";
    //     setCompositionString / doConversion / compositionSelectionChanged THROW
    //     Error #2063 and compositionAbandoned() is a no-op; `setConversionMode`
    //     does not exist at all (#1006). That probe had NO text field focused, and
    //     the reference says setCompositionString "fails" in exactly that case.
    //   * Windows 51.3.2 (temp/imeprobe): with no focused field the four methods
    //     SUCCEED; conversionMode defaults to "ALPHANUMERIC_HALF"; its setter takes
    //     the modes the installed IME supports ("CHINESE" ok) and rejects
    //     JAPANESE_*/KOREAN/"UNKNOWN"/"BOGUS"/"" with #2063, and null with #2007
    //     ("Parameter mode must be non-null."); `new IME()` is #2012
    //     ("IME$ class cannot be instantiated.").
    // We have no operating-system IME to bind to, so the class drives OUR
    // composition channel (the marked-text preview SDL_TEXTEDITING already feeds,
    // as_tf_set_comp): with a focused editable TextField the four methods compose /
    // commit / re-select / abandon the marked text — the documented semantics, which
    // Windows AIR follows too; with none they throw #2063, i.e. the macOS baseline
    // reproduced. `System.ime` (AIR's IME *instance* singleton, which does carry the
    // EventDispatcher surface) is NOT provided — see TODO 遗留 L8148.
    {
      const imeStatic = (ret: CType, params: Param[] = []): MethodInfo => ({ returnType: ret, params, owner: 'IME', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: false });
      const imeGet = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'IME', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false });
      const imeSet = (ty: string): MethodInfo => ({ returnType: { kind: 'void' }, params: [{ name: 'value', type: ty, defaultValue: null, isRest: false }], owner: 'IME', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: true });
      this.classMap.set('IME', {
        fields: new Map(),
        methods: new Map(),
        staticFields: new Map([
          // Read-only in AIR: the reference has a getter only, so a write is a
          // compile-time error here.
          ['isSupported', { type: { kind: 'bool' }, init: { kind: 'Bool', value: true }, visibility: 'public', owner: 'IME', isStatic: true, isConst: true }],
        ]),
        staticMethods: new Map([
          ['setCompositionString', imeStatic({ kind: 'void' }, [{ name: 'composition', type: 'String', defaultValue: null, isRest: false }])],
          ['doConversion', imeStatic({ kind: 'void' })],
          ['compositionSelectionChanged', imeStatic({ kind: 'void' }, [
            { name: 'start', type: 'int', defaultValue: null, isRest: false },
            { name: 'end', type: 'int', defaultValue: null, isRest: false },
          ])],
          ['compositionAbandoned', imeStatic({ kind: 'void' })],
        ]),
        staticGetters: new Map([
          ['enabled', imeGet({ kind: 'bool' })],
          ['conversionMode', imeGet({ kind: 'string' })],
        ]),
        staticSetters: new Map([
          ['enabled', imeSet('Boolean')],
          ['conversionMode', imeSet('String')],
        ]),
        getters: new Map(),
        setters: new Map(),
        constructor: { params: [] },
        superClass: 'Object',
        isFinal: true,
        implements: [],
      });
    }
    // flash.accessibility (stage 473). Every shape below was measured on
    // adl 51.4.1 with temp/accprobe/adl/Probe{,2..8,10}.as; the published
    // reference (airsdk.dev) is incomplete for this package, so the runtime is
    // the oracle -- see docs/zh-cn/accessibility.md.
    //
    // Accessibility: a FINAL class whose whole surface is static. `new
    // Accessibility()` COMPILES under mxmlc and throws ArgumentError #2012 at run
    // time ("Accessibility$ class cannot be instantiated."), so the constructor is
    // registered parameterless and emit.ts writes the throwing `_new`. `active` is
    // a READ-ONLY static getter (a typed write is an mxmlc compile error, a dynamic
    // one is ReferenceError #1074 "… on class flash.accessibility.Accessibility.").
    // `sendEvent` is NOT in the published reference (it lists only `active` +
    // `updateProperties`) but it IS in playerglobal and adl runs it: three required
    // arguments plus an optional fourth Boolean, and a null `source` is TypeError
    // #2007. With no screen reader attached neither static method calls back into
    // any AccessibilityImplementation (0 callbacks measured). A Windows native
    // desktop build forwards both to the MSAA bridge (stage 474); macOS
    // NSAccessibility is a separate, still-open item.
    {
      const accStatic = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'Accessibility', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: false });
      this.classMap.set('Accessibility', {
        fields: new Map(),
        methods: new Map(),
        staticFields: new Map(),
        staticMethods: new Map([
          ['sendEvent', accStatic({ kind: 'void' }, [
            { name: 'source', type: 'DisplayObject', defaultValue: null, isRest: false },
            { name: 'eventType', type: 'uint', defaultValue: null, isRest: false },
            { name: 'childID', type: 'uint', defaultValue: null, isRest: false },
            { name: 'nonStandard', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
          ])],
          ['updateProperties', accStatic({ kind: 'void' }, [])],
        ]),
        getters: new Map(),
        setters: new Map(),
        staticGetters: new Map([
          ['active', { returnType: { kind: 'bool' }, params: [], owner: 'Accessibility', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false }],
        ]),
        constructor: { params: [] },
        superClass: 'Object',
        isFinal: true,
        implements: [],
        // reflectFqn (not fqn): a genuine built-in, so the class-object branch of
        // emitClassRegistry wires its factory through emitBuiltinFactories -- that
        // is what makes `new (Accessibility as Class)()` throw #2012 the way adl
        // does instead of reporting a generic #1063.
        reflectFqn: 'flash.accessibility::Accessibility',
      } as ClassInfo);
    }
    // flash.accessibility.AccessibilityProperties: six PUBLIC fields, no methods.
    // describeType prints all six as <variable> (measured), so they are plain
    // fields -- NOT isAccessor. Defaults are "" / false; emit.ts's
    // SHELL_CTOR_EXTRA installs the three empty strings (gc_alloc only zeroes).
    // Subclassable: a subclass keeps the fields and stays assignable to
    // DisplayObject.accessibilityProperties (Probe5 §1/§6).
    {
      const apf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'AccessibilityProperties', isStatic: false, isConst: false });
      this.classMap.set('AccessibilityProperties', {
        fields: new Map([
          ['name', apf({ kind: 'string' })],
          ['description', apf({ kind: 'string' })],
          ['shortcut', apf({ kind: 'string' })],
          ['silent', apf({ kind: 'bool' })],
          ['forceSimple', apf({ kind: 'bool' })],
          // AIR spells it `noAutoLabeling`; `noAutoLabel` does not exist.
          ['noAutoLabeling', apf({ kind: 'bool' })],
        ]),
        methods: new Map(),
        staticFields: new Map(),
        staticMethods: new Map(),
        getters: new Map(),
        setters: new Map(),
        constructor: { params: [] },
        superClass: 'Object',
        isFinal: false,
        implements: [],
        fqn: 'flash.accessibility::AccessibilityProperties',
        shell: true,
      } as ClassInfo);
    }
    // flash.accessibility.AccessibilityImplementation: two public fields plus the
    // twelve methods an accessibility client calls. All twelve are OVERRIDABLE
    // (isFinal: false) -- a subclass overriding every one of them compiles and runs
    // (Probe3/Probe4 I), and `super.get_accName(0)` reaches the base body
    // (Probe5 §3) while `super.get_accRole(0)` rethrows the base #2143.
    //   * `errno` is a **uint**, not the `int` the published reference claims:
    //     describeType prints type="uint" and `-1` reads back 4294967295
    //     (Probe8 §1). `stub` is a Boolean and, measured, does NOT change the
    //     #2143/#2144 throws (Probe4 E).
    //   * The base bodies are AIR's measured defaults -- null / 0 / false / no-op
    //     for ten of them, and get_accRole / get_accState THROW Error #2143 /
    //     #2144. They are emitted explicitly in emit.ts (emitAccessibilityImplMethod)
    //     rather than as shell stubs: a stub would print the loud
    //     as_shell_unsupported warning, and AIR's base class is silent here.
    {
      const aim = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'AccessibilityImplementation', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
      const aif = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'AccessibilityImplementation', isStatic: false, isConst: false });
      const childID = (): Param => ({ name: 'childID', type: 'uint', defaultValue: null, isRest: false });
      this.classMap.set('AccessibilityImplementation', {
        fields: new Map([
          ['stub', aif({ kind: 'bool' })],
          ['errno', aif({ kind: 'uint' })],
        ]),
        methods: new Map([
          ['get_accName', aim({ kind: 'string' }, [childID()])],
          ['get_accValue', aim({ kind: 'string' }, [childID()])],
          ['get_accRole', aim({ kind: 'uint' }, [childID()])],
          ['get_accState', aim({ kind: 'uint' }, [childID()])],
          ['get_accDefaultAction', aim({ kind: 'string' }, [childID()])],
          ['get_accSelection', aim({ kind: 'array' }, [])],
          ['get_accFocus', aim({ kind: 'uint' }, [])],
          ['getChildIDArray', aim({ kind: 'array' }, [])],
          ['isLabeledBy', aim({ kind: 'bool' }, [{ name: 'rect', type: 'Rectangle', defaultValue: null, isRest: false }])],
          ['accLocation', aim({ kind: 'any' }, [childID()])],
          ['accDoDefaultAction', aim({ kind: 'void' }, [childID()])],
          ['accSelect', aim({ kind: 'void' }, [{ name: 'selectionFlag', type: 'uint', defaultValue: null, isRest: false }, childID()])],
        ]),
        staticFields: new Map(),
        staticMethods: new Map(),
        getters: new Map(),
        setters: new Map(),
        constructor: { params: [] },
        superClass: 'Object',
        isFinal: false,
        implements: [],
        fqn: 'flash.accessibility::AccessibilityImplementation',
        shell: true,
      } as ClassInfo);
    }
    // flash.accessibility.ISearchableText / ISimpleTextSelection: read-only
    // accessor contracts (describeType prints access="readonly" plus
    // uri="flash.accessibility:<name>"). A typed write through an interface-typed
    // reference is an mxmlc compile error; a dynamic one is ReferenceError #1074
    // naming the RECEIVER's class ("… on AccSearch.", Probe6 J).
    {
      const ifGet = (owner: string, ret: CType): MethodInfo => ({ returnType: ret, params: [], owner, visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
      interfaceNames.add('ISearchableText');
      this.interfaceMap.set('ISearchableText', {
        reflectFqn: 'flash.accessibility::ISearchableText',
        getters: new Map([['searchText', ifGet('ISearchableText', { kind: 'string' })]]),
        setters: new Map(),
        methods: new Map(),
      });
      interfaceNames.add('ISimpleTextSelection');
      this.interfaceMap.set('ISimpleTextSelection', {
        reflectFqn: 'flash.accessibility::ISimpleTextSelection',
        getters: new Map([
          ['selectionActiveIndex', ifGet('ISimpleTextSelection', { kind: 'int' })],
          ['selectionAnchorIndex', ifGet('ISimpleTextSelection', { kind: 'int' })],
        ]),
        setters: new Map(),
        methods: new Map(),
      });
    }
    // flash.filesystem (stage 64; B/C batch of the File gap audit in stage 291):
    // FileReference / File / FileStream / FileMode / StorageVolume.
    //
    // AIR's hierarchy is FileReference (flash.net) ← File (flash.filesystem), and it
    // is modelled as a REAL inheritance chain here so `var fr:FileReference = f` and
    // `f is FileReference` behave as they do in AIR (a File is passed to any API
    // declared against FileReference, e.g. NativeDragManager.doDrag).
    //
    // FileReference is the "chooser result" object: it carries the data a browse or
    // load would have produced. Measured on adl 51.4.1: every one of its accessors
    // throws #2037 until such a result exists, while `data` answers null and the
    // three setter-less members (cancel/requestPermission) are no-ops.
    const frField = (cls: string, t: CType): FieldInfo => ({ type: t, init: null, visibility: 'private', owner: cls, isStatic: false, isConst: false });
    const frGet = (cls: string, ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: cls, visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    const frSet = (cls: string, type: string): MethodInfo => ({ returnType: { kind: 'void' }, params: [{ name: 'value', type, defaultValue: null, isRest: false }], owner: cls, visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true });
    const frMeth = (cls: string, ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: cls, visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    const frStatic = (cls: string, ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: cls, visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: false });
    // The File/FileReference getters AIR declares, in the SDK's own spelling: the
    // three `acc ro` members the chooser fills in are Date objects, `data` is a
    // ByteArray, and `size` is a Number (NOT uint -- 4 GB+ files are legal).
    const dateT: CType = { kind: 'object', className: 'Date' };
    const baT: CType = { kind: 'object', className: 'ByteArray' };
    const fileT: CType = { kind: 'object', className: 'File' };
    /**
     * flash.net.FileReference: the AIR class File derives from (measure: `describeType`,
     * temp/fileaudit2/desc.txt). Its members mirror a file the user picked; with no
     * pick/load behind them every accessor throws AIR's #2037 "called in incorrect
     * sequence". `data` is read-only in the SDK (there is no setter), and the four
     * interactive members (browse/load/download/save/upload/uploadUnencoded) have no
     * dialog or HTTP backend here -- they report themselves loudly in emit.ts.
     */
    this.classMap.set('FileReference', {
      fields: new Map([
        ['_data', frField('FileReference', baT)],
        ['_selectedPath', frField('FileReference', { kind: 'string' })],
        ['_name', frField('FileReference', { kind: 'string' })],
        ['_type', frField('FileReference', { kind: 'string' })],
        ['_ext', frField('FileReference', { kind: 'string' })],
        ['_creator', frField('FileReference', { kind: 'string' })],
        ['_perm', frField('FileReference', { kind: 'string' })],
        ['_size', frField('FileReference', { kind: 'number' })],
        ['_cdate', frField('FileReference', dateT)],
        ['_mdate', frField('FileReference', dateT)],
      ]),
      methods: new Map([
        // browse() answers a Boolean (true = a dialog was opened), unlike the
        // browseFor* members on File, which are void -- measured with describeType.
        ['browse', frMeth('FileReference', { kind: 'bool' }, [
          { name: 'typeFilter', type: 'Array', defaultValue: { kind: 'Null' }, isRest: false },
        ])],
        ['cancel', frMeth('FileReference', { kind: 'void' }, [])],
        ['download', frMeth('FileReference', { kind: 'void' }, [
          { name: 'request', type: 'URLRequest', defaultValue: null, isRest: false },
          { name: 'defaultFileName', type: 'String', defaultValue: { kind: 'Null' }, isRest: false },
        ])],
        ['load', frMeth('FileReference', { kind: 'void' }, [])],
        ['requestPermission', frMeth('FileReference', { kind: 'void' }, [])],
        ['save', frMeth('FileReference', { kind: 'void' }, [
          { name: 'data', type: 'any', defaultValue: null, isRest: false },
          { name: 'defaultFileName', type: 'String', defaultValue: { kind: 'Null' }, isRest: false },
        ])],
        ['upload', frMeth('FileReference', { kind: 'void' }, [
          { name: 'request', type: 'URLRequest', defaultValue: null, isRest: false },
          { name: 'uploadDataFieldName', type: 'String', defaultValue: { kind: 'Str', value: 'Filedata' }, isRest: false },
          { name: 'testUpload', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        ])],
        ['uploadUnencoded', frMeth('FileReference', { kind: 'void' }, [
          { name: 'request', type: 'URLRequest', defaultValue: null, isRest: false },
        ])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['creationDate', frGet('FileReference', dateT)],
        ['creator', frGet('FileReference', { kind: 'string' })],
        ['data', frGet('FileReference', baT)],
        ['extension', frGet('FileReference', { kind: 'string' })],
        ['modificationDate', frGet('FileReference', dateT)],
        ['name', frGet('FileReference', { kind: 'string' })],
        ['size', frGet('FileReference', { kind: 'number' })],
        ['type', frGet('FileReference', { kind: 'string' })],
      ]),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'EventDispatcher',
      // AIR's SDK reports `isFinal=true` for BOTH FileReference and File, yet File
      // is declared as extending FileReference and mxmlc 51.4.1 happily compiles
      // `class Mine extends FileReference` (measured: temp/fileaudit2/fin.as). The
      // SDK's final flag is therefore not enforced for this class, and modelling it
      // as final here would make our own `File extends FileReference` illegal -- so
      // this model keeps it open, which is also what the measured compiler does.
      isFinal: false,
      implements: [],
      fqn: 'flash.net::FileReference',
    });
    /**
     * flash.net.FileReferenceList: the multi-select chooser. Measured on adl 51.4.1
     * (temp/fileaudit2/AH.as): `fileList` starts out NULL -- not an empty Array --
     * and is read-only; there is no `selectMultiple` constant on this class (that
     * one belongs to FileListEvent); browse() answers a Boolean. Nothing can ever
     * fill fileList in this build because there is no native dialog backend, so
     * browse() reports itself and answers false (see emit.ts).
     */
    this.classMap.set('FileReferenceList', {
      fields: new Map([
        ['_fileList', frField('FileReferenceList', { kind: 'array' })],
      ]),
      methods: new Map([
        ['browse', frMeth('FileReferenceList', { kind: 'bool' }, [
          { name: 'typeFilter', type: 'Array', defaultValue: { kind: 'Null' }, isRest: false },
        ])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['fileList', frGet('FileReferenceList', { kind: 'array' })],
      ]),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'EventDispatcher',
      isFinal: false,
      implements: [],
      fqn: 'flash.net::FileReferenceList',
    });
    // File: a filesystem path object (AIR: File extends FileReference, and the path
    // members it adds are nativePath / url / parent / exists / isDirectory /
    // isHidden / isSymbolicLink / isPackage / spaceAvailable / downloaded /
    // preventBackup / icon, plus the copy/move/clone/relative-path members).
    //
    // The nine FileReference accessors are OVERRIDDEN here with live filesystem
    // answers -- measured: on a File they never throw #2037, they read the path.
    this.classMap.set('File', {
      fields: new Map([
        // The path lives in a PRIVATE field so it can sit behind a real accessor
        // pair: AIR throws #2037 from BOTH `nativePath` itself and every member
        // derived from it when the File has no path yet (measured on adl 51.4.1,
        // temp/fileempty/: `new File().nativePath` throws, it does not answer ""),
        // and a plain field can neither throw on read nor normalise on write.
        ['_nativePath', { type: { kind: 'string' }, init: null, visibility: 'private', owner: 'File', isStatic: false, isConst: false }],
        // preventBackup is an ordinary stored flag: AIR accepts the assignment and
        // then reads back FALSE on macOS (measured), so there is nothing to tell the
        // OS here -- the field is the honest model, exactly as it was for the shell's
        // downloadable counterpart.
        ['_preventBackup', frField('File', { kind: 'bool' })],
      ]),
      methods: new Map([
        // cancel() is INHERITED from FileReference in AIR, and File overrides it to
        // cancel the async work in flight (a directory listing or a delete). Without
        // this declaration the vtable slot kept FileReference's no-op body, so
        // `file.cancel()` silently cancelled NOTHING and the pending listing still
        // arrived -- caught by examples/file-listing-async.as.
        ['cancel', frMeth('File', { kind: 'void' }, [])],
        ['resolvePath', frMeth('File', fileT, [{ name: 'path', type: 'String', defaultValue: null, isRest: false }])],
        ['createDirectory', frMeth('File', { kind: 'void' }, [])],
        ['deleteFile', frMeth('File', { kind: 'void' }, [])],
        // deleteDirectory(deleteDirectory = false). The flag means RECURSIVE, not
        // "the path must be a directory": with it set, a file path is deleted too
        // (measured on adl 51.4.1 -- see as_file_delete_err in emit.ts, which also
        // carries the measured #2037/#3003/#3006/#3007/#3010 table).
        ['deleteDirectory', frMeth('File', { kind: 'void' }, [{ name: 'deleteDirectory', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false }])],
        // moveTo(newFile, overwrite = false): a real rename() (see the C body in
        // emit.ts). AIR declares TWO parameters -- mxmlc rejects a third -- so the
        // older `force` parameter is gone; the measured error table (#2007 for a
        // null destination, #3003 for a missing source, #3012 for an existing
        // target without overwrite) is in that body.
        ['moveTo', frMeth('File', { kind: 'void' }, [
          { name: 'newFile', type: 'FileReference', defaultValue: null, isRest: false },
          { name: 'overwrite', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        ])],
        // moveToTrash(): move the item to the system trash (AIR 2). Measured on
        // adl 51.4.1: declared VOID (not Boolean -- `f.moveToTrash().toString()`
        // is a compile error), throws #3003 when the path does not exist, #2038
        // when the filesystem refuses, #2037 on a File with no nativePath, and
        // leaves nativePath untouched on success. See the C body in emit.ts.
        ['moveToTrash', frMeth('File', { kind: 'void' }, [])],
        // moveToTrashAsync() reports the same failures as events instead of
        // throwing (measured: ioError with errorID 3003, or COMPLETE); only the
        // empty-File case throws #2037.
        ['moveToTrashAsync', frMeth('File', { kind: 'void' }, [])],
        ['getDirectoryListing', frMeth('File', { kind: 'array' }, [])],
        // The async half of the File API (AIR delivers the result as an event).
        // getDirectoryListingAsync is implemented for real (it lists on the IO
        // thread and dispatches FileListEvent.DIRECTORY_LISTING); the delete pair
        // deletes and dispatches Event.COMPLETE; the four interactive/platform ones
        // have no backend here and report themselves loudly (see emit.ts).
        ['getDirectoryListingAsync', frMeth('File', { kind: 'void' }, [])],
        ['deleteFileAsync', frMeth('File', { kind: 'void' }, [])],
        ['deleteDirectoryAsync', frMeth('File', { kind: 'void' }, [{ name: 'deleteDirectory', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false }])],
        ['browseForDirectory', frMeth('File', { kind: 'void' }, [{ name: 'title', type: 'String', defaultValue: null, isRest: false }])],
        ['browseForOpen', frMeth('File', { kind: 'void' }, [
          { name: 'title', type: 'String', defaultValue: null, isRest: false },
          { name: 'typeFilter', type: 'Array', defaultValue: { kind: 'Null' }, isRest: false },
        ])],
        ['browseForOpenMultiple', frMeth('File', { kind: 'void' }, [
          { name: 'title', type: 'String', defaultValue: null, isRest: false },
          { name: 'typeFilter', type: 'Array', defaultValue: { kind: 'Null' }, isRest: false },
        ])],
        ['browseForSave', frMeth('File', { kind: 'void' }, [
          { name: 'title', type: 'String', defaultValue: null, isRest: false },
        ])],
        ['openWithDefaultApplication', frMeth('File', { kind: 'void' }, [])],
        // clone(): a NEW File with the same path (measured: not the same object,
        // equal nativePath). Throws #2037 on a File with no path, like every other
        // member that needs one.
        ['clone', frMeth('File', fileT, [])],
        // canonicalize(): replace the path with its canonical form, i.e. resolve
        // symlinks. Measured on adl 51.4.1 (temp/fileaudit2/AG.as): only a path that
        // EXISTS is resolved ("/tmp" -> "/private/tmp"), while a path with a
        // nonexistent tail is left exactly as written -- /tmp/x/y stays /tmp/x/y,
        // NOT /private/tmp/x/y. #2037 on a File with no path.
        ['canonicalize', frMeth('File', { kind: 'void' }, [])],
        // copyTo(newFile, overwrite = false): copied from the same measured table as
        // moveTo (#2007 null destination, #3003 missing source, #3012 existing
        // target without overwrite, #3014 copying a directory into itself); parent
        // directories of the destination are created, and a directory source is
        // copied recursively.
        ['copyTo', frMeth('File', { kind: 'void' }, [
          { name: 'newFile', type: 'FileReference', defaultValue: null, isRest: false },
          { name: 'overwrite', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        ])],
        // The async pair completes with Event.COMPLETE / IOErrorEvent(ioError) and
        // leaves the receiver's nativePath alone (measured for both directions).
        ['copyToAsync', frMeth('File', { kind: 'void' }, [
          { name: 'newFile', type: 'FileReference', defaultValue: null, isRest: false },
          { name: 'overwrite', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        ])],
        ['moveToAsync', frMeth('File', { kind: 'void' }, [
          { name: 'newFile', type: 'FileReference', defaultValue: null, isRest: false },
          { name: 'overwrite', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        ])],
        // getRelativePath(ref, useDotDot = false): the path FROM THIS FILE TO `ref`
        // (measured -- the documented "of this relative to ref" reads the other way
        // but adl answers `p.getRelativePath(parent)` == ".."), component-wise and
        // refused with null when a ".." would be needed and useDotDot is false.
        ['getRelativePath', frMeth('File', { kind: 'string' }, [
          { name: 'ref', type: 'FileReference', defaultValue: null, isRest: false },
          { name: 'useDotDot', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        ])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map([
        // The three static methods AIR declares on File (temp/fileaudit2/desc.txt).
        // getRootDirectories answers an Array of File, NOT of StorageVolume.
        ['createTempDirectory', frStatic('File', fileT, [])],
        ['createTempFile', frStatic('File', fileT, [])],
        ['getRootDirectories', frStatic('File', { kind: 'array' }, [])],
      ]),
      getters: new Map([
        // nativePath: the read half of the accessor pair. Throws #2037 on a File
        // that has no path yet -- measured, not inferred (temp/fileempty/).
        ['nativePath', frGet('File', { kind: 'string' })],
        // url: "file://" + encoded nativePath, or the app:/app-storage: virtual
        // schemes for paths inside those two roots (see File_get_url in emit.ts).
        ['url', frGet('File', { kind: 'string' })],
        // name: the last path component (AIR's File.name), and parent: the containing
        // directory as a File (null at the filesystem root, like AIR). Both are real
        // path splits on '/' and '\\' (see emit.ts).
        ['name', frGet('File', { kind: 'string' })],
        // extension: the text after the last dot of the name. A dot-file
        // (".DS_Store") has NO extension in AIR (but the filesystem root reports
        // NULL, not "" -- measured).
        ['extension', frGet('File', { kind: 'string' })],
        // type: AIR declares this on FileReference (File's superclass); on
        // Windows/Linux AIR documents it as the file's extension, and the published
        // AIR apps compare it as a dot-prefixed lower-case string (e.g.
        // upLoadView's ['.ppt','.pptx','.pdf']), so it is emitted as "." + extension
        // lower-cased, "" when there is none.
        ['type', frGet('File', { kind: 'string' })],
        ['parent', frGet('File', fileT)],
        ['exists', frGet('File', { kind: 'bool' })],
        ['isDirectory', frGet('File', { kind: 'bool' })],
        // isSymbolicLink: lstat()/S_ISLNK on POSIX, FILE_ATTRIBUTE_REPARSE_POINT on
        // Windows (AIR reports true for NTFS junctions too). Note this is the ONE
        // File predicate that must NOT follow the link: isDirectory answers about
        // the TARGET, isSymbolicLink about the link itself. A recursive walk that
        // ignores it re-enters framework `Versions/Current` chains and reports an
        // inflated size (measured: ~/Library/Caches 7.6 GB -> 124 GB).
        ['isSymbolicLink', frGet('File', { kind: 'bool' })],
        ['isHidden', frGet('File', { kind: 'bool' })],
        // size: the file's length in bytes (AIR's File.size:Number). Measured
        // stat() rather than cached, so a file that grows on disk is seen
        // immediately. Measured on adl 51.4.1: a missing path THROWS #3003 (it does
        // NOT return 0 -- this comment said the opposite until the delete-alignment
        // measurement), a File with no nativePath throws #2037, and a directory
        // reports 0 rather than its own st_size.
        ['size', frGet('File', { kind: 'number' })],
        // spaceAvailable: free bytes on the volume holding the path (AIR 2). Real
        // filesystem query -- GetDiskFreeSpaceExA / statvfs(), see as_file_space_available
        // in emit.ts. 0 when the OS cannot resolve the path, and 0 for a path that
        // is neither a regular file nor a directory (measured: /dev/null is 0 while
        // a plain file reports its volume's figure).
        ['spaceAvailable', frGet('File', { kind: 'number' })],
        // creationDate / modificationDate: Date objects built from the file's
        // birth/modification time (milliseconds since the epoch, exactly st_birthtime
        // / st_mtim on this platform -- measured against `stat -f %B`). A missing
        // path throws #3003, a File with no path #2037. Directories answer too.
        ['creationDate', frGet('File', dateT)],
        ['modificationDate', frGet('File', dateT)],
        // creator / data: both null on a File (measured), even for a file that
        // exists: `creator` is the classic-Mac type and `data` is only filled by a
        // FileReference load, which a File never performs.
        ['creator', frGet('File', { kind: 'string' })],
        ['data', frGet('File', baT)],
        // icon: a flash.desktop.Icon for the file. This build has no icon
        // EXTRACTION (that is LaunchServices/Cocoa artwork), so the object exists
        // with an EMPTY bitmaps array and the member reports itself once on stderr
        // -- see File_get_icon in emit.ts, which never pretends to have artwork.
        ['icon', frGet('File', { kind: 'object', className: 'Icon' })],
        // downloaded: the "came from the network" flag. AIR keeps it in the
        // com.apple.quarantine xattr on macOS (measured: setting it makes a NEW File
        // for the same path report true, and setting it back to false does NOT clear
        // the flag), so this reads/writes that xattr.
        ['downloaded', frGet('File', { kind: 'bool' })],
        // isPackage / preventBackup (AIR macOS): a package is a directory
        // LaunchServices treats as one. Measured extension set on adl 51.4.1 --
        // .app/.bundle/.plugin/.kext/.xpc/.appex/.docset/.pkg are packages while
        // .framework/.lproj are NOT -- so this is a directory whose extension is in
        // that measured set (see as_file_is_package in emit.ts).
        ['isPackage', frGet('File', { kind: 'bool' })],
        // preventBackup: rw in AIR but a plain stored flag for us -- measured on
        // adl/macOS, assigning true then reading back answers FALSE (AIR only
        // honours the flag on iOS), so storing the value is the honest model.
        ['preventBackup', frGet('File', { kind: 'bool' })],
      ]),
      setters: new Map([
        // nativePath: the write half of the accessor pair (see the private field's
        // comment). AIR exposes it as a read-write property but implements it as a
        // setter: assigning normalises the string, and the argument must be an
        // absolute NATIVE path (#2004 for a relative one, #2007 for null).
        ['nativePath', frSet('File', 'String')],
        // url = "file:///..." -- AIR accepts ONLY the file scheme, decodes
        // percent-escapes (measured: file:///tmp/a%20b.txt -> /tmp/a b.txt), and
        // throws #2004 for anything else (http:, a bare word, "").
        ['url', frSet('File', 'String')],
        ['downloaded', frSet('File', 'Boolean')],
        ['preventBackup', frSet('File', 'Boolean')],
      ]),
      constructor: { params: [
        { name: 'path', type: 'String', defaultValue: { kind: 'Null' }, isRest: false },
      ] },
      superClass: 'FileReference',
      isFinal: true,
      implements: [],
      // flash.filesystem::File must round-trip getQualifiedClassName so the
      // Starling AssetManager can distinguish it from unsupported asset types.
      fqn: 'flash.filesystem::File',
    });
    // FileStream: a POSIX FILE* wrapper implementing the full IDataInput/IDataOutput
    // pair (pass B of the gap audit -- it used to expose only 7 of 30 members and
    // no interface at all).
    //
    // The measured adl 51.4.1 contract the C bodies follow (temp/fileaudit2/t.txt,
    // u.txt, x.txt):
    //   * endian = "bigEndian", objectEncoding = 3, readAhead = Infinity;
    //   * every read/write/bytesAvailable/truncate on a stream that is not open, or
    //     on the wrong side of it, throws Error #2029 ("This URLStream object does
    //     not have a stream opened.") -- a WRITE or APPEND handle has no read side;
    //   * position is settable on read/write/update (negative -> #2006) but #2037 on
    //     an APPEND stream, which always opens at end-of-file;
    //   * reads past EOF throw EOFError #2030 rather than returning a truncated
    //     value (readUTFBytes included);
    //   * truncate() cuts the file at `position` and needs a writable handle.
    const fsField = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'FileStream', isStatic: false, isConst: false, isAccessor: true });
    this.classMap.set('FileStream', {
      fields: new Map([
        ['_handle', { type: { kind: 'null' }, init: null, visibility: 'private', owner: 'FileStream', isStatic: false, isConst: false }],
        // Mode class of the open handle: 0 none, 1 read, 2 write, 3 append, 4
        // update. It decides which side of the stream is usable, which is what
        // #2029 is about.
        ['_mode', { type: { kind: 'int' }, init: null, visibility: 'private', owner: 'FileStream', isStatic: false, isConst: false }],
        ['_endian', fsField({ kind: 'string' })],
        ['_enc', fsField({ kind: 'uint' })],
        ['_ra', fsField({ kind: 'number' })],
      ]),
      methods: new Map([
        ['open', frMeth('FileStream', { kind: 'void' }, [
          { name: 'file', type: 'File', defaultValue: null, isRest: false },
          { name: 'fileMode', type: 'String', defaultValue: null, isRest: false },
        ])],
        ['openAsync', frMeth('FileStream', { kind: 'void' }, [
          { name: 'file', type: 'File', defaultValue: null, isRest: false },
          { name: 'fileMode', type: 'String', defaultValue: null, isRest: false },
        ])],
        ['close', frMeth('FileStream', { kind: 'void' }, [])],
        // truncate(): cut the file at the current position (needs a writable side).
        ['truncate', frMeth('FileStream', { kind: 'void' }, [])],
        ['readBoolean', frMeth('FileStream', { kind: 'bool' }, [])],
        ['readByte', frMeth('FileStream', { kind: 'int' }, [])],
        ['readBytes', frMeth('FileStream', { kind: 'void' }, [
          { name: 'bytes', type: 'ByteArray', defaultValue: null, isRest: false },
          { name: 'offset', type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
          { name: 'length', type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
        ])],
        ['readDouble', frMeth('FileStream', { kind: 'number' }, [])],
        ['readFloat', frMeth('FileStream', { kind: 'number' }, [])],
        ['readInt', frMeth('FileStream', { kind: 'int' }, [])],
        ['readMultiByte', frMeth('FileStream', { kind: 'string' }, [
          { name: 'length', type: 'uint', defaultValue: null, isRest: false },
          { name: 'charSet', type: 'String', defaultValue: null, isRest: false },
        ])],
        ['readObject', frMeth('FileStream', { kind: 'any' }, [])],
        ['readShort', frMeth('FileStream', { kind: 'int' }, [])],
        ['readUTF', frMeth('FileStream', { kind: 'string' }, [])],
        ['readUTFBytes', frMeth('FileStream', { kind: 'string' }, [{ name: 'length', type: 'uint', defaultValue: null, isRest: false }])],
        ['readUnsignedByte', frMeth('FileStream', { kind: 'uint' }, [])],
        ['readUnsignedInt', frMeth('FileStream', { kind: 'uint' }, [])],
        ['readUnsignedShort', frMeth('FileStream', { kind: 'uint' }, [])],
        ['writeBoolean', frMeth('FileStream', { kind: 'void' }, [{ name: 'value', type: 'Boolean', defaultValue: null, isRest: false }])],
        ['writeByte', frMeth('FileStream', { kind: 'void' }, [{ name: 'value', type: 'int', defaultValue: null, isRest: false }])],
        ['writeBytes', frMeth('FileStream', { kind: 'void' }, [
          { name: 'bytes', type: 'ByteArray', defaultValue: null, isRest: false },
          { name: 'offset', type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
          { name: 'length', type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
        ])],
        ['writeDouble', frMeth('FileStream', { kind: 'void' }, [{ name: 'value', type: 'Number', defaultValue: null, isRest: false }])],
        ['writeFloat', frMeth('FileStream', { kind: 'void' }, [{ name: 'value', type: 'Number', defaultValue: null, isRest: false }])],
        ['writeInt', frMeth('FileStream', { kind: 'void' }, [{ name: 'value', type: 'int', defaultValue: null, isRest: false }])],
        ['writeMultiByte', frMeth('FileStream', { kind: 'void' }, [
          { name: 'value', type: 'String', defaultValue: null, isRest: false },
          { name: 'charSet', type: 'String', defaultValue: null, isRest: false },
        ])],
        // The parameter must be `any`: IDataOutput's slot takes an as_value, and the
        // interface vtable stores ONE function-pointer type for every implementor.
        ['writeObject', frMeth('FileStream', { kind: 'void' }, [{ name: 'object', type: 'any', defaultValue: null, isRest: false }])],
        ['writeShort', frMeth('FileStream', { kind: 'void' }, [{ name: 'value', type: 'int', defaultValue: null, isRest: false }])],
        ['writeUTF', frMeth('FileStream', { kind: 'void' }, [{ name: 'value', type: 'String', defaultValue: null, isRest: false }])],
        ['writeUTFBytes', frMeth('FileStream', { kind: 'void' }, [{ name: 'value', type: 'String', defaultValue: null, isRest: false }])],
        ['writeUnsignedInt', frMeth('FileStream', { kind: 'void' }, [{ name: 'value', type: 'uint', defaultValue: null, isRest: false }])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        // bytesAvailable is uint on IDataInput; position/readAhead are Number on
        // FileStream (NOT uint -- the old model had position:uint, which silently
        // truncated >4 GB offsets).
        ['bytesAvailable', frGet('FileStream', { kind: 'uint' })],
        ['position', frGet('FileStream', { kind: 'number' })],
        ['endian', frGet('FileStream', { kind: 'string' })],
        ['objectEncoding', frGet('FileStream', { kind: 'uint' })],
        ['readAhead', frGet('FileStream', { kind: 'number' })],
      ]),
      setters: new Map([
        ['position', frSet('FileStream', 'Number')],
        ['endian', frSet('FileStream', 'String')],
        ['objectEncoding', frSet('FileStream', 'uint')],
        ['readAhead', frSet('FileStream', 'Number')],
      ]),
      constructor: { params: [] },
      superClass: 'EventDispatcher',
      isFinal: true,
      implements: ['IDataInput', 'IDataOutput'],
      fqn: 'flash.filesystem::FileStream',
    });
    // FileMode: constant strings passed to FileStream.open.
    const fmodec = (owner: string, value: string): FieldInfo => ({ type: { kind: 'string' }, init: { kind: 'Str', value }, visibility: 'public', owner, isStatic: true, isConst: true });
    this.classMap.set('FileMode', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map([
        ['READ', fmodec('FileMode', 'read')],
        ['WRITE', fmodec('FileMode', 'write')],
        ['APPEND', fmodec('FileMode', 'append')],
        ['UPDATE', fmodec('FileMode', 'update')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    // flash.filesystem.StorageVolume (NOT flash.desktop -- measured: the class lives
    // in flash.filesystem and `flash.desktop.StorageVolume` throws #1065). It is a
    // passive descriptor with six read-only members and a six-argument constructor
    // whose order is measured from the SDK: (rootDirectory, drive, isRemovable,
    // isWritable, fileSystemType, name).
    this.classMap.set('StorageVolume', {
      fields: new Map([
        ['_rootDirectory', frField('StorageVolume', fileT)],
        ['_drive', frField('StorageVolume', { kind: 'string' })],
        ['_removable', frField('StorageVolume', { kind: 'bool' })],
        ['_writable', frField('StorageVolume', { kind: 'bool' })],
        ['_fsType', frField('StorageVolume', { kind: 'string' })],
        ['_name', frField('StorageVolume', { kind: 'string' })],
      ]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['rootDirectory', frGet('StorageVolume', fileT)],
        ['drive', frGet('StorageVolume', { kind: 'string' })],
        ['isRemovable', frGet('StorageVolume', { kind: 'bool' })],
        ['isWritable', frGet('StorageVolume', { kind: 'bool' })],
        ['fileSystemType', frGet('StorageVolume', { kind: 'string' })],
        ['name', frGet('StorageVolume', { kind: 'string' })],
      ]),
      setters: new Map(),
      // The argument order is the DOCUMENTED one, and adl 51.4.1 answers it exactly
      // (measured: temp/fileaudit2/AF.as constructs ("/", "/", false, true, "apfs",
      // "Macintosh HD") and reads back drive "Macintosh HD", isRemovable true,
      // isWritable false, fileSystemType "apfs", name "/") -- i.e. name and drive
      // are the SECOND and LAST arguments, not the second and sixth the field order
      // here might suggest.
      constructor: { params: [
        { name: 'rootDirectory', type: 'File', defaultValue: null, isRest: false },
        { name: 'name', type: 'String', defaultValue: null, isRest: false },
        { name: 'isWritable', type: 'Boolean', defaultValue: null, isRest: false },
        { name: 'isRemovable', type: 'Boolean', defaultValue: null, isRest: false },
        { name: 'fileSystemType', type: 'String', defaultValue: null, isRest: false },
        { name: 'drive', type: 'String', defaultValue: null, isRest: false },
      ] },
      superClass: 'Object',
      isFinal: true,
      implements: [],
      fqn: 'flash.filesystem::StorageVolume',
    });
    // flash.events.StorageVolumeChangeEvent: the volume mount/unmount event. AIR's
    // constructor order and member set are measured (temp/fileaudit2/ab.txt):
    // (type, bubbles = false, cancelable = false, rootDirectory = null,
    // storageVolume = null), with the two constant strings below. `clone()` answers
    // another StorageVolumeChangeEvent carrying the same five values.
    this.classMap.set('StorageVolumeChangeEvent', {
      fields: new Map([
        ['_rootDirectory', frField('StorageVolumeChangeEvent', fileT)],
        ['_volume', frField('StorageVolumeChangeEvent', { kind: 'object', className: 'StorageVolume' })],
      ]),
      methods: new Map([
        ['clone', frMeth('StorageVolumeChangeEvent', { kind: 'object', className: 'Event' }, [])],
      ]),
      staticFields: new Map([
        ['STORAGE_VOLUME_MOUNT', { type: { kind: 'string' }, init: { kind: 'Str', value: 'storageVolumeMount' }, visibility: 'public', owner: 'StorageVolumeChangeEvent', isStatic: true, isConst: true }],
        ['STORAGE_VOLUME_UNMOUNT', { type: { kind: 'string' }, init: { kind: 'Str', value: 'storageVolumeUnmount' }, visibility: 'public', owner: 'StorageVolumeChangeEvent', isStatic: true, isConst: true }],
      ]),
      staticMethods: new Map(),
      getters: new Map([
        ['rootDirectory', frGet('StorageVolumeChangeEvent', fileT)],
        ['storageVolume', frGet('StorageVolumeChangeEvent', { kind: 'object', className: 'StorageVolume' })],
      ]),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        { name: 'bubbles', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        { name: 'cancelable', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        { name: 'rootDirectory', type: 'File', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'storageVolume', type: 'StorageVolume', defaultValue: { kind: 'Null' }, isRest: false },
      ] },
      superClass: 'Event',
      isFinal: true,
      implements: [],
      fqn: 'flash.events::StorageVolumeChangeEvent',
    });
    // Stage 41 constant classes: pure static String constants (zero runtime
    // dependency), mirroring the AIR SDK values verbatim.
    const stgc = (owner: string, value: string): FieldInfo => ({ type: { kind: 'string' }, init: { kind: 'Str', value }, visibility: 'public', owner, isStatic: true, isConst: true });
    const constClass = (name: string, consts: Record<string, string>): void => {
      const sf = new Map<string, FieldInfo>();
      for (const [k, v] of Object.entries(consts)) sf.set(k, stgc(name, v));
      this.classMap.set(name, {
        fields: new Map(), methods: new Map(), staticFields: sf, staticMethods: new Map(),
        getters: new Map(), setters: new Map(), constructor: { params: [] },
        superClass: 'Object', isFinal: false, implements: [],
      });
    };
    const intConstClass = (name: string, consts: Record<string, number>): void => {
      const sf = new Map<string, FieldInfo>();
      for (const [k, v] of Object.entries(consts)) sf.set(k, { type: { kind: 'int' }, init: { kind: 'Num', value: v, isInt: true }, visibility: 'public', owner: name, isStatic: true, isConst: true });
      this.classMap.set(name, {
        fields: new Map(), methods: new Map(), staticFields: sf, staticMethods: new Map(),
        getters: new Map(), setters: new Map(), constructor: { params: [] },
        superClass: 'Object', isFinal: false, implements: [],
      });
    };
    constClass('StageAlign', { TOP: 'T', BOTTOM: 'B', LEFT: 'L', RIGHT: 'R', TOP_LEFT: 'TL', TOP_RIGHT: 'TR', BOTTOM_LEFT: 'BL', BOTTOM_RIGHT: 'BR' });
    // NativeWindow token classes (阶段八十九·七十一). Values measured on adl:
    // Resize.NONE is the empty string, and the resize codes reuse the same
    // T/B/L/R/"BR" letters as StageAlign.
    constClass('NativeWindowSystemChrome', { STANDARD: 'standard', NONE: 'none', ALTERNATE: 'alternate' });
    constClass('NativeWindowType', { NORMAL: 'normal', UTILITY: 'utility', LIGHTWEIGHT: 'lightweight' });
    constClass('NativeWindowRenderMode', { AUTO: 'auto', DIRECT: 'direct', CPU: 'cpu', GPU: 'gpu' });
    constClass('NativeWindowDisplayState', { NORMAL: 'normal', MINIMIZED: 'minimized', MAXIMIZED: 'maximized' });
    constClass('NativeWindowResize', { NONE: '', TOP: 'T', BOTTOM: 'B', LEFT: 'L', RIGHT: 'R', TOP_LEFT: 'TL', TOP_RIGHT: 'TR', BOTTOM_LEFT: 'BL', BOTTOM_RIGHT: 'BR' });
    constClass('StageScaleMode', { EXACT_FIT: 'exactFit', SHOW_ALL: 'showAll', NO_BORDER: 'noBorder', NO_SCALE: 'noScale' });
    // flash.display.BlendMode: one String constant per mix operator (the values are
    // the operator names themselves, so no mapping table is needed here or in user
    // code). AIR's LAYER is group isolation rather than an operator.
    constClass('BlendMode', {
      NORMAL: 'normal', LAYER: 'layer', MULTIPLY: 'multiply', SCREEN: 'screen',
      LIGHTEN: 'lighten', DARKEN: 'darken', DIFFERENCE: 'difference', ADD: 'add',
      SUBTRACT: 'subtract', INVERT: 'invert', ALPHA: 'alpha', ERASE: 'erase',
      OVERLAY: 'overlay', HARDLIGHT: 'hardlight', SHADER: 'shader',
    });
    constClass('StageQuality', { LOW: 'low', MEDIUM: 'medium', HIGH: 'high', BEST: 'best' });
    // flash.net.IPVersion: the token class InterfaceAddress.ipVersion answers with
    // ("IPv4"/"IPv6", measured on adl 51.4.1).
    constClass('IPVersion', { IPV4: 'IPv4', IPV6: 'IPv6' });

    // ---- flash.data: local SQL database (phases A-D, docs/zh-cn/flash-data.md) --
    // The engine is the official SQLite amalgamation (AIR's PLAINTEXT databases ARE
    // standard SQLite files -- measured, host sqlite3 reads them back), so the
    // semantics are SQLite's, not a re-invention. The AS3 API layer below is
    // hand-written; its C is emitted only when a program actually references
    // flash.data (Emitter.usesSqlite), so a build that never touches a database
    // never compiles the 9 MB amalgamation. ENCRYPTION IS NOT IMPLEMENTED: a caller
    // that passes a key gets a LOUD failure and nothing is ever silently written as
    // plaintext (AGENTS.md 1.5).
    constClass('SQLMode', { CREATE: 'create', READ: 'read', UPDATE: 'update' });
    constClass('SQLColumnNameStyle', { DEFAULT: 'default', LONG: 'long', SHORT: 'short' });
    constClass('SQLTransactionLockType', { DEFERRED: 'deferred', EXCLUSIVE: 'exclusive', IMMEDIATE: 'immediate' });
    constClass('SQLCollationType', { BINARY: 'binary', NO_CASE: 'noCase' });
    {
      const objT = (c: string): CType => ({ kind: 'object', className: c });
      const sqf = (owner: string, t: CType, vis: 'public' | 'private' = 'private'): FieldInfo => ({ type: t, init: null, visibility: vis, owner, isStatic: false, isConst: false });
      const sp = (name: string, type: string, def: Expr | null = null): Param => ({ name, type, defaultValue: def, isRest: false });
      const sm = (owner: string, ret: CType, params: Param[] = []): MethodInfo => ({ returnType: ret, params, owner, visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
      const sg = (owner: string, ret: CType, isStatic = false): MethodInfo => ({ returnType: ret, params: [], owner, visibility: 'public', isStatic, isFinal: false, isGetter: true, isSetter: false });
      const ss = (owner: string, type: string): MethodInfo => ({ returnType: { kind: 'void' }, params: [sp('value', type)], owner, visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true });
      const nul: Expr = { kind: 'Null' };

      // SQLConnection: a sqlite3* handle plus the state AIR reports. Every other
      // value AIR exposes (pageSize / cacheSize / totalChanges / lastInsertRowID /
      // inTransaction) is read from the ENGINE on demand, because adl reports 0 or
      // false for all of them while the connection is not open (measured).
      this.classMap.set('SQLConnection', {
        fields: new Map<string, FieldInfo>([
          ['_db', sqf('SQLConnection', { kind: 'null' })],
          ['_connected', sqf('SQLConnection', { kind: 'bool' })],
          ['_autoCompact', sqf('SQLConnection', { kind: 'bool' })],
          ['_nameStyle', sqf('SQLConnection', { kind: 'string' })],
          // AIR's own "a transaction has been started" flag: begin()/setSavepoint()
          // set it, commit()/rollback() clear it. It is what separates the PLAIN
          // #3105 (no transaction at all) from a #3115 that comes from the engine
          // after a setSavepoint+releaseSavepoint (measured, temp/sql2 round 7).
          ['_sawTxn', sqf('SQLConnection', { kind: 'bool' })],
          // loadSchema() results, a FIFO queue: AIR's getSchemaResult() pops one
          // SQLSchemaResult per call and returns null once drained (measured).
          ['_schemaQueue', sqf('SQLConnection', { kind: 'array' })],
        ]),
        methods: new Map<string, MethodInfo>([
          ['open', sm('SQLConnection', { kind: 'void' }, [sp('reference', 'Object', nul), sp('openMode', 'String', { kind: 'Str', value: 'create' }), sp('autoCompact', 'Boolean', { kind: 'Bool', value: false }), sp('pageSize', 'int', { kind: 'Num', value: 1024, isInt: true }), sp('encryptionKey', 'ByteArray', nul)])],
          ['openAsync', sm('SQLConnection', { kind: 'void' }, [sp('reference', 'Object', nul), sp('openMode', 'String', { kind: 'Str', value: 'create' }), sp('responder', 'Object', nul), sp('autoCompact', 'Boolean', { kind: 'Bool', value: false }), sp('pageSize', 'int', { kind: 'Num', value: 1024, isInt: true }), sp('encryptionKey', 'ByteArray', nul)])],
          ['close', sm('SQLConnection', { kind: 'void' }, [sp('responder', 'Object', nul)])],
          ['begin', sm('SQLConnection', { kind: 'void' }, [sp('option', 'String', nul), sp('responder', 'Object', nul)])],
          ['commit', sm('SQLConnection', { kind: 'void' }, [sp('responder', 'Object', nul)])],
          ['rollback', sm('SQLConnection', { kind: 'void' }, [sp('responder', 'Object', nul)])],
          ['compact', sm('SQLConnection', { kind: 'void' }, [sp('responder', 'Object', nul)])],
          ['analyze', sm('SQLConnection', { kind: 'void' }, [sp('resourceName', 'String', nul), sp('responder', 'Object', nul)])],
          ['deanalyze', sm('SQLConnection', { kind: 'void' }, [sp('responder', 'Object', nul)])],
          ['cancel', sm('SQLConnection', { kind: 'void' }, [sp('responder', 'Object', nul)])],
          ['attach', sm('SQLConnection', { kind: 'void' }, [sp('name', 'String', nul), sp('reference', 'Object', nul), sp('responder', 'Object', nul), sp('encryptionKey', 'ByteArray', nul)])],
          ['detach', sm('SQLConnection', { kind: 'void' }, [sp('name', 'String', nul), sp('responder', 'Object', nul)])],
          ['loadSchema', sm('SQLConnection', { kind: 'void' }, [sp('type', 'Class', nul), sp('name', 'String', nul), sp('database', 'String', { kind: 'Str', value: 'main' }), sp('includeColumnSchema', 'Boolean', { kind: 'Bool', value: true }), sp('responder', 'Object', nul)])],
          ['getSchemaResult', sm('SQLConnection', objT('SQLSchemaResult'))],
          ['setSavepoint', sm('SQLConnection', { kind: 'void' }, [sp('name', 'String', nul), sp('responder', 'Object', nul)])],
          ['releaseSavepoint', sm('SQLConnection', { kind: 'void' }, [sp('name', 'String', nul), sp('responder', 'Object', nul)])],
          ['rollbackToSavepoint', sm('SQLConnection', { kind: 'void' }, [sp('name', 'String', nul), sp('responder', 'Object', nul)])],
          ['reencrypt', sm('SQLConnection', { kind: 'void' }, [sp('newEncryptionKey', 'ByteArray', nul), sp('responder', 'Object', nul)])],
        ]),
        staticFields: new Map(),
        staticMethods: new Map(),
        getters: new Map<string, MethodInfo>([
          ['autoCompact', sg('SQLConnection', { kind: 'bool' })],
          ['cacheSize', sg('SQLConnection', { kind: 'uint' })],
          ['columnNameStyle', sg('SQLConnection', { kind: 'string' })],
          ['connected', sg('SQLConnection', { kind: 'bool' })],
          ['inTransaction', sg('SQLConnection', { kind: 'bool' })],
          ['lastInsertRowID', sg('SQLConnection', { kind: 'number' })],
          ['pageSize', sg('SQLConnection', { kind: 'uint' })],
          ['totalChanges', sg('SQLConnection', { kind: 'number' })],
        ]),
        setters: new Map<string, MethodInfo>([
          ['cacheSize', ss('SQLConnection', 'uint')],
          ['columnNameStyle', ss('SQLConnection', 'String')],
        ]),
        staticGetters: new Map<string, MethodInfo>([
          ['isSupported', sg('SQLConnection', { kind: 'bool' }, true)],
        ]),
        constructor: { params: [] },
        superClass: 'EventDispatcher',
        isFinal: false,
        implements: [],
        reflectFqn: 'flash.data::SQLConnection',
      });

      // SQLStatement: text + parameters + connection, execution and result.
      // `parameters` is READ-ONLY in AIR (measured on adl 51.4.1: assigning it is a
      // compile error "property parameters is read-only"); callers mutate the Object
      // that the getter returns and reset it with clearParameters(). The result is a
      // FIFO QUEUE (`_queue`) because AIR's getResult() pops one SQLResult per call
      // and returns null once the queue is empty (measured: calling it twice in one
      // expression yields null the second time).
      this.classMap.set('SQLStatement', {
        fields: new Map<string, FieldInfo>([
          ['_conn', sqf('SQLStatement', objT('SQLConnection'))],
          ['_text', sqf('SQLStatement', { kind: 'string' })],
          ['_params', sqf('SQLStatement', objT('Object'))],
          ['_itemClass', sqf('SQLStatement', { kind: 'class' })],
          ['_executing', sqf('SQLStatement', { kind: 'bool' })],
          ['_complete', sqf('SQLStatement', { kind: 'bool' })],
          ['_queue', sqf('SQLStatement', { kind: 'array' })],
          ['_stmt', sqf('SQLStatement', { kind: 'null' })],
        ]),
        methods: new Map<string, MethodInfo>([
          ['execute', sm('SQLStatement', { kind: 'void' }, [sp('prefetch', 'int', { kind: 'Num', value: -1, isInt: true }), sp('responder', 'Object', nul)])],
          ['next', sm('SQLStatement', { kind: 'void' }, [sp('prefetch', 'int', { kind: 'Num', value: -1, isInt: true }), sp('responder', 'Object', nul)])],
          ['cancel', sm('SQLStatement', { kind: 'void' }, [sp('responder', 'Object', nul)])],
          ['clearParameters', sm('SQLStatement', { kind: 'void' })],
          ['getResult', sm('SQLStatement', objT('SQLResult'))],
        ]),
        staticFields: new Map(),
        staticMethods: new Map(),
        getters: new Map<string, MethodInfo>([
          ['executing', sg('SQLStatement', { kind: 'bool' })],
          ['parameters', sg('SQLStatement', objT('Object'))],
          ['sqlConnection', sg('SQLStatement', objT('SQLConnection'))],
          ['itemClass', sg('SQLStatement', { kind: 'class' })],
          ['text', sg('SQLStatement', { kind: 'string' })],
        ]),
        setters: new Map<string, MethodInfo>([
          ['sqlConnection', ss('SQLStatement', 'SQLConnection')],
          ['itemClass', ss('SQLStatement', 'Class')],
          ['text', ss('SQLStatement', 'String')],
        ]),
        constructor: { params: [] },
        superClass: 'EventDispatcher',
        isFinal: false,
        implements: [],
        reflectFqn: 'flash.data::SQLStatement',
      });

      // SQLResult: the outcome of one statement execution.
      this.classMap.set('SQLResult', {
        fields: new Map<string, FieldInfo>([
          ['_data', sqf('SQLResult', { kind: 'array' })],
          ['_rowsAffected', sqf('SQLResult', { kind: 'number' })],
          ['_complete', sqf('SQLResult', { kind: 'bool' })],
          ['_lastInsertRowID', sqf('SQLResult', { kind: 'number' })],
        ]),
        methods: new Map(),
        staticFields: new Map(),
        staticMethods: new Map(),
        getters: new Map<string, MethodInfo>([
          ['data', sg('SQLResult', { kind: 'array' })],
          ['rowsAffected', sg('SQLResult', { kind: 'number' })],
          ['complete', sg('SQLResult', { kind: 'bool' })],
          ['lastInsertRowID', sg('SQLResult', { kind: 'number' })],
        ]),
        setters: new Map(),
        constructor: { params: [
          sp('data', 'Array', nul),
          sp('rowsAffected', 'Number', { kind: 'Num', value: 0, isInt: false }),
          sp('complete', 'Boolean', { kind: 'Bool', value: true }),
          sp('lastInsertRowID', 'Number', { kind: 'Num', value: 0, isInt: false }),
        ] },
        superClass: 'Object',
        isFinal: false,
        implements: [],
        reflectFqn: 'flash.data::SQLResult',
      });

      // Schema classes (phase D). AIR's SQLSchema carries database/name/sql itself
      // (measured with describeType: the BASE class already exposes `sql`), and
      // SQLViewSchema extends SQLTableSchema rather than the base -- so a
      // `view is SQLTableSchema` cast holds, as it does under adl.
      const schemaSub = (name: string, parent: string, extraFields: Array<[string, CType]>, extraGetters: Array<[string, CType]>, ctor: Param[]): void => {
        this.classMap.set(name, {
          fields: new Map<string, FieldInfo>(extraFields.map(([n, t]) => [n, sqf(name, t)] as [string, FieldInfo])),
          methods: new Map(), staticFields: new Map(), staticMethods: new Map(),
          getters: new Map<string, MethodInfo>(extraGetters.map(([n, t]) => [n, sg(name, t)] as [string, MethodInfo])),
          setters: new Map(), constructor: { params: ctor }, superClass: parent, isFinal: false, implements: [],
          reflectFqn: `flash.data::${name}`,
        });
      };
      this.classMap.set('SQLSchema', {
        fields: new Map<string, FieldInfo>([
          ['_database', sqf('SQLSchema', { kind: 'string' })],
          ['_name', sqf('SQLSchema', { kind: 'string' })],
          ['_sql', sqf('SQLSchema', { kind: 'string' })],
        ]),
        methods: new Map(), staticFields: new Map(), staticMethods: new Map(),
        getters: new Map<string, MethodInfo>([
          ['database', sg('SQLSchema', { kind: 'string' })],
          ['name', sg('SQLSchema', { kind: 'string' })],
          ['sql', sg('SQLSchema', { kind: 'string' })],
        ]),
        setters: new Map(),
        constructor: { params: [sp('database', 'String', nul), sp('name', 'String', nul), sp('sql', 'String', nul)] },
        superClass: 'Object', isFinal: false, implements: [],
        reflectFqn: 'flash.data::SQLSchema',
      });
      schemaSub('SQLTableSchema', 'SQLSchema', [['_columns', { kind: 'array' }]], [['columns', { kind: 'array' }]],
        [sp('database', 'String', nul), sp('name', 'String', nul), sp('sql', 'String', nul), sp('columns', 'Array', nul)]);
      // SQLViewSchema re-declares the two getters (the vtable needs its own slots) but
      // inherits the fields, so the C bodies forward to the SQLTableSchema layout.
      schemaSub('SQLViewSchema', 'SQLTableSchema', [], [['columns', { kind: 'array' }], ['sql', { kind: 'string' }]],
        [sp('database', 'String', nul), sp('name', 'String', nul), sp('sql', 'String', nul), sp('columns', 'Array', nul)]);
      schemaSub('SQLIndexSchema', 'SQLSchema', [['_table', { kind: 'string' }]], [['table', { kind: 'string' }]],
        [sp('database', 'String', nul), sp('name', 'String', nul), sp('sql', 'String', nul), sp('table', 'String', nul)]);
      schemaSub('SQLTriggerSchema', 'SQLSchema', [['_table', { kind: 'string' }]], [['table', { kind: 'string' }]],
        [sp('database', 'String', nul), sp('name', 'String', nul), sp('sql', 'String', nul), sp('table', 'String', nul)]);
      this.classMap.set('SQLColumnSchema', {
        fields: new Map<string, FieldInfo>([
          ['_name', sqf('SQLColumnSchema', { kind: 'string' })],
          ['_primaryKey', sqf('SQLColumnSchema', { kind: 'bool' })],
          ['_allowNull', sqf('SQLColumnSchema', { kind: 'bool' })],
          ['_autoIncrement', sqf('SQLColumnSchema', { kind: 'bool' })],
          ['_dataType', sqf('SQLColumnSchema', { kind: 'string' })],
          ['_defaultCollationType', sqf('SQLColumnSchema', { kind: 'string' })],
        ]),
        methods: new Map(), staticFields: new Map(), staticMethods: new Map(),
        getters: new Map<string, MethodInfo>([
          ['name', sg('SQLColumnSchema', { kind: 'string' })],
          ['primaryKey', sg('SQLColumnSchema', { kind: 'bool' })],
          ['allowNull', sg('SQLColumnSchema', { kind: 'bool' })],
          ['autoIncrement', sg('SQLColumnSchema', { kind: 'bool' })],
          ['dataType', sg('SQLColumnSchema', { kind: 'string' })],
          ['defaultCollationType', sg('SQLColumnSchema', { kind: 'string' })],
        ]),
        setters: new Map(), constructor: { params: [
          sp('name', 'String', nul),
          sp('primaryKey', 'Boolean', { kind: 'Bool', value: false }),
          sp('allowNull', 'Boolean', { kind: 'Bool', value: true }),
          sp('autoIncrement', 'Boolean', { kind: 'Bool', value: false }),
          sp('dataType', 'String', nul),
          sp('defaultCollationType', 'String', { kind: 'Str', value: 'binary' }),
        ] }, superClass: 'Object', isFinal: false, implements: [],
        reflectFqn: 'flash.data::SQLColumnSchema',
      });
      this.classMap.set('SQLSchemaResult', {
        fields: new Map<string, FieldInfo>([
          ['_tables', sqf('SQLSchemaResult', { kind: 'array' })],
          ['_views', sqf('SQLSchemaResult', { kind: 'array' })],
          ['_indices', sqf('SQLSchemaResult', { kind: 'array' })],
          ['_triggers', sqf('SQLSchemaResult', { kind: 'array' })],
        ]),
        methods: new Map(), staticFields: new Map(), staticMethods: new Map(),
        getters: new Map<string, MethodInfo>([
          ['tables', sg('SQLSchemaResult', { kind: 'array' })],
          ['views', sg('SQLSchemaResult', { kind: 'array' })],
          ['indices', sg('SQLSchemaResult', { kind: 'array' })],
          ['triggers', sg('SQLSchemaResult', { kind: 'array' })],
        ]),
        setters: new Map(), constructor: { params: [
          sp('tables', 'Array', nul),
          sp('views', 'Array', nul),
          sp('indices', 'Array', nul),
          sp('triggers', 'Array', nul),
        ] }, superClass: 'Object', isFinal: false, implements: [],
        reflectFqn: 'flash.data::SQLSchemaResult',
      });

      // flash.events.SQLEvent / SQLUpdateEvent / SQLErrorEvent.
      const evConst = (owner: string, value: string): FieldInfo => ({ type: { kind: 'string' }, init: { kind: 'Str', value }, visibility: 'public', owner, isStatic: true, isConst: true });
      const evParams = (): Param[] => [
        sp('type', 'String', nul),
        sp('bubbles', 'Boolean', { kind: 'Bool', value: false }),
        sp('cancelable', 'Boolean', { kind: 'Bool', value: false }),
      ];
      this.classMap.set('SQLEvent', {
        fields: new Map(), methods: new Map(),
        staticFields: new Map<string, FieldInfo>(['OPEN', 'CLOSE', 'RESULT', 'BEGIN', 'COMMIT', 'ROLLBACK', 'ANALYZE', 'COMPACT', 'DEANALYZE', 'REENCRYPT', 'CANCEL', 'ATTACH', 'DETACH', 'SCHEMA', 'SET_SAVEPOINT', 'RELEASE_SAVEPOINT', 'ROLLBACK_TO_SAVEPOINT'].map((k) => {
          const v = k === 'SET_SAVEPOINT' ? 'setSavepoint' : k === 'RELEASE_SAVEPOINT' ? 'releaseSavepoint' : k === 'ROLLBACK_TO_SAVEPOINT' ? 'rollbackToSavepoint' : k.toLowerCase();
          return [k, evConst('SQLEvent', v)] as [string, FieldInfo];
        })),
        staticMethods: new Map(), getters: new Map(), setters: new Map(),
        constructor: { params: evParams() }, superClass: 'Event', isFinal: false, implements: [],
        reflectFqn: 'flash.events::SQLEvent',
      });
      this.classMap.set('SQLUpdateEvent', {
        fields: new Map<string, FieldInfo>([
          ['_rowID', sqf('SQLUpdateEvent', { kind: 'number' })],
          ['_table', sqf('SQLUpdateEvent', { kind: 'string' })],
        ]), methods: new Map(),
        staticFields: new Map<string, FieldInfo>([['INSERT', evConst('SQLUpdateEvent', 'insert')], ['DELETE', evConst('SQLUpdateEvent', 'delete')], ['UPDATE', evConst('SQLUpdateEvent', 'update')]]),
        staticMethods: new Map(),
        getters: new Map<string, MethodInfo>([['rowID', sg('SQLUpdateEvent', { kind: 'number' })], ['table', sg('SQLUpdateEvent', { kind: 'string' })]]),
        setters: new Map(),
        constructor: { params: [sp('type', 'String', nul), sp('bubbles', 'Boolean', { kind: 'Bool', value: false }), sp('cancelable', 'Boolean', { kind: 'Bool', value: false }), sp('rowID', 'Number', { kind: 'Num', value: 0, isInt: false }), sp('table', 'String', nul)] },
        superClass: 'Event', isFinal: false, implements: [], reflectFqn: 'flash.events::SQLUpdateEvent',
      });
      this.classMap.set('SQLErrorEvent', {
        fields: new Map<string, FieldInfo>([['_error', sqf('SQLErrorEvent', objT('SQLError'))]]),
        methods: new Map(),
        staticFields: new Map<string, FieldInfo>([['ERROR', evConst('SQLErrorEvent', 'error')]]),
        staticMethods: new Map(),
        getters: new Map<string, MethodInfo>([['error', sg('SQLErrorEvent', objT('SQLError'))]]),
        setters: new Map(),
        constructor: { params: [sp('type', 'String', nul), sp('bubbles', 'Boolean', { kind: 'Bool', value: false }), sp('cancelable', 'Boolean', { kind: 'Bool', value: false }), sp('error', 'Object', nul)] },
        // AIR's SQLErrorEvent extends ErrorEvent (measured with describeType:
        // "flash.events::SQLErrorEvent extends flash.events::ErrorEvent"), and its
        // inherited text/errorID carry the error's message and id (measured on adl:
        // text="Error #3125: Unable to open the database file.", errorID=3125).
        superClass: 'ErrorEvent', isFinal: false, implements: [], reflectFqn: 'flash.events::SQLErrorEvent',
      });
    }
    // flash.display.PixelSnapping: the three String values for Bitmap.pixelSnapping
    // (values verified against the AIR 3.0 reference, which also documents
    // PixelSnapping.AUTO as the property's default -- see the Bitmap field below).
    constClass('PixelSnapping', { ALWAYS: 'always', AUTO: 'auto', NEVER: 'never' });
    constClass('StageDisplayState', { NORMAL: 'normal', FULL_SCREEN: 'fullScreen', FULL_SCREEN_INTERACTIVE: 'fullScreenInteractive' });
    constClass('TextFieldAutoSize', { NONE: 'none', LEFT: 'left', RIGHT: 'right', CENTER: 'center' });
    // flash.text.TextFieldType (stage 94·7). Values measured on adl 51.4.1
    // (temp/editprobe): TextFieldType.INPUT == "input" and DYNAMIC == "dynamic",
    // and a fresh TextField reports type == "dynamic".
    constClass('TextFieldType', { DYNAMIC: 'dynamic', INPUT: 'input' });
    constClass('AntiAliasType', { NORMAL: 'normal', ADVANCED: 'advanced' });
    constClass('TextFormatAlign', { LEFT: 'left', RIGHT: 'right', CENTER: 'center', JUSTIFY: 'justify' });
    constClass('TouchPhase', { BEGAN: 'began', MOVED: 'moved', ENDED: 'ended', STATIONARY: 'stationary', HOVER: 'hover' });
    constClass('MouseCursor', { AUTO: 'auto', ARROW: 'arrow', BUTTON: 'button', HAND: 'hand', IBEAM: 'ibeam' });
    // flash.ui.KeyboardType (the values Keyboard.physicalKeyboardType reports).
    constClass('KeyboardType', { ALPHANUMERIC: 'alphanumeric', KEYPAD: 'keypad', NONE: 'none' });
    // flash.desktop.SystemIdleMode (the values NativeApplication.systemIdleMode takes).
    constClass('SystemIdleMode', { KEEP_AWAKE: 'keepAwake', NORMAL: 'normal' });
    // flash.desktop.NotificationType (the values NativeWindow.notifyUser takes). AIR
    // declares exactly these two (no WARNING -- that is a Flash-Player-era spelling).
    constClass('NotificationType', { INFORMATIONAL: 'informational', CRITICAL: 'critical' });
    // Stage 110 (away3d-core walls): drawing-style / culling / orientation /
    // shader-precision constant classes. Every value measured on adl 51.4.1
    // (temp/constprobe/adl.txt), e.g. CapsStyle.NONE == "none".
    constClass('CapsStyle', { NONE: 'none', ROUND: 'round', SQUARE: 'square' });
    constClass('LineScaleMode', { NONE: 'none', NORMAL: 'normal', VERTICAL: 'vertical', HORIZONTAL: 'horizontal' });
    constClass('TriangleCulling', { NONE: 'none', POSITIVE: 'positive', NEGATIVE: 'negative' });
    // flash.geom.Orientation3D: the strings Matrix3D.decompose/recompose accept.
    constClass('Orientation3D', { AXIS_ANGLE: 'axisAngle', EULER_ANGLES: 'eulerAngles', QUATERNION: 'quaternion' });
    constClass('ShaderPrecision', { FAST: 'fast', FULL: 'full' });
    // ---- flash.net.SharedObject (stage 89·40) ----
    // Local shared objects persisted under applicationStorageDirectory. AIR's own
    // container is an AMF3 ".sol" file; this subset persists JSON through the
    // existing JSON codec, so the byte format differs while the AS3 semantics
    // (data / flush / clear / size / instance identity) are preserved. Only the
    // local half is implemented: getRemote/connect/send need a Flash Media
    // Server, so they fail loudly instead of silently pretending (see emit.ts).
    // AIR values confirmed with adl 51.4.1: ObjectEncoding.AMF0=0, AMF3=3,
    // DEFAULT=3, defaultObjectEncoding=3, preventBackup=false, and
    // SharedObjectFlushStatus.FLUSHED="flushed" / PENDING="pending".
    intConstClass('ObjectEncoding', { AMF0: 0, AMF3: 3, DEFAULT: 3 });
    constClass('SharedObjectFlushStatus', { FLUSHED: 'flushed', PENDING: 'pending' });
    const sog = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'SharedObject', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    const sos = (pt: ASType): MethodInfo => ({ returnType: { kind: 'void' }, params: [{ name: 'value', type: pt, defaultValue: null, isRest: false }], owner: 'SharedObject', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true });
    const som = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'SharedObject', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    const sosm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'SharedObject', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: false });
    const sosg = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'SharedObject', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false });
    const soss = (pt: ASType): MethodInfo => ({ returnType: { kind: 'void' }, params: [{ name: 'value', type: pt, defaultValue: null, isRest: false }], owner: 'SharedObject', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: true });
    this.classMap.set('SharedObject', {
      // No AS3-visible instance fields: data/size/client/objectEncoding are
      // accessors and the persisted table lives in a C-runtime-only slot that the
      // props reflection table marks for the GC (see emit.ts emitPropTables).
      fields: new Map(),
      methods: new Map([
        ['flush', som({ kind: 'string' }, [{ name: 'minDiskSpace', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false }])],
        ['clear', som({ kind: 'void' }, [])],
        ['close', som({ kind: 'void' }, [])],
        // connect/send target a remote object; the C bodies throw. Parameters are
        // typed '*' because NetConnection is not part of the subset.
        ['connect', som({ kind: 'void' }, [
          { name: 'myConnection', type: 'any', defaultValue: null, isRest: false },
          { name: 'params', type: 'any', defaultValue: { kind: 'Null' }, isRest: false },
        ])],
        // send's rest parameter is typed Array so the typed call path (which
        // materialises the trailing arguments with as_array_make) and the C
        // signature agree; the body throws.
        ['send', som({ kind: 'void' }, [{ name: 'arguments', type: 'Array', defaultValue: null, isRest: true }])],
        ['setDirty', som({ kind: 'void' }, [{ name: 'propertyName', type: 'String', defaultValue: null, isRest: false }])],
        ['setProperty', som({ kind: 'void' }, [
          { name: 'propertyName', type: 'String', defaultValue: null, isRest: false },
          { name: 'value', type: 'any', defaultValue: { kind: 'Null' }, isRest: false },
        ])],
      ]),
      // _cache holds the already-handed-out instances so repeated getLocal() calls
      // for one name return the SAME object (AIR behaviour, adl-verified). As a
      // declared static field it is a GC permanent root, so a cached object can
      // never be collected while the process still hands it out.
      staticFields: new Map([
        ['_cache', { type: { kind: 'array' }, init: null, visibility: 'private', owner: 'SharedObject', isStatic: true, isConst: false }],
      ]),
      staticMethods: new Map([
        ['getLocal', sosm({ kind: 'object', className: 'SharedObject' }, [
          { name: 'name', type: 'String', defaultValue: null, isRest: false },
          { name: 'localPath', type: 'String', defaultValue: { kind: 'Null' }, isRest: false },
          { name: 'secure', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        ])],
        ['getRemote', sosm({ kind: 'object', className: 'SharedObject' }, [
          { name: 'name', type: 'String', defaultValue: null, isRest: false },
          { name: 'remotePath', type: 'String', defaultValue: { kind: 'Null' }, isRest: false },
          { name: 'persistence', type: 'any', defaultValue: { kind: 'Bool', value: false }, isRest: false },
          { name: 'secure', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        ])],
      ]),
      getters: new Map([
        ['data', sog({ kind: 'object', className: 'Object' })],
        ['size', sog({ kind: 'uint' })],
        ['client', sog({ kind: 'object', className: 'Object' })],
        ['objectEncoding', sog({ kind: 'uint' })],
      ]),
      // data is read-only in AIR (mxmlc rejects `so.data = x`), so it has no
      // setter here either. fps is write-only (it only throttles uploads to a
      // server, which does not exist for a local object).
      setters: new Map([
        ['client', sos('Object')],
        ['objectEncoding', sos('uint')],
        ['fps', sos('Number')],
      ]),
      staticGetters: new Map([
        ['defaultObjectEncoding', sosg({ kind: 'uint' })],
        ['preventBackup', sosg({ kind: 'bool' })],
      ]),
      staticSetters: new Map([
        ['defaultObjectEncoding', soss('uint')],
        ['preventBackup', soss('Boolean')],
      ]),
      constructor: { params: [] },
      superClass: 'EventDispatcher',
      isFinal: false,
      implements: [],
      // AIR reports flash.net::SharedObject, and the sealed-property error message
      // for an undeclared property (ReferenceError #1056) quotes this form.
      fqn: 'flash.net::SharedObject',
    });
    // built-in mouse/keyboard/focus event types (flash.events). Each extends Event,
    // so the base fields (type/bubbles/cancelable/target/...) are inherited.
    const mef = (t: CType, owner: string): FieldInfo => ({ type: t, init: null, visibility: 'public', owner, isStatic: false, isConst: false });
    const mec = (owner: string, value: string): FieldInfo => ({ type: { kind: 'string' }, init: { kind: 'Str', value }, visibility: 'public', owner, isStatic: true, isConst: true });
    const meBool = (name: string, def: boolean): Param => ({ name, type: 'Boolean', defaultValue: { kind: 'Bool', value: def }, isRest: false });
    // flash.events.StatusEvent (AIR native-extension surface). An ANE hands status
    // notifications back to AS3 as a StatusEvent whose `code`/`level` are the two
    // Strings the native side passes to FREDispatchStatusEventAsync. The shape is
    // the AIR one: extends Event, one constant, the two String fields, and
    // updateAfterEvent() (a rendering no-op on native, measured inert there too).
    this.classMap.set('StatusEvent', {
      fields: new Map([
        ['code', mef({ kind: 'string' }, 'StatusEvent')],
        ['level', mef({ kind: 'string' }, 'StatusEvent')],
      ]),
      methods: new Map([
        ['updateAfterEvent', { returnType: { kind: 'void' }, params: [], owner: 'StatusEvent', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      staticFields: new Map([
        ['STATUS', mec('StatusEvent', 'status')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        { name: 'bubbles', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        { name: 'cancelable', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        { name: 'code', type: 'String', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'level', type: 'String', defaultValue: { kind: 'Null' }, isRest: false },
      ] },
      superClass: 'Event',
      isFinal: false,
      implements: [],
      fqn: 'flash.events::StatusEvent',
    });
    // flash.external.ExtensionContext (AIR native-extension bridge, stage 135; the
    // AS3 half of an ANE). createExtensionContext() resolves the extension by id
    // and hands back a context whose call() reaches the native side, whose
    // getExtensionDirectory() locates its bundled files, and which dispatches
    // StatusEvent. The member list is AIR's, and only AIR's: actionScriptData is a
    // real property and call()/dispose() are the real bridge when the build has a
    // FRE host (see fre.ts and the ASC_HAVE_FRE bodies in emit.ts). With no --ane
    // the bodies degrade to a reported no-op rather than a fake success (§1.5).
    //
    // `extensionID` is deliberately NOT modelled. It looks like it should exist --
    // the class is created FROM an extension id -- but AIR does not have it, and
    // every case here must match AIR rather than intuition: the language reference
    // lists exactly actionScriptData / functions / knownExtensions, mxmlc rejects
    // `ctx.extensionID` as a possibly-undefined property, and reading it at run
    // time under adl throws "Error #1069: Property extensionID not found on
    // flash.external.ExtensionContext". Modelling it would let a program compile
    // here that mxmlc refuses, which is a divergence in the wrong direction.
    // The AIR 50.0 additions (functions, knownExtensions, getExtensionInfo,
    // loadExtension) are not modelled either -- see TODO.md 遗留待开发.
    const ecObj = (): CType => ({ kind: 'object', className: 'Object' });
    this.classMap.set('ExtensionContext', {
      fields: new Map([
        ['actionScriptData', { type: ecObj(), init: null, visibility: 'public', owner: 'ExtensionContext', isStatic: false, isConst: false }],
      ]),
      methods: new Map([
        ['call', { returnType: { kind: 'any' }, params: [
          { name: 'functionName', type: 'String', defaultValue: null, isRest: false },
          { name: 'args', type: 'Array', defaultValue: null, isRest: true },
        ], owner: 'ExtensionContext', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        ['dispose', { returnType: { kind: 'void' }, params: [], owner: 'ExtensionContext', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      staticFields: new Map(),
      staticMethods: new Map([
        ['createExtensionContext', { returnType: { kind: 'object', className: 'ExtensionContext' }, params: [
          { name: 'extensionID', type: 'String', defaultValue: null, isRest: false },
          { name: 'contextType', type: 'String', defaultValue: null, isRest: false },
        ], owner: 'ExtensionContext', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: false }],
        ['getExtensionDirectory', { returnType: { kind: 'object', className: 'File' }, params: [
          { name: 'extensionID', type: 'String', defaultValue: null, isRest: false },
        ], owner: 'ExtensionContext', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'extensionID', type: 'String', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'contextType', type: 'String', defaultValue: { kind: 'Null' }, isRest: false },
      ] },
      superClass: 'EventDispatcher',
      isFinal: true,
      implements: [],
      fqn: 'flash.external::ExtensionContext',
    });
    // ---- AIR shell classes (stage 136) -----------------------------------------
    //
    // The AIR surface a real project imports but this build has no backend for.
    // Each is registered with its AIR API shape (constructor parameter order,
    // fields, constants) and marked `shell`, so emit.ts can generate a
    // compilable body for it (see emitShellClasses). The point is that the
    // project's OWN sources keep type-checking and compiling instead of dying on
    // "unknown type flash.desktop.NativeProcess" — the runtime behavior behind
    // them is honestly absent (isSupported = false, methods no-op + warn), never
    // silently wrong. See README-CN.md "Shell classes" and docs/zh-cn/enhancements.md.
    const shObj = (cls: string): CType => ({ kind: 'object', className: cls });
    const shBoolP = (name: string, def: boolean): Param => ({ name, type: 'Boolean', defaultValue: { kind: 'Bool', value: def }, isRest: false });
    const shNumP = (name: string, def: number): Param => ({ name, type: 'Number', defaultValue: { kind: 'Num', value: def, isInt: false }, isRest: false });
    const shIntP = (name: string, def: number): Param => ({ name, type: 'int', defaultValue: { kind: 'Num', value: def, isInt: true }, isRest: false });
    const shUintP = (name: string, def: number): Param => ({ name, type: 'uint', defaultValue: { kind: 'Num', value: def, isInt: true }, isRest: false });
    const shNullP = (name: string, type: string): Param => ({ name, type, defaultValue: { kind: 'Null' }, isRest: false });
    const shReq = (name: string, type: string): Param => ({ name, type, defaultValue: null, isRest: false });
    // AIR-REQUIRED parameter: no default, so omitting the argument is a CodegenError
    // just like in AIR (`mxmlc` 51.4.1 refuses `g.moveTo(1)`). The stage-195 arity
    // audit moved every built-in parameter onto this helper or `gopt` after
    // measuring each call shape against `mxmlc`; the numeric `gnum`/`gegnum`
    // helpers used to hand out `0` defaults that AIR does not have.
    const greq = (name: string, type: string = 'Number'): Param => ({ name, type, defaultValue: null, isRest: false });
    // OPTIONAL parameter carrying AIR's documented default value: `mxmlc` accepts the
    // call with this argument omitted, so the emitted C must pass this value.
    const gopt = (name: string, type: string, def: Expr): Param => ({ name, type, defaultValue: def, isRest: false });
    const shMethod = (owner: string, ret: CType, params: Param[], isStatic = false): MethodInfo => ({ returnType: ret, params, owner, visibility: 'public', isStatic, isFinal: false, isGetter: false, isSetter: false });
    const shConst = (owner: string, value: string): FieldInfo => ({ type: { kind: 'string' }, init: { kind: 'Str', value }, visibility: 'public', owner, isStatic: true, isConst: true });
    const shField = (owner: string, t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner, isStatic: false, isConst: false });
    const shell = (
      name: string,
      fqnName: string,
      superClass: string,
      fields: Array<[string, CType]>,
      constants: Array<[string, string]>,
      ctor: Param[],
      methods: Array<[string, CType, Param[]]> = [],
      staticMethods: Array<[string, CType, Param[]]> = [],
      staticGetters: Array<[string, CType]> = [],
      staticBools: string[] = [],
    ): void => {
      this.classMap.set(name, {
        fields: new Map(fields.map(([n, t]) => [n, shField(name, t)] as [string, FieldInfo])),
        methods: new Map(methods.map(([n, r, p]) => [n, shMethod(name, r, p)] as [string, MethodInfo])),
        staticFields: new Map([
          ...constants.map(([n, v]) => [n, shConst(name, v)] as [string, FieldInfo]),
          ...staticBools.map((n) => [n, { type: { kind: 'bool' } as CType, init: { kind: 'Bool', value: false } as Expr, visibility: 'public', owner: name, isStatic: true, isConst: true } as FieldInfo] as [string, FieldInfo]),
        ]),
        staticMethods: new Map(staticMethods.map(([n, r, p]) => [n, shMethod(name, r, p, true)] as [string, MethodInfo])),
        getters: new Map(),
        setters: new Map(),
        staticGetters: new Map(staticGetters.map(([n, r]) => [n, { returnType: r, params: [], owner: name, visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false } as MethodInfo] as [string, MethodInfo])),
        constructor: { params: ctor },
        superClass,
        isFinal: false,
        implements: [],
        fqn: fqnName,
        shell: true,
      } as ClassInfo);
    };
    // flash.display.JPEGEncoderOptions / PNGEncoderOptions: the compressor argument
    // of BitmapData.encode. Both are plain option bundles in AIR. adl 51.4.1 measured
    // (temp/jpegprobe/): JPEGEncoderOptions.quality is a **uint** defaulting to **80**
    // (not 50); the constructor does NOT range-check (new JPEGEncoderOptions(-5) reads
    // back 4294967291), encode itself raises #2006 when quality > 100. PNG is real via
    // SkPngEncoder (stage 421), JPEG via the libjpeg-turbo C API (stage 422 A2).
    shell('JPEGEncoderOptions', 'flash.display::JPEGEncoderOptions', 'Object',
      [['quality', { kind: 'uint' }]],
      [],
      [shUintP('quality', 80)],
      []);
    shell('PNGEncoderOptions', 'flash.display::PNGEncoderOptions', 'Object',
      [['fastCompression', { kind: 'bool' }]],
      [],
      [shBoolP('fastCompression', false)],
      []);
    // flash.net.FileFilter: the file-chooser filter (a description plus a
    // semicolon-separated extension list). A REAL class now, not a shell: adl's
    // describeType shows exactly three read-write members (description, extension,
    // macType) and a THREE-argument constructor -- the older shell also declared
    // `winType` and `name`, and a `clone()` that AIR 51.4 does not have at all
    // (mxmlc rejects `ff.clone()`: measured, temp/fileaudit2/AA.as). Both invented
    // members are gone.
    this.classMap.set('FileFilter', {
      fields: new Map([
        ['description', { type: { kind: 'string' }, init: null, visibility: 'public', owner: 'FileFilter', isStatic: false, isConst: false }],
        ['extension', { type: { kind: 'string' }, init: null, visibility: 'public', owner: 'FileFilter', isStatic: false, isConst: false }],
        ['macType', { type: { kind: 'string' }, init: null, visibility: 'public', owner: 'FileFilter', isStatic: false, isConst: false }],
      ]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'description', type: 'String', defaultValue: null, isRest: false },
        { name: 'extension', type: 'String', defaultValue: null, isRest: false },
        { name: 'macType', type: 'String', defaultValue: { kind: 'Null' }, isRest: false },
      ] },
      superClass: 'Object',
      isFinal: true,
      implements: [],
      fqn: 'flash.net::FileFilter',
    });
    // flash.events.FileListEvent: File.getDirectoryListingAsync()'s result. AIR
    // 51.4 declares exactly two constants and ONE member (`files:Array`); the
    // `directory` accessor this shell used to declare is not in the 51.4 SDK at all
    // (describeType: temp/fileaudit2/desc.txt), and the constructor takes four
    // parameters, not five.
    shell('FileListEvent', 'flash.events::FileListEvent', 'Event',
      [['files', { kind: 'array' }]],
      [['DIRECTORY_LISTING', 'directoryListing'], ['SELECT_MULTIPLE', 'selectMultiple']],
      [shReq('type', 'String'), shBoolP('bubbles', false), shBoolP('cancelable', false), shNullP('files', 'Array')],
      [['clone', shObj('Event'), []]]);
    // flash.events.NativeWindowBoundsEvent: NativeWindow move/resize.
    shell('NativeWindowBoundsEvent', 'flash.events::NativeWindowBoundsEvent', 'Event',
      [['beforeBounds', shObj('Rectangle')], ['afterBounds', shObj('Rectangle')]],
      [['MOVE', 'move'], ['MOVING', 'moving'], ['RESIZE', 'resize'], ['RESIZING', 'resizing']],
      [shReq('type', 'String'), shBoolP('bubbles', false), shBoolP('cancelable', false), shNullP('beforeBounds', 'Rectangle'), shNullP('afterBounds', 'Rectangle')],
      [['clone', shObj('Event'), []]]);
    // flash.events.NativeWindowDisplayStateEvent: minimize/maximize/restore.
    // Both halves of the pair exist (CHANGING before, CHANGE after). The constant
    // NAMES are the long ones: `NativeWindowDisplayStateEvent.DISPLAY_STATE_CHANGE`
    // / `.DISPLAY_STATE_CHANGING` are what mxmlc 51.4.1 accepts, and a program
    // written against the short forms (CHANGE/CHANGING) or against the
    // NativeWindowDisplayState strings (NORMAL/MINIMIZED/MAXIMIZED, which live on
    // that OTHER class) does not compile -- all measured in temp/nwmac/cstest.
    shell('NativeWindowDisplayStateEvent', 'flash.events::NativeWindowDisplayStateEvent', 'Event',
      [['beforeDisplayState', { kind: 'string' }], ['afterDisplayState', { kind: 'string' }]],
      [['DISPLAY_STATE_CHANGING', 'displayStateChanging'], ['DISPLAY_STATE_CHANGE', 'displayStateChange']],
      [shReq('type', 'String'), shBoolP('bubbles', false), shBoolP('cancelable', false), shNullP('beforeDisplayState', 'String'), shNullP('afterDisplayState', 'String')],
      [['clone', shObj('Event'), []]]);
    // flash.events.InvokeEvent: the AIR "launch with a document/argument" event.
    shell('InvokeEvent', 'flash.events::InvokeEvent', 'Event',
      [['arguments', { kind: 'array' }], ['currentDirectory', shObj('File')], ['reason', { kind: 'string' }]],
      [['INVOKE', 'invoke']],
      [shReq('type', 'String'), shBoolP('bubbles', false), shBoolP('cancelable', false)],
      [['clone', shObj('Event'), []]]);
    // flash.events.LocationChangeEvent: StageWebView navigation.
    shell('LocationChangeEvent', 'flash.events::LocationChangeEvent', 'Event',
      [['location', { kind: 'string' }]],
      [['LOCATION_CHANGE', 'locationChange']],
      [shReq('type', 'String'), shBoolP('bubbles', false), shBoolP('cancelable', false), { name: 'location', type: 'String', defaultValue: { kind: 'Str', value: '' }, isRest: false }],
      [['clone', shObj('Event'), []]]);
    // AIR SDK 51.4.1 describeType + constructor probe (desktop interaction M0).
    shell('NativeDragOptions', 'flash.desktop::NativeDragOptions', 'Object',
      [['allowCopy', { kind: 'bool' }], ['allowMove', { kind: 'bool' }], ['allowLink', { kind: 'bool' }]], [], [],
      [['toString', { kind: 'string' }, []]]);
    constClass('NativeDragActions', { COPY: 'copy', MOVE: 'move', LINK: 'link', NONE: 'none' });
    shell('NativeDragEvent', 'flash.events::NativeDragEvent', 'MouseEvent',
      [['allowedActions', shObj('NativeDragOptions')], ['clipboard', shObj('Clipboard')],
       ['dropAction', { kind: 'string' }], ['controlKey', { kind: 'bool' }], ['commandKey', { kind: 'bool' }]],
      [['NATIVE_DRAG_COMPLETE', 'nativeDragComplete'], ['NATIVE_DRAG_DROP', 'nativeDragDrop'],
       ['NATIVE_DRAG_ENTER', 'nativeDragEnter'], ['NATIVE_DRAG_EXIT', 'nativeDragExit'],
       ['NATIVE_DRAG_OVER', 'nativeDragOver'], ['NATIVE_DRAG_START', 'nativeDragStart'], ['NATIVE_DRAG_UPDATE', 'nativeDragUpdate']],
      [shReq('type', 'String'), shBoolP('bubbles', false), shBoolP('cancelable', true),
       shNumP('localX', NaN), shNumP('localY', NaN), shNullP('relatedObject', 'InteractiveObject'),
       shNullP('clipboard', 'Clipboard'), shNullP('allowedActions', 'NativeDragOptions'), shNullP('dropAction', 'String'),
       shBoolP('controlKey', false), shBoolP('altKey', false), shBoolP('shiftKey', false), shBoolP('commandKey', false)],
      [['clone', shObj('Event'), []]]);
    // flash.events.SampleDataEvent: the microphone/sound sample callback.
    shell('SampleDataEvent', 'flash.events::SampleDataEvent', 'Event',
      [['data', shObj('ByteArray')], ['position', { kind: 'number' }]],
      [['SAMPLE_DATA', 'sampleData']],
      [shReq('type', 'String'), shBoolP('bubbles', false), shBoolP('cancelable', false), shNumP('position', 0), shNullP('data', 'ByteArray')],
      [['clone', shObj('Event'), []]]);
    // flash.events.NativeProcessExitEvent: NativeProcess termination.
    //
    // `exitCode` is the ONLY member AIR 51.4.1 declares here (`mxmlc`: "[NativeProcessExitEvent]
    // 上可能未定义 process"), so the `process` field the earlier shape carried was
    // invented and is gone. Everything a listener needs is on the target, which
    // EventDispatcher sets to the NativeProcess itself.
    shell('NativeProcessExitEvent', 'flash.events::NativeProcessExitEvent', 'Event',
      [['exitCode', { kind: 'number' }]],
      [['EXIT', 'exit']],
      [shReq('type', 'String'), shBoolP('bubbles', false), shBoolP('cancelable', false),
       shNumP('exitCode', 0)],
      [['clone', shObj('Event'), []]]);
    // flash.desktop.NativeProcessStartupInfo: the launcher descriptor.
    //
    // MEASURED SHAPE (mxmlc 51.4.1, temp/npa/air/Members.as): only `executable`,
    // `workingDirectory` and `arguments` exist. `environment` and the three
    // `standardInput/Output/Error` redirections the AIR *guide* mentions are NOT in
    // the 51.4 class (introduced in later SDKs); declaring them here made a program
    // that sets them compile and silently do nothing, which is the one thing this
    // project refuses to do. `arguments` is a Vector.<String> that starts EMPTY, and
    // the two File properties start null.
    //
    // The two File setters VALIDATE, because AIR validates (temp/npa/air/NP.as):
    //   * a File that does not exist  -> ArgumentError #3214 "NativeProcessStartupInfo.executable
    //     does not specify a valid executable file."
    //   * a File that is not a directory -> ArgumentError #3215 "NativeProcessStartupInfo.workingDirectory
    //     does not specify a valid directory."
    // Both are thrown AT THE SETTER, and null is #3214 as well (that is how AIR reads
    // "no executable").
    shell('NativeProcessStartupInfo', 'flash.desktop::NativeProcessStartupInfo', 'Object',
      [['arguments', { kind: 'vector', elem: { kind: 'string' } }]],
      [],
      []);
    // The two hidden slots + the accessor pairs that front them. They are installed
    // here rather than in the `fields` argument above because shell() wraps every
    // entry as a PUBLIC field, and these must stay invisible to AS3 (a program that
    // writes `si._exe` is not a program AIR would compile).
    {
      const si = this.classMap.get('NativeProcessStartupInfo')!;
      const slot = (n: string): FieldInfo => ({ type: shObj('File'), init: null, visibility: 'private', owner: 'NativeProcessStartupInfo', isStatic: false, isConst: false });
      si.fields.set('_exe', slot('_exe'));
      si.fields.set('_wd', slot('_wd'));
      si.getters.set('executable', { returnType: shObj('File'), params: [], owner: 'NativeProcessStartupInfo', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
      si.setters.set('executable', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'File', defaultValue: null, isRest: false }], owner: 'NativeProcessStartupInfo', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true });
      si.getters.set('workingDirectory', { returnType: shObj('File'), params: [], owner: 'NativeProcessStartupInfo', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
      si.setters.set('workingDirectory', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'File', defaultValue: null, isRest: false }], owner: 'NativeProcessStartupInfo', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true });
    }
    // flash.desktop.NativeProcess: the child-process handle -- a REAL backend since
    // stage 391 (src/native-process.ts).
    //
    // AIR 51.4.1 declares exactly `running:Boolean` (read-only), the three pipe
    // readers/writer (`IDataInput`/`IDataOutput`) and static `isSupported`; there is
    // no `pid` and no `processID` (both rejected by mxmlc), so the invented
    // `processID` field is gone. The pipes stay typed ByteArray here: a ByteArray
    // implements both interfaces, so every documented recipe (read
    // `bytesAvailable`, `readUTFBytes`, `writeUTFBytes`) compiles and behaves,
    // while AIR's anonymous InboundPipe/OutboundPipe classes are not reproducible
    // without inventing a whole stream type. The difference is observable only
    // through `getQualifiedClassName`/`is ByteArray` (docs/zh-cn/native-process.md).
    shell('NativeProcess', 'flash.desktop::NativeProcess', 'EventDispatcher',
      [['running', { kind: 'bool' }],
       ['standardInput', shObj('ByteArray')], ['standardOutput', shObj('ByteArray')], ['standardError', shObj('ByteArray')]],
      [],
      [],
      [['start', { kind: 'void' }, [shReq('info', 'NativeProcessStartupInfo')]],
       // exit(force:Boolean = false) -- AIR's signature; force TERMINATES on this
       // backend rather than asking nicely (the divergence is documented).
       ['exit', { kind: 'void' }, [{ name: 'force', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false }]],
       ['closeInput', { kind: 'void' }, []]],
      // isSupported is a STATIC GETTER, not a constant: on adl 51.4.1 it reads true
      // because the platform can spawn, and it must read false in a build that cannot
      // (a WASI bundle) rather than a hard-coded literal.
      [], [['isSupported', { kind: 'bool' }]], []);
    // flash.media.StageWebView: the native web view.
    shell('StageWebView', 'flash.media::StageWebView', 'EventDispatcher',
      [['viewPort', shObj('Rectangle')], ['stage', shObj('Stage')], ['userAgent', { kind: 'string' }],
       ['mediaPlaybackRequiresUserAction', { kind: 'bool' }],
       ['isHistoryBackEnabled', { kind: 'bool' }], ['isHistoryForwardEnabled', { kind: 'bool' }],
       ['location', { kind: 'string' }], ['title', { kind: 'string' }]],
      [],
      [shNullP('stage', 'Stage')],
      [['assignFocus', { kind: 'void' }, [{ name: 'direction', type: 'String', defaultValue: { kind: 'Str', value: 'none' }, isRest: false }]],
       ['dispose', { kind: 'void' }, []],
       ['drawViewPortToBitmapData', { kind: 'void' }, [shReq('bitmapData', 'BitmapData')]],
       ['historyBack', { kind: 'void' }, []], ['historyForward', { kind: 'void' }, []],
       ['loadString', { kind: 'void' }, [shReq('text', 'String'), gopt('mimeType', 'String', { kind: 'Str', value: 'text/html' })]],
       ['loadURL', { kind: 'void' }, [shReq('url', 'String')]],
       ['reload', { kind: 'void' }, []], ['stop', { kind: 'void' }, []]],
      [], [], ['isSupported']);
    // ---- flash.display.NativeMenuItem / NativeMenu (阶段二百五十五) ----
    // AIR 51.4.1 / macOS surface (temp/deskprobe2/{probe-ext.txt,probe2-ext.txt}):
    // both classes are [final][dynamic] and extend EventDispatcher; NativeMenuItem
    // defaults are label="" name=null enabled=true checked=false isSeparator=false
    // keyEquivalent=null keyEquivalentModifiers=[15] mnemonicIndex=-1 data=null
    // menu=null submenu=null. `isSeparator` and `menu` are READ-ONLY (the container
    // writes `menu`), `submenu`'s parent link is the menu that OWNS the item.
    //
    // Why these are real classes and not `shell(...)`: every list operation has a
    // measured AIR answer -- duplicate addItem is a silent no-op while addItemAt of
    // an item already present is #2004, removeItem(foreign) is #2006, items/bitmaps
    // getters hand back COPIES, getItemByName matches `name` (not `label`), clone()
    // copies items but drops `data`, and keyEquivalentModifiers keeps only 15..20 in
    // ascending deduped order. A stub would silently answer none of them.
    const nmSlot = (owner: string, t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner, isStatic: false, isConst: false });
    const nmMeth = (owner: string, ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner, visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    const nmGet = (owner: string, ret: CType): MethodInfo => ({ returnType: ret, params: [], owner, visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    const nmSet = (owner: string, paramType: string): MethodInfo => ({ returnType: { kind: 'void' }, params: [{ name: 'value', type: paramType, defaultValue: null, isRest: false }], owner, visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true });
    const nmObj = (cn: string): CType => ({ kind: 'object', className: cn });
    this.classMap.set('NativeMenuItem', {
      fields: new Map([
        ['label', nmSlot('NativeMenuItem', { kind: 'string' })],
        ['name', nmSlot('NativeMenuItem', { kind: 'string' })],
        ['enabled', nmSlot('NativeMenuItem', { kind: 'bool' })],
        ['checked', nmSlot('NativeMenuItem', { kind: 'bool' })],
        ['mnemonicIndex', nmSlot('NativeMenuItem', { kind: 'int' })],
        ['data', nmSlot('NativeMenuItem', shObj('Object'))],
        ['_sep', { type: { kind: 'bool' }, init: null, visibility: 'private', owner: 'NativeMenuItem', isStatic: false, isConst: false }],
        ['_keyeq', { type: { kind: 'string' }, init: null, visibility: 'private', owner: 'NativeMenuItem', isStatic: false, isConst: false }],
        ['_mods', { type: { kind: 'array' }, init: null, visibility: 'private', owner: 'NativeMenuItem', isStatic: false, isConst: false }],
        ['_menu', { type: nmObj('NativeMenu'), init: null, visibility: 'private', owner: 'NativeMenuItem', isStatic: false, isConst: false }],
        ['_submenu', { type: nmObj('NativeMenu'), init: null, visibility: 'private', owner: 'NativeMenuItem', isStatic: false, isConst: false }],
      ]),
      methods: new Map([
        ['clone', nmMeth('NativeMenuItem', nmObj('NativeMenuItem'), [])],
        ['toString', nmMeth('NativeMenuItem', { kind: 'string' }, [])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['isSeparator', nmGet('NativeMenuItem', { kind: 'bool' })],
        ['keyEquivalent', nmGet('NativeMenuItem', { kind: 'string' })],
        ['keyEquivalentModifiers', nmGet('NativeMenuItem', { kind: 'array' })],
        ['menu', nmGet('NativeMenuItem', nmObj('NativeMenu'))],
        ['submenu', nmGet('NativeMenuItem', nmObj('NativeMenu'))],
      ]),
      setters: new Map([
        ['keyEquivalent', nmSet('NativeMenuItem', 'String')],
        ['keyEquivalentModifiers', nmSet('NativeMenuItem', 'Array')],
        ['submenu', nmSet('NativeMenuItem', 'NativeMenu')],
      ]),
      constructor: { params: [gopt('label', 'String', { kind: 'Str', value: '' }), shBoolP('isSeparator', false)] },
      superClass: 'EventDispatcher',
      // AIR declares this class final, but the existing flash.ui.ContextMenuItem
      // shell (stage 110) already derives from it, so finality is left off here;
      // the only observable difference is that `class X extends NativeMenuItem`
      // compiles here and is rejected by mxmlc.
      isFinal: false,
      isDynamic: true,
      implements: [],
      fqn: 'flash.display::NativeMenuItem',
    });
    // flash.display.NativeMenu: AIR's native menu container. `isSupported` is a
    // STATIC read that answers true while the INSTANCE read throws #1069 on
    // adl 51.4.1 (describeType still lists it as an instance accessor) -- so it is
    // registered on the static side only, exactly as measured.
    this.classMap.set('NativeMenu', {
      fields: new Map([
        ['_items', { type: { kind: 'array' }, init: null, visibility: 'private', owner: 'NativeMenu', isStatic: false, isConst: false }],
        ['_parent', { type: nmObj('NativeMenu'), init: null, visibility: 'private', owner: 'NativeMenu', isStatic: false, isConst: false }],
      ]),
      methods: new Map([
        ['addItem', nmMeth('NativeMenu', nmObj('NativeMenuItem'), [{ name: 'item', type: 'NativeMenuItem', defaultValue: null, isRest: false }])],
        ['addItemAt', nmMeth('NativeMenu', nmObj('NativeMenuItem'), [{ name: 'item', type: 'NativeMenuItem', defaultValue: null, isRest: false }, { name: 'index', type: 'int', defaultValue: null, isRest: false }])],
        ['addSubmenu', nmMeth('NativeMenu', nmObj('NativeMenuItem'), [{ name: 'menu', type: 'NativeMenu', defaultValue: null, isRest: false }, gopt('label', 'String', { kind: 'Str', value: '' })])
],
        ['addSubmenuAt', nmMeth('NativeMenu', nmObj('NativeMenuItem'), [{ name: 'menu', type: 'NativeMenu', defaultValue: null, isRest: false }, { name: 'index', type: 'int', defaultValue: null, isRest: false }, gopt('label', 'String', { kind: 'Str', value: '' })])
],
        ['removeItem', nmMeth('NativeMenu', nmObj('NativeMenuItem'), [{ name: 'item', type: 'NativeMenuItem', defaultValue: null, isRest: false }])],
        ['removeItemAt', nmMeth('NativeMenu', nmObj('NativeMenuItem'), [{ name: 'index', type: 'int', defaultValue: null, isRest: false }])],
        ['removeAllItems', nmMeth('NativeMenu', { kind: 'void' }, [])],
        ['containsItem', nmMeth('NativeMenu', { kind: 'bool' }, [{ name: 'item', type: 'NativeMenuItem', defaultValue: null, isRest: false }])],
        ['getItemAt', nmMeth('NativeMenu', nmObj('NativeMenuItem'), [{ name: 'index', type: 'int', defaultValue: null, isRest: false }])],
        ['getItemIndex', nmMeth('NativeMenu', { kind: 'int' }, [{ name: 'item', type: 'NativeMenuItem', defaultValue: null, isRest: false }])],
        ['getItemByName', nmMeth('NativeMenu', nmObj('NativeMenuItem'), [{ name: 'name', type: 'String', defaultValue: null, isRest: false }])],
        ['setItemIndex', nmMeth('NativeMenu', { kind: 'void' }, [{ name: 'item', type: 'NativeMenuItem', defaultValue: null, isRest: false }, { name: 'index', type: 'int', defaultValue: null, isRest: false }])],
        ['display', nmMeth('NativeMenu', { kind: 'void' }, [{ name: 'stage', type: 'Stage', defaultValue: null, isRest: false }, { name: 'x', type: 'Number', defaultValue: null, isRest: false }, { name: 'y', type: 'Number', defaultValue: null, isRest: false }])],
        ['clone', nmMeth('NativeMenu', nmObj('NativeMenu'), [])],
        ['dispatchContextMenuSelect', nmMeth('NativeMenu', { kind: 'any' }, [{ name: 'mouseEvent', type: 'Object', defaultValue: null, isRest: false }])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['items', nmGet('NativeMenu', { kind: 'array' })],
        ['numItems', nmGet('NativeMenu', { kind: 'int' })],
        ['parent', nmGet('NativeMenu', nmObj('NativeMenu'))],
      ]),
      setters: new Map([
        ['items', nmSet('NativeMenu', 'Array')],
      ]),
      staticGetters: new Map([
        ['isSupported', { returnType: { kind: 'bool' }, params: [], owner: 'NativeMenu', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      constructor: { params: [] },
      superClass: 'EventDispatcher',
      // AIR declares this class final, but flash.ui.ContextMenu derives from it
      // (measured: `new ContextMenu() is NativeMenu` is true on adl 51.4.1, and the
      // inherited display/addItemAt/removeItemAt/removeAllItems/getItemIndex/
      // setItemIndex/parent members compile on a ContextMenu under mxmlc), so
      // finality is left off here; the only observable difference is that
      // `class X extends NativeMenu` compiles here and is rejected by mxmlc.
      isFinal: false,
      isDynamic: true,
      implements: [],
      fqn: 'flash.display::NativeMenu',
    });
    // ---- flash.desktop icon family (阶段二百五十五) ----
    // AIR: `Icon` is instantiable (but a bare Icon's `bitmaps` getter throws #1009
    // until something is assigned), `InteractiveIcon`/`DockIcon`/`SystemTrayIcon`
    // are NOT (#2012 "<Class>$ class cannot be instantiated."). width/height are
    // the per-axis MAXIMUM bitmap size and keep their last value after `bitmaps = []`.
    const icGet = (owner: string, ret: CType): MethodInfo => nmGet(owner, ret);
    this.classMap.set('Icon', {
      fields: new Map([
        ['_bitmaps', { type: { kind: 'array' }, init: null, visibility: 'private', owner: 'Icon', isStatic: false, isConst: false }],
      ]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['bitmaps', icGet('Icon', { kind: 'array' })],
      ]),
      setters: new Map([
        ['bitmaps', nmSet('Icon', 'Array')],
      ]),
      constructor: { params: [] },
      // measured (temp/trayprobe/Sup.as, adl 51.4.1): getQualifiedSuperclassName(Icon)
      // is 'flash.events::EventDispatcher' -- NOT Object. It matters the moment an icon
      // has to dispatch something (SystemTrayIcon's ScreenMouseEvent): with the wrong
      // base, addEventListener would not even compile on an Icon-typed receiver.
      superClass: 'EventDispatcher',
      isFinal: false,
      isDynamic: true,
      implements: [],
      fqn: 'flash.desktop::Icon',
    });
    this.classMap.set('InteractiveIcon', {
      fields: new Map([
        ['_w', { type: { kind: 'int' }, init: null, visibility: 'private', owner: 'InteractiveIcon', isStatic: false, isConst: false }],
        ['_h', { type: { kind: 'int' }, init: null, visibility: 'private', owner: 'InteractiveIcon', isStatic: false, isConst: false }],
      ]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['width', icGet('InteractiveIcon', { kind: 'int' })],
        ['height', icGet('InteractiveIcon', { kind: 'int' })],
      ]),
      // The OVERRIDE is what keeps width/height in step with the assigned array:
      // the base Icon setter only stores it. Measured: width/height are the per-axis
      // MAXIMUM over the bitmaps, and they keep their previous value when the array
      // is empty (so this must not reset them).
      setters: new Map([
        ['bitmaps', nmSet('InteractiveIcon', 'Array')],
      ]),
      constructor: { params: [] },
      superClass: 'Icon',
      isFinal: false,
      isDynamic: true,
      implements: [],
      fqn: 'flash.desktop::InteractiveIcon',
    });
    this.classMap.set('DockIcon', {
      fields: new Map([
        ['_menu', { type: nmObj('NativeMenu'), init: null, visibility: 'private', owner: 'DockIcon', isStatic: false, isConst: false }],
      ]),
      methods: new Map([
        ['bounce', nmMeth('DockIcon', { kind: 'void' }, [gopt('priority', 'String', { kind: 'Str', value: 'informational' })])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['menu', icGet('DockIcon', nmObj('NativeMenu'))],
      ]),
      // `bitmaps` is overridden only to add AIR's element check: measured, a
      // non-BitmapData element is ArgumentError #2005 "Parameter 0 is of the
      // incorrect type. Should be type BitmapData." (index = the element index),
      // while the base Icon accepts anything.
      setters: new Map([
        ['menu', nmSet('DockIcon', 'NativeMenu')],
        ['bitmaps', nmSet('DockIcon', 'Array')],
      ]),
      constructor: { params: [] },
      superClass: 'InteractiveIcon',
      isFinal: true,
      isDynamic: true,
      implements: [],
      fqn: 'flash.desktop::DockIcon',
    });
    this.classMap.set('SystemTrayIcon', {
      fields: new Map([
        ['_tooltip', { type: { kind: 'string' }, init: null, visibility: 'private', owner: 'SystemTrayIcon', isStatic: false, isConst: false }],
        ['_menu', { type: nmObj('NativeMenu'), init: null, visibility: 'private', owner: 'SystemTrayIcon', isStatic: false, isConst: false }],
      ]),
      methods: new Map(),
      staticFields: new Map([
        ['MAX_TIP_LENGTH', { type: { kind: 'int' }, init: { kind: 'Num', value: 63, isInt: true }, visibility: 'public', owner: 'SystemTrayIcon', isStatic: true, isConst: true }],
      ]),
      staticMethods: new Map(),
      getters: new Map([
        ['tooltip', icGet('SystemTrayIcon', { kind: 'string' })],
        ['menu', icGet('SystemTrayIcon', nmObj('NativeMenu'))],
      ]),
      setters: new Map([
        ['tooltip', nmSet('SystemTrayIcon', 'String')],
        ['menu', nmSet('SystemTrayIcon', 'NativeMenu')],
        // The OVERRIDE is what pushes the image to the status item: the inherited
        // InteractiveIcon setter only keeps width/height in step (阶段二百六十).
        ['bitmaps', nmSet('SystemTrayIcon', 'Array')],
      ]),
      constructor: { params: [] },
      superClass: 'InteractiveIcon',
      isFinal: true,
      isDynamic: true,
      implements: [],
      fqn: 'flash.desktop::SystemTrayIcon',
    });
    // flash.net.NetworkInterface / NetworkInfo / InterfaceAddress: the interface
    // inventory (阶段三百六十三). findInterfaces is REAL now (emitted in emit.ts on
    // top of the runtime's as_net_scan); the rest of the surface is still a shell,
    // but its SHAPE is AIR 51.4.1's, read off describeType rather than invented
    // (temp/netprobe):
    //   * NetworkInterface extends **Object**, not EventDispatcher (AIR's
    //     describeType says base="Object" and lists no addEventListener), and its
    //     eight members are name/displayName/hardwareAddress/active/mtu/parent/
    //     addresses/subInterfaces. The older shell also declared
    //     subType/subTypeName/manufacturer -- AIR 51.4.1 has none of the three
    //     (reading one throws #1069) -- and typed addresses as Vector.<Object>
    //     instead of Vector.<InterfaceAddress>. Both are fixed here.
    //   * a FRESH NetworkInterface reports ""/""/""/false/**-1**/null/null/null:
    //     mtu is -1, and addresses/subInterfaces are NULL rather than empty
    //     Vectors (SHELL_CTOR_EXTRA in emit.ts installs exactly that).
    //   * InterfaceAddress was missing from this build altogether. AIR has
    //     address/broadcast/ipVersion/prefixLength, and a fresh instance reports
    //     ""/""/"IPv4"/-1.
    /* NetworkInfo is a singleton: AIR has no public constructor (new NetworkInfo()
       is Error #2012), isSupported is TRUE and permissionStatus is "denied" on
       macOS desktop -- both measured on adl 51.4.1, neither guessed. */
    shell('NetworkInterface', 'flash.net::NetworkInterface', 'Object',
      [['name', { kind: 'string' }], ['displayName', { kind: 'string' }], ['hardwareAddress', { kind: 'string' }],
       ['active', { kind: 'bool' }], ['mtu', { kind: 'int' }],
       ['parent', shObj('NetworkInterface')],
       ['addresses', { kind: 'vector', elem: shObj('InterfaceAddress') }],
       ['subInterfaces', { kind: 'vector', elem: shObj('NetworkInterface') }]],
      [], []);
    shell('InterfaceAddress', 'flash.net::InterfaceAddress', 'Object',
      [['address', { kind: 'string' }], ['broadcast', { kind: 'string' }],
       ['ipVersion', { kind: 'string' }], ['prefixLength', { kind: 'int' }]],
      [], []);
    shell('NetworkInfo', 'flash.net::NetworkInfo', 'EventDispatcher',
      [['disableNetworkChanges', { kind: 'bool' }]], [], [],
      [['findInterfaces', { kind: 'vector', elem: shObj('NetworkInterface') }, []]],
      [], [['networkInfo', shObj('NetworkInfo')]]);
    {
      // isSupported/permissionStatus are read-only ACCESSORS in AIR, not constants;
      // a static read-only field is the same observation for every caller (there is
      // no setter to reject either way). Kind-of-platform: macOS desktop answers
      // "denied" for the permission, which is AIR's own accounting and not a
      // statement about this build.
      const ni = this.classMap.get('NetworkInfo');
      if (ni) {
        ni.staticFields.set('isSupported', { type: { kind: 'bool' }, init: { kind: 'Bool', value: true }, visibility: 'public', owner: 'NetworkInfo', isStatic: true, isConst: true });
        ni.staticFields.set('permissionStatus', { type: { kind: 'string' }, init: { kind: 'Str', value: 'denied' }, visibility: 'public', owner: 'NetworkInfo', isStatic: true, isConst: true });
      }
    }
    // flash.net.LocalConnection: AIR has no such transport (it is a Flash Player
    // feature used by libraries only as a GC/"am I local?" trick).
    shell('LocalConnection', 'flash.net::LocalConnection', 'EventDispatcher',
      [['client', shObj('Object')], ['domain', { kind: 'string' }]],
      [], [],
      [['allowDomain', { kind: 'void' }, [{ name: 'domains', type: 'any', defaultValue: null, isRest: true }]],
       ['allowInsecureDomain', { kind: 'void' }, [{ name: 'domains', type: 'any', defaultValue: null, isRest: true }]],
       ['close', { kind: 'void' }, []],
       ['connect', { kind: 'void' }, [shReq('connectionName', 'String')]],
       ['send', { kind: 'void' }, [shReq('connectionName', 'String'), shReq('methodName', 'String'), { name: 'args', type: 'any', defaultValue: null, isRest: true }]]],
      [], [], ['isSupported']);
    // flash.media.Microphone: capture device. B1a (stage 424) makes the device face
    // real -- names / isSupported / getMicrophone / getEnhancedMicrophone are
    // hand-written overrides in emitShellClasses over the WASAPI as_mic_scan seam
    // (src/runtime.ts); getMicrophone populates name/index and the AIR-measured
    // defaults (rate 8, gain 50, silenceLevel 10, silenceTimeout 2000, activityLevel
    // -1, codec nellymoser, enableVAD true). adl 51.4.1 describeType (temp/micprobe)
    // shows NO fps field and NO setCodec/setRate methods -- those were invented and
    // are removed. Capture + SampleDataEvent + live activityLevel are B1b. The
    // remaining AIR members (requestPermission, permissionStatus/permissionManager,
    // soundTransform, framesPerPacket, encodeQuality, noiseSuppressionLevel,
    // useEchoSuppression, enhancedOptions) and the readonly-accessor nuance are
    // tracked in TODO.md (Microphone API full alignment).
    shell('Microphone', 'flash.media::Microphone', 'EventDispatcher',
      [['gain', { kind: 'number' }], ['rate', { kind: 'int' }], ['silenceLevel', { kind: 'number' }],
       ['silenceTimeout', { kind: 'int' }], ['activityLevel', { kind: 'number' }], ['index', { kind: 'int' }],
       ['name', { kind: 'string' }], ['codec', { kind: 'string' }], ['enableVAD', { kind: 'bool' }],
       ['muted', { kind: 'bool' }]],
      [], [],
      [['setSilenceLevel', { kind: 'void' }, [shReq('silenceLevel', 'Number'), shIntP('timeout', -1)]],
       ['setUseEchoSuppression', { kind: 'void' }, [shReq('useEchoSuppression', 'Boolean')]],
       ['setLoopBack', { kind: 'void' }, [gopt('state', 'Boolean', { kind: 'Bool', value: true })]]],
      [['getMicrophone', shObj('Microphone'), [shIntP('index', -1)]],
       ['getEnhancedMicrophone', shObj('Microphone'), [shIntP('index', -1)]]],
      [['names', { kind: 'array' }], ['isSupported', { kind: 'bool' }]], []);
    // flash.desktop.Clipboard (阶段二百九十三): a REAL clipboard, not a shell. AIR's
    // model (Clipboard.html) is one object holding a set of (format -> data)
    // entries, with `generalClipboard` being that same set backed by the operating
    // system clipboard. The three parallel arrays below ARE that set: the format
    // names, the payloads, and the deferred handlers setDataHandler installs (a
    // non-null handler entry means "render this format on read", and getData calls
    // it instead of returning the payload). They are Arrays rather than a C list so
    // the GC marks them through the ordinary class field reflection table.
    //
    // The C bodies are hand-written in emit.ts (emitClipboardClass) because the
    // platform half is a real translation, not a stub: see
    // docs/zh-cn/desktop.md 7.10 for the format/type table and the deviations.
    const clf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'private', owner: 'Clipboard', isStatic: false, isConst: false });
    const clget = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'Clipboard', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    const clm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'Clipboard', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    this.classMap.set('Clipboard', {
      fields: new Map([
        ['_fmts', clf({ kind: 'array' })],
        ['_vals', clf({ kind: 'array' })],
        ['_hdl', clf({ kind: 'array' })],
        ['_dragState', { ...clf({kind: 'int'}), visibility: 'private' }],
        ['_dragLocal', { ...clf({kind: 'bool'}), visibility: 'private' }],
      ]),
      methods: new Map([
        ['clear', clm({ kind: 'void' }, [])],
        // The parameter NAME is `mimeType`, not `format`: that is what AIR's own
        // playerglobal declares, and `unit: builtin/Arity` pins it against mxmlc
        // (the other Clipboard methods really do say `format`).
        ['clearData', clm({ kind: 'void' }, [shReq('mimeType', 'String')])],
        ['getData', clm({ kind: 'any' }, [
          { name: 'format', type: 'String', defaultValue: null, isRest: false },
          { name: 'transferMode', type: 'String', defaultValue: { kind: 'Str', value: 'originalPreferred' }, isRest: false },
        ])],
        ['hasFormat', clm({ kind: 'bool' }, [shReq('format', 'String')])],
        // `data` is typed * and not Object on purpose: the payload must reach the
        // C body still boxed, otherwise a String (char*) and a ByteArray (vtable
        // pointer) would arrive as indistinguishable void*. AIR declares Object;
        // the describeType difference is a recorded deviation (desktop.md 7.10).
        ['setData', clm({ kind: 'bool' }, [shReq('format', 'String'), shReq('data', 'any'), shBoolP('serializable', true)])],
        ['setDataHandler', clm({ kind: 'bool' }, [shReq('format', 'String'), shReq('handler', 'Function'), shBoolP('serializable', true)])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['formats', clget({ kind: 'array' })],
        ['supportsFilePromise', clget({ kind: 'bool' })],
      ]),
      setters: new Map(),
      staticGetters: new Map([
        ['generalClipboard', { returnType: shObj('Clipboard'), params: [], owner: 'Clipboard', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false } as MethodInfo],
      ]),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
      // `reflectFqn`, not `fqn`: that is the marker the emitter uses for BUILT-IN
      // classes whose C constructor is hand-written (ByteArray, Sprite, ...).
      reflectFqn: 'flash.desktop::Clipboard',
    });
    // Backends remain explicitly unsupported until native drag sessions land.
    shell('NativeDragManager', 'flash.desktop::NativeDragManager', 'Object', [], [], [], [],
      [['acceptDragDrop', { kind: 'void' }, [shReq('target', 'InteractiveObject')]],
       ['doDrag', { kind: 'void' }, [shReq('dragInitiator', 'InteractiveObject'), shReq('clipboard', 'Clipboard'),
         shNullP('dragImage', 'BitmapData'), shNullP('offset', 'Point'), shNullP('allowedActions', 'NativeDragOptions')]]],
      [['dropAction', { kind: 'string' }], ['dragInitiator', shObj('InteractiveObject')], ['isDragging', { kind: 'bool' }], ['isSupported', { kind: 'bool' }]]);
    this.classMap.get('NativeDragManager')!.staticSetters = new Map([['dropAction',
      { ...shMethod('NativeDragManager', { kind: 'void' }, [shReq('value', 'String')], true), isSetter: true }]]);
    shell('ClipboardFormats', 'flash.desktop::ClipboardFormats', 'Object',
      [],
      [['FILE_LIST_FORMAT', 'fileList'], ['TEXT_FORMAT', 'text'], ['HTML_FORMAT', 'html'],
       ['URL_FORMAT', 'url'], ['BITMAP_FORMAT', 'bitmap'], ['RICH_TEXT_FORMAT', 'richText'],
       ['FILE_PROMISE_LIST_FORMAT', 'filePromiseList']],
      []);
    // flash.desktop.ClipboardTransferMode (阶段二百九十三): the four transferMode names
    // getData accepts. It was missing entirely, so `import flash.desktop.
    // ClipboardTransferMode` (the documented spelling of the four constants) did
    // not compile at all; the values are the constant strings AIR compares against.
    constClass('ClipboardTransferMode', {
      CLONE_ONLY: 'cloneOnly',
      CLONE_PREFERRED: 'clonePreferred',
      ORIGINAL_ONLY: 'originalOnly',
      ORIGINAL_PREFERRED: 'originalPreferred',
    });
    // flash.events.ProgressEvent also carries the three NativeProcess pipe events
    // (AIR declares them here, not on NativeProcess).
    {
      const pe = this.classMap.get('ProgressEvent');
      if (pe) {
        pe.staticFields.set('STANDARD_OUTPUT_DATA', shConst('ProgressEvent', 'standardOutputData'));
        pe.staticFields.set('STANDARD_ERROR_DATA', shConst('ProgressEvent', 'standardErrorData'));
        pe.staticFields.set('STANDARD_INPUT_PROGRESS', shConst('ProgressEvent', 'standardInputProgress'));
      }
    }
    this.classMap.set('MouseEvent', {
      fields: new Map([
        ['localX', mef({ kind: 'number' }, 'MouseEvent')],
        ['localY', mef({ kind: 'number' }, 'MouseEvent')],
        ['stageX', mef({ kind: 'number' }, 'MouseEvent')],
        ['stageY', mef({ kind: 'number' }, 'MouseEvent')],
        ['relatedObject', mef({ kind: 'object', className: 'Object' }, 'MouseEvent')],
        ['ctrlKey', mef({ kind: 'bool' }, 'MouseEvent')],
        ['altKey', mef({ kind: 'bool' }, 'MouseEvent')],
        ['shiftKey', mef({ kind: 'bool' }, 'MouseEvent')],
        ['buttonDown', mef({ kind: 'bool' }, 'MouseEvent')],
        ['delta', mef({ kind: 'number' }, 'MouseEvent')],
      ]),
      // updateAfterEvent() is an AIR rendering hint: redraw immediately after the
      // listener returns. AIR declares it on the event classes that can fire at
      // pointer/keyboard rate (MouseEvent/KeyboardEvent/TouchEvent/TimerEvent, plus
      // StatusEvent) and NOT on Event, so it is registered per class, exactly as AIR
      // has it. This runtime paints from its own frame loop and a listener has no way
      // to force an extra pass, so the body is a no-op -- documented, and the only
      // observable difference is up to one frame of latency.
      methods: new Map([
        ['updateAfterEvent', { returnType: { kind: 'void' }, params: [], owner: 'MouseEvent', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      staticFields: new Map([
        ['MOUSE_DOWN', mec('MouseEvent', 'mouseDown')],
        ['MOUSE_UP', mec('MouseEvent', 'mouseUp')],
        ['CLICK', mec('MouseEvent', 'click')],
        ['MOUSE_MOVE', mec('MouseEvent', 'mouseMove')],
        ['MOUSE_OVER', mec('MouseEvent', 'mouseOver')],
        ['MOUSE_OUT', mec('MouseEvent', 'mouseOut')],
        ['ROLL_OVER', mec('MouseEvent', 'rollOver')],
        ['ROLL_OUT', mec('MouseEvent', 'rollOut')],
        ['DOUBLE_CLICK', mec('MouseEvent', 'doubleClick')],
        ['MOUSE_WHEEL', mec('MouseEvent', 'mouseWheel')],
        // The three right-button constants were missing (阶段二百六十): they are
        // AIR-defined members, and without them the tray's RIGHT_CLICK could only
        // be listened for with a string literal. Values measured on adl 51.4.1.
        ['RIGHT_CLICK', mec('MouseEvent', 'rightClick')],
        ['RIGHT_MOUSE_DOWN', mec('MouseEvent', 'rightMouseDown')],
        ['RIGHT_MOUSE_UP', mec('MouseEvent', 'rightMouseUp')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        meBool('bubbles', true),
        meBool('cancelable', false),
        { name: 'localX', type: 'Number', defaultValue: { kind: 'Num', value: 0, isInt: false }, isRest: false },
        { name: 'localY', type: 'Number', defaultValue: { kind: 'Num', value: 0, isInt: false }, isRest: false },
        { name: 'relatedObject', type: 'Object', defaultValue: { kind: 'Null' }, isRest: false },
        meBool('ctrlKey', false),
        meBool('altKey', false),
        meBool('shiftKey', false),
        meBool('buttonDown', false),
        { name: 'delta', type: 'Number', defaultValue: { kind: 'Num', value: 0, isInt: false }, isRest: false },
      ] },
      superClass: 'Event',
      isFinal: false,
      implements: [],
    });
    // flash.events.ScreenMouseEvent (阶段二百五十八). AIR's mouse event that also
    // carries the pointer position in SCREEN space. Everything below is measured on
    // adl 51.4.1 / macOS (temp/smeprobe/):
    //   * constructor takes AT MOST 11 arguments and they are
    //     (type, bubbles=false, cancelable=false, screenX=NaN, screenY=NaN,
    //      ctrlKey=false, altKey=false, shiftKey=false,
    //      buttonDown=false, commandKey=false, controlKey=false)
    //     -- note buttonDown sits BETWEEN shiftKey and commandKey, and localX/
    //     localY are NOT parameters (probe: one-hot over the six booleans turned
    //     each slot into exactly one flag in that order).
    //   * screenX/screenY are READ-ONLY (`sx = 1` is an mxmlc error; a dynamic
    //     write is ReferenceError #1074 "Illegal write to read-only property");
    //     omitting them yields NaN, and localX/localY stay 0 (a plain MouseEvent
    //     leaves localX NaN).
    //   * it is dispatched ONLY by SystemTrayIcon, which this backend does not
    //     provide on macOS (supportsSystemTrayIcon=false, `new SystemTrayIcon()` is
    //     #2012). Real stage mouse events are plain MouseEvent -- measured
    //     `is ScreenMouseEvent` is false for mouseMove/mouseDown/mouseUp/click -- so
    //     instances only ever come from user code, exactly like TouchEvent.
    //   * clone() returns a ScreenMouseEvent and copies the ctor-level fields ONLY
    //     (setting localX/delta on the source leaves the clone at 0), and
    //     toString() prints its own shape: `[ScreenMouseEvent type="x" bubbles=false
    //     cancelable=false screenX=NaN screenY=NaN ctrlKey=false altKey=false
    //     shiftKey=false buttonDown=false commandKey=false controlKey=false]`
    //     (quoted type, no eventPhase, unlike Event.toString).
    const sef = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'ScreenMouseEvent', isStatic: false, isConst: false });
    const sec = (value: string): FieldInfo => ({ type: { kind: 'string' }, init: { kind: 'Str', value }, visibility: 'public', owner: 'ScreenMouseEvent', isStatic: true, isConst: true });
    this.classMap.set('ScreenMouseEvent', {
      fqn: 'flash.events::ScreenMouseEvent',
      fields: new Map([
        // commandKey/controlKey live on AIR's MouseEvent, which this runtime does
        // not carry them on (its KeyboardEvent has the pair, its MouseEvent does
        // not). ScreenMouseEvent is their only measured user, so they are declared
        // here rather than widening MouseEvent's field layout.
        ['commandKey', sef({ kind: 'bool' })],
        ['controlKey', sef({ kind: 'bool' })],
      ]),
      // screenX/screenY are getter-only accessors over C-runtime-only slots (see
      // emitBaseClassSlots): a plain field would accept the write AIR rejects and
      // would show up as writable in describeType (measured: [read-only]).
      methods: new Map([
        ['clone', { returnType: { kind: 'object', className: 'ScreenMouseEvent' }, params: [], owner: 'ScreenMouseEvent', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        ['toString', { returnType: { kind: 'string' }, params: [], owner: 'ScreenMouseEvent', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      staticFields: new Map([
        ['CLICK', sec('click')],
        ['RIGHT_CLICK', sec('rightClick')],
        ['MOUSE_DOWN', sec('mouseDown')],
        ['MOUSE_UP', sec('mouseUp')],
        ['RIGHT_MOUSE_DOWN', sec('rightMouseDown')],
        ['RIGHT_MOUSE_UP', sec('rightMouseUp')],
      ]),
      staticMethods: new Map(),
      getters: new Map([
        ['screenX', { returnType: { kind: 'number' }, params: [], owner: 'ScreenMouseEvent', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['screenY', { returnType: { kind: 'number' }, params: [], owner: 'ScreenMouseEvent', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        meBool('bubbles', false),
        meBool('cancelable', false),
        { name: 'screenX', type: 'Number', defaultValue: { kind: 'Num', value: NaN, isInt: false }, isRest: false },
        { name: 'screenY', type: 'Number', defaultValue: { kind: 'Num', value: NaN, isInt: false }, isRest: false },
        meBool('ctrlKey', false),
        meBool('altKey', false),
        meBool('shiftKey', false),
        meBool('buttonDown', false),
        meBool('commandKey', false),
        meBool('controlKey', false),
      ] },
      superClass: 'MouseEvent',
      isFinal: false,
      implements: [],
    });
    // flash.events.TouchEvent (stage 93; full AIR shape filled in while clearing
    // away3d-core walls): multi-touch input. Field set and constructor parameter
    // order come from the AIR 3.0 class reference --
    // TouchEvent(type, bubbles, cancelable, touchPointID, isPrimaryTouchPoint,
    //           localX, localY, sizeX, sizeY, pressure, relatedObject, ctrlKey,
    //           altKey, shiftKey, commandKey, controlKey, timestamp, touchIntent,
    //           samples, isTouchPointCanceled)
    // Note the 11th parameter is relatedObject: there is no 16-argument shape, and
    // passing a Boolean there is the mxmlc coercion error the probe hit (measured:
    // temp/tevtprobe/). localX/localY are plain fields whose NaN default comes
    // from the constructor arguments, while stageX/stageY are READ-ONLY DERIVED
    // getters: AIR calculates them when localX/localY is set, and with no stage
    // transform in this compiler that value is 0.0 (measured: adl,
    // `new TouchEvent("touchMove")` -> stageX NaN while localX is NaN, but 0 once
    // localX is set -- and writing stageX is rejected, matching mxmlc's
    // "property stageX is read-only"). `samples` is accepted by the constructor
    // but not stored: AIR exposes no `samples` property and getSamples() reports 0
    // because no sample buffer exists. Touch input itself is not implemented (our
    // Stage never dispatches TouchEvent), so these objects only ever come from
    // user code -- same standing gap as the native touch backends.
    const tef = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'TouchEvent', isStatic: false, isConst: false });
    // stageX/stageY are read-only getters (AIR rejects a write), so the dispatcher's
    // stage coordinates cannot live in a public field. These two private slots carry
    // them: TouchEvent_ctor leaves them NaN and the getters fall back to the measured
    // user-constructed rule (NaN while localX is NaN, else 0.0), so only an event WE
    // dispatched reports a real stage point.
    const tep = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'private', owner: 'TouchEvent', isStatic: false, isConst: false });
    const tec = (value: string): FieldInfo => ({ type: { kind: 'string' }, init: { kind: 'Str', value }, visibility: 'public', owner: 'TouchEvent', isStatic: true, isConst: true });
    const teNum = (name: string): Param => ({ name, type: 'Number', defaultValue: { kind: 'Num', value: NaN, isInt: false }, isRest: false });
    this.classMap.set('TouchEvent', {
      fields: new Map([
        ['_stageX', tep({ kind: 'number' })],
        ['_stageY', tep({ kind: 'number' })],
        ['localX', tef({ kind: 'number' })],
        ['localY', tef({ kind: 'number' })],
        ['sizeX', tef({ kind: 'number' })],
        ['sizeY', tef({ kind: 'number' })],
        ['pressure', tef({ kind: 'number' })],
        ['timestamp', tef({ kind: 'number' })],
        ['touchPointID', tef({ kind: 'int' })],
        ['relatedObject', tef({ kind: 'object', className: 'InteractiveObject' })],
        ['isPrimaryTouchPoint', tef({ kind: 'bool' })],
        ['isRelatedObjectInaccessible', tef({ kind: 'bool' })],
        ['isTouchPointCanceled', tef({ kind: 'bool' })],
        ['ctrlKey', tef({ kind: 'bool' })],
        ['altKey', tef({ kind: 'bool' })],
        ['shiftKey', tef({ kind: 'bool' })],
        ['commandKey', tef({ kind: 'bool' })],
        ['controlKey', tef({ kind: 'bool' })],
        ['touchIntent', { type: { kind: 'string' }, init: { kind: 'Str', value: 'unknown' }, visibility: 'public', owner: 'TouchEvent', isStatic: false, isConst: false }],
      ]),
      methods: new Map([
        ['updateAfterEvent', { returnType: { kind: 'void' }, params: [], owner: 'TouchEvent', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      staticFields: new Map([
        ['TOUCH_BEGIN', tec('touchBegin')],
        ['TOUCH_MOVE', tec('touchMove')],
        ['TOUCH_END', tec('touchEnd')],
        ['TOUCH_OVER', tec('touchOver')],
        ['TOUCH_OUT', tec('touchOut')],
        ['TOUCH_ROLL_OVER', tec('touchRollOver')],
        ['TOUCH_ROLL_OUT', tec('touchRollOut')],
        ['TOUCH_TAP', tec('touchTap')],
        ['PROXIMITY_BEGIN', tec('proximityBegin')],
        ['PROXIMITY_MOVE', tec('proximityMove')],
        ['PROXIMITY_END', tec('proximityEnd')],
        ['PROXIMITY_OVER', tec('proximityOver')],
        ['PROXIMITY_OUT', tec('proximityOut')],
        ['PROXIMITY_ROLL_OVER', tec('proximityRollOver')],
        ['PROXIMITY_ROLL_OUT', tec('proximityRollOut')],
      ]),
      staticMethods: new Map(),
      // stageX/stageY are derived, not stored -- see the class comment above.
      getters: new Map([
        ['stageX', { returnType: { kind: 'number' }, params: [], owner: 'TouchEvent', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['stageY', { returnType: { kind: 'number' }, params: [], owner: 'TouchEvent', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        meBool('bubbles', true),
        meBool('cancelable', false),
        { name: 'touchPointID', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
        meBool('isPrimaryTouchPoint', false),
        teNum('localX'),
        teNum('localY'),
        teNum('sizeX'),
        teNum('sizeY'),
        teNum('pressure'),
        { name: 'relatedObject', type: 'InteractiveObject', defaultValue: { kind: 'Null' }, isRest: false },
        meBool('ctrlKey', false),
        meBool('altKey', false),
        meBool('shiftKey', false),
        meBool('commandKey', false),
        meBool('controlKey', false),
        teNum('timestamp'),
        { name: 'touchIntent', type: 'String', defaultValue: { kind: 'Str', value: 'unknown' }, isRest: false },
        { name: 'samples', type: 'ByteArray', defaultValue: { kind: 'Null' }, isRest: false },
        meBool('isTouchPointCanceled', false),
      ] },
      superClass: 'Event',
      isFinal: false,
      implements: [],
    });

    // ===== flash.events gesture classes (阶段四百八十六 M4) -- SHAPE ONLY =====
    // The AIR 2 reference shapes, member by member, with NO dispatch and NO
    // recognition: nothing in this backend ever creates one of these, exactly like
    // TouchEvent before M1. They exist so code that declares/constructs them (or
    // that describeType()s them) compiles and reads back the documented values.
    //
    //   GestureEvent extends Event
    //     ctor(type, bubbles=true, cancelable=false, phase=null, localX=0, localY=0,
    //          ctrlKey=false, altKey=false, shiftKey=false, commandKey=false,
    //          controlKey=false)
    //     own read/write: phase, localX, localY, ctrlKey, altKey, shiftKey,
    //                     commandKey, controlKey; read-only: stageX, stageY
    //     const: GESTURE_TWO_FINGER_TAP = "gestureTwoFingerTap"
    //   TransformGestureEvent extends GestureEvent
    //     ctor(..., scaleX=1.0, scaleY=1.0, rotation=0, offsetX=0, offsetY=0,
    //          ctrlKey=false, altKey=false, shiftKey=false, commandKey=false,
    //          controlKey=false, velocity=0)
    //     own read/write: scaleX, scaleY, rotation, offsetX, offsetY, velocity
    //     consts: GESTURE_DIRECTIONAL_TAP / GESTURE_PAN / GESTURE_ROTATE /
    //             GESTURE_SWIPE / GESTURE_ZOOM
    //   PressAndTapGestureEvent extends GestureEvent
    //     ctor(..., tapLocalX=0, tapLocalY=0, ctrlKey, altKey, shiftKey,
    //          commandKey, controlKey)
    //     own read/write: tapLocalX, tapLocalY; read-only: tapStageX, tapStageY
    //     const: GESTURE_PRESS_AND_TAP = "gesturePressAndTap"
    //   GesturePhase: ALL / BEGIN / END / UPDATE
    //
    // NOT modelled (registered in TODO.md): clone() returning the subclass and
    // toString()'s own shape -- the AIR toString string for a gesture event has
    // never been measured here, and inventing one would be a guessed AIR behaviour.
    // The classes therefore inherit Event.clone()/Event.toString().
    const gef = (owner: string, t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner, isStatic: false, isConst: false });
    const gec = (owner: string, value: string): FieldInfo => ({ type: { kind: 'string' }, init: { kind: 'Str', value }, visibility: 'public', owner, isStatic: true, isConst: true });
    const geNum = (name: string, def: number): Param => ({ name, type: 'Number', defaultValue: { kind: 'Num', value: def, isInt: false }, isRest: false });
    const gePhase = (): Param => ({ name: 'phase', type: 'String', defaultValue: { kind: 'Null' }, isRest: false });
    const geGetter = (owner: string, name: string): MethodInfo => ({ returnType: { kind: 'number' }, params: [], owner, visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    const geUAE = (owner: string): MethodInfo => ({ returnType: { kind: 'void' }, params: [], owner, visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    const geType = (): Param => ({ name: 'type', type: 'String', defaultValue: null, isRest: false });
    const geMods = (): Param[] => [
      meBool('ctrlKey', false), meBool('altKey', false), meBool('shiftKey', false),
      meBool('commandKey', false), meBool('controlKey', false),
    ];
    this.classMap.set('GestureEvent', {
      fields: new Map([
        ['phase', gef('GestureEvent', { kind: 'string' })],
        ['localX', gef('GestureEvent', { kind: 'number' })],
        ['localY', gef('GestureEvent', { kind: 'number' })],
        ['ctrlKey', gef('GestureEvent', { kind: 'bool' })],
        ['altKey', gef('GestureEvent', { kind: 'bool' })],
        ['shiftKey', gef('GestureEvent', { kind: 'bool' })],
        ['commandKey', gef('GestureEvent', { kind: 'bool' })],
        ['controlKey', gef('GestureEvent', { kind: 'bool' })],
      ]),
      methods: new Map([['updateAfterEvent', geUAE('GestureEvent')]]),
      staticFields: new Map([['GESTURE_TWO_FINGER_TAP', gec('GestureEvent', 'gestureTwoFingerTap')]]),
      staticMethods: new Map(),
      getters: new Map([
        ['stageX', geGetter('GestureEvent', 'stageX')],
        ['stageY', geGetter('GestureEvent', 'stageY')],
      ]),
      setters: new Map(),
      constructor: { params: [
        geType(), meBool('bubbles', true), meBool('cancelable', false), gePhase(),
        geNum('localX', 0), geNum('localY', 0), ...geMods(),
      ] },
      superClass: 'Event',
      isFinal: false,
      implements: [],
    });
    this.classMap.set('TransformGestureEvent', {
      fields: new Map([
        ['scaleX', gef('TransformGestureEvent', { kind: 'number' })],
        ['scaleY', gef('TransformGestureEvent', { kind: 'number' })],
        ['rotation', gef('TransformGestureEvent', { kind: 'number' })],
        ['offsetX', gef('TransformGestureEvent', { kind: 'number' })],
        ['offsetY', gef('TransformGestureEvent', { kind: 'number' })],
        ['velocity', gef('TransformGestureEvent', { kind: 'number' })],
      ]),
      methods: new Map([['updateAfterEvent', geUAE('TransformGestureEvent')]]),
      staticFields: new Map([
        ['GESTURE_DIRECTIONAL_TAP', gec('TransformGestureEvent', 'gestureDirectionalTap')],
        ['GESTURE_PAN', gec('TransformGestureEvent', 'gesturePan')],
        ['GESTURE_ROTATE', gec('TransformGestureEvent', 'gestureRotate')],
        ['GESTURE_SWIPE', gec('TransformGestureEvent', 'gestureSwipe')],
        ['GESTURE_ZOOM', gec('TransformGestureEvent', 'gestureZoom')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        geType(), meBool('bubbles', true), meBool('cancelable', false), gePhase(),
        geNum('localX', 0), geNum('localY', 0),
        geNum('scaleX', 1.0), geNum('scaleY', 1.0), geNum('rotation', 0),
        geNum('offsetX', 0), geNum('offsetY', 0), ...geMods(), geNum('velocity', 0),
      ] },
      superClass: 'GestureEvent',
      isFinal: false,
      implements: [],
    });
    this.classMap.set('PressAndTapGestureEvent', {
      fields: new Map([
        ['tapLocalX', gef('PressAndTapGestureEvent', { kind: 'number' })],
        ['tapLocalY', gef('PressAndTapGestureEvent', { kind: 'number' })],
      ]),
      methods: new Map([['updateAfterEvent', geUAE('PressAndTapGestureEvent')]]),
      staticFields: new Map([['GESTURE_PRESS_AND_TAP', gec('PressAndTapGestureEvent', 'gesturePressAndTap')]]),
      staticMethods: new Map(),
      getters: new Map([
        ['tapStageX', geGetter('PressAndTapGestureEvent', 'tapStageX')],
        ['tapStageY', geGetter('PressAndTapGestureEvent', 'tapStageY')],
      ]),
      setters: new Map(),
      constructor: { params: [
        geType(), meBool('bubbles', true), meBool('cancelable', false), gePhase(),
        geNum('localX', 0), geNum('localY', 0),
        geNum('tapLocalX', 0), geNum('tapLocalY', 0), ...geMods(),
      ] },
      superClass: 'GestureEvent',
      isFinal: false,
      implements: [],
    });
    this.classMap.set('GesturePhase', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map([
        ['ALL', gec('GesturePhase', 'all')],
        ['BEGIN', gec('GesturePhase', 'begin')],
        ['END', gec('GesturePhase', 'end')],
        ['UPDATE', gec('GesturePhase', 'update')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    // ===== flash.events.SoftKeyboardEvent (AIR 2.6) -- SHAPE ONLY =====
    // The AIR 2.6 reference, member by member:
    //   ctor(type, bubbles, cancelable, relatedObjectVal, triggerTypeVal) -- ALL FIVE
    //     are required (the reference lists no defaults), unlike TouchEvent /
    //     GestureEvent whose later parameters all default.
    //   own read/write: relatedObject:InteractiveObject
    //   own read-only:  triggerType:String
    //   consts: SOFT_KEYBOARD_ACTIVATE   = "softKeyboardActivate"   (bubbles, NOT cancelable)
    //           SOFT_KEYBOARD_ACTIVATING = "softKeyboardActivating" (bubbles, cancelable)
    //           SOFT_KEYBOARD_DEACTIVATE = "softKeyboardDeactivate" (bubbles, NOT cancelable)
    // clone() / toString() are now MEASURED (adl 51.4.1, temp/g54-air/air-out3.txt):
    //   clone()    -> a SoftKeyboardEvent carrying type/bubbles/cancelable, the
    //                 relatedObject IDENTITY and triggerType (toString() of the
    //                 clone is byte-identical to the source's);
    //   toString() -> `[SoftKeyboardEvent type="softKeyboardActivating" bubbles=false
    //                  cancelable=true relatedObject=[object Sprite]
    //                  triggerType="contentTriggered"]`, with a null relatedObject /
    //                 triggerType printed as the bare word `null` (triggerType is
    //                 quoted when it is a string).
    // The reference's format string lists an `activating=` field that is NOT a
    // public property; adl prints no such field, so it is not invented here.
    // Passing a non-InteractiveObject through a `*` is TypeError #1034 in adl
    // (measured), which is what the typed parameter already gives us.
    // NO dispatch: nothing here raises a virtual keyboard (AIR does not support the
    // API on iOS; a desktop has a hardware keyboard), so no backend ever creates
    // one of these -- the same standing TouchEvent had before M1.
    const skef = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'SoftKeyboardEvent', isStatic: false, isConst: false });
    const skep = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'private', owner: 'SoftKeyboardEvent', isStatic: false, isConst: false });
    const skec = (value: string): FieldInfo => ({ type: { kind: 'string' }, init: { kind: 'Str', value }, visibility: 'public', owner: 'SoftKeyboardEvent', isStatic: true, isConst: true });
    this.classMap.set('SoftKeyboardEvent', {
      fields: new Map([
        ['relatedObject', skef({ kind: 'object', className: 'InteractiveObject' })],
        // triggerType is [read-only], so the value lives in a private slot and only
        // the getter exposes it -- a public field would accept a write AIR rejects.
        ['_triggerType', skep({ kind: 'string' })],
      ]),
      methods: new Map([
        // clone() hands back a SoftKeyboardEvent (NOT an Event) and carries the
        // constructor-level state over -- measured on adl 51.4.1.
        ['clone', { returnType: { kind: 'object', className: 'SoftKeyboardEvent' }, params: [], owner: 'SoftKeyboardEvent', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        // toString(): AIR's own shape (measured on adl 51.4.1), see the note above.
        ['toString', { returnType: { kind: 'string' }, params: [], owner: 'SoftKeyboardEvent', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      staticFields: new Map([
        ['SOFT_KEYBOARD_ACTIVATE', skec('softKeyboardActivate')],
        ['SOFT_KEYBOARD_ACTIVATING', skec('softKeyboardActivating')],
        ['SOFT_KEYBOARD_DEACTIVATE', skec('softKeyboardDeactivate')],
      ]),
      staticMethods: new Map(),
      getters: new Map([
        ['triggerType', { returnType: { kind: 'string' }, params: [], owner: 'SoftKeyboardEvent', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        { name: 'bubbles', type: 'Boolean', defaultValue: null, isRest: false },
        { name: 'cancelable', type: 'Boolean', defaultValue: null, isRest: false },
        { name: 'relatedObjectVal', type: 'InteractiveObject', defaultValue: null, isRest: false },
        { name: 'triggerTypeVal', type: 'String', defaultValue: null, isRest: false },
      ] },
      superClass: 'Event',
      isFinal: false,
      implements: [],
    });
    this.classMap.set('KeyboardEvent', {
      fields: new Map([
        ['keyCode', mef({ kind: 'int' }, 'KeyboardEvent')],
        ['charCode', mef({ kind: 'int' }, 'KeyboardEvent')],
        ['keyLocation', mef({ kind: 'int' }, 'KeyboardEvent')],
        ['ctrlKey', mef({ kind: 'bool' }, 'KeyboardEvent')],
        // controlKey / commandKey are AIR's platform-specific modifier names. The
        // backend reports them as far as the platform can tell them apart (see the
        // keyboard dispatch in emit.ts): on macOS Command is commandKey while controlKey
        // -- the PHYSICAL Control key -- is folded into Ctrl by the window glue and stays
        // false; on Windows/Linux controlKey is the Ctrl key (the same one ctrlKey
        // reports) and commandKey does not exist there.
        ['controlKey', mef({ kind: 'bool' }, 'KeyboardEvent')],
        ['commandKey', mef({ kind: 'bool' }, 'KeyboardEvent')],
        ['altKey', mef({ kind: 'bool' }, 'KeyboardEvent')],
        ['shiftKey', mef({ kind: 'bool' }, 'KeyboardEvent')],
        // functionKey (AIR 50, macOS only: the Fn key). No backend reports it, so it is
        // readable and stays false, the same treatment controlKey/commandKey got before
        // the platform rule above existed.
        ['functionKey', mef({ kind: 'bool' }, 'KeyboardEvent')],
      ]),
      methods: new Map([
        ['updateAfterEvent', { returnType: { kind: 'void' }, params: [], owner: 'KeyboardEvent', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      staticFields: new Map([
        ['KEY_DOWN', mec('KeyboardEvent', 'keyDown')],
        ['KEY_UP', mec('KeyboardEvent', 'keyUp')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        meBool('bubbles', true),
        meBool('cancelable', false),
        { name: 'charCode', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
        { name: 'keyCode', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
        { name: 'keyLocation', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
        meBool('ctrlKey', false),
        meBool('altKey', false),
        meBool('shiftKey', false),
        meBool('controlKey', false),
        meBool('commandKey', false),
        meBool('functionKey', false),
      ] },
      superClass: 'Event',
      isFinal: false,
      implements: [],
    });
    // flash.events.TextEvent (stage 94·7): the text-input event an editable
    // TextField dispatches before it applies a typed/pasted character. Measured on
    // adl 51.4.1 (temp/editprobe): TEXT_INPUT == "textInput", bubbles == true,
    // cancelable == true, and the payload is the text about to be inserted (the
    // whole pasted string for a paste, one character per keystroke). A canceling
    // listener (preventDefault) stops the insertion and the change event; rewriting
    // `text` only changes what later listeners see — the insertion still uses the
    // text the field received (measured: rewriting "Y" to "Z" still inserted "Y").
    this.classMap.set('TextEvent', {
      fields: new Map([
        ['text', mef({ kind: 'string' }, 'TextEvent')],
      ]),
      methods: new Map(),
      staticFields: new Map([
        ['TEXT_INPUT', mec('TextEvent', 'textInput')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        meBool('bubbles', true),
        meBool('cancelable', false),
        { name: 'text', type: 'String', defaultValue: { kind: 'Str', value: '' }, isRest: false },
      ] },
      superClass: 'Event',
      isFinal: false,
      implements: [],
    });
    // flash.events.IMEEvent (TODO 遗留 L8149): the documented IME event — a TextEvent
    // subclass (so `text` is inherited, with the empty-string default) plus an
    // `imeClient` slot and two type constants. Measured on adl 51.3.2
    // (temp/imeprobe): IME_COMPOSITION == "imeComposition", `new
    // IMEEvent("imeComposition").text` is "" and there is NO `data` property
    // (#1069 "Property data not found on flash.events.IMEEvent"). The family is not
    // reachable from AIR's static IME surface (mxmlc rejects IME.addEventListener,
    // and our runtime has no IME source to raise one from), so we never dispatch
    // it — but the class itself is constructible and dispatchable exactly like
    // AIR's, which is what lets a program name IMEEvent.IME_COMPOSITION at all.
    this.classMap.set('IMEEvent', {
      fields: new Map([
        ['imeClient', mef({ kind: 'object', className: 'Object' }, 'IMEEvent')],
      ]),
      methods: new Map(),
      staticFields: new Map([
        ['IME_COMPOSITION', mec('IMEEvent', 'imeComposition')],
        ['IME_START_COMPOSITION', mec('IMEEvent', 'imeStartComposition')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        meBool('bubbles', false),
        meBool('cancelable', false),
        { name: 'text', type: 'String', defaultValue: { kind: 'Str', value: '' }, isRest: false },
        { name: 'imeClient', type: 'Object', defaultValue: { kind: 'Null' }, isRest: false },
      ] },
      superClass: 'TextEvent',
      isFinal: false,
      implements: [],
    });
    this.classMap.set('FocusEvent', {
      fields: new Map([
        ['keyCode', mef({ kind: 'int' }, 'FocusEvent')],
        ['relatedObject', mef({ kind: 'object', className: 'Object' }, 'FocusEvent')],
        ['shiftKey', mef({ kind: 'bool' }, 'FocusEvent')],
      ]),
      methods: new Map(),
      staticFields: new Map([
        ['FOCUS_IN', mec('FocusEvent', 'focusIn')],
        ['FOCUS_OUT', mec('FocusEvent', 'focusOut')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        meBool('bubbles', true),
        meBool('cancelable', false),
        { name: 'relatedObject', type: 'Object', defaultValue: { kind: 'Null' }, isRest: false },
        meBool('shiftKey', false),
        { name: 'keyCode', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
      ] },
      superClass: 'Event',
      isFinal: false,
      implements: [],
    });
    // flash.events event subclasses (stage 59): TimerEvent / ProgressEvent /
    // ErrorEvent / IOErrorEvent / DataEvent. Pure constant classes + a few fields;
    // bubbles/cancelable defaults differ per class (TimerEvent both false), so each
    // has its own constructor. clone()/toString() follow the existing MouseEvent
    // simplification (not overridden; Event.clone() returns a base Event).
    this.classMap.set('TimerEvent', {
      fields: new Map(),
      methods: new Map([
        ['updateAfterEvent', { returnType: { kind: 'void' }, params: [], owner: 'TimerEvent', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      staticFields: new Map([
        ['TIMER', mec('TimerEvent', 'timer')],
        ['TIMER_COMPLETE', mec('TimerEvent', 'timerComplete')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        meBool('bubbles', false),
        meBool('cancelable', false),
      ] },
      superClass: 'Event',
      isFinal: false,
      implements: [],
    });
    this.classMap.set('ProgressEvent', {
      fields: new Map([
        // bytesLoaded/bytesTotal are Number in AIR (not uint): a progress handler may
        // see a fractional count from a byte-range source.
        ['bytesLoaded', mef({ kind: 'number' }, 'ProgressEvent')],
        ['bytesTotal', mef({ kind: 'number' }, 'ProgressEvent')],
      ]),
      methods: new Map(),
      staticFields: new Map([
        ['PROGRESS', mec('ProgressEvent', 'progress')],
        // flash.net.Socket raises this, not PROGRESS: see the socket section in
        // emit.ts. Same shape, different type string.
        ['SOCKET_DATA', mec('ProgressEvent', 'socketData')],
        // The NativeProcess pipe events (verified against the AIR reference).
        ['STANDARD_ERROR_DATA', mec('ProgressEvent', 'standardErrorData')],
        ['STANDARD_INPUT_PROGRESS', mec('ProgressEvent', 'standardInputProgress')],
        ['STANDARD_OUTPUT_DATA', mec('ProgressEvent', 'standardOutputData')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        meBool('bubbles', false),
        meBool('cancelable', false),
        { name: 'bytesLoaded', type: 'Number', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
        { name: 'bytesTotal', type: 'Number', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
      ] },
      superClass: 'Event',
      isFinal: false,
      implements: [],
    });
    this.classMap.set('ErrorEvent', {
      fields: new Map([
        ['text', mef({ kind: 'string' }, 'ErrorEvent')],
        ['errorID', mef({ kind: 'int' }, 'ErrorEvent')],
      ]),
      methods: new Map(),
      staticFields: new Map([
        ['ERROR', mec('ErrorEvent', 'error')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        meBool('bubbles', false),
        meBool('cancelable', false),
        { name: 'text', type: 'String', defaultValue: { kind: 'Str', value: '' }, isRest: false },
      ] },
      superClass: 'Event',
      isFinal: false,
      implements: [],
    });
    this.classMap.set('IOErrorEvent', {
      // `errorID` is inherited from ErrorEvent (already registered above), which is
      // also the field AIR's asynchronous socket failures report the number in.
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map([
        ['IO_ERROR', mec('IOErrorEvent', 'ioError')],
        // The three stream errors a NativeProcess dispatches (AIR 2+), plus the
        // Flash-era spellings AVM2 keeps (the AIR reference page documents only the
        // stream ones; svgaplayer's Parser listens for diskError/networkError/
        // verifyError on a Loader). Only the value matters -- it is the event type.
        ['STANDARD_INPUT_IO_ERROR', mec('IOErrorEvent', 'standardInputIoError')],
        ['STANDARD_OUTPUT_IO_ERROR', mec('IOErrorEvent', 'standardOutputIoError')],
        ['STANDARD_ERROR_IO_ERROR', mec('IOErrorEvent', 'standardErrorIoError')],
        ['DISK_ERROR', mec('IOErrorEvent', 'diskError')],
        ['NETWORK_ERROR', mec('IOErrorEvent', 'networkError')],
        ['VERIFY_ERROR', mec('IOErrorEvent', 'verifyError')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        meBool('bubbles', false),
        meBool('cancelable', false),
        { name: 'text', type: 'String', defaultValue: { kind: 'Str', value: '' }, isRest: false },
      ] },
      superClass: 'ErrorEvent',
      isFinal: false,
      implements: [],
    });
    this.classMap.set('DataEvent', {
      fields: new Map([
        ['data', mef({ kind: 'string' }, 'DataEvent')],
      ]),
      methods: new Map(),
      staticFields: new Map([
        ['DATA', mec('DataEvent', 'data')],
        // The other two DataEvent types (verified against the AIR reference; note
        // that TEXT_INPUT belongs to TextEvent, not DataEvent).
        ['UPLOAD_COMPLETE_DATA', mec('DataEvent', 'uploadCompleteData')],
        ['WEBVIEW_MESSAGE', mec('DataEvent', 'webViewMessage')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        meBool('bubbles', false),
        meBool('cancelable', false),
        { name: 'data', type: 'String', defaultValue: { kind: 'Str', value: '' }, isRest: false },
      ] },
      superClass: 'Event',
      isFinal: false,
      implements: [],
    });
    // flash.events.VsyncStateChangeAvailabilityEvent — an ENHANCED builtin (stage
    // 一百二十九). AIR defines the event but exposes NO refresh-rate query anywhere
    // (measured on mxmlc/adl 51.4.1: Stage.vsyncEnabled exists, but Stage.refreshRate,
    // Stage3D.refreshRate, Screen.refreshRate and Stage.vsyncStateChangeAvailability
    // are all rejected as undefined, and the event's only own AIR property is the
    // read-only `available:Boolean`). We keep `available` exactly as AIR defines it —
    // same field, same value adl reports — and ADD a `refreshRate:Number` field that
    // carries the real refresh rate (Hz) of the display the window occupies, so a
    // portable app can match `stage.frameRate` to the panel instead of guessing.
    // The addition is opt-in and additive: AIR's ctor (max 4 args, verified with
    // mxmlc's "不超过 4 个" argument-count error) stays valid, and AIR programs never
    // pass the 5th. See docs/zh-cn/enhancements.md.
    this.classMap.set('VsyncStateChangeAvailabilityEvent', {
      fields: new Map([
        ['available', mef({ kind: 'bool' }, 'VsyncStateChangeAvailabilityEvent')],
        ['refreshRate', mef({ kind: 'number' }, 'VsyncStateChangeAvailabilityEvent')],
      ]),
      methods: new Map(),
      staticFields: new Map([
        ['VSYNC_STATE_CHANGE_AVAILABILITY', mec('VsyncStateChangeAvailabilityEvent', 'vSyncStateChangeAvailability')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        meBool('bubbles', false),
        meBool('cancelable', false),
        meBool('available', false),
        { name: 'refreshRate', type: 'Number', defaultValue: { kind: 'Num', value: 0, isInt: false }, isRest: false },
      ] },
      superClass: 'Event',
      isFinal: false,
      implements: [],
    });
    // flash.events.HTTPStatusEvent / SecurityErrorEvent (AIR): HTTPStatusEvent adds
    // status/responseURL/responseHeaders; SecurityErrorEvent only adds a constant
    // (text is inherited from ErrorEvent).
    this.classMap.set('HTTPStatusEvent', {
      fields: new Map([
        ['status', mef({ kind: 'int' }, 'HTTPStatusEvent')],
        ['responseURL', mef({ kind: 'string' }, 'HTTPStatusEvent')],
        ['responseHeaders', mef({ kind: 'array' }, 'HTTPStatusEvent')],
        ['redirected', mef({ kind: 'bool' }, 'HTTPStatusEvent')],
      ]),
      methods: new Map(),
      staticFields: new Map([
        ['HTTP_STATUS', mec('HTTPStatusEvent', 'httpStatus')],
        ['HTTP_RESPONSE_STATUS', mec('HTTPStatusEvent', 'httpResponseStatus')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        meBool('bubbles', false),
        meBool('cancelable', false),
        { name: 'status', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
      ] },
      superClass: 'Event',
      isFinal: false,
      implements: [],
    });
    this.classMap.set('SecurityErrorEvent', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map([
        ['SECURITY_ERROR', mec('SecurityErrorEvent', 'securityError')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        meBool('bubbles', false),
        meBool('cancelable', false),
        { name: 'text', type: 'String', defaultValue: { kind: 'Str', value: '' }, isRest: false },
      ] },
      superClass: 'ErrorEvent',
      isFinal: false,
      implements: [],
    });
    // flash.events.NetStatusEvent / AsyncErrorEvent / ContextMenuEvent (stage 110,
    // away3d-core walls). Only what the tree touches is modelled: the event
    // constants plus NetStatusEvent.info, which a handler indexes as
    // event.info["code"] (String keys measured on adl 51.4.1, temp/constprobe).
    this.classMap.set('NetStatusEvent', {
      fields: new Map([
        ['info', mef({ kind: 'object', className: 'Object' }, 'NetStatusEvent')],
      ]),
      methods: new Map(),
      staticFields: new Map([
        ['NET_STATUS', mec('NetStatusEvent', 'netStatus')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        meBool('bubbles', false),
        meBool('cancelable', false),
        { name: 'info', type: 'Object', defaultValue: { kind: 'Null' }, isRest: false },
      ] },
      superClass: 'Event',
      isFinal: false,
      implements: [],
    });
    // AsyncErrorEvent: the asynchronous counterpart of ErrorEvent. AIR's payload is
    // the thrown Error itself (inherited `text` is unused by the tree).
    this.classMap.set('AsyncErrorEvent', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map([
        ['ASYNC_ERROR', mec('AsyncErrorEvent', 'asyncError')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        meBool('bubbles', false),
        meBool('cancelable', false),
        { name: 'text', type: 'String', defaultValue: { kind: 'Str', value: '' }, isRest: false },
      ] },
      superClass: 'ErrorEvent',
      isFinal: false,
      implements: [],
    });
    // ContextMenuEvent: MENU_SELECT fires on the display object, MENU_ITEM_SELECT on
    // a ContextMenuItem. This subset never shows a native menu, so neither is ever
    // dispatched (documented gap); the class exists so handlers and
    // addEventListener calls type-check and link. mouseTarget/contextMenuOwner are
    // AIR's two read-write InteractiveObject properties (AdvanceLayoutVideo.
    // menuItemSelect reads e.contextMenuOwner to find the tile the menu belongs to).
    this.classMap.set('ContextMenuEvent', {
      fields: new Map([
        ['mouseTarget', mef({ kind: 'object', className: 'InteractiveObject' }, 'ContextMenuEvent')],
        ['contextMenuOwner', mef({ kind: 'object', className: 'InteractiveObject' }, 'ContextMenuEvent')],
      ]),
      methods: new Map(),
      staticFields: new Map([
        ['MENU_ITEM_SELECT', mec('ContextMenuEvent', 'menuItemSelect')],
        ['MENU_SELECT', mec('ContextMenuEvent', 'menuSelect')],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'type', type: 'String', defaultValue: null, isRest: false },
        meBool('bubbles', false),
        meBool('cancelable', false),
        { name: 'mouseTarget', type: 'InteractiveObject', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'contextMenuOwner', type: 'InteractiveObject', defaultValue: { kind: 'Null' }, isRest: false },
      ] },
      superClass: 'Event',
      isFinal: false,
      implements: [],
    });
    // flash.ui.ContextMenu / ContextMenuItem / ContextMenuBuiltInItems (stage 110).
    // The data model is faithful (measured with adl 51.4.1, temp/constprobe): a
    // fresh ContextMenu owns an empty customItems array and a
    // ContextMenuBuiltInItems object, and `new ContextMenuItem(caption,
    // separatorBefore, enabled, visible)` copies its four arguments verbatim
    // (caption "Cap\tx" round-trips). ContextMenuItem is an EventDispatcher because
    // MENU_ITEM_SELECT listeners are attached to it. ContextMenuBuiltInItems'
    // individual flags are NOT modelled (the tree never reads them).
    const cmiF = (owner: string, t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner, isStatic: false, isConst: false });
    const cmiM = (owner: string, ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner, visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    const cmiP = (name: string, t: ASType, def: Extract<Expr, { kind: 'Bool' }> | Extract<Expr, { kind: 'Str' }> | null): Param => ({ name, type: t, defaultValue: def, isRest: false });
    this.classMap.set('ContextMenuBuiltInItems', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    this.classMap.set('ContextMenuItem', {
      // AIR: ContextMenuItem extends NativeMenuItem (its `caption` is the AS3 name of
      // the display string NativeMenuItem calls `label`). We keep `caption` as its own
      // slot AND pass it to the super ctor so `label` reports the same text; a write to
      // one of the two names is not seen by the other (the app never uses
      // ContextMenuItem -- it builds menus out of NativeMenuItem -- so this stays
      // invisible; AIR itself aliases the two).
      fields: new Map([
        ['caption', cmiF('ContextMenuItem', { kind: 'string' })],
        ['separatorBefore', cmiF('ContextMenuItem', { kind: 'bool' })],
        ['visible', cmiF('ContextMenuItem', { kind: 'bool' })],
      ]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        cmiP('caption', 'String', null),
        cmiP('separatorBefore', 'Boolean', { kind: 'Bool', value: false }),
        cmiP('enabled', 'Boolean', { kind: 'Bool', value: true }),
        cmiP('visible', 'Boolean', { kind: 'Bool', value: true }),
      ] },
      superClass: 'NativeMenuItem',
      isFinal: false,
      implements: [],
    });
    // AIR: `ContextMenu extends NativeMenu` (measured: `new ContextMenu() is
    // NativeMenu` answers true on adl 51.4.1, and mxmlc resolves the inherited
    // members -- display/addItemAt/removeAllItems/getItemIndex/setItemIndex/
    // removeItemAt/parent all compile on a ContextMenu).
    //
    // The item STORAGE is the INHERITED NativeMenu list, not a second one. Measured
    // on adl 51.4.1 (temp/ctxprobe/api/out2.txt): after addItem x3 the inherited
    // `items` reads 3 and `items[0]` is the very object that was added, and
    // `numItems == items.length`; `customItems` is documented as the same list
    // ("Using this property is equivalent to using the customItems property") and is
    // modelled as an alias here. So every item operation is INHERITED -- only the
    // three members below behave differently on a ContextMenu:
    //   * getItemByName always answers null (measured: a ContextMenuItem AND a
    //     NativeMenuItem inside a ContextMenu both miss, while the same
    //     ContextMenuItem inside a plain NativeMenu IS found -- so this is a
    //     ContextMenu-side rule, not a name-storage quirk);
    //   * setItemIndex always throws RangeError #2006 (measured: every index,
    //     including plainly in-range ones and a foreign item, throws -- the AIR
    //     ContextMenu implementation does not support the call at all);
    //   * display(null, ...) throws ArgumentError #2007, not the #1009 a null
    //     dereference would give.
    this.classMap.set('ContextMenu', {
      fields: new Map([
        ['builtInItems', cmiF('ContextMenu', { kind: 'object', className: 'ContextMenuBuiltInItems' })],
      ]),
      methods: new Map([
        ['hideBuiltInItems', cmiM('ContextMenu', { kind: 'void' }, [])],
        // Inherited-shape overrides (see the note above); the signatures are AIR's.
        // addItem/addItemAt are overridden for the opposite reason: AIR's ContextMenu
        // has NO duplicate check (measured: addItem(a) twice leaves A,B,A and
        // addItemAt(a, 1) on a present item succeeds), while NativeMenu answers #2004.
        ['addItem', cmiM('ContextMenu', { kind: 'object', className: 'NativeMenuItem' }, [{ name: 'item', type: 'NativeMenuItem', defaultValue: null, isRest: false }])],
        ['addItemAt', cmiM('ContextMenu', { kind: 'object', className: 'NativeMenuItem' }, [{ name: 'item', type: 'NativeMenuItem', defaultValue: null, isRest: false }, { name: 'index', type: 'int', defaultValue: null, isRest: false }])],
        ['getItemByName', cmiM('ContextMenu', { kind: 'object', className: 'NativeMenuItem' }, [{ name: 'name', type: 'String', defaultValue: null, isRest: false }])],
        ['setItemIndex', cmiM('ContextMenu', { kind: 'void' }, [{ name: 'item', type: 'NativeMenuItem', defaultValue: null, isRest: false }, { name: 'index', type: 'int', defaultValue: null, isRest: false }])],
        // display(stage, x, y) pops this menu up at a STAGE point. AIR's call is
        // modal (blocks until the menu closes); that contract and its measured
        // event sequence live in emit.ts's context-menu block.
        ['display', cmiM('ContextMenu', { kind: 'void' }, [{ name: 'stage', type: 'Stage', defaultValue: null, isRest: false }, { name: 'x', type: 'Number', defaultValue: null, isRest: false }, { name: 'y', type: 'Number', defaultValue: null, isRest: false }])],
        ['clone', cmiM('ContextMenu', { kind: 'object', className: 'ContextMenu' }, [])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      // ContextMenu.isSupported is a STATIC read answered true on adl 51.4.1
      // (measured), the same shape as NativeMenu.isSupported.
      staticGetters: new Map([
        ['isSupported', { returnType: { kind: 'bool' }, params: [], owner: 'ContextMenu', visibility: 'public', isStatic: true, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      getters: new Map([
        // customItems is the same list `items` names -- the live one, so a caller
        // that mutates it sees the menu change, which is what made it a synonym in
        // the first place. (numItems/items are inherited from NativeMenu.)
        ['customItems', { returnType: { kind: 'array' }, params: [], owner: 'ContextMenu', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      setters: new Map([
        ['customItems', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'Array', defaultValue: null, isRest: false }], owner: 'ContextMenu', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
      ]),
      constructor: { params: [] },
      superClass: 'NativeMenu',
      isFinal: false,
      implements: [],
    });
    // flash.display.Shader / ShaderData / ShaderJob (stage 110). A Pixel Bender
    // kernel cannot be interpreted by an AOT subset, so `new Shader(bytes)` with
    // non-null bytecode fails loudly instead of pretending (the AIR validity error
    // for empty bytecode, ArgumentError #2004, is matched first). `new Shader(null)`
    // is legal in AIR and yields data == null — both measured on adl 51.4.1
    // (temp/shaderprobe). ShaderData is dynamic: kernels are addressed by the
    // parameter names baked into the PBJ metadata, which this subset does not
    // parse, so `data.<name>` resolves through the dynamic slot table.
    const shF = (owner: string, t: CType): FieldInfo => ({ type: t, init: null, visibility: 'private', owner, isStatic: false, isConst: false });
    const shG = (owner: string, t: CType): MethodInfo => ({ returnType: t, params: [], owner, visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    const shS = (owner: string, pt: ASType): MethodInfo => ({ returnType: { kind: 'void' }, params: [{ name: 'value', type: pt, defaultValue: null, isRest: false }], owner, visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true });
    this.classMap.set('ShaderData', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      isDynamic: true,
      implements: [],
    });
    this.classMap.set('Shader', {
      fields: new Map([
        ['_code', shF('Shader', { kind: 'object', className: 'ByteArray' })],
        ['_data', shF('Shader', { kind: 'object', className: 'ShaderData' })],
        ['_precisionHint', shF('Shader', { kind: 'string' })],
      ]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['data', shG('Shader', { kind: 'object', className: 'ShaderData' })],
        ['precisionHint', shG('Shader', { kind: 'string' })],
      ]),
      setters: new Map([
        ['precisionHint', shS('Shader', 'String')],
        // AIR exposes byteCode as write-only; a read is a compile error here (the
        // same loud failure as any setter-only accessor).
        ['byteCode', shS('Shader', 'ByteArray')],
      ]),
      constructor: { params: [
        { name: 'code', type: 'ByteArray', defaultValue: { kind: 'Null' }, isRest: false },
      ] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    this.classMap.set('ShaderJob', {
      fields: new Map([
        ['_shader', shF('ShaderJob', { kind: 'object', className: 'Shader' })],
        ['_target', shF('ShaderJob', { kind: 'object', className: 'Object' })],
        ['_width', shF('ShaderJob', { kind: 'int' })],
        ['_height', shF('ShaderJob', { kind: 'int' })],
        ['_progress', shF('ShaderJob', { kind: 'number' })],
      ]),
      methods: new Map([
        ['start', cmiM('ShaderJob', { kind: 'void' }, [cmiP('waitForCompletion', 'Boolean', { kind: 'Bool', value: false })])],
        ['cancel', cmiM('ShaderJob', { kind: 'void' }, [])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['shader', shG('ShaderJob', { kind: 'object', className: 'Shader' })],
        ['target', shG('ShaderJob', { kind: 'object', className: 'Object' })],
        ['width', shG('ShaderJob', { kind: 'int' })],
        ['height', shG('ShaderJob', { kind: 'int' })],
        ['progress', shG('ShaderJob', { kind: 'number' })],
      ]),
      setters: new Map([
        ['shader', shS('ShaderJob', 'Shader')],
        ['target', shS('ShaderJob', 'Object')],
        ['width', shS('ShaderJob', 'int')],
        ['height', shS('ShaderJob', 'int')],
      ]),
      constructor: { params: [
        { name: 'shader', type: 'Shader', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'target', type: 'Object', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'width', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
        { name: 'height', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
      ] },
      superClass: 'EventDispatcher',
      isFinal: false,
      implements: [],
    });
    // flash.utils.Timer (stage 60): repeating timer extending EventDispatcher.
    // delay/repeatCount are getter/setter pairs (setter validates range); the
    // backing fields store the values. currentCount/running are read-only. The
    // repeating-timer pool and tick live in runtime.ts (as_rep_timer_*), driven by
    // as_timer_tick() from the frame loop; Timer_start registers, Timer__on_tick
    // fires/dispatches/re-arms.
    const tmr = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'Timer', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    const tmg = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'Timer', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    const tms = (pt: ASType): MethodInfo => ({ returnType: { kind: 'void' }, params: [{ name: 'value', type: pt, defaultValue: null, isRest: false }], owner: 'Timer', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true });
    this.classMap.set('Timer', {
      fields: new Map([
        ['delay', mef({ kind: 'number' }, 'Timer')],
        ['repeatCount', mef({ kind: 'int' }, 'Timer')],
        ['currentCount', mef({ kind: 'int' }, 'Timer')],
        ['running', mef({ kind: 'bool' }, 'Timer')],
      ]),
      methods: new Map([
        ['start', tmr({ kind: 'void' }, [])],
        ['stop', tmr({ kind: 'void' }, [])],
        ['reset', tmr({ kind: 'void' }, [])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['delay', tmg({ kind: 'number' })],
        ['repeatCount', tmg({ kind: 'int' })],
        ['currentCount', tmg({ kind: 'int' })],
        ['running', tmg({ kind: 'bool' })],
      ]),
      setters: new Map([
        ['delay', tms('Number')],
        ['repeatCount', tms('int')],
      ]),
      constructor: { params: [
        { name: 'delay', type: 'Number', defaultValue: null, isRest: false },
        { name: 'repeatCount', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
      ] },
      superClass: 'EventDispatcher',
      isFinal: false,
      implements: [],
    });
    // built-in drawing API (flash.display) — stage 37.
    // Graphics accumulates a single SkPath plus current fill/stroke paints; the
    // render() replay (emit.ts as_graphics_render) draws the accumulated path
    // with whichever paint(s) are set. The opaque Skia pointers cross the C
    // boundary as `void*` (`kind: 'null'`), so AS3 never sees their layout.
    const gpf = (): FieldInfo => ({ type: { kind: 'null' }, init: null, visibility: 'public', owner: 'Graphics', isStatic: false, isConst: false });
    const gpm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'Graphics', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    const gpf2 = (): FieldInfo => ({ type: { kind: 'number' }, init: null, visibility: 'private', owner: 'Graphics', isStatic: false, isConst: false });
    const gnum = (name: string, def: number): Param => ({ name, type: 'Number', defaultValue: { kind: 'Num', value: def, isInt: false }, isRest: false });
    const guint = (name: string, def: number): Param => ({ name, type: 'uint', defaultValue: { kind: 'Num', value: def, isInt: true }, isRest: false });
    this.classMap.set('Graphics', {
      fields: new Map([
        ['path', gpf()],
        ['fill', gpf()],
        ['stroke', gpf()],
        // Line thickness of the CURRENT stroke. Not an AIR-visible property: it
        // exists so DisplayObject width/height can add the stroke extent, which
        // adl reports (a 0..100 line with a 10px stroke measures 110x10) while
        // getRect stays 0,0,100,0.
        ['strokeWidth', { type: { kind: 'number' }, init: null, visibility: 'private', owner: 'Graphics', isStatic: false, isConst: false }],
        // Widest stroke ever set on this Graphics, never reset by a flush: the
        // stroke-inclusive bound must cover groups that were already closed.
        ['_max_sw', { type: { kind: 'number' }, init: null, visibility: 'private', owner: 'Graphics', isStatic: false, isConst: false }],
        // CPU-side bounding box of the accumulated path (_bl.._bb + _has_b),
        // maintained by every path mutation. It mirrors SkPath::getBounds() (which
        // includes curve control points) and exists so DisplayObject width/height
        // and the hit test stay measurable in a PURE-C build too, where every Skia
        // stub returns no geometry at all — and it avoids paying an Skia call on
        // every width read on the hot path.
        ['_bl', gpf2()], ['_bt', gpf2()], ['_br', gpf2()], ['_bb', gpf2()],
        ['_has_b', { type: { kind: 'int' }, init: null, visibility: 'private', owner: 'Graphics', isStatic: false, isConst: false }],
        // Ordered draw groups (swc.md §9 E): the current group is (path, fill,
        // stroke); `draws`/`draw_tail` are the already-closed ones. `_cur_has`
        // says whether the current group holds any geometry (so an empty group is
        // never appended), `_cur_open`/`_lastx`/`_lasty` carry the current pen
        // position so a style change mid-path resumes the stroke where it left
        // off instead of dropping the segment.
        ['draws', gpf()], ['draw_tail', gpf()],
        ['_lastx', gpf2()], ['_lasty', gpf2()],
        ['_cur_open', { type: { kind: 'int' }, init: null, visibility: 'private', owner: 'Graphics', isStatic: false, isConst: false }],
        ['_cur_has', { type: { kind: 'int' }, init: null, visibility: 'private', owner: 'Graphics', isStatic: false, isConst: false }],
        // 1 = even-odd (AIR's Graphics default: two same-direction nested drawRect
        // subpaths leave the inner rect hollow, measured temp/editprobe/Ed21 §E).
        // Baked `DefineShape4` geometry that sets UsesFillWindingRule uses even_odd
        // = 0 instead, and every new group re-applies the rule (swc.md §9 E).
        ['_even_odd', { type: { kind: 'int' }, init: null, visibility: 'private', owner: 'Graphics', isStatic: false, isConst: false }],
        // Rasterisation clip (swc.md §9 E): AIR clips a DefineShape to its own
        // ShapeBounds, so a subpath that reaches past them is CUT at the bound.
        // Measured on skin.swc shape #319: its third subpath runs out to x=176.35
        // px while ShapeBounds ends at 124.45 — adl paints nothing beyond 124.45,
        // we painted the whole rect (the "extra block" in the cmp renders).
        // `_clip` = 0 for every Graphics built through the AS3 API.
        ['_clip', { type: { kind: 'int' }, init: null, visibility: 'private', owner: 'Graphics', isStatic: false, isConst: false }],
        ['_clx', gpf2()], ['_cly', gpf2()], ['_clw', gpf2()], ['_clh', gpf2()],
        // A baked MORPH shape reports a box that does NOT follow its geometry:
        // AIR caches the start shape's bounds on a MorphShape, so `width`,
        // `height`, `getBounds` and `getRect` all keep answering the ratio-0 box
        // while the drawn geometry slides to the end shape. Measured on adl
        // 51.4.1 (temp/morph/adl/, skin.swc #70): frames 1..99 report
        // 92.90x41.65 at (-92.90,-10.00) at every ratio. `_mdecl` is 0 for every
        // other Graphics, so `_clip` keeps deciding for plain shapes.
        ['_mdecl', { type: { kind: 'int' }, init: null, visibility: 'private', owner: 'Graphics', isStatic: false, isConst: false }],
        ['_ml', gpf2()], ['_mt', gpf2()], ['_mw', gpf2()], ['_mh', gpf2()],
        // The DisplayObject that owns this Graphics surface (set by the Shape /
        // Sprite graphics getter). Drawing methods mark it dirty so a cached
        // ancestor re-bakes on the next frame (write-time invalidation).
        ['_owner', { type: { kind: 'object', className: 'DisplayObject' }, init: null, visibility: 'private', owner: 'Graphics', isStatic: false, isConst: false }],
      ]),
      methods: new Map([
        ['moveTo', gpm({ kind: 'void' }, [greq('x', 'Number'), greq('y', 'Number')])],
        ['lineTo', gpm({ kind: 'void' }, [greq('x', 'Number'), greq('y', 'Number')])],
        ['curveTo', gpm({ kind: 'void' }, [greq('controlX', 'Number'), greq('controlY', 'Number'), greq('anchorX', 'Number'), greq('anchorY', 'Number')])],
        // AIR: cubicCurveTo(controlX1, controlY1, controlX2, controlY2, anchorX,
        // anchorY) -- six parameters, so `cubicCurveTo.length` is 6 (measured on
        // adl 51.4.1). The call itself never throws, not even for NaN or as the
        // first command of an empty path (also measured).
        ['cubicCurveTo', gpm({ kind: 'void' }, [
          greq('controlX1', 'Number'), greq('controlY1', 'Number'),
          greq('controlX2', 'Number'), greq('controlY2', 'Number'),
          greq('anchorX', 'Number'), greq('anchorY', 'Number'),
        ])],
        ['beginFill', gpm({ kind: 'void' }, [greq('color', 'uint'), gnum('alpha', 1)])],
        // AIR: beginBitmapFill(bitmap:BitmapData, matrix:Matrix = null,
        // repeat:Boolean = true, smooth:Boolean = false). A null matrix is the
        // identity, i.e. the bitmap's own pixel rect at the shape's origin.
        ['beginBitmapFill', gpm({ kind: 'void' }, [
          { name: 'bitmap', type: 'BitmapData', defaultValue: null, isRest: false },
          { name: 'matrix', type: 'Matrix', defaultValue: { kind: 'Null' }, isRest: false },
          { name: 'repeat', type: 'Boolean', defaultValue: { kind: 'Bool', value: true }, isRest: false },
          { name: 'smooth', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        ])],
        ['endFill', gpm({ kind: 'void' }, [])],
        ['lineStyle', gpm({ kind: 'void' }, [
          gnum('thickness', 0), guint('color', 0), gnum('alpha', 1),
          // AIR's full parameter list (stage 98, clearing the away3d wall at
          // AwayStats.as:384): pixelHinting/scaleMode/caps/joints/miterLimit.
          // caps/joints/miterLimit are applied to the Skia stroke; pixelHinting
          // has no Skia equivalent and scaleMode only models "normal" (both are
          // accepted and documented in README's limitations).
          { name: 'pixelHinting', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
          { name: 'scaleMode', type: 'String', defaultValue: { kind: 'Str', value: 'normal' }, isRest: false },
          { name: 'caps', type: 'String', defaultValue: { kind: 'Null' }, isRest: false },
          { name: 'joints', type: 'String', defaultValue: { kind: 'Null' }, isRest: false },
          gnum('miterLimit', 3),
        ])],
        // AIR: beginGradientFill(type:String, colors:Array, alphas:Array,
        // ratios:Array, matrix:Matrix = null, spreadMethod:String = "pad",
        // interpolationMethod:String = "rgb", focalPointRatio:Number = 0). The three
        // trailing optionals MUST be registered: the prototype is generated from the
        // registration, so a missing one made a documented 8-argument call (e.g.
        // CalendarSkin.as:133) a hard "too many arguments" error.
        ['beginGradientFill', gpm({ kind: 'void' }, [
          { name: 'type', type: 'String', defaultValue: null, isRest: false },
          { name: 'colors', type: 'Array', defaultValue: null, isRest: false },
          { name: 'alphas', type: 'Array', defaultValue: null, isRest: false },
          { name: 'ratios', type: 'Array', defaultValue: null, isRest: false },
          { name: 'matrix', type: 'Matrix', defaultValue: { kind: 'Null' }, isRest: false },
          { name: 'spreadMethod', type: 'String', defaultValue: { kind: 'Str', value: 'pad' }, isRest: false },
          { name: 'interpolationMethod', type: 'String', defaultValue: { kind: 'Str', value: 'rgb' }, isRest: false },
          gnum('focalPointRatio', 0),
        ])],
        ['drawRect', gpm({ kind: 'void' }, [greq('x', 'Number'), greq('y', 'Number'), greq('width', 'Number'), greq('height', 'Number')])],
        // AIR: Graphics.drawRoundRect(x, y, width, height, ellipseWidth,
        // ellipseHeight = NaN) — the documented default is NaN, and AIR treats a NaN
        // ellipseHeight as "use ellipseWidth" while a NaN ellipseWidth is
        // ArgumentError #2004 (both measured, temp/g16g19g20/RoundArgs.as). The old
        // `gnum(..., 0)` default made the omitted-argument call a SQUARE rect: the
        // five-argument sweep row was 0,0..39,39 against AIR's 4,2,1,1,... corner.
        ['drawRoundRect', gpm({ kind: 'void' }, [greq('x', 'Number'), greq('y', 'Number'), greq('width', 'Number'), greq('height', 'Number'), greq('ellipseWidth', 'Number'), { name: 'ellipseHeight', type: 'Number', defaultValue: { kind: 'Num', value: NaN, isInt: false }, isRest: false }])],
        ['drawCircle', gpm({ kind: 'void' }, [greq('x', 'Number'), greq('y', 'Number'), greq('radius', 'Number')])],
        // AIR's drawEllipse(x, y, width, height): the oval inscribed in that rect.
        ['drawEllipse', gpm({ kind: 'void' }, [greq('x', 'Number'), greq('y', 'Number'), greq('width', 'Number'), greq('height', 'Number')])],
        // AIR: drawTriangles(vertices:Vector.<Number>, indices:Vector.<int> = null,
        // uvtData:Vector.<Number> = null, culling:String = "none"). Note the vertices
        // come FIRST here, unlike Context3D.drawTriangles (WireframeMapGenerator calls
        // g.drawTriangles(uvPositions, indexClone, null, TriangleCulling.NONE)).
        ['drawTriangles', gpm({ kind: 'void' }, [
          { name: 'vertices', type: 'Vector.<Number>', defaultValue: null, isRest: false },
          { name: 'indices', type: 'Vector.<int>', defaultValue: { kind: 'Null' }, isRest: false },
          { name: 'uvtData', type: 'Vector.<Number>', defaultValue: { kind: 'Null' }, isRest: false },
          { name: 'culling', type: 'String', defaultValue: { kind: 'Str', value: 'none' }, isRest: false },
        ])],
        // AIR: drawPath(commands:Vector.<int>, data:Vector.<Number>,
        // winding:String = GraphicsPathWinding.EVEN_ODD) -- three parameters,
        // so `drawPath.length` is 3 (measured). The interpreter lives in
        // Graphics_drawPath; its reference behaviour is pinned in
        // docs/zh-cn/as3-semantics.md and temp/g242526 (G26).
        ['drawPath', gpm({ kind: 'void' }, [
          { name: 'commands', type: 'Vector.<int>', defaultValue: null, isRest: false },
          { name: 'data', type: 'Vector.<Number>', defaultValue: null, isRest: false },
          { name: 'winding', type: 'String', defaultValue: { kind: 'Str', value: 'evenOdd' }, isRest: false },
        ])],
        ['clear', gpm({ kind: 'void' }, [])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    // Shape is a leaf drawable (not a container): one Graphics instance.
    const shpf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'Shape', isStatic: false, isConst: false });
    this.classMap.set('Shape', {
      fields: new Map([['graphics', shpf({ kind: 'object', className: 'Graphics' })]]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'DisplayObject',
      isFinal: false,
      implements: [],
    });
    // Authored-only leaves: neither is a Shape or InteractiveObject in AIR.
    for (const name of ['MorphShape', 'StaticText']) {
      const field = (type: CType): FieldInfo => ({ type, init: null, visibility: 'private', owner: name, isStatic: false, isConst: false });
      this.classMap.set(name, {
        fields: new Map([['_graphics', field({ kind: 'object', className: 'Graphics' })],
          ...(name === 'StaticText' ? [['_text', field({ kind: 'string' })] as [string, FieldInfo]] : [])]),
        methods: new Map(), staticFields: new Map(), staticMethods: new Map(),
        getters: name === 'StaticText' ? new Map([['text', { returnType: { kind: 'string' }, params: [], visibility: 'public', owner: name, isStatic: false, isFinal: true, isGetter: true, isSetter: false }]]) : new Map(),
        setters: new Map(), constructor: { params: [] }, superClass: 'DisplayObject', isFinal: true, implements: [],
      });
    }
    // Bitmap draws a BitmapData; BitmapData holds raw RGBA pixels (getPixel/
    // setPixel) plus an optional decoded SkImage (loaded via the non-standard
    // loadFile hook) used by render().
    const bmpf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'Bitmap', isStatic: false, isConst: false });
    this.classMap.set('Bitmap', {
      fields: new Map([
        ['bitmapData', bmpf({ kind: 'object', className: 'BitmapData' })],
        // The BitmapData this Bitmap is currently bound to (mirrors `bitmapData`
        // but tracks the OLD value so a swap can unbind from the previous _refs).
        ['_bound_bd', bmpf({ kind: 'object', className: 'BitmapData' })],
        ['smoothing', bmpf({ kind: 'bool' })],
        // pixelSnapping: a plain String field, because in this backend no pixel
        // snapping ever happens -- the value is stored and read back verbatim
        // (which is all a program can observe besides rendering) rather than
        // silently defaulted. Its documented default is PixelSnapping.AUTO, so the
        // field carries that initializer instead of null.
        ['pixelSnapping', { ...bmpf({ kind: 'string' }), init: { kind: 'Str', value: 'auto' } as const }],
      ]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map([
        // `bitmapData` stays a FIELD for reads (plain `bmp->bitmapData`), but
        // writes go through a setter so the BitmapData↔Bitmap reverse edge can be
        // re-wired: unbind from the old data, bind to the new one, then mark the
        // bitmap render-dirty (docs/zh-cn/repaint-boundary.md §BitmapData).
        ['bitmapData', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'BitmapData', defaultValue: null, isRest: false }], owner: 'Bitmap', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
      ]),
      constructor: { params: [
        { name: 'bitmapData', type: 'BitmapData', defaultValue: { kind: 'Null' }, isRest: false },
        // AIR's full signature: Bitmap(bitmapData = null, pixelSnapping = "auto",
        // smoothing = false). The app passes all three (`new Bitmap(bd,
        // PixelSnapping.NEVER, true)`), so the extra two parameters are part of the
        // shape and are stored in the matching fields.
        { name: 'pixelSnapping', type: 'String', defaultValue: { kind: 'Str', value: 'auto' }, isRest: false },
        { name: 'smoothing', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
      ] },
      superClass: 'DisplayObject',
      isFinal: false,
      implements: [],
    });
    const bdf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'BitmapData', isStatic: false, isConst: false });
    const bdm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'BitmapData', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    this.classMap.set('BitmapData', {
      fields: new Map([
        ['width', bdf({ kind: 'int' })],
        ['height', bdf({ kind: 'int' })],
        ['transparent', bdf({ kind: 'bool' })],
        ['pixels', bdf({ kind: 'null' })],
        ['image', bdf({ kind: 'null' })],
        // Internal render bookkeeping for bitmaps built from raw pixels (see
        // as_bmd_live_image in emit.ts): `_live_image` is the cached SkImage view
        // of `pixels`, `_px_ver` is bumped by every mutator, `_live_ver` records
        // the version the cache was built from. Named with a leading underscore so
        // they read as backend state, like the other `_`-prefixed fields.
        ['_live_image', bdf({ kind: 'null' })],
        ['_px_ver', bdf({ kind: 'uint' })],
        ['_live_ver', bdf({ kind: 'uint' })],
        // Per-instance identity for the render fingerprint (阶段二百八十一). The
        // fingerprint hashed only `image` + `_px_ver`, and those are IDENTICAL
        // for two bitmaps built the same way: `new BitmapData(w, h, true, 0)`
        // plus one draw() leaves image == NULL and _px_ver == 1 both times. So
        // handing a Bitmap the NEXT image's bitmapData never moved the hash, and
        // a baked ancestor replayed the previous picture forever (measured on the
        // meeting client: every slide after the first one froze). A monotonic id,
        // unlike a pointer, cannot be re-used by a later allocation.
        ['_uid', bdf({ kind: 'uint' })],
        // Reverse edge for write-time invalidation: the set of Bitmap objects
        // currently displaying this bitmap data. Every mutator bumps `_px_ver` AND
        // marks each referring Bitmap render-dirty, so a cached ancestor re-bakes
        // without a per-frame pixel fingerprint. Strongly held: the mark-sweep GC
        // reclaims the Bitmap↔BitmapData cycle as a whole once the display tree no
        // longer reaches it (a removed Bitmap is also unbound by removeChild).
        ['_refs', bdf({ kind: 'array' })],
        // Compact I420 planar YUV buffer (Y[w*h] | U[w*h/4] | V[w*h/4]), written by
        // setYuv420 (--features yuv420, ASC_USE_YUV420) and mutually exclusive with
        // `pixels`: any ordinary mutator writing `pixels` releases `_yuv_data`. GC-heap
        // GCT_BYTES, like `pixels`. The field always exists (internal state, not part of
        // the AS3-visible surface), so a default build's symbol table stays AIR-identical.
        ['_yuv_data', bdf({ kind: 'null' })],
      ]),
      methods: new Map([
        ['getPixel', bdm({ kind: 'uint' }, [
          { name: 'x', type: 'int', defaultValue: null, isRest: false },
          { name: 'y', type: 'int', defaultValue: null, isRest: false },
        ])],
        ['setPixel', bdm({ kind: 'void' }, [
          { name: 'x', type: 'int', defaultValue: null, isRest: false },
          { name: 'y', type: 'int', defaultValue: null, isRest: false },
          { name: 'color', type: 'uint', defaultValue: null, isRest: false },
        ])],
        // getPixel32/setPixel32: the ARGB (alpha-inclusive) counterparts of
        // getPixel/setPixel. `pixels` stores straight ARGB 0xAARRGGBB, which is
        // exactly what these return/take (see the ARGB contract note in TODO.md
        // and swc.md §3.2). setPixel32 honors alpha only for a transparent
        // BitmapData, like AIR.
        ['getPixel32', bdm({ kind: 'uint' }, [
          { name: 'x', type: 'int', defaultValue: null, isRest: false },
          { name: 'y', type: 'int', defaultValue: null, isRest: false },
        ])],
        ['setPixel32', bdm({ kind: 'void' }, [
          { name: 'x', type: 'int', defaultValue: null, isRest: false },
          { name: 'y', type: 'int', defaultValue: null, isRest: false },
          { name: 'color', type: 'uint', defaultValue: null, isRest: false },
        ])],
        ['loadFile', bdm({ kind: 'void' }, [{ name: 'path', type: 'String', defaultValue: null, isRest: false }])],
        ['fillRect', bdm({ kind: 'void' }, [
          { name: 'rect', type: 'Rectangle', defaultValue: null, isRest: false },
          { name: 'color', type: 'uint', defaultValue: null, isRest: false },
        ])],
        // draw(source:IBitmapDrawable, ...) -- AIR's parameter type, NOT BitmapData.
        // A statically typed MovieClip/Sprite/Loader/Stage argument passes straight
        // through (DisplayObject branch of the runtime), a BitmapData samples its
        // pixels, and a dynamic (`*`) argument is checked at run time: BitmapData or
        // any DisplayObject is accepted, everything else throws
        // #1034 "cannot convert <v> to flash.display.IBitmapDrawable."
        ['draw', bdm({ kind: 'void' }, [
          { name: 'source', type: 'IBitmapDrawable', defaultValue: null, isRest: false },
          { name: 'matrix', type: 'Matrix', defaultValue: { kind: 'Null' }, isRest: false },
          { name: 'colorTransform', type: 'ColorTransform', defaultValue: { kind: 'Null' }, isRest: false },
          { name: 'blendMode', type: 'String', defaultValue: { kind: 'Null' }, isRest: false },
          { name: 'clipRect', type: 'Rectangle', defaultValue: { kind: 'Null' }, isRest: false },
          { name: 'smoothing', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        ])],
        ['applyFilter', bdm({ kind: 'void' }, [
          { name: 'sourceBitmapData', type: 'BitmapData', defaultValue: null, isRest: false },
          { name: 'sourceRect', type: 'Rectangle', defaultValue: null, isRest: false },
          { name: 'destPoint', type: 'Point', defaultValue: null, isRest: false },
          { name: 'filter', type: 'BitmapFilter', defaultValue: null, isRest: false },
        ])],
        ['perlinNoise', bdm({ kind: 'void' }, [
          { name: 'baseX', type: 'Number', defaultValue: null, isRest: false },
          { name: 'baseY', type: 'Number', defaultValue: null, isRest: false },
          { name: 'numOctaves', type: 'uint', defaultValue: null, isRest: false },
          { name: 'randomSeed', type: 'int', defaultValue: null, isRest: false },
          { name: 'stitch', type: 'Boolean', defaultValue: null, isRest: false },
          { name: 'fractalNoise', type: 'Boolean', defaultValue: null, isRest: false },
        ])],
        ['dispose', bdm({ kind: 'void' }, [])],
        // encode(rect, compressor, byteArray, byteArrayOffset = 0): serialize the
        // pixels through the named compressor (JPEGEncoderOptions /
        // PNGEncoderOptions). adl 51.4.1 describeType: exactly THREE parameters
        // (rect, compressor, byteArray=null) -- there is NO byteArrayOffset (the
        // older 4-param model was wrong; the byteArrayOffset string in airglobal
        // belongs to Texture.uploadFromBitmapData). encode writes at the ByteArray's
        // current `position`, advancing it and auto-extending length (writeBytes
        // semantics). PNG is real (SkPngEncoder is linked, stage 421); JPEG encoding
        // is still off in the vendored Skia (skia_use_libjpeg_turbo_encode=false) and
        // reports the gap rather than writing the wrong format's bytes.
        ['encode', bdm({ kind: 'void' }, [
          { name: 'rect', type: 'Rectangle', defaultValue: null, isRest: false },
          { name: 'compressor', type: 'Object', defaultValue: null, isRest: false },
          { name: 'byteArray', type: 'ByteArray', defaultValue: { kind: 'Null' }, isRest: false },
        ])],
        ['setPixels', bdm({ kind: 'void' }, [
          { name: 'rect', type: 'Rectangle', defaultValue: null, isRest: false },
          { name: 'inputByteArray', type: 'ByteArray', defaultValue: null, isRest: false },
        ])],
        // getPixels(rect): the same byte layout setPixels reads, returned in a FRESH
        // ByteArray (VideoPlayer caches a decoded frame this way before re-uploading
        // it through RectangleTexture.uploadFromByteArray).
        ['getPixels', bdm({ kind: 'object', className: 'ByteArray' }, [
          { name: 'rect', type: 'Rectangle', defaultValue: null, isRest: false },
        ])],
        ['copyPixels', bdm({ kind: 'void' }, [
          { name: 'sourceBitmapData', type: 'BitmapData', defaultValue: null, isRest: false },
          { name: 'sourceRect', type: 'Rectangle', defaultValue: null, isRest: false },
          { name: 'destPoint', type: 'Point', defaultValue: null, isRest: false },
          { name: 'alphaBitmapData', type: 'BitmapData', defaultValue: { kind: 'Null' }, isRest: false },
          { name: 'alphaPoint', type: 'Point', defaultValue: { kind: 'Null' }, isRest: false },
          { name: 'mergeAlpha', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        ])],
        // copyChannel (stage 110, away3d SplatBlendBitmapTexture): straight 8-bit
        // channel transfer between two ARGB buffers. AIR's channel selectors are
        // BitmapDataChannel.RED/GREEN/BLUE/ALPHA == 1/2/4/8.
        ['copyChannel', bdm({ kind: 'void' }, [
          { name: 'sourceBitmapData', type: 'BitmapData', defaultValue: null, isRest: false },
          { name: 'sourceRect', type: 'Rectangle', defaultValue: null, isRest: false },
          { name: 'destPoint', type: 'Point', defaultValue: null, isRest: false },
          { name: 'sourceChannel', type: 'uint', defaultValue: null, isRest: false },
          { name: 'destChannel', type: 'uint', defaultValue: null, isRest: false },
        ])],
        // clone/scroll/setVector/lock/unlock (stage 111, away3d walls: `BitmapData
        // has no method 'clone'` in SplatBlendBitmapTexture and `'scroll'` in
        // AwayStats). Signatures are AIR's: scroll(x:int, y:int), setVector(rect,
        // inputVector:Vector.<uint>), clone():BitmapData. lock/unlock exist in AIR
        // (deprecated there) and are accepted as a no-op: our pixel buffer is
        // always live, so there is nothing to stage or flush.
        ['clone', bdm({ kind: 'object', className: 'BitmapData' }, [])],
        ['scroll', bdm({ kind: 'void' }, [
          { name: 'x', type: 'int', defaultValue: null, isRest: false },
          { name: 'y', type: 'int', defaultValue: null, isRest: false },
        ])],
        ['setVector', bdm({ kind: 'void' }, [
          { name: 'rect', type: 'Rectangle', defaultValue: null, isRest: false },
          { name: 'inputVector', type: 'Vector.<uint>', defaultValue: null, isRest: false },
        ])],
        ['getVector', bdm({ kind: 'vector', elem: { kind: 'uint' } }, [
          { name: 'rect', type: 'Rectangle', defaultValue: null, isRest: false },
        ])],
        ['lock', bdm({ kind: 'void' }, [])],
        ['unlock', bdm({ kind: 'void' }, [])],
        // copyPixelsToByteArray(rect, data, offset=0): the pixel buffer of a
        // rectangle, written into a ByteArray as 4 bytes per pixel in the
        // ByteArray's endianness (AIR's documented layout; the same one
        // setPixels reads back).
        ['copyPixelsToByteArray', bdm({ kind: 'void' }, [
          { name: 'rect', type: 'Rectangle', defaultValue: null, isRest: false },
          { name: 'data', type: 'ByteArray', defaultValue: null, isRest: false },
          { name: 'byteArrayOffset', type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
        ])],
        // setYuv420(rect, inputByteArray) — E20 enhancement (--features yuv420).
        // Present only when the switch is on so a default build's symbol table is
        // byte-for-byte AIR (AIR's BitmapData has no such member). Stores compact
        // I420 planar YUV, rendered as a GPU texture by as_bmd_live_image.
        ...(this.hasFeature('yuv420') ? [['setYuv420', bdm({ kind: 'void' }, [
          { name: 'rect', type: 'Rectangle', defaultValue: null, isRest: false },
          { name: 'inputByteArray', type: 'ByteArray', defaultValue: null, isRest: false },
        ])]] : []),
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['rect', { returnType: { kind: 'object', className: 'Rectangle' }, params: [], owner: 'BitmapData', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      setters: new Map(),
      constructor: { params: [
        { name: 'width', type: 'int', defaultValue: null, isRest: false },
        { name: 'height', type: 'int', defaultValue: null, isRest: false },
        { name: 'transparent', type: 'Boolean', defaultValue: { kind: 'Bool', value: true }, isRest: false },
        { name: 'fillColor', type: 'uint', defaultValue: { kind: 'Num', value: 4294967295, isInt: true }, isRest: false },
      ] },
      superClass: 'Object',
      isFinal: false,
      // The second IBitmapDrawable implementor (the first is DisplayObject):
      // BitmapData is not a DisplayObject, it is a sibling root.
      implements: ['IBitmapDrawable'],
    });
    // flash.display.BitmapDataChannel: uint channel selectors used by
    // BitmapData.copyChannel / DisplacementMapFilter componentX/Y.
    const bdc = (value: number): FieldInfo => ({ type: { kind: 'uint' }, init: { kind: 'Num', value, isInt: true }, visibility: 'public', owner: 'BitmapDataChannel', isStatic: true, isConst: true });
    this.classMap.set('BitmapDataChannel', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map([
        ['RED', bdc(1)],
        ['GREEN', bdc(2)],
        ['BLUE', bdc(4)],
        ['ALPHA', bdc(8)],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    // flash.filters (stage 61): BitmapFilter abstract base + concrete filters.
    // These are value bundles (numeric fields); rasterization happens in
    // BitmapData_applyFilter via a separable repeated box blur (BlurFilter).
    const flf = (t: CType, owner: string): FieldInfo => ({ type: t, init: null, visibility: 'public', owner, isStatic: false, isConst: false });
    const flm = (ret: CType, params: Param[], owner: string): MethodInfo => ({ returnType: ret, params, owner, visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    this.classMap.set('BitmapFilter', {
      fields: new Map([
        // The DisplayObject this filter is attached to (set by DisplayObject_set_filters).
        // Filter field writes mark this owner render-dirty: the reverse edge lets a
        // `blur.blurX = 5` reach the object it filters (阶段三百六十六 等价性验证).
        ['_owner', { type: { kind: 'object', className: 'DisplayObject' }, init: null, visibility: 'private', owner: 'BitmapFilter', isStatic: false, isConst: false }],
      ]),
      methods: new Map([
        ['clone', flm({ kind: 'object', className: 'BitmapFilter' }, [], 'BitmapFilter')],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    this.classMap.set('BlurFilter', {
      fields: new Map([
        ['blurX', flf({ kind: 'number' }, 'BlurFilter')],
        ['blurY', flf({ kind: 'number' }, 'BlurFilter')],
        ['quality', flf({ kind: 'int' }, 'BlurFilter')],
      ]),
      methods: new Map([
        ['clone', flm({ kind: 'object', className: 'BitmapFilter' }, [], 'BlurFilter')],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'blurX', type: 'Number', defaultValue: { kind: 'Num', value: 4, isInt: true }, isRest: false },
        { name: 'blurY', type: 'Number', defaultValue: { kind: 'Num', value: 4, isInt: true }, isRest: false },
        { name: 'quality', type: 'int', defaultValue: { kind: 'Num', value: 1, isInt: true }, isRest: false },
      ] },
      superClass: 'BitmapFilter',
      isFinal: false,
      implements: [],
    });
    this.classMap.set('DropShadowFilter', {
      fields: new Map([
        ['distance', flf({ kind: 'number' }, 'DropShadowFilter')],
        ['angle', flf({ kind: 'number' }, 'DropShadowFilter')],
        ['color', flf({ kind: 'uint' }, 'DropShadowFilter')],
        ['alpha', flf({ kind: 'number' }, 'DropShadowFilter')],
        ['blurX', flf({ kind: 'number' }, 'DropShadowFilter')],
        ['blurY', flf({ kind: 'number' }, 'DropShadowFilter')],
        ['strength', flf({ kind: 'number' }, 'DropShadowFilter')],
        ['quality', flf({ kind: 'int' }, 'DropShadowFilter')],
        ['inner', flf({ kind: 'bool' }, 'DropShadowFilter')],
        ['knockout', flf({ kind: 'bool' }, 'DropShadowFilter')],
        ['hideObject', flf({ kind: 'bool' }, 'DropShadowFilter')],
        // C-runtime-only: skip painting the source under the shadow. Mirrors AS3's
        // hideObject, and carries the SWC CompositeSource bit for the same purpose.
        ['_shadow_only', { type: { kind: 'bool' }, init: null, visibility: 'private', owner: 'DropShadowFilter', isStatic: false, isConst: false }],
      ]),
      methods: new Map([
        ['clone', flm({ kind: 'object', className: 'BitmapFilter' }, [], 'DropShadowFilter')],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'distance', type: 'Number', defaultValue: { kind: 'Num', value: 4, isInt: true }, isRest: false },
        { name: 'angle', type: 'Number', defaultValue: { kind: 'Num', value: 45, isInt: true }, isRest: false },
        { name: 'color', type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
        { name: 'alpha', type: 'Number', defaultValue: { kind: 'Num', value: 1, isInt: true }, isRest: false },
        { name: 'blurX', type: 'Number', defaultValue: { kind: 'Num', value: 4, isInt: true }, isRest: false },
        { name: 'blurY', type: 'Number', defaultValue: { kind: 'Num', value: 4, isInt: true }, isRest: false },
        { name: 'strength', type: 'Number', defaultValue: { kind: 'Num', value: 1, isInt: true }, isRest: false },
        { name: 'quality', type: 'int', defaultValue: { kind: 'Num', value: 1, isInt: true }, isRest: false },
        { name: 'inner', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        { name: 'knockout', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        { name: 'hideObject', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
      ] },
      superClass: 'BitmapFilter',
      isFinal: false,
      implements: [],
    });
    this.classMap.set('GlowFilter', {
      fields: new Map([
        ['color', flf({ kind: 'uint' }, 'GlowFilter')],
        ['alpha', flf({ kind: 'number' }, 'GlowFilter')],
        ['blurX', flf({ kind: 'number' }, 'GlowFilter')],
        ['blurY', flf({ kind: 'number' }, 'GlowFilter')],
        ['strength', flf({ kind: 'number' }, 'GlowFilter')],
        ['quality', flf({ kind: 'int' }, 'GlowFilter')],
        ['inner', flf({ kind: 'bool' }, 'GlowFilter')],
        ['knockout', flf({ kind: 'bool' }, 'GlowFilter')],
        // Draw the halo WITHOUT the source on top. AS3 has no such flag on a glow;
        // the SWC `FILTERLIST`'s CompositeSource bit does (swc.md §9.2 F4), and it
        // reaches the rasterizer through this C-runtime-only field (never visible
        // to AS3 name resolution, exactly like Sprite._graphics).
        ['_shadow_only', { type: { kind: 'bool' }, init: null, visibility: 'private', owner: 'GlowFilter', isStatic: false, isConst: false }],
      ]),
      methods: new Map([
        ['clone', flm({ kind: 'object', className: 'BitmapFilter' }, [], 'GlowFilter')],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'color', type: 'uint', defaultValue: { kind: 'Num', value: 16711680, isInt: true }, isRest: false },
        { name: 'alpha', type: 'Number', defaultValue: { kind: 'Num', value: 1, isInt: true }, isRest: false },
        { name: 'blurX', type: 'Number', defaultValue: { kind: 'Num', value: 6, isInt: true }, isRest: false },
        { name: 'blurY', type: 'Number', defaultValue: { kind: 'Num', value: 6, isInt: true }, isRest: false },
        { name: 'strength', type: 'Number', defaultValue: { kind: 'Num', value: 2, isInt: true }, isRest: false },
        { name: 'quality', type: 'int', defaultValue: { kind: 'Num', value: 1, isInt: true }, isRest: false },
        { name: 'inner', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
        { name: 'knockout', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
      ] },
      superClass: 'BitmapFilter',
      isFinal: false,
      implements: [],
    });
    this.classMap.set('BitmapFilterQuality', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map([
        ['LOW', { type: { kind: 'int' }, init: { kind: 'Num', value: 1, isInt: true }, visibility: 'public', owner: 'BitmapFilterQuality', isStatic: true, isConst: true }],
        ['MEDIUM', { type: { kind: 'int' }, init: { kind: 'Num', value: 2, isInt: true }, visibility: 'public', owner: 'BitmapFilterQuality', isStatic: true, isConst: true }],
        ['HIGH', { type: { kind: 'int' }, init: { kind: 'Num', value: 3, isInt: true }, visibility: 'public', owner: 'BitmapFilterQuality', isStatic: true, isConst: true }],
      ]),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    // flash.utils.ByteArray — growable big-endian byte buffer with read/write
    // primitives and zlib compress/uncompress (stage 36 runtime support). `data`
    // is the raw byte buffer; `length`/`position` are AS3-visible; `capacity` is
    // internal. `bytesAvailable` is a read-only getter (length - position).
    const bayf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'ByteArray', isStatic: false, isConst: false });
    const bayg = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'ByteArray', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    const baym = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'ByteArray', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    this.classMap.set('ByteArray', {
      fields: new Map([
        ['data', bayf({ kind: 'null' })],
        // `length` stays a physical slot (the generated struct needs it) but is
        // resolved through the accessor pair below, exactly like
        // DisplayObject.cacheAsBitmap.
        ['length', bayf({ kind: 'int' })],
        ['capacity', bayf({ kind: 'int' })],
        ['position', bayf({ kind: 'int' })],
        // endian/objectEncoding are IDataInput/IDataOutput accessors in AIR;
        // `isAccessor` marks the C slot as that accessor pair for pass 4.
        ['endian', { ...bayf({ kind: 'string' }), isAccessor: true }],
        // ObjectEncoding.AMF3 is the documented (and measured) default for both
        // ByteArray and URLStream; readObject/writeObject consult it.
        ['objectEncoding', { ...bayf({ kind: 'uint' }), isAccessor: true }],
      ]),
      methods: new Map([
        ['writeByte', baym({ kind: 'void' }, [{ name: 'v', type: 'int', defaultValue: null, isRest: false }])],
        ['writeShort', baym({ kind: 'void' }, [{ name: 'v', type: 'int', defaultValue: null, isRest: false }])],
        ['writeInt', baym({ kind: 'void' }, [{ name: 'v', type: 'int', defaultValue: null, isRest: false }])],
        ['writeUnsignedInt', baym({ kind: 'void' }, [{ name: 'v', type: 'uint', defaultValue: null, isRest: false }])],
        ['writeFloat', baym({ kind: 'void' }, [{ name: 'v', type: 'Number', defaultValue: null, isRest: false }])],
        // IDataOutput declares writeDouble alongside writeFloat; readDouble has
        // been here since stage 36, so the asymmetric half was an omission.
        ['writeDouble', baym({ kind: 'void' }, [{ name: 'v', type: 'Number', defaultValue: null, isRest: false }])],
        ['writeUTFBytes', baym({ kind: 'void' }, [{ name: 's', type: 'String', defaultValue: null, isRest: false }])],
        ['writeUTF', baym({ kind: 'void' }, [{ name: 'value', type: 'String', defaultValue: null, isRest: false }])],
        ['writeBytes', baym({ kind: 'void' }, [
          { name: 'bytes', type: 'ByteArray', defaultValue: null, isRest: false },
          { name: 'offset', type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
          { name: 'length', type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
        ])],
        ['readByte', baym({ kind: 'int' }, [])],
        ['readUnsignedByte', baym({ kind: 'uint' }, [])],
        ['readShort', baym({ kind: 'int' }, [])],
        ['readUnsignedShort', baym({ kind: 'uint' }, [])],
        ['readInt', baym({ kind: 'int' }, [])],
        ['readUnsignedInt', baym({ kind: 'uint' }, [])],
        ['readFloat', baym({ kind: 'number' }, [])],
        ['readDouble', baym({ kind: 'number' }, [])],
        ['readUTF', baym({ kind: 'string' }, [])],
        ['readUTFBytes', baym({ kind: 'string' }, [{ name: 'length', type: 'uint', defaultValue: null, isRest: false }])],
        // IDataInput/IDataOutput multi-byte + boolean (stage 94-4). readMultiByte
        // decodes with the named charset (utf-8 / unicode / gbk / system code
        // pages), writeMultiByte encodes into it; both honour `endian` for the
        // UTF-16 family. readBoolean treats any non-zero byte as true and
        // writeBoolean emits one byte, both measured on adl 51.4.1.
        ['readMultiByte', baym({ kind: 'string' }, [
          { name: 'length', type: 'uint', defaultValue: null, isRest: false },
          { name: 'charSet', type: 'String', defaultValue: null, isRest: false },
        ])],
        ['writeMultiByte', baym({ kind: 'void' }, [
          { name: 'value', type: 'String', defaultValue: null, isRest: false },
          { name: 'charSet', type: 'String', defaultValue: null, isRest: false },
        ])],
        ['readBoolean', baym({ kind: 'bool' }, [])],
        ['writeBoolean', baym({ kind: 'void' }, [{ name: 'value', type: 'Boolean', defaultValue: null, isRest: false }])],
        // AMF3 object serialization (stage 94-4). readObject/writeObject are
        // driven by `objectEncoding` (AMF3 only; AMF0 throws -- registered).
        ['readObject', baym({ kind: 'any' }, [])],
        ['writeObject', baym({ kind: 'void' }, [{ name: 'object', type: 'any', defaultValue: null, isRest: false }])],
        ['readBytes', baym({ kind: 'void' }, [
          { name: 'bytes', type: 'ByteArray', defaultValue: null, isRest: false },
          { name: 'offset', type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
          { name: 'length', type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
        ])],
        // AIR's algorithm parameter: "zlib" (the default; "deflate" is accepted as
        // the same thing) or "lzma". The lzma codec is not implemented by this
        // subset: it fails loudly at runtime instead of silently producing zlib
        // output (AWD2Parser passes COMPRESSIONMODE_LZMA).
        ['compress', baym({ kind: 'void' }, [{ name: 'algorithm', type: 'String', defaultValue: { kind: 'Str', value: 'zlib' }, isRest: false }])],
        ['uncompress', baym({ kind: 'void' }, [{ name: 'algorithm', type: 'String', defaultValue: { kind: 'Str', value: 'zlib' }, isRest: false }])],
        ['clear', baym({ kind: 'void' }, [])],
        // AIR 51 base64 codec (RFC 4648 §4), measured on adl 51.4.1
        // (temp/b64probe): toBase64 encodes the WHOLE buffer regardless of
        // position and never moves it; writeBase64 appends at position and
        // returns the number of new bytes. Both reject malformed input with
        // ArgumentError #1508 and null with TypeError #2007.
        ['toBase64', baym({ kind: 'string' }, [])],
        ['writeBase64', baym({ kind: 'uint' }, [{ name: 'base64', type: 'String', defaultValue: null, isRest: false }])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map([
        // AIR 51: equivalent to new ByteArray() + writeBase64(); the returned
        // array's position sits at the END (measured, temp/b64probe T13).
        ['createFromBase64', { returnType: { kind: 'object', className: 'ByteArray' }, params: [
          { name: 'base64', type: 'String', defaultValue: null, isRest: false },
        ], owner: 'ByteArray', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      getters: new Map([
        // bytesAvailable is declared uint on IDataInput (and the C getter returns
        // unsigned), unlike `length`, which AIR types as int.
        ['bytesAvailable', bayg({ kind: 'uint' })],
        // `length` is an accessor on ByteArray: reading it is trivial, assigning
        // it must resize the backing buffer (see ByteArray_set_length).
        ['length', bayg({ kind: 'int' })],
      ]),
      setters: new Map([
        ['length', baym({ kind: 'void' }, [{ name: 'value', type: 'uint', defaultValue: null, isRest: false }])],
      ]),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: ['IDataInput', 'IDataOutput'],
    });
    // flash.utils.Endian — string constants for ByteArray.endian.
    constClass('Endian', { BIG_ENDIAN: 'bigEndian', LITTLE_ENDIAN: 'littleEndian' });
    // flash.text — stage 38.
    const tff = (t: CType, owner: string): FieldInfo => ({ type: t, init: null, visibility: 'public', owner, isStatic: false, isConst: false });
    this.classMap.set('TextFormat', {
      fields: new Map([
        ['font', tff({ kind: 'string' }, 'TextFormat')],
        ['size', tff({ kind: 'any' }, 'TextFormat')],
        ['color', tff({ kind: 'any' }, 'TextFormat')],
        ['bold', tff({ kind: 'any' }, 'TextFormat')],
        ['italic', tff({ kind: 'any' }, 'TextFormat')],
        ['underline', tff({ kind: 'any' }, 'TextFormat')],
        ['leading', tff({ kind: 'any' }, 'TextFormat')],
        ['align', tff({ kind: 'string' }, 'TextFormat')],
        ['kerning', tff({ kind: 'any' }, 'TextFormat')],
        ['letterSpacing', tff({ kind: 'any' }, 'TextFormat')],
        // Paragraph margins (AIR declares them as Object because a null means
        // "unset", but the documented default is 0 and callers assign numbers).
        ['leftMargin', tff({ kind: 'any' }, 'TextFormat')],
        ['rightMargin', tff({ kind: 'any' }, 'TextFormat')],
        // 阶段三百三十一: the rest of AIR's member table. Omitting them made AIR-legal
        // code fail to COMPILE ("undefined field 'indent' on class 'TextFormat'"),
        // which is the one failure mode the project forbids least of all. Types are
        // AIR's own (airsdk.dev/reference/actionscript/3.0/flash/text/TextFormat.html):
        // `url`/`target`/`display` are Strings, the rest are Object because null
        // means "unset". NOTE: indent/blockIndent/bullet/tabStops/display are
        // STORED and read back correctly but the SkParagraph layout does not apply
        // them yet -- registered in TODO.md's 遗留待开发 as a rendering gap rather
        // than pretending they work.
        ['url', tff({ kind: 'string' }, 'TextFormat')],
        ['target', tff({ kind: 'string' }, 'TextFormat')],
        ['indent', tff({ kind: 'any' }, 'TextFormat')],
        ['blockIndent', tff({ kind: 'any' }, 'TextFormat')],
        ['bullet', tff({ kind: 'any' }, 'TextFormat')],
        ['display', tff({ kind: 'string' }, 'TextFormat')],
        ['tabStops', tff({ kind: 'any' }, 'TextFormat')],
      ]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      // AIR's constructor is 13 parameters IN THIS ORDER:
      //   TextFormat(font, size, color, bold, italic, underline, url, target,
      //              align, leftMargin, rightMargin, indent, leading)
      // Our old 6-parameter list put `leading` SIXTH, where AIR has `underline`,
      // so `new TextFormat(null, 12, 0, false, false, 8)` silently set the wrong
      // field (it still does in AIR -- underline=8 -- but the two compilers
      // disagreed about what the program meant).
      //
      // EVERY parameter is optional and defaults to NULL (AIR declares them all
      // `Object`): measured on adl 51.4.1 (temp/tfc2/Main.as, case E0),
      // `new TextFormat()` leaves 18 fields null and only `display` set
      // ("block"), and such a format means "keep the current value" for every
      // field when it is installed -- see TextField_set_defaultTextFormat.
      // The parameters are therefore typed `any` (not Number/Boolean) so that
      // "omitted" travels as a null BOX instead of collapsing to 0/false at the
      // declaration site.
      constructor: { params: [
        { name: 'font', type: 'any', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'size', type: 'any', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'color', type: 'any', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'bold', type: 'any', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'italic', type: 'any', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'underline', type: 'any', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'url', type: 'any', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'target', type: 'any', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'align', type: 'any', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'leftMargin', type: 'any', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'rightMargin', type: 'any', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'indent', type: 'any', defaultValue: { kind: 'Null' }, isRest: false },
        { name: 'leading', type: 'any', defaultValue: { kind: 'Null' }, isRest: false },
      ] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    // flash.text.StyleSheet (阶段一百四十八): a real stylesheet, not a pass-through.
    // AIR's class is `dynamic class StyleSheet extends EventDispatcher` with
    // clear()/getStyle()/setStyle()/parseCSS()/transform() and a read-only
    // styleNames Array (airsdk.dev/reference/actionscript/3.0/flash/text/StyleSheet.html).
    // Semantics measured on adl 51.4.1 (temp/fpsprobe2, temp/blockprobe):
    //   * selectors are stored AND matched case-insensitively -- setStyle("memMax")
    //     is reported by styleNames as "memmax" and still styles <memMax>;
    //   * getStyle returns a COPY of the style object, or null when unknown;
    //   * setStyle(name, null) REMOVES the named style;
    //   * a child element whose tag has a rule renders as a BLOCK (a break AFTER it,
    //     independent of multiline), which is what puts Fps.as's four values on four
    //     lines and makes stage.frameRate readable in the overlay.
    // parseCSS()/transform() are AIR members this compiler does NOT implement, so
    // they stay absent from the table: using one is a loud compile-time error rather
    // than silently unstyled text (AGENTS §1.5), and the gap is logged in TODO.md's
    // 遗留待开发 table.
    const ssm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'StyleSheet', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    const ssv = (name: string, t: ASType): Param => ({ name, type: t, defaultValue: { kind: 'Null' }, isRest: false });
    this.classMap.set('StyleSheet', {
      fields: new Map(),
      methods: new Map([
        ['setStyle', ssm({ kind: 'void' }, [greq('styleName', 'String'), greq('styleObject', 'Object')])],
        // `getStyle` hands back a plain Object (AIR: "a copy of the style object, or
        // null if there is none"). Code reads its properties dynamically --
        // `getStyle('fps').color` -- which is why the return type is Object and not
        // the runtime's record type: Object member access goes through the dynamic
        // property path (as_dyn_get), exactly as AIR's untyped Object does.
        ['getStyle', ssm({ kind: 'object', className: 'Object' }, [greq('styleName', 'String')])],
        ['clear', ssm({ kind: 'void' }, [])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['styleNames', { returnType: { kind: 'array' }, params: [], owner: 'StyleSheet', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'EventDispatcher',
      isFinal: false,
      implements: [],
      reflectFqn: 'flash.text::StyleSheet',
    });
    // flash.net.NetStream (stage 110): the dynamic `client` slot (Starling injects
    // an onMetaData handler through it) plus the playback surface away3d's
    // SimpleVideoPlayer drives. Construction semantics measured on adl 51.4.1
    // (temp/videoprobe): a null connection is ArgumentError #2007, an unconnected
    // one Error #2126, and `client` defaults to the stream itself.
    const nsm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'NetStream', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    const nsv = (name: string, t: ASType): Param => ({ name, type: t, defaultValue: { kind: 'Null' }, isRest: false });
    const nsf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'private', owner: 'NetStream', isStatic: false, isConst: false });
    this.classMap.set('NetStream', {
      fields: new Map([
        ['client', { type: { kind: 'object', className: 'Object' }, init: null, visibility: 'public', owner: 'NetStream', isStatic: false, isConst: false }],
        ['checkPolicyFile', { type: { kind: 'bool' }, init: { kind: 'Bool', value: false }, visibility: 'public', owner: 'NetStream', isStatic: false, isConst: false }],
        // The stream's own SoundTransform (volume 1 / pan 0 until assigned), the
        // value AIR reports for a freshly built stream (measured).
        ['_snd', nsf({ kind: 'object', className: 'SoundTransform' })],
        // ---- playback state (stage V1 of docs/zh-cn/video.md §12) ----
        // The decoder lives in vendor/video_glue.c and is addressed by an integer
        // handle (-1 = nothing open), the same shape Sound uses for its PCM buffer:
        // a GC heap object must not own a malloc'd FFmpeg context, and the handle
        // survives a collection without being followed by the marker.
        ['_ns_hv', nsf({ kind: 'int' })],
        ['_ns_vw', nsf({ kind: 'int' })],     // videoWidth  (decoded frame size)
        ['_ns_vht', nsf({ kind: 'int' })],    // videoHeight
        ['_ns_dur', nsf({ kind: 'number' })], // ms, from the container / onMetaData
        ['_ns_tpos', nsf({ kind: 'number' })],// seconds, the frame on screen
        ['_ns_meta', nsf({ kind: 'bool' })],  // onMetaData already delivered
        ['_ns_failed', nsf({ kind: 'bool' })],// Play.Failed already delivered
        ['_ns_paused', nsf({ kind: 'bool' })],
        ['_ns_audio', nsf({ kind: 'bool' })], // the file has an audio track
      ]),
      methods: new Map([
        // play() is where this subset's missing media transport becomes
        // observable, so it fails loudly instead of pretending to play (emit.ts).
        ['play', nsm({ kind: 'void' }, [nsv('url', 'String')])],
        ['pause', nsm({ kind: 'void' }, [])],
        ['resume', nsm({ kind: 'void' }, [])],
        ['togglePause', nsm({ kind: 'void' }, [])],
        ['seek', nsm({ kind: 'void' }, [{ name: 'offset', type: 'Number', defaultValue: null, isRest: false }])],
        // E 增强（AIR 无对应物，opt-in）：解码游标顺帧——同步解码并持有下一帧，
        // 返回持有帧的媒体秒（EOF 回 -1）。不受播放墙钟约束（导出顺帧路用）。
        ['stepFrame', nsm({ kind: 'number' }, [])],
        ['close', nsm({ kind: 'void' }, [])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['soundTransform', { returnType: { kind: 'object', className: 'SoundTransform' }, params: [], owner: 'NetStream', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        // time: seconds of decoded playback. Nothing is ever decoded here, so this
        // stays 0 — which is also what AIR reports for a stream that has not
        // started (seek() alone does not move the playhead; measured).
        ['time', { returnType: { kind: 'number' }, params: [], owner: 'NetStream', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        // AIR 已定义：解码帧尺寸（首帧前 0）。G-B 零拷贝 uv 换算需要。
        ['videoWidth', { returnType: { kind: 'int' }, params: [], owner: 'NetStream', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ['videoHeight', { returnType: { kind: 'int' }, params: [], owner: 'NetStream', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        // E 增强：解码游标（当前持有帧 pts 秒，直读解码器）；与 time（缓存播放头）区分。
        ['frameTime', { returnType: { kind: 'number' }, params: [], owner: 'NetStream', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      setters: new Map([
        ['soundTransform', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'SoundTransform', defaultValue: null, isRest: false }], owner: 'NetStream', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
      ]),
      // AIR requires the connection argument (`new NetStream(nc)`); keeping it
      // required makes the argument-count error surface at compile time, and the
      // constructor body applies AIR's null/not-connected rejections.
      constructor: { params: [{ name: 'connection', type: 'NetConnection', defaultValue: null, isRest: false }] },
      superClass: 'EventDispatcher',
      isFinal: false,
      implements: [],
    });
    // flash.net.NetConnection (stage 110): SimpleVideoPlayer opens a null (local)
    // connection and listens for status/security/io/async events. There is no media
    // transport in this subset, so connect(null) only marks the connection as
    // connected (AIR's local case: connected == true, uri == null — both measured
    // with temp/videoprobe) while connect(url) stays unconnected and no
    // NetStatusEvent ever arrives (reported as a gap, not silently faked).
    const ncm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'NetConnection', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    this.classMap.set('NetConnection', {
      fields: new Map([
        ['client', { type: { kind: 'object', className: 'Object' }, init: null, visibility: 'public', owner: 'NetConnection', isStatic: false, isConst: false }],
        ['uri', { type: { kind: 'string' }, init: null, visibility: 'public', owner: 'NetConnection', isStatic: false, isConst: false }],
        ['_connected', { type: { kind: 'bool' }, init: null, visibility: 'private', owner: 'NetConnection', isStatic: false, isConst: false }],
      ]),
      methods: new Map([
        ['connect', ncm({ kind: 'void' }, [greq('command', 'String')])],
        ['close', ncm({ kind: 'void' }, [])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['connected', { returnType: { kind: 'bool' }, params: [], owner: 'NetConnection', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
      ]),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'EventDispatcher',
      isFinal: false,
      implements: [],
    });
    // flash.media.Video (stage 110): a display object whose surface receives a
    // NetStream or Camera feed. Measured on adl 51.4.1 (temp/videoprobe):
    // `new Video()` is 320x240, the constructor arguments are the surface size,
    // and width/height are that stored rect (assigning one leaves the other)
    // while videoWidth/videoHeight stay 0 until real frames arrive. Since this
    // subset never decodes frames, videoWidth/videoHeight are always 0 and the
    // surface stays empty (the same documented gap as NetStream.play).
    const vdm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'Video', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    const vdg = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'Video', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    const vds = (pt: ASType): MethodInfo => ({ returnType: { kind: 'void' }, params: [{ name: 'value', type: pt, defaultValue: null, isRest: false }], owner: 'Video', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true });
    this.classMap.set('Video', {
      fields: new Map([
        ['deblocking', { type: { kind: 'int' }, init: { kind: 'Num', value: 0, isInt: true }, visibility: 'public', owner: 'Video', isStatic: false, isConst: false }],
        ['smoothing', { type: { kind: 'bool' }, init: { kind: 'Bool', value: false }, visibility: 'public', owner: 'Video', isStatic: false, isConst: false }],
        ['_videoW', { type: { kind: 'int' }, init: null, visibility: 'private', owner: 'Video', isStatic: false, isConst: false }],
        ['_videoH', { type: { kind: 'int' }, init: null, visibility: 'private', owner: 'Video', isStatic: false, isConst: false }],
        // The stream whose frames this surface shows (attachNetStream). Object-typed
        // on purpose: it is a real reference the GC must follow, unlike NetStream's
        // own decoder handle.
        ['_ns', { type: { kind: 'object', className: 'NetStream' }, init: null, visibility: 'private', owner: 'Video', isStatic: false, isConst: false }],
      ]),
      methods: new Map([
        ['attachNetStream', vdm({ kind: 'void' }, [greq('netStream', 'NetStream')])],
        ['attachCamera', vdm({ kind: 'void' }, [greq('camera', 'Object')])],
        ['clear', vdm({ kind: 'void' }, [])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        // Video OWNS width/height (it overrides DisplayObject's bounds-derived
        // pair): AIR's Video rect is a stored size that does not scale content.
        ['width', vdg({ kind: 'number' })],
        ['height', vdg({ kind: 'number' })],
        ['videoWidth', vdg({ kind: 'int' })],
        ['videoHeight', vdg({ kind: 'int' })],
      ]),
      setters: new Map([
        ['width', vds('Number')],
        ['height', vds('Number')],
      ]),
      constructor: { params: [
        { name: 'width', type: 'int', defaultValue: { kind: 'Num', value: 320, isInt: true }, isRest: false },
        { name: 'height', type: 'int', defaultValue: { kind: 'Num', value: 240, isInt: true }, isRest: false },
      ] },
      superClass: 'DisplayObject',
      isFinal: false,
      implements: [],
    });
    // ---- flash.display.Lottie (E2, --features lottie) ----
    //
    // AIR has no vector-animation player at all, so this class is an AIR-superset
    // enhancement and is registered ONLY when the feature is on -- the same
    // whole-class gate as Context3DNative below. With it off the name does not
    // exist, so `new Lottie()` is an ordinary unknown-type compile error and
    // getDefinitionByName answers exactly as adl does.
    //
    // Frame units deliberately DIFFER from MovieClip: Skottie's seekFrame takes a
    // 0-based FRACTIONAL frame index (0.5 = halfway between the first two frames,
    // which is meaningful interpolation, not a rounding artifact). MovieClip's
    // 1-based int would erase that. AIR has no Lottie whose convention could be
    // copied, so the upstream unit is the honest choice -- and the difference is
    // documented (docs/zh-cn/lottie.md §4.2) because a MovieClip migrant would
    // otherwise be off by one frame.
    if (this.hasFeature('lottie')) {
      const lm = (ret: CType, params: Param[]): MethodInfo => ({
        returnType: ret, params, owner: 'Lottie', visibility: 'public',
        isStatic: false, isFinal: false, isGetter: false, isSetter: false,
      });
      const lg = (ret: CType): MethodInfo => ({
        returnType: ret, params: [], owner: 'Lottie', visibility: 'public',
        isStatic: false, isFinal: false, isGetter: true, isSetter: false,
      });
      const lp = (name: string, type: string, def: Expr | null = null): Param => ({
        name, type, defaultValue: def, isRest: false,
      });
      const lf = (type: CType, vis: 'public' | 'private', init: Expr | null = null): FieldInfo => ({
        type, init, visibility: vis, owner: 'Lottie', isStatic: false, isConst: false,
      });
      const num: CType = { kind: 'number' };
      this.classMap.set('Lottie', {
        fields: new Map([
          ['loop', lf({ kind: 'bool' }, 'public', { kind: 'Bool', value: true })],
          // The glue's int handle, exactly like NetStream._ns_hv: a C++ Animation
          // must never reach AS3 as a pointer, or the GC would try to trace it.
          // -1 means "nothing loaded".
          ['_h', lf({ kind: 'int' }, 'private')],
          ['_playing', lf({ kind: 'bool' }, 'private')],
          ['_frame', lf(num, 'private')],
          ['_last_ms', lf(num, 'private')],
        ]),
        methods: new Map([
          // source is String (JSON text) or ByteArray (UTF-8 bytes) -- typed *
          // because those are two different runtime kinds, not one Object subclass.
          // basePath resolves the relative image/font paths the JSON carries; null
          // means the application directory.
          ['load', lm({ kind: 'void' }, [lp('source', 'any'), lp('basePath', 'String', { kind: 'Null' })])],
          ['play', lm({ kind: 'void' }, [])],
          ['stop', lm({ kind: 'void' }, [])],
          ['gotoAndPlay', lm({ kind: 'void' }, [lp('frame', 'Number')])],
          ['gotoAndStop', lm({ kind: 'void' }, [lp('frame', 'Number')])],
          ['seekFrame', lm({ kind: 'void' }, [lp('t', 'Number')])],
          ['seekTime', lm({ kind: 'void' }, [lp('seconds', 'Number')])],
          ['dispose', lm({ kind: 'void' }, [])],
        ]),
        staticFields: new Map(),
        staticMethods: new Map(),
        getters: new Map([
          ['duration', lg(num)],          // seconds (upstream unit)
          ['fps', lg(num)],
          ['totalFrames', lg(num)],
          ['currentFrame', lg(num)],      // 0-based, fractional
          ['playing', lg({ kind: 'bool' })],
          ['animationWidth', lg(num)],    // intrinsic size(), NOT the scaled width
          ['animationHeight', lg(num)],
          ['version', lg({ kind: 'string' })],
        ]),
        setters: new Map(),
        constructor: { params: [lp('source', 'any', { kind: 'Null' })] },
        superClass: 'DisplayObject',
        isFinal: false,
        implements: [],
      });
    }
    // flash.xml.Namespace: E4X namespace objects are transparent in the AOT
    // translation (`ns::member` qualifiers are dropped), so Namespace is modeled
    // as a bare Object subclass whose value is never meaningfully read.
    this.classMap.set('Namespace', {
      fields: new Map(),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    // flash.text.Font: only enumerateFonts() and the per-font string metadata are
    // exercised (Starling's SystemUtil.isEmbeddedFont probes the device font list).
    this.classMap.set('Font', {
      fields: new Map([
        ['fontName', { type: { kind: 'string' }, init: null, visibility: 'public', owner: 'Font', isStatic: false, isConst: false }],
        ['fontStyle', { type: { kind: 'string' }, init: null, visibility: 'public', owner: 'Font', isStatic: false, isConst: false }],
        ['fontType', { type: { kind: 'string' }, init: null, visibility: 'public', owner: 'Font', isStatic: false, isConst: false }],
      ]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map([
        ['enumerateFonts', { returnType: { kind: 'array' }, params: [{ name: 'enumerateDeviceFonts', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false }], owner: 'Font', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });
    constClass('FontStyle', { REGULAR: 'regular', BOLD: 'bold', ITALIC: 'italic', BOLD_ITALIC: 'boldItalic' });
    constClass('GradientType', { LINEAR: 'linear', RADIAL: 'radial' });
    // beginGradientFill's spread/interpolation token classes (AIR's values, from the
    // flash.display reference). GradientType existed on its own; these two are reached
    // by the same call sites (CalendarSkin.as:120-121 passes SpreadMethod.PAD and
    // InterpolationMethod.LINEAR_RGB as the 6th/7th arguments).
    constClass('SpreadMethod', { PAD: 'pad', REFLECT: 'reflect', REPEAT: 'repeat' });
    constClass('InterpolationMethod', { RGB: 'rgb', LINEAR_RGB: 'linearRGB' });
    const txf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'TextField', isStatic: false, isConst: false });
    const txg = (ret: CType, name: string): MethodInfo => ({ returnType: ret, params: [], owner: 'TextField', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    const txm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'TextField', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    this.classMap.set('TextField', {
      fields: new Map([
        // TextField is the one DisplayObject that overrides width/height: AIR keeps
        // a real field size there (setting `width` resizes the field instead of
        // scaling, and the reported width is fieldSize * scaleX). Since stage 94·5
        // DisplayObject.width/height are accessors, so the raw field size needs its
        // own storage; it stays PRIVATE because AS3 sees the accessors only.
        ['_fieldWidth', { type: { kind: 'number' }, init: null, visibility: 'private', owner: 'TextField', isStatic: false, isConst: false }],
        ['_fieldHeight', { type: { kind: 'number' }, init: null, visibility: 'private', owner: 'TextField', isStatic: false, isConst: false }],
        ['text', txf({ kind: 'string' })],
        // type/maxChars back AIR's editable-text model (stage 94·7). `type` holds
        // TextFieldType.DYNAMIC ("dynamic") by default, so nothing is editable
        // until the app opts in; `maxChars` 0 means "no limit". Both are plain
        // fields: adl keeps text and selection untouched across a `type`
        // assignment, which a field write reproduces exactly (measured).
        ['type', txf({ kind: 'string' })],
        ['maxChars', txf({ kind: 'int' })],
        // displayAsPassword / restrict exist so the AIR-visible surface matches adl
        // (measured defaults: false / null). `restrict` filtering is implemented in
        // the edit path (阶段九十四·十四, see as_tf_restrict_char in emit.ts); password
        // MASKING is still unimplemented — a password field renders its text in the
        // clear — and is registered in TODO.md 遗留 rather than silently ignored.
        // `tabEnabled` is NOT
        // redeclared here: it comes from InteractiveObject (a duplicate would be
        // mangled into a second slot), and TextField's ctor just flips the inherited
        // field to AIR's TextField default (true, measured).
        ['displayAsPassword', txf({ kind: 'bool' })],
        ['restrict', txf({ kind: 'string' })],
        ['multiline', txf({ kind: 'bool' })],
        ['wordWrap', txf({ kind: 'bool' })],
        ['background', txf({ kind: 'bool' })],
        ['backgroundColor', txf({ kind: 'uint' })],
        // border/borderColor outline the field box. Measured on adl 51.4.1
        // (temp/editprobe/src/Ed6.as, pixel-scanned via BitmapData.draw): defaults
        // are false / 0x000000, the outline is FOUR crisp 1px lines on the OUTER
        // edge of (0,0,width,height) -- i.e. pixels x in {0,width}, y in {0,height}
        // -- drawn over the background and scaled with the field. The colour is
        // 24-bit RGB (the alpha byte is DROPPED on write -- see the setters map).
        // See as_render_object_content in emit.ts for the drawing and
        // as_render_bounds for why the bake box grows by one pixel.
        ['border', txf({ kind: 'bool' })],
        ['borderColor', txf({ kind: 'uint' })],
        ['scrollV', txf({ kind: 'int' })],
        ['selectable', txf({ kind: 'bool' })],
        ['autoSize', txf({ kind: 'string' })],
        ['textColor', txf({ kind: 'uint' })],
        ['embedFonts', txf({ kind: 'bool' })],
        ['antiAliasType', txf({ kind: 'string' })],
        // mouseWheelEnabled (AIR default true) gates the wheel-notch scrolling the
        // native backend feeds in through Stage.dispatchWheel -- real behaviour, not
        // a stored-only slot (see Stage_dispatchWheel). Apps use it to stop labels
        // from scrolling under the cursor.
        ['mouseWheelEnabled', txf({ kind: 'bool' })],
        // condenseWhite (AIR default false): when true, runs of whitespace in the
        // HTML source are collapsed before parsing (see as_tf_html_set). Plain text
        // is unaffected, exactly as in AIR.
        ['condenseWhite', txf({ kind: 'bool' })],
        ['styleSheet', txf({ kind: 'object', className: 'StyleSheet' })],
      ]),
      methods: new Map([
        // getLineMetrics(index) returns a fresh flash.text.TextLineMetrics; an
        // out-of-range index throws RangeError #2006 (measured on adl 51.4.1,
        // temp/metricprobe/Metrics6.as).
        ['getLineMetrics', txm({ kind: 'object', className: 'TextLineMetrics' }, [{ name: 'index', type: 'int', defaultValue: null, isRest: false }])],
        // getLineText(index): the line without its break byte, RangeError #2006 out
        // of range (measured on adl 51.4.1, temp/htmlprobe/Main.as G0/G1).
        ['getLineText', txm({ kind: 'string' }, [{ name: 'lineIndex', type: 'int', defaultValue: null, isRest: false }])],
        ['appendText', txm({ kind: 'void' }, [{ name: 's', type: 'String', defaultValue: null, isRest: false }])],
        // replaceText / replaceSelectedText: AIR splices the range and leaves the
        // selection alone (measured on adl 51.4.1, temp/maxsh/Main6.as).
        ['replaceText', txm({ kind: 'void' }, [
          { name: 'beginIndex', type: 'int', defaultValue: null, isRest: false },
          { name: 'endIndex', type: 'int', defaultValue: null, isRest: false },
          { name: 'newText', type: 'String', defaultValue: null, isRest: false },
        ])],
        ['replaceSelectedText', txm({ kind: 'void' }, [{ name: 'value', type: 'String', defaultValue: null, isRest: false }])],
        ['setSelection', txm({ kind: 'void' }, [{ name: 'begin', type: 'int', defaultValue: null, isRest: false }, { name: 'end', type: 'int', defaultValue: null, isRest: false }])],
        ['setTextFormat', txm({ kind: 'void' }, [{ name: 'format', type: 'TextFormat', defaultValue: null, isRest: false }, { name: 'begin', type: 'int', defaultValue: { kind: 'Num', value: -1, isInt: true }, isRest: false }, { name: 'end', type: 'int', defaultValue: { kind: 'Num', value: -1, isInt: true }, isRest: false }])],
        // getTextFormat: AIR returns a snapshot of the character formatting over a
        // range. The subset stores ONE format per field (no per-character runs), so
        // the only honest answer is the field's effective format, which is exactly
        // what `defaultTextFormat` returns; the begin/end arguments are accepted
        // and ignored (documented in README-CN.md).
        ['getTextFormat', txm({ kind: 'object', className: 'TextFormat' }, [
          { name: 'beginIndex', type: 'int', defaultValue: { kind: 'Num', value: -1, isInt: true }, isRest: false },
          { name: 'endIndex', type: 'int', defaultValue: { kind: 'Num', value: -1, isInt: true }, isRest: false },
        ])],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map([
        ['textWidth', txg({ kind: 'number' }, 'textWidth')],
        ['textHeight', txg({ kind: 'number' }, 'textHeight')],
        ['maxScrollV', txg({ kind: 'int' }, 'maxScrollV')],
        ['numLines', txg({ kind: 'int' }, 'numLines')],
        ['maxScrollH', txg({ kind: 'int' }, 'maxScrollH')],
        ['scrollH', txg({ kind: 'int' }, 'scrollH')],
        ['selectionBeginIndex', txg({ kind: 'int' }, 'selectionBeginIndex')],
        ['selectionEndIndex', txg({ kind: 'int' }, 'selectionEndIndex')],
        ['caretIndex', txg({ kind: 'int' }, 'caretIndex')],
        ['htmlText', txg({ kind: 'string' }, 'htmlText')],
        // defaultTextFormat is an ACCESSOR in AIR, not a variable, and its two
        // halves are both observable: the getter hands out a COPY (adl 51.4.1,
        // temp/tfc2/Main.as: `tf.defaultTextFormat === tf.defaultTextFormat` is
        // false and mutating the result changes nothing), and the setter MERGES
        // field by field -- a null source field keeps the target's current value
        // (assigning `new TextFormat()` over any format is a no-op). The C
        // storage lives in the runtime-only slot `_dtf`; the AS3 surface is this
        // pair, exactly like AIR's.
        ['defaultTextFormat', txg({ kind: 'object', className: 'TextFormat' }, 'defaultTextFormat')],
      ]),
      setters: new Map([
        // `text` stays a FIELD so reads stay a plain `tf->text` load, but writes go
        // through a setter: AIR's `.text = ...` replaces the whole content, dropping
        // any rich-text runs a previous htmlText / setTextFormat installed. As a raw
        // field write it silently kept replaying them (see emit.ts TextField_set_text).
        ['text', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'String', defaultValue: null, isRest: false }], owner: 'TextField', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
        ['htmlText', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'String', defaultValue: null, isRest: false }], owner: 'TextField', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
        ['scrollH', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'int', defaultValue: null, isRest: false }], owner: 'TextField', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
        // `type` also stays a FIELD (reads are a plain load) with a setter, because
        // AIR's type setter has a SIDE EFFECT: when the value actually changes it
        // refreshes tabEnabled to (type == "input") — measured on adl 51.4.1
        // (temp/editprobe/src/Def2.as: dynamic -> false, type=INPUT -> true, back to
        // dynamic -> false, and re-assigning the SAME value leaves a manually set
        // tabEnabled alone). See emit.ts TextField_set_type.
        ['type', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'String', defaultValue: null, isRest: false }], owner: 'TextField', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
        // The colour properties stay FIELDS (reads are a plain load) with setters
        // that DROP the alpha byte — AIR keeps only 24 bits of RGB, so the top byte
        // is gone from the read-back as well. Measured on adl 51.4.1
        // (temp/editprobe/tracesrc/Ed8.as): 0x8000FF00 -> 0xff00 for backgroundColor
        // and textColor, 0xFFFFFFFF -> 0xffffff for borderColor. See
        // TextField_set_borderColor / _set_backgroundColor / _set_textColor.
        ['borderColor', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'uint', defaultValue: null, isRest: false }], owner: 'TextField', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
        ['backgroundColor', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'uint', defaultValue: null, isRest: false }], owner: 'TextField', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
        ['textColor', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'uint', defaultValue: null, isRest: false }], owner: 'TextField', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
        // `tf.defaultTextFormat = null` is a TypeError #2007 in AIR ("Parameter
        // format must be non-null."), not a silent no-op -- measured on adl
        // 51.4.1 (temp/tfc2/Main2.as, case F1).
        ['defaultTextFormat', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'TextFormat', defaultValue: null, isRest: false }], owner: 'TextField', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
      ]),
      constructor: { params: [] },
      superClass: 'InteractiveObject',
      isFinal: false,
      implements: [],
    });
    // flash.text.TextLineMetrics — the six-Number value type returned by
    // TextField.getLineMetrics. AIR's ctor takes all six in the documented order
    // (x, width, height, ascent, descent, leading); measured on adl 51.4.1
    // (temp/metricprobe/Metrics6.as): `new TextLineMetrics(1,2,3,4,5,6)` reads back
    // x=1 w=2 h=3 asc=4 desc=5 lead=6, and the fields are writable.
    const tlmf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'TextLineMetrics', isStatic: false, isConst: false });
    this.classMap.set('TextLineMetrics', {
      fields: new Map([
        ['x', tlmf({ kind: 'number' })],
        ['width', tlmf({ kind: 'number' })],
        ['height', tlmf({ kind: 'number' })],
        ['ascent', tlmf({ kind: 'number' })],
        ['descent', tlmf({ kind: 'number' })],
        ['leading', tlmf({ kind: 'number' })],
      ]),
      methods: new Map(),
      staticFields: new Map(),
      staticMethods: new Map(),
      getters: new Map(),
      setters: new Map(),
      constructor: { params: [
        { name: 'x', type: 'Number', defaultValue: null, isRest: false },
        { name: 'width', type: 'Number', defaultValue: null, isRest: false },
        { name: 'height', type: 'Number', defaultValue: null, isRest: false },
        { name: 'ascent', type: 'Number', defaultValue: null, isRest: false },
        { name: 'descent', type: 'Number', defaultValue: null, isRest: false },
        { name: 'leading', type: 'Number', defaultValue: null, isRest: false },
      ] },
      superClass: 'Object',
      isFinal: false,
      implements: [],
    });

    // flash.geom (stage 58): pure 2D value/reference types. Point/Rectangle/
    // Matrix/ColorTransform hold only Number fields (no GC pointers), so their
    // structs are plain `double` bundles. Transform holds Matrix/ColorTransform
    // object references and participates in GC marking via its prop table.
    const gegnum = (name: string, def: number): Param => ({ name, type: 'Number', defaultValue: { kind: 'Num', value: def, isInt: false }, isRest: false });
    const gefield = (owner: string) => (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner, isStatic: false, isConst: false });
    const gemethod = (owner: string) => (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner, visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
    const gegetter = (owner: string) => (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner, visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
    const gesetter = (owner: string) => (pt: ASType): MethodInfo => ({ returnType: { kind: 'void' }, params: [{ name: 'value', type: pt, defaultValue: null, isRest: false }], owner, visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true });
    const gestatic = (owner: string) => (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner, visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: false });
    const geptParam = (name: string): Param => ({ name, type: 'Point', defaultValue: null, isRest: false });
    // Point: x/y Number, `length` read-only, static distance/interpolate/polar.
    // add/subtract/clone return NEW points; offset/normalize/setTo/copyFrom mutate.
    {
      const pf = gefield('Point');
      const pm = gemethod('Point');
      const pg = gegetter('Point');
      const ps = gestatic('Point');
      this.classMap.set('Point', {
        fields: new Map([['x', pf({ kind: 'number' })], ['y', pf({ kind: 'number' })]]),
        methods: new Map([
          ['add', pm({ kind: 'object', className: 'Point' }, [geptParam('v')])],
          ['subtract', pm({ kind: 'object', className: 'Point' }, [geptParam('v')])],
          ['offset', pm({ kind: 'void' }, [greq('dx', 'Number'), greq('dy', 'Number')])],
          ['normalize', pm({ kind: 'void' }, [greq('thickness', 'Number')])],
          ['setTo', pm({ kind: 'void' }, [greq('xa', 'Number'), greq('ya', 'Number')])],
          ['copyFrom', pm({ kind: 'void' }, [geptParam('sourcePoint')])],
          ['clone', pm({ kind: 'object', className: 'Point' }, [])],
          ['equals', pm({ kind: 'bool' }, [geptParam('toCompare')])],
          ['toString', pm({ kind: 'string' }, [])],
        ]),
        staticFields: new Map(),
        staticMethods: new Map([
          ['distance', ps({ kind: 'number' }, [geptParam('pt1'), geptParam('pt2')])],
          ['interpolate', ps({ kind: 'object', className: 'Point' }, [geptParam('pt1'), geptParam('pt2'), greq('f', 'Number')])],
          ['polar', ps({ kind: 'object', className: 'Point' }, [greq('len', 'Number'), greq('angle', 'Number')])],
        ]),
        getters: new Map([['length', pg({ kind: 'number' })]]),
        setters: new Map(),
        constructor: { params: [gegnum('x', 0), gegnum('y', 0)] },
        superClass: 'Object',
        isFinal: false,
        implements: [],
      });
    }
    // Rectangle: x/y/width/height; top/bottom/left/right are read-only getters.
    // intersection/union/clone return NEW rectangles; inflate/offset mutate.
    {
      const rf = gefield('Rectangle');
      const rm = gemethod('Rectangle');
      const rg = gegetter('Rectangle');
      const rs = gesetter('Rectangle');
      const rp = (name: string): Param => ({ name, type: 'Rectangle', defaultValue: null, isRest: false });
      this.classMap.set('Rectangle', {
        fields: new Map([['x', rf({ kind: 'number' })], ['y', rf({ kind: 'number' })], ['width', rf({ kind: 'number' })], ['height', rf({ kind: 'number' })]]),
        methods: new Map([
          ['intersection', rm({ kind: 'object', className: 'Rectangle' }, [rp('toIntersect')])],
          ['union', rm({ kind: 'object', className: 'Rectangle' }, [rp('toUnion')])],
          ['contains', rm({ kind: 'bool' }, [greq('x', 'Number'), greq('y', 'Number')])],
          ['containsPoint', rm({ kind: 'bool' }, [geptParam('point')])],
          ['containsRect', rm({ kind: 'bool' }, [rp('rect')])],
          ['intersects', rm({ kind: 'bool' }, [rp('toIntersect')])],
          ['equals', rm({ kind: 'bool' }, [rp('toCompare')])],
          ['inflate', rm({ kind: 'void' }, [greq('dx', 'Number'), greq('dy', 'Number')])],
          ['offset', rm({ kind: 'void' }, [greq('dx', 'Number'), greq('dy', 'Number')])],
          ['clone', rm({ kind: 'object', className: 'Rectangle' }, [])],
          ['copyFrom', rm({ kind: 'void' }, [rp('sourceRect')])],
          ['setTo', rm({ kind: 'void' }, [greq('x', 'Number'), greq('y', 'Number'), greq('width', 'Number'), greq('height', 'Number')])],
          ['setEmpty', rm({ kind: 'void' }, [])],
          ['isEmpty', rm({ kind: 'bool' }, [])],
          ['toString', rm({ kind: 'string' }, [])],
        ]),
        staticFields: new Map(),
        staticMethods: new Map(),
        getters: new Map([
          ['top', rg({ kind: 'number' })],
          ['bottom', rg({ kind: 'number' })],
          ['left', rg({ kind: 'number' })],
          ['right', rg({ kind: 'number' })],
        ]),
        // flash.geom.Rectangle exposes top/bottom/left/right as getter/setter
        // pairs: `left`/`top` move the origin, `right`/`bottom` resize the span.
        setters: new Map([
          ['top', rs('Number')],
          ['bottom', rs('Number')],
          ['left', rs('Number')],
          ['right', rs('Number')],
        ]),
        constructor: { params: [gegnum('x', 0), gegnum('y', 0), gegnum('width', 0), gegnum('height', 0)] },
        superClass: 'Object',
        isFinal: false,
        implements: [],
      });
    }
    // Matrix: a/b/c/d/tx/ty 2D affine transform; concat/invert/identity/translate/
    // scale/rotate mutate `this`; transformPoint returns a new Point.
    {
      const mf = gefield('Matrix');
      const mm = gemethod('Matrix');
      const mp = (name: string): Param => ({ name, type: 'Matrix', defaultValue: null, isRest: false });
      this.classMap.set('Matrix', {
        fields: new Map([['a', mf({ kind: 'number' })], ['b', mf({ kind: 'number' })], ['c', mf({ kind: 'number' })], ['d', mf({ kind: 'number' })], ['tx', mf({ kind: 'number' })], ['ty', mf({ kind: 'number' })]]),
        methods: new Map([
          ['identity', mm({ kind: 'void' }, [])],
          ['translate', mm({ kind: 'void' }, [greq('dx', 'Number'), greq('dy', 'Number')])],
          ['scale', mm({ kind: 'void' }, [greq('sx', 'Number'), greq('sy', 'Number')])],
          ['rotate', mm({ kind: 'void' }, [greq('angle', 'Number')])],
          ['concat', mm({ kind: 'void' }, [mp('m')])],
          ['invert', mm({ kind: 'void' }, [])],
          ['transformPoint', mm({ kind: 'object', className: 'Point' }, [geptParam('point')])],
          ['deltaTransformPoint', mm({ kind: 'object', className: 'Point' }, [geptParam('point')])],
          ['createBox', mm({ kind: 'void' }, [greq('scaleX', 'Number'), greq('scaleY', 'Number'), gegnum('rotation', 0), gegnum('tx', 0), gegnum('ty', 0)])],
          ['createGradientBox', mm({ kind: 'void' }, [greq('width', 'Number'), greq('height', 'Number'), gegnum('rotation', 0), gegnum('tx', 0), gegnum('ty', 0)])],
          ['clone', mm({ kind: 'object', className: 'Matrix' }, [])],
          ['copyFrom', mm({ kind: 'void' }, [mp('sourceMatrix')])],
          ['setTo', mm({ kind: 'void' }, [greq('a', 'Number'), greq('b', 'Number'), greq('c', 'Number'), greq('d', 'Number'), greq('tx', 'Number'), greq('ty', 'Number')])],
          ['toString', mm({ kind: 'string' }, [])],
        ]),
        staticFields: new Map(),
        staticMethods: new Map(),
        getters: new Map(),
        setters: new Map(),
        constructor: { params: [gegnum('a', 1), gegnum('b', 0), gegnum('c', 0), gegnum('d', 1), gegnum('tx', 0), gegnum('ty', 0)] },
        superClass: 'Object',
        isFinal: false,
        implements: [],
      });
    }
    // ColorTransform: 8 Number channels (4 multipliers default 1, 4 offsets
    // default 0); concat composes `this = this * second`.
    {
      const cf = gefield('ColorTransform');
      const cm = gemethod('ColorTransform');
      const ctget = gegetter('ColorTransform');
      const ctset = (pt: ASType): MethodInfo => ({ returnType: { kind: 'void' }, params: [{ name: 'value', type: pt, defaultValue: null, isRest: false }], owner: 'ColorTransform', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true });
      const cp = (name: string): Param => ({ name, type: 'ColorTransform', defaultValue: null, isRest: false });
      this.classMap.set('ColorTransform', {
        fields: new Map([
          ['redMultiplier', cf({ kind: 'number' })], ['greenMultiplier', cf({ kind: 'number' })], ['blueMultiplier', cf({ kind: 'number' })], ['alphaMultiplier', cf({ kind: 'number' })],
          ['redOffset', cf({ kind: 'number' })], ['greenOffset', cf({ kind: 'number' })], ['blueOffset', cf({ kind: 'number' })], ['alphaOffset', cf({ kind: 'number' })],
        ]),
        methods: new Map([
          ['concat', cm({ kind: 'void' }, [cp('second')])],
          ['toString', cm({ kind: 'string' }, [])],
        ]),
        staticFields: new Map(),
        staticMethods: new Map(),
        // `color` is a real AIR accessor, not a stored field: reading it recombines
        // the three color offsets, writing it sets them and zeroes the three color
        // multipliers (alpha untouched) -- see ColorTransform_get/set_color in emit.ts.
        getters: new Map([
          ['color', ctget({ kind: 'uint' })],
        ]),
        setters: new Map([
          ['color', ctset('uint')],
        ]),
        constructor: { params: [gegnum('redMultiplier', 1), gegnum('greenMultiplier', 1), gegnum('blueMultiplier', 1), gegnum('alphaMultiplier', 1), gegnum('redOffset', 0), gegnum('greenOffset', 0), gegnum('blueOffset', 0), gegnum('alphaOffset', 0)] },
        superClass: 'Object',
        isFinal: false,
        implements: [],
      });
    }
    // Transform: holds a Matrix and ColorTransform (identity by default). Wiring
    // to DisplayObject.transform (applying Matrix to the Skia canvas) is deferred
    // to a later stage; this provides the value/reference accessor surface.
    {
      const tf = gefield('Transform');
      this.classMap.set('Transform', {
        fields: new Map([
          ['matrix', tf({ kind: 'object', className: 'Matrix' })],
          ['colorTransform', tf({ kind: 'object', className: 'ColorTransform' })],
          // The DisplayObject whose transform this is (set by DisplayObject_ctor).
          // colorTransform/matrix writes mark this owner render-dirty; it is the
          // reverse edge that lets a Transform reach the object it renders for.
          ['_owner', tf({ kind: 'object', className: 'DisplayObject' })],
        ]),
        methods: new Map(),
        staticFields: new Map(),
        staticMethods: new Map(),
        getters: new Map(),
        setters: new Map(),
        constructor: { params: [] },
        superClass: 'Object',
        isFinal: false,
        implements: [],
      });
    }
    // Vector3D (flash.geom): a 4-component vector, a pure double bundle like Point.
    // add/subtract/crossProduct/clone return NEW vectors; scaleBy/negate/normalize
    // mutate `this`; normalize returns the pre-normalization length.
    {
      const vf = gefield('Vector3D');
      const vm = gemethod('Vector3D');
      const vg = gegetter('Vector3D');
      const vs = gestatic('Vector3D');
      const v3 = (name: string): Param => ({ name, type: 'Vector3D', defaultValue: null, isRest: false });
      const v3num = (v: number): Expr => ({ kind: 'Num', value: v, isInt: true });
      const v3axis = (x: number, y: number, z: number): Expr => ({ kind: 'New', className: 'Vector3D', args: [v3num(x), v3num(y), v3num(z), v3num(0)] });
      const v3static = (x: number, y: number, z: number): FieldInfo => ({ type: { kind: 'object', className: 'Vector3D' }, init: v3axis(x, y, z), visibility: 'public', owner: 'Vector3D', isStatic: true, isConst: false });
      this.classMap.set('Vector3D', {
        fields: new Map([
          ['x', vf({ kind: 'number' })], ['y', vf({ kind: 'number' })], ['z', vf({ kind: 'number' })], ['w', vf({ kind: 'number' })],
        ]),
        methods: new Map([
          ['add', vm({ kind: 'object', className: 'Vector3D' }, [v3('a')])],
          ['subtract', vm({ kind: 'object', className: 'Vector3D' }, [v3('a')])],
          ['scaleBy', vm({ kind: 'void' }, [greq('s', 'Number')])],
          ['negate', vm({ kind: 'void' }, [])],
          ['normalize', vm({ kind: 'number' }, [])],
          ['dotProduct', vm({ kind: 'number' }, [v3('a')])],
          ['crossProduct', vm({ kind: 'object', className: 'Vector3D' }, [v3('a')])],
          ['clone', vm({ kind: 'object', className: 'Vector3D' }, [])],
          ['copyFrom', vm({ kind: 'void' }, [v3('sourceVector3D')])],
          ['setTo', vm({ kind: 'void' }, [greq('x', 'Number'), greq('y', 'Number'), greq('z', 'Number')])],
          ['project', vm({ kind: 'void' }, [])],
          ['equals', vm({ kind: 'bool' }, [v3('toCompare'), { name: 'allFour', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false }])],
          ['toString', vm({ kind: 'string' }, [])],
        ]),
        staticFields: new Map([
          ['X_AXIS', v3static(1, 0, 0)],
          ['Y_AXIS', v3static(0, 1, 0)],
          ['Z_AXIS', v3static(0, 0, 1)],
        ]),
        staticMethods: new Map([
          ['distance', vs({ kind: 'number' }, [v3('pt1'), v3('pt2')])],
          ['angleBetween', vs({ kind: 'number' }, [v3('a'), v3('b')])],
        ]),
        getters: new Map([
          ['length', vg({ kind: 'number' })],
          ['lengthSquared', vg({ kind: 'number' })],
        ]),
        setters: new Map(),
        constructor: { params: [gegnum('x', 0), gegnum('y', 0), gegnum('z', 0), gegnum('w', 0)] },
        superClass: 'Object',
        isFinal: false,
        implements: [],
      });
    }
    // Matrix3D (flash.geom): a 4x4 column-major matrix. The 16 doubles live in a
    // C-runtime-only `_m[16]` array (emitted by emitStructs for name === 'Matrix3D');
    // `rawData` is the only AS3-visible accessor and materializes a Vector.<Number>
    // on read (a copy, matching the AVM2 rawData getter).
    {
      const mm = gemethod('Matrix3D');
      const ms = gestatic('Matrix3D');
      const m3 = (name: string): Param => ({ name, type: 'Matrix3D', defaultValue: null, isRest: false });
      const v3p = (name: string): Param => ({ name, type: 'Vector3D', defaultValue: null, isRest: false });
      const vnum = (): CType => ({ kind: 'vector', elem: { kind: 'number' } });
      const vv3 = (): CType => ({ kind: 'vector', elem: { kind: 'object', className: 'Vector3D' } });
      const orient = { name: 'orientation', type: 'String' as ASType, defaultValue: { kind: 'Str', value: 'eulerAngles' } as Expr, isRest: false };
      this.classMap.set('Matrix3D', {
        fields: new Map(),
        methods: new Map([
          ['identity', mm({ kind: 'void' }, [])],
          ['append', mm({ kind: 'void' }, [m3('lhs')])],
          ['prepend', mm({ kind: 'void' }, [m3('rhs')])],
          ['invert', mm({ kind: 'bool' }, [])],
          ['transpose', mm({ kind: 'void' }, [])],
          ['transformVector', mm({ kind: 'object', className: 'Vector3D' }, [v3p('v')])],
          ['transformVectors', mm({ kind: 'void' }, [{ name: 'vin', type: 'Vector.<Number>', defaultValue: null, isRest: false }, { name: 'vout', type: 'Vector.<Number>', defaultValue: null, isRest: false }])],
          ['deltaTransformVector', mm({ kind: 'object', className: 'Vector3D' }, [v3p('v')])],
          ['pointAt', mm({ kind: 'void' }, [v3p('pos'), gopt('at', 'Vector3D', { kind: 'Null' }), gopt('up', 'Vector3D', { kind: 'Null' })])],
          ['interpolate', mm({ kind: 'void' }, [m3('thisMat'), m3('toMat'), greq('percent', 'Number')])],
          ['recompose', mm({ kind: 'bool' }, [{ name: 'components', type: 'Vector.<Vector3D>', defaultValue: null, isRest: false }, orient])],
          ['decompose', mm(vv3(), [orient])],
          ['copyFrom', mm({ kind: 'void' }, [m3('sourceMatrix3D')])],
          ['copyColumnFrom', mm({ kind: 'void' }, [{ name: 'column', type: 'uint', defaultValue: null, isRest: false }, v3p('vector3D')])],
          ['copyColumnTo', mm({ kind: 'void' }, [{ name: 'column', type: 'uint', defaultValue: null, isRest: false }, v3p('vector3D')])],
          ['copyRowFrom', mm({ kind: 'void' }, [{ name: 'row', type: 'uint', defaultValue: null, isRest: false }, v3p('vector3D')])],
          ['copyRowTo', mm({ kind: 'void' }, [{ name: 'row', type: 'uint', defaultValue: null, isRest: false }, v3p('vector3D')])],
          ['copyRawDataTo', mm({ kind: 'void' }, [
            { name: 'vector', type: 'Vector.<Number>', defaultValue: null, isRest: false },
            { name: 'index', type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
            { name: 'transpose', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
          ])],
          ['copyRawDataFrom', mm({ kind: 'void' }, [
            { name: 'vector', type: 'Vector.<Number>', defaultValue: null, isRest: false },
            { name: 'index', type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
            { name: 'transpose', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
          ])],
          ['clone', mm({ kind: 'object', className: 'Matrix3D' }, [])],
          ['appendTranslation', mm({ kind: 'void' }, [greq('x', 'Number'), greq('y', 'Number'), greq('z', 'Number')])],
          ['prependTranslation', mm({ kind: 'void' }, [greq('x', 'Number'), greq('y', 'Number'), greq('z', 'Number')])],
          ['appendScale', mm({ kind: 'void' }, [greq('xScale', 'Number'), greq('yScale', 'Number'), greq('zScale', 'Number')])],
          ['prependScale', mm({ kind: 'void' }, [greq('xScale', 'Number'), greq('yScale', 'Number'), greq('zScale', 'Number')])],
          ['appendRotation', mm({ kind: 'void' }, [gegnum('degrees', 0), v3p('axis'), { name: 'pivotPoint', type: 'Vector3D', defaultValue: { kind: 'Null' }, isRest: false }])],
          ['prependRotation', mm({ kind: 'void' }, [gegnum('degrees', 0), v3p('axis'), { name: 'pivotPoint', type: 'Vector3D', defaultValue: { kind: 'Null' }, isRest: false }])],
          ['toString', mm({ kind: 'string' }, [])],
        ]),
        staticFields: new Map(),
        staticMethods: new Map([
          ['interpolate', ms({ kind: 'object', className: 'Matrix3D' }, [m3('thisMat'), m3('toMat'), greq('percent', 'Number')])],
          ['identity', ms({ kind: 'object', className: 'Matrix3D' }, [])],
        ]),
        getters: new Map([
          ['rawData', { returnType: vnum(), params: [], owner: 'Matrix3D', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
          // position: a fresh Vector3D view of the translation column (w = 0), and a
          // setter that copies x/y/z into it. Measured on adl 51.4.1: the getter
          // never returns the same object twice and mutating it does NOT write
          // back; assigning null is ignored (temp/matposprobe).
          ['position', { returnType: { kind: 'object', className: 'Vector3D' }, params: [], owner: 'Matrix3D', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false }],
        ]),
        setters: new Map([
          ['rawData', { returnType: { kind: 'void' }, params: [{ name: 'v', type: 'Vector.<Number>', defaultValue: null, isRest: false }], owner: 'Matrix3D', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
          ['position', { returnType: { kind: 'void' }, params: [{ name: 'v', type: 'Vector3D', defaultValue: null, isRest: false }], owner: 'Matrix3D', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
        ]),
        constructor: { params: [{ name: 'v', type: 'Vector.<Number>', defaultValue: { kind: 'Null' }, isRest: false }] },
        superClass: 'Object',
        isFinal: false,
        implements: [],
      });
    }
    // flash.display3D.AGALTranslator (stage 80): a pure-static bridge over the
    // runtime AGAL bytecode -> MSL/GLSL translator. Not part of the AS3 runtime
    // surface — it is the compiler's test/verification hook for the AGAL kernel,
    // reused later by Program3D.upload (stage 81).
    {
      this.classMap.set('AGALTranslator', {
        fields: new Map(),
        methods: new Map(),
        staticFields: new Map(),
        staticMethods: new Map([
          ['translate', { returnType: { kind: 'string' }, params: [
            { name: 'bytes', type: 'ByteArray', defaultValue: null, isRest: false },
            { name: 'target', type: 'String', defaultValue: null, isRest: false },
          ], owner: 'AGALTranslator', visibility: 'public', isStatic: true, isFinal: false, isGetter: false, isSetter: false }],
        ]),
        getters: new Map(),
        setters: new Map(),
        constructor: { params: [] },
        superClass: 'Object',
        isFinal: false,
        implements: [],
      });
    }
    // ===== flash.display3D (stage 81): Stage3D + Context3D skeleton + resource
    // classes + 15 constant classes. Pure CPU-side state machine and containers
    // (no GPU); the Metal/WebGL upload + draw are wired in stage 82. =====

    // --- 15 constant classes: pure static-String holders, never instantiated. ---
    constClass('Context3DBlendFactor', { ONE: 'one', ZERO: 'zero', SOURCE_ALPHA: 'sourceAlpha', SOURCE_COLOR: 'sourceColor', ONE_MINUS_SOURCE_ALPHA: 'oneMinusSourceAlpha', ONE_MINUS_SOURCE_COLOR: 'oneMinusSourceColor', DESTINATION_ALPHA: 'destinationAlpha', DESTINATION_COLOR: 'destinationColor', ONE_MINUS_DESTINATION_ALPHA: 'oneMinusDestinationAlpha', ONE_MINUS_DESTINATION_COLOR: 'oneMinusDestinationColor' });
    constClass('Context3DBufferUsage', { STATIC_DRAW: 'staticDraw', DYNAMIC_DRAW: 'dynamicDraw' });
    // AIR's Context3DClearMask is a uint bitfield (verified against adl:
    // COLOR=1, DEPTH=2, STENCIL=4, ALL=7) — clear(r,g,b,a,depth,stencil,mask)
    // takes those bits. Modelling them as strings made the mask argument coerce
    // to garbage, so the clear-mask semantics were silently lost.
    intConstClass('Context3DClearMask', { COLOR: 1, DEPTH: 2, STENCIL: 4, ALL: 7 });
    constClass('Context3DCompareMode', { ALWAYS: 'always', NEVER: 'never', LESS: 'less', LESS_EQUAL: 'lessEqual', EQUAL: 'equal', GREATER_EQUAL: 'greaterEqual', GREATER: 'greater', NOT_EQUAL: 'notEqual' });
    constClass('Context3DFillMode', { NONE: 'none', SOLID: 'solid' });
    constClass('Context3DMipFilter', { MIPNONE: 'mipnone', MIPNEAREST: 'mipnearest', MIPLINEAR: 'miplinear' });
    // AIR's Context3DProfile carries SEVEN values. `enhanced` used to be missing here,
    // which made `Context3DProfile.ENHANCED` a codegen error -- and that matters more than
    // a missing constant: Starling's profile ladder starts at `enhanced`, so any app
    // naming the top rung could not compile at all.
    constClass('Context3DProfile', { BASELINE: 'baseline', BASELINE_EXTENDED: 'baselineExtended', BASELINE_CONSTRAINED: 'baselineConstrained', ENHANCED: 'enhanced', STANDARD: 'standard', STANDARD_CONSTRAINED: 'standardConstrained', STANDARD_EXTENDED: 'standardExtended' });
    constClass('Context3DProgramType', { VERTEX: 'vertex', FRAGMENT: 'fragment' });
    constClass('Context3DRenderMode', { AUTO: 'auto', SOFTWARE: 'software' });
    constClass('Context3DStencilAction', { KEEP: 'keep', DECREMENT_SATURATE: 'decrementSaturate', DECREMENT_WRAP: 'decrementWrap', INCREMENT_SATURATE: 'incrementSaturate', INCREMENT_WRAP: 'incrementWrap', INVERT: 'invert', REPLACE: 'replace', SET: 'set', ZERO: 'zero' });
    constClass('Context3DTextureFilter', { NEAREST: 'nearest', LINEAR: 'linear' });
    // AIR's Context3DTextureFormat is exactly these six constants, with these exact
    // string values (measured on adl 51.4.1, temp/texfmt/README.md §1). Three things
    // this table used to get wrong, all of them observable:
    //   * there is NO `RGBA` constant, and "rgba" is not an accepted format string --
    //     passing it throws ArgumentError #2008 "Parameter textureFormat must be one
    //     of the accepted values";
    //   * BGR_PACKED is "bgrPacked565", BGRA_PACKED is "bgraPacked4444" (the trailing
    //     565/4444 is part of the value);
    //   * RGBA_HALF_FLOAT exists (AIR 14+) with the value "rgbaHalfFloat" -- it is a
    //     `standard`-rung format, so at the profiles this build reports it throws
    //     ArgumentError #3759 (see as_tex_check_format in emit.ts).
    constClass('Context3DTextureFormat', { BGRA: 'bgra', BGR_PACKED: 'bgrPacked565', BGRA_PACKED: 'bgraPacked4444', COMPRESSED: 'compressed', COMPRESSED_ALPHA: 'compressedAlpha', RGBA_HALF_FLOAT: 'rgbaHalfFloat' });
    constClass('Context3DTriangleFace', { BACK: 'back', FRONT: 'front', FRONT_AND_BACK: 'frontAndBack', NONE: 'none' });
    constClass('Context3DVertexBufferFormat', { BYTES_4: 'bytes4', FLOAT_1: 'float1', FLOAT_2: 'float2', FLOAT_3: 'float3', FLOAT_4: 'float4' });
    constClass('Context3DWrapMode', { CLAMP: 'clamp', REPEAT: 'repeat' });
    intConstClass('Context3DCubeMapFace', { POSITIVE_X: 0, NEGATIVE_X: 1, POSITIVE_Y: 2, NEGATIVE_Y: 3, POSITIVE_Z: 4, NEGATIVE_Z: 5 });

    // ---- flash.display3D.Context3DNative (E6, --features native-shader) ----
    //
    // WHY A SEPARATE CLASS INSTEAD OF EXTENDING Context3D: the float formats, MRT
    // and native-program submission this needs are things AIR's Context3D has never
    // had, so adding them to Context3D would make a DEFAULT build's symbol table a
    // superset of AIR's -- the exact "default must stay AIR-identical" rule
    // (AGENTS.md §1.5, enhancements.md §1.4). A separate class can be absent from
    // the default build entirely, which is what makes the author-side probe
    // (`getDefinitionByName`) answer truthfully: absent => #1065, same as adl.
    //
    // It is likewise NOT registered under Context3DTextureFormat: `Context3DTextureFormat
    // .RGBA32F` would be a *constant reference*, and AS3 has no "does this constant
    // exist" runtime probe, so that shape cannot degrade gracefully (see
    // docs/zh-cn/native-shader.md §6.1 层 2 方案 A).
    if (this.hasFeature('native-shader')) {
      const stm = (ret: CType, params: Param[]): MethodInfo => ({
        returnType: ret, params, owner: 'Context3DNative', visibility: 'public',
        isStatic: true, isFinal: true, isGetter: false, isSetter: false,
      });
      const im = (ret: CType, params: Param[]): MethodInfo => ({
        returnType: ret, params, owner: 'Context3DNative', visibility: 'public',
        isStatic: false, isFinal: false, isGetter: false, isSetter: false,
      });
      const p = (name: string, type: string, def: Expr | null = null): Param => ({
        name, type, defaultValue: def, isRest: false,
      });
      const num: CType = { kind: 'number' };
      // Render-target formats. Strings, exactly like Context3DTextureFormat's values
      // -- one idiom for "a format is a token", so a reader who knows one knows both.
      // RGBA_HALF_FLOAT is deliberately absent: AIR 14 already has it, so it lives on
      // Context3DTextureFormat (the layer-1 debt that was paid in 阶段三百五十一).
      const consts: Record<string, string> = {
        RGBA_FLOAT: 'rgba32f', R32_FLOAT: 'r32f', RG32_FLOAT: 'rg32f',
        R16_FLOAT: 'r16f', RG16_FLOAT: 'rg16f', R11G11B10_FLOAT: 'r11g11b10f', R8: 'r8',
        DEPTH_32F: 'depth32f', DEPTH_16: 'depth16',
      };
      const nativeFields = new Map<string, FieldInfo>([
        ['context', { type: { kind: 'object', className: 'Context3D' }, init: null, visibility: 'private', owner: 'Context3DNative', isStatic: false, isConst: false }],
      ]);
      const staticFields = new Map<string, FieldInfo>();
      for (const [k, v] of Object.entries(consts)) {
        staticFields.set(k, { type: { kind: 'string' }, init: { kind: 'Str', value: v }, visibility: 'public', owner: 'Context3DNative', isStatic: true, isConst: true });
      }
      this.classMap.set('Context3DNative', {
        fields: nativeFields,
        staticFields,
        // Answers whether this build really carries the channel. It lives in
        // staticMethods, not methods: a static method reached through the instance
        // map would be emitted as an instance method and called with a bogus `this`.
        staticMethods: new Map([
          ['isAvailable', stm({ kind: 'bool' }, [])],
          // Compute capability query (M43). true on D3D12 / Metal, false on WebGL2
          // (the spec has no compute shaders) -- asked before uploadComputeProgram so
          // a caller can choose its own fallback instead of catching.
          ['isComputeSupported', stm({ kind: 'bool' }, [])],
          // The ONLY way to obtain one. A built-in stays non-constructible through a
          // Class value on purpose (`new (cls)(ctx)` is a loud #1063 -- see the
          // registry loop in emit.ts), so the honest entry point is a named factory:
          // it also states in the signature that a Context3DNative is bound to ONE
          // context, which is the invariant every method body relies on.
          ['fromContext', stm({ kind: 'object', className: 'Context3DNative' }, [p('context', 'Context3D')])],
        ]),
        methods: new Map([
          ['uploadProgram', im({ kind: 'object', className: 'NativeProgram3D' }, [p('vertexSource', 'String'), p('fragmentSource', 'String')])],
          // Compute stage (M43): ONE GLSL ES 3.00 compute source -> a NativeProgram3D
          // whose reflection carries stage 2 entries (uniforms / storage images /
          // storage buffers) and whose localSize* fields are the declared workgroup.
          ['uploadComputeProgram', im({ kind: 'object', className: 'NativeProgram3D' }, [p('source', 'String')])],
          // Bind a storage image (image2D) by reflected name. The texture must be a
          // Context3DNative one created with `renderable: true` (the carrier of the
          // UAV / MTLTextureUsageShaderWrite bit).
          ['bindStorageTexture', im({ kind: 'void' }, [p('program', 'NativeProgram3D'), p('name', 'String'), p('texture', 'TextureBase')])],
          // Bind a read-only storage buffer (layout(std430) readonly buffer) by name.
          // The payload is the buffer's bytes; it is copied, so the caller may reuse it.
          ['bindStorageBuffer', im({ kind: 'void' }, [p('program', 'NativeProgram3D'), p('name', 'String'), p('data', 'ByteArray')])],
          // Dispatch the program's declared workgroup gx x gy x gz times. Implies
          // use: compute has no "current program", so the caller never calls
          // useProgram for a compute program (and doing so is an ArgumentError).
          ['dispatch', im({ kind: 'void' }, [p('program', 'NativeProgram3D'), p('groupsX', 'int'), p('groupsY', 'int'), p('groupsZ', 'int', { kind: 'Num', value: 1, isInt: true })])],
          ['getInfoLog', im({ kind: 'string' }, [p('program', 'NativeProgram3D')])],
          ['getTranslatedSource', im({ kind: 'string' }, [p('program', 'NativeProgram3D'), p('vertex', 'Boolean', { kind: 'Bool', value: false })])],
          ['useProgram', im({ kind: 'void' }, [p('program', 'NativeProgram3D')])],
          ['setUniform1f', im({ kind: 'void' }, [p('program', 'NativeProgram3D'), p('name', 'String'), p('v1', 'Number')])],
          ['setUniform2f', im({ kind: 'void' }, [p('program', 'NativeProgram3D'), p('name', 'String'), p('v1', 'Number'), p('v2', 'Number')])],
          ['setUniform3f', im({ kind: 'void' }, [p('program', 'NativeProgram3D'), p('name', 'String'), p('v1', 'Number'), p('v2', 'Number'), p('v3', 'Number')])],
          ['setUniform4f', im({ kind: 'void' }, [p('program', 'NativeProgram3D'), p('name', 'String'), p('v1', 'Number'), p('v2', 'Number'), p('v3', 'Number'), p('v4', 'Number')])],
          // Arrays and integer uniforms. `setUniform4f` memcpy's four FLOATS, so an
          // `int`/`uint` uniform fed through it reads a bit pattern, not a number;
          // and a `vec4 uSpecA[2]` is 8 words, which no *f form can express.
          // `...Floats` / `...Ints` take the whole run and upload it verbatim, so
          // the caller can bind a GLSL array from one Vector. Both cap at 16 words
          // (the backend's 64-byte uniform payload).
          ['setUniformFloats', im({ kind: 'void' }, [p('program', 'NativeProgram3D'), p('name', 'String'), p('values', 'Vector.<Number>')])],
          ['setUniformInts', im({ kind: 'void' }, [p('program', 'NativeProgram3D'), p('name', 'String'), p('values', 'Vector.<int>')])],
          ['setUniformMatrix4', im({ kind: 'void' }, [p('program', 'NativeProgram3D'), p('name', 'String'), p('m', 'Vector.<Number>')])],
          // A uniform BLOCK, uploaded as the author's own std140 bytes. It is a
          // ByteArray rather than a Vector.<Number> because a block may hold ints,
          // uints and packed members: the host must not repack them into floats.
          ['setUniformBlock', im({ kind: 'void' }, [p('program', 'NativeProgram3D'), p('name', 'String'), p('data', 'ByteArray')])],
          ['bindTexture', im({ kind: 'void' }, [p('program', 'NativeProgram3D'), p('name', 'String'), p('texture', 'TextureBase')])],
          ['drawTriangles', im({ kind: 'void' }, [p('program', 'NativeProgram3D'), p('indexBuffer', 'IndexBuffer3D'), p('firstIndex', 'int', { kind: 'Num', value: 0, isInt: true }), p('numTriangles', 'int', { kind: 'Num', value: -1, isInt: true })])],
          // E6 instancing (阶段 497): drawTriangles repeated numInstances times, plus
          // the per-stream step rate. index is the same stream slot setVertexBufferAt
          // takes; divisor 0 = per vertex, 1 = per instance.
          ['drawTrianglesInstanced', im({ kind: 'void' }, [p('program', 'NativeProgram3D'), p('indexBuffer', 'IndexBuffer3D'), p('firstIndex', 'int', { kind: 'Num', value: 0, isInt: true }), p('numTriangles', 'int', { kind: 'Num', value: -1, isInt: true }), p('numInstances', 'int', { kind: 'Num', value: 1, isInt: true })])],
          ['setVertexDivisor', im({ kind: 'void' }, [p('index', 'int'), p('divisor', 'int')])],
          ['createTexture', im({ kind: 'object', className: 'Texture' }, [p('width', 'int'), p('height', 'int'), p('format', 'String'), p('renderable', 'Boolean', { kind: 'Bool', value: true }), p('mipmapped', 'Boolean', { kind: 'Bool', value: false })])],
          ['createDepthTexture', im({ kind: 'object', className: 'Texture' }, [p('width', 'int'), p('height', 'int'), p('format', 'String')])],
          // Multisample level of ONE offscreen render target (1 = off). Per target
          // rather than per context because multisampling only pays where geometry
          // has edges: a full-screen GPU-data pass would cost 4x the memory for a
          // bit-identical result. Boolean: false means the device refused the count,
          // so a control backed by this call can report instead of lying.
          ['setRenderTargetSamples', im({ kind: 'bool' }, [p('texture', 'TextureBase'), p('samples', 'int')])],
          // Build the mip chain of a render target. A CPU-baked environment can hand
          // its levels to uploadFromBitmapData; a GPU-written target cannot -- the
          // levels do not exist until the pass that wrote level 0 is done, which is
          // exactly when this is called. Without it `textureLod` in a vertex shader
          // (the ocean's LOD selection) has nothing above level 0 to choose.
          ['generateMipmaps', im({ kind: 'void' }, [p('texture', 'TextureBase')])],
          // Sampler state, scoped to a STAGE. Stage3D's setSamplerStateAt takes a
          // register index and is therefore shared between the vertex and fragment
          // programs; SPIRV-Cross numbers native samplers per stage, so unit 0 of a
          // vertex program is a different Metal sampler from unit 0 of the fragment
          // program. A material that reads repeat-wrapped displacement atlases in the
          // vertex program and a clamp-wrapped screen texture at unit 0 in the fragment
          // program needs both, and only this call can say so. `stage` is the
          // compiler's numbering: 0 = vertex, 1 = fragment.
          ['setSamplerStateAtStage', im({ kind: 'void' }, [p('stage', 'int'), p('unit', 'int'), p('wrap', 'String'), p('filter', 'String'), p('mipfilter', 'String')])],
          // mipLevel (E-G2, stage 516): render into mip level k of mipmapped colour attachments.
          // Default 0 keeps the AIR/enhancement 2-argument shape identical; depth binds level 0
          // and must match the colour attachments' level-k dimensions.
          ['setRenderTargets', im({ kind: 'void' }, [p('colors', 'Array'), p('depth', 'TextureBase', { kind: 'Null' }), p('mipLevel', 'int', { kind: 'Num', value: 0, isInt: true })])],
          // In-place subresource upload (E-G3, stage 516): updates [x, y, w, h) of level 0 of a
          // Texture WITHOUT destroying or recreating the GPU texture (unlike Texture.uploadFromByteArray,
          // whose rgbaHalfFloat branch rebuilds o->gpu). Raw little-endian texel bytes from data[offset],
          // same convention as Stage3D Texture.uploadFromByteArray (set endian = Endian.LITTLE_ENDIAN when
          // filling with writeFloat/writeShort). Supported formats: bgra, rgba32f, r32f, rg32f,
          // rgbaHalfFloat, r16f, rg16f, r8 (r11g11b10f and depth formats are refused with #2004).
          ['uploadTextureRegion', im({ kind: 'void' }, [
            p('tex', 'TextureBase'), p('x', 'int'), p('y', 'int'), p('w', 'int'), p('h', 'int'),
            p('data', 'ByteArray'), p('offset', 'uint', { kind: 'Num', value: 0, isInt: false }),
          ])],
          ['setBackBuffer', im({ kind: 'void' }, [])],
        ]),
        getters: new Map(),
        setters: new Map(),
        constructor: { params: [p('context', 'Context3D')] },
        superClass: 'Object', isFinal: false, implements: [],
        // REQUIRED, not cosmetic: the flash.utils.getDefinitionByName registry keys
        // on this string, so without it `getDefinitionByName("flash.display3D.
        // Context3DNative")` misses, `RendererFactory` answers "no native channel"
        // and a --features native-shader build silently behaves like a default one.
        // That is exactly the failure this class exists to make impossible; found by
        // apps/shader-m30 (the probe printed NO-CHANNEL while the C carried all 163
        // Context3DNative references).
        reflectFqn: 'flash.display3D::Context3DNative',
      });
      // A compiled GLSL ES 3.00 pair plus its reflection table. Not a Texture and not
      // a Program3D: it is not AGAL, and Context3D.setProgram would reject it.
      const pm = (ret: CType, params: Param[]): MethodInfo => ({
        returnType: ret, params, owner: 'NativeProgram3D', visibility: 'public',
        isStatic: false, isFinal: false, isGetter: false, isSetter: false,
      });
      this.classMap.set('NativeProgram3D', {
        fields: new Map<string, FieldInfo>([
          ['vertexSource', { type: { kind: 'string' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
          ['fragmentSource', { type: { kind: 'string' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
          ['translatedVertex', { type: { kind: 'string' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
          ['translatedFragment', { type: { kind: 'string' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
          // Compute program (M43): the translated compute source and the declared
          // workgroup size (layout(local_size_x/y/z)); 0 when the program is a
          // vertex/fragment pair.
          ['translatedCompute', { type: { kind: 'string' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
          ['isCompute', { type: { kind: 'bool' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
          ['localSizeX', { type: { kind: 'int' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
          ['localSizeY', { type: { kind: 'int' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
          ['localSizeZ', { type: { kind: 'int' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
          ['infoLog', { type: { kind: 'string' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
          ['ok', { type: { kind: 'bool' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
          ['colorAttachments', { type: { kind: 'int' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
          // Reflection, as parallel arrays rather than a vector of records: the
          // generated C looks these up by name in a tight loop, and four flat
          // arrays need no per-entry allocation.
          ['bindingNames', { type: { kind: 'array' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
          ['bindingKinds', { type: { kind: 'array' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
          ['bindingSlots', { type: { kind: 'array' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
          ['bindingStages', { type: { kind: 'array' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
          // Parallel to the four arrays above: how many words one element holds and
          // which bit pattern they carry (ASC_SHADER_BASE_*). The engine needs both
          // to decide between setUniformFloats and setUniformInts, and to know that a
          // `vec4[2]` wants eight words rather than four.
          ['bindingComponents', { type: { kind: 'array' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
          ['bindingBaseTypes', { type: { kind: 'array' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
          ['bindingSizes', { type: { kind: 'array' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
          ['disposed', { type: { kind: 'bool' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
          // Monotonic identity for the generated C uniform/texture slot cache: a
          // recycled heap address must never hit the previous program's entry.
          ['uTag', { type: { kind: 'int' }, init: null, visibility: 'public', owner: 'NativeProgram3D', isStatic: false, isConst: false }],
        ]),
        staticFields: new Map(),
        staticMethods: new Map(),
        methods: new Map([
          ['dispose', pm({ kind: 'void' }, [])],
          ['findSlot', pm({ kind: 'int' }, [p('name', 'String'), p('kind', 'int'), p('stage', 'int')])],
        ]),
        getters: new Map(), setters: new Map(),
        constructor: { params: [] },
        superClass: 'Object', isFinal: false, implements: [],
        reflectFqn: 'flash.display3D::NativeProgram3D',
      });
    }

    // --- resource classes: CPU copies of uploaded data; GPU objects in stage 82. ---
    {
      const vbf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'VertexBuffer3D', isStatic: false, isConst: false });
      const vbm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'VertexBuffer3D', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
      this.classMap.set('VertexBuffer3D', {
        fields: new Map([
          ['numVertices', vbf({ kind: 'int' })],
          // Size passed to createVertexBuffer3D, kept SEPARATE from numVertices:
          // an upload rewrites numVertices with the uploaded extent, while AIR
          // validates `startVertex + numVertices` against the CREATED size
          // (measured, temp/s3dupload: a 4-vertex buffer rejects
          // startVertex=3/numVertices=4 with RangeError #3669 even though the
          // byte count is sufficient). Without this field there is nothing to
          // validate against -- which is how a negative startVertex used to walk
          // the destination pointer BEFORE the buffer.
          ['capacity', vbf({ kind: 'int' })],
          ['data32PerVertex', vbf({ kind: 'int' })],
          // Vertex payload as raw 32-bit GPU words (Vector.<uint>), one per
          // component. A vertex buffer is bytes on the GPU: the attribute format
          // chosen at setVertexBufferAt decides how a word is read (floatN ->
          // float32, bytes4 -> four normalized bytes). Keeping the words
          // themselves is both smaller and more honest than the previous pair of
          // Vector.<Number> (one holding the widened float VALUE, one its bit
          // pattern as a double): 16 bytes per component of information that
          // fits in 4, and 96% of the benchmark's live heap was those buffers.
          ['raw', vbf({ kind: 'vector', elem: { kind: 'uint' } })],
          ['startVertex', vbf({ kind: 'int' })],
          // Content serial: bumped by every upload that wrote words, read by the
          // backend's vertex-stream cache (s3d_bind_vertex_words) as the proof that
          // the cached GPU copy is still current.
          ['uploadSerial', vbf({ kind: 'int' })],
        ]),
        methods: new Map([
          ['uploadFromVector', vbm({ kind: 'void' }, [
            { name: 'data', type: 'Vector.<Number>', defaultValue: null, isRest: false },
            { name: 'startVertex', type: 'int', defaultValue: null, isRest: false },
            { name: 'numVertices', type: 'int', defaultValue: null, isRest: false },
          ])],
          ['uploadFromByteArray', vbm({ kind: 'void' }, [
            { name: 'data', type: 'ByteArray', defaultValue: null, isRest: false },
            { name: 'byteArrayOffset', type: 'uint', defaultValue: null, isRest: false },
            { name: 'startVertex', type: 'int', defaultValue: null, isRest: false },
            { name: 'numVertices', type: 'int', defaultValue: null, isRest: false },
          ])],
          ['dispose', vbm({ kind: 'void' }, [])],
        ]),
        staticFields: new Map(), staticMethods: new Map(), getters: new Map(), setters: new Map(),
        constructor: { params: [] }, superClass: 'Object', isFinal: false, implements: [],
      });
    }
    {
      const ibf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'IndexBuffer3D', isStatic: false, isConst: false });
      const ibm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'IndexBuffer3D', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
      this.classMap.set('IndexBuffer3D', {
        fields: new Map([
          ['numIndices', ibf({ kind: 'int' })],
          // Same reason as VertexBuffer3D.capacity: AIR rejects
          // `startIndex + numIndices > createIndexBuffer3D(numIndices)` with
          // RangeError #3669 (measured), and numIndices itself is overwritten by
          // every upload.
          ['capacity', ibf({ kind: 'int' })],
          ['data', ibf({ kind: 'vector', elem: { kind: 'uint' } })],
          ['startIndex', ibf({ kind: 'int' })],
          // Content serial bumped by uploadFromVector / uploadFromByteArray; keys the
          // backend's index cache (stage3d_d3d.cc s3d_bind_index_words).
          ['uploadSerial', ibf({ kind: 'int' })],
        ]),
        methods: new Map([
          ['uploadFromVector', ibm({ kind: 'void' }, [
            { name: 'data', type: 'Vector.<uint>', defaultValue: null, isRest: false },
            { name: 'startIndex', type: 'int', defaultValue: null, isRest: false },
            { name: 'numIndices', type: 'int', defaultValue: null, isRest: false },
          ])],
          ['uploadFromByteArray', ibm({ kind: 'void' }, [
            { name: 'data', type: 'ByteArray', defaultValue: null, isRest: false },
            { name: 'byteArrayOffset', type: 'uint', defaultValue: null, isRest: false },
            { name: 'startIndex', type: 'int', defaultValue: null, isRest: false },
            { name: 'numIndices', type: 'int', defaultValue: null, isRest: false },
          ])],
          ['dispose', ibm({ kind: 'void' }, [])],
        ]),
        staticFields: new Map(), staticMethods: new Map(), getters: new Map(), setters: new Map(),
        constructor: { params: [] }, superClass: 'Object', isFinal: false, implements: [],
      });
    }
    {
      const prf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'Program3D', isStatic: false, isConst: false });
      const prm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'Program3D', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
      this.classMap.set('Program3D', {
        fields: new Map([
          ['vertexProgram', prf({ kind: 'object', className: 'ByteArray' })],
          ['fragmentProgram', prf({ kind: 'object', className: 'ByteArray' })],
          // AGAL sampler state the fragment program declares, decoded from its
          // `tex`/`tld` sampler flags at upload time (see as_agal_sampler_flags).
          // `samplerUsed` is a bitmask of the sampler registers the program
          // samples; `samplerFlags` is that register's packed
          // (filter | wrap<<1 | mip<<2), 4 bits per register. Context3D_setProgram
          // applies them to the GPU unit state -- Stage3D honours the AGAL flags
          // (measured on AIR 51.4.1, temp/sampprobe) and they are the only
          // sampler state away3d and Starling ever set.
          ['samplerUsed', prf({ kind: 'int' })],
          ['samplerFlags', prf({ kind: 'int' })],
          // Bumped by every upload(). Context3D_submit caches the compiled GPU
          // program on the Context3D keyed by the Program3D POINTER, so uploading
          // new bytecode into a Program3D that has already been drawn has to
          // invalidate that cache -- AIR recompiles the new pair, and without the
          // counter a re-upload kept drawing with the previous shader (which is
          // how a vertex-texture program silently rendered as its predecessor).
          ['uploadSerial', prf({ kind: 'int' })],
        ]),
        methods: new Map([
          ['upload', prm({ kind: 'void' }, [
            { name: 'vertexProgram', type: 'ByteArray', defaultValue: null, isRest: false },
            { name: 'fragmentProgram', type: 'ByteArray', defaultValue: null, isRest: false },
          ])],
          ['dispose', prm({ kind: 'void' }, [])],
        ]),
        staticFields: new Map(), staticMethods: new Map(), getters: new Map(), setters: new Map(),
        constructor: { params: [] }, superClass: 'Object', isFinal: false, implements: [],
      });
    }
    this.classMap.set('TextureBase', {
      fields: new Map(),
      methods: new Map([['dispose', { returnType: { kind: 'void' }, params: [], owner: 'TextureBase', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }]]),
      staticFields: new Map(), staticMethods: new Map(), getters: new Map(), setters: new Map(),
      constructor: { params: [] }, superClass: 'EventDispatcher', isFinal: false, implements: [],
    });
    // flash.display3D.textures.VideoTexture: a video-backed base texture. Its
    // videoWidth/videoHeight expose the decoded frame size (read-only in AIR; the
    // AOT subset models them as plain int fields defaulting to 0).
    this.classMap.set('VideoTexture', {
      fields: new Map([
        ['videoWidth', { type: { kind: 'int' }, init: null, visibility: 'public', owner: 'VideoTexture', isStatic: false, isConst: false }],
        ['videoHeight', { type: { kind: 'int' }, init: null, visibility: 'public', owner: 'VideoTexture', isStatic: false, isConst: false }],
    // G-B：零拷贝后端私有槽（opaque handle 用 kind:'null'，与 Texture.gpu 同机制）。
    ['ns', { type: { kind: 'int' }, init: null, visibility: 'private', owner: 'VideoTexture', isStatic: false, isConst: false }],
    ['gpu', { type: { kind: 'null' }, init: null, visibility: 'private', owner: 'VideoTexture', isStatic: false, isConst: false }],
    ['epoch', { type: { kind: 'int' }, init: null, visibility: 'private', owner: 'VideoTexture', isStatic: false, isConst: false }],
    // G-B 增强：成功 bind 计数（每帧 submit 落地 +1）。应用层据此判定本帧 bind 是否落地
    // （epoch 是 fence value，同一上屏帧持有时不变，不能用作落地判据）。
    ['binds', { type: { kind: 'int' }, init: null, visibility: 'public', owner: 'VideoTexture', isStatic: false, isConst: false }],
    // G-B 增强（AIR 无此属性，opt-in 于使用零拷贝路）：SkYUVColorSpace 口径，
    // 应用层据此算 YUV→RGB 系数（与 Skia GrYUVtoRGBEffect 同系数）。
    ['colorSpace', { type: { kind: 'int' }, init: null, visibility: 'public', owner: 'VideoTexture', isStatic: false, isConst: false }],
      ]),
      methods: new Map([
        ['dispose', { returnType: { kind: 'void' }, params: [], owner: 'VideoTexture', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        ['attachCamera', { returnType: { kind: 'void' }, params: [{ name: 'camera', type: 'Object', defaultValue: null, isRest: false }], owner: 'VideoTexture', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
        ['attachNetStream', { returnType: { kind: 'void' }, params: [{ name: 'netStream', type: 'Object', defaultValue: null, isRest: false }], owner: 'VideoTexture', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false }],
      ]),
      staticFields: new Map(), staticMethods: new Map(), getters: new Map(), setters: new Map(),
      constructor: { params: [] }, superClass: 'TextureBase', isFinal: false, implements: [],
    });
    {
      const txf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'Texture', isStatic: false, isConst: false });
      const txm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'Texture', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
      this.classMap.set('Texture', {
        fields: new Map([
          ['width', txf({ kind: 'int' })],
          ['height', txf({ kind: 'int' })],
          ['format', txf({ kind: 'string' })],
          // Source BitmapData retained for the GPU upload (s3d_upload_texture).
          // Pure-C builds keep it as a plain reference (no pixels are copied).
          ['bitmapData', txf({ kind: 'object', className: 'BitmapData' })],
          // Opaque MTLTexture handle for render-to-texture (optimizeForRenderToTexture).
          // NULL for sampler-only textures (uploadFromBitmapData).
          ['gpu', txf({ kind: 'null' })],
          // Opaque S3DContext handle, set by Context3D_createTexture. uploadBitmapData
          // needs it to upload EAGERLY (see Texture_uploadFromBitmapData) -- AIR's
          // uploadFromBitmapData is synchronous, so the caller is free to dispose the
          // source BitmapData right after; deferring the upload to the next
          // Context3D_submit would then read a freed pixel buffer.
          ['ctx', txf({ kind: 'null' })],
          // Mip-chain flag (trailing, layout-identical to RectangleTexture).
          // Set when the app supplies a mip level > 0 (away3d's MipmapGenerator
          // uploads level 0..N of one bitmap); cleared by a level-0 re-upload.
          // Context3D_submit hands it to s3d_bind_texture so the backend can
          // reproduce AIR's rule that a mip-filtered sampler on a texture with
          // NO chain drops the whole draw (measured: temp/sampprobe A6).
          ['mips', txf({ kind: 'int' })],
        ]),
        methods: new Map([
          ['uploadFromBitmapData', txm({ kind: 'void' }, [
            { name: 'bitmapData', type: 'BitmapData', defaultValue: null, isRest: false },
            { name: 'miplevel', type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
          ])],
          // uploadFromByteArray(data, byteArrayOffset, miplevel=0): the texels are
          // read straight out of the ByteArray (streaming-video upload path). Level
          // 0 is uploaded for real; a level > 0 reports loudly (see emit.ts).
          ['uploadFromByteArray', txm({ kind: 'void' }, [
            { name: 'data', type: 'ByteArray', defaultValue: null, isRest: false },
            { name: 'byteArrayOffset', type: 'uint', defaultValue: null, isRest: false },
            { name: 'miplevel', type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
          ])],
          ['uploadCompressedTextureFromByteArray', txm({ kind: 'void' }, [
            { name: 'data', type: 'ByteArray', defaultValue: null, isRest: false },
            { name: 'byteArrayOffset', type: 'uint', defaultValue: null, isRest: false },
            { name: 'async', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
          ])],
          ['dispose', txm({ kind: 'void' }, [])],
        ]),
        staticFields: new Map(), staticMethods: new Map(), getters: new Map(), setters: new Map(),
        constructor: { params: [] }, superClass: 'TextureBase', isFinal: false, implements: [],
      });

      // CubeTexture (stage 83): six square faces sharing one size. width/height +
      // per-face BitmapData sources, plus the GPU cube map handle (stage 113 --
      // the six faces are uploaded as one MTLTextureTypeCube and bound in place of
      // a 2D texture; the field lives OUTSIDE the face slots, so `->gpu` never
      // aliases face0 the way a Texture-shaped read would).
      const cuf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'CubeTexture', isStatic: false, isConst: false });
      const cum = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'CubeTexture', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
      this.classMap.set('CubeTexture', {
        fields: new Map([
          ['width', cuf({ kind: 'int' })],
          ['height', cuf({ kind: 'int' })],
          ['format', cuf({ kind: 'string' })],
          ['face0', cuf({ kind: 'object', className: 'BitmapData' })],
          ['face1', cuf({ kind: 'object', className: 'BitmapData' })],
          ['face2', cuf({ kind: 'object', className: 'BitmapData' })],
          ['face3', cuf({ kind: 'object', className: 'BitmapData' })],
          ['face4', cuf({ kind: 'object', className: 'BitmapData' })],
          ['face5', cuf({ kind: 'object', className: 'BitmapData' })],
          ['gpu', cuf({ kind: 'null' })],
        ]),
        methods: new Map([
          ['uploadFromBitmapData', cum({ kind: 'void' }, [
            { name: 'bitmapData', type: 'BitmapData', defaultValue: null, isRest: false },
            { name: 'side', type: 'uint', defaultValue: null, isRest: false },
            { name: 'miplevel', type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
          ])],
          // AIR declares uploadFromByteArray(data, byteArrayOffset, side) on
          // CubeTexture. Not implemented here (a cube face upload needs the six-face
          // re-upload path); the body reports loudly instead of fetching silently.
          ['uploadFromByteArray', cum({ kind: 'void' }, [
            { name: 'data', type: 'ByteArray', defaultValue: null, isRest: false },
            { name: 'byteArrayOffset', type: 'uint', defaultValue: null, isRest: false },
            { name: 'side', type: 'uint', defaultValue: null, isRest: false },
          ])],
          ['dispose', cum({ kind: 'void' }, [])],
          // Declared on TextureBase in AIR; added here (owner CubeTexture) because our
          // built-in inheritance is per-class C bodies -- a CubeTexture must not run
          // Texture's body, whose struct layout it does not share.
          ['uploadCompressedTextureFromByteArray', cum({ kind: 'void' }, [
            { name: 'data', type: 'ByteArray', defaultValue: null, isRest: false },
            { name: 'byteArrayOffset', type: 'uint', defaultValue: null, isRest: false },
            { name: 'async', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
          ])],
        ]),
        staticFields: new Map(), staticMethods: new Map(), getters: new Map(), setters: new Map(),
        constructor: { params: [] }, superClass: 'TextureBase', isFinal: false, implements: [],
      });

      // RectangleTexture (stage 83): non-power-of-two 2D texture, clamp-only,
      // no mipmaps. CPU descriptor mirroring Texture (uploadFromBitmapData).
      const rtf = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'RectangleTexture', isStatic: false, isConst: false });
      const rtm = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'RectangleTexture', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
      this.classMap.set('RectangleTexture', {
        fields: new Map([
          ['width', rtf({ kind: 'int' })],
          ['height', rtf({ kind: 'int' })],
          ['format', rtf({ kind: 'string' })],
          ['bitmapData', rtf({ kind: 'object', className: 'BitmapData' })],
          // Opaque MTLTexture handle, mirroring Texture. NPOT atlas/background
          // textures are RectangleTexture; Starling binds their `base` through
          // setTextureAt (typed Texture*), so this field MUST sit at the same
          // trailing offset as Texture.gpu — otherwise Context3D_submit reads
          // past the RectangleTexture struct and binds garbage to Metal
          // (SIGSEGV in setFragmentTexture). Layout-identical to Texture.
          ['gpu', rtf({ kind: 'null' })],
          // Same eager-upload context handle as Texture (layout-identical).
          ['ctx', rtf({ kind: 'null' })],
          // Same trailing mip-chain flag as Texture (layout-identical): a
          // RectangleTexture is NPOT and Stage3D forbids mipmaps on NPOT, so it
          // stays 0 -- the field exists only to keep the two structs the same
          // shape, which Context3D_submit relies on when it reads a RectangleTexture
          // through a Texture*.
          ['mips', rtf({ kind: 'int' })],
        ]),
        methods: new Map([
          ['uploadFromBitmapData', rtm({ kind: 'void' }, [
            { name: 'bitmapData', type: 'BitmapData', defaultValue: null, isRest: false },
          ])],
          // RectangleTexture.uploadFromByteArray has NO miplevel (AIR 3.8): an NPOT
          // texture carries a single level. This is the path the app's video decoder
          // drives (OpenGLVideo.update / StarlingView frame upload).
          ['uploadFromByteArray', rtm({ kind: 'void' }, [
            { name: 'data', type: 'ByteArray', defaultValue: null, isRest: false },
            { name: 'byteArrayOffset', type: 'uint', defaultValue: null, isRest: false },
          ])],
          ['dispose', rtm({ kind: 'void' }, [])],
        ]),
        staticFields: new Map(), staticMethods: new Map(), getters: new Map(), setters: new Map(),
        constructor: { params: [] }, superClass: 'TextureBase', isFinal: false, implements: [],
      });
    }

    // --- Context3D: pure state machine (blend/depth/cull + bound resources). ---
    {
      const c3f = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'Context3D', isStatic: false, isConst: false });
      const c3m = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'Context3D', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
      const c3g = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'Context3D', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
      const c3fields = new Map<string, FieldInfo>([
        ['backBufferWidth', c3f({ kind: 'int' })],
        ['backBufferHeight', c3f({ kind: 'int' })],
        ['antiAlias', c3f({ kind: 'int' })],
        ['enableDepthAndStencil', c3f({ kind: 'bool' })],
        // ignoreResourceLimits (AIR 50.0, read-write, default false): "specifies whether
        // to ignore all 'soft' resource limits associated with a profile". Read and
        // written as a plain field -- measured to be what AIR does, and what the
        // emitter's texture-size checks consult (as_tex_check_2d / _cube / _rect):
        // the flag lifts the #3683/#3705/#3766 ceilings but NOT #3681 (zero) or
        // #3682 (power of two), and the beyond-ceiling failure becomes Error #3684
        // instead of an ArgumentError. See the block comment above those checks in
        // emit.ts for the full adl 51.4.1 measurement.
        ['ignoreResourceLimits', c3f({ kind: 'bool' })],
        ['blendSource', c3f({ kind: 'string' })],
        ['blendDest', c3f({ kind: 'string' })],
        ['depthTestOn', c3f({ kind: 'bool' })],
        ['depthCompare', c3f({ kind: 'string' })],
        ['cullMode', c3f({ kind: 'string' })],
        ['program', c3f({ kind: 'object', className: 'Program3D' })],
        ['indexBuffer', c3f({ kind: 'object', className: 'IndexBuffer3D' })],
        ['vc', c3f({ kind: 'vector', elem: { kind: 'number' } })],
        ['fc', c3f({ kind: 'vector', elem: { kind: 'number' } })],
        // Opaque S3DContext* handle (nil in pure-C builds). The generated C never
        // dereferences it — it is passed back verbatim to every as_s3d_* call.
        ['gpu', c3f({ kind: 'null' })],
        // Last Program3D compiled to a Metal pipeline (drawTriangles caches on
        // the pointer so the MSL compile runs once per program, not per frame),
        // plus the upload serial that program had when it was compiled -- a
        // re-upload of the same Program3D bumps the serial and forces a recompile.
        ['gpuProgram', c3f({ kind: 'object', className: 'Program3D' })],
        ['programGpuSerial', c3f({ kind: 'int' })],
        // The Stage3D whose requestContext3D created this context (阶段四百三十六).
        // present()/configureBackBuffer() must publish into the OWNING WINDOW, and
        // the only back-pointer chain available is Context3D -> Stage3D -> Stage
        // (`_owner`) -> window id. A Context3D is reachable from several places
        // (Stage3D.context3D, Starling's painter, a user's field) but none of them
        // say WHERE it draws, which is exactly why the composite surface used to be
        // a process-wide singleton.
        ['_stage3d', c3f({ kind: 'object', className: 'Stage3D' })],
        // The device-pixel factor configureBackBuffer applied for
        // wantsBestResolution. setScissorRectangle turns its stage-unit rect into
        // device pixels with this -- a scissor belongs to THIS back buffer, which
        // may live in another window at another scale, so it cannot read a global.
        ['bbScale', c3f({ kind: 'number' })],
        // The back buffer's size in STAGE units (what configureBackBuffer was asked
        // for, before the device-pixel factor). The compositor draws the surface at
        // this size, offset by Stage3D.x/y. It is kept on the CONTEXT rather than
        // pushed to the window when configureBackBuffer runs, because the common
        // order is `configureBackBuffer` BEFORE the window exists (a script configures
        // right after requestContext3D, and the root window is only claimed by
        // showWindow) -- there is no window to write to yet, and the old write-through
        // silently lost the size, leaving a 0x0 rect that composited nothing (measured:
        // the main window stayed white while the secondary window, configured after
        // it was bound, drew correctly). present() copies these onto the owning
        // window, by which time the binding exists.
        ['bbLW', c3f({ kind: 'int' })],
        ['bbLH', c3f({ kind: 'int' })],
        ['clearR', c3f({ kind: 'number' })],
        ['clearG', c3f({ kind: 'number' })],
        ['clearB', c3f({ kind: 'number' })],
        ['clearA', c3f({ kind: 'number' })],
        // Stencil/scissor state (stage 87): recorded by setStencilActions /
        // setStencilReferenceValue / setScissorRectangle for the CPU state
        // machine. Like setDepthTest/setCulling, these are NOT yet propagated to
        // the offscreen Metal pipeline (which has no depth/stencil attachment).
        ['stencilFace', c3f({ kind: 'string' })],
        ['stencilCompare', c3f({ kind: 'string' })],
        ['stencilBothPass', c3f({ kind: 'string' })],
        ['stencilDepthFail', c3f({ kind: 'string' })],
        ['stencilDepthPassStencilFail', c3f({ kind: 'string' })],
        ['stencilRefValue', c3f({ kind: 'int' })],
        ['scissorOn', c3f({ kind: 'bool' })],
        ['scissorX', c3f({ kind: 'number' })],
        ['scissorY', c3f({ kind: 'number' })],
        ['scissorW', c3f({ kind: 'number' })],
        ['scissorH', c3f({ kind: 'number' })],
        // System back-buffer size limit (AIR 64-bit desktop = 16384). Returns the
        // platform limit; configureBackBuffer clamps to this upper bound.
        ['maxBackBufferWidth', c3f({ kind: 'int' })],
        ['maxBackBufferHeight', c3f({ kind: 'int' })],
      ]);
      for (let i = 0; i < 8; i++) {
        c3fields.set(`vb${i}`, c3f({ kind: 'object', className: 'VertexBuffer3D' }));
        c3fields.set(`vbOff${i}`, c3f({ kind: 'int' }));
        c3fields.set(`vbFmt${i}`, c3f({ kind: 'string' }));
        c3fields.set(`tex${i}`, c3f({ kind: 'object', className: 'Texture' }));
      }
      this.classMap.set('Context3D', {
        fields: c3fields,
        methods: new Map([
          ['configureBackBuffer', c3m({ kind: 'void' }, [
            { name: 'width', type: 'uint', defaultValue: null, isRest: false },
            { name: 'height', type: 'uint', defaultValue: null, isRest: false },
            { name: 'antiAlias', type: 'uint', defaultValue: null, isRest: false },
            { name: 'enableDepthAndStencil', type: 'Boolean', defaultValue: { kind: 'Bool', value: true }, isRest: false },
            { name: 'wantsBestResolution', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
            { name: 'wantsBestResolutionOnBrowserZoom', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
          ])],
          // AIR's declaration gives every parameter a default:
          // clear(red=0, green=0, blue=0, alpha=1, depth=1, stencil=0, mask=0xFFFFFFFF).
          // SingleObjectDepthPass calls context.clear(1.0, 1.0, 1.0).
          ['clear', c3m({ kind: 'void' }, [
            { name: 'red', type: 'Number', defaultValue: { kind: 'Num', value: 0, isInt: false }, isRest: false },
            { name: 'green', type: 'Number', defaultValue: { kind: 'Num', value: 0, isInt: false }, isRest: false },
            { name: 'blue', type: 'Number', defaultValue: { kind: 'Num', value: 0, isInt: false }, isRest: false },
            { name: 'alpha', type: 'Number', defaultValue: { kind: 'Num', value: 1, isInt: false }, isRest: false },
            { name: 'depth', type: 'Number', defaultValue: { kind: 'Num', value: 1, isInt: false }, isRest: false },
            { name: 'stencil', type: 'uint', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
            { name: 'mask', type: 'uint', defaultValue: { kind: 'Num', value: 4294967295, isInt: true }, isRest: false },
          ])],
          ['present', c3m({ kind: 'void' }, [])],
          ['drawTriangles', c3m({ kind: 'void' }, [
            { name: 'indexBuffer', type: 'IndexBuffer3D', defaultValue: null, isRest: false },
            { name: 'firstIndex', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
            { name: 'numTriangles', type: 'int', defaultValue: { kind: 'Num', value: -1, isInt: true }, isRest: false },
          ])],
          ['setProgram', c3m({ kind: 'void' }, [{ name: 'program', type: 'Program3D', defaultValue: null, isRest: false }])],
          ['setBlendFactors', c3m({ kind: 'void' }, [
            { name: 'sourceFactor', type: 'String', defaultValue: null, isRest: false },
            { name: 'destinationFactor', type: 'String', defaultValue: null, isRest: false },
          ])],
          ['setProgramConstantsFromMatrix', c3m({ kind: 'void' }, [
            { name: 'programType', type: 'String', defaultValue: null, isRest: false },
            { name: 'firstRegister', type: 'int', defaultValue: null, isRest: false },
            { name: 'matrix', type: 'Matrix3D', defaultValue: null, isRest: false },
            { name: 'transposedMatrix', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
          ])],
          ['setTextureAt', c3m({ kind: 'void' }, [
            { name: 'first', type: 'int', defaultValue: null, isRest: false },
            // AIR takes TextureBase here, not Texture: a CubeTexture (environment
            // map) is bound through setTextureAt, and narrowing the parameter made
            // callers reach for setCubeTextureAt -- an API AIR does not have.
            { name: 'texture', type: 'TextureBase', defaultValue: null, isRest: false },
          ])],
          ['setSamplerStateAt', c3m({ kind: 'void' }, [
            { name: 'sampler', type: 'int', defaultValue: null, isRest: false },
            { name: 'wrap', type: 'String', defaultValue: null, isRest: false },
            { name: 'filter', type: 'String', defaultValue: null, isRest: false },
            { name: 'mipfilter', type: 'String', defaultValue: null, isRest: false },
          ])],
          ['setVertexBufferAt', c3m({ kind: 'void' }, [
            { name: 'index', type: 'int', defaultValue: null, isRest: false },
            { name: 'buffer', type: 'VertexBuffer3D', defaultValue: null, isRest: false },
            { name: 'bufferOffset', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
            { name: 'format', type: 'String', defaultValue: { kind: 'Str', value: 'float4' }, isRest: false },
          ])],
          ['createVertexBuffer', c3m({ kind: 'object', className: 'VertexBuffer3D' }, [
            { name: 'numVertices', type: 'int', defaultValue: null, isRest: false },
            { name: 'data32PerVertex', type: 'int', defaultValue: null, isRest: false },
            { name: 'bufferUsage', type: 'String', defaultValue: { kind: 'Str', value: 'staticDraw' }, isRest: false },
          ])],
          ['createIndexBuffer', c3m({ kind: 'object', className: 'IndexBuffer3D' }, [
            { name: 'numIndices', type: 'int', defaultValue: null, isRest: false },
            { name: 'bufferUsage', type: 'String', defaultValue: { kind: 'Str', value: 'staticDraw' }, isRest: false },
          ])],
          ['createProgram', c3m({ kind: 'object', className: 'Program3D' }, [])],
          ['createTexture', c3m({ kind: 'object', className: 'Texture' }, [
            { name: 'width', type: 'int', defaultValue: null, isRest: false },
            { name: 'height', type: 'int', defaultValue: null, isRest: false },
            { name: 'format', type: 'String', defaultValue: null, isRest: false },
            { name: 'optimizeForRenderToTexture', type: 'Boolean', defaultValue: null, isRest: false },
          ])],
          ['createCubeTexture', c3m({ kind: 'object', className: 'CubeTexture' }, [
            { name: 'size', type: 'int', defaultValue: null, isRest: false },
            { name: 'format', type: 'String', defaultValue: null, isRest: false },
            { name: 'optimizeForRenderToTexture', type: 'Boolean', defaultValue: null, isRest: false },
          ])],
          ['createRectangleTexture', c3m({ kind: 'object', className: 'RectangleTexture' }, [
            { name: 'width', type: 'int', defaultValue: null, isRest: false },
            { name: 'height', type: 'int', defaultValue: null, isRest: false },
            { name: 'format', type: 'String', defaultValue: null, isRest: false },
            { name: 'optimizeForRenderToTexture', type: 'Boolean', defaultValue: null, isRest: false },
          ])],
          ['createVideoTexture', c3m({ kind: 'object', className: 'VideoTexture' }, [])],
          ['setCubeTextureAt', c3m({ kind: 'void' }, [
            { name: 'first', type: 'int', defaultValue: null, isRest: false },
            { name: 'texture', type: 'CubeTexture', defaultValue: null, isRest: false },
          ])],
          ['setRectangleTextureAt', c3m({ kind: 'void' }, [
            { name: 'first', type: 'int', defaultValue: null, isRest: false },
            { name: 'texture', type: 'RectangleTexture', defaultValue: null, isRest: false },
          ])],
          ['drawTrianglesInstanced', c3m({ kind: 'void' }, [
            // AIR's parameter ORDER is (indexBuffer, numInstances, firstIndex = 0,
            // numTriangles = -1) -- note numInstances comes SECOND, unlike the
            // firstIndex-second order of drawTriangles. Ours matched neither the
            // order nor the defaults, so `drawTrianglesInstanced(ib, 3)` (an
            // AIR-legal call, measured with mxmlc 51.4.1) failed to compile and,
            // had it compiled, would have set firstIndex instead of numInstances.
            // The emitted C helper takes the same order.
            { name: 'indexBuffer', type: 'IndexBuffer3D', defaultValue: null, isRest: false },
            { name: 'numInstances', type: 'int', defaultValue: null, isRest: false },
            { name: 'firstIndex', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
            { name: 'numTriangles', type: 'int', defaultValue: { kind: 'Num', value: -1, isInt: true }, isRest: false },
          ])],
          ['setProgramConstantsFromVector', c3m({ kind: 'void' }, [
            { name: 'programType', type: 'String', defaultValue: null, isRest: false },
            { name: 'firstRegister', type: 'int', defaultValue: null, isRest: false },
            { name: 'data', type: 'Vector.<Number>', defaultValue: null, isRest: false },
            { name: 'numRegisters', type: 'int', defaultValue: { kind: 'Num', value: -1, isInt: true }, isRest: false },
          ])],
          ['setDepthTest', c3m({ kind: 'void' }, [
            { name: 'depthMask', type: 'Boolean', defaultValue: null, isRest: false },
            { name: 'passCompareMode', type: 'String', defaultValue: null, isRest: false },
          ])],
          ['setCulling', c3m({ kind: 'void' }, [{ name: 'triangleFaceToCull', type: 'String', defaultValue: null, isRest: false }])],
          // setColorMask(red, green, blue, alpha): per-channel color writes for the
          // following draws (away3d's DepthRenderer turns them all off for its
          // depth-only prepass). All four parameters are required in AIR.
          ['setColorMask', c3m({ kind: 'void' }, [
            { name: 'red', type: 'Boolean', defaultValue: null, isRest: false },
            { name: 'green', type: 'Boolean', defaultValue: null, isRest: false },
            { name: 'blue', type: 'Boolean', defaultValue: null, isRest: false },
            { name: 'alpha', type: 'Boolean', defaultValue: null, isRest: false },
          ])],
          ['dispose', c3m({ kind: 'void' }, [
            { name: 'recreate', type: 'Boolean', defaultValue: { kind: 'Bool', value: true }, isRest: false },
          ])],
          ['drawToBitmapData', c3m({ kind: 'void' }, [
            { name: 'destination', type: 'BitmapData', defaultValue: null, isRest: false },
          ])],
          // AIR's target parameter is TextureBase, NOT Texture: mxmlc 51.4.1 accepts
          // a bare TextureBase and a RectangleTexture here (temp/impscope/rtt). The
          // narrower declaration rejected Starling's legal
          // `setRenderToTexture(_state.renderTargetBase, ...)`.
          ['setRenderToTexture', c3m({ kind: 'void' }, [
            { name: 'texture', type: 'TextureBase', defaultValue: null, isRest: false },
            { name: 'enableDepthAndStencil', type: 'Boolean', defaultValue: { kind: 'Bool', value: false }, isRest: false },
            { name: 'antiAlias', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
            { name: 'surfaceSelector', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
            // MRT（阶段四百五十四）：AIR 14+ 的第 5 参。adl 51.4.1 实测：[0..3]
            // 越界 #3770；非 standard 档 index>0 报 #3779；null texture = 禁用该 slot。
            { name: 'colorOutputIndex', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },
          ])],
          ['setRenderToBackBuffer', c3m({ kind: 'void' }, [])],
          // setStencilActions: 5 params, all trailing three default to "keep"
          // (AIR semantics; Starling's Painter calls with 2-3 args).
          ['setStencilActions', c3m({ kind: 'void' }, [
            { name: 'triangleFace', type: 'String', defaultValue: { kind: 'Str', value: 'frontAndBack' }, isRest: false },
            { name: 'compareMode', type: 'String', defaultValue: { kind: 'Str', value: 'always' }, isRest: false },
            { name: 'actionOnBothPass', type: 'String', defaultValue: { kind: 'Str', value: 'keep' }, isRest: false },
            { name: 'actionOnDepthFail', type: 'String', defaultValue: { kind: 'Str', value: 'keep' }, isRest: false },
            { name: 'actionOnDepthPassStencilFail', type: 'String', defaultValue: { kind: 'Str', value: 'keep' }, isRest: false },
          ])],
          // setScissorRectangle(null) disables scissoring.
          ['setScissorRectangle', c3m({ kind: 'void' }, [
            { name: 'rectangle', type: 'Rectangle', defaultValue: null, isRest: false },
          ])],
          ['setStencilReferenceValue', c3m({ kind: 'void' }, [
            { name: 'referenceValue', type: 'uint', defaultValue: null, isRest: false },
            { name: 'readMask', type: 'uint', defaultValue: { kind: 'Num', value: 255, isInt: true }, isRest: false },
            { name: 'writeMask', type: 'uint', defaultValue: { kind: 'Num', value: 255, isInt: true }, isRest: false },
          ])],
        ]),
        staticFields: new Map([
          ['supportsVideoTexture', { type: { kind: 'bool' }, init: { kind: 'Bool', value: true }, visibility: 'public', owner: 'Context3D', isStatic: true, isConst: true }],
        ]), staticMethods: new Map(),
        getters: new Map([
          ['driverInfo', c3g({ kind: 'string' })],
          ['profile', c3g({ kind: 'string' })],
          // AIR exposes CL_totalGPUMemory as a read-only Number; Starling's
          // StatsDisplay probes it with `"totalGPUMemory" in context` and drops
          // the whole "gpu memory" row when the probe fails, so the property must
          // exist (an approximation is fine, a missing property is not).
          ['totalGPUMemory', c3g({ kind: 'number' })],
          ['maxBackBufferWidth', c3g({ kind: 'int' })],
          ['maxBackBufferHeight', c3g({ kind: 'int' })],
        ]),
        setters: new Map([
          ['enableErrorChecking', { returnType: { kind: 'void' }, params: [{ name: 'value', type: 'Boolean', defaultValue: null, isRest: false }], owner: 'Context3D', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true }],
        ]),
        constructor: { params: [] }, superClass: 'Object', isFinal: false, implements: [],
      });
    }

    // --- Stage3D: per-display slot; lazily creates a Context3D on request. ---
    {
      const s3f = (t: CType): FieldInfo => ({ type: t, init: null, visibility: 'public', owner: 'Stage3D', isStatic: false, isConst: false });
      const s3m = (ret: CType, params: Param[]): MethodInfo => ({ returnType: ret, params, owner: 'Stage3D', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: false });
      const s3g = (ret: CType): MethodInfo => ({ returnType: ret, params: [], owner: 'Stage3D', visibility: 'public', isStatic: false, isFinal: false, isGetter: true, isSetter: false });
      const s3s = (pt: ASType): MethodInfo => ({ returnType: { kind: 'void' }, params: [{ name: 'value', type: pt, defaultValue: null, isRest: false }], owner: 'Stage3D', visibility: 'public', isStatic: false, isFinal: false, isGetter: false, isSetter: true });
      this.classMap.set('Stage3D', {
        fields: new Map([
          ['x', s3f({ kind: 'number' })],
          ['y', s3f({ kind: 'number' })],
          ['visible', s3f({ kind: 'bool' })],
          ['context3d', s3f({ kind: 'object', className: 'Context3D' })],
          ['renderMode', s3f({ kind: 'string' })],
          // The Stage this slot belongs to (set by Stage_get_stage3Ds). x/y/visible
          // writes mark this owner render-dirty (阶段三百六十六 等价性验证).
          ['_owner', { type: { kind: 'object', className: 'Stage' }, init: null, visibility: 'private', owner: 'Stage3D', isStatic: false, isConst: false }],
          // This viewport's index in stage.stage3Ds (0..ASC_S3D_MAX_VIEWPORTS-1).
          // It is both the surface slot its Context3D publishes into and its
          // composite layer — AIR composites viewports in index order, bottom to
          // top (measured adl 51.4.1). Set by Stage_get_stage3Ds. (Named _slot, not
          // _index: `index` is a reserved C identifier, see sanitizeCIdent.)
          ['_slot', { type: { kind: 'int' }, init: null, visibility: 'private', owner: 'Stage3D', isStatic: false, isConst: false }],
        ]),
        methods: new Map([
          // AIR's signature is
          //   requestContext3D(context3DRenderMode:String = "auto",
          //                    profile:String = "baseline"):void
          // Both parameters are load-bearing and both are validated SYNCHRONOUSLY
          // (measured against adl 51.4.1, see emit.ts Stage3D_requestContext3D).
          // Omitting `profile` here made every AIR-legal two-argument call a compile
          // error ("too many arguments (expected 1, got 2)") and, when it went through
          // Function.apply, a runtime "#1063 Argument count mismatch" -- which is the
          // path Starling actually takes, so its profile ladder died on rung one.
          ['requestContext3D', s3m({ kind: 'void' }, [
            { name: 'context3DRenderMode', type: 'String', defaultValue: { kind: 'Str', value: 'auto' }, isRest: false },
            { name: 'profile', type: 'String', defaultValue: { kind: 'Str', value: 'baseline' }, isRest: false },
          ])],
        ]),
        staticFields: new Map(), staticMethods: new Map(),
        getters: new Map([
          ['context3D', s3g({ kind: 'object', className: 'Context3D' })],
        ]),
        setters: new Map([
          ['x', s3s('Number')],
          ['y', s3s('Number')],
          ['visible', s3s('Boolean')],
        ]),
        constructor: { params: [] }, superClass: 'EventDispatcher', isFinal: false, implements: [],
      });
    }
    // flash.* built-in classes are keyed by their SHORT name and carry no source
    // import list, so their method parameter types ('Event', 'Rectangle', ...) must
    // resolve to the built-in short name — NOT the global typeAlias entry, which a
    // same-named user class (e.g. starling.events.Event) overrides. Give each
    // built-in an import alias mapping every built-in short name to itself so
    // emit-time param resolution (paramDecls) picks the built-in type.
    const builtinAlias = new Map<string, string>();
    for (const n of this.classMap.keys()) if (this.classMap.get(n)!.packageName === undefined) builtinAlias.set(n, n);
    // Built-in INTERFACES carry their parameter types the same way (and an
    // interface vtable merges a super-interface's methods, whose slot types must
    // resolve in the DECLARING interface's own context -- see methodPtrField).
    for (const n of this.interfaceMap.keys()) builtinAlias.set(n, n);
    for (const n of builtinAlias.keys()) {
      const c = this.classMap.get(n);
      if (c) c.importAlias = builtinAlias;
      // A USER interface already carries the alias built from ITS OWN import list,
      // and that one must stay: overwriting it with the global built-in table made
      // every param naming a flash built-in resolve to the built-in, so
      // starling.filters.IFilterHelper's `putTexture(texture:Texture)` slot took
      // the built-in `Texture*` while the interface's own `getTexture():Texture`
      // (pre-resolved at registration) and the implementing
      // `FilterHelper_putTexture` both took `starling_textures_Texture*`
      // (5 "incompatible function pointer types" + 5 "incompatible pointer types").
      // Only a built-in interface (no source file, hence no alias) needs the table.
      const i = this.interfaceMap.get(n);
      if (i && i.importAlias === undefined) i.importAlias = builtinAlias;
    }
    // Fully-qualified names of the built-in classes, MEASURED on adl 51.4.1
    // (temp/pkgA/fqn-result.txt: getDefinitionByName over candidate packages,
    // then getQualifiedClassName on the resolved Class) -- never guessed from
    // memory. AIR identifies a class by its "pkg::Name" fqn everywhere it names
    // one: TypeError #1034 / ReferenceError #1056 / #1069 messages (through
    // as_fqn_dotted), getQualifiedClassName, getQualifiedSuperclassName and
    // describeType. Built-ins previously carried no fqn, so the vtable slot fell
    // back to the bare C name and `var d:Object = sprite; d.transform = 5`
    // reported "cannot convert 5 to Transform." instead of AIR's
    // "...to flash.geom.Transform.". Top-level classes (Object/Array/String/
    // Number/int/uint/Boolean/Function/Class/XML/XMLList/Date/RegExp/Error and
    // the error family/Namespace) keep their short name, exactly as measured.
    const BUILTIN_FQN: Record<string, string> = {
      // top-level
      Object: 'Object', Array: 'Array', String: 'String', Number: 'Number',
      Boolean: 'Boolean', Function: 'Function', Class: 'Class', Date: 'Date',
      RegExp: 'RegExp', Error: 'Error', Namespace: 'Namespace', XML: 'XML', XMLList: 'XMLList',
      TypeError: 'TypeError', ArgumentError: 'ArgumentError', RangeError: 'RangeError',
      ReferenceError: 'ReferenceError', SecurityError: 'SecurityError', VerifyError: 'VerifyError',
      DefinitionError: 'DefinitionError', EvalError: 'EvalError', URIError: 'URIError',
      // flash.display
      Sprite: 'flash.display::Sprite', Shape: 'flash.display::Shape',
      MorphShape: 'flash.display::MorphShape', StaticText: 'flash.text::StaticText',
      MovieClip: 'flash.display::MovieClip', Bitmap: 'flash.display::Bitmap',
      BitmapData: 'flash.display::BitmapData', Loader: 'flash.display::Loader',
      LoaderInfo: 'flash.display::LoaderInfo', DisplayObject: 'flash.display::DisplayObject',
      DisplayObjectContainer: 'flash.display::DisplayObjectContainer',
      InteractiveObject: 'flash.display::InteractiveObject',
      SimpleButton: 'flash.display::SimpleButton', Stage: 'flash.display::Stage',
      Stage3D: 'flash.display::Stage3D', Scene: 'flash.display::Scene',
      FrameLabel: 'flash.display::FrameLabel', Graphics: 'flash.display::Graphics',
      GraphicsPath: 'flash.display::GraphicsPath', GraphicsSolidFill: 'flash.display::GraphicsSolidFill',
      GraphicsEndFill: 'flash.display::GraphicsEndFill',
      GraphicsPathCommand: 'flash.display::GraphicsPathCommand',
      Shader: 'flash.display::Shader', ShaderData: 'flash.display::ShaderData',
      ShaderJob: 'flash.display::ShaderJob', ShaderParameter: 'flash.display::ShaderParameter',
      ShaderPrecision: 'flash.display::ShaderPrecision', ShaderInput: 'flash.display::ShaderInput',
      NativeWindow: 'flash.display::NativeWindow',
      JPEGEncoderOptions: 'flash.display::JPEGEncoderOptions',
      PNGEncoderOptions: 'flash.display::PNGEncoderOptions',
      NativeWindowInitOptions: 'flash.display::NativeWindowInitOptions',
      Screen: 'flash.display::Screen', NativeMenu: 'flash.display::NativeMenu',
      // Measured on adl 51.4.1: getQualifiedClassName(Screen.mainScreen.mode) is
      // "flash.display::ScreenMode" (temp/g54-air/air-desktop.txt). Without this
      // entry the vtable's fqn slot fell back to the bare C name.
      ScreenMode: 'flash.display::ScreenMode',
      NativeMenuItem: 'flash.display::NativeMenuItem',
      NativeWindowDisplayState: 'flash.display::NativeWindowDisplayState',
      NativeWindowType: 'flash.display::NativeWindowType',
      NativeWindowSystemChrome: 'flash.display::NativeWindowSystemChrome',
      NativeWindowRenderMode: 'flash.display::NativeWindowRenderMode',
      BitmapDataChannel: 'flash.display::BitmapDataChannel',
      // flash.text
      TextField: 'flash.text::TextField', TextFormat: 'flash.text::TextFormat',
      TextLineMetrics: 'flash.text::TextLineMetrics', StyleSheet: 'flash.text::StyleSheet',
      Font: 'flash.text::Font',
      // flash.utils / flash.system / flash.filesystem / flash.desktop / flash.ui
      ByteArray: 'flash.utils::ByteArray', Dictionary: 'flash.utils::Dictionary',
      Timer: 'flash.utils::Timer', Proxy: 'flash.utils::Proxy',
      Capabilities: 'flash.system::Capabilities', System: 'flash.system::System',
      ApplicationDomain: 'flash.system::ApplicationDomain', IME: 'flash.system::IME',
      IMEConversionMode: 'flash.system::IMEConversionMode',
      Security: 'flash.system::Security', LoaderContext: 'flash.system::LoaderContext',
      File: 'flash.filesystem::File', FileStream: 'flash.filesystem::FileStream',
      FileMode: 'flash.filesystem::FileMode', FileReference: 'flash.net::FileReference',
    FileReferenceList: 'flash.net::FileReferenceList',
      StorageVolume: 'flash.filesystem::StorageVolume',
      StorageVolumeChangeEvent: 'flash.events::StorageVolumeChangeEvent',
      Clipboard: 'flash.desktop::Clipboard', NativeApplication: 'flash.desktop::NativeApplication',
      Mouse: 'flash.ui::Mouse', MouseCursor: 'flash.ui::MouseCursor', Keyboard: 'flash.ui::Keyboard',
      Multitouch: 'flash.ui::Multitouch', MultitouchInputMode: 'flash.ui::MultitouchInputMode',
      ContextMenu: 'flash.ui::ContextMenu', ContextMenuItem: 'flash.ui::ContextMenuItem',
      ContextMenuBuiltInItems: 'flash.ui::ContextMenuBuiltInItems',
      // flash.geom
      Transform: 'flash.geom::Transform', Matrix: 'flash.geom::Matrix', Matrix3D: 'flash.geom::Matrix3D',
      Point: 'flash.geom::Point', Rectangle: 'flash.geom::Rectangle',
      ColorTransform: 'flash.geom::ColorTransform', Vector3D: 'flash.geom::Vector3D',
      PerspectiveProjection: 'flash.geom::PerspectiveProjection',
      // flash.events
      Event: 'flash.events::Event', EventDispatcher: 'flash.events::EventDispatcher',
      MouseEvent: 'flash.events::MouseEvent', KeyboardEvent: 'flash.events::KeyboardEvent',
      TextEvent: 'flash.events::TextEvent', TimerEvent: 'flash.events::TimerEvent',
      IMEEvent: 'flash.events::IMEEvent',
      ProgressEvent: 'flash.events::ProgressEvent', ErrorEvent: 'flash.events::ErrorEvent',
      VsyncStateChangeAvailabilityEvent: 'flash.events::VsyncStateChangeAvailabilityEvent',
      IOErrorEvent: 'flash.events::IOErrorEvent', FocusEvent: 'flash.events::FocusEvent',
      NetStatusEvent: 'flash.events::NetStatusEvent', DataEvent: 'flash.events::DataEvent',
      HTTPStatusEvent: 'flash.events::HTTPStatusEvent', ContextMenuEvent: 'flash.events::ContextMenuEvent',
      TouchEvent: 'flash.events::TouchEvent', AsyncErrorEvent: 'flash.events::AsyncErrorEvent',
      ScreenMouseEvent: 'flash.events::ScreenMouseEvent',
      // Measured on adl 51.4.1: getQualifiedClassName(new SoftKeyboardEvent(...))
      // and of its clone() are both "flash.events::SoftKeyboardEvent".
      SoftKeyboardEvent: 'flash.events::SoftKeyboardEvent',
      OutputProgressEvent: 'flash.events::OutputProgressEvent',
      StatusEvent: 'flash.events::StatusEvent',
      // flash.external — the ANE bridge's AS3 face (a shell in this build).
      ExtensionContext: 'flash.external::ExtensionContext',
      // Shell classes (stage 136): registered with an `fqn` of their own, so this
      // short-name map only feeds getQualifiedClassName/describeType helpers.
      FileFilter: 'flash.net::FileFilter',
      FileListEvent: 'flash.events::FileListEvent',
      NativeWindowBoundsEvent: 'flash.events::NativeWindowBoundsEvent',
      NativeWindowDisplayStateEvent: 'flash.events::NativeWindowDisplayStateEvent',
      InvokeEvent: 'flash.events::InvokeEvent',
      LocationChangeEvent: 'flash.events::LocationChangeEvent',
      NativeDragEvent: 'flash.events::NativeDragEvent',
      SampleDataEvent: 'flash.events::SampleDataEvent',
      NativeProcessExitEvent: 'flash.events::NativeProcessExitEvent',
      NativeProcessStartupInfo: 'flash.desktop::NativeProcessStartupInfo',
      NativeProcess: 'flash.desktop::NativeProcess',
      StageWebView: 'flash.media::StageWebView',
      NativeMenuItem: 'flash.display::NativeMenuItem',
      NetworkInterface: 'flash.net::NetworkInterface',
      NetworkInfo: 'flash.net::NetworkInfo',
      InterfaceAddress: 'flash.net::InterfaceAddress',
      IPVersion: 'flash.net::IPVersion',
      LocalConnection: 'flash.net::LocalConnection',
      Microphone: 'flash.media::Microphone',
      ClipboardFormats: 'flash.desktop::ClipboardFormats',
      Clipboard: 'flash.desktop::Clipboard',
      NativeDragManager: 'flash.desktop::NativeDragManager',
      NativeDragOptions: 'flash.desktop::NativeDragOptions', NativeDragActions: 'flash.desktop::NativeDragActions',
      ServerSocketConnectEvent: 'flash.events::ServerSocketConnectEvent',
      SecurityErrorEvent: 'flash.events::SecurityErrorEvent',
      // flash.net / flash.media / flash.filters / flash.display3D
      URLRequest: 'flash.net::URLRequest', URLVariables: 'flash.net::URLVariables',
      URLLoader: 'flash.net::URLLoader', URLStream: 'flash.net::URLStream',
      URLRequestHeader: 'flash.net::URLRequestHeader', URLRequestMethod: 'flash.net::URLRequestMethod',
      URLRequestDefaults: 'flash.net::URLRequestDefaults', Socket: 'flash.net::Socket',
      XMLSocket: 'flash.net::XMLSocket', NetConnection: 'flash.net::NetConnection',
      NetStream: 'flash.net::NetStream', SharedObject: 'flash.net::SharedObject',
      URLLoaderDataFormat: 'flash.net::URLLoaderDataFormat', ServerSocket: 'flash.net::ServerSocket',
      SecureSocket: 'flash.net::SecureSocket',
      Sound: 'flash.media::Sound', SoundChannel: 'flash.media::SoundChannel',
      SoundTransform: 'flash.media::SoundTransform', SoundMixer: 'flash.media::SoundMixer',
      SoundLoaderContext: 'flash.media::SoundLoaderContext', Video: 'flash.media::Video',
      Camera: 'flash.media::Camera', ID3Info: 'flash.media::ID3Info',
      AudioPlaybackMode: 'flash.media::AudioPlaybackMode',
      BitmapFilter: 'flash.filters::BitmapFilter', BlurFilter: 'flash.filters::BlurFilter',
      GlowFilter: 'flash.filters::GlowFilter', DropShadowFilter: 'flash.filters::DropShadowFilter',
      BitmapFilterQuality: 'flash.filters::BitmapFilterQuality',
      Context3D: 'flash.display3D::Context3D', Program3D: 'flash.display3D::Program3D',
      IndexBuffer3D: 'flash.display3D::IndexBuffer3D', VertexBuffer3D: 'flash.display3D::VertexBuffer3D',
      Texture: 'flash.display3D.textures::Texture', TextureBase: 'flash.display3D.textures::TextureBase',
      CubeTexture: 'flash.display3D.textures::CubeTexture',
      RectangleTexture: 'flash.display3D.textures::RectangleTexture',
      VideoTexture: 'flash.display3D.textures::VideoTexture',
      ImageDecodingPolicy: 'flash.system::ImageDecodingPolicy',
    };
    for (const [n, info] of this.classMap) {
      if (info.packageName !== undefined || info.fqn !== undefined || info.reflectFqn !== undefined) continue;
      const f = BUILTIN_FQN[n];
      if (f !== undefined) info.reflectFqn = f;
    }
    // pass 1: register class shells. superclass/implements are deferred to pass 1.5
    // (after every class is registered) so wildcard imports can expand against the
    // full classMap and per-file import context resolves short-name clashes.
    for (const stmt of program.body) {
      setGenPos(stmt.line, stmt.col);
      if (stmt.kind === 'ClassDecl') {
        const cname = fqn(stmt.name, stmt.packageName);
        const info: ClassInfo = {
          fields: new Map(),
          methods: new Map(),
          staticFields: new Map(),
          staticMethods: new Map(),
          getters: new Map(),
          setters: new Map(),
          constructor: { params: [] },
          superClass: 'Object',
          isFinal: stmt.isFinal,
          isDynamic: stmt.isDynamic,
          implements: [],
          packageName: stmt.packageName,
          fqn: stmt.packageName ? `${stmt.packageName}::${stmt.name}` : stmt.name,
          fileId: stmt.fileId ?? undefined,
        };
        this.classMap.set(cname, info);
      }
    }
    // pass 1.5: resolve superclass + implements with per-file import context.
    for (const stmt of program.body) {
      setGenPos(stmt.line, stmt.col);
      if (stmt.kind === 'ClassDecl') {
        const cname = fqn(stmt.name, stmt.packageName);
        const info = this.classMap.get(cname)!;
        const importAlias = buildImportAlias(stmt.imports, this.classMap, stmt.packageName);
        info.importAlias = importAlias;
        if (stmt.superClass) {
          const st = resolveType(stmt.superClass, importAlias);
          // `resolveType` maps the type-only built-ins (Array/String/Number/...)
          // to non-class CTypes that carry NO `className`, so reading `.className`
          // blindly made `class X extends Array` report a superclass literally
          // named "undefined" — an error far from the real cause. Name the actual
          // limitation instead. AIR accepts `extends Array` (2 files in the
          // talkmed-meeting closure use it: com.hurlant.util.der.Sequence,
          // com.fiCharts.utils.graphic.StyleManager), so this remains a LOUD,
          // honest gap rather than a misleading one.
          if (st.kind === 'interface') {
            throw new CodegenError(`class '${cname}' cannot extend interface '${stmt.superClass}'`);
          }
          if (st.kind === 'array') {
            // `class X extends Array`: AIR's Array is a dynamic class backed by
            // the engine's array storage. There is no C struct to inherit, so the
            // subclass keeps its OWN vtable and gets a hidden `as_array* _arr`
            // slot (see ClassInfo.arrayBacked) that serves every Array operation.
            // `Object` is the C-visible superclass: the struct still begins with
            // the vtable pointer, so a subclass pointer stays layout-compatible.
            info.arrayBacked = true;
            info.superClass = 'Object';
          } else if (st.kind !== 'object') {
            throw new CodegenError(`unsupported superclass '${stmt.superClass}' of '${cname}': subclassing built-in types is not implemented`);
          } else {
            info.superClass = st.className;
          }
        }
        info.implements = stmt.implements.map((i) => {
          const t = resolveType(i, importAlias);
          return t.kind === 'interface' ? t.name : (t.kind === 'object' ? t.className : i);
        });
      }
    }
    // pass 1.6: a class extending a dynamic class is itself dynamic in AS3 (the
    // trait is inherited, not just declared), so propagate it along the super
    // chain to a fixpoint. This runs for built-ins too, which is what makes a
    // user subclass of `MovieClip` (a `dynamic class`) dynamic as AIR has it.
    // `arrayBacked` rides the same chain (`Set extends Sequence extends Array`).
    for (let changed = true; changed; ) {
      changed = false;
      for (const info of this.classMap.values()) {
        const sup = info.superClass ? this.classMap.get(info.superClass) : undefined;
        if (!info.isDynamic && sup?.isDynamic) {
          info.isDynamic = true;
          changed = true;
        }
        if (!info.arrayBacked && sup?.arrayBacked) {
          info.arrayBacked = true;
          changed = true;
        }
      }
    }
    // pass 1.7: same inheritance rule for the Proxy interceptor flag (a subclass
    // of a Proxy subclass is still a Proxy). The flag is also stamped onto the ten
    // flash_proxy-namespaced interceptor methods, so a subclass override of them is
    // kept out of the public member namespace exactly like Proxy's own (the parser
    // drops the `flash_proxy` qualifier, so the name is the only signal).
    for (let changed = true; changed; ) {
      changed = false;
      for (const info of this.classMap.values()) {
        if (info.isProxy) continue;
        if (this.classMap.get(info.superClass)?.isProxy) {
          info.isProxy = true;
          changed = true;
        }
      }
    }
    // pass 2: direct fields / constructor / methods.
    for (const stmt of program.body) {
      setGenPos(stmt.line, stmt.col);
      if (stmt.kind === 'ClassDecl') {
        const cname = fqn(stmt.name, stmt.packageName);
        const info = this.classMap.get(cname)!;
        for (const m of stmt.members) {
          // A semantic error inside a member signature/`[WasmExport]` belongs to
          // the member, not to the whole class.
          setGenPos(m.line ?? stmt.line, m.col ?? stmt.col);
          if (m.kind === 'Field') {
            // An `[Embed]` field has no source-level initializer; its value is the
            // generated asset class, injected as a Class-value reference (a bare
            // class name, which emit resolves to `&<cname>_cls`). This is the ONE
            // place a field's initializer is decided, so the static (`_cinit`) and
            // instance (constructor) paths both pick it up unchanged.
            const embedClass = this.embedFieldInits.get(SymbolTable.embedFieldKey(stmt.name, stmt.packageName, m.name));
            const init: Expr | null =
              embedClass !== undefined ? { kind: 'Var', name: embedClass } : m.init;
            // A class field with NO type annotation is `*` (dynamic) in AIR, NOT
            // `int`: `public var u;` defaults to null and accepts a String or a
            // Number, and `public var v = 5;` is still dynamic (measured on
            // adl 51.4.1, temp/qfix/gcadl/Untyped.as). AGENTS.md §2.4's `var x; ->
            // int` convention is for FUNCTION-scope declarations and does not
            // apply to class members, so only this field path maps null to `any`.
            const ftype: CType = m.type === null ? { kind: 'any' } : resolveType(m.type, info.importAlias);
            const f: FieldInfo = { name: m.name, type: ftype, init, visibility: m.visibility, owner: cname, isStatic: m.isStatic, isConst: m.isConst };
            checkTypeAnnotation(m.type, info.importAlias, this);
            // Only `static` makes a field class-level in AS3. A bare `const` is an
            // instance constant (each instance carries its own immutable value),
            // e.g. `private const _textures:Vector.<Texture>`.
            if (m.isStatic) info.staticFields.set(m.name, f);
            else info.fields.set(m.name, f);
          } else if (m.kind === 'Constructor') {
            for (const p of m.params) checkTypeAnnotation(p.type, info.importAlias, this);
            info.constructor = { params: m.params };
          }
        }
        for (const m of stmt.members) {
          setGenPos(m.line ?? stmt.line, m.col ?? stmt.col);
          if (m.kind === 'Method') {
            checkTypeAnnotation(m.returnType, info.importAlias, this);
            for (const p of m.params) checkTypeAnnotation(p.type, info.importAlias, this);
            const mi: MethodInfo = { returnType: resolveType(m.returnType, info.importAlias), params: m.params, owner: cname, visibility: m.visibility, isStatic: m.isStatic, isFinal: m.isFinal, isGetter: m.isGetter, isSetter: m.isSetter, metadata: m.metadata, ns: m.ns };
            // [WasmExport] on a method: only static methods lower to a `this`-free
            // C function callable from JS. Instance methods carry a leading
            // `void* _this` (plus GC-heap construction JS cannot perform) and
            // getters/setters have distinct signatures — all rejected at compile
            // time rather than silently mis-exported.
            const we = m.metadata.find((md) => md.name === 'WasmExport');
            if (we) {
              if (!m.isStatic) throw new CodegenError(`[WasmExport] cannot be applied to instance method '${cname}.${m.name}': only static methods (and top-level functions) are callable from JS`);
              if (m.isGetter || m.isSetter) throw new CodegenError(`[WasmExport] cannot be applied to getter/setter '${cname}.${m.name}'`);
              this.exportList.push({
                symbol: `${cname}_${m.name}_static`,
                alias: we.args[0] ?? null,
                returnType: resolveType(m.returnType, info.importAlias),
                params: m.params.map((p) => ({ name: p.name, type: resolveType(p.type, info.importAlias) })),
              });
            }
            if (m.isGetter && m.isStatic) (info.staticGetters ??= new Map()).set(m.name, mi);
            else if (m.isGetter) info.getters.set(m.name, mi);
            else if (m.isSetter && m.isStatic) (info.staticSetters ??= new Map()).set(m.name, mi);
            else if (m.isSetter) info.setters.set(m.name, mi);
            else if (m.isStatic) info.staticMethods.set(m.name, mi);
            else info.methods.set(m.name, mi);
          }
        }
      } else if (stmt.kind === 'FuncDecl') {
        // A file-level function lives in the DEFAULT package, so its alias is built
        // with no same-package seed -- only the imports of its own scope.
        const importAlias = buildImportAlias(stmt.imports, this.classMap, null);
        checkTypeAnnotation(stmt.returnType, importAlias, this);
        for (const p of stmt.params) checkTypeAnnotation(p.type, importAlias, this);
        this.funcMap.set(stmt.name, { returnType: resolveType(stmt.returnType, importAlias), params: stmt.params, metadata: stmt.metadata, importAlias });
        // [WasmExport] on a top-level function: it lowers to a same-named, `this`-free
        // C global, directly callable from JS.
        const we = stmt.metadata.find((md) => md.name === 'WasmExport');
        if (we) {
          this.exportList.push({
            symbol: stmt.name,
            alias: we.args[0] ?? null,
            returnType: resolveType(stmt.returnType, importAlias),
            params: stmt.params.map((p) => ({ name: p.name, type: resolveType(p.type, importAlias) })),
          });
        }
      }
    }
    // pass 2.1: validate interface-METHOD annotations. This deliberately cannot run in
    // pass 0: `hasClass` there sees only the built-ins (pass 1 registers user class
    // shells), so an interface method naming a user class was reported as
    // `unknown type 'X'` — measured on examples/air-starling-demo (IFilterHelper's
    // `getTexture(): Texture`). Interfaces are still registered in pass 0; only this
    // check is deferred until the full symbol table exists.
    for (const stmt of program.body) {
      if (stmt.kind !== 'InterfaceDecl') continue;
      setGenPos(stmt.line, stmt.col);
      const iface = this.interfaceMap.get(fqn(stmt.name, stmt.packageName));
      if (iface === undefined) continue;
      for (const m of stmt.methods) {
        checkTypeAnnotation(m.returnType, iface.importAlias, this);
        for (const p of m.params) checkTypeAnnotation(p.type, iface.importAlias, this);
      }
    }
    // pass 2.5: stamp the flash_proxy-namespaced interceptor methods. This must
    // run AFTER pass 2 has registered the user classes' members. Only a method
    // that actually carries the `flash_proxy` qualifier is an interceptor: on
    // adl 51.4.1 a PUBLIC-namespace `getProperty` on a Proxy subclass is an
    // ordinary method and dynamic access still hits the base Proxy's #2088.
    for (const info of this.classMap.values()) {
      if (!info.isProxy) continue;
      for (const [n, m] of info.methods) if (PROXY_NS_METHODS.has(n) && m.ns === 'flash_proxy') m.isProxyNs = true;
    }
    // pass 0.2: merge inherited interface methods (interface I extends A). An
    // interface inherits every method of its parents, so a class implementing I
    // must implement them too. Parents may be declared after the child, hence the
    // recursion with a memo; a cycle is a compile-time error.
    {
      const memo = new Set<string>();
      const merge = (iname: string, visiting: Set<string>): void => {
        if (memo.has(iname)) return;
        const info = this.interfaceMap.get(iname);
        if (!info || !info.extends || info.extends.length === 0) { memo.add(iname); return; }
        if (visiting.has(iname)) throw new CodegenError(`circular interface inheritance involving '${iname}'`);
        visiting.add(iname);
        for (const p of info.extends) {
          if (!this.interfaceMap.has(p)) throw new CodegenError(`unknown parent interface '${p}' of '${iname}'`);
          merge(p, visiting);
          const pInfo = this.interfaceMap.get(p)!;
          for (const [m, mi] of pInfo.methods) if (!info.methods.has(m)) info.methods.set(m, mi);
          for (const [m, mi] of pInfo.getters) if (!info.getters.has(m)) info.getters.set(m, mi);
          for (const [m, mi] of pInfo.setters) if (!info.setters.has(m)) info.setters.set(m, mi);
        }
        visiting.delete(iname);
        memo.add(iname);
      };
      for (const iname of [...this.interfaceMap.keys()]) merge(iname, new Set());
    }
    // pass 3: flatten inherited members into each subclass.
    for (const name of this.classMap.keys()) {
      this.expandInheritance(name);
    }
    // pass 4: verify each class implements every method of its interfaces.
    for (const [name, info] of this.classMap) {
      const cpos = this.classPos.get(name);
      setGenPos(cpos?.line, cpos?.col);
      for (const iname of info.implements) {
        const intf = this.interfaceMap.get(iname);
        if (!intf) throw new CodegenError(`unknown interface '${iname}'`);
        for (const [mname, im] of [...intf.methods, ...intf.getters, ...intf.setters]) {
          const impl = im.isGetter ? info.getters.get(mname) : im.isSetter ? info.setters.get(mname) : info.methods.get(mname);
          if (impl) continue;
          // AS3 requires an ACCESSOR to satisfy an interface accessor: a plain
          // `public var` does NOT (measured on adl 51.4.1 — mxmlc rejects
          // `class C implements I{get/set y} { public var y:Number; }`). But a
          // BUILT-IN property is an accessor pair in AIR even though our C model
          // stores it as a field, so inheriting e.g. `DisplayObject.y` DOES satisfy
          // it (measured: `class T extends Sprite implements I{get/set y}` compiles).
          // `isAccessor` marks exactly those built-in fields; fields are flattened
          // by expandInheritance, so an inherited one is found here too.
          const slot = info.fieldKeys?.get(mname);
          const f = slot !== undefined ? info.fields.get(slot) : undefined;
          if (!(f && f.isAccessor)) {
            throw new CodegenError(`class '${name}' does not implement method '${mname}' of interface '${iname}'`);
          }
        }
      }
    }
  }

  getClass(name: string): ClassInfo | undefined { return this.classMap.get(name); }
  getFunc(name: string): FuncInfo | undefined { return this.funcMap.get(name); }
  hasClass(name: string): boolean { return this.classMap.has(name); }
  hasInterface(name: string): boolean { return this.interfaceMap.has(name); }

  // Walk the superclass chain looking for a method/field/getter declared on the
  // class or any ancestor (AS3 dispatches through the vtable, so an inherited
  // method is still callable via `obj.method()` even when the receiver's static
  // class does not declare it — e.g. `tween.hasOwnProperty(name)` inherited from
  // Object). Returns the owning ClassInfo + the member, or undefined.
  findMethod(cls: string, name: string): { owner: string; m: MethodInfo } | undefined {
    let cur: string | null = cls;
    const seen = new Set<string>();
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur);
      const info = this.classMap.get(cur);
      if (info) {
        const m = info.methods.get(name);
        if (m) return { owner: cur, m };
        cur = info.superClass;
      } else break;
    }
    return undefined;
  }
  // Same super-chain walk for an instance getter. Needed when a class receiver
  // names an accessor as a method (`obj.prop()`): AIR reads the property and then
  // calls the resulting value, so codegen must find the (possibly inherited)
  // getter before concluding the method is undefined.
  findGetter(cls: string, name: string): { owner: string; g: MethodInfo } | undefined {
    let cur: string | null = cls;
    const seen = new Set<string>();
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur);
      const info = this.classMap.get(cur);
      if (info) {
        const g = info.getters.get(name);
        if (g) return { owner: cur, g };
        cur = info.superClass;
      } else break;
    }
    return undefined;
  }
  // Look up an instance field's storage slot by AS3 name in one class's flattened
  // map. The map is keyed by C slot name, so a name that shadows an inherited
  // field (which owns a mangled slot) is translated through `fieldKeys` first.
  fieldSlot(cls: string, name: string): FieldInfo | undefined {
    const info = this.classMap.get(cls);
    if (!info) return undefined;
    const key = info.fieldKeys?.get(name);
    if (key !== undefined) return info.fields.get(key);
    return info.fields.get(name);
  }

  findField(cls: string, name: string): { owner: string; f: FieldInfo } | undefined {
    let cur: string | null = cls;
    const seen = new Set<string>();
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur);
      const info = this.classMap.get(cur);
      if (info) {
        const f = this.fieldSlot(cur, name);
        if (f) return { owner: cur, f };
        cur = info.superClass;
      } else break;
    }
    return undefined;
  }

  // AS3 settles an instance-member reference by the NEAREST declaration in the
  // superclass chain, and a level's OWN declaration shadows EVERY inherited member
  // of that name whatever kind the inherited one has. The flattened maps cannot
  // express that on their own: `info.fields` is flattened and keyed by C slot (so a
  // subclass's own field of a colliding name wins through `fieldKeys`), but an
  // ANCESTOR's field is still what `fieldSlot()` returns -- and the read paths
  // consult fields before getters. away3d hits exactly that seam:
  // `away3d.containers.ObjectContainer3D` declares `get parent():ObjectContainer3D`
  // while our built-in `EventDispatcher` carries the display-list ancestor link in
  // a slot also named `parent` (AIR's EventDispatcher has no `parent` at all, so
  // the two never meet there). The inherited slot won, `parent` read NULL, and
  // Intermediate_MD5Animation died in updateMouseChildren with #1009.
  //
  // Answers "does the class (or any level between it and `fieldOwner`) declare
  // `name` itself as a GETTER or METHOD?" -- i.e. must an inherited field be
  // skipped when the name is READ? Walks level by level, so an accessor declared on
  // an intermediate class counts too. The field slot (and the method/getter maps)
  // are flattened, so an own accessor of a colliding name owns `owner === level`.
  //
  // SETTERS are deliberately NOT counted here, and this is the whole reason the
  // helper is read-specific: our built-in classes keep AIR's accessor PAIRS as
  // stored fields (`DisplayObject.x` is a field marked `isAccessor`), so a subclass
  // that overrides only the setter -- away3d's `View3D` does `override set x`, then
  // its setter body reads `x` -- has an own setter but no own getter to fall back
  // to. Counting it would make the read of `x` vanish (measured: `Codegen error at
  // 510:4: undefined variable 'x' in class away3d_containers_View3D`), whereas AIR
  // reads the inherited base getter. A nearer setter only governs WRITES, and the
  // write paths resolve setters ahead of the field on their own.
  shadowedForRead(cls: string, fieldOwner: string, name: string): boolean {
    let cur: string | null = cls;
    const seen = new Set<string>();
    while (cur !== null && cur !== fieldOwner && !seen.has(cur)) {
      seen.add(cur);
      const info = this.classMap.get(cur);
      if (!info) return false;
      const g = info.getters.get(name);
      if (g && g.owner === cur) return true;
      // A namespace-proxy stub is not a real trait (`isProxyNs`), so it must not
      // shadow an inherited field any more than it can serve a `obj.name` read.
      const m = info.methods.get(name);
      if (m && m.owner === cur && !m.isProxyNs) return true;
      cur = info.superClass;
    }
    return false;
  }

  // The C member name of a field slot: `cName` once flattening named it, else the
  // AS3 name itself (unshadowed fields are stored under their own name).
  static fieldCName(f: FieldInfo, fallback: string): string { return f.cName ?? fallback; }
  findGetter(cls: string, name: string): { owner: string; g: MethodInfo } | undefined {
    let cur: string | null = cls;
    const seen = new Set<string>();
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur);
      const info = this.classMap.get(cur);
      if (info) {
        const g = info.getters.get(name);
        if (g) return { owner: cur, g };
        cur = info.superClass;
      } else break;
    }
    return undefined;
  }

  // Same walk for the write side: an accessor pair declared on a superclass
  // (`Mesh.colorTransform`) must be found through the chain, exactly like reads
  // already are (`vtable->get_x` is flattened).
  findSetter(cls: string, name: string): { owner: string; s: MethodInfo } | undefined {
    let cur: string | null = cls;
    const seen = new Set<string>();
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur);
      const info = this.classMap.get(cur);
      if (info) {
        const s = info.setters.get(name);
        if (s) return { owner: cur, s };
        cur = info.superClass;
      } else break;
    }
    return undefined;
  }

  isSubclassOf(cls: string, base: string): boolean {
    let cur: string | null = cls;
    while (cur !== null) {
      if (cur === base) return true;
      cur = this.classMap.get(cur)?.superClass ?? null;
    }
    return false;
  }

  isAccessible(visibility: Visibility, owner: string, from: string | null): boolean {
    if (visibility === 'public') return true;
    if (from === null) return false; // top-level code has no class context
    if (visibility === 'private') return owner === from;
    if (visibility === 'internal') {
      // visible within the same package (both top-level => null package).
      const ownerInfo = this.classMap.get(owner);
      const fromInfo = this.classMap.get(from);
      const ownerPkg = ownerInfo?.packageName ?? null;
      const fromPkg = fromInfo?.packageName ?? null;
      // Same file (--air-app mode): a file's members see each other's internal
      // members even across a package-block boundary (Starling puts helper classes
      // like `AssetPostProcessor` after the `package { }` block of the same file).
      if (ownerInfo?.fileId && ownerInfo.fileId === fromInfo?.fileId) return true;
      // AS3 §5.1 places top-level definitions OUTSIDE any `package { ... }` block
      // (e.g. Starling's `class AssetPostProcessor` after the AssetManager package
      // block) into a per-file anonymous namespace visible only within that file.
      // We don't track file boundaries in single-file mode, so a null-package
      // owner's internal member is treated as visible everywhere: in practice these
      // are in-file helper classes whose sole consumer is the same file's
      // named-package class.
      if (ownerPkg === null) return true;
      return ownerPkg === fromPkg;
    }
    // protected: accessible within the declaring class or a subclass
    return this.isSubclassOf(from, owner);
  }

  private expandInheritance(name: string, visiting: Set<string> = new Set()): void {
    const info = this.classMap.get(name)!;
    const pos = this.classPos.get(name);
    setGenPos(pos?.line, pos?.col);
    if (info.superClass === null) {
      // Base class (Object): the vtable slot list is just its own members.
      info.vtableSlots = this.buildVtableSlots([], info.methods, info.getters, info.setters);
      return;
    }
    if (visiting.has(name)) throw new CodegenError(`circular inheritance involving '${name}'`);
    const superInfo = this.classMap.get(info.superClass);
    if (!superInfo) throw new CodegenError(`unknown superclass '${info.superClass}' of '${name}'`);
    if (superInfo.isFinal) throw new CodegenError(`cannot inherit from final class '${info.superClass}'`);
    // Capture own members BEFORE flattening: expandInheritance overwrites
    // info.methods/getters/setters with the flattened (super-first) maps below,
    // but the vtable slot merge needs only the OWN members so overrides replace
    // an inherited slot in place and new members append.
    const ownMethods = info.methods;
    const ownGetters = info.getters;
    const ownSetters = info.setters;
    visiting.add(name);
    this.expandInheritance(info.superClass, visiting);
    visiting.delete(name);
    const superInfo2 = this.classMap.get(info.superClass)!;
    // Flatten inherited members into this class's maps (super-first order; own
    // members override in place via Map.set preserving insertion position).
    //
    // Fields are the exception: their map is keyed by C SLOT name, and a field
    // whose name collides with an inherited field gets its own mangled slot
    // instead of overwriting the inherited entry. AS3 scopes a private member to
    // its declaring class, so `private var _mask` in a subclass and `_mask` in
    // its superclass are two distinct slots: methods of the base see the base's
    // (reached through a base-typed pointer, hence the inherited slot must keep
    // its name and offset in every subclass struct), while methods of the
    // subclass see their own. Collapsing both onto one C member silently aliased
    // them — a scene's own `_mask` became the stage mask of its DisplayObject
    // base and stencil-clipped every sibling drawn after it.
    const fields = new Map<string, FieldInfo>();
    for (const [k, v] of superInfo2.fields) fields.set(k, v);
    const fieldKeys = new Map<string, string>(superInfo2.fieldKeys ?? []);
    for (const [k, v] of info.fields) {
      // `f.owner === name` selects THIS class's own declarations: on a repeated
      // flatten of an already-flattened class (expandInheritance has no memo) the
      // iteration also sees inherited entries, which must not be re-processed.
      if (v.owner !== name) continue;
      const as3 = v.name ?? k;
      let slot = v.cName;
      if (slot === undefined) {
        slot = fieldKeys.has(as3) ? `${as3}__${name.replace(/[^A-Za-z0-9_]/g, '_')}` : as3;
        v.cName = slot;
      }
      fields.set(slot, v);
      fieldKeys.set(as3, slot);
    }
    info.fields = fields;
    info.fieldKeys = fieldKeys;

    const methods = new Map<string, MethodInfo>();
    for (const [m, v] of superInfo2.methods) methods.set(m, v);
    for (const [m, v] of ownMethods) {
      const overridden = methods.get(m);
      if (overridden && overridden.isFinal) {
        throw new CodegenError(`cannot override final method '${m}' of '${overridden.owner}'`);
      }
      methods.set(m, v);
    }
    info.methods = methods;

    const staticFields = new Map<string, FieldInfo>();
    for (const [f, v] of superInfo2.staticFields) staticFields.set(f, v);
    for (const [f, v] of info.staticFields) staticFields.set(f, v);
    info.staticFields = staticFields;

    const staticMethods = new Map<string, MethodInfo>();
    for (const [m, v] of superInfo2.staticMethods) staticMethods.set(m, v);
    for (const [m, v] of info.staticMethods) staticMethods.set(m, v);
    info.staticMethods = staticMethods;

    const getters = new Map<string, MethodInfo>();
    for (const [m, v] of superInfo2.getters) getters.set(m, v);
    for (const [m, v] of ownGetters) getters.set(m, v);
    info.getters = getters;

    const setters = new Map<string, MethodInfo>();
    for (const [m, v] of superInfo2.setters) setters.set(m, v);
    for (const [m, v] of ownSetters) setters.set(m, v);
    info.setters = setters;

    const staticGetters = new Map<string, MethodInfo>();
    for (const [m, v] of superInfo2.staticGetters ?? []) staticGetters.set(m, v);
    for (const [m, v] of info.staticGetters ?? []) staticGetters.set(m, v);
    info.staticGetters = staticGetters;

    const staticSetters = new Map<string, MethodInfo>();
    for (const [m, v] of superInfo2.staticSetters ?? []) staticSetters.set(m, v);
    for (const [m, v] of info.staticSetters ?? []) staticSetters.set(m, v);
    info.staticSetters = staticSetters;

    // interfaces are inherited: a subclass implements its superclass's interfaces too.
    info.implements = [...new Set([...superInfo2.implements, ...info.implements])];
    // ... and an interface's PARENTS are interfaces of the class as well
    // (`class C implements IChild` where `interface IChild extends IParent` means C
    // is also an IParent). Recorded transitively here so emitInterfaceVtables builds
    // a per-class vtable for every parent, which is what a runtime `x as IParent`
    // looks up through as_iface_lookup.
    {
      const seen = new Set<string>();
      const add = (n: string): void => {
        if (seen.has(n)) return;
        seen.add(n);
        for (const p of this.interfaceMap.get(n)?.extends ?? []) add(p);
      };
      for (const n of info.implements) add(n);
      info.implements = [...seen];
    }

    // Unified vtable slot list: start from the superclass's (already flattened)
    // slots so inherited members keep their byte offset, then merge own members
    // (override in place, append new) in the same kind order (method -> getter ->
    // setter). This guarantees prefix-stable vtable layout across the chain.
    info.vtableSlots = this.buildVtableSlots(superInfo2.vtableSlots ?? [], ownMethods, ownGetters, ownSetters);
  }

  // Build a prefix-stable vtable slot list: superclass slots first, then OWN
  // members merged in place (an own member with the same kind+name as an inherited
  // slot replaces it; anything new appends). ownMethods/getters/setters must be
  // the OWN (pre-flattening) member maps of the class being built.
  private buildVtableSlots(superSlots: VtableSlot[], ownMethods: Map<string, MethodInfo>, ownGetters: Map<string, MethodInfo>, ownSetters: Map<string, MethodInfo>): VtableSlot[] {
    const slots: VtableSlot[] = [...superSlots];
    const merge = (kind: VtableSlot['kind'], map: Map<string, MethodInfo>): void => {
      for (const [mname, m] of map) {
        const idx = slots.findIndex((s) => s.kind === kind && s.name === mname);
        if (idx >= 0) slots[idx] = { kind, name: mname, info: m };
        else slots.push({ kind, name: mname, info: m });
      }
    };
    merge('method', ownMethods);
    merge('getter', ownGetters);
    merge('setter', ownSetters);
    return slots;
  }
}
