#!/usr/bin/env python3
"""
Wave 4 #25 Plato's Key: Closed-Form Orthogonal Procrustes Hidden-State Key Swap PoC.
Computes orthogonal alignment matrix Q minimizing ||X @ Q - Y||_F using pure Python stdlib
(Jacobi symmetric eigensolver -> exact SVD of M = X^T Y = U S V^T => Q = U V^T).
"""

from __future__ import annotations

import json
import math
import random
from typing import List, Tuple


Matrix = List[List[float]]


def matmul(a: Matrix, b: Matrix) -> Matrix:
    rows, inner, cols = len(a), len(a[0]), len(b[0])
    out = [[0.0] * cols for _ in range(rows)]
    for i in range(rows):
        ai = a[i]
        oi = out[i]
        for k in range(inner):
            aik = ai[k]
            bk = b[k]
            for j in range(cols):
                oi[j] += aik * bk[j]
    return out


def transpose(a: Matrix) -> Matrix:
    return [[a[i][j] for i in range(len(a))] for j in range(len(a[0]))]


def frobenius_norm(a: Matrix) -> float:
    return math.sqrt(sum(v * v for row in a for v in row))


def jacobi_eigen_symmetric(sym: Matrix, max_sweeps: int = 80) -> Tuple[List[float], Matrix]:
    n = len(sym)
    a = [row[:] for row in sym]
    v = [[1.0 if i == j else 0.0 for j in range(n)] for i in range(n)]
    for _ in range(max_sweeps):
        off = 0.0
        p, q = 0, 1
        max_val = 0.0
        for i in range(n):
            for j in range(i + 1, n):
                val = abs(a[i][j])
                off += val * val
                if val > max_val:
                    max_val = val
                    p, q = i, j
        if max_val < 1e-12:
            break
        app, aqq, apq = a[p][p], a[q][q], a[p][q]
        tau = (aqq - app) / (2.0 * apq)
        t = math.copysign(1.0 / (abs(tau) + math.sqrt(1.0 + tau * tau)), tau)
        c = 1.0 / math.sqrt(1.0 + t * t)
        s = t * c
        a[p][p] = app - t * apq
        a[q][q] = aqq + t * apq
        a[p][q] = 0.0
        a[q][p] = 0.0
        for r in range(n):
            if r == p or r == q:
                continue
            arp, arq = a[r][p], a[r][q]
            a[r][p] = a[p][r] = c * arp - s * arq
            a[r][q] = a[q][r] = s * arp + c * arq
        for r in range(n):
            vrp, vrq = v[r][p], v[r][q]
            v[r][p] = c * vrp - s * vrq
            v[r][q] = s * vrp + c * vrq
    evals = [a[i][i] for i in range(n)]
    return evals, v


def solve_orthogonal_procrustes(x: Matrix, y: Matrix) -> Matrix:
    """Return orthogonal Q (d x d) minimizing ||X Q - Y||_F via SVD of M = X^T Y."""
    m = matmul(transpose(x), y)
    d = len(m)
    mtm = matmul(transpose(m), m)
    evals, right_v = jacobi_eigen_symmetric(mtm)
    order = sorted(range(d), key=lambda idx: evals[idx], reverse=True)
    v_sorted = [[right_v[r][c] for c in order] for r in range(d)]
    s_vals = [math.sqrt(max(evals[idx], 1e-18)) for idx in order]
    # U = M * V * S^-1
    mv = matmul(m, v_sorted)
    u = [[mv[r][c] / s_vals[c] for c in range(d)] for r in range(d)]
    return matmul(u, transpose(v_sorted))


def mean_cosine_similarity(a: Matrix, b: Matrix) -> float:
    sims = []
    for ra, rb in zip(a, b):
        dot = sum(x * y for x, y in zip(ra, rb))
        na = math.sqrt(sum(x * x for x in ra)) or 1.0
        nb = math.sqrt(sum(y * y for y in rb)) or 1.0
        sims.append(dot / (na * nb))
    return sum(sims) / max(1, len(sims))


def run_demo(n_samples: int = 32, dim: int = 8, seed: int = 42) -> dict[str, float]:
    rng = random.Random(seed)
    x = [[rng.gauss(0.0, 1.0) for _ in range(dim)] for _ in range(n_samples)]
    # Ground-truth random orthogonal transform via Jacobi on random symmetric matrix
    raw = [[rng.gauss(0.0, 1.0) for _ in range(dim)] for _ in range(dim)]
    sym = [[0.5 * (raw[i][j] + raw[j][i]) for j in range(dim)] for i in range(dim)]
    _, q_true = jacobi_eigen_symmetric(sym)
    y_clean = matmul(x, q_true)
    q_est = solve_orthogonal_procrustes(x, y_clean)
    y_hat = matmul(x, q_est)
    diff = [[y_hat[i][j] - y_clean[i][j] for j in range(dim)] for i in range(n_samples)]
    residual = frobenius_norm(diff) / max(1.0, frobenius_norm(y_clean))
    qtq = matmul(transpose(q_est), q_est)
    eye_err = frobenius_norm([[qtq[i][j] - (1.0 if i == j else 0.0) for j in range(dim)] for i in range(dim)])
    return {
        "dim": float(dim),
        "samples": float(n_samples),
        "relative_residual": residual,
        "orthogonality_error": eye_err,
        "cosine_before": mean_cosine_similarity(x, y_clean),
        "cosine_after": mean_cosine_similarity(y_hat, y_clean),
    }


if __name__ == "__main__":
    print(json.dumps(run_demo()))
