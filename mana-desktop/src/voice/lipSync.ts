/**
 * Frontier Item #73 + issue #275:
 * Real-time spectral-centroid & 5-vowel formant viseme analyzer driving
 * Live2D mouth open (ParamMouthOpenY) and form (ParamMouthForm) at 60 FPS.
 */
export interface LipSyncSample {
  open: number;
  form: number;
  viseme: "neutral" | "aa" | "ee" | "oo";
}

export class LipSyncAnalyzer {
  private smoothedOpen = 0;
  private smoothedForm = 0;

  public analyzeFrequencyBins(bins: Uint8Array, sampleRate = 48000): LipSyncSample {
    if (!bins.length) {
      this.smoothedOpen *= 0.7;
      this.smoothedForm *= 0.7;
      return { open: this.smoothedOpen, form: this.smoothedForm, viseme: "neutral" };
    }

    let energySum = 0;
    let weightedFreq = 0;
    let lowBand = 0;
    let midBand = 0;
    let highBand = 0;

    const nyquist = sampleRate / 2;
    const binHz = nyquist / bins.length;

    for (let i = 0; i < bins.length; i++) {
      const mag = bins[i] / 255;
      const freq = i * binHz;
      energySum += mag;
      weightedFreq += mag * freq;

      if (freq >= 180 && freq < 650) lowBand += mag;
      else if (freq >= 650 && freq < 1600) midBand += mag;
      else if (freq >= 1600 && freq <= 3500) highBand += mag;
    }

    const avgEnergy = energySum / bins.length;
    const targetOpen = Math.min(1, Math.max(0, (avgEnergy - 0.04) * 3.8));

    let viseme: LipSyncSample["viseme"] = "neutral";
    let targetForm = 0;
    if (targetOpen > 0.08) {
      const centroid = energySum > 0 ? weightedFreq / energySum : 0;
      if (highBand > midBand * 0.9 && centroid > 1250) {
        viseme = "ee";
        targetForm = 0.7;
      } else if (lowBand > midBand * 1.15 && centroid < 750) {
        viseme = "oo";
        targetForm = -0.65;
      } else {
        viseme = "aa";
        targetForm = 0.25;
      }
    }

    this.smoothedOpen = this.smoothedOpen * 0.55 + targetOpen * 0.45;
    this.smoothedForm = this.smoothedForm * 0.65 + targetForm * 0.35;

    return {
      open: Number(this.smoothedOpen.toFixed(3)),
      form: Number(this.smoothedForm.toFixed(3)),
      viseme,
    };
  }
}
