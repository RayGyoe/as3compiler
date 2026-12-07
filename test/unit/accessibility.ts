// Unit checks: flash.accessibility (stage 473) -- Accessibility,
// AccessibilityProperties, AccessibilityImplementation, ISearchableText,
// ISimpleTextSelection, and the two hooks AIR declares on the display classes
// (DisplayObject.accessibilityProperties / InteractiveObject.accessibilityImplementation).
//
// Re-run alone with:
//   node --test --test-name-pattern='Accessibility/' test/unit/*.ts
//
// Why a unit group at all: examples/accessibility.as asserts the RUNTIME
// behaviour a run can observe. What must hold in the GENERATED C is invisible to
// a run -- that the base AccessibilityImplementation bodies are real (not
// as_shell_unsupported stubs), that both hook slots are tag-11 props rows the GC
// scans, that the hook write site carries a barrier, that the throwing
// Accessibility factory is the one the class object wires. The two NEGATIVE
// shapes cannot be asserted from an example at all, because a CodegenError is not
// a runtime failure: Accessibility is final, and a Shape has no
// accessibilityImplementation.
//
// Every id, message and default below was measured on adl 51.4.1
// (temp/accprobe/adl/Probe*.as). The published reference disagrees on three
// points -- it documents errno as int (it is uint), omits sendEvent entirely,
// and claims updateProperties() throws without an active screen reader (it does
// not) -- so the runtime is the oracle. See docs/zh-cn/accessibility.md.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '../../src/parser.ts';
import { generateC } from '../../src/codegen.ts';
import { registerGroup, root, dir, readNorm } from '../harness.ts';

const SRC = `
var p:AccessibilityProperties = new AccessibilityProperties();
var ai:AccessibilityImplementation = new AccessibilityImplementation();
var s:Sprite = new Sprite();
s.accessibilityProperties = p;
s.accessibilityImplementation = ai;
Accessibility.updateProperties();
Accessibility.sendEvent(s, 1, 2, true);
trace(Accessibility.active);
trace(ai.get_accName(0));
class Impl extends AccessibilityImplementation {
  public function get_accName(childID:uint):String { return "x"; }
}
var im:Impl = new Impl();
var asBase:AccessibilityImplementation = im;
trace(asBase.get_accName(0));
class AccSearch implements ISearchableText {
  public function get searchText():String { return "found"; }
}
var sr:AccSearch = new AccSearch();
trace(sr is ISearchableText);
`;

// The two shapes this stage had to change in the shared machinery: the honest
// Capabilities answer, and String-vs-null strict equality (see §6 below).
const EQ_SRC = `
var s:String = null;
var n:Number = 0;
var b:Boolean = Capabilities.hasAccessibility;
trace(s === null);
trace(s !== null);
trace(n === null);
trace(b);
`;

// AIR's twelve AccessibilityImplementation methods with the signature strings the
// reflection table carries (returnType;paramTypes), measured through describeType.
const IMPL_METHODS: ReadonlyArray<readonly [string, string]> = [
  ['get_accName', 'String;uint'],
  ['get_accValue', 'String;uint'],
  ['get_accRole', 'uint;uint'],
  ['get_accState', 'uint;uint'],
  ['get_accDefaultAction', 'String;uint'],
  ['get_accSelection', 'Array'],
  ['get_accFocus', 'uint'],
  ['getChildIDArray', 'Array'],
  ['isLabeledBy', 'Boolean;flash.geom::Rectangle'],
  ['accLocation', '*;uint'],
  ['accDoDefaultAction', 'void;uint'],
  ['accSelect', 'void;uint;uint'],
];

function checkAccessibility(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [accessibility] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [accessibility] ${label}`); }
  };
  // A CodegenError is a MISSING lowering (or the intended negative answer), not a
  // harness crash: record it as text so a group reports the reason instead of
  // dying whole.
  const gen = (src: string): string => {
    try { return generateC(parse(src)).c; }
    catch (e) { return '<<codegen error: ' + String(e) + '>>'; }
  };
  // The body of one emitted function, from its signature to the closing brace at
  // column 0. Pins read the GENERATED C, never src/emit.ts text: a comment
  // quoting the old form would pin the comment.
  const body = (c: string, sig: string): string =>
    c.match(new RegExp(sig.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\\s\\S]*?\\n\\}'))?.[0] ?? '';

  const c = gen(SRC);
  const eq = gen(EQ_SRC);
  const example = readNorm(join(dir, 'accessibility.as'));
  const unitIndex = readNorm(join(root, 'test', 'unit.ts'));
  const todo = readNorm(join(root, 'TODO.md'));

  // ---- 1. Accessibility: final, static-only, and honest about the bridge ------
  check('the Accessibility factory throws ArgumentError #2012 with AIR\'s message',
    c.includes('Accessibility* Accessibility_new(void) { as_throw(ArgumentError_new((char*)"Error #2012: Accessibility$ class cannot be instantiated.", 2012)); return NULL; }'));
  // `active` reports an ATTACHED client, which is the bridge's own state: it reads
  // sk_a11y_is_active() when a bridge is linked (ASC_USE_A11Y) and stays false when
  // none is, so a build without one never claims a screen reader is listening.
  const activeBody = body(c, 'bool Accessibility_get_active_static(void* _this) {');
  check('Accessibility.active reads the bridge when one is linked, and is false when none is',
    activeBody.includes('sk_a11y_is_active() != 0') &&
    activeBody.includes('#else') &&
    activeBody.includes('return false;'));
  // The published reference says updateProperties() throws IllegalOperationError
  // without an active screen reader; adl 51.4.1 does not, and neither do we --
  // with or without a bridge.
  const updateBody = body(c, 'void Accessibility_updateProperties_static(void) {');
  check('updateProperties() is accepted and never throws -- AIR does NOT throw without a screen reader',
    !updateBody.includes('as_throw') && updateBody.includes('sk_a11y_update_properties();'));
  check('sendEvent keeps AIR\'s four-parameter signature (three required + an optional Boolean)',
    c.includes('void Accessibility_sendEvent_static(DisplayObject* source, unsigned int eventType, unsigned int childID, bool nonStandard) {'));
  check('a null source is TypeError #2007 with AIR\'s message',
    c.includes('if (source == NULL) { as_throw(TypeError_new((char*)"Error #2007: Parameter source must be non-null.", 2007)); return; }'));
  check('sendEvent calls back into NO AccessibilityImplementation (measured: 0 callbacks)',
    !body(c, 'void Accessibility_sendEvent_static(DisplayObject* source, unsigned int eventType, unsigned int childID, bool nonStandard) {')
      .includes('AccessibilityImplementation'));
  check('the class object wires the THROWING factory, so `new (Accessibility as Class)()` is #2012 too',
    c.includes('static as_class Accessibility_cls = { &Accessibility_vt, (void*(*)(void))Accessibility_new, NULL, "flash.accessibility::Accessibility", 0, NULL, NULL, NULL };'));
  check('the class registry lists the accessibility FQN',
    c.includes('{ "flash.accessibility::Accessibility", &Accessibility_cls },'));
  check('Accessibility carries no instance members at all',
    c.includes('static Accessibility_vtable Accessibility_vt = { "Accessibility", &Object_vt, NULL, NULL, NULL, NULL, NULL, -1, "flash.accessibility::Accessibility"'));
  check('Accessibility cannot be subclassed (mxmlc: "Base class is final.")',
    gen('class Bad extends Accessibility { public function Bad() { } }\n')
      .includes("cannot inherit from final class 'Accessibility'"));

  // ---- 2. AccessibilityProperties: six public fields, "" / false defaults -----
  check('the three String fields are tag-3 props rows',
    c.includes('{ "name", 3, offsetof(AccessibilityProperties, name), NULL, NULL, 0, 0, 0 },')
    && c.includes('{ "description", 3, offsetof(AccessibilityProperties, description), NULL, NULL, 0, 0, 0 },')
    && c.includes('{ "shortcut", 3, offsetof(AccessibilityProperties, shortcut), NULL, NULL, 0, 0, 0 },'));
  check('the three Boolean fields are tag-2 props rows, spelled noAutoLabeling',
    c.includes('{ "silent", 2, offsetof(AccessibilityProperties, silent), NULL, NULL, 0, 0, 0 },')
    && c.includes('{ "forceSimple", 2, offsetof(AccessibilityProperties, forceSimple), NULL, NULL, 0, 0, 0 },')
    && c.includes('{ "noAutoLabeling", 2, offsetof(AccessibilityProperties, noAutoLabeling), NULL, NULL, 0, 0, 0 },'));
  check('the shell ctor installs AIR\'s three empty-string defaults (gc_alloc only zeroes)',
    body(c, 'static void AccessibilityProperties_ctor(AccessibilityProperties* o) {').includes('o->name = (char*)"";')
    && body(c, 'static void AccessibilityProperties_ctor(AccessibilityProperties* o) {').includes('o->description = (char*)"";')
    && body(c, 'static void AccessibilityProperties_ctor(AccessibilityProperties* o) {').includes('o->shortcut = (char*)"";'));
  check('no accessor pair is emitted -- AIR\'s describeType prints six <variable> nodes',
    c.includes('static AccessibilityProperties_vtable AccessibilityProperties_vt = { "AccessibilityProperties", &Object_vt, NULL, AccessibilityProperties_props, NULL, NULL, NULL, -1, "flash.accessibility::AccessibilityProperties"'));

  // ---- 3. AccessibilityImplementation: the twelve AIR base bodies -------------
  check('stub is a Boolean and errno a uint (the reference documents int)',
    c.includes('  bool stub;') && c.includes('  unsigned int _errno;'));
  check('errno is sanitised to _errno in C, and the props row keeps the AS3 name',
    c.includes('{ "errno", 5, offsetof(AccessibilityImplementation, _errno), NULL, NULL, 0, 0, 0 },'));
  check('all twelve methods are in the reflection table with their AIR signatures',
    IMPL_METHODS.every(([name, sig]) =>
      c.includes(`{ "${name}", AccessibilityImplementation_${name}__dyn, 0, "${sig}" },`)));
  check('the base bodies are REAL, not as_shell_unsupported stubs (AIR\'s base class is silent)',
    !c.includes('as_shell_unsupported((char*)"AccessibilityImplementation.'));
  check('the String / Array base getters answer null (not an empty Array)',
    body(c, 'static char* AccessibilityImplementation_get_accName(void* _this, unsigned int childID) {').includes('return NULL;')
    && body(c, 'static as_array* AccessibilityImplementation_get_accSelection(void* _this) {').includes('return NULL;')
    && body(c, 'static as_array* AccessibilityImplementation_getChildIDArray(void* _this) {').includes('return NULL;'));
  check('get_accFocus answers 0 and isLabeledBy answers false',
    body(c, 'static unsigned int AccessibilityImplementation_get_accFocus(void* _this) {').includes('return 0;')
    && body(c, 'static bool AccessibilityImplementation_isLabeledBy(void* _this, Rectangle* rect) {').includes('return false;'));
  check('accLocation answers a boxed null (its declared type is *)',
    body(c, 'static as_value AccessibilityImplementation_accLocation(void* _this, unsigned int childID) {').includes('return as_v_null();'));
  check('the two void base methods are no-ops',
    !body(c, 'static void AccessibilityImplementation_accDoDefaultAction(void* _this, unsigned int childID) {').includes('return')
    && !body(c, 'static void AccessibilityImplementation_accSelect(void* _this, unsigned int selectionFlag, unsigned int childID) {').includes('return'));
  check('get_accRole throws Error #2143 with AIR\'s exact text',
    c.includes('as_throw(Error_new((char*)"Error #2143: AccessibilityImplementation.get_accRole() must be overridden from its default.", 2143));'));
  check('get_accState throws Error #2144 with AIR\'s exact text',
    c.includes('as_throw(Error_new((char*)"Error #2144: AccessibilityImplementation.get_accState() must be overridden from its default.", 2144));'));
  check('an override lands in the subclass method table AND its own vtable slot',
    c.includes('{ "get_accName", Impl_get_accName__dyn, 0, "String;uint" },')
    && c.includes('static char* Impl_get_accName(void* _this, unsigned int childID) {')
    && c.includes('static Impl_vtable Impl_vt = { "Impl", &AccessibilityImplementation_vt,'));

  // ---- 4. the two hooks: declared where AIR declares them --------------------
  check('accessibilityProperties is a DisplayObject slot',
    c.includes('  AccessibilityProperties* accessibilityProperties;'));
  check('accessibilityImplementation is an InteractiveObject slot',
    c.includes('  AccessibilityImplementation* accessibilityImplementation;'));
  check('both hooks are tag-11 props rows carrying the accessibility vtable and FQN',
    c.includes('{ "accessibilityProperties", 11, offsetof(DisplayObject, accessibilityProperties), (void*)&AccessibilityProperties_vt, "flash.accessibility::AccessibilityProperties", 0, 1, 0 },')
    && c.includes('{ "accessibilityImplementation", 11, offsetof(InteractiveObject, accessibilityImplementation), (void*)&AccessibilityImplementation_vt, "flash.accessibility::AccessibilityImplementation", 0, 1, 0 },'));
  check('the hook write site carries a GC write barrier',
    (c.match(/[^\n]*accessibilityProperties\)[^\n]*gc_write_barrier[^\n]*/g) ?? []).length > 0);
  check('a Shape has NO accessibilityImplementation trait (typed access is an mxmlc error)',
    gen('var sh:Shape = new Shape();\nsh.accessibilityImplementation = null;\n')
      .includes("undefined field 'accessibilityImplementation' on class 'Shape'"));
  check('a Shape still HAS accessibilityProperties (AIR declares it on DisplayObject)',
    !gen('var sh:Shape = new Shape();\nsh.accessibilityProperties = null;\n').startsWith('<<codegen error'));

  // ---- 5. the two read-only interface contracts ------------------------------
  check('both interfaces are registered as class objects with their accessibility FQN',
    c.includes('static as_class ISearchableText_cls = { NULL, NULL, NULL, "flash.accessibility::ISearchableText", 0, NULL, "ISearchableText", NULL };')
    && c.includes('static as_class ISimpleTextSelection_cls = { NULL, NULL, NULL, "flash.accessibility::ISimpleTextSelection", 0, NULL, "ISimpleTextSelection", NULL };'));
  check('an implementer gets its own interface vtable',
    c.includes('static ISearchableText_vtable AccSearch_ISearchableText_vt;'));
  check('the interface registry maps the short name to the FQN',
    c.includes('{ "ISearchableText", "flash.accessibility::ISearchableText" },'));

  // ---- 6. the two shared-machinery changes this stage needed -----------------
  // AIR desktop answers TRUE for hasAccessibility because the runtime CAN talk to a
  // screen reader; `Accessibility.active` is what reports an ATTACHED one. It is no
  // longer a folded constant: the answer now depends on whether this build links a
  // bridge, so it is a helper that the ASC_USE_A11Y gate decides.
  check('Capabilities.hasAccessibility asks the bridge gate instead of folding a constant',
    eq.includes('as_cap_has_accessibility()'));
  check('the hasAccessibility helper is emitted and answers false when no bridge is linked',
    eq.includes('static bool as_cap_has_accessibility(void) {') &&
    eq.includes('#ifdef ASC_USE_A11Y'));
  check('String === null is a POINTER test (AIR: true for a null String)',
    eq.includes('as_str_from_bool((g_s == NULL))'));
  check('String !== null negates that same test',
    eq.includes('as_str_from_bool((!(g_s == NULL)))'));
  check('a primitive still folds: a Number is never null',
    eq.includes('as_str_from_bool(false))'));

  // ---- 7. wiring: example, docs, TODO ----------------------------------------
  check('the example asserts the measured defaults, the two throws and the #2007/#2012 gates',
    example.includes('"AccessibilityProperties.name defaults to \\"\\""')
    && example.includes('#2143:Error:Error #2143: AccessibilityImplementation.get_accRole() must be overridden from its default.')
    && example.includes('#2007:TypeError:Error #2007: Parameter source must be non-null.')
    && example.includes('#2012:ArgumentError:Error #2012: Accessibility$ class cannot be instantiated.'));
  check('the example keeps the honest no-bridge report instead of claiming a screen reader',
    example.includes('Capabilities.hasAccessibility === false')
    && example.includes('Accessibility.active === false'));
  check('the unit group is registered in the suite index',
    unitIndex.includes("import './unit/accessibility.ts';"));
  check('both language docs exist',
    existsSync(join(root, 'docs', 'zh-cn', 'accessibility.md'))
    && existsSync(join(root, 'docs', 'en', 'accessibility.md')));
  check('TODO records the stage and the accessibility package',
    todo.includes('阶段四百七十三') && todo.includes('flash.accessibility'));

  if (ok > 0) console.log(`[accessibility] ${ok} checks passed`);
  return bad;
}

registerGroup('unit: emit/Accessibility', checkAccessibility);
