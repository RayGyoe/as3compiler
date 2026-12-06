// accessibility.as -- flash.accessibility (stage 473): Accessibility,
// AccessibilityProperties, AccessibilityImplementation, ISearchableText,
// ISimpleTextSelection, and the two hooks AIR declares on the display classes
// (DisplayObject.accessibilityProperties, InteractiveObject.accessibilityImplementation).
//
// Every expectation below was measured on adl 51.4.1 (temp/accprobe/adl/Probe*.as,
// docs/zh-cn/accessibility.md). The published reference is INCOMPLETE for this
// package -- it omits Accessibility.sendEvent, documents errno as int (it is
// uint), and claims updateProperties() throws without an active screen reader
// (it does not) -- so the runtime is the oracle.
//
// What this build does NOT do: there is no platform accessibility bridge (Windows
// UIA / macOS NSAccessibility are open items), so Accessibility.active is false,
// neither static method calls back into any AccessibilityImplementation (exactly
// what AIR does with no screen reader attached), and Capabilities.hasAccessibility
// answers false instead of AIR's true -- the honest report, since a caller must
// not expect callbacks that never come.

function check(cond:Boolean, msg:String):void { if (!cond) throw new Error("FAIL: " + msg); }

// ---------------------------------------------------------------- properties
var p:AccessibilityProperties = new AccessibilityProperties();
check(p.name === "", "AccessibilityProperties.name defaults to \"\"");
check(p.description === "", "AccessibilityProperties.description defaults to \"\"");
check(p.shortcut === "", "AccessibilityProperties.shortcut defaults to \"\"");
check(p.silent === false && p.forceSimple === false && p.noAutoLabeling === false,
      "the three AccessibilityProperties Booleans default to false");
p.name = "n1"; p.description = "d1"; p.shortcut = "s1";
p.silent = true; p.forceSimple = true; p.noAutoLabeling = true;
check(p.name === "n1" && p.description === "d1" && p.shortcut === "s1", "String fields round-trip");
check(p.silent && p.forceSimple && p.noAutoLabeling, "Boolean fields round-trip");
// A null String is accepted and reads back as null (not "").
p.name = null;
check(p.name === null, "AccessibilityProperties.name accepts null and reads back null");

class PropsSub extends AccessibilityProperties {
  public var extra:String = "x";
}
var ps:PropsSub = new PropsSub();
ps.name = "sub";
check(ps.name === "sub" && ps.extra === "x", "AccessibilityProperties is subclassable");

// --------------------------------------------------------------- DO hooks
var s:Sprite = new Sprite();
check(s.accessibilityProperties === null, "Sprite.accessibilityProperties defaults to null");
check(s.accessibilityImplementation === null, "Sprite.accessibilityImplementation defaults to null");
var p2:AccessibilityProperties = new AccessibilityProperties();
s.accessibilityProperties = p2;
check(s.accessibilityProperties === p2, "accessibilityProperties keeps the instance by identity");
s.accessibilityImplementation = null;
check(s.accessibilityImplementation === null, "accessibilityImplementation accepts null");
// A subclass instance is assignable (AIR keeps the declared type).
s.accessibilityProperties = ps;
check(s.accessibilityProperties === ps, "accessibilityProperties accepts a subclass instance");

// AIR declares accessibilityProperties on DisplayObject and
// accessibilityImplementation on InteractiveObject ONLY -- a Shape has the first
// and must NOT have the second.
var sh:Shape = new Shape();
sh.accessibilityProperties = p2;
check(sh.accessibilityProperties === p2, "Shape (a plain DisplayObject) has accessibilityProperties");
var shapeDynRead:String = "";
try { shapeDynRead = "read:" + sh["accessibilityImplementation"]; }
catch (e:Error) { shapeDynRead = "#" + e.errorID + ":" + e.name; }
check(shapeDynRead === "#1069:ReferenceError",
      "Shape has no accessibilityImplementation: dynamic read is #1069 (got " + shapeDynRead + ")");
var shapeDynWrite:String = "";
try { sh["accessibilityImplementation"] = null; shapeDynWrite = "wrote"; }
catch (e2:Error) { shapeDynWrite = "#" + e2.errorID + ":" + e2.name; }
check(shapeDynWrite === "#1056:ReferenceError",
      "Shape has no accessibilityImplementation: dynamic write is #1056 (got " + shapeDynWrite + ")");

// Coercion at the hook: a wrong-typed dynamic write is #1034 naming the TARGET class.
var coerce:String = "";
try { s["accessibilityProperties"] = 5; coerce = "wrote"; }
catch (e3:Error) { coerce = "#" + e3.errorID + ":" + e3.name + ":" + e3.message; }
check(coerce === "#1034:TypeError:Error #1034: Type Coercion failed: cannot convert 5 to flash.accessibility.AccessibilityProperties.",
      "wrong-typed accessibilityProperties write is #1034 (got " + coerce + ")");
var coerce2:String = "";
try { s["accessibilityImplementation"] = 5; coerce2 = "wrote"; }
catch (e4:Error) { coerce2 = "#" + e4.errorID + ":" + e4.name + ":" + e4.message; }
check(coerce2 === "#1034:TypeError:Error #1034: Type Coercion failed: cannot convert 5 to flash.accessibility.AccessibilityImplementation.",
      "wrong-typed accessibilityImplementation write is #1034 (got " + coerce2 + ")");

// The hook slots are GC-scanned props: an object reachable ONLY through them
// survives a collection, and the write site carries a gc_write_barrier (pinned in
// test/unit/accessibility.ts).
var keep:Sprite = new Sprite();
var only:AccessibilityProperties = new AccessibilityProperties();
only.name = "gc-survivor";
keep.accessibilityProperties = only;
only = null;
System.gc();
check(keep.accessibilityProperties.name === "gc-survivor",
      "an AccessibilityProperties reachable only through the hook survives System.gc()");
check(getQualifiedClassName(keep.accessibilityProperties) === "flash.accessibility::AccessibilityProperties",
      "getQualifiedClassName reports the accessibility FQN");

// ------------------------------------------------- AccessibilityImplementation
var ai:AccessibilityImplementation = new AccessibilityImplementation();
check(ai.stub === false, "AccessibilityImplementation.stub defaults to false");
check(ai.errno === 0, "AccessibilityImplementation.errno defaults to 0");
// Ten base answers: null / 0 / false / no-op. Note the two Arrays answer null,
// NOT an empty Array.
check(ai.get_accName(0) === null, "base get_accName answers null");
check(ai.get_accValue(0) === null, "base get_accValue answers null");
check(ai.get_accDefaultAction(0) === null, "base get_accDefaultAction answers null");
check(ai.get_accSelection() === null, "base get_accSelection answers null (not [])");
check(ai.getChildIDArray() === null, "base getChildIDArray answers null (not [])");
check(ai.accLocation(0) === null, "base accLocation answers null");
check(ai.get_accFocus() === 0, "base get_accFocus answers 0");
check(ai.isLabeledBy(null) === false, "base isLabeledBy answers false");
ai.accDoDefaultAction(0);
ai.accSelect(1, 0);
// No argument is validated: a negative / huge childID answers the same default.
check(ai.get_accName(4294967295) === null, "base get_accName does not validate childID");
// The two mandatory overrides throw, with AIR's exact ids, class and text.
var role:String = "";
try { ai.get_accRole(0); role = "no throw"; }
catch (e5:Error) { role = "#" + e5.errorID + ":" + e5.name + ":" + e5.message; }
check(role === "#2143:Error:Error #2143: AccessibilityImplementation.get_accRole() must be overridden from its default.",
      "base get_accRole throws #2143 (got " + role + ")");
var state:String = "";
try { ai.get_accState(0); state = "no throw"; }
catch (e6:Error) { state = "#" + e6.errorID + ":" + e6.name + ":" + e6.message; }
check(state === "#2144:Error:Error #2144: AccessibilityImplementation.get_accState() must be overridden from its default.",
      "base get_accState throws #2144 (got " + state + ")");
// stub = true does not change either throw, and a caught #2143 leaves errno at 0.
ai.stub = true;
var roleStub:String = "";
try { ai.get_accRole(0); roleStub = "no throw"; }
catch (e7:Error) { roleStub = "#" + e7.errorID; }
check(roleStub === "#2143", "stub = true does not change the #2143 throw");
check(ai.errno === 0, "a caught #2143 leaves errno at 0");
ai.stub = false;
// errno is a uint (the reference says int): -1 wraps, 2^32 wraps to 0.
ai.errno = -1;
check(ai.errno === 4294967295, "errno is a uint: -1 reads back 4294967295");
ai.errno = 4294967296;
check(ai.errno === 0, "errno is a uint: 4294967296 reads back 0");

class Impl extends AccessibilityImplementation {
  public function get_accName(childID:uint):String { return "impl-name"; }
  public function get_accValue(childID:uint):String { return "impl-value"; }
  public function get_accRole(childID:uint):uint { return 42; }
  public function get_accState(childID:uint):uint { return 7; }
  public function get_accDefaultAction(childID:uint):String { return "impl-act"; }
  public function get_accSelection():Array { return [1, 2]; }
  public function get_accFocus():uint { return 3; }
  public function getChildIDArray():Array { return [4]; }
  public function isLabeledBy(rect:Rectangle):Boolean { return true; }
  public function accLocation(childID:uint):* { return null; }
  public function accDoDefaultAction(childID:uint):void { }
  public function accSelect(selectionFlag:uint, childID:uint):void { }
  public function superName():String { return super.get_accName(0); }
  public function superRole():uint { return super.get_accRole(0); }
}
var im:Impl = new Impl();
var asBase:AccessibilityImplementation = im;
check(asBase.get_accName(0) === "impl-name" && asBase.get_accValue(0) === "impl-value",
      "an override dispatches virtually through the base type");
check(asBase.get_accRole(0) === 42 && asBase.get_accState(0) === 7 && asBase.get_accFocus() === 3,
      "the overridden role / state / focus dispatch virtually");
check(asBase.get_accDefaultAction(0) === "impl-act" && asBase.get_accSelection().length === 2
      && asBase.getChildIDArray().length === 1 && asBase.isLabeledBy(null) === true
      && asBase.accLocation(0) === null,
      "every remaining override dispatches virtually");
check(im.superName() === null, "super.get_accName reaches the base body");
var superRole:String = "";
try { im.superRole(); superRole = "no throw"; }
catch (e8:Error) { superRole = "#" + e8.errorID; }
check(superRole === "#2143", "super.get_accRole rethrows the base #2143");

// Both classes are SEALED: an unknown dynamic write is #1056 and an unknown read
// #1069, each naming the accessibility class.
var seal:String = "";
try { p["zzz"] = 1; seal = "wrote"; }
catch (e9:Error) { seal = "#" + e9.errorID + ":" + e9.message; }
check(seal === "#1056:Error #1056: Cannot create property zzz on flash.accessibility.AccessibilityProperties.",
      "AccessibilityProperties is sealed: #1056 (got " + seal + ")");
var seal2:String = "";
try { seal2 = "read:" + ai["zzz"]; }
catch (e10:Error) { seal2 = "#" + e10.errorID + ":" + e10.message; }
check(seal2 === "#1069:Error #1069: Property zzz not found on flash.accessibility.AccessibilityImplementation and there is no default value.",
      "AccessibilityImplementation is sealed: #1069 (got " + seal2 + ")");
// A DECLARED field is dynamically readable / writable and coerced to its type.
p["name"] = 5;
check(p.name === "5", "a dynamic write coerces a Number into the String field");
p["silent"] = "x";
check(p.silent === true, "a dynamic write coerces a non-empty String into true");
p["silent"] = "";
check(p.silent === false, "a dynamic write coerces an empty String into false");
check(p["name"] === "5", "a declared field is dynamically readable");

// ------------------------------------------------------- Accessibility statics
check(Accessibility.active === false, "Accessibility.active is false with no screen reader");
Accessibility.updateProperties();
Accessibility.sendEvent(s, 0, 0);
Accessibility.sendEvent(s, 1, 2, true);
s.accessibilityImplementation = asBase;
Accessibility.updateProperties();
Accessibility.sendEvent(sh, 4294967295, 4294967295, false);
var nullSrc:String = "";
try { Accessibility.sendEvent(null, 0, 0); nullSrc = "no throw"; }
catch (e11:Error) { nullSrc = "#" + e11.errorID + ":" + e11.name + ":" + e11.message; }
check(nullSrc === "#2007:TypeError:Error #2007: Parameter source must be non-null.",
      "sendEvent(null, ...) is #2007 (got " + nullSrc + ")");
// `new Accessibility()` COMPILES and throws ArgumentError #2012 at run time.
var ctor:String = "";
try { var acc:Accessibility = new Accessibility(); ctor = "no throw"; }
catch (e12:Error) { ctor = "#" + e12.errorID + ":" + e12.name + ":" + e12.message; }
check(ctor === "#2012:ArgumentError:Error #2012: Accessibility$ class cannot be instantiated.",
      "new Accessibility() is #2012 (got " + ctor + ")");

// ------------------------------------------------------------------ interfaces
class AccSearch implements ISearchableText {
  public function get searchText():String { return "found"; }
}
class AccSel implements ISimpleTextSelection {
  public function get selectionActiveIndex():int { return 5; }
  public function get selectionAnchorIndex():int { return 6; }
}
var sr:AccSearch = new AccSearch();
var isr:ISearchableText = sr;
check(sr is ISearchableText, "a class implementing ISearchableText passes `is`");
check(isr.searchText === "found", "searchText reads through an interface-typed reference");
var sl:AccSel = new AccSel();
var isl:ISimpleTextSelection = sl;
check(sl is ISimpleTextSelection, "a class implementing ISimpleTextSelection passes `is`");
check(isl.selectionActiveIndex === 5 && isl.selectionAnchorIndex === 6,
      "the two selection indices read through an interface-typed reference");
check(!(sr is ISimpleTextSelection) && !(sl is ISearchableText),
      "the two interfaces are distinct");
// A read-only interface accessor: the dynamic write is #1074 naming the RECEIVER.
var roWrite:String = "";
try { sr["searchText"] = "x"; roWrite = "wrote"; }
catch (e13:Error) { roWrite = "#" + e13.errorID + ":" + e13.name + ":" + e13.message; }
check(roWrite === "#1074:ReferenceError:Error #1074: Illegal write to read-only property searchText on AccSearch.",
      "a dynamic write to a read-only interface accessor is #1074 (got " + roWrite + ")");

// ----------------------------------------------------------------- reflection
var dtProps:String = "" + describeType(AccessibilityProperties);
check(dtProps.indexOf("flash.accessibility::AccessibilityProperties") >= 0, "describeType names AccessibilityProperties");
check(dtProps.indexOf("<variable name=\"noAutoLabeling\" type=\"Boolean\"/>") >= 0,
      "describeType lists noAutoLabeling (AIR's spelling) as a variable");
var dtImpl:String = "" + describeType(AccessibilityImplementation);
check(dtImpl.indexOf("<variable name=\"errno\" type=\"uint\"/>") >= 0,
      "describeType reports errno as uint, which is what AIR prints");
check(dtImpl.indexOf("<method name=\"get_accRole\" declaredBy=\"flash.accessibility::AccessibilityImplementation\" returnType=\"uint\">") >= 0,
      "describeType lists get_accRole with its declaredBy and returnType");
var dtAcc:String = "" + describeType(Accessibility);
check(dtAcc.indexOf("<factory type=\"flash.accessibility::Accessibility\"/>") >= 0,
      "describeType(Accessibility) reports the empty factory (no instance members)");

// --------------------------------------------------------------- Capabilities
// AIR desktop answers true here; this build has no platform bridge, so it reports
// false rather than promising screen-reader callbacks (AGENTS.md §1.5).
check(Capabilities.hasAccessibility === false,
      "Capabilities.hasAccessibility is false: no platform accessibility bridge in this build");

trace("accessibility ok");
