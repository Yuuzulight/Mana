---
name: code2video
description: Make silent procedural animations, diagrams or motion graphics from Python or Node and preview them as a contact sheet.
---

Call code2video__render with prompt, language (python or node), script and
width, height, fps, duration matching literal W=640, H=360, FPS=24, DUR=6.
Use one SHOTS table of contiguous [start,end) seconds and scene parameters.
Share draw, clamp and easing helpers. For frame i use t=i/FPS and normalized
shot time. Keep labels inside margins and make the last pose readable.

Use standard libraries only. Emit exactly FPS*DUR frames of packed RGB bytes
(row-major, no alpha or headers) to sys.stdout.buffer.write or process.stdout.write.
No logs, imports of external packages, file paths, CLI, config, network or audio.
Stay below 180 million pixels total and finish within 15 seconds. Windows
uses Mana's AppContainer helper, the running Node executable or local Python
(analysis-python preferred), and host ffmpeg with libx264 and ffprobe.
Use core Python modules only. Docker is optional via MANA_CODE2VIDEO_MODE=docker
with local python:3.12-slim or node:22-slim images. Never bypass isolation.

Call code2video__contact_sheet once with the returned id. Review all nine
tiles together for framing, contrast and continuity if vision is available.
A sheet alone cannot verify smoothness. Report the /videos/<id> link and
distinguish attached previews from completed visual checks.

## Python 2D

Use a bytearray and slice fills for inexpensive horizontal spans.

```python
import sys
W,H,FPS,DUR=640,360,24,6
SHOTS=[(0,3,60,520),(3,6,520,60)]
def ease(u): return u*u*(3-2*u)
def draw(x):
    frame=bytearray(b'\x10\x18\x28'*(W*H))
    for y in range(150,210):
        k=3*(y*W+x)
        frame[k:k+180]=b'\x60\xee\xcc'*60
    return frame
for i in range(FPS*DUR):
    t=i/FPS
    a,b,x,z=next(s for s in SHOTS if s[0]<=t<s[1])
    sys.stdout.buffer.write(draw(round(x+(z-x)*ease((t-a)/(b-a)))))
```

## Node canvas

Use a software canvas backed by a Buffer. Respect stdout backpressure.

```js
const W=640,H=360,FPS=24,DUR=6;
const SHOTS=[[0,3,60,520],[3,6,520,60]];
const ease=u=>u*u*(3-2*u);
function draw(x) {
  const pixels=Buffer.alloc(W*H*3,Buffer.from([16,24,40]));
  for(let y=150;y<210;y++) {
    const k=3*(y*W+x);
    pixels.fill(Buffer.from([96,238,204]),k,k+180);
  }
  return pixels;
}
(async()=>{
  for(let i=0;i<FPS*DUR;i++) {
    const t=i/FPS;
    const [a,b,x,z]=SHOTS.find(([a,b])=>a<=t&&t<b);
    const frame=draw(Math.round(x+(z-x)*ease((t-a)/(b-a))));
    if(!process.stdout.write(frame)) await require('events').once(process.stdout,'drain');
  }
})();
```

## Audio timing

The renderer accepts RGB frames only. Keep the MP4 silent. For supplied
timing cues, put shot boundaries in SHOTS using seconds and round each cue
to the nearest frame. Leave any requested audio editing to a separate tool.
Check all shots in one contact sheet. It cannot establish audio sync.
