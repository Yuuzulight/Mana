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
