// Unit checks: dynamic playback -- flash.media.Sound + SampleDataEvent in the
// PLAYBACK direction (the app is the decoder and pushes PCM into the Sound).
//
// Re-run alone with:
//   node --test --test-name-pattern='SoundSampleData/' test/unit/*.ts
//
// Why a unit group at all: examples/sound-sampledata.as can only assert what a
// machine with a sound device does, and its no-device branch deliberately asserts
// AIR's degradation instead. Everything that must hold in the GENERATED C -- the
// ordering of the #2068 gate, the block bounds, the endianness of the conversion,
// the GC roots of a stream whose Sound the app has dropped -- is invisible to a
// run, so it is pinned here against the real codegen output rather than against
// src/emit.ts text (a comment quoting the broken form would pin the comment).
//
// Every behavioural number below was measured on adl 51.4.1 (temp/sdprobe), not
// taken from the language reference, which disagrees on two points: it documents a
// generic "invalid call" for the gated methods and a `complete` event on the
// Sound, while AIR throws #2037/#2029 and announces the end on the CHANNEL.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '../../src/parser.ts';
import { generateC } from '../../src/codegen.ts';
import { registerGroup, root, dir, readNorm } from '../harness.ts';

const SRC = `
import flash.media.Sound;
import flash.media.SoundChannel;
import flash.events.SampleDataEvent;
var s:Sound = new Sound();
function onData(e:SampleDataEvent):void { e.data.writeFloat(0.0); }
s.addEventListener(SampleDataEvent.SAMPLE_DATA, onData);
var ch:SoundChannel = s.play();
`;

function count(haystack: string, needle: string): number {
  let n = 0;
  let at = haystack.indexOf(needle);
  while (at >= 0) { n++; at = haystack.indexOf(needle, at + needle.length); }
  return n;
}

function checkSoundSampleData(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [sound-sampledata] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [sound-sampledata] ${label}`); }
  };

  const c = generateC(parse(SRC)).c;
  const glue = readNorm(join(root, 'vendor', 'audio_glue.c'));
  const symbols = readNorm(join(root, 'src', 'symbols.ts'));
  const example = readNorm(join(dir, 'sound-sampledata.as'));
  const manifestPath = join(dir, 'sound-sampledata.build.json');
  const exTest = readNorm(join(root, 'test', 'examples.ts'));

  // ---- 1. the pump exists, is frame-boundary driven, and is always emitted ----
  check('the generated C defines the dynamic pump',
    c.includes('int as_snd_dyn_dispatch(void) {'));
  check('the runtime declares it and the frame boundary calls it',
    c.includes('static int as_snd_dyn_dispatch(void);')
    && c.includes('int dyn_events = as_snd_dyn_dispatch();'));
  check('a build with no audio backend still compiles (live-API stubs answer "no device")',
    c.includes('static inline int as_audio_live_open(int c, int r) { (void)c; (void)r; return -1; }')
    && c.includes('static inline long long as_audio_live_queued(int b) { (void)b; return 0; }')
    && c.includes('static inline long long as_audio_voice_cursor(int v) { (void)v; return 0; }'));

  // ---- 2. the measured block bounds and cadence ------------------------------
  check('a block must be at least 2048 stereo frames (measured: 2047 ends the stream)',
    c.includes('#define AS_SND_DYN_MIN_FRAMES 2048'));
  check('a block may be at most 8192 stereo frames (measured: 8192 plays, 16384 ends the stream; 8193..16383 unmeasured)',
    c.includes('#define AS_SND_DYN_MAX_FRAMES 8192'));
  check('the prefill burst is 4 events, which is where a startTime offset becomes visible',
    c.includes('#define AS_SND_DYN_PREFILL 4'));
  check('the reported position adds the startTime offset only from the 4th event',
    c.includes('if (ch->_ch_dynev >= AS_SND_DYN_PREFILL - 1) pos += ch->_ch_dynskip0;'));
  check('steady state keeps one block of headroom queued',
    c.includes('long long queued = as_audio_live_queued(ch->_ch_dynbuf) - as_audio_voice_cursor(ch->_ch_voice);')
    && c.includes('int due = (ch->_ch_dynev < AS_SND_DYN_PREFILL) || (queued < (long long)ch->_ch_dynlast);'));

  // ---- 3. play(): the listener decides, the device only decides whether -------
  check('an empty Sound with NO listener still throws #2068 before the device answer',
    c.includes('if (!EventDispatcher_hasEventListener((void*)o, (char*)"sampleData")) { as_throw(ArgumentError_new((char*)"Error #2068: Invalid sound.", 2068)); return NULL; }'));
  check('an empty Sound WITH a listener opens a 44.1 kHz stereo live buffer',
    c.includes('as_audio_live_open(2, 44100)'));
  check('startTime is skipped on the AS3 side, never seeked in the backend',
    c.includes('as_audio_play(buf, 0.0, 0, dvol')
    && c.includes('dch->_ch_dynskip = (startTime > 0.0) ? (startTime / 1000.0 * 44100.0) : 0.0;'));
  check('a full stream registry fails honestly instead of streaming into nothing',
    c.includes('if (as_snd_dyn_add((void*)dch, (void*)o) < 0) {')
    && c.includes('as_audio_voice_stop(dvoice); as_audio_voice_reap(dvoice);'));
  check('a Sound that HAS data is untouched by the listener (no dynamic branch)',
    c.includes('if (o->_snd_buf < 0 && o->_snd_buf != AS_SND_NOCDC) {'));

  // ---- 4. the event payload ---------------------------------------------------
  check('the event carries the position in stereo frames and the shared ByteArray',
    c.includes('SampleDataEvent* ev = SampleDataEvent_new((char*)"sampleData", false, false, pos, ba);'));
  check('data enters every handler at position 0 and its length is left alone',
    c.includes('ba->position = 0;') && !c.includes('ba->length = 0;'));
  check('the block is read as big-endian float32, the way writeFloat writes it',
    c.includes('unsigned bits = ((unsigned)p[0] << 24) | ((unsigned)p[1] << 16) | ((unsigned)p[2] << 8) | (unsigned)p[3];'));
  check('the conversion scratch is a fixed block, so a per-frame synth allocates nothing',
    c.includes('static float as_snd_dyn_pcm[AS_SND_DYN_MAX_FRAMES * 2];'));
  check('frames are appended to the live buffer and consumed frames are compacted away',
    c.includes('as_audio_live_write(ch->_ch_dynbuf, as_snd_dyn_pcm, n);')
    && c.includes('as_audio_live_compact(ch->_ch_dynbuf, ch->_ch_voice);'));
  check('the offered-frame counter includes the frames the startTime skip dropped',
    c.includes('ch->_ch_dynpos += (double)frames;'));

  // ---- 5. stream end ----------------------------------------------------------
  check('a short or oversized block ends the stream (the short one is still queued)',
    c.includes('if (frames > AS_SND_DYN_MAX_FRAMES || frames < AS_SND_DYN_MIN_FRAMES) {')
    && c.includes('if (frames > 0 && frames <= AS_SND_DYN_MAX_FRAMES) as_snd_dyn_feed(ch, ba, frames);')
    && c.includes('as_audio_live_close(ch->_ch_dynbuf);'));
  check('a removed listener stops the asking and lets the queued audio drain',
    c.includes('if (!EventDispatcher_hasEventListener((void*)s, (char*)"sampleData")) {'));
  check('the end position is the whole offered stream, not the compacted watermark',
    c.includes('ch->_ch_pos = ch->_ch_dynbase + ch->_ch_dynpos * 1000.0 / 44100.0;'));
  check('stop() ends the asking and resets a dynamic channel position to 0',
    c.includes('if (dyn) { as_snd_dyn_remove((void*)o); o->_ch_dyndead = 1; }')
    && c.includes('o->_ch_pos = dyn ? 0.0 : as_audio_voice_pos_ms(o->_ch_voice);'));
  check('a loaded channel keeps AIR\'s retained position on stop()',
    c.includes('o->_ch_pos = dyn ? 0.0 : as_audio_voice_pos_ms(o->_ch_voice);'));
  check('soundComplete and SoundMixer.stopAll() both drop the stream registry entry',
    count(c, 'as_snd_dyn_remove((void*)ch)') >= 2);
  check('a handler that stops or replaces the stream is not fed into afterwards',
    c.includes('if (as_snd_dyn_channel(i) != (void*)ch || ch->_ch_dyndead || ch->_ch_voice < 0) continue;'));

  // ---- 6. method gating while streaming ---------------------------------------
  check('load() is refused with #2037 while the Sound is streaming blocks',
    c.includes('if (as_snd_dyn_live((void*)o)) { as_throw(Error_new((char*)"Error #2037'));
  check('a dynamic channel reports its position from the startTime base',
    c.includes('o->_ch_pos = (o->_ch_dynbuf >= 0) ? (o->_ch_dynbase + p) : p;'));

  // ---- 7. GC: a stream outlives the app's own references ---------------------
  check('the stream registry is a permanent root set',
    c.includes('as_snd_dyn_mark_roots();'));
  check('the channel, the Sound and the shared data are all marked',
    c.includes('gc_mark_ptr(as_snd_dyns[i].channel);')
    && c.includes('gc_mark_ptr(as_snd_dyns[i].sound);')
    && c.includes('gc_mark_ptr(as_snd_dyns[i].data);'));
  check('the lazily created data ByteArray is published with a write barrier',
    c.includes('s->_snd_dynba = ba;') && c.includes('gc_write_barrier((void*)ba);'));
  check('the channel\'s Sound reference is published with a write barrier',
    c.includes('dch->_ch_snd = o; gc_write_barrier((void*)o);'));

  // ---- 8. the backend seam ----------------------------------------------------
  check('the glue answers the queued-watermark question under the buffer lock',
    /long long as_audio_live_queued\(int buf\)/.test(glue));
  check('the glue compacts consumed frames and keeps interpolation slack',
    /long long as_audio_live_compact\(int buf, int voice\)/.test(glue)
    && glue.includes('long long drop = cur - 2048;'));
  check('the glue exposes the buffer-relative cursor separately from position',
    /long long as_audio_voice_cursor\(int v\)/.test(glue));
  check('position adds back the frames compaction dropped (it must stay monotonic)',
    glue.includes('long long c = atomic_load(&vo->cursor) + vo->dropped;'));
  check('a fresh voice starts with no dropped frames',
    glue.includes('vo->dropped = 0;'));
  check('a reaped voice clears them too',
    glue.includes('g_voices[v].dropped = 0;'));

  // ---- 9. the declared fields -------------------------------------------------
  for (const f of ['_snd_dynba', '_ch_dynbuf', '_ch_snd', '_ch_dynbase', '_ch_dynpos',
    '_ch_dynskip', '_ch_dynskip0', '_ch_dynev', '_ch_dynlast', '_ch_dyndead']) {
    check(`symbols.ts declares ${f}`, symbols.includes(`['${f}'`));
  }
  check('the SoundChannel struct carries the dynamic state',
    c.includes('int _ch_dynbuf;') && c.includes('double _ch_dynpos;'));

  // ---- 10. the example and its wiring ----------------------------------------
  check('the example exists', existsSync(join(dir, 'sound-sampledata.as')));
  check('the example asserts the #2068 gate for a listener-less empty Sound',
    example.includes('id0 == 2068'));
  check('the example asserts the position/data invariants',
    example.includes('e.position != (ev1 - 1) * 4096')
    && example.includes('firstData != e.data')
    && example.includes('e.data.position != 0')
    && example.includes('e.data.length != lastLen'));
  check('the example asserts the measured method gating (#2029 / #2037)',
    example.includes('closeId == 2029') && example.includes('loadId == 2037'));
  check('the example asserts the end on the CHANNEL, not the Sound',
    example.includes('Event.SOUND_COMPLETE') && example.includes('done2 == 1'));
  check('the example asserts stop() and the loaded-Sound case',
    example.includes('ch1.position == 0') && example.includes('ev3 == 0'));
  check('the example keeps the honest no-device branch instead of skipping it',
    example.includes('SoundMixer.areSoundsInaccessible()')
    && example.includes('"no device: play() returns null"')
    && example.includes('"no device: no sampleData event is dispatched"'));
  check('the manifest exists and links the audio backend',
    existsSync(manifestPath)
    && (JSON.parse(readFileSync(manifestPath, 'utf8')) as { sources?: string[] }).sources
      ?.some((s) => s.endsWith('vendor/audio_glue.c')) === true
    && (JSON.parse(readFileSync(manifestPath, 'utf8')) as { defines?: string[] }).defines
      ?.includes('ASC_HAVE_AUDIO=1') === true);
  check('the suite runs the example with its manifest',
    exTest.includes("'sound-sampledata.as': ['--manifest', join(dir, 'sound-sampledata.build.json')]"));

  if (ok > 0) console.log(`[sound-sampledata] ${ok} checks passed`);
  return bad;
}

registerGroup('unit: emit/SoundSampleData', checkSoundSampleData);
