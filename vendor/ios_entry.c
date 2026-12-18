// iOS entry shim.
//
// The generated C keeps its plain `int main(void)` (see src/emit.ts). An iOS
// link cannot use that name directly:
//
//   * with SDL2 linked, SDL's own UIKit `main` (libSDL2main.a) calls
//     `SDL_main(int argc, char* argv[])`; renaming the generated entry through
//     `-Dmain=asc_generated_main` and calling it from here keeps the prototype
//     matching on both sides instead of letting a `void` definition be called
//     through an `(int, char**)` declaration;
//   * without SDL2 there is no UIApplication bootstrap, so this file provides
//     `main` itself.
//
// The iOS build (src/ios.ts) always compiles this file and always passes
// `-Dmain=asc_generated_main`.

extern int asc_generated_main(void);

#ifdef ASC_IOS_SDL_MAIN
int SDL_main(int argc, char* argv[]) {
  (void)argc;
  (void)argv;
  return asc_generated_main();
}
#else
int main(void) {
  return asc_generated_main();
}
#endif
