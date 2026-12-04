# Our own Live2D physics (#1618)

`CubismPhysics.cs` is a port of the Cubism Framework's physics, and the
Framework's licence forbids porting it. This is the spec for the replacement:
a hair and clothing simulation of our own that reads a model's
`.physics3.json` and drives the model through `CubismModel`'s parameter API.

## Clean-room rules

- **Sources allowed:** the `physics3.json` JSON schema in
  [Live2D/CubismSpecs](https://github.com/Live2D/CubismSpecs/blob/master/FileFormats/physics3.json.md),
  Live2D's [Editor manual on physics](https://docs.live2d.com/en/cubism-editor-manual/physical-operation-setting/)
  and [SDK manual on physics](https://docs.live2d.com/en/cubism-sdk-manual/physics/),
  and real `.physics3.json` files (they're the artist's data).
- **Never opened** while writing this spec or the new code:
  `windows-native-launcher/Live2D/CubismPhysics.cs`, `CubismPhysicsTests.cs`,
  or any Cubism Framework source.
- The maths below is a plain Verlet rope with damping, a textbook technique.
  It is not meant to match Cubism Viewer frame for frame, so sway will be
  tuned by eye on Mana's model.

## What the file gives us

Each entry of `PhysicsSettings` is one swinging thing (a lock of hair, a
ribbon). It has:

| Field | Meaning (from the manual) | How we use it |
|---|---|---|
| `Input[]`: `Source.Id`, `Weight`, `Type`, `Reflect` | Which model parameters make it swing (head angle, body angle), how strongly (0–100 %), as sideways (`X`), vertical (`Y`) or tilt (`Angle`) movement, and whether to invert | Moves and tilts the root of the chain |
| `Normalization.Position` / `.Angle`: `Minimum`, `Default`, `Maximum` | The range inputs are mapped into | Input parameter range → this range |
| `Vertices[]`: `Position`, `Radius` | The pendulum chain: vertex 0 is the root, each next one hangs from the one before; `Radius` is the link length | Rest shape and link lengths |
| `Vertices[].Mobility` | "Ease of swinging": bigger swings more; 0.7–0.99 is typical | How much velocity a vertex keeps each step |
| `Vertices[].Delay` | "Reaction time": 1 is normal, above 1 reacts quicker to its parent | Scales that vertex's time step |
| `Vertices[].Acceleration` | Overall acceleration. **Assumed** to be the manual's "speed of convergence" (1 normal, above 1 settles faster); the schema doesn't name it that way | Raises the damping |
| `Output[]`: `Destination.Id`, `VertexIndex`, `Scale`, `Weight`, `Type`, `Reflect` | Which parameter to move, from which vertex, how much, how strongly (0–100 %), as sideways (`X`) or angle (`Angle`), and whether to invert | Written back into the model |
| `Meta.EffectiveForces.Gravity` / `.Wind` | Gravity (usually `{0, 1}`, so +Y is down) and wind | Constant forces on every vertex |
| `Meta.Fps` (optional) | Physics update rate | Our fixed step rate; 60 when missing |

Sources or destinations whose `Target` isn't `"Parameter"`, or whose
parameter the model doesn't have, are skipped, as are outputs whose
`VertexIndex` isn't 1 or more and inside the chain. Model files come from
anywhere, so loading refuses a file with more than 4,096 vertices in total.
A missing physics file, or one that fails to load, means no physics (as
today).

## The simulation

All positions are in the setting's own 2D space, in the units of
`Position` and `Radius`.

**1. Read the inputs** (once per `Evaluate`). For each input, map the source
parameter's current value from its model range (`min`, `default`, `max`)
onto the setting's normalization range (`Position` for `X`/`Y`, `Angle` for
`Angle`), piecewise around the defaults:

```
above default: n = nDef + (v - def) / (max - def) * (nMax - nDef)
below default: n = nDef - (def - v) / (def - min) * (nDef - nMin)
zero-width side: n = nDef
```

Multiply by `Weight / 100`, negate if `Reflect`, and add it to the root's
`X` offset, `Y` offset or tilt (degrees) by `Type`.

**2. Step at a fixed rate.** Add the frame's `dt` to an accumulator and run
whole steps of `h = 1 / Fps`. At most 5 steps per frame: if more time than
that piled up (a hitch, the window hidden), drop the rest so the chain doesn't
explode. A `dt` over 1 s resets the chain to rest.

**3. One step.** The root (vertex 0) sits at its rest position plus the input
offset. The chain hangs in a frame tilted by the input angle, so gravity is
rotated by the tilt. Then for each vertex `i` from 1 to the end, parent
`p = i - 1`:

```
keep  = clamp(Mobility_i, 0, 1) ^ (max(Acceleration_i, 0.01) * h * 60)
pull  = (h * clamp(Delay_i, 0, 4))^2                  // reaction time
force = rotate(Gravity, tilt) * G + Wind * W          // G, W: calibration
next  = x_i + (x_i - prev_i) * keep + force * pull    // damped Verlet
next  = x_p + normalize(next - x_p) * Radius_i        // keep link length
prev_i, x_i = x_i, next
```

`keep` is the share of velocity a vertex carries into the next step, per
1/60 s, so damping doesn't change with `Fps`. A higher `Delay` pulls a
vertex back towards hanging harder each step, so it answers its parent's
movement sooner. The clamps keep odd files from switching damping off or
making the pull explode. Which way `rotate` turns is settled on the real
model, by checking that the hair hangs downhill when the head tilts.

Parents step before their children, so one pass per step is enough. A link
of `Radius` 0, or one whose direction becomes zero, puts the child on its
parent. If any position becomes NaN or infinite, reset the chain to rest.

**4. Write the outputs** (once per `Evaluate`, after the steps). For an
output on vertex `k`, the link is `x_k - x_{k-1}`:

- `Angle`: the link's angle from straight down in the setting's own,
  untilted frame, in degrees.
- `X`: the link's sideways component, `(x_k - x_{k-1}).x`.

Then:

```
value  = paramDefault + out * Scale * unit(Type)   // unit: calibration knob
value  = -value about paramDefault if Reflect
value  = clamp(value, paramMin, paramMax)
param  = lerp(param, value, Weight / 100)
```

Settings run in file order, so outputs that share a parameter blend in
turn. The manual says the weights of all outputs sharing a parameter
should add up to at most 100 %.

## Calibration knobs

`G`, `W` and the per-type output `unit` sit in one place as named constants.
Live2D doesn't publish what units its own solver uses, so these get tuned
by eye on Mana's model: sweep the head left and right, record each output's
range, and set the units so typical outputs span the parameter range
without sitting at the clamp.

## Interface (unchanged for the overlay)

```csharp
internal sealed class CubismPhysics
{
    public static CubismPhysics Load(string path);     // throws on a bad file
    public void Evaluate(CubismModel model, float dtSeconds);
}
```

`AvatarOverlayForm` keeps calling `Evaluate` right after it sets head and
body angles, as it does now.

## Tests (written fresh, from this spec)

- Loading: the schema's example file loads; a file with an unknown
  `Target`, a missing parameter, an out-of-range `VertexIndex` or zero
  vertices loads and skips that part; a file over the vertex cap is refused.
- Rest: with inputs at their defaults, outputs stay at their defaults.
- Direction: a step on `ParamAngleX` swings an `X` output the opposite way
  first (hair lags), and `Reflect` flips it.
- Knobs behave as the manual describes: higher `Mobility` gives a bigger
  swing; higher `Acceleration` settles sooner; higher `Delay` reacts sooner.
- Safety: a huge `dt`, NaN input values and zero-length links never produce
  NaN or out-of-range parameter values.
- Frame rate: the same input played at 30 and 144 fps ends up close to the
  same output (fixed step).

## Rollout

1. New `CubismPhysics.cs` written from this spec, with fresh tests.
2. Delete the old file and its tests in the same PR.
3. Tune the calibration knobs on Mana's model and Hiyori; record the values
   and before/after clips in the PR.
4. Later, Sylphira's Live2D work brings this over to Rust. It's our own
   code by then, so that's fine.

## Not covered

- Rewriting git history to remove the old file.
- Whether `CubismMotionFile`, `CubismExpressionFile` and `CubismPoseFile` are
  ports too. That's a separate check.
- Interpolating between physics steps for smoother output. Add it if
  stepping at the file's `Fps` looks choppy.
