// Unit group: agent-facing CLI surface (--member-gaps, --help, stderr hints,
// manifest regeneration note, per-file parse location).
//
// Hints are separate stderr lines so `err.message` stays byte-identical (pinned in
// unit/diagnostics.ts). Each check here pins BOTH halves of that contract.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { root, registerGroup } from '../harness.ts';
import { hintForError } from '../../src/hints.ts';

interface Run {
  out: string;
  err: string;
  code: number;
}

const GAPS_TAIL = 'rerun with --member-gaps --dry to list all missing members at once';

function run(args: string[], cwd: string = root, env: NodeJS.ProcessEnv = process.env): Run {
  const r = spawnSync('node', [join(root, 'src', 'index.ts'), ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 120_000,
  });
  return { out: r.stdout ?? '', err: r.stderr ?? '', code: r.status ?? -1 };
}

function checkAgentCli(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean, detail = ''): void => {
    if (cond) { ok++; console.log(`PASS  [agent-cli] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [agent-cli] ${label}${detail ? ' — ' + detail : ''}`); }
  };

  // 1. KNOWN_FLAGS vs parseArgs: one list, checked in both directions (same rule as cli.ts).
  const src = readFileSync(join(root, 'src', 'index.ts'), 'utf8');
  const body = src.slice(src.indexOf('function parseArgs'), src.indexOf('function usage()'));
  const accepted = [...body.matchAll(/a === '([^']+)'/g)].map((m) => m[1]);
  const listed = (src.match(/const KNOWN_FLAGS: readonly string\[\] = \[([\s\S]*?)\n\];/) ?? ['', ''])[1];
  const known = [...listed.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  check('KNOWN_FLAGS matches parseArgs exactly and contains --member-gaps once',
    accepted.includes('--member-gaps')
    && known.filter((f) => f === '--member-gaps').length === 1
    && new Set(known).size === known.length
    && accepted.every((f) => known.includes(f))
    && known.every((f) => accepted.includes(f)));

  // 2. Pure hint table: targeted top-5 + member/property mappings + exact member-gaps suffix.
  const factoryHint = hintForError("Codegen error at 1:34: too many arguments (expected 1, got 2) in <top>.<top>");
  check('too many arguments names both asaotui factory groups and outer-column trap',
    factoryHint.includes('button/checkbox/menu/select/toast/textField')
    && factoryHint.includes('column/row/box/card/overlay')
    && factoryHint.includes('(opts)')
    && factoryHint.includes('(opts, children)')
    && factoryHint.includes('outer column'));

  const arr4 = ['forEach', 'every', 'some', 'reduce'].map((m) =>
    hintForError(`Codegen error at 1:18: undefined Array method '${m}'`));
  check('Array forEach/every/some/reduce hints mention Vector/index loop and end with exact phrase',
    arr4.every((h) => h.includes('Vector') && h.includes('forEach') && h.endsWith(GAPS_TAIL)));

  const generalMemberMsgs = [
    "Codegen error at 1:18: undefined method 'bar' on class 'Foo'",
    "Codegen error at 1:18: undefined String method 'padStart'",
    "Codegen error at 1:18: undefined static method 'now' on class 'Date'",
    "Codegen error at 1:18: undefined static String method 'fromCharCode'",
    "Codegen error at 1:18: undefined property 'missingProp' on superclass 'Foo'",
    "Codegen error at 1:18: undefined property 'x' on interface 'IFoo'",
    "Codegen error at 1:18: undefined field 'missingProp' on class 'Foo'",
  ];
  check('all undefined method/property/field hints end with exact phrase',
    generalMemberMsgs.every((m) => hintForError(m).endsWith(GAPS_TAIL)));

  const fnCastHint = hintForError("Codegen error at 1:21: undefined function 'Function'");
  const fnCoerceHint = hintForError("Codegen error at 1:21: implicit coercion of a value of type String to a possibly unrelated type Function");
  check('Function(x) and Function coercion hints suggest `value as Function`',
    fnCastHint.includes('value as Function') && fnCoerceHint.includes('value as Function'));

  const intCoerceHint = hintForError("Codegen error at 1:8: implicit coercion of a value of type String to a possibly unrelated type int");
  check('int coercion hint uses conservative `var x;` wording and suggests `var x:*;`',
    intCoerceHint.includes('if this variable was declared with `var x;`') && intCoerceHint.includes('var x:*;'));

  check('main-class inference hint names --main-class pkg.Main and literal Main.as',
    hintForError('Error: cannot infer the main class: found 0 Main.as in the source roots').includes('--main-class pkg.Main')
    && hintForError('Error: cannot infer the main class: found 2 Main.as in the source roots').includes('Main.as'));

  check('hintForError stays silent on ordinary syntax / arg / undefined-variable errors',
    hintForError("Parse error at 2:5: expected '}' but found ')'") === ''
    && hintForError('unknown argument: --sss (see `as-aot --help` for the full list)') === ''
    && hintForError("Codegen error at 1:1: undefined variable 'x'") === '');

  // Extra small table kept from the earlier draft of this group.
  check('backtick / JSON.stringify / missing .as ENOENT hints still map',
    hintForError("Lex error at 1:27: unexpected character '`'").includes('backtick')
    && hintForError('Codegen error at 1:1: JSON.stringify expects exactly 1 argument').includes('replacer')
    && hintForError('Error: ENOENT: no such file or directory, open \'foo.as\'').includes('list every source file'));

  // Temp tree inside repo temp/ (cleaned up below).
  const tempRoot = join(root, 'temp');
  mkdirSync(tempRoot, { recursive: true });
  const dir = mkdtempSync(join(tempRoot, 'agent-cli-'));
  try {
    // 3. --help documents the flags and the regeneration contract.
    const help = run(['--help']);
    check('--help exits 0 and lists member-gaps / ios / extra-roots / manifest notes / examples / en docs',
      help.code === 0
      && help.out.includes('--member-gaps')
      && help.out.includes('native (default) | wasm (WASI) | ios')
      && help.out.includes('--ios-headless')
      && help.out.includes('--ios-window')
      && help.out.includes('--ios-device')
      && help.out.includes('--extra-roots')
      && help.out.includes('--as-class-path') && help.out.includes('--air-app ONLY')
      && help.out.includes('REGENERATES <filename>.build.json')
      && help.out.includes('Examples:')
      && help.out.includes('docs/en/enhancements.md')
      && help.out.includes('doctor options'));

    // 4. --member-gaps scans past the first missing member; plain mode stops at it; env alias works.
    const multi = join(dir, 'multi.as');
    writeFileSync(multi,
      'var arr:Array = [3, 1, 2];\n' +
      'arr.forEach(function(x:int):void { trace(x); });\n' +
      'arr.every(function(x:int):Boolean { return true; });\n');
    const plainOut = join(dir, 'plain-out');
    const plain = run([multi, '--dry', '-o', plainOut], dir);
    check('plain build stops at first missing Array method and prints red error + yellow hint ending with exact phrase',
      plain.code === 1
      && plain.err.includes("Codegen error at 2:1: undefined Array method 'forEach'")
      && plain.err.includes('hint:')
      && plain.err.includes(GAPS_TAIL)
      && !existsSync(plainOut),
      `code=${plain.code} err=${plain.err.slice(0, 300)}`);

    const gapsOut = join(dir, 'gaps-out');
    const gaps = run([multi, '--member-gaps', '--dry', '-o', gapsOut], dir);
    check('--member-gaps --dry collects >=2 gaps in === AS3_GAPS ===, exits 0, produces no binary',
      gaps.code === 0
      && gaps.err.includes('=== AS3_GAPS ===')
      && gaps.err.includes('Array method: Array.forEach')
      && gaps.err.includes('Array method: Array.every')
      && gaps.err.includes('=== /AS3_GAPS ===')
      && existsSync(`${gapsOut}.c`)
      && !existsSync(gapsOut),
      `code=${gaps.code} err=${gaps.err.slice(-600)}`);

    const envGaps = run([multi, '--dry', '-o', join(dir, 'env-out')], dir, { ...process.env, AS3_MEMBERGAPS: '1' });
    check('legacy AS3_MEMBERGAPS=1 env var still lists multiple gaps',
      envGaps.code === 0 && envGaps.err.includes('Array method: Array.forEach') && envGaps.err.includes('Array method: Array.every'));

    // 5. Real CLI hints for undefined field, Function(x), and int coercion.
    const fieldFile = join(dir, 'field.as');
    writeFileSync(fieldFile, 'class Foo { public var x:int = 1; }\nvar f:Foo = new Foo();\nvar y:int = f.missingProp;\n');
    const fld = run([fieldFile, '--dry', '-o', join(dir, 'field-out')], dir);
    check('undefined field on class prints hint containing --member-gaps --dry rerun',
      fld.code === 1 && fld.err.includes("undefined field 'missingProp'") && fld.err.includes(GAPS_TAIL), fld.err);

    const fnCast = join(dir, 'fncast.as');
    writeFileSync(fnCast, 'var o:Object = function():void {}; var f:* = Function(o);\n');
    const fnc = run([fnCast, '--dry', '-o', join(dir, 'fncast-out')], dir);
    check('Function(x) error prints a `value as Function` hint',
      fnc.code === 1 && fnc.err.includes("undefined function 'Function'") && fnc.err.includes('hint:') && fnc.err.includes('value as Function'),
      fnc.err);

    const untyped = join(dir, 'untyped.as');
    writeFileSync(untyped, 'var x;\nx = "hello";\n');
    const unt = run([untyped, '--dry', '-o', join(dir, 'untyped-out')], dir);
    check('untyped var coercion error suggests `var x:*` with conservative wording',
      unt.code === 1 && unt.err.includes('if this variable was declared with `var x;`') && unt.err.includes('var x:*;'), unt.err);

    // 6. Parse failure names the offending input file on its own stderr line without altering message.
    const okFile = join(dir, 'ok1.as');
    const badFile = join(dir, 'bad2.as');
    writeFileSync(okFile, 'var a:int = 1;\n');
    writeFileSync(badFile, 'var b:int = ;\n');
    const perr = run([okFile, badFile, '--dry', '-o', join(dir, 'p-out')], dir);
    const parseLine = perr.err.split('\n').find((l) => l.includes('Parse error at')) ?? '';
    check('multi-file parse error prints standalone `  in <abs-file>` line and keeps Parse error message clean',
      perr.code === 1
      && perr.err.split('\n').some((l) => l.includes(`  in ${resolve(badFile)}`))
      && parseLine.includes('Parse error at ')
      && !parseLine.includes(badFile),
      perr.err);

    // 7. --air-app manifest regeneration: note on stderr only, extra-roots wiped from file vs kept from CLI.
    const appDir = join(dir, 'app');
    mkdirSync(join(appDir, 'src', 'pkg'), { recursive: true });
    const xmlPath = join(appDir, 'Starter-app.xml');
    writeFileSync(xmlPath,
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<application xmlns="http://ns.adobe.com/air/application/51.0">\n' +
      '  <id>com.example.starter</id>\n  <filename>Starter</filename>\n' +
      '  <initialWindow><content>Starter.swf</content><visible>true</visible>' +
      '<width>320</width><height>200</height></initialWindow>\n</application>\n');
    writeFileSync(join(appDir, 'src', 'pkg', 'AppMain.as'),
      'package pkg {\n  import flash.display.Sprite;\n  public class AppMain extends Sprite {\n' +
      '    public function AppMain() {}\n  }\n}\n');
    writeFileSync(join(appDir, 'src', 'pkg', 'ExtraOnly.as'),
      'package pkg {\n  public class ExtraOnly {\n' +
      '    public static function marker():String { return "EXTRA_ONLY_MARKER"; }\n  }\n}\n');

    const manifestPath = join(appDir, 'Starter.build.json');
    const airRun1 = run(['--air-app', xmlPath, '--main-class', 'pkg.AppMain',
      '--extra-roots', 'pkg.ExtraOnly', '--features', 'svg', '--dry', '-o', join(dir, 'Starter1')], dir);
    const m1 = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    const c1 = readFileSync(join(dir, 'Starter1.c'), 'utf8');
    check('--air-app writes manifest, emits regeneration note on stderr only, and CLI --extra-roots keeps class',
      airRun1.code === 0
      && airRun1.err.includes('regenerated on each --air-app build')
      && airRun1.err.includes('carried over: features, gpu-backend')
      && !airRun1.out.includes('is regenerated on each --air-app build')
      && c1.includes('EXTRA_ONLY_MARKER'),
      `code=${airRun1.code} err=${airRun1.err.slice(-500)}`);

    // Hand-edit extra-roots into the generated manifest: next run must wipe it (only features survives).
    m1['extra-roots'] = ['pkg.ExtraOnly'];
    writeFileSync(manifestPath, JSON.stringify(m1, null, 2) + '\n');
    const airRun2 = run(['--air-app', xmlPath, '--main-class', 'pkg.AppMain',
      '--dry', '-o', join(dir, 'Starter2')], dir);
    const m2 = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    const c2 = readFileSync(join(dir, 'Starter2.c'), 'utf8');
    check('hand-edited extra-roots in .build.json are wiped on rewrite, while features carries over',
      airRun2.code === 0
      && airRun2.err.includes('carried over: features, gpu-backend')
      && !airRun2.out.includes('is regenerated on each --air-app build')
      && (m2['extra-roots'] === undefined || (Array.isArray(m2['extra-roots']) && m2['extra-roots'].length === 0))
      && JSON.stringify(m2.features) === JSON.stringify(['svg'])
      && !c2.includes('EXTRA_ONLY_MARKER'),
      `code=${airRun2.code} extra-roots=${JSON.stringify(m2['extra-roots'])} features=${JSON.stringify(m2.features)}`);

    // 8. Argument errors do NOT grow a hint line (one line, no stack — pinned in cli.ts).
    const argErr = run([join(dir, 'nope.as'), '--member-gapsx'], dir);
    check('unknown near-miss flag is still one stderr line without hint',
      argErr.code === 1 && argErr.err.trim().split('\n').length === 1);
    const badValue = run([multi, '--member-gaps', '-o'], dir);
    check('boolean --member-gaps is not treated as a value by value()',
      badValue.code === 1 && badValue.err.includes('-o: expects a value'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  console.log(`[agent-cli] ${ok} passed, ${bad.length} failed`);
  return bad;
}

registerGroup('unit: cli/AgentUx', checkAgentCli);
