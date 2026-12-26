package demo {
  import flash.utils.ByteArray;

  // The five Lottie assets, embedded as raw bytes.
  //
  // Paths are relative to THIS file (examples/lottie-window/src), so they point at
  // the shared examples/lottie-assets/ tree -- the same three JSON files
  // examples/lottie.as uses (which keeps this demo's pixels comparable with that
  // example's assertions and with the Skottie-direct baseline), plus two
  // downloaded animations that exercise other shapes of the same format:
  //
  //   anim.json      200x200, 30 fps, 60 frames  -- three flat layers (static /
  //                  moving / fading), the one examples/lottie.as asserts against
  //   anim-image.json                              -- an embedded base64 image asset
  //   anim-text.json                               -- a text layer (needs a font)
  //   Confetti Effects Lottie Animation.json
  //                  609x812, 60 fps, 241 frames   -- nested PRECOMPS (3 top-level
  //                  layers, 5 precomp assets), no fonts / images / expressions
  //   Error 404.json 512x512, 60 fps, 360 frames   -- 75 shape layers, no assets
  //
  // Both downloaded files are pure vector: no `fonts` / `chars`, no `assets` with
  // a `p` (image) entry, no `ef` expressions and no masks, so nothing here needs a
  // capability the runtime does not have (docs/zh-cn/lottie.md §9).
  public class Assets {
    [Embed(source="../../lottie-assets/anim.json", mimeType="application/octet-stream")]
    public static const anim:Class;
    [Embed(source="../../lottie-assets/anim-image.json", mimeType="application/octet-stream")]
    public static const animImage:Class;
    [Embed(source="../../lottie-assets/anim-text.json", mimeType="application/octet-stream")]
    public static const animText:Class;
    [Embed(source="../../lottie-assets/Confetti Effects Lottie Animation.json", mimeType="application/octet-stream")]
    public static const confetti:Class;
    [Embed(source="../../lottie-assets/Error 404.json", mimeType="application/octet-stream")]
    public static const error404:Class;
  }
}
