"use strict";

// Wave 3B #57 e-means FAISS Clustering:
// Pure-JS CPU balanced mini-batch k-means clustering for faster centroid/index builds.

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sqDist(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return sum;
}

function assignNearestCentroid(vector, centroids) {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let c = 0; c < centroids.length; c += 1) {
    const d = sqDist(vector, centroids[c]);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = c;
    }
  }
  return { centroidIndex: bestIdx, distanceSq: bestDist };
}

function eMeansCluster(
  vectors = [],
  { k = 8, maxIterations = 12, batchSize = 64, balancePenalty = 0.15, seed = 42 } = {},
) {
  const started = process.hrtime.bigint();
  if (!Array.isArray(vectors) || !vectors.length) {
    return { centroids: [], assignments: [], clusterSizes: [], elapsedMs: 0 };
  }
  const n = vectors.length;
  const dims = vectors[0].length;
  const numClusters = Math.max(1, Math.min(k, n));
  const rng = mulberry32(seed);

  // Initialize centroids by deterministic uniform stride + seed jitter
  const centroids = [];
  const used = new Set();
  while (centroids.length < numClusters) {
    const idx = Math.floor(rng() * n);
    if (!used.has(idx)) {
      used.add(idx);
      centroids.push(vectors[idx].slice());
    }
  }

  const targetSize = n / numClusters;
  const clusterSizes = new Array(numClusters).fill(Math.floor(targetSize));
  const counts = new Array(numClusters).fill(1);
  const safeBatch = Math.max(1, Math.min(n, batchSize));

  for (let iter = 0; iter < maxIterations; iter += 1) {
    const iterSizes = new Array(numClusters).fill(0);
    for (let b = 0; b < safeBatch; b += 1) {
      const idx = safeBatch >= n ? b : Math.floor(rng() * n);
      const v = vectors[idx];
      let bestC = 0;
      let bestCost = Infinity;
      for (let c = 0; c < numClusters; c += 1) {
        const penalty = balancePenalty * ((iterSizes[c] - safeBatch / numClusters) / Math.max(1, targetSize));
        const cost = sqDist(v, centroids[c]) + Math.max(0, penalty);
        if (cost < bestCost) {
          bestCost = cost;
          bestC = c;
        }
      }
      iterSizes[bestC] += 1;
      counts[bestC] += 1;
      const lr = 1 / counts[bestC];
      const centroid = centroids[bestC];
      for (let d = 0; d < dims; d += 1) {
        centroid[d] += lr * (v[d] - centroid[d]);
      }
    }
  }

  const finalSizes = new Array(numClusters).fill(0);
  const assignments = vectors.map((v) => {
    const { centroidIndex } = assignNearestCentroid(v, centroids);
    finalSizes[centroidIndex] += 1;
    return centroidIndex;
  });

  const elapsedMs = Number((Number(process.hrtime.bigint() - started) / 1e6).toFixed(3));
  return { centroids, assignments, clusterSizes: finalSizes, elapsedMs };
}

module.exports = {
  assignNearestCentroid,
  eMeansCluster,
};
