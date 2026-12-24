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
