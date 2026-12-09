// flash.media.Sound dynamic playback: SampleDataEvent in the PLAYBACK direction.
//
// The capture direction (Microphone -> SampleDataEvent) has been covered since
// 阶段四百二十五; this example is the other half, where the app is the decoder and
// pushes PCM into a Sound. Every rule asserted here was measured on adl 51.4.1
// (temp/sdprobe): an EMPTY Sound with a sampleData listener does not throw #2068 --
// it starts a stream and asks for blocks; a Sound that HAS data ignores the
// listener entirely; the block must be 2048..8192 stereo frames at 44.1 kHz;
// `data` is one reused big-endian ByteArray that enters every handler at
// position 0 with its length left alone; position advances by the block size; the
// stream ends with SoundChannel.soundComplete (the Sound never gets `complete`);
// stop() resets the channel position to 0 and stops the asking.
//
// The whole thing is device-dependent, so it branches the way examples/audio.as
// does: with no audio device AIR's own answer is a null channel and no events,
// and that is asserted rather than skipped.
import flash.media.Sound;
import flash.media.SoundChannel;
import flash.media.SoundMixer;
import flash.events.SampleDataEvent;
import flash.events.Event;
import flash.utils.ByteArray;
import flash.utils.getTimer;
import flash.net.URLRequest;

function check(cond:Boolean, msg:String):void { if (!cond) throw new Error("FAIL: " + msg); }

var st:Stage = new Stage();

// ---- 1. an empty Sound with no listener is still #2068, device or not --------
var s0:Sound = new Sound();
var id0:int = 0;
try { s0.play(); } catch (e:Error) { id0 = e.errorID; }
check(id0 == 2068, "an empty Sound without a sampleData listener throws #2068, got " + id0);

// ---- no-device branch --------------------------------------------------------
var sN:Sound = new Sound();
var evN:int = 0;
function onNoDevice(e:SampleDataEvent):void { evN++; }
sN.addEventListener(SampleDataEvent.SAMPLE_DATA, onNoDevice);

// ---- the dynamic stream ------------------------------------------------------
var s1:Sound = new Sound();
var ev1:int = 0;
var posOk:Boolean = true;
var sameData:Boolean = true;
var entryZero:Boolean = true;
var lenKept:Boolean = true;
var firstData:ByteArray = null;
var lastLen:int = -1;

function onData(e:SampleDataEvent):void {
  ev1++;
  if (e.position != (ev1 - 1) * 4096) posOk = false;
  if (firstData == null) firstData = e.data;
  else if (firstData != e.data) sameData = false;
  if (e.data.position != 0) entryZero = false;
  if (lastLen >= 0 && e.data.length != lastLen) lenKept = false;
  // One block: 4096 stereo frames = 8192 float32 samples.
  for (var i:int = 0; i < 8192; i++) e.data.writeFloat(0.0);
  lastLen = e.data.length;
}

// ---- a stream that writes nothing -------------------------------------------
var s2:Sound = new Sound();
var ev2:int = 0;
var done2:int = 0;
function onNothing(e:SampleDataEvent):void { ev2++; }
function onDone2(e:Event):void { done2++; }

// ---- a Sound that HAS data ---------------------------------------------------
var s3:Sound = new Sound();
var pcm:ByteArray = new ByteArray();
var ev3:int = 0;
function onLoaded(e:SampleDataEvent):void { ev3++; }

if (SoundMixer.areSoundsInaccessible()) {
  // AIR's degradation for a machine with no sound device: play() answers null and
  // nothing is ever dispatched. The #2068 above already proved the parameter check
  // is not masked by the missing device.
  check(sN.play() == null, "no device: play() returns null");
  st.dispatchFrame();
  check(evN == 0, "no device: no sampleData event is dispatched");
  trace("sound-sampledata ok (no audio device)");
} else {
  s1.addEventListener(SampleDataEvent.SAMPLE_DATA, onData);
  var ch1:SoundChannel = s1.play();
  check(ch1 != null, "a dynamic play() returns a real channel");
  check(ch1.position == 0, "a dynamic channel starts at position 0");

  // Pump the frame boundary: the first tick asks for the whole prefill burst, the
  // rest of the cadence follows what the device actually consumes.
  var t0:int = getTimer();
  while (ev1 < 6 && getTimer() - t0 < 4000) st.dispatchFrame();

  check(ev1 >= 4, "the prefill burst asks for at least four blocks, got " + ev1);
  check(posOk, "position advances by 4096 stereo frames per event");
  check(sameData, "every event carries the same data ByteArray");
  check(entryZero, "data enters every handler at position 0");
  check(lenKept, "data.length is left alone between events");

  // A dynamic Sound reports nothing loaded, and the operations that would turn it
  // into a loaded one are refused while the stream is live.
  check(s1.length == 0 && s1.bytesTotal == 0 && s1.bytesLoaded == 0, "a dynamic Sound reports no length/bytes");
  check(s1.url == null, "a dynamic Sound has no url");
  check(s1.isBuffering == false, "a dynamic Sound is not buffering");
  check(s1.id3 != null, "a dynamic Sound still has an id3 object");
  check(s1.isURLInaccessible == false, "a dynamic Sound is not URL-inaccessible");
  var sink:ByteArray = new ByteArray();
  check(s1.extract(sink, 100, 0) == 0, "extract() yields nothing from a dynamic Sound");
  var closeId:int = 0;
  try { s1.close(); } catch (e:Error) { closeId = e.errorID; }
  check(closeId == 2029, "close() on a dynamic Sound throws #2029, got " + closeId);
  var loadId:int = 0;
  try { s1.load(new URLRequest("C:/none.mp3")); } catch (e:Error) { loadId = e.errorID; }
  check(loadId == 2037, "load() on a streaming Sound throws #2037, got " + loadId);

  if (ev1 >= 6) {
    check(ch1.position > 0, "the channel position advances while blocks play");
  } else {
    trace("NOTE  this device did not consume the stream; the steady-state checks were skipped");
  }

  // stop(): no soundComplete, no more events, and the position resets to 0.
  var before:int = ev1;
  ch1.stop();
  check(ch1.position == 0, "stop() resets a dynamic channel's position to 0");
  var t1:int = getTimer();
  while (getTimer() - t1 < 400) st.dispatchFrame();
  check(ev1 == before, "stop() stops asking for blocks");

  // Writing nothing dispatches exactly ONE event and ends the stream, and the end
  // is announced on the CHANNEL (measured: the Sound itself gets no `complete`).
  s2.addEventListener(SampleDataEvent.SAMPLE_DATA, onNothing);
  var ch2:SoundChannel = s2.play();
  check(ch2 != null, "a second stream returns its own channel");
  ch2.addEventListener(Event.SOUND_COMPLETE, onDone2);
  var t2:int = getTimer();
  while (done2 == 0 && getTimer() - t2 < 3000) st.dispatchFrame();
  check(ev2 == 1, "writing nothing dispatches exactly one event, got " + ev2);
  check(done2 == 1, "the stream ends with SoundChannel.soundComplete");
  check(ch2.position == 0, "a stream that fed nothing ends at position 0");

  // A Sound that has data plays its buffer and never asks for blocks.
  for (var k:int = 0; k < 4096; k++) pcm.writeFloat(0.0);
  pcm.position = 0;
  s3.loadPCMFromByteArray(pcm, 2048, "float", true, 44100);
  s3.addEventListener(SampleDataEvent.SAMPLE_DATA, onLoaded);
  var ch3:SoundChannel = s3.play();
  check(ch3 != null, "a loaded Sound plays");
  var t3:int = getTimer();
  while (getTimer() - t3 < 600) st.dispatchFrame();
  check(ev3 == 0, "a Sound that has data never dispatches sampleData");
  ch3.stop();

  trace("sound-sampledata ok (" + ev1 + " events)");
}
