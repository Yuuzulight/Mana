// Share the desktop hit testing and motion curve without a renderer or wall clock.
module.exports = {
  description: "Tactile reactions at contact, peak and release",
  async run(world) {
    const { touchZone, touchOffsets } = await import("../../../../mana-desktop/src/avatar/touch.mjs");
    // JSON has no distinct negative zero, including the tiny sine residual at release.
    const rounded = (value) => Number(value.toFixed(6)) || 0;
    for (const [x, y] of [[0.5, 0.2], [0.5, 0.3], [0.1, 0.5]]) {
      const zone = touchZone(x, y);
      for (const ms of [0, 325, 650]) {
        if (ms) world.tick(325);
        const { pitch, roll } = touchOffsets(zone, ms / 1000);
        world.record("touch", { x, y, zone, ms, pitch: rounded(pitch), roll: rounded(roll) });
      }
    }
  },
};
