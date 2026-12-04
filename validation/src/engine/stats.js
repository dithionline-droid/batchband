// Small statistics toolkit: least squares, a robust (trimmed) fit, quantiles,
// and the goodness-of-fit numbers ASHRAE Guideline 14 uses for baseline models.

export const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
export const median = a => quantile(a, 0.5);

export function quantile(a, q) {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  const pos = (s.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

export function mad(a) {
  const m = median(a);
  return median(a.map(x => Math.abs(x - m)));
}

// Solve (X'X) b = X'y by Gaussian elimination with partial pivoting.
export function ols(X, y, ridge = 1e-9) {
  const p = X[0].length, A = Array.from({ length: p }, () => new Array(p + 1).fill(0));
  for (let i = 0; i < X.length; i++) {
    const xi = X[i];
    for (let r = 0; r < p; r++) {
      A[r][p] += xi[r] * y[i];
      for (let c = 0; c < p; c++) A[r][c] += xi[r] * xi[c];
    }
  }
  for (let r = 0; r < p; r++) A[r][r] += ridge;
  for (let c = 0; c < p; c++) {
    let piv = c;
    for (let r = c + 1; r < p; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    [A[c], A[piv]] = [A[piv], A[c]];
    for (let r = 0; r < p; r++) {
      if (r === c || A[c][c] === 0) continue;
      const f = A[r][c] / A[c][c];
      for (let k = c; k <= p; k++) A[r][k] -= f * A[c][k];
    }
  }
  return A.map((row, i) => (row[i] === 0 ? 0 : row[p] / row[i]));
}

export const predict = (b, x) => x.reduce((s, v, i) => s + v * b[i], 0);

// Fit, drop points more than k robust SDs from the line, refit. Training data
// from a real shop contains waste, so a plain fit would learn the waste as normal.
export function robustFit(X, y, { k = 2.5, iters = 4 } = {}) {
  let keep = X.map(() => true), b;
  for (let it = 0; it < iters; it++) {
    const Xi = X.filter((_, i) => keep[i]), yi = y.filter((_, i) => keep[i]);
    b = ols(Xi, yi);
    const res = X.map((x, i) => y[i] - predict(b, x));
    const kept = res.filter((_, i) => keep[i]);
    const s = 1.4826 * mad(kept) || 1e-6, m = median(kept);
    const next = res.map(r => Math.abs(r - m) <= k * s);
    if (next.every((v, i) => v === keep[i])) break;
    keep = next;
  }
  const res = X.map((x, i) => y[i] - predict(b, x));
  return { b, keep, residuals: res };
}

// ASHRAE Guideline 14 statistics. p = number of model parameters.
export function fitStats(actual, pred, p = 1) {
  const n = actual.length, ybar = mean(actual);
  let sse = 0, sumErr = 0;
  for (let i = 0; i < n; i++) { const e = actual[i] - pred[i]; sse += e * e; sumErr += e; }
  const dof = Math.max(1, n - p);
  return {
    n,
    meanActual: ybar,
    cvrmse: Math.sqrt(sse / dof) / ybar,      // CV(RMSE)
    nmbe: sumErr / (dof * ybar),               // NMBE (positive = model under-predicts)
    r2: 1 - sse / actual.reduce((s, a) => s + (a - ybar) ** 2, 0),
  };
}

// Fractional savings uncertainty (ASHRAE Guideline 14, Annex B form, no autocorrelation
// correction): FSU = 1.26 * t * CV * sqrt((1 + 2/n) / m) / F
export function fsu({ cv, n, m, F, t = 1.0 }) {
  return 1.26 * t * cv * Math.sqrt((1 + 2 / n) / m) / F;
}
