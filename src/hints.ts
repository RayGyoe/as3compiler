// Error hints: turn a frequent compile diagnostic into one actionable next step.
//
// Hints are printed on a SEPARATE yellow stderr line (never appended to err.message):
// negative tests and downstream parsers match err.message verbatim.

const MEMBER_GAPS_SUFFIX = 'rerun with --member-gaps --dry to list all missing members at once';

// Ordered most specific / most frequent first; at most one hint is emitted per error.
const HINT_RULES: ReadonlyArray<{ test: (m: string) => boolean; hint: string }> = [
  {
    test: (m) => m.includes('cannot infer the main class'),
    hint: 'pass --main-class pkg.Main explicitly (default package: --main-class Main); automatic inference only looks for a single file literally named Main.as in the source roots.',
  },
  {
    test: (m) => m.includes("undefined function 'Function'")
      || (m.includes('implicit coercion') && m.includes('type Function')),
    hint: 'Function is a type, not a callable cast: write `value as Function` (for example `var f:Function = value as Function;`) instead of Function(value), or declare the slot `var f:Function = ...` only for a real function value.',
  },
  {
    test: (m) => /undefined Array method '(forEach|every|some|reduce)'/.test(m),
    hint: `Array has map/filter/includes/sortOn but NOT forEach/every/some/reduce — use an indexed for loop (or map/filter), or use Vector.<T> which has forEach/map/filter. ${MEMBER_GAPS_SUFFIX}`,
  },
  {
    // Covers `undefined method 'x' on class`, `undefined Array/String/Number/... method`,
    // `undefined static method`, `undefined static String method`, plus real property
    // spellings `undefined property '...' on superclass/interface` and `undefined field '...' on class`.
    test: (m) => /undefined (?:[A-Za-z]+ )*method '/.test(m) || /undefined (?:property|field) '/.test(m),
    hint: `check the receiver's declared type and member spelling (this member is not in the implemented subset for that type; Vector.<T> and Array differ, and some APIs are documented in docs/en/stubs.md and docs/en/as3-semantics.md). ${MEMBER_GAPS_SUFFIX}`,
  },
  {
    test: (m) => m.includes('too many arguments'),
    hint: 'asaotui factories have two signature groups: button/checkbox/menu/select/toast/textField take only (opts), whereas column/row/box/card/overlay take (opts, children). Put settings inside ONE opts object and children in the second array argument; if the error points at an outer column, check argument counts on inline child factories inside it.',
  },
  {
    test: (m) => m.includes('missing argument for parameter'),
    hint: 'pass the missing positional parameter (asaotui options live inside one opts object, and container children are the second array argument); scan call-arity gaps together with missing members using --member-gaps --dry.',
  },
  {
    test: (m) => m.includes('implicit coercion') && /type int\b/.test(m),
    hint: 'if this variable was declared with `var x;` (untyped local without `:type`), it defaults to `int` here — declare dynamic values as `var x:*;` (or `var x:String;` when the slot holds text).',
  },
  {
    test: (m) => m.includes("unexpected character '`'"),
    hint: "AS3 has no backtick template literals — build strings with `'...' + value + '...'` or str.replace().",
  },
  {
    test: (m) => m.includes("JSON.stringify expects exactly 1 argument"),
    hint: 'only JSON.stringify(value) is supported (no replacer or space arguments). Build the object/array first, then call JSON.stringify on it.',
  },
  {
    test: (m) => m.includes('ENOENT: no such file or directory') && m.includes('.as'),
    hint: 'plain builds compile exactly the listed .as files — list every source file on the command line (`as-aot a.as b.as`), or use `--air-app app.xml --as-class-path <dir>` (which is rejected without --air-app).',
  },
  {
    test: (m) => /undefined function '/.test(m),
    hint: `package-level functions need an explicit \`import package.functionName;\` in AS3 — check imports; ${MEMBER_GAPS_SUFFIX}`,
  },
];

export function hintForError(msg: string): string {
  for (const r of HINT_RULES) {
    if (r.test(msg)) return r.hint;
  }
  return '';
}
