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

// The OpenBIOS boot cube, ported from src/mips/shell (main.c, math.c, dcos.c,
// hull.c, gpu.c, cdrom.c). Fixed-point maths, projection, the convex-hull
// flash and the CD-ROM state machine all follow the C closely; the buttons
// stand in for what is actually in the drive.

import * as mod from "./modplayer.js";

// ------------------------------------------------------------------
// fixed point --- ONE is 2^24, matching src/mips/shell/math.h
// ------------------------------------------------------------------

var ONE = 16777216;
var DC_2PI = 2048, DC_PI = 1024, DC_PI2 = 512, DC_PI4 = 256;

// C's arithmetic >> on a signed value floors, and Math.floor matches that
// for the negative case too. Products stay under 2^53 so doubles are exact.
function dMul(a, b) { return Math.floor(a * b / ONE); }

function dDiv(a, b) {
  var s = 1;
  if (a < 0) { a = -a; s = -1; }
  if (b < 0) { b = -b; s = -s; }
  return Math.floor(a * ONE / b) * s;
}

function lerpU(s, d, p) { return Math.floor((s * (256 - p) + d * p) / 256); }
function lerpD(s, d, p) { return dMul(s, ONE - p) + dMul(d, p); }

function lerpC(s, d, p) {
  return { r: lerpU(s.r, d.r, p), g: lerpU(s.g, d.g, p), b: lerpU(s.b, d.b, p) };
}

var cosTable = new Int32Array(512);

function generateCosTable() {
  // f(n) = 2 * f(1) * f(n - 1) - f(n - 2), seeded with 2^24 * cos(2pi/2048)
  cosTable[0] = ONE;
  var C = 16777137;
  cosTable[1] = C;
  for (var i = 2; i < 511; i++) {
    cosTable[i] = Math.floor(C * cosTable[i - 1] / 8388608) - cosTable[i - 2];
  }
  // the approximation is a touch steep and would go slightly negative here
  cosTable[511] = 0;
}

function dCos(t) {
  t = ((t % DC_2PI) + DC_2PI) % DC_2PI;
  if (t < DC_PI2) return cosTable[t];
  if (t < DC_PI) return -cosTable[DC_PI - 1 - t];
  if (t < DC_PI + DC_PI2) return -cosTable[t - DC_PI];
  return cosTable[DC_2PI - 1 - t];
}

function dSin(t) {
  t = ((t % DC_2PI) + DC_2PI) % DC_2PI;
  if (t < DC_PI2) return dCos(t + DC_2PI - DC_PI2);
  return dCos(t - DC_PI2);
}

// ------------------------------------------------------------------
// 3x3 matrices, row-major triples of {x,y,z} like struct Matrix3D
// ------------------------------------------------------------------

var AXIS_X = 0, AXIS_Y = 1, AXIS_Z = 2;

function mat3() {
  return [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }];
}

function rotationMatrix3D(m, t, axis) {
  var s = dSin(t), c = dCos(t);
  if (axis === AXIS_X) {
    m[0].x = ONE; m[0].y = 0;   m[0].z = 0;
    m[1].x = 0;   m[1].y = c;   m[1].z = s;
    m[2].x = 0;   m[2].y = -s;  m[2].z = c;
  } else if (axis === AXIS_Y) {
    m[0].x = c;   m[0].y = 0;   m[0].z = -s;
    m[1].x = 0;   m[1].y = ONE; m[1].z = 0;
    m[2].x = s;   m[2].y = 0;   m[2].z = c;
  } else {
    m[0].x = c;   m[0].y = s;   m[0].z = 0;
    m[1].x = -s;  m[1].y = c;   m[1].z = 0;
    m[2].x = 0;   m[2].y = 0;   m[2].z = ONE;
  }
}

function multiplyMatrix3D(m1, m2, out) {
  var r = [];
  for (var i = 0; i < 3; i++) {
    r.push({
      x: dMul(m1[0].x, m2[i].x) + dMul(m1[1].x, m2[i].y) + dMul(m1[2].x, m2[i].z),
      y: dMul(m1[0].y, m2[i].x) + dMul(m1[1].y, m2[i].y) + dMul(m1[2].y, m2[i].z),
      z: dMul(m1[0].z, m2[i].x) + dMul(m1[1].z, m2[i].y) + dMul(m1[2].z, m2[i].z)
    });
  }
  for (var j = 0; j < 3; j++) { out[j].x = r[j].x; out[j].y = r[j].y; out[j].z = r[j].z; }
}

function scaleMatrix3D(m, s) {
  for (var i = 0; i < 3; i++) {
    m[i].x = dMul(m[i].x, s);
    m[i].y = dMul(m[i].y, s);
    m[i].z = dMul(m[i].z, s);
  }
}

function matrixVertexMul3D(m, v, out) {
  var x = v.x, y = v.y, z = v.z;
  out.x = dMul(x, m[0].x) + dMul(y, m[0].y) + dMul(z, m[0].z);
  out.y = dMul(x, m[1].x) + dMul(y, m[1].y) + dMul(z, m[1].z);
  out.z = dMul(x, m[2].x) + dMul(y, m[2].y) + dMul(z, m[2].z);
}

function matrixVertexMul3Dz(m, v) {
  return dMul(v.x, m[2].x) + dMul(v.y, m[2].y) + dMul(v.z, m[2].z);
}

// ------------------------------------------------------------------
// convex hull --- Graham scan, ported as-is including the sort
// ------------------------------------------------------------------

function hullSwap(v, i, j) { var t = v[i]; v[i] = v[j]; v[j] = t; }

function orientation(p, q, r) {
  var px = p.x >> 17, py = p.y >> 17;
  var qx = q.x >> 17, qy = q.y >> 17;
  var rx = r.x >> 17, ry = r.y >> 17;
  var val = (qy - py) * (rx - qx) - (qx - px) * (ry - qy);
  if (val === 0) return 0;
  return val > 0 ? 1 : -1;
}

function distSq(p1, p2) {
  var dx = (p1.x >> 17) - (p2.x >> 17);
  var dy = (p1.y >> 17) - (p2.y >> 17);
  return dx * dx + dy * dy;
}

function hullCompare(v, i, j) {
  if (i === j) return 0;
  var o = orientation(v[0], v[i], v[j]);
  if (o === 0) return distSq(v[0], v[j]) >= distSq(v[0], v[i]) ? -1 : 1;
  return o;
}

function hullSort(v, base, nmemb) {
  while (nmemb > 1) {
    var a = 0, b = nmemb - 1, c = Math.floor((a + b) / 2);
    for (;;) {
      while (hullCompare(v, base + c, base + a) > 0) a++;
      while (hullCompare(v, base + c, base + b) < 0) b--;
      if (a >= b) break;
      hullSwap(v, base + a, base + b);
      if (c === a) c = b; else if (c === b) c = a;
      a++; b--;
    }
    b++;
    if (b < nmemb - b) { hullSort(v, base, b); base = base + b; nmemb = nmemb - b; }
    else { hullSort(v, base + b, nmemb - b); nmemb = b; }
  }
}

// v is the flat 16-slot array: 0..7 are the cube, 8..15 receive the hull.
function convexHull(v, n) {
  var ymin = v[0].y, min = 0, i, m;
  for (i = 1; i < n; i++) {
    if (v[i].y < ymin || (v[i].y === ymin && v[i].x < v[min].x)) { ymin = v[i].y; min = i; }
  }
  hullSwap(v, 0, min);
  if (n > 1) hullSort(v, 1, n - 1);
  m = 1;
  for (i = 1; i < n; i++) {
    while (i < n - 1 && orientation(v[0], v[i], v[i + 1]) === 0) i++;
    v[m++] = { x: v[i].x, y: v[i].y };
  }
  n = m;
  if (n < 3) return n;
  v[8] = { x: v[0].x, y: v[0].y };
  v[9] = { x: v[1].x, y: v[1].y };
  v[10] = { x: v[2].x, y: v[2].y };
  m = 2;
  for (i = 3; i < n; i++) {
    // the original can walk m below zero on degenerate input; the flat array
    // makes that read the same slots C would, but guard the loop regardless
    var guard = 0;
    while (orientation(v[8 + m - 1], v[8 + m], v[i]) >= 0 && guard++ < 64) m--;
    v[8 + ++m] = { x: v[i].x, y: v[i].y };
  }
  return ++m;
}

// ------------------------------------------------------------------
// the model
// ------------------------------------------------------------------

var modelVertices = [
  { x: ONE, y: ONE, z: ONE },   { x: -ONE, y: ONE, z: ONE },
  { x: -ONE, y: -ONE, z: ONE }, { x: ONE, y: -ONE, z: ONE },
  { x: ONE, y: ONE, z: -ONE },  { x: -ONE, y: ONE, z: -ONE },
  { x: -ONE, y: -ONE, z: -ONE },{ x: ONE, y: -ONE, z: -ONE }
];

var modelQuads = [
  [0, 1, 2, 3], [0, 4, 5, 1], [0, 3, 7, 4],
  [4, 7, 6, 5], [2, 6, 7, 3], [1, 5, 6, 2]
];

var modelNormals = [
  { x: 0, y: 0, z: ONE }, { x: 0, y: ONE, z: 0 }, { x: ONE, y: 0, z: 0 },
  { x: 0, y: 0, z: -ONE }, { x: 0, y: -ONE, z: 0 }, { x: -ONE, y: 0, z: 0 }
];

// ------------------------------------------------------------------
// palette --- straight out of shell/main.c
// ------------------------------------------------------------------

var C_BLACK = { r: 0, g: 0, b: 0 };
var C_WHITE = { r: 255, g: 255, b: 255 };
var C_BG_IDLE = { r: 0, g: 64, b: 91 };
var C_FG_IDLE = { r: 156, g: 220, b: 218 };
var C_BG_ERROR = { r: 60, g: 18, b: 0 };
var C_FG_ERROR = { r: 220, g: 156, b: 156 };
var C_BG_SUCCESS = { r: 36, g: 91, b: 0 };
var C_FG_SUCCESS = { r: 152, g: 224, b: 155 };

var FPS = 60; // NTSC; PAL would be 50 and shifts every timing below

var X_ROT_IDLE = Math.floor(3 * ONE / (2 * DC_2PI));
var Y_ROT_IDLE = Math.floor(4 * ONE / (3 * DC_2PI));
var Z_ROT_IDLE = Math.floor(ONE / DC_2PI);
var X_ROT_ERROR = 0;
var Y_ROT_ERROR = Math.floor(ONE / (DC_2PI * 3));
var Z_ROT_ERROR = 0;

var F = ONE * 12; // focal distance for the perspective divide

// ------------------------------------------------------------------
// mutable shell state
// ------------------------------------------------------------------

var R, lerps, v, n, hull, hullFrame, frameCounter, phase, quarterSecLerpSpeed;
var xRot, yRot, zRot, xRotAccel, yRotAccel, zRotAccel;
var scheduleBoot, bootFrames, wasError, wasSuccess, exited, exitHoldFrames;

// ------------------------------------------------------------------
// CD-ROM --- a model of the state machine in shell/cdrom.c. The
// buttons say what is in the drive; the machine decides what the shell
// sees, so a missing disc retries forever instead of latching.
// ------------------------------------------------------------------

var DISC_NONE = "none", DISC_BAD = "bad", DISC_GAME = "game";
var disc = DISC_NONE;

var cdState = "CD_RESET", cdRetries = 0, cdWait = 0, cdStep = 0;

// frames spent in each transient state; the real ones are interrupt
// driven and far quicker, this just makes the sequence legible
var CD_STEP = 5;

function initCD() { cdState = "CD_RESET"; cdWait = 0; cdStep = 0; }

function discError() {
  // straight out of discError(): the counter climbs, and only once it
  // reaches 20 does the whole sequence start over
  if (cdRetries++ === 20) cdState = "CD_RESET";
  cdWait = 1;
}

function isCDError() { return cdState === "CD_ERROR" || cdRetries >= 10; }
function isCDSuccess() { return cdState === "CD_SUCCESS_DATA"; }

function checkCD(fps) {
  if (cdState === "CD_SUCCESS_DATA") return;

  if (cdWait) {
    // the retry is gated by roughly a second, as in checkCD()
    if (fps !== 0 && cdWait++ >= fps) {
      cdWait = 0;
      cdStep = 0;
      if (cdState === "CD_RESET" || cdState === "CD_INIT") initCD();
    }
    return;
  }

  if (++cdStep < CD_STEP) return;
  cdStep = 0;

  switch (cdState) {
    // complete() clears the retry counter on these two transitions,
    // which is the only thing that ever gets the shell out of the red
    case "CD_RESET": cdState = "CD_INIT"; cdRetries = 0; break;
    case "CD_INIT": cdState = "CD_GETTN"; cdRetries = 0; break;
    case "CD_GETTN":
      if (disc === DISC_NONE) discError();
      else cdState = "CD_GETID";
      break;
    case "CD_GETID": cdState = "CD_SETMODE"; break;
    case "CD_SETMODE": cdState = "CD_SETLOC_TO_PVD"; break;
    case "CD_SETLOC_TO_PVD": cdState = "CD_READ_PVD"; break;
    case "CD_READ_PVD": cdState = "CD_READ_PVD_DMA"; break;
    case "CD_READ_PVD_DMA": cdState = "CD_READ_PVD_PAUSE"; break;
    case "CD_READ_PVD_PAUSE":
      if (disc === DISC_BAD) {
        // "invalid CD inserted - replace to continue". Note this path
        // leaves s_retries alone, so the shell never actually goes red
        // for a bad disc -- it just loops the sequence forever.
        cdState = "CD_RESET";
        cdWait = 1;
      } else cdState = "CD_SETLOC_TO_ROOT";
      break;
    case "CD_SETLOC_TO_ROOT": cdState = "CD_READ_ROOT"; break;
    case "CD_READ_ROOT": cdState = "CD_READ_ROOT_DMA"; break;
    case "CD_READ_ROOT_DMA": cdState = "CD_READ_ROOT_PAUSE"; break;
    case "CD_READ_ROOT_PAUSE": cdState = "CD_SUCCESS_DATA"; break;
  }
}

var LERP_TO_IDLE = 0, LERP_TO_SUCCESS = 1, LERP_TO_ERROR = 2,
    LERP_TO_OUTRO = 3, LERP_TO_BLACK = 4;

function reset() {
  R = {
    bg: C_BLACK, fg: C_BLACK, black: C_BLACK,
    xRotSpeed: X_ROT_IDLE, yRotSpeed: Y_ROT_IDLE, zRotSpeed: Z_ROT_IDLE,
    scale: ONE
  };

  lerps = [
    { key: "bg",        type: "C", s: C_BLACK, d: C_BLACK, p: 0, speed: 0 },
    { key: "fg",        type: "C", s: C_BLACK, d: C_BLACK, p: 0, speed: 0 },
    { key: "black",     type: "C", s: C_BLACK, d: C_BLACK, p: 0, speed: 0 },
    { key: "xRotSpeed", type: "D", s: 0, d: 0, p: 0, speed: 0 },
    { key: "yRotSpeed", type: "D", s: 0, d: 0, p: 0, speed: 0 },
    { key: "zRotSpeed", type: "D", s: 0, d: 0, p: 0, speed: 0 },
    { key: "scale",     type: "D", s: ONE, d: ONE >> 3, p: 0, speed: 0 }
  ];

  v = [];
  for (var i = 0; i < 16; i++) v.push({ x: 0, y: 0 });
  n = new Array(6).fill(0);

  hull = 0;
  hullFrame = 0;
  frameCounter = 0;
  phase = 0;
  quarterSecLerpSpeed = Math.floor(4 * ONE / FPS);

  xRot = 0; yRot = 0; zRot = Math.floor(ONE / 8);
  xRotAccel = 0; yRotAccel = 0; zRotAccel = 0;

  scheduleBoot = 0;
  bootFrames = 0;
  wasError = 0;
  wasSuccess = 0;
  exited = false;
  exitHoldFrames = 0;

  // a fresh boot starts with an empty drive, so a game that just booted
  // does not immediately boot again on the auto-restart
  disc = DISC_NONE;
  cdState = "CD_RESET";
  cdRetries = 0;
  cdWait = 0;
  cdStep = 0;

  startLerp(LERP_TO_IDLE);
  mod.restart(); // initSPU() reloads the module, so the intro replays
  syncButtons();
}

function applyLerps() {
  for (var i = 0; i < lerps.length; i++) {
    var l = lerps[i];
    if (l.speed === 0) continue;
    var p = l.p;
    if (p >= ONE) l.speed = 0;
    if (l.type === "C") R[l.key] = lerpC(l.s, l.d, p >> 16);
    else R[l.key] = lerpD(l.s, l.d, p);
    p += l.speed;
    if (p > ONE) p = ONE;
    l.p = p;
  }
}

function startLerp(id) {
  // note: index 6 (scale) keeps its position across calls, exactly as in C
  for (var i = 0; i <= 5; i++) lerps[i].p = 0;
  lerps[0].speed = lerps[1].speed = lerps[3].speed =
    lerps[4].speed = lerps[5].speed = quarterSecLerpSpeed;

  lerps[0].s = R.bg;
  lerps[1].s = R.fg;
  lerps[2].s = R.black;
  lerps[3].s = R.xRotSpeed;
  lerps[4].s = R.yRotSpeed;
  lerps[5].s = R.zRotSpeed;

  if (id === LERP_TO_IDLE) {
    lerps[0].d = C_BG_IDLE; lerps[1].d = C_FG_IDLE;
    lerps[3].d = X_ROT_IDLE; lerps[4].d = Y_ROT_IDLE; lerps[5].d = Z_ROT_IDLE;
  } else if (id === LERP_TO_SUCCESS) {
    lerps[0].d = C_BG_SUCCESS; lerps[1].d = C_FG_SUCCESS;
    lerps[3].d = X_ROT_IDLE; lerps[4].d = Y_ROT_IDLE; lerps[5].d = Z_ROT_IDLE;
  } else if (id === LERP_TO_ERROR) {
    lerps[0].d = C_BG_ERROR; lerps[1].d = C_FG_ERROR;
    lerps[3].d = X_ROT_ERROR; lerps[4].d = Y_ROT_ERROR; lerps[5].d = Z_ROT_ERROR;
  } else if (id === LERP_TO_OUTRO) {
    lerps[0].d = C_WHITE; lerps[1].d = C_WHITE; lerps[2].d = C_WHITE;
    lerps[0].speed = lerps[1].speed = lerps[2].speed = lerps[6].speed =
      quarterSecLerpSpeed >> 2;
    lerps[3].speed = lerps[4].speed = lerps[5].speed = 0;
  } else if (id === LERP_TO_BLACK) {
    lerps[0].d = C_BLACK; lerps[1].d = C_BLACK; lerps[2].d = C_BLACK;
    lerps[0].speed = lerps[1].speed = lerps[2].speed = quarterSecLerpSpeed >> 2;
  }
}

function calculateFrame() {
  var counter = frameCounter++;
  if (counter === FPS) phase = 1;
  var ph = phase;

  if ((counter + 4 * FPS) % (5 * FPS) === 1) {
    hullFrame = 0;
    hull = convexHull(v, 8);
    mod.schedulePing();
  }

  var transform = mat3();
  if (ph === 0) {
    var angle = DC_2PI - lerpU(0, DC_PI2 + DC_PI4, Math.floor(counter * 256 / FPS));
    var s = lerpD(Math.floor(1.58 * ONE), ONE, Math.floor(counter * ONE / FPS));
    rotationMatrix3D(transform, angle, AXIS_Z);
    scaleMatrix3D(transform, s);
  } else {
    var rot = mat3();
    rotationMatrix3D(transform, zRot >> 13, AXIS_Z);
    rotationMatrix3D(rot, xRot >> 13, AXIS_X);
    multiplyMatrix3D(transform, rot, transform);
    rotationMatrix3D(rot, yRot >> 13, AXIS_Y);
    multiplyMatrix3D(transform, rot, transform);
    scaleMatrix3D(transform, R.scale);

    xRot += R.xRotSpeed; yRot += R.yRotSpeed; zRot += R.zRotSpeed;
    R.xRotSpeed += xRotAccel; R.yRotSpeed += yRotAccel; R.zRotSpeed += zRotAccel;
    while (xRot >= ONE) xRot -= ONE;
    while (yRot >= ONE) yRot -= ONE;
    while (zRot >= ONE) zRot -= ONE;
    while (xRot < 0) xRot += ONE;
    while (yRot < 0) yRot += ONE;
    while (zRot < 0) zRot += ONE;
  }

  var out = { x: 0, y: 0, z: 0 };
  for (var i = 0; i < 8; i++) {
    matrixVertexMul3D(transform, modelVertices[i], out);
    if (ph === 0) {
      v[i] = { x: out.x, y: out.y };
    } else {
      var d = dDiv(F, F + ONE - out.z);
      v[i] = { x: dMul(out.x, d), y: dMul(out.y, d) };
    }
  }

  if (ph === 0) {
    n[0] = ONE;
    for (var j = 1; j < 6; j++) n[j] = -ONE;
  } else {
    for (var k = 0; k < 6; k++) n[k] = matrixVertexMul3Dz(transform, modelNormals[k]);
  }
}

// ------------------------------------------------------------------
// rasterization --- stands in for the GPU command stream
// ------------------------------------------------------------------

var WIDTH = 640, HEIGHT = 480;
var canvas = document.getElementById("screen");
var ctx = canvas.getContext("2d", { alpha: false });

// sendGPUVertex: >> 17 rather than >> 24, so a unit cube lands as 256px
function px(vert) {
  var x = vert.x >> 17;
  var y = vert.y >> 17;
  y = Math.trunc(y * HEIGHT * 4 / (WIDTH * 3)); // exactly 1:1 at 640x480
  return { x: x + WIDTH / 2, y: y + HEIGHT / 2 };
}

function css(c) { return "rgb(" + c.r + "," + c.g + "," + c.b + ")"; }

function render() {
  if (hull) {
    var counter = hullFrame++;
    var p = Math.floor(counter * 256 * 3 / (2 * FPS));
    if (p > 256) p = 256; // only reachable at 50Hz, where C would wrap unsigned
    var c = lerpC(R.fg, R.bg, p);
    var s = lerpD(ONE, Math.floor(1.75 * ONE), Math.floor(counter * ONE * 3 / (2 * FPS)));

    ctx.strokeStyle = css(c);
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (var i = 0; i < hull; i++) {
      var scaled = { x: dMul(v[i + 8].x, s), y: dMul(v[i + 8].y, s) };
      var q = px(scaled);
      if (i === 0) ctx.moveTo(q.x + 0.5, q.y + 0.5);
      else ctx.lineTo(q.x + 0.5, q.y + 0.5);
    }
    ctx.closePath();
    ctx.stroke();

    if (counter >= 40) hull = 0;
  }

  var faces = [];
  for (var f = 0; f < 6; f++) {
    if (n[f] <= 0) continue;
    faces.push(f);
  }
  // painter's order: most edge-on first
  faces.sort(function (a, b) { return n[a] - n[b]; });

  for (var j = 0; j < faces.length; j++) {
    var face = faces[j];
    var shade = n[face] >> 16;
    if (shade > 256) shade = 256;
    ctx.fillStyle = css(lerpC(R.black, R.fg, shade));
    var quad = modelQuads[face];
    // The GPU is fed q0,q1,q3,q2 -- that is strip order, tessellating into
    // triangles (q0,q1,q3) and (q1,q3,q2). Walking that same sequence as a
    // path would self-intersect into a bowtie and drop half the face, so
    // trace the quad in its cyclic order instead; c_modelQuads is already
    // wound consistently, and the projected face is convex either way.
    ctx.beginPath();
    for (var k = 0; k < 4; k++) {
      var q2 = px(v[quad[k]]);
      if (k === 0) ctx.moveTo(q2.x, q2.y);
      else ctx.lineTo(q2.x, q2.y);
    }
    ctx.closePath();
    ctx.fill();
  }
}

function flip() {
  ctx.fillStyle = css(R.bg);
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
}

// ------------------------------------------------------------------
// readout
// ------------------------------------------------------------------

var el = {
  state: document.getElementById("r-state"),
  phase: document.getElementById("r-phase"),
  frame: document.getElementById("r-frame"),
  retries: document.getElementById("r-retries"),
  bg: document.getElementById("r-bg"),
  fg: document.getElementById("r-fg"),
  swBg: document.getElementById("r-sw-bg"),
  swFg: document.getElementById("r-sw-fg"),
  mod: document.getElementById("r-mod")
};

function hex(c) {
  function h(x) { return ("0" + x.toString(16)).slice(-2); }
  return "#" + h(c.r) + h(c.g) + h(c.b);
}

function updateReadout() {
  el.state.textContent = exited ? "SHELL EXITED" : cdState;
  el.phase.textContent = exited
    ? "— gameMainThunk()"
    : (phase + " — " + (phase === 0 ? "intro" : "cube"));
  el.frame.textContent = ("00000" + frameCounter).slice(-5);
  el.retries.textContent = cdRetries + (cdRetries >= 10 ? "  (>= 10, error)" : "");
  el.retries.className = cdRetries >= 10 ? "hot" : "";
  el.bg.textContent = hex(R.bg);
  el.fg.textContent = hex(R.fg);
  el.swBg.style.background = css(R.bg);
  el.swFg.style.background = css(R.fg);
  var ms = mod.status();
  el.mod.textContent = (ms.on && ms.ready)
    ? ("ord " + ms.order + " / pat " + ms.pattern + " / row " +
       ("0" + ms.row).slice(-2))
    : "silent";
}

// ------------------------------------------------------------------
// the buttons standing in for shell/cdrom.c
// ------------------------------------------------------------------

var buttons = {
  error: document.getElementById("k-error"),
  data: document.getElementById("k-data"),
  audio: document.getElementById("k-audio"),
  reset: document.getElementById("k-reset"),
  sound: document.getElementById("k-sound")
};
var soundLabel = document.getElementById("k-sound-label");

function paintSoundButton(ok) {
  var on = mod.isOn();
  soundLabel.textContent = ok === false ? "No sound" : (on ? "Sound on" : "Sound off");
  buttons.sound.setAttribute("aria-pressed", String(on));
}

function toggleSound() {
  if (mod.isOn()) { mod.stop(); paintSoundButton(); return; }
  // start() resolves false if the module could not be fetched, which is what
  // happens when the page is opened straight off disk instead of served
  mod.start().then(paintSoundButton, function () { paintSoundButton(false); });
}

buttons.sound.addEventListener("click", toggleSound);

function syncButtons() {
  buttons.error.setAttribute("aria-pressed", String(disc === DISC_NONE));
  buttons.data.setAttribute("aria-pressed", String(disc === DISC_GAME));
  buttons.audio.setAttribute("aria-pressed", String(disc === DISC_BAD));
}

// swapping the disc does not reset the machine; the next command in the
// sequence simply sees whatever is in the drive now, as on hardware
function setDisc(d) {
  if (exited) return;
  disc = d;
  syncButtons();
}

buttons.error.addEventListener("click", function () { setDisc(DISC_NONE); });
buttons.data.addEventListener("click", function () { setDisc(DISC_GAME); });
buttons.audio.addEventListener("click", function () { setDisc(DISC_BAD); });
buttons.reset.addEventListener("click", function () { reset(); });

document.addEventListener("keydown", function (e) {
  if (e.key === "1") buttons.error.click();
  else if (e.key === "2") buttons.data.click();
  else if (e.key === "3") buttons.audio.click();
  else if (e.key === "4") buttons.reset.click();
  else if (e.key === "s" || e.key === "S") buttons.sound.click();
});

// ------------------------------------------------------------------
// main loop --- mirrors the while(1) in shell/main.c
// ------------------------------------------------------------------

function step() {
  if (exited) {
    // the real shell returns here and the kernel execs the game; hold the
    // black frame for a beat, then start over
    if (++exitHoldFrames > FPS * 1.5) reset();
    return;
  }

  if (scheduleBoot && phase !== 0) {
    var bf = bootFrames++;
    if (bf === 0) {
      startLerp(LERP_TO_SUCCESS);
      xRotAccel = yRotAccel = zRotAccel = 2503;
    } else if (bf === FPS) {
      mod.scheduleOutro();
      startLerp(LERP_TO_OUTRO);
    } else if (bf === FPS * 2) {
      startLerp(LERP_TO_BLACK);
    } else if (bf === FPS * 4) {
      exited = true;
      exitHoldFrames = 0;
      return;
    }
  }

  applyLerps();
  calculateFrame();

  checkCD(FPS);

  var isError = isCDError();
  var isSuccess = isCDSuccess();

  if (isError && !wasError) {
    wasError = 1;
    mod.scheduleError();
    startLerp(LERP_TO_ERROR);
  } else if (isSuccess && !wasSuccess) {
    wasSuccess = 1;
    scheduleBoot = 1;
  } else if (!isError && wasError) {
    wasError = 0;
    mod.scheduleIdle();
    startLerp(LERP_TO_IDLE);
  }

  flip();
  render();
}

var last = 0, acc = 0, readoutDivider = 0;
var FRAME_MS = 1000 / FPS;

function loop(now) {
  if (!last) last = now;
  acc += now - last;
  last = now;
  if (acc > 250) acc = 250; // don't spiral after a background tab
  var ran = false;
  while (acc >= FRAME_MS) {
    acc -= FRAME_MS;
    step();
    ran = true;
  }
  // the readout writes several DOM nodes; at 60 Hz that is enough style
  // recalc to disturb the main-thread audio mixer, and it is unreadable
  // that fast anyway, so refresh it about ten times a second
  if (ran && ++readoutDivider >= 6) { readoutDivider = 0; updateReadout(); }
  requestAnimationFrame(loop);
}

generateCosTable();
reset();
flip();
requestAnimationFrame(loop);

mod.preload();
