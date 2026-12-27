// Default parameter values are resolved in the DECLARING scope, not the caller's.
//
// Reference: mxmlc + adl 51.4.1 (temp/refdefault/probe.cjs, cases c1-c20). AIR
// accepts only a compile-time constant there and reads it in the declaring class's
// scope:
//   own static const (c1)             -> 5
//   const arithmetic K * 2 + 1 (c2)   -> 7
//   own static String const (c3)      -> "hi"
//   Math.PI (c4)                      -> 3.141592653589793
//   another class's static const (c5) -> 21
//   file-level (internal) const (c10) -> 11
//   int.MAX_VALUE (c13)               -> 2147483647
//   instance const (c14)              -> 14
//   static const built from + (c15)   -> "ab"
//   null (c16)                        -> null
//   uint const (c17)                  -> 17
//   caller has a LOCAL of that name   -> the callee's const (c18), not 999
//   caller class has a const of it    -> the callee's const (c19), not 555
//   dynamic call through Function     -> the callee's const (c20)
// Instance fields, getters, method calls and `this.v` are REJECTED by mxmlc
// ("参数初始值设定项未知或者不是一个编译时变量") and now raise a CodegenError here
// too instead of emitting the caller's receiver.
//
// Before the fix the default expression was emitted in the CALLER's context:
// `DynMesh(..., shape:int = SHAPE_BOX)` failed with "undefined variable
// 'SHAPE_BOX' in class city_Crowd", and a caller-local `K` silently produced the
// caller's value (777) where AIR yields the callee's const.
function check(cond:Boolean, msg:String):void { if (!cond) throw new Error("FAIL: " + msg); }

const TOP:int = 11;

class Holder {
  public static const HK:int = 21;
}

class Callee {
  private static const K:int = 5;
  private static const T:String = "hi";
  private static const A:String = "a";
  private static const B:String = A + "b";
  public static const OBJ:Object = null;
  public static const U:uint = 17;
  private const IK:int = 14;
  public function f(x:int = K):int { return x; }
  public function g(x:int = K * 2 + 1):int { return x; }
  public function s(x:String = T):String { return x; }
  public function pi(x:Number = Math.PI):Number { return x; }
  public function h(x:int = Holder.HK):int { return x; }
  public function t(x:int = TOP):int { return x; }
  public function mx(x:int = int.MAX_VALUE):int { return x; }
  public function ic(x:int = IK):int { return x; }
  public function ab(x:String = B):String { return x; }
  public function ob(x:Object = OBJ):Object { return x; }
  public function u(x:uint = U):uint { return x; }
  public static function st(x:int = K):int { return x; }
}

// A caller class whose OWN static const shadows the callee's name: AIR still
// yields the callee's const (c19: 190, not 555).
class Caller {
  private static const K:int = 555;
  public static function run():void {
    var c:Callee = new Callee();
    var K:int = 999;
    check(c.f() == 5, "a caller-local K must not win, got " + c.f());
    check(c.g() == 11, "const arithmetic in the declaring scope (5*2+1), got " + c.g());
    check(c.s() == "hi", "String const default, got " + c.s());
    check(c.pi() == 3.141592653589793, "Math.PI default, got " + c.pi());
    check(c.h() == 21, "another class's static const, got " + c.h());
    check(c.t() == 11, "file-level const default, got " + c.t());
    check(c.mx() == 2147483647, "int.MAX_VALUE default, got " + c.mx());
    check(c.ic() == 14, "instance const folds to its initializer, got " + c.ic());
    check(c.ab() == "ab", "static const built from +, got " + c.ab());
    check(c.ob() == null, "null Object default, got " + c.ob());
    check(c.u() == 17, "uint const default, got " + c.u());
    check(Callee.st() == 5, "static method default, got " + Callee.st());
    // An explicit argument still wins over the default.
    check(c.f(42) == 42, "an explicit argument overrides the default, got " + c.f(42));
  }
}

// Constructor defaults: the implicit and the explicit super() path both resolve
// the BASE class's static const, and `new Opt()` resolves its own.
class Base {
  protected static const BD:int = 6;
  public var x:int;
  public function Base(v:int = BD) { this.x = v; }
}
class Sub extends Base {
  public function Sub() { super(); }
}
class Sub2 extends Base {
  public function Sub2() { super(); }
}
// No declared constructor: the IMPLICIT super() path fills the base default.
class Sub3 extends Base {
}
class Opt {
  private static const D:int = 4;
  public var v:int;
  public function Opt(v:int = D) { this.v = v; }
}

// A free function's default resolves in module scope: the file-level const is
// visible there.
function topFn(x:int = TOP):int { return x; }

function main():void {
  Caller.run();
  // Calls from module scope (no class context at all).
  var c:Callee = new Callee();
  check(c.f() == 5, "module-scope caller gets the callee's const, got " + c.f());
  check(c.g() == 11, "module-scope caller: arithmetic default, got " + c.g());
  check(c.t() == 11, "module-scope caller: file-level const, got " + c.t());
  check(topFn() == 11, "free function default reads the file-level const, got " + topFn());
  // Dynamic call through a `*` receiver: the method-reflection thunk carries the
  // CALLEE's default (c20).
  var anyC:* = new Callee();
  check(anyC.f() == 5, "dynamic call applies the callee's const default, got " + anyC.f());
  check(anyC.ic() == 14, "dynamic call folds the instance const default, got " + anyC.ic());
  // Function value: the bound-method thunk carries the same default.
  var fn:Function = c.f;
  check(fn() == 5, "bound-method thunk applies the callee's const default, got " + fn());
  var fn2:Function = Callee.st;
  check(fn2() == 5, "static-method thunk applies the callee's const default, got " + fn2());
  // Constructors.
  check(new Opt().v == 4, "constructor default reads its own static const, got " + new Opt().v);
  check(new Opt(9).v == 9, "an explicit constructor argument overrides the default, got " + new Opt(9).v);
  check(new Sub().x == 6, "explicit super() fills the base class's const default, got " + new Sub().x);
  check(new Sub2().x == 6, "super() default again (second subclass), got " + new Sub2().x);
  check(new Sub3().x == 6, "implicit super() fills the base class's const default, got " + new Sub3().x);
  trace("default-arg-scope: ok");
}

main();
