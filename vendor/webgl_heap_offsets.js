// Compiler-owned override for Emscripten 3.1.44's WebGL entry points that turn a
// C pointer into a TypedArray element offset with a SIGNED 32-bit shift
// (`pixels >> heapAccessShiftForWebGLHeap(heap)`).
//
// Why this exists: buildWebCompileSteps links web packages with
// `-s MAXIMUM_MEMORY=4GB` (island-scale scenes need >2 GB of linear memory). Once
// WASM linear memory grows past 2 GiB (2147483648 bytes), a pixel buffer pointer
// `pixels >= 0x80000000` sign-extends under JS `>>` and yields a NEGATIVE srcOffset
// (measured on nyc-m36: srcOff = -1067126940, w = 1248, h = 3501). WebGL2 rejects a
// negative srcOffset with GL_INVALID_OPERATION (0x502), which broke
// NycTables.uploadTextureRegion, NycSunShadow's shade upload and Skia texture
// uploads once heap size crossed 2 GB.
//
// Math.floor(pixels / heap.BYTES_PER_ELEMENT) is exact for any wasm32 byte pointer
// in [0, 4 GiB) and never sign-extends. Linked into every web build via
// `--js-library` from buildWebCompileSteps (see src/build.ts). Keep pure JS (no
// preprocessor macros) and never use signed `>>` on a byte pointer here.

mergeInto(LibraryManager.library, {
  glTexImage2D__deps: ['$emscriptenWebGLGetTexPixelData', '$heapObjectForWebGLType'],
  glTexImage2D: function(target, level, internalFormat, width, height, border, format, type, pixels) {
    if (typeof WebGL2RenderingContext !== 'undefined' && GLctx instanceof WebGL2RenderingContext) {
      if (GLctx.currentPixelUnpackBufferBinding) {
        GLctx.texImage2D(target, level, internalFormat, width, height, border, format, type, pixels);
      } else if (pixels) {
        var heap = heapObjectForWebGLType(type);
        GLctx.texImage2D(target, level, internalFormat, width, height, border, format, type, heap, Math.floor(pixels / heap.BYTES_PER_ELEMENT));
      } else {
        GLctx.texImage2D(target, level, internalFormat, width, height, border, format, type, null);
      }
      return;
    }
    var pixelData = pixels ? emscriptenWebGLGetTexPixelData(type, format, width, height, pixels, internalFormat) : null;
    GLctx.texImage2D(target, level, internalFormat, width, height, border, format, type, pixelData);
  },

  glTexSubImage2D__deps: ['$emscriptenWebGLGetTexPixelData', '$heapObjectForWebGLType'],
  glTexSubImage2D: function(target, level, xoffset, yoffset, width, height, format, type, pixels) {
    if (typeof WebGL2RenderingContext !== 'undefined' && GLctx instanceof WebGL2RenderingContext) {
      if (GLctx.currentPixelUnpackBufferBinding) {
        GLctx.texSubImage2D(target, level, xoffset, yoffset, width, height, format, type, pixels);
      } else if (pixels) {
        var heap = heapObjectForWebGLType(type);
        GLctx.texSubImage2D(target, level, xoffset, yoffset, width, height, format, type, heap, Math.floor(pixels / heap.BYTES_PER_ELEMENT));
      } else {
        GLctx.texSubImage2D(target, level, xoffset, yoffset, width, height, format, type, null);
      }
      return;
    }
    var pixelData = pixels ? emscriptenWebGLGetTexPixelData(type, format, width, height, pixels, 0) : null;
    GLctx.texSubImage2D(target, level, xoffset, yoffset, width, height, format, type, pixelData);
  },

  glReadPixels__deps: ['$emscriptenWebGLGetTexPixelData', '$heapObjectForWebGLType'],
  glReadPixels: function(x, y, width, height, format, type, pixels) {
    if (typeof WebGL2RenderingContext !== 'undefined' && GLctx instanceof WebGL2RenderingContext) {
      if (GLctx.currentPixelPackBufferBinding) {
        GLctx.readPixels(x, y, width, height, format, type, pixels);
      } else {
        var heap = heapObjectForWebGLType(type);
        GLctx.readPixels(x, y, width, height, format, type, heap, Math.floor(pixels / heap.BYTES_PER_ELEMENT));
      }
      return;
    }
    var pixelData = null;
    if (pixels) pixelData = emscriptenWebGLGetTexPixelData(type, format, width, height, pixels, 0);
    GLctx.readPixels(x, y, width, height, format, type, pixelData);
  },

  glTexImage3D__deps: ['$heapObjectForWebGLType'],
  glTexImage3D: function(target, level, internalFormat, width, height, depth, border, format, type, pixels) {
    if (GLctx.currentPixelUnpackBufferBinding) {
      GLctx.texImage3D(target, level, internalFormat, width, height, depth, border, format, type, pixels);
    } else if (pixels) {
      var heap = heapObjectForWebGLType(type);
      GLctx.texImage3D(target, level, internalFormat, width, height, depth, border, format, type, heap, Math.floor(pixels / heap.BYTES_PER_ELEMENT));
    } else {
      GLctx.texImage3D(target, level, internalFormat, width, height, depth, border, format, type, null);
    }
  },

  glTexSubImage3D__deps: ['$heapObjectForWebGLType'],
  glTexSubImage3D: function(target, level, xoffset, yoffset, zoffset, width, height, depth, format, type, pixels) {
    if (GLctx.currentPixelUnpackBufferBinding) {
      GLctx.texSubImage3D(target, level, xoffset, yoffset, zoffset, width, height, depth, format, type, pixels);
    } else if (pixels) {
      var heap = heapObjectForWebGLType(type);
      GLctx.texSubImage3D(target, level, xoffset, yoffset, zoffset, width, height, depth, format, type, heap, Math.floor(pixels / heap.BYTES_PER_ELEMENT));
    } else {
      GLctx.texSubImage3D(target, level, xoffset, yoffset, zoffset, width, height, depth, format, type, null);
    }
  },
});
