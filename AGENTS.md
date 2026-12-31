# AGENTS.md — as3compiler

This repo compiles an ActionScript 3 subset AOT to readable C and then to native / wasm / iOS binaries. **AS3 is not JavaScript/TypeScript**, and this compiler's subset is not full AIR: follow the skill before writing code.

## Routing: what are you doing?

| Task | Read first | Templates / verified starting points |
|---|---|---|
| Write or compile an AS3 app with this compiler (`as-aot`, `node src/index.ts`, `--air-app`, `Codegen error`, `Parse error`, manifest, `--features`) | [`skills/as3-aot/SKILL.md`](skills/as3-aot/SKILL.md) + its `references/*.md` on demand | [`templates/hello-console`](templates/hello-console), [`templates/air-window`](templates/air-window) |
| Build UI with `asaot.ui` (`UiApp`, `View`, `button`, `column`, `slider`, `#1063`) | Sibling skill `../asaotui/skills/asaotui/SKILL.md` **plus** `skills/as3-aot/SKILL.md` here for compiler errors / flags | Sibling `../asaotui/templates/counter` (workspace checkout) |
| Build 3D with `asaot.three` (`Stage3DApp`, `Mesh`, `ShaderMaterial`, AGAL) | Sibling skill `../asaot3d/skills/asaot3d/SKILL.md` **plus** `skills/as3-aot/SKILL.md` here for compiler errors / flags | Sibling `../asaot3d/templates/rotating-cube` (workspace checkout) |

Rules of thumb:
- Copy `templates/` first. `examples/` has 354+ top-level `.as` regression probes; their required flags live in `EXAMPLE_ARGS` in `test/examples.ts` (`audio.as` without its manifest tests the no-backend path). `examples/air-native/build-and-run.sh` runs AIR `mxmlc`+`adl`, not AOT.
- `npm i -g as3compiler` ships `dist/`, `docs/`, `skills/`, `templates/`, `AGENTS.md`, `llms.txt` — **no `examples/` and no `vendor/`**. Skia/window/Stage3D/audio builds need a git checkout's `vendor/` (pass absolute paths or run from repo root).

## Restore workspace skill links (multi-repo workspace checkout)

Run from the **parent workspace root** (the directory containing `as3compiler/`, `asaotui/`, `asaot3d/`). Relative links use `../../` from `.claude/skills` / `.qoder/skills` (`../` would point inside `.claude/` and break):

```sh
mkdir -p .claude/skills .qoder/skills
for base in .claude/skills .qoder/skills; do
  ln -sfn ../../as3compiler/skills/as3-aot "$base/as3-aot"
  ln -sfn ../../asaotui/skills/asaotui   "$base/asaotui"
  ln -sfn ../../asaot3d/skills/asaot3d   "$base/asaot3d"
done
```

## Developing this compiler

To **modify the compiler itself** (lexer/parser/codegen/runtime/tests), read the Chinese development specification at **`../.talkmed-agentpilot/AGENTS.md`** (resolved from this repo's root, i.e. `<workspace>/.talkmed-agentpilot/AGENTS.md`). **That file is NOT in this git repository** — it lives in the parent workspace; `AGENTS.md §x.y` citations in `README.md` and `docs/` refer to it, not to this root routing file. In a standalone clone without that workspace file, follow `test.ts` and the existing architecture boundaries (`lexer.ts` → `parser.ts` → codegen; keep `err.message` contracts unchanged).
