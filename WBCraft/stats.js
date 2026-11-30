/**
 * WBCraft Advanced Statistical Analysis & Publication Chart Renderer
 * 支援：
 * - 獨立樣本 (Unpaired)：Welch's t-test、One-way ANOVA + Dunnett's Test、One-way ANOVA + Tukey-Kramer Test
 * - 配對/重複測量 (Paired)：Paired t-test、RM-ANOVA + Dunnett's Test、RM-ANOVA + Tukey's Test
 * - Log2 轉換統計檢定（圖表維持線性 Fold Change）、多批次逐組歸一化與異質變異數自動警告
 * - 精確數值積分計算 Dunnett 與 Studentized Range (Tukey) 校正 p 值
 * - 論文級長條圖 SVG（整潔 0.5 / 1.0 Y 軸刻度、誤差線、個別樣本散點、兩兩比較多層括號）
 */
(function (global) {
  "use strict";

  function escapeXml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Lanczos approximation for ln(Gamma(z))
  function logGamma(z) {
    const coeffs = [
      76.18009172947146, -86.50532032941677, 24.01409824083091,
      -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5,
    ];
    let x = z;
    let y = z;
    let tmp = x + 5.5;
    tmp -= (x + 0.5) * Math.log(tmp);
    let ser = 1.000000000190015;
    for (let j = 0; j < 6; j++) {
      y += 1;
      ser += coeffs[j] / y;
    }
    return -tmp + Math.log((2.5066282746310005 * ser) / x);
  }

  // Regularized incomplete beta function I_x(a, b) via Lentz's continued fraction
  function betacf(a, b, x) {
    const maxIter = 200;
    const eps = 3e-12;
    const fpMin = 1e-30;
    const qab = a + b;
    const qap = a + 1;
    const qam = a - 1;
    let c = 1;
    let d = 1 - (qab * x) / qap;
    if (Math.abs(d) < fpMin) d = fpMin;
    d = 1 / d;
    let h = d;
    for (let m = 1; m <= maxIter; m++) {
      const m2 = 2 * m;
      let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
      d = 1 + aa * d;
      if (Math.abs(d) < fpMin) d = fpMin;
      c = 1 + aa / c;
      if (Math.abs(c) < fpMin) c = fpMin;
      d = 1 / d;
      h *= d * c;
      aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
      d = 1 + aa * d;
      if (Math.abs(d) < fpMin) d = fpMin;
      c = 1 + aa / c;
      if (Math.abs(c) < fpMin) c = fpMin;
      d = 1 / d;
      const del = d * c;
      h *= del;
      if (Math.abs(del - 1) < eps) break;
    }
    return h;
  }

  function regularizedBeta(x, a, b) {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    const bt = Math.exp(
      logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x)
    );
    if (x < (a + 1) / (a + b + 2)) {
      return (bt * betacf(a, b, x)) / a;
    }
    return 1 - (bt * betacf(b, a, 1 - x)) / b;
  }

  // Abramowitz & Stegun 7.1.26 erf approximation (max error < 1.5e-7)
  function erf(x) {
    const sign = x < 0 ? -1 : 1;
    const ax = Math.abs(x);
    const t = 1 / (1 + 0.3275911 * ax);
    const y =
      1 -
      (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t +
        0.254829592) *
        t *
        Math.exp(-ax * ax));
    return sign * y;
  }

  function normalCdf(x) {
    return 0.5 * (1 + erf(x / Math.SQRT2));
  }

  function normalPdf(x) {
    return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
  }

  function meanOf(arr) {
    return arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : 0;
  }

  function varianceOf(arr) {
    if (arr.length < 2) return 0;
    const m = meanOf(arr);
    return arr.reduce((s, v) => s + (v - m) ** 2, 0) / (arr.length - 1);
  }

  function sigStars(p) {
    if (p == null || Number.isNaN(p)) return "—";
    if (p < 0.0001) return "****";
    if (p < 0.001) return "***";
    if (p < 0.01) return "**";
    if (p < 0.05) return "*";
    return "ns";
  }

  function welchTTest(arr1, arr2) {
    const n1 = arr1.length;
    const n2 = arr2.length;
    if (n1 < 2 || n2 < 2) return null;
    const m1 = meanOf(arr1);
    const m2 = meanOf(arr2);
    const v1 = varianceOf(arr1);
    const v2 = varianceOf(arr2);
    const se2 = v1 / n1 + v2 / n2;
    if (se2 <= 1e-18) return m1 === m2 ? 1 : 0;
    const t = Math.abs(m1 - m2) / Math.sqrt(se2);
    const num = se2 * se2;
    const den = (v1 / n1) ** 2 / (n1 - 1) + (v2 / n2) ** 2 / (n2 - 1);
    const df = den > 0 ? num / den : n1 + n2 - 2;
    return regularizedBeta(df / (df + t * t), df / 2, 0.5);
  }

  function pairedTTest(arr1, arr2) {
    if (arr1.length !== arr2.length) return null;
    const n = arr1.length;
    if (n < 2) return null;
    const diffs = [];
    for (let i = 0; i < n; i++) diffs.push(arr1[i] - arr2[i]);
    const m = meanOf(diffs);
    const v = varianceOf(diffs);
    if (v <= 1e-18) return Math.abs(m) <= 1e-12 ? 1 : 0;
    const t = Math.abs(m) / Math.sqrt(v / n);
    const df = n - 1;
    return regularizedBeta(df / (df + t * t), df / 2, 0.5);
  }

  /**
   * 單因子變異數分析 (One-way ANOVA)，可選扣除批次自由度
   */
  function oneWayAnova(groupsData, extraDfDeduct = 0) {
    const valid = groupsData.filter((g) => g.values.length > 0);
    const k = valid.length;
    const N = valid.reduce((s, g) => s + g.values.length, 0);
    const df1 = k - 1;
    const df2 = N - k - Math.max(0, extraDfDeduct);
    if (k < 2 || df2 <= 0) return null;

    const grandMean =
      valid.reduce((s, g) => s + g.values.reduce((a, b) => a + b, 0), 0) / N;

    let ssBetween = 0;
    let ssWithin = 0;
    for (const g of valid) {
      const n = g.values.length;
      const m = meanOf(g.values);
      ssBetween += n * (m - grandMean) ** 2;
      for (const v of g.values) ssWithin += (v - m) ** 2;
    }

    const msBetween = ssBetween / df1;
    const msWithin = ssWithin / df2;
    const F = msWithin > 1e-18 ? msBetween / msWithin : ssBetween > 1e-18 ? Infinity : 0;
    const pValue = !Number.isFinite(F)
      ? 0
      : F <= 0
        ? 1
        : regularizedBeta(df2 / (df2 + df1 * F), df2 / 2, df1 / 2);

    return {
      type: "One-way ANOVA",
      k,
      N,
      df1,
      df2,
      ssBetween,
      ssWithin,
      msBetween,
      msWithin,
      F,
      pValue,
      sig: sigStars(pValue),
    };
  }

  /**
   * Welch's ANOVA（不假設等變異數，GraphPad Prism 標準）
   * 要求各組 n >= 2 且組內變異數 > 0
   */
  function welchAnova(groupsData) {
    const valid = groupsData.filter((g) => g.values.length > 0);
    const k = valid.length;
    if (k < 2) return null;

    const stats = valid.map((g) => ({
      n: g.values.length,
      mean: meanOf(g.values),
      v: varianceOf(g.values),
    }));

    for (const s of stats) {
      if (s.n < 2) {
        return { error: "Welch ANOVA 要求每組樣本數至少為 2（n ≥ 2）。" };
      }
      if (s.v <= 1e-18) {
        return {
          error:
            "Welch ANOVA 要求每組變異數大於 0（偵測到某組 SD = 0，無法計算倒數權重；若為跨膜單道對照組請改用配對 RM-ANOVA 模式）。",
        };
      }
    }

    const weights = stats.map((s) => s.n / s.v);
    const sumW = weights.reduce((a, b) => a + b, 0);
    const weightedMean = stats.reduce((acc, s, i) => acc + weights[i] * s.mean, 0) / sumW;

    let numSum = 0;
    let lambdaSum = 0;
    for (let i = 0; i < k; i++) {
      numSum += weights[i] * (stats[i].mean - weightedMean) ** 2;
      const term = 1 - weights[i] / sumW;
      lambdaSum += (term * term) / (stats[i].n - 1);
    }

    const df1 = k - 1;
    const lambda = (3 * lambdaSum) / (k * k - 1);
    const df2 = lambda > 1e-18 ? 1 / lambda : Infinity;
    const F = (numSum / df1) / (1 + ((2 * (k - 2)) / 3) * lambda);
    const pValue = !Number.isFinite(F)
      ? 0
      : F <= 0
        ? 1
        : Number.isFinite(df2)
          ? regularizedBeta(df2 / (df2 + df1 * F), df2 / 2, df1 / 2)
          : 0;

    return {
      type: "Welch ANOVA",
      unequalVar: true,
      k,
      df1,
      df2,
      F,
      pValue,
      sig: sigStars(pValue),
    };
  }

  /**
   * Brown-Forsythe ANOVA（不假設等變異數，GraphPad Prism 標準）
   */
  function brownForsytheAnova(groupsData) {
    const valid = groupsData.filter((g) => g.values.length > 0);
    const k = valid.length;
    if (k < 2) return null;

    const stats = valid.map((g) => ({
      n: g.values.length,
      mean: meanOf(g.values),
      v: varianceOf(g.values),
    }));

    for (const s of stats) {
      if (s.n < 2) {
        return { error: "Brown-Forsythe ANOVA 要求每組樣本數至少為 2（n ≥ 2）。" };
      }
    }

    const N = stats.reduce((a, s) => a + s.n, 0);
    const grandMean = stats.reduce((a, s) => a + s.n * s.mean, 0) / N;

    let ssBetween = 0;
    let denom = 0;
    for (const s of stats) {
      ssBetween += s.n * (s.mean - grandMean) ** 2;
      denom += (1 - s.n / N) * s.v;
    }
    if (denom <= 1e-18) {
      return { error: "Brown-Forsythe ANOVA 分母變異數為 0，無法計算。" };
    }

    let invDf2 = 0;
    for (const s of stats) {
      const ci = ((1 - s.n / N) * s.v) / denom;
      invDf2 += (ci * ci) / (s.n - 1);
    }

    const df1 = k - 1;
    const df2 = invDf2 > 1e-18 ? 1 / invDf2 : Infinity;
    const F = ssBetween / denom;
    const pValue = !Number.isFinite(F)
      ? 0
      : F <= 0
        ? 1
        : Number.isFinite(df2)
          ? regularizedBeta(df2 / (df2 + df1 * F), df2 / 2, df1 / 2)
          : 0;

    return {
      type: "Brown-Forsythe ANOVA",
      unequalVar: true,
      k,
      df1,
      df2,
      F,
      pValue,
      sig: sigStars(pValue),
    };
  }

  /**
   * 精確雙尾 Dunnett's T3 多重比較校正 p 值（Studentized Maximum Modulus 分布數值積分）
   * m: 多重比較總組數（vs 對照組為 k-1；兩兩比較為 k(k-1)/2）
   */
  function dunnettT3PValue(tAbs, df, m) {
    if (!Number.isFinite(tAbs)) return 0;
    if (tAbs <= 0) return 1;
    if (df <= 0 || m < 1) return null;
    if (m === 1) {
      return regularizedBeta(df / (df + tAbs * tAbs), df / 2, 0.5);
    }

    const halfDf = df / 2;
    const logConst = Math.log(2) + halfDf * Math.log(halfDf) - logGamma(halfDf);
    const sSpread = Math.max(0.7, 7.0 / Math.sqrt(2 * df));
    const sMin = Math.max(1e-4, 1 - sSpread);
    const sMax = 1 + sSpread;
    const ns = 80;
    const ds = (sMax - sMin) / ns;

    let probInside = 0;
    for (let i = 0; i < ns; i++) {
      const s = sMin + (i + 0.5) * ds;
      const logPdf = logConst + (df - 1) * Math.log(s) - halfDf * s * s;
      if (logPdf < -35) continue;
      const pOne = Math.max(0, 2 * normalCdf(tAbs * s) - 1);
      probInside += Math.exp(logPdf) * ds * Math.pow(pOne, m);
    }
    return Math.max(0, Math.min(1, 1 - probInside));
  }

  function welchPairStats(arr1, arr2) {
    const n1 = arr1.length;
    const n2 = arr2.length;
    if (n1 < 2 || n2 < 2) return null;
    const m1 = meanOf(arr1);
    const m2 = meanOf(arr2);
    const v1 = varianceOf(arr1);
    const v2 = varianceOf(arr2);
    const se2 = v1 / n1 + v2 / n2;
    if (se2 <= 1e-18) {
      return {
        tAbs: Math.abs(m1 - m2) <= 1e-12 ? 0 : Infinity,
        df: n1 + n2 - 2,
      };
    }
    const tAbs = Math.abs(m1 - m2) / Math.sqrt(se2);
    const den = (v1 / n1) ** 2 / (n1 - 1) + (v2 / n2) ** 2 / (n2 - 1);
    const df = den > 0 ? (se2 * se2) / den : n1 + n2 - 2;
    return { tAbs, df };
  }

  /**
   * 計算 Geisser-Greenhouse 球狀性係數 ε̂ ∈ [1/(k-1), 1]
   * 基於 k×k 組間樣本共變異數矩陣 S 的閉式公式
   */
  function computeGeisserGreenhouseEpsilon(groupsData) {
    const k = groupsData.length;
    if (k <= 2) return 1;
    const n = groupsData[0].values.length;
    if (n < 2) return 1;

    const means = groupsData.map((g) => meanOf(g.values));
    const S = Array.from({ length: k }, () => new Float64Array(k));

    let diagSum = 0;
    let allSum = 0;
    let sqSum = 0;
    const rowMeans = new Float64Array(k);

    for (let a = 0; a < k; a++) {
      let rowSum = 0;
      for (let b = 0; b < k; b++) {
        let cov = 0;
        const va = groupsData[a].values;
        const vb = groupsData[b].values;
        const ma = means[a];
        const mb = means[b];
        for (let r = 0; r < n; r++) {
          cov += (va[r] - ma) * (vb[r] - mb);
        }
        cov /= n - 1;
        S[a][b] = cov;
        if (a === b) diagSum += cov;
        allSum += cov;
        rowSum += cov;
        sqSum += cov * cov;
      }
      rowMeans[a] = rowSum / k;
    }

    const sDiag = diagSum / k;
    const sAll = allSum / (k * k);
    let sumRowMeansSq = 0;
    for (let a = 0; a < k; a++) sumRowMeansSq += rowMeans[a] * rowMeans[a];

    const num = k * k * (sDiag - sAll) * (sDiag - sAll);
    const den = (k - 1) * (sqSum - 2 * k * sumRowMeansSq + k * k * sAll * sAll);
    if (den <= 1e-18) return 1;

    const rawEps = num / den;
    return Math.max(1 / (k - 1), Math.min(1, rawEps));
  }

  /**
   * 配對兩組之逐對差值標準誤 SE_diff = SD(x1 - x2) / sqrt(n)（GraphPad Prism GG 事後檢定標準）
   */
  function pairedDiffSe(arr1, arr2) {
    const n = arr1.length;
    if (n < 2 || arr2.length !== n) return null;
    const diffs = [];
    for (let i = 0; i < n; i++) diffs.push(arr1[i] - arr2[i]);
    const v = varianceOf(diffs);
    return Math.sqrt(v / n);
  }

  /**
   * 重複測量單因子變異數分析 (RM-ANOVA)，需各組樣本數相等且 n >= 2
   * 支援 Geisser-Greenhouse (GG) 球狀性校正（Prism 預設標準）
   */
  function rmOneWayAnova(groupsData, useGG = true) {
    const k = groupsData.length;
    if (k < 2) return null;
    const n = groupsData[0].values.length;
    if (n < 2) return null;
    for (const g of groupsData) {
      if (g.values.length !== n) return { error: "配對模式（RM-ANOVA）要求每組樣本數必須相等。" };
    }

    const N = k * n;
    let grandSum = 0;
    groupsData.forEach((g) => g.values.forEach((v) => (grandSum += v)));
    const gm = grandSum / N;

    let ssTotal = 0;
    let ssTreat = 0;
    for (const g of groupsData) {
      const m = meanOf(g.values);
      ssTreat += n * (m - gm) ** 2;
      for (const v of g.values) ssTotal += (v - gm) ** 2;
    }

    let ssSubj = 0;
    for (let i = 0; i < n; i++) {
      let sSum = 0;
      for (let j = 0; j < k; j++) sSum += groupsData[j].values[i];
      ssSubj += k * (sSum / k - gm) ** 2;
    }

    const ssError = Math.max(0, ssTotal - ssTreat - ssSubj);
    const rawDf1 = k - 1;
    const rawDf2 = (n - 1) * (k - 1);
    if (rawDf2 <= 0) return null;

    const epsilon = useGG && k >= 3 ? computeGeisserGreenhouseEpsilon(groupsData) : 1;
    const df1 = useGG && k >= 3 ? rawDf1 * epsilon : rawDf1;
    const df2 = useGG && k >= 3 ? rawDf2 * epsilon : rawDf2;

    const msBetween = ssTreat / rawDf1;
    const msWithin = ssError / rawDf2;
    const F = msWithin > 1e-18 ? msBetween / msWithin : msBetween > 1e-18 ? Infinity : 0;
    const pValue = !Number.isFinite(F)
      ? 0
      : F <= 0
        ? 1
        : regularizedBeta(df2 / (df2 + df1 * F), df2 / 2, df1 / 2);

    return {
      type: useGG && k >= 3 ? "RM-ANOVA (GG)" : "RM-ANOVA",
      ggApplied: Boolean(useGG && k >= 3),
      epsilon,
      k,
      N,
      nPerGroup: n,
      rawDf1,
      rawDf2,
      df1,
      df2,
      ssBetween: ssTreat,
      ssWithin: ssError,
      msBetween,
      msWithin,
      F,
      pValue,
      sig: sigStars(pValue),
    };
  }

  /**
   * 精確雙尾 Dunnett 事後檢定校正 p 值
   */
  function dunnettTwoSidedPValue(dAbs, df, rhos) {
    if (!Number.isFinite(dAbs)) return 0;
    if (dAbs <= 0) return 1;
    if (df <= 0 || !rhos.length) return null;
    if (rhos.length === 1) {
      return regularizedBeta(df / (df + dAbs * dAbs), df / 2, 0.5);
    }

    const nz = 56;
    const zMin = -6.5;
    const zMax = 6.5;
    const dz = (zMax - zMin) / nz;
    const zNodes = [];
    const zWeights = [];
    for (let i = 0; i < nz; i++) {
      const z = zMin + (i + 0.5) * dz;
      zNodes.push(z);
      zWeights.push(normalPdf(z) * dz);
    }

    const innerIntegral = (s) => {
      let sum = 0;
      for (let i = 0; i < nz; i++) {
        const z = zNodes[i];
        let prod = 1;
        for (let j = 0; j < rhos.length; j++) {
          const rho = rhos[j];
          const denom = Math.sqrt(Math.max(1e-12, 1 - rho * rho));
          const diff = normalCdf((dAbs * s - rho * z) / denom) - normalCdf((-dAbs * s - rho * z) / denom);
          if (diff <= 0) {
            prod = 0;
            break;
          }
          prod *= diff;
        }
        sum += zWeights[i] * prod;
      }
      return sum;
    };

    const halfDf = df / 2;
    const logConst = Math.log(2) + halfDf * Math.log(halfDf) - logGamma(halfDf);
    const sSpread = Math.max(0.6, 6.5 / Math.sqrt(2 * df));
    const sMin = Math.max(1e-4, 1 - sSpread);
    const sMax = 1 + sSpread;
    const ns = 52;
    const ds = (sMax - sMin) / ns;

    let probInside = 0;
    for (let i = 0; i < ns; i++) {
      const s = sMin + (i + 0.5) * ds;
      const logPdf = logConst + (df - 1) * Math.log(s) - halfDf * s * s;
      if (logPdf < -35) continue;
      probInside += Math.exp(logPdf) * ds * innerIntegral(s);
    }
    return Math.max(0, Math.min(1, 1 - probInside));
  }

  /**
   * 精確 Studentized Range (Tukey-Kramer / Tukey HSD) 雙尾校正 p 值
   * P(Q_{k, df} <= q) = ∫ f_chi(s; df) * [ k ∫ φ(z) (Φ(z) - Φ(z - q*s))^(k-1) dz ] ds
   */
  function tukeyPValue(qAbs, k, df) {
    if (!Number.isFinite(qAbs)) return 0;
    if (qAbs <= 0) return 1;
    if (k < 2 || df <= 0) return null;
    if (k === 2) {
      // Q_{2, df} = sqrt(2) * |t_{df}|
      const t = qAbs / Math.SQRT2;
      return regularizedBeta(df / (df + t * t), df / 2, 0.5);
    }

    const nz = 64;
    const zMin = -6.0;
    const zMax = 6.5;
    const dz = (zMax - zMin) / nz;
    const zNodes = [];
    const zPdf = [];
    const zCdf = [];
    for (let i = 0; i < nz; i++) {
      const z = zMin + (i + 0.5) * dz;
      zNodes.push(z);
      zPdf.push(normalPdf(z) * dz);
      zCdf.push(normalCdf(z));
    }

    const rangeCdf = (w) => {
      if (w <= 0) return 0;
      let sum = 0;
      for (let i = 0; i < nz; i++) {
        const diff = zCdf[i] - normalCdf(zNodes[i] - w);
        if (diff > 0) {
          sum += zPdf[i] * Math.pow(diff, k - 1);
        }
      }
      return Math.min(1, k * sum);
    };

    const halfDf = df / 2;
    const logConst = Math.log(2) + halfDf * Math.log(halfDf) - logGamma(halfDf);
    const sSpread = Math.max(0.65, 6.5 / Math.sqrt(2 * df));
    const sMin = Math.max(1e-4, 1 - sSpread);
    const sMax = 1 + sSpread;
    const ns = 56;
    const ds = (sMax - sMin) / ns;

    let probInside = 0;
    for (let i = 0; i < ns; i++) {
      const s = sMin + (i + 0.5) * ds;
      const logPdf = logConst + (df - 1) * Math.log(s) - halfDf * s * s;
      if (logPdf < -35) continue;
      probInside += Math.exp(logPdf) * ds * rangeCdf(qAbs * s);
    }
    return Math.max(0, Math.min(1, 1 - probInside));
  }

  /**
   * 核心統計匯總函數
   * records: Array<{ group, value, batchId? }>
   */
  function summarizeGroups(records, controlGroupName, options = {}) {
    const normalize = options.normalize !== false;
    const perBatchNorm = Boolean(options.perBatchNorm);
    const useLog2 = Boolean(options.useLog2);
    const isPaired = Boolean(options.isPaired);
    const useGG = options.useGG !== false;
    const useWelchAnova = Boolean(options.useWelchAnova) && !isPaired;
    const testMethod = options.testMethod || "anova_dunnett";

    // 1. 決定線性顯示值（Fold Change 或原始值）與統計檢定值（可含 Log2 轉換）
    const batchIds = [...new Set(records.map((r) => r.batchId || "single"))];
    const hasMultiBatch = batchIds.length > 1;
    const applyPerBatch = normalize && perBatchNorm && hasMultiBatch;

    // 計算各批次對照組均值（供 Per-batch Normalization）
    const batchCtrlMean = new Map();
    if (applyPerBatch) {
      for (const bid of batchIds) {
        const vals = records
          .filter((r) => (r.batchId || "single") === bid && r.group === controlGroupName)
          .map((r) => r.value)
          .filter((v) => Number.isFinite(v) && v > 0);
        batchCtrlMean.set(bid, vals.length ? meanOf(vals) : 0);
      }
    }

    const globalCtrlVals = records
      .filter((r) => r.group === controlGroupName)
      .map((r) => r.value)
      .filter((v) => Number.isFinite(v) && v > 0);
    const globalCtrlMean = globalCtrlVals.length ? meanOf(globalCtrlVals) : 0;

    const groupLinearMap = new Map();
    const groupStatMap = new Map();
    const warnings = [];
    let invalidLog2 = false;
    let missingBatchCtrl = false;

    for (const rec of records) {
      const g = rec.group || "未分組";
      if (!groupLinearMap.has(g)) {
        groupLinearMap.set(g, []);
        groupStatMap.set(g, []);
      }
      const bid = rec.batchId || "single";
      let div = 1;
      if (normalize) {
        if (applyPerBatch) {
          const bMean = batchCtrlMean.get(bid) || 0;
          if (bMean > 0) div = bMean;
          else {
            missingBatchCtrl = true;
            div = globalCtrlMean > 0 ? globalCtrlMean : 1;
          }
        } else {
          div = globalCtrlMean > 0 ? globalCtrlMean : 1;
        }
      }

      const linearVal = rec.value / div;
      // Paired 模式（Paired t / RM-ANOVA）本身會扣除配對個體/批次效應，不可先除批次 Control 否則 Control 變異歸零；
      // Unpaired 多批次逐組校正則使用批次校正後的值以消除跨膜誤差。
      const baseStatVal = !isPaired && applyPerBatch ? linearVal : rec.value;

      let statVal = baseStatVal;
      if (useLog2) {
        if (baseStatVal > 0) statVal = Math.log2(baseStatVal);
        else {
          invalidLog2 = true;
          statVal = Math.log2(1e-6);
        }
      }

      groupLinearMap.get(g).push(linearVal);
      groupStatMap.get(g).push(statVal);
    }

    if (missingBatchCtrl) {
      warnings.push("部分圖組缺少所選對照組（Control）或對照組灰階為 0，已改用總對照組均值替代歸一化。");
    }
    if (invalidLog2) {
      warnings.push("偵測到數值 ≤ 0，Log2 轉換已以極小正值替代，建議檢查背景扣除與 ROI 框選。");
    }

    const groupNames = [...groupLinearMap.keys()];
    const statGroups = groupNames.map((g) => ({ group: g, values: groupStatMap.get(g) }));
    // 兩組防呆：當組數剛好為 2 時，強制改用 t-test（Welch / Paired），不執行 ANOVA
    const effectiveTestMethod =
      groupNames.length === 2 && (testMethod === "anova_dunnett" || testMethod === "anova_tukey")
        ? "welch"
        : testMethod;

    // 異質變異數檢查（Unpaired、3 組以上）
    const groupVars = statGroups.map((g) => varianceOf(g.values));
    const maxVar = groupVars.length ? Math.max(...groupVars) : 0;
    const minVar = groupVars.length ? Math.min(...groupVars) : 0;
    const varRatio = minVar > 1e-18 ? maxVar / minVar : maxVar > 0 ? Infinity : 1;

    if (!isPaired && groupNames.length >= 3) {
      if (maxVar > 0 && minVar === 0) {
        warnings.push(
          applyPerBatch
            ? "偵測到有組別（例如每批次僅 1 道對照組經逐批次歸一化後）變異數為 0，Log2 轉換與 Welch ANOVA 皆無法消除此問題；建議改用「配對 / 重複測量 (RM-ANOVA)」模式。"
            : "偵測到有組別變異數為 0（異質變異數），傳統 ANOVA 可能造成假陽性，請檢查數據或考慮改用配對模式。"
        );
      } else if (!useLog2 && !useWelchAnova && maxVar > 0 && minVar > 0 && varRatio > 4) {
        warnings.push(
          `組間變異數差異過大（最大為最小的 ${varRatio.toFixed(1)} 倍），建議勾選「不假設等變異數 (Welch / Brown-Forsythe + Dunnett's T3)」或「Log2 轉換統計」。`
        );
      }
    }

    if (!isPaired && hasMultiBatch && !applyPerBatch) {
      warnings.push("偵測到跨多個圖組（多批次）合併統計，建議同時勾選「依對照組均值歸一化」與「跨圖組逐批次歸一化」以消除跨膜批次誤差。");
    }

    // 計算 ANOVA / RM-ANOVA / Welch & Brown-Forsythe ANOVA
    const extraDfDeduct = !isPaired && applyPerBatch ? batchIds.length - 1 : 0;
    let anova = null;
    let brownForsythe = null;
    if (effectiveTestMethod === "anova_dunnett" || effectiveTestMethod === "anova_tukey") {
      if (isPaired) {
        anova = rmOneWayAnova(statGroups, useGG);
      } else if (useWelchAnova && groupNames.length >= 3) {
        anova = welchAnova(statGroups);
        brownForsythe = brownForsytheAnova(statGroups);
        if (brownForsythe?.error) brownForsythe = null;
      } else {
        anova = oneWayAnova(statGroups, extraDfDeduct);
      }
      if (anova?.error) {
        warnings.push(anova.error);
        anova = null;
      }
    }

    const useGgPostHoc = Boolean(isPaired && anova?.ggApplied);
    const useT3PostHoc = Boolean(!isPaired && useWelchAnova && groupNames.length >= 3 && anova);

    if (isPaired && groupNames.length >= 3 && !useGG) {
      warnings.push("目前未啟用 Geisser-Greenhouse 球狀性校正（假設球狀性成立）；若各組重複測量間變異差異較大，建議勾選 GG 校正（GraphPad Prism 預設標準）。");
    }

    const ctrlIdx = groupNames.indexOf(controlGroupName);
    const ctrlStatVals = ctrlIdx >= 0 ? statGroups[ctrlIdx].values : [];
    const n0 = ctrlStatVals.length;
    const ctrlStatMean = meanOf(ctrlStatVals);
    const treatGroups = statGroups.filter((g) => g.group !== controlGroupName);
    const rhos =
      n0 > 0 ? treatGroups.map((g) => Math.sqrt(g.values.length / (g.values.length + n0))) : [];

    // 兩兩比較結果（Tukey-Kramer / GG 逐對配對 Tukey / Dunnett's T3）
    const pairwise = [];
    if (effectiveTestMethod === "anova_tukey" && anova && anova.df2 > 0) {
      const k = statGroups.length;
      const numPairs = (k * (k - 1)) / 2;
      for (let i = 0; i < k; i++) {
        for (let j = i + 1; j < k; j++) {
          const g1 = statGroups[i];
          const g2 = statGroups[j];
          const m1 = meanOf(g1.values);
          const m2 = meanOf(g2.values);
          const n1 = g1.values.length;
          const n2 = g2.values.length;
          let qVal;
          let pVal;
          if (useT3PostHoc) {
            const wp = welchPairStats(g1.values, g2.values);
            qVal = wp ? wp.tAbs : null;
            pVal = wp ? dunnettT3PValue(wp.tAbs, wp.df, numPairs) : null;
          } else if (useGgPostHoc) {
            // GraphPad Prism GG 標準：使用該兩組配對差值之獨立標準誤 SE_diff，自由度 df = n - 1
            const seDiff = pairedDiffSe(g1.values, g2.values);
            const dfPair = n1 - 1;
            qVal =
              seDiff != null && seDiff > 1e-18
                ? (Math.SQRT2 * Math.abs(m1 - m2)) / seDiff
                : Math.abs(m1 - m2) <= 1e-12
                  ? 0
                  : Infinity;
            pVal = dfPair > 0 ? tukeyPValue(qVal, k, dfPair) : null;
          } else {
            const se = Math.sqrt((anova.msWithin / 2) * (1 / n1 + 1 / n2));
            qVal = se > 1e-18 ? Math.abs(m1 - m2) / se : m1 === m2 ? 0 : Infinity;
            pVal = tukeyPValue(qVal, k, anova.df2);
          }
          const dispM1 = meanOf(groupLinearMap.get(g1.group));
          const dispM2 = meanOf(groupLinearMap.get(g2.group));
          pairwise.push({
            i,
            j,
            groupA: g1.group,
            groupB: g2.group,
            meanDiff: dispM2 - dispM1,
            qValue: qVal,
            pValue: pVal,
            sig: sigStars(pVal),
          });
        }
      }
    }

    // 組合每組摘要
    const summaries = groupNames.map((group, idx) => {
      const linVals = groupLinearMap.get(group);
      const stVals = groupStatMap.get(group);
      const n = linVals.length;
      const mean = meanOf(linVals);
      const sd = Math.sqrt(varianceOf(linVals));
      const sem = n > 0 ? sd / Math.sqrt(n) : 0;
      const isCtrl = group === controlGroupName;

      let pValue = null;
      if (!isCtrl) {
        if (effectiveTestMethod === "anova_tukey") {
          const pair = pairwise.find(
            (p) => (p.i === ctrlIdx && p.j === idx) || (p.j === ctrlIdx && p.i === idx)
          );
          pValue = pair ? pair.pValue : null;
        } else if (effectiveTestMethod === "anova_dunnett") {
          if (anova && anova.df2 > 0 && n > 0 && n0 > 0) {
            const stMean = meanOf(stVals);
            if (useT3PostHoc) {
              const wp = welchPairStats(stVals, ctrlStatVals);
              pValue = wp ? dunnettT3PValue(wp.tAbs, wp.df, Math.max(1, groupNames.length - 1)) : null;
            } else if (useGgPostHoc) {
              // GraphPad Prism GG 標準：逐對配對差值標準誤 SE_diff，自由度 df = n - 1
              const seDiff = pairedDiffSe(stVals, ctrlStatVals);
              const dfPair = n - 1;
              const dAbs =
                seDiff != null && seDiff > 1e-18
                  ? Math.abs(stMean - ctrlStatMean) / seDiff
                  : Math.abs(stMean - ctrlStatMean) <= 1e-12
                    ? 0
                    : Infinity;
              pValue = dfPair > 0 ? dunnettTwoSidedPValue(dAbs, dfPair, rhos) : null;
            } else {
              const sp = Math.sqrt(anova.msWithin);
              const se = sp * Math.sqrt(1 / n + 1 / n0);
              const dAbs = se > 1e-18 ? Math.abs(stMean - ctrlStatMean) / se : stMean === ctrlStatMean ? 0 : Infinity;
              pValue = dunnettTwoSidedPValue(dAbs, anova.df2, rhos);
            }
          }
        } else {
          if (isPaired && stVals.length !== ctrlStatVals.length) {
            warnings.push(
              `配對 t 檢定要求比較組別樣本數必須相等（${group} n=${stVals.length}，${controlGroupName} n=${ctrlStatVals.length}），已略過該組配對計算。`
            );
            pValue = null;
          } else {
            pValue = isPaired ? pairedTTest(stVals, ctrlStatVals) : welchTTest(stVals, ctrlStatVals);
          }
        }
      }

      return {
        group,
        n,
        values: linVals,
        mean,
        sd,
        sem,
        isCtrl,
        pValue,
        sig: isCtrl ? "對照組" : sigStars(pValue),
      };
    });

    // 智慧統計方法建議（依實際組數、樣本數、批次數與變異數分佈自動判斷）
    const ns = statGroups.map((g) => g.values.length);
    const minN = ns.length ? Math.min(...ns) : 0;
    const maxN = ns.length ? Math.max(...ns) : 0;
    const equalN = minN === maxN;
    const kCount = groupNames.length;
    const dataMeta = `共 ${kCount} 組、樣本數 n=${equalN ? minN : `${minN}–${maxN}`}${hasMultiBatch ? `、跨 ${batchIds.length} 個圖組` : "、單一圖組"}${
      kCount >= 2 && minN >= 2
        ? minVar === 0 && maxVar > 0
          ? "、含變異數為 0 組別"
          : `、組間變異數比 ${Number.isFinite(varRatio) ? `${varRatio.toFixed(1)}x` : "∞"}`
        : ""
    }`;

    let recommendation = { title: "", detail: "", meta: dataMeta, matched: false };
    if (kCount < 2 || minN < 2) {
      recommendation = {
        meta: dataMeta,
        matched: false,
        title: "樣本數不足，尚無法執行顯著性檢定",
        detail: "建議每個實驗分組至少有 n ≥ 3 個獨立重複樣本（可新增多個獨立重複圖組後全選合併統計）。",
      };
    } else if (kCount === 2) {
      if (equalN && hasMultiBatch) {
        recommendation = {
          meta: dataMeta,
          matched: true,
          title: isPaired
            ? "目前設定符合建議：配對 t 檢定（Paired t-test）"
            : "目前設定符合建議：獨立樣本 Welch's t-test（若屬同膜配對重複亦可改選配對模式）",
          detail:
            "兩組比較已自動套用 t 檢定。若每個圖組代表一次同批次配對重複實驗（如 Rep 1–3 同膜對照），選「配對模式」可消除跨膜誤差；若為完全獨立樣本則維持「獨立樣本 Welch's t-test」。",
        };
      } else if (!equalN && isPaired) {
        recommendation = {
          meta: dataMeta,
          matched: false,
          title: "建議切換：獨立樣本 Welch's t-test",
          detail: "兩組樣本數不相等，無法進行配對 t 檢定；請將實驗設計模式切換為「獨立樣本 (Unpaired)」。",
        };
      } else {
        recommendation = {
          meta: dataMeta,
          matched: true,
          title: isPaired
            ? "目前設定符合建議：配對 t 檢定（Paired t-test）"
            : "目前設定符合建議：獨立樣本 Welch's t-test",
          detail: equalN
            ? "兩組比較不需使用 ANOVA；Welch's t-test 不假設兩組變異數相等，為目前最穩健的選擇（若兩組為配對樣本，亦可選配對模式）。"
            : "兩組樣本數不相等，Welch's t-test 可直接處理不等樣本數與異質變異。",
        };
      }
    } else {
      // k >= 3
      const isAnovaMethod = effectiveTestMethod === "anova_dunnett" || effectiveTestMethod === "anova_tukey";
      if (minVar === 0 && maxVar > 0) {
        const isMatched = Boolean(equalN && isPaired && useGG && isAnovaMethod);
        recommendation = {
          meta: dataMeta,
          matched: isMatched,
          title: isMatched
            ? "目前設定符合建議：配對模式 RM-ANOVA + Geisser-Greenhouse 校正"
            : equalN
              ? "強烈建議：配對模式 RM-ANOVA + Geisser-Greenhouse 校正"
              : "偵測到有組別變異數為 0，請檢查歸一化與分組設定",
          detail: equalN
            ? "每張膜僅 1 道對照組並逐批次歸一化後，對照組會全為 1.0（SD=0），不適合 Unpaired ANOVA 或 Welch ANOVA；使用「配對 / 重複測量 (RM-ANOVA)」並勾選 GG 校正（Prism 標準）最為恰當。"
            : "部分組別數值完全相同（SD=0），傳統與 Welch ANOVA 皆受影響，建議確認泳道分組或增加重複次數。",
        };
      } else if (varRatio > 4) {
        const isMatched = Boolean(
          isAnovaMethod && ((!isPaired && (useWelchAnova || useLog2)) || (isPaired && equalN && useGG))
        );
        const activeLabel = isPaired
          ? "配對 RM-ANOVA + GG 校正"
          : useWelchAnova
            ? "Welch / Brown-Forsythe + Dunnett's T3"
            : "One-way ANOVA + Log2 轉換";
        recommendation = {
          meta: dataMeta,
          matched: isMatched,
          title: isMatched
            ? `目前設定符合建議：${activeLabel}`
            : equalN && hasMultiBatch
              ? "建議：獨立樣本 Welch / Brown-Forsythe + Dunnett's T3（或配對 RM-ANOVA GG）"
              : "建議：獨立樣本 Welch / Brown-Forsythe ANOVA + Dunnett's T3（或勾選 Log2 轉換）",
          detail:
            "目前組間變異數差異顯著（> 4 倍），違反傳統 One-way ANOVA 等變異假設。若欲維持線性尺度，建議勾選「不假設等變異數 (Welch / Brown-Forsythe + Dunnett's T3)」；若為比例誤差亦可勾選「Log2 轉換統計」；若屬配對重複實驗則適用「配對 RM-ANOVA (GG)」。",
        };
      } else if (equalN && hasMultiBatch) {
        const isMatched = Boolean(
          isAnovaMethod && ((isPaired && useGG) || (!isPaired && applyPerBatch))
        );
        const activeLabel = isPaired
          ? "配對 RM-ANOVA + GG 校正"
          : useWelchAnova
            ? "Welch / Brown-Forsythe + Dunnett's T3"
            : "獨立樣本 One-way ANOVA + 逐批次歸一化";
        recommendation = {
          meta: dataMeta,
          matched: isMatched,
          title: isMatched
            ? `目前設定符合建議：${activeLabel}`
            : "建議：配對 RM-ANOVA (GG) 或 獨立樣本 One-way ANOVA + 逐批次歸一化",
          detail:
            "組間變異數尚稱同質（≤ 4 倍）。若各圖組為同批次配對重複（Rep 1–3），選「配對 RM-ANOVA + GG 校正」檢定力佳且符合 Prism 預設；若為獨立樣本，用「One-way ANOVA + Dunnett's（比對照組）或 Tukey-Kramer（兩兩互比）」搭配逐批次歸一化即可。",
        };
      } else {
        const isMatched = Boolean(isAnovaMethod && (!isPaired || (equalN && useGG)));
        const activeLabel = isPaired
          ? "配對 RM-ANOVA + GG 校正"
          : useWelchAnova
            ? "Welch / Brown-Forsythe + Dunnett's T3"
            : effectiveTestMethod === "anova_tukey"
              ? "獨立樣本 One-way ANOVA + Tukey-Kramer"
              : "獨立樣本 One-way ANOVA + Dunnett's";
        recommendation = {
          meta: dataMeta,
          matched: isMatched,
          title: isMatched
            ? `目前設定符合建議：${activeLabel}`
            : "建議：獨立樣本 One-way ANOVA + Dunnett's（比對照組）或 Tukey-Kramer（兩兩互比）",
          detail:
            "各組變異數分佈均勻（≤ 4 倍），符合標準單因子變異數分析假設；若僅需與 Control 比較請選 Dunnett's，若需所有組別兩兩互相比較請選 Tukey-Kramer。",
        };
      }
    }

    return {
      summaries,
      anova,
      brownForsythe,
      pairwise,
      warnings,
      recommendation,
      testMethod: effectiveTestMethod,
      isPaired,
      useGG: useGgPostHoc,
      useWelchAnova: useT3PostHoc,
      useLog2,
    };
  }

  /**
   * 產生乾淨整齊的 Y 軸刻度（支援任意數量級：極小比值至 16-bit 原始灰階數億級，不產生過密格線或溢出標籤）
   */
  function formatTickLabel(val, step, yMax) {
    if (val === 0) return "0";
    const absVal = Math.abs(val);
    if (absVal >= 1e9) return `${Number((val / 1e9).toFixed(2))}G`;
    if (absVal >= 1e6) return `${Number((val / 1e6).toFixed(2))}M`;
    if (absVal >= 1e4) return `${Number((val / 1e3).toFixed(1))}k`;
    if (step < 1) {
      const mag = Math.floor(Math.log10(step));
      const norm = step / Math.pow(10, mag);
      const decimals = Math.min(6, Math.max(1, -mag + (Math.abs(norm - 2.5) < 1e-6 ? 1 : 0)));
      return val.toFixed(decimals);
    }
    return yMax <= 10 && step <= 2 ? val.toFixed(1) : String(Math.round(val));
  }

  function computeCleanYAxis(rawMax) {
    const safeMax = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : 1;
    const roughStep = safeMax / 5;
    const mag = Math.pow(10, Math.floor(Math.log10(roughStep)));
    const candidates = [1, 2, 2.5, 5, 10, 20].map((m) => m * mag);

    let step = candidates[candidates.length - 1];
    for (const candidate of candidates) {
      const tickCount = Math.ceil(safeMax / candidate);
      if (tickCount >= 2 && tickCount <= 6) {
        step = candidate;
        break;
      }
    }

    const count = Math.max(2, Math.ceil(safeMax / step));
    const yMax = count * step;
    const ticks = [];
    for (let i = 0; i <= count; i++) {
      const val = Number((i * step).toPrecision(10));
      const label = formatTickLabel(val, step, yMax);
      ticks.push({ val, label });
    }
    return { yMax, step, ticks };
  }

  function estimateLabelWidth(str, fontSize = 12) {
    let w = 0;
    for (const ch of String(str || "")) {
      w += /[^\x00-\x7f]/.test(ch) ? fontSize * 1.02 : fontSize * 0.64;
    }
    return w;
  }

  function renderBarChartSvg(summaries, options = {}) {
    const title = options.title || "相對表達量";
    const yLabel = options.yLabel || "Relative Expression";
    const errorType = options.errorType || "sd";
    const showDots = Boolean(options.showDots);
    const showSig = options.showSig !== false;
    const pairwise = Array.isArray(options.pairwise) ? options.pairwise : [];
    const isTukey = options.testMethod === "anova_tukey";

    const palette = ["#0f766e", "#2563eb", "#d97706", "#7c3aed", "#dc2626", "#059669", "#475569"];
    const barW = 54;
    const maxLabelW = summaries.reduce((m, s) => Math.max(m, estimateLabelWidth(s.group, 12)), 0);
    const slotW = Math.min(220, Math.max(90, Math.ceil(maxLabelW) + 20));
    const gap = Math.max(36, slotW - barW);
    const padL = 76;
    const padR = Math.max(32, Math.ceil(maxLabelW / 2) - Math.floor(barW / 2) + 12);
    const padB = 64;

    // 篩選顯著的兩兩比較括號（依跨距由短到長排序以利分層堆疊）
    const sigPairs =
      showSig && isTukey
        ? pairwise
            .filter((p) => p.sig && p.sig !== "ns" && p.sig !== "—")
            .sort((a, b) => a.j - a.i - (b.j - b.i) || a.i - b.i)
        : [];

    const bracketBandH = sigPairs.length ? Math.min(sigPairs.length, 6) * 24 + 14 : 0;
    const padT = 54 + bracketBandH;
    const plotW = Math.max(300, summaries.length * (barW + gap) + gap);
    const plotH = 260;
    const totalW = padL + plotW + padR;
    const totalH = padT + plotH + padB;

    let maxDataVal = 0;
    for (const s of summaries) {
      const err = errorType === "sem" ? s.sem : s.sd;
      const topDot = showDots && s.values.length ? Math.max(...s.values) : 0;
      maxDataVal = Math.max(maxDataVal, s.mean + err, topDot);
    }
    if (maxDataVal <= 0) maxDataVal = 1;

    // 預留少量頂部緩衝給非 Tukey 星號
    const targetTop = isTukey ? maxDataVal * 1.12 : maxDataVal * 1.18;
    const { yMax, ticks } = computeCleanYAxis(targetTop);
    const yToPx = (v) => padT + plotH - (v / yMax) * plotH;
    const cxOf = (idx) => padL + gap + idx * (barW + gap) + barW / 2;

    const parts = [];
    parts.push(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="${totalH}" viewBox="0 0 ${totalW} ${totalH}">`
    );
    parts.push(`<rect x="0" y="0" width="${totalW}" height="${totalH}" fill="#ffffff"/>`);

    // 標題
    parts.push(
      `<text x="${(totalW / 2).toFixed(1)}" y="26" text-anchor="middle" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="15" font-weight="700" fill="#0f172a">${escapeXml(title)}</text>`
    );

    // Y 軸整潔刻度與水平格線（如 0, 0.5, 1.0, 1.5, 2.0）
    for (const tk of ticks) {
      const y = yToPx(tk.val);
      parts.push(
        `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${padL + plotW}" y2="${y.toFixed(1)}" stroke="#e2e8f0" stroke-width="1"/>`
      );
      parts.push(
        `<line x1="${padL - 5}" y1="${y.toFixed(1)}" x2="${padL}" y2="${y.toFixed(1)}" stroke="#1e293b" stroke-width="1.2"/>`
      );
      parts.push(
        `<text x="${padL - 10}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-family="Arial, sans-serif" font-size="11" fill="#475569">${tk.label}</text>`
      );
    }

    // 座標軸線
    parts.push(
      `<line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#0f172a" stroke-width="1.5"/>`
    );
    parts.push(
      `<line x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" stroke="#0f172a" stroke-width="1.5"/>`
    );

    // Y 軸標籤
    parts.push(
      `<text x="18" y="${(padT + plotH / 2).toFixed(1)}" text-anchor="middle" transform="rotate(-90 18 ${(padT + plotH / 2).toFixed(1)})" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="12" font-weight="600" fill="#0f172a">${escapeXml(yLabel)}</text>`
    );

    // 長條、誤差線、散點
    summaries.forEach((s, idx) => {
      const cx = cxOf(idx);
      const x = cx - barW / 2;
      const yTop = yToPx(s.mean);
      const barH = Math.max(0, padT + plotH - yTop);
      const color = palette[idx % palette.length];
      const err = errorType === "sem" ? s.sem : s.sd;

      parts.push(
        `<rect x="${x.toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW}" height="${barH.toFixed(1)}" fill="${color}" fill-opacity="0.78" stroke="${color}" stroke-width="1.5" rx="3"/>`
      );

      if (err > 0) {
        const yErrTop = yToPx(s.mean + err);
        const yErrBot = yToPx(Math.max(0, s.mean - err));
        parts.push(
          `<line x1="${cx.toFixed(1)}" y1="${yErrTop.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yErrBot.toFixed(1)}" stroke="#0f172a" stroke-width="1.5"/>`
        );
        parts.push(
          `<line x1="${(cx - 8).toFixed(1)}" y1="${yErrTop.toFixed(1)}" x2="${(cx + 8).toFixed(1)}" y2="${yErrTop.toFixed(1)}" stroke="#0f172a" stroke-width="1.5"/>`
        );
        parts.push(
          `<line x1="${(cx - 8).toFixed(1)}" y1="${yErrBot.toFixed(1)}" x2="${(cx + 8).toFixed(1)}" y2="${yErrBot.toFixed(1)}" stroke="#0f172a" stroke-width="1.5"/>`
        );
      }

      if (showDots && s.values.length) {
        const spread = Math.min(26, barW * 0.52);
        s.values.forEach((val, j) => {
          const offset = s.values.length > 1 ? (j / (s.values.length - 1) - 0.5) * spread : 0;
          const dy = yToPx(val);
          parts.push(
            `<circle cx="${(cx + offset).toFixed(1)}" cy="${dy.toFixed(1)}" r="3.4" fill="#ffffff" stroke="#0f172a" stroke-width="1.4"/>`
          );
        });
      }

      // 非 Tukey 模式（Dunnett / Welch / Paired t）：於柱上方標示 vs 對照組顯著性
      if (showSig && !isTukey && !s.isCtrl && s.sig && s.sig !== "—") {
        const topVal = Math.max(s.mean + err, showDots && s.values.length ? Math.max(...s.values) : 0);
        const ySig = yToPx(topVal) - 10;
        parts.push(
          `<text x="${cx.toFixed(1)}" y="${Math.max(padT + 10, ySig).toFixed(1)}" text-anchor="middle" font-family="Arial, sans-serif" font-size="${s.sig === "ns" ? 11 : 14}" font-weight="700" fill="#0f172a">${escapeXml(s.sig)}</text>`
        );
      }

      // X 軸標籤
      parts.push(
        `<text x="${cx.toFixed(1)}" y="${padT + plotH + 22}" text-anchor="middle" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="12" font-weight="600" fill="#1e293b">${escapeXml(s.group)}</text>`
      );
      parts.push(
        `<text x="${cx.toFixed(1)}" y="${padT + plotH + 38}" text-anchor="middle" font-family="Arial, sans-serif" font-size="10" fill="#64748b">n=${s.n}</text>`
      );
    });

    // Tukey 兩兩比較顯著性括號（最多繪製 6 層避免畫面過密，完整表在下方顯示）
    if (showSig && isTukey && sigPairs.length) {
      const shownPairs = sigPairs.slice(0, 6);
      shownPairs.forEach((pair, tier) => {
        const x1 = cxOf(pair.i);
        const x2 = cxOf(pair.j);
        const midX = (x1 + x2) / 2;
        const yLine = padT - 12 - tier * 24;
        const tickLen = 6;
        parts.push(
          `<path d="M ${x1.toFixed(1)} ${(yLine + tickLen).toFixed(1)} L ${x1.toFixed(1)} ${yLine.toFixed(1)} L ${x2.toFixed(1)} ${yLine.toFixed(1)} L ${x2.toFixed(1)} ${(yLine + tickLen).toFixed(1)}" fill="none" stroke="#0f172a" stroke-width="1.3"/>`
        );
        parts.push(
          `<text x="${midX.toFixed(1)}" y="${(yLine - 3).toFixed(1)}" text-anchor="middle" font-family="Arial, sans-serif" font-size="13" font-weight="700" fill="#0f172a">${escapeXml(pair.sig)}</text>`
        );
      });
    }

    parts.push(`</svg>`);
    return { svg: parts.join("\n"), width: totalW, height: totalH };
  }

  global.BlotStats = {
    oneWayAnova,
    welchAnova,
    brownForsytheAnova,
    rmOneWayAnova,
    computeGeisserGreenhouseEpsilon,
    dunnettTwoSidedPValue,
    dunnettT3PValue,
    tukeyPValue,
    summarizeGroups,
    renderBarChartSvg,
    computeCleanYAxis,
  };
})(window);
