import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  BEND_MAX,
  SoftPartsRig,
  TouchReactionController,
  buildLatticeMesh,
  capAlong,
  cheekField,
  dentNorm,
  dragCap,
  foldCap,
  maskAt,
  meshSlope,
  normalizePart,
  pullSlopes,
  reactionDraw,
  restOn,
  stepReactions,
  type NormalizedCheek,
} from "../avatar";
import { AvatarStateArbiter } from "../companion/avatarState";
import { AvatarGalleryCard } from "../components/AvatarGalleryCard";

describe("Mana softParts physics & anti-fold guards", () => {
  it("evaluates elliptical cheek field with cuts and bilinear base64 mask", () => {
    // 2x2 mask: [[0, 255], [0, 255]]
    const b64 = btoa(String.fromCharCode(0, 255, 0, 255));
    const cheek = normalizePart({
      kind: "cheek",
      id: "cheek_L",
      center: [100, 100],
      radius: [50, 50],
      core: 0.4,
      cuts: [{ axis: "y", from: 70, to: 90 }],
      mask: { origin: [90, 90], step: 10, size: [2, 2], data: b64 },
    }) as NormalizedCheek;

    const field = cheekField(cheek);
    expect(field.at(100, 60)).toBe(0); // cut off above y=70
    expect(field.at(90, 100)).toBe(0); // masked out on left column
    expect(field.at(100, 100)).toBeCloseTo(1, 3); // full weight at right column inside core
    expect(maskAt(cheek.mask!, 95, 95)).toBeCloseTo(0.5, 2); // bilinear midpoint
  });

  it("inverts deformed mesh coordinates back to rest pose via restOn", () => {
    const rest = new Float32Array([0, 0, 100, 0, 0, 100]);
    const out = new Float32Array([10, 20, 110, 20, 10, 120]); // translated by (+10, +20)
    const tri = new Uint16Array([0, 1, 2]);
    const mapped = restOn(rest, out, tri, 35, 45);
    expect(mapped).not.toBeNull();
    expect(mapped![0]).toBeCloseTo(25, 3);
    expect(mapped![1]).toBeCloseTo(25, 3);
    expect(restOn(rest, out, tri, 200, 200)).toBeNull();
  });

  it("caps inward drags stiffer than outward drags via dragCap", () => {
    const [outX] = dragCap(-40, 0, [1, 0], 20, 0.4);
    const [inX] = dragCap(40, 0, [1, 0], 20, 0.4);
    expect(Math.abs(outX)).toBeLessThan(20);
    expect(inX).toBeLessThan(20 * 0.4 + 1e-6);
    expect(Math.abs(outX)).toBeGreaterThan(Math.abs(inX));
  });

  it("computes directional anti-fold pull caps and dent Jacobian caps", () => {
    const { rest, tri } = buildLatticeMesh(0, 0, 200, 200, 20);
    const cheek = normalizePart({
      kind: "cheek",
      id: "cheek_L",
      center: [100, 100],
      radius: [50, 50],
      reach: 24,
    }) as NormalizedCheek;
    const field = cheekField(cheek);
    const count = rest.length / 2;
    const w = new Float32Array(count);
    const env = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      w[i] = field.at(rest[2 * i], rest[2 * i + 1]);
      env[i] = field.env!(rest[2 * i], rest[2 * i + 1]);
    }
    const slope = meshSlope(rest, tri, w);
    const cap = foldCap(slope);
    const ways = pullSlopes(rest, tri, w);
    const caps = Float64Array.from(ways, foldCap);
    expect(slope).toBeGreaterThan(0);
    expect(cap).toBeGreaterThan(0);
    expect(capAlong({ cap, caps }, 1, 0)).toBeGreaterThanOrEqual(cap);

    const dn = dentNorm(rest, tri, env, [100, 100], 20);
    expect(dn).toBeGreaterThan(0);

    // Full SoftPartsRig press -> drag -> release settles cleanly back to rest
    const rig = new SoftPartsRig(
      [{ kind: "cheek", id: "cheek_L", center: [100, 100], radius: [50, 50], reach: 20 }],
      150,
      200
    );
    rig.bindMeshCaps([{ rest, tri, group: "face" }]);
    const picked = rig.pickCheek(100, 100);
    expect(picked?.def.id).toBe("cheek_L");
    rig.touchDown(picked!, [100, 100], [100, 100], 0, [{ rest, tri, group: "face" }]);
    rig.step(1 / 60, 0.05, 1);
    expect(picked!.shown[2]).toBeGreaterThan(0);
    expect(picked!.shown[2] * picked!.dentNorm).toBeLessThanOrEqual(BEND_MAX + 1e-3);

    rig.touchUp(0.05, false);
    for (let i = 1; i <= 180; i++) {
      rig.step(1 / 60, 0.05 + i / 60, 1);
    }
    expect(rig.still).toBe(true);
  });
});

describe("TouchReactionController & AvatarStateArbiter", () => {
  it("escalates rapid taps (1 -> poke@3 -> many@6) and prioritizes hold >= 0.8s", () => {
    const events: string[] = [];
    const ctrl = new TouchReactionController(() => 0);
    ctrl.subscribe((ev) => events.push(`${ev.kind}:${ev.expression}`));

    let times = { down: -Infinity, up: -Infinity, cancel: false };
    for (let i = 1; i <= 6; i++) {
      const t = i * 0.4;
      ctrl.onDown(times, t, "cheek_L");
      times = { down: t, up: t + 0.1, cancel: false };
    }
    expect(events[0]).toBe("tap:shy");
    expect(events[2]).toBe("poke:surprised");
    expect(events[5]).toBe("many:puffed");

    // Hold >= 0.8s overrides to hold expression
    const holdTimes = { down: 10, up: -Infinity, cancel: false };
    ctrl.step(0.05, 10.9, holdTimes, true, false);
    expect(events[events.length - 1]).toBe("hold:shy");
  });

  it("never repeats the previous run draw when pool has multiple options", () => {
    const pool = ["shy", "smile"];
    expect(reactionDraw(pool, "shy", () => 0)).toBe("smile");
    expect(reactionDraw(pool, "smile", () => 0.99)).toBe("shy");
  });

  it("crossfades expressions without flashing neutral face", () => {
    let faces = stepReactions([], "shy", 0.8, 0.12);
    expect(faces).toEqual([{ id: "shy", shown: 0.8, going: false }]);
    // Switch to puffed: shy stays at 0.8 until puffed reaches 0.8
    faces = stepReactions(faces, "puffed", 0.8, 0.06);
    expect(faces.find((f) => f.id === "shy")?.shown).toBeCloseTo(0.8, 3);
    expect(faces.find((f) => f.id === "puffed")?.shown).toBeCloseTo(0.5, 3);
    // Once puffed hits full weight, shy begins fading
    faces = stepReactions(faces, "puffed", 0.8, 0.06);
    expect(faces.find((f) => f.id === "puffed")?.shown).toBeCloseTo(0.8, 3);
    expect(faces.find((f) => f.id === "shy")?.shown).toBeLessThan(0.8);
  });

  it("integrates touch reaction pulse into AvatarStateArbiter", () => {
    const arbiter = new AvatarStateArbiter();
    arbiter.pulseTouchReaction("excited", 1500, 1000);
    expect(arbiter.resolve(1500)).toBe("excited");
    expect(arbiter.resolve(2600)).toBe("idle");
  });
});

describe("AvatarGalleryCard zero-WebGL hover preview", () => {
  it("mounts animated WebP only while hovered or focused and unmounts on leave", () => {
    const onSelect = vi.fn();
    render(
      <AvatarGalleryCard
        avatar={{
          slug: "nana",
          format: "mana2d",
          model3RelativePath: "nana/mana-puppet.json",
          model3Url: "http://mana-avatar.localhost/avatars/nana/mana-puppet.json",
          posterUrl: "http://mana-avatar.localhost/avatars/nana/poster.jpg",
          previewWebpUrl: "http://mana-avatar.localhost/avatars/nana/preview.webp",
          hasPreset: true,
        }}
        active
        onSelect={onSelect}
      />
    );

    const card = screen.getByTestId("avatar-card-nana");
    expect(screen.queryByTestId("avatar-preview-nana")).toBeNull();

    fireEvent.mouseEnter(card);
    expect(screen.getByTestId("avatar-preview-nana")).toBeInTheDocument();

    fireEvent.mouseLeave(card);
    expect(screen.queryByTestId("avatar-preview-nana")).toBeNull();

    fireEvent.click(card);
    expect(onSelect).toHaveBeenCalledWith("nana");
  });
});
