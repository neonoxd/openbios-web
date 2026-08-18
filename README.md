# OpenBIOS Cube — web port

[Available on github.io](https://neonoxd.github.io/openbios-web/)

The boot cube from OpenBIOS' shell, running in a browser, with buttons that put
different discs in the drive.

This is a port of [`src/mips/shell`](../src/mips/shell), the binary OpenBIOS
copies to `0x80030000` and jumps to at boot. It follows the C closely rather
than reimplementing the effect: same 24-bit fixed point, same 2048-entry cosine
table built by the same recurrence, same Graham-scan convex hull, same
projection, same CD-ROM state machine, and the real `blip.hit` music.

## Running locally

It has to be served over HTTP. Opening `index.html` straight off disk does not
work at all: browsers refuse ES modules over `file://` on CORS grounds, so
`shell.js` never executes and the page stays blank. Any static server will do:

```bash
python3 -m http.server -d docs 8000
```

Then open `http://localhost:8000/`. If `blip.hit` cannot be fetched for some
other reason the cube still runs and only sound is lost — the Sound button
reports "No sound".


## Controls

Buttons say what is **in the drive**; the state machine decides what the shell
sees. Keys `1`–`4` and `S` do the same.

- **Empty drive** — `GETTN` fails, `discError()` retries about once a second.
  The screen turns red once `s_retries` reaches 10, and at 20 the whole sequence
  restarts, which zeroes the counter and puts it back to blue. It cycles on a
  roughly 23-second period rather than settling.
- **Game disc** — runs the full sequence to `CD_SUCCESS_DATA`, plays the boot
  animation, then hands off to the kernel. Here that just restarts the shell.
- **Unreadable disc** — a bad primary volume descriptor. The sequence loops
  forever, but this path never touches `s_retries`, so the screen never goes
  red. Watch the state readout to see it working.
- **Restart** — reboots the shell from the intro with an empty drive.


## Licence

MIT, same as the rest of PCSX-Redux. `blip.hit` is the module from the OpenBIOS
shell, unmodified.
