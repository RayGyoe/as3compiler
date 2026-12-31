// Subset truth probe: read-only, in-memory checks of what THIS checkout accepts.
// Usage:
//   node scripts/probe-subset.ts           print measured table; exit 1 on drift
//   node scripts/probe-subset.ts --check   concise assertion run; exit 1 on drift
// Never writes files and never invokes a C compiler. Re-run after touching
// language/standard-library support and sync skills/as3-aot/references/api-subset.md.

import { lex } from '../src/lexer.ts';
import { parse } from '../src/parser.ts';
import { generateC } from '../src/codegen.ts';

interface Probe {
  id: string;
  label: string;
  src: string;
  expectOk: boolean;
  // Optional substring expected in the error message when expectOk is false.
  expectErrorPart?: string;
}

const PROBES: Probe[] = [
  { id: 'optional-chaining', label: '`a?.b` optional chaining', src: 'var o:Object = {a: 1}; var x:* = o?.a;', expectOk: false },
  { id: 'nullish-coalescing', label: '`a ?? b` nullish coalescing', src: 'var a:* = null; var b:* = a ?? 5;', expectOk: true },
  { id: 'for-each', label: '`for each (var v:* in arr)`', src: 'var a:Array = [1,2]; for each (var v:int in a) { trace(v); }', expectOk: true },
  { id: 'for-in', label: '`for (var k:String in obj)`', src: 'var o:Object = {a:1}; for (var k:String in o) { trace(k); }', expectOk: true },
  { id: 'namespace', label: '`namespace ns1` + qualified member', src: 'namespace ns1; class Foo { ns1 function bar():int { return 1; } }', expectOk: true },
  { id: 'dynamic-class', label: '`dynamic class` expando property', src: 'dynamic class D {} var d:D = new D(); d.foo = 42; trace(d.foo);', expectOk: true },
  { id: 'enum', label: '`enum Color { ... }`', src: 'enum Color { RED, GREEN }', expectOk: false },
  { id: 'backtick-template', label: 'Backtick template string `` `hi` ``', src: 'var s:String = `hi`;', expectOk: false },
  { id: 'array-map', label: '`Array.map`', src: 'var a:Array = [1,2]; var b:Array = a.map(function(x:int, i:int, arr:Array):int { return x*2; });', expectOk: true },
  { id: 'array-filter', label: '`Array.filter`', src: 'var a:Array = [1,2]; var b:Array = a.filter(function(x:int, i:int, arr:Array):Boolean { return x>1; });', expectOk: true },
  { id: 'array-includes', label: '`Array.includes`', src: 'var a:Array = [1,2]; var b:Boolean = a.includes(2);', expectOk: true },
  { id: 'array-sortOn', label: '`Array.sortOn`', src: 'var a:Array = [{k:2},{k:1}]; a.sortOn("k");', expectOk: true },
  { id: 'array-forEach', label: '`Array.forEach`', src: 'var a:Array = [1]; a.forEach(function(x:int, i:int, arr:Array):void {});', expectOk: false, expectErrorPart: "undefined Array method 'forEach'" },
  { id: 'array-every', label: '`Array.every`', src: 'var a:Array = [1]; var b:Boolean = a.every(function(x:int, i:int, arr:Array):Boolean { return true; });', expectOk: false, expectErrorPart: "undefined Array method 'every'" },
  { id: 'array-some', label: '`Array.some`', src: 'var a:Array = [1]; var b:Boolean = a.some(function(x:int, i:int, arr:Array):Boolean { return true; });', expectOk: false, expectErrorPart: "undefined Array method 'some'" },
  { id: 'array-reduce', label: '`Array.reduce`', src: 'var a:Array = [1]; var b:* = a.reduce(function(p:*, x:*, i:int, arr:Array):* { return p; });', expectOk: false, expectErrorPart: "undefined Array method 'reduce'" },
  { id: 'vector-forEach', label: '`Vector.<int>.forEach`', src: 'import __AS3__.vec.Vector; var v:Vector.<int> = new Vector.<int>(); v.forEach(function(x:int, i:int, arr:Vector.<int>):void {});', expectOk: true },
  { id: 'vector-map', label: '`Vector.<int>.map`', src: 'import __AS3__.vec.Vector; var v:Vector.<int> = new Vector.<int>(); var w:Vector.<int> = v.map(function(x:int, i:int, arr:Vector.<int>):int { return x; });', expectOk: true },
  { id: 'vector-filter', label: '`Vector.<int>.filter`', src: 'import __AS3__.vec.Vector; var v:Vector.<int> = new Vector.<int>(); var w:Vector.<int> = v.filter(function(x:int, i:int, arr:Vector.<int>):Boolean { return true; });', expectOk: true },
  { id: 'untyped-var-int', label: '`var x;` then `x = "s"` (defaults to int)', src: 'var x; x = "s";', expectOk: false, expectErrorPart: 'implicit coercion of a value of type String to a possibly unrelated type int' },
  { id: 'explicit-star-var', label: '`var x:*` then `x = "s"`', src: 'var x:*; x = "s";', expectOk: true },
  { id: 'untyped-param-star', label: 'Untyped parameter `function f(x)` defaults to `*`', src: 'function f(x):void { trace(typeof x); } f("a");', expectOk: true },
  { id: 'function-call-cast', label: '`Function(x)` call-style cast', src: 'var o:Object = function():void {}; var f:Function = Function(o);', expectOk: false, expectErrorPart: "undefined function 'Function'" },
  { id: 'as-function', label: '`value as Function` cast', src: 'var o:* = function():void {}; var f:Function = o as Function;', expectOk: true },
  { id: 'trailing-comma-call', label: 'Trailing comma in call `f(1, 2,)` (AOT only)', src: 'function f(a:int, b:int):int { return a+b; } var x:int = f(1, 2,);', expectOk: true },
  { id: 'date-now', label: '`Date.now()` static', src: 'var n:Number = Date.now();', expectOk: false, expectErrorPart: "undefined static method 'now' on class 'Date'" },
  { id: 'date-getTime', label: '`new Date().getTime()`', src: 'var n:Number = new Date().getTime();', expectOk: true },
];

interface Result {
  probe: Probe;
  ok: boolean;
  phase: 'accepted' | 'lex' | 'parse' | 'codegen';
  detail: string;
  match: boolean;
}

const results: Result[] = PROBES.map((p) => {
  try {
    const tokens = lex(p.src);
    if (tokens.length === 0) throw new Error('lexer returned no tokens');
    const ast = parse(p.src);
    generateC(ast);
    return { probe: p, ok: true, phase: 'accepted' as const, detail: 'accepted by lex + parse + generateC', match: p.expectOk };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const firstLine = msg.split('\n')[0];
    const phase = msg.startsWith('Lex error') ? 'lex' : msg.startsWith('Parse error') ? 'parse' : 'codegen';
    const errOk = !p.expectOk && (p.expectErrorPart === undefined || msg.includes(p.expectErrorPart));
    return { probe: p, ok: false, phase, detail: firstLine, match: errOk };
  }
});

const mismatches = results.filter((r) => !r.match);
const checkOnly = process.argv.includes('--check');

if (!checkOnly) {
  console.log('| Feature / API | Result | Phase / diagnostic |');
  console.log('|---|---|---|');
  for (const r of results) {
    const verdict = r.probe.expectOk ? 'Supported' : (r.probe.id === 'trailing-comma-call' ? 'Supported (AOT only — mxmlc rejects)' : 'Rejected');
    const detail = r.ok ? 'compiles through `generateC`' : `\`${r.detail.replace(/`/g, "'")}\``;
    console.log(`| ${r.probe.label} | ${verdict} | ${detail} |`);
  }
  console.log('');
}
console.log(`probe-subset: ${results.length - mismatches.length}/${results.length} expectations matched${checkOnly ? ' (--check)' : ''}`);
if (mismatches.length > 0) {
  for (const m of mismatches) console.error(`MISMATCH ${m.probe.id}: expected ok=${m.probe.expectOk}, got ${m.phase}: ${m.detail}`);
  process.exit(1);
}
