/*

MIT License

Copyright (c) 2026 PCSX-Redux authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

*/

// MOD replayer for blip.hit, ported from src/mips/modplayer/modplayer.c and
// src/mips/shell/spu.c. Decodes PS1 SPU-ADPCM samples and mixes them in
// software; the shell drives it by jumping between pattern orders.

var MOD_PERIODS=[856,808,762,720,678,640,604,570,538,508,480,453,428,404,381,360,339,320,302,285,269,254,240,226,214,202,190,180,170,160,151,143,135,127,120,113,850,802,757,715,674,637,601,567,535,505,477,450,425,401,379,357,337,318,300,284,268,253,239,225,213,201,189,179,169,159,150,142,134,126,119,113,844,796,752,709,670,632,597,563,532,502,474,447,422,398,376,355,335,316,298,282,266,251,237,224,211,199,188,177,167,158,149,141,133,125,118,112,838,791,746,704,665,628,592,559,528,498,470,444,419,395,373,352,332,314,296,280,264,249,235,222,209,198,187,176,166,157,148,140,132,125,118,111,832,785,741,699,660,623,588,555,524,495,467,441,416,392,370,350,330,312,294,278,262,247,233,220,208,196,185,175,165,156,147,139,131,124,117,110,826,779,736,694,655,619,584,551,520,491,463,437,413,390,368,347,328,309,292,276,260,245,232,219,206,195,184,174,164,155,146,138,130,123,116,109,820,774,730,689,651,614,580,547,516,487,460,434,410,387,365,345,325,307,290,274,258,244,230,217,205,193,183,172,163,154,145,137,129,122,115,109,814,768,725,684,646,610,575,543,513,484,457,431,407,384,363,342,323,305,288,272,256,242,228,216,204,192,181,171,161,152,144,136,128,121,114,108,907,856,808,762,720,678,640,604,570,538,508,480,453,428,404,381,360,339,320,302,285,269,254,240,226,214,202,190,180,170,160,151,143,135,127,120,900,850,802,757,715,675,636,601,567,535,505,477,450,425,401,379,357,337,318,300,284,268,253,238,225,212,200,189,179,169,159,150,142,134,126,119,894,844,796,752,709,670,632,597,563,532,502,474,447,422,398,376,355,335,316,298,282,266,251,237,223,211,199,188,177,167,158,149,141,133,125,118,887,838,791,746,704,665,628,592,559,528,498,470,444,419,395,373,352,332,314,296,280,264,249,235,222,209,198,187,176,166,157,148,140,132,125,118,881,832,785,741,699,660,623,588,555,524,494,467,441,416,392,370,350,330,312,294,278,262,247,233,220,208,196,185,175,165,156,147,139,131,123,117,875,826,779,736,694,655,619,584,551,520,491,463,437,413,390,368,347,328,309,292,276,260,245,232,219,206,195,184,174,164,155,146,138,130,123,116,868,820,774,730,689,651,614,580,547,516,487,460,434,410,387,365,345,325,307,290,274,258,244,230,217,205,193,183,172,163,154,145,137,129,122,115,862,814,768,725,684,646,610,575,543,513,484,457,431,407,384,363,342,323,305,288,272,256,242,228,216,203,192,181,171,161,152,144,136,128,121,114];

// ==================================================================
// audio --- the shell drives a MOD tracker module through the SPU.
// blip.hit is a HIT8 module (8 channels, SPU-ADPCM samples) and each
// shell state jumps the player to a different order:
//   order 0 intro | 1 sustain | 2 ping/idle | 3 outro | 4 error
// ==================================================================

// The module is shipped as a plain file rather than inlined, so it is
// fetched once up front and kept for any later reload.
var moduleBytes = null;
var modulePromise = null;

export function preload(url) {
  if (modulePromise) return modulePromise;
  modulePromise = fetch(url || "blip.hit")
    .then(function (r) {
      if (!r.ok) throw new Error("blip.hit: HTTP " + r.status);
      return r.arrayBuffer();
    })
    .then(function (b) { moduleBytes = new Uint8Array(b); return moduleBytes; });
  return modulePromise;
}

// PS1 SPU ADPCM: 16-byte blocks, 1 header + 1 flag + 14 data = 28 samples
var ADPCM_F0 = [0, 60, 115, 98, 122];
var ADPCM_F1 = [0, 0, -52, -55, -60];

function decodeADPCM(bytes, off, len) {
  var out = new Float32Array((len >> 4) * 28);
  var o = 0, p1 = 0, p2 = 0;
  for (var i = 0; i < len; i += 16) {
    var hdr = bytes[off + i];
    var shift = hdr & 0x0f;
    var filter = (hdr >> 4) & 0x0f;
    var flag = bytes[off + i + 1];
    if (filter > 4) filter = 4;
    if (shift > 12) shift = 9;
    for (var j = 0; j < 28; j++) {
      var byte = bytes[off + i + 2 + (j >> 1)];
      var nib = (j & 1) ? (byte >> 4) : (byte & 0x0f);
      if (nib > 7) nib -= 16;
      var s = (nib << 12) >> shift;
      s += (p1 * ADPCM_F0[filter] + p2 * ADPCM_F1[filter]) >> 6;
      if (s > 32767) s = 32767; else if (s < -32768) s = -32768;
      p2 = p1; p1 = s;
      out[o++] = s / 32768;
    }
    if (flag & 1) break; // end of sample
  }
  return out.subarray(0, o);
}

var Mod = {
  ready: false, channels: 0, songLength: 0, orders: null, data: null,
  patternBase: 1084, samples: [], rowPtr: 0,
  order: 0, pattern: 0, row: 0, speed: 6, tick: 6, bpm: 125,
  changeRowNextTick: 0, nextRow: 0, changeOrderNextTick: 0, nextOrder: 0,
  patternDelay: 0, loopStart: 0, loopCount: 0, ch: []
};

var spuIdleFlag = 1;
var samplesPerTick = 0;

function modSetBPM(bpm, rate) {
  Mod.bpm = bpm;
  // the C derives hblanks-per-tick from the video clock; at 125 BPM that
  // lands on the usual 50 Hz tracker tick, which is what this reproduces
  samplesPerTick = rate / (bpm * 2 / 5);
}

function modLoad(bytes, rate) {
  var s0 = bytes[1080], s1 = bytes[1081], s2 = bytes[1082], s3 = bytes[1083];
  var chans = 0;
  if (s0 === 72 && s1 === 73 && s2 === 84) chans = s3 - 48;        // "HITn"
  else if (s0 === 72 && s1 === 77) chans = (s2 - 48) * 10 + s3 - 48; // "HMnn"
  if (!chans) return false;

  Mod.channels = chans;
  Mod.songLength = bytes[950];
  Mod.orders = bytes.subarray(952, 952 + 128);
  Mod.data = bytes;

  var maxPat = 0;
  for (var i = 0; i < 128; i++) if (bytes[952 + i] > maxPat) maxPat = bytes[952 + i];
  var sampleBase = 1084 + chans * 0x100 * (maxPat + 1);

  Mod.samples = [];
  var addr = 0;
  for (var s = 0; s < 31; s++) {
    var o = 20 + s * 30;
    var len = bytes[o + 22] * 0x100 + bytes[o + 23];
    Mod.samples.push({
      pcm: len ? decodeADPCM(bytes, sampleBase + addr, len) : new Float32Array(0),
      finetune: bytes[o + 24],
      volume: bytes[o + 25]
    });
    addr += len;
  }

  Mod.ch = [];
  for (var c = 0; c < chans; c++) {
    // samplePos mirrors the C's start-address offset; pos is this mixer's
    // own playback cursor. They are deliberately separate -- see modUpdateRow
    Mod.ch.push({ note: 0, period: 0, slideTo: 0, slideSpeed: 0, volume: 0,
                  sampleID: 0, fx: [0, 0, 0, 0], samplePos: 0, pos: 0,
                  playing: false });
  }

  Mod.order = 0;
  Mod.pattern = Mod.orders[0];
  Mod.row = 0;
  Mod.speed = 6;
  Mod.tick = 6;
  Mod.changeRowNextTick = 0;
  Mod.changeOrderNextTick = 0;
  Mod.patternDelay = 0;
  Mod.loopStart = 0;
  Mod.loopCount = 0;
  Mod.rowPtr = Mod.patternBase;
  spuIdleFlag = 1;
  modSetBPM(125, rate);
  Mod.ready = true;
  return true;
}

function modUpdateRow() {
  var chans = Mod.channels;
  if (Mod.changeOrderNextTick) {
    var newOrder = Mod.nextOrder;
    if (newOrder >= Mod.songLength) newOrder = 0;
    Mod.row = 0;
    Mod.order = newOrder;
    Mod.pattern = Mod.orders[newOrder];
  }
  if (Mod.changeRowNextTick) {
    var newRow = (Mod.nextRow >> 4) * 10 + (Mod.nextRow & 0x0f);
    if (newRow >= 64) newRow = 0;
    Mod.row = newRow;
    if (Mod.changeOrderNextTick) {
      if (++Mod.order >= Mod.songLength) Mod.order = 0;
      Mod.pattern = Mod.orders[Mod.order];
    }
  }
  Mod.changeRowNextTick = 0;
  Mod.changeOrderNextTick = 0;
  Mod.rowPtr = Mod.patternBase + Mod.pattern * chans * 0x100 + Mod.row * chans * 4;

  var b = Mod.data, p = Mod.rowPtr;
  for (var c = 0; c < chans; c++) {
    var cd = Mod.ch[c];
    var raw2 = b[p + 2];
    var e23 = b[p + 3];
    var n0 = b[p];
    var sampleID = (n0 & 0xf0) | (raw2 >> 4);
    var e2 = e23 & 0x0f, e3 = e23 >> 4;
    var period = ((n0 & 0x0f) << 8) | b[p + 1];
    var fx = raw2 & 0x0f;
    var vol;

    // The C clears samplePos here, which only affects the address a voice
    // would start from on its next key-on -- it does NOT rewind a voice that
    // is already sounding. Resetting the mixer cursor here instead would
    // restart every ringing sample on each row, and because the sustain
    // clamp re-runs row 59 forever, that turns the hold into a stutter.
    if (fx !== 9) cd.samplePos = 0;
    if (sampleID !== 0) {
      sampleID--;
      cd.sampleID = sampleID;
      vol = Mod.samples[sampleID].volume;
      if (vol > 63) vol = 63;
      cd.volume = vol;
    }
    if (period !== 0) {
      // the original searches 34..0 and can fall off the end at -1
      var idx;
      for (idx = 35; idx--; ) { if (MOD_PERIODS[idx] === period) break; }
      cd.note = idx + Mod.samples[cd.sampleID].finetune * 36;
      if (fx !== 3 && fx !== 5) {
        // this is the SPUKeyOn -- the only thing that restarts a voice
        cd.pos = cd.samplePos;
        cd.playing = Mod.samples[cd.sampleID].pcm.length > 0;
        cd.period = MOD_PERIODS[cd.note];
      }
    }

    switch (fx) {
      case 3: // glissando
        if (e23 !== 0) cd.slideSpeed = e23;
        if (period !== 0) cd.slideTo = MOD_PERIODS[cd.note];
        break;
      case 11: // order jump
        if (!Mod.changeOrderNextTick) { Mod.changeOrderNextTick = 1; Mod.nextOrder = e23; }
        break;
      case 12: // set volume
        vol = e23;
        if (vol > 64) vol = 63;
        cd.volume = vol;
        break;
      case 13: // pattern break
        if (!Mod.changeRowNextTick) { Mod.changeRowNextTick = 1; Mod.nextRow = e23; }
        break;
      case 14: // extended
        if (e3 === 1) { cd.period -= e2; }
        else if (e3 === 2) { cd.period += e2; }
        else if (e3 === 10) { cd.volume = Math.min(63, cd.volume + e2); }
        else if (e3 === 11) { cd.volume = Math.max(0, cd.volume - e2); }
        else if (e3 === 14) { Mod.patternDelay = e2; }
        break;
      case 15: // set speed / tempo
        if (e23 === 0) break;
        if (e23 < 32) Mod.speed = e23;
        else modSetBPM(e23, audioRate);
        break;
    }
    p += 4;
  }
}

function modUpdateEffect() {
  var b = Mod.data, p = Mod.rowPtr;
  for (var c = 0; c < Mod.channels; c++) {
    var cd = Mod.ch[c];
    var e23 = b[p + 3];
    var fx = b[p + 2] & 0x0f;
    var e2 = e23 & 0x0f, e3 = e23 >> 4;
    var np, vol;

    switch (fx) {
      case 0: // arpeggio
        if (e23 === 0) break;
        var at = Mod.tick % 3;
        if (at === 0) np = cd.period;
        else if (at === 1) np = MOD_PERIODS[cd.note + e3];
        else np = MOD_PERIODS[cd.note + e2];
        cd.playPeriod = np;
        break;
      case 1: // portamento up
        np = cd.period - e23;
        if (np < 108) np = 108;
        cd.period = np;
        break;
      case 2: // portamento down
        np = cd.period + e23;
        if (np > 907) np = 907;
        cd.period = np;
        break;
      case 5: // glissando + volume slide
      case 6: // vibrato + volume slide (vibrato itself is unused by blip.hit)
      case 10: // volume slide
        vol = cd.volume;
        // note the quirk: <= 0x10 slides down by the whole byte
        if (e23 <= 0x10) { vol -= e23; if (vol < 0) vol = 0; }
        else { vol += e3; if (vol > 63) vol = 63; }
        cd.volume = vol;
        if (fx !== 5) break;
        /* falls through to the slide for case 5 */
      case 3: // glissando
        np = cd.period;
        if (np < cd.slideTo) { np += cd.slideSpeed; if (np > cd.slideTo) np = cd.slideTo; }
        else if (np > cd.slideTo) { np -= cd.slideSpeed; if (np < cd.slideTo) np = cd.slideTo; }
        cd.period = np;
        break;
      case 14:
        if (e3 === 9) { if (e2 !== 0 && (Mod.tick % e2) === 0) { cd.pos = cd.samplePos; cd.playing = true; } }
        else if (e3 === 12) { if (Mod.tick === e2) cd.volume = 0; }
        break;
    }
    p += 4;
  }
}

function modPoll() {
  var newPatternDelay = Mod.patternDelay;
  for (var c = 0; c < Mod.channels; c++) Mod.ch[c].playPeriod = 0;
  if (++Mod.tick < Mod.speed) {
    modUpdateEffect();
  } else {
    Mod.tick = 0;
    if (newPatternDelay-- === 0) {
      modUpdateRow();
      newPatternDelay = Mod.patternDelay;
      if (++Mod.row >= 64 || Mod.changeRowNextTick) {
        Mod.row = 0;
        if (++Mod.order >= Mod.songLength) Mod.order = 0;
        Mod.pattern = Mod.orders[Mod.order];
      }
    } else {
      modUpdateEffect();
    }
  }
  Mod.patternDelay = newPatternDelay & 0xff;

  // checkSPU() pins the row so a pattern sustains until a state change
  // schedules the next order; without this the song would run away
  if (Mod.order !== 0 && Mod.row === 60) Mod.row = 59;
}

// ---- the spuSchedule* entry points from shell/spu.c ----------------

export function schedulePing() {
  if (!Mod.ready) return;
  if (!spuIdleFlag) return;
  if (Mod.order < 1) return;
  if (Mod.order === 1 && Mod.row < 31) return;
  Mod.changeOrderNextTick = 1; Mod.nextOrder = 2;
}

export function scheduleIdle() {
  if (!Mod.ready) return;
  if (spuIdleFlag) return;
  spuIdleFlag = 1;
  Mod.changeOrderNextTick = 1; Mod.nextOrder = 2;
}

export function scheduleOutro() {
  if (!Mod.ready) return;
  spuIdleFlag = 0;
  if (Mod.order < 1) return;
  if (Mod.order === 1 && Mod.row < 31) return;
  Mod.changeOrderNextTick = 1; Mod.nextOrder = 3;
}

export function scheduleError() {
  if (!Mod.ready) return;
  spuIdleFlag = 0;
  Mod.changeOrderNextTick = 1; Mod.nextOrder = 4;
}

// ---- mixing --------------------------------------------------------

var audioCtx = null, audioNode = null, audioGain = null;
var audioRate = 44100;
var tickCountdown = 0;
var soundOn = false;
var MASTER = 0.30;

function modMix(outL, n) {
  var chans = Mod.channels;
  for (var i = 0; i < n; i++) {
    if (tickCountdown <= 0) { modPoll(); tickCountdown += samplesPerTick; }
    var acc = 0;
    for (var c = 0; c < chans; c++) {
      var cd = Mod.ch[c];
      if (!cd.playing) continue;
      var pcm = Mod.samples[cd.sampleID].pcm;
      var pos = cd.pos;
      var i0 = pos | 0;
      if (i0 >= pcm.length - 1) { cd.playing = false; continue; }
      var f = pos - i0;
      acc += (pcm[i0] * (1 - f) + pcm[i0 + 1] * f) * (cd.volume / 64);
      var period = cd.playPeriod || cd.period;
      if (period > 0) cd.pos = pos + (7093789 / (period * 2)) / audioRate;
    }
    acc *= MASTER;
    // gentle limiter; eight voices can otherwise sum past full scale
    if (acc > 1) acc = 1; else if (acc < -1) acc = -1;
    outL[i] = acc;
    tickCountdown--;
  }
}

function modSilence() {
  for (var c = 0; c < Mod.ch.length; c++) { Mod.ch[c].playing = false; }
}

export function start() {
  if (audioCtx) { audioCtx.resume(); soundOn = true; return Promise.resolve(true); }
  var Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) return Promise.resolve(false);
  // the context has to be constructed inside the user gesture; awaiting the
  // module bytes afterwards is fine
  audioCtx = new Ctor();
  audioRate = audioCtx.sampleRate;
  return preload().then(function () {
    if (!modLoad(moduleBytes, audioRate)) return false;
    tickCountdown = 0;
    audioGain = audioCtx.createGain();
    audioGain.gain.value = 1;
    // this mixer shares the main thread with the render loop, so give it a
    // generous buffer rather than the minimum
    audioNode = audioCtx.createScriptProcessor(4096, 0, 1);
    audioNode.onaudioprocess = function (e) {
      var out = e.outputBuffer.getChannelData(0);
      if (!soundOn || !Mod.ready) { out.fill(0); return; }
      modMix(out, out.length);
    };
    audioNode.connect(audioGain);
    audioGain.connect(audioCtx.destination);
    audioCtx.resume();
    soundOn = true;
    return true;
  });
}

export function stop() { soundOn = false; modSilence(); }

export function restart() {
  if (!audioCtx || !moduleBytes) return;
  modLoad(moduleBytes, audioRate);
  tickCountdown = 0;
}

export function isOn() { return soundOn; }

// what the on-screen readout needs
export function status() {
  return { on: soundOn, ready: Mod.ready, order: Mod.order,
           pattern: Mod.pattern, row: Mod.row };
}
