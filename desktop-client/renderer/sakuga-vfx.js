(function initManaSakugaVfx(root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("../../node-bot/utils/sakuga-spring"));
  } else {
    root.ManaSakugaVfx = factory(root.ManaSakugaSpring || null);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (springLib) {
  "use strict";

  function fallbackSimulate(from, to, opts) {
    if (springLib) return springLib.simulateSpring(from, to, opts);
    return { finalValue: to, settled: true, steps: 1, samples: [from, to] };
  }

  /**
   * Create a lightweight anime micro-VFX & synthesized WebAudio SFX controller
   * honoring `prefers-reduced-motion` and capping simultaneous particles so
   * desktop overlay WinForms/Direct3D frame pacing never degrades.
   */
  function createSakugaController({
    reducedMotion = false,
    maxConcurrentParticles = 16,
    audioContext = null,
    doc = null,
  } = {}) {
    let activeParticles = 0;
    const isReduced = () => {
      if (reducedMotion) return true;
      if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
        return Boolean(window.matchMedia("(prefers-reduced-motion: reduce)").matches);
      }
      return false;
    };

    function popElement(element, { preset = "bouncy", peakScale = 1.08 } = {}) {
      if (!element) return { animated: false, frames: 0 };
      if (isReduced()) {
        if (element.style) element.style.transform = "scale(1)";
        return { animated: false, frames: 0 };
      }
      const sim = fallbackSimulate(peakScale, 1.0, { preset });
      if (element.style) {
        element.style.transform = `scale(${sim.finalValue})`;
      }
      return { animated: true, frames: sim.steps, samples: sim.samples };
    }

    function triggerSparkleBurst(container, count = 6) {
      if (isReduced()) return { spawned: 0, skippedReason: "reduced_motion" };
      const available = Math.max(0, maxConcurrentParticles - activeParticles);
      const toSpawn = Math.min(Math.max(0, count), available);
      if (toSpawn <= 0) return { spawned: 0, skippedReason: "particle_cap" };
      activeParticles += toSpawn;
      if (container && doc && typeof doc.createElement === "function") {
        for (let i = 0; i < toSpawn; i += 1) {
          const dot = doc.createElement("span");
          dot.className = "mana-sakuga-sparkle";
          container.appendChild(dot);
        }
      }
      return { spawned: toSpawn, activeParticles };
    }

    function releaseParticles(n) {
      activeParticles = Math.max(0, activeParticles - Math.max(0, Number(n) || 0));
      return activeParticles;
    }

    function playUiSfx(kind = "chime", { muted = false } = {}) {
      if (muted || isReduced() || !audioContext || typeof audioContext.createOscillator !== "function") {
        return false;
      }
      const now = Number(audioContext.currentTime) || 0;
      const osc = audioContext.createOscillator();
      const gain = audioContext.createGain();
      osc.type = kind === "confirm" ? "triangle" : "sine";
      osc.frequency.setValueAtTime(kind === "confirm" ? 660 : 880, now);
      gain.gain.setValueAtTime(0.06, now);
      osc.connect(gain);
      if (audioContext.destination) gain.connect(audioContext.destination);
      osc.start(now);
      osc.stop(now + 0.09);
      return true;
    }

    return {
      isReduced,
      popElement,
      triggerSparkleBurst,
      releaseParticles,
      playUiSfx,
      getActiveParticles: () => activeParticles,
    };
  }

  return { createSakugaController };
});
