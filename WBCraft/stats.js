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

  function _t(key, fallback, params) {
    if (global.WBCraftI18n && typeof global.WBCraftI18n.t === "function") {
      return global.WBCraftI18n.t(key, params, fallback);
    }
    if (!params) return fallback;
    return String(fallback).replace(/\{(\w+)\}/g, (m, k) => (params[k] !== undefined ? String(params[k]) : m));
  }

  function _listSep() {
    return global.WBCraftI18n && typeof global.WBCraftI18n.listSep === "function"
      ? global.WBCraftI18n.listSep()
      : "、";
  }

  function _dispGroup(g) {
    if (global.WBCraftI18n && typeof global.WBCraftI18n.displayGroup === "function") {
      return global.WBCraftI18n.displayGroup(g);
    }
    return g || "未分組";
  }

  function _paren(text) {
    return global.WBCraftI18n && typeof global.WBCraftI18n.isEn === "function" && global.WBCraftI18n.isEn()
      ? ` (${text})`
      : `（${text}）`;
  }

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

  // High-precision erfc(x) using Cody's rational Chebyshev approximation (max relative error ~1e-15)
  function erfc(x) {
    const z = Math.abs(x);
    let ans;
    if (z <= 0.46875) {
      const y = z * z;
      const num =
        (((1.85777706184603153e-1 * y + 3.16112374387056560e0) * y + 1.13864154151050156e2) * y +
          3.77485237685302021e2) *
          y +
        3.20937758913846947e3;
      const den =
        (((1.0 * y + 2.36012909523441209e1) * y + 2.44024637934444173e2) * y +
          1.28261652607737228e3) *
          y +
        2.84423683343917062e3;
      ans = 1.0 - (z * num) / den;
    } else if (z <= 4.0) {
      const num =
        (((((((2.15311535474403846e-8 * z + 5.64188496988670089e-1) * z + 8.88314979438837594e0) *
          z +
          6.61191906371416295e1) *
          z +
          2.98635138197400131e2) *
          z +
          8.81952221241769090e2) *
          z +
          1.71204761263407058e3) *
          z +
          2.05107837782607147e3) *
          z +
        1.23033935479799725e3;
      const den =
        (((((((1.0 * z + 1.57449261107098347e1) * z + 1.17693950891312499e2) * z +
          5.37181101862009858e2) *
          z +
          1.62138957456669019e3) *
          z +
          3.29079923573345963e3) *
          z +
          4.36261909014324716e3) *
          z +
          3.43936767414372164e3) *
          z +
        1.23033935480374942e3;
      ans = Math.exp(-z * z) * (num / den);
    } else if (z < 26.5) {
      const y = 1.0 / (z * z);
      const num =
        ((((1.63153871373020978e-2 * y + 3.05326634961232344e-1) * y + 3.60344899949804439e-1) *
          y +
          1.25781726111229246e-1) *
          y +
          1.60837851487422766e-2) *
          y +
        6.58749161529837803e-4;
      const den =
        ((((1.0 * y + 2.56852019228982242e0) * y + 1.87295284992346047e0) * y +
          5.27905102951428412e-1) *
          y +
          6.05183413124413191e-2) *
          y +
        2.33520497626869185e-3;
      ans = (Math.exp(-z * z) / z) * (0.564189583547756287 - (y * num) / den);
    } else {
      ans = 0.0;
    }
    return x < 0 ? 2.0 - ans : ans;
  }

  function normalCdf(x) {
    return 0.5 * erfc(-x / Math.SQRT2);
  }

  function normalTailProb(x) {
    // 2 * (1 - normalCdf(x)) for x >= 0, avoiding cancellation near 1
    return erfc(x / Math.SQRT2);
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

  function welchTTestDetail(arr1, arr2) {
    const n1 = arr1.length;
    const n2 = arr2.length;
    if (n1 < 2 || n2 < 2) return null;
    const m1 = meanOf(arr1);
    const m2 = meanOf(arr2);
    const v1 = varianceOf(arr1);
    const v2 = varianceOf(arr2);
    const se2 = v1 / n1 + v2 / n2;
    if (se2 <= 1e-18) {
      const same = Math.abs(m1 - m2) <= 1e-12;
      return { pValue: same ? 1 : 0, tStat: same ? 0 : Infinity, df: n1 + n2 - 2 };
    }
    const t = Math.abs(m1 - m2) / Math.sqrt(se2);
    const num = se2 * se2;
    const den = (v1 / n1) ** 2 / (n1 - 1) + (v2 / n2) ** 2 / (n2 - 1);
    const df = den > 0 ? num / den : n1 + n2 - 2;
    return { pValue: regularizedBeta(df / (df + t * t), df / 2, 0.5), tStat: t, df };
  }

  function welchTTest(arr1, arr2) {
    const res = welchTTestDetail(arr1, arr2);
    return res ? res.pValue : null;
  }

  function pairedTTestDetail(arr1, arr2) {
    if (arr1.length !== arr2.length) return null;
    const n = arr1.length;
    if (n < 2) return null;
    const diffs = [];
    for (let i = 0; i < n; i++) diffs.push(arr1[i] - arr2[i]);
    const m = meanOf(diffs);
    const v = varianceOf(diffs);
    const df = n - 1;
    if (v <= 1e-18) {
      const same = Math.abs(m) <= 1e-12;
      return { pValue: same ? 1 : 0, tStat: same ? 0 : Infinity, df };
    }
    const t = Math.abs(m) / Math.sqrt(v / n);
    return { pValue: regularizedBeta(df / (df + t * t), df / 2, 0.5), tStat: t, df };
  }

  function pairedTTest(arr1, arr2) {
    const res = pairedTTestDetail(arr1, arr2);
    return res ? res.pValue : null;
  }

  function fTailPValue(F, df1, df2) {
    if (!Number.isFinite(F)) return 0;
    if (F <= 0) return 1;
    const effDf2 = Number.isFinite(df2) ? df2 : 1e9;
    return regularizedBeta(effDf2 / (effDf2 + df1 * F), effDf2 / 2, df1 / 2);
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
        return { error: _t("stats.errWelchMinN", "Welch ANOVA 要求每組樣本數至少為 2（n ≥ 2）。") };
      }
      if (s.v <= 1e-18) {
        return {
          error: _t(
            "stats.errWelchZeroVar",
            "Welch ANOVA 要求每組變異數大於 0（偵測到某組 SD = 0，無法計算倒數權重；若為跨膜單道對照組請改用配對 RM-ANOVA 模式）。"
          ),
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
    const pValue = fTailPValue(F, df1, df2);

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
        return { error: _t("stats.errBfMinN", "Brown-Forsythe ANOVA 要求每組樣本數至少為 2（n ≥ 2）。") };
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
      return { error: _t("stats.errBfZeroDenom", "Brown-Forsythe ANOVA 分母變異數為 0，無法計算。") };
    }

    let invDf2 = 0;
    for (const s of stats) {
      const ci = ((1 - s.n / N) * s.v) / denom;
      invDf2 += (ci * ci) / (s.n - 1);
    }

    const df1 = k - 1;
    const df2 = invDf2 > 1e-18 ? 1 / invDf2 : Infinity;
    const F = ssBetween / denom;
    const pValue = fTailPValue(F, df1, df2);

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
   * 以對數變數變換 u = ln(s) 對 S = sqrt(chi^2_df / df) 進行雙端指數衰減高精度數值積分，
   * 同時兼顧小自由度（df = 1, 2, 3，近 s=0 權重密集）與大自由度（df >= 100，自動聚焦 s=1 尖峰）。
   */
  function integrateOverChiScale(df, evalFn, ns = 128) {
    const halfDf = df / 2;
    const logConst = Math.log(2) + halfDf * Math.log(halfDf) - logGamma(halfDf);
    const invSqrtDf = 1 / Math.sqrt(df);
    const uMin = Math.max(-14, -10 * invSqrtDf - 36 / df);
    const uMax = 0.5 * Math.log(1 + 16 * invSqrtDf + 72 / df);
    const du = (uMax - uMin) / ns;
    let acc = 0;
    for (let i = 0; i < ns; i++) {
      const u = uMin + (i + 0.5) * du;
      const s = Math.exp(u);
      const logWeight = logConst + df * u - halfDf * s * s;
      if (logWeight < -60) continue;
      acc += Math.exp(logWeight) * du * evalFn(s);
    }
    return Math.max(0, Math.min(1, acc));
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
    return integrateOverChiScale(
      df,
      (s) => {
        // q = 1 - pOne = erfc(tAbs * s / sqrt(2)); 1 - (1 - q)^m = -expm1(m * log1p(-q))
        const q = normalTailProb(tAbs * s);
        return q >= 1 ? 1 : -Math.expm1(m * Math.log1p(-q));
      },
      160
    );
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
      if (g.values.length !== n) {
        return { error: _t("stats.errRmEqualN", "配對模式（RM-ANOVA）要求每組樣本數必須相等。") };
      }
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

    const nz = 160;
    const zMin = -7.5;
    const zMax = 7.5;
    const dz = (zMax - zMin) / nz;
    const zNodes = [];
    const zWeights = [];
    for (let i = 0; i < nz; i++) {
      const z = zMin + (i + 0.5) * dz;
      zNodes.push(z);
      zWeights.push(normalPdf(z) * dz);
    }

    const innerOutside = (s) => {
      let sum = 0;
      for (let i = 0; i < nz; i++) {
        const z = zNodes[i];
        let logProd = 0;
        let zeroed = false;
        for (let j = 0; j < rhos.length; j++) {
          const rho = rhos[j];
          const denom = Math.sqrt(Math.max(1e-12, 1 - rho * rho));
          const uHi = (dAbs * s - rho * z) / denom;
          const uLo = (-dAbs * s - rho * z) / denom;
          // 1 - (Phi(uHi) - Phi(uLo)) = Phi(-uHi) + Phi(uLo) = 0.5*(erfc(uHi/sqrt2) + erfc(-uLo/sqrt2))
          const tail = 0.5 * (erfc(uHi / Math.SQRT2) + erfc(-uLo / Math.SQRT2));
          if (tail >= 1) {
            zeroed = true;
            break;
          }
          logProd += Math.log1p(-tail);
        }
        const outP = zeroed ? 1 : -Math.expm1(logProd);
        sum += zWeights[i] * outP;
      }
      return sum;
    };

    return integrateOverChiScale(df, innerOutside, 128);
  }

  /**
   * 精確 Studentized Range (Tukey-Kramer / Tukey HSD) 雙尾校正 p 值
   * 直接對右尾機率 P(Q_{k, df} > q) = ∫ f_chi(s; df) * [ k ∫ φ(z) (Φ(z)^{k-1} - (Φ(z)-Φ(z-q*s))^{k-1}) dz ] ds
   * 進行數值積分，徹底消除 1 - probInside 的小 p 值精度損失。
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

    const nz = 120;
    const zMin = -7.5;
    const zMax = 7.5;
    const dz = (zMax - zMin) / nz;
    const zNodes = new Float64Array(nz);
    const zPdf = new Float64Array(nz);
    const zCdf = new Float64Array(nz);
    const zCdfPow = new Float64Array(nz);
    for (let i = 0; i < nz; i++) {
      const z = zMin + (i + 0.5) * dz;
      zNodes[i] = z;
      zPdf[i] = normalPdf(z) * dz;
      const c = normalCdf(z);
      zCdf[i] = c;
      zCdfPow[i] = Math.pow(c, k - 1);
    }

    const rangeOutside = (w) => {
      if (w <= 0) return 1;
      let sum = 0;
      for (let i = 0; i < nz; i++) {
        const a = zCdf[i];
        if (a <= 0) continue;
        const b = normalCdf(zNodes[i] - w);
        if (b <= 0) continue;
        const ratio = b / a;
        const delta = ratio >= 1 ? zCdfPow[i] : zCdfPow[i] * -Math.expm1((k - 1) * Math.log1p(-ratio));
        sum += zPdf[i] * delta;
      }
      return Math.max(0, Math.min(1, k * sum));
    };

    return integrateOverChiScale(df, (s) => rangeOutside(qAbs * s), 128);
  }

  /**
   * 核心統計匯總函數
   * records: Array<{ group, value, batchId? }>
   */
  /**
   * 偽重複防護：依「樣本編號 (Sample ID)」把同一生物樣本的技術重複泳道合併成一筆（取均值），
   * 使統計 n 等於獨立生物重複數。合併鍵 = 圖組 + 實驗分組 + 樣本編號。
   * 未啟用樣本編號時不改動資料，僅在偵測到同圖組同分組有同名泳道時提示可能的技術重複。
   */
  function collapseTechnicalReplicates(records) {
    const notes = [];
    const enabled = records.some((r) => r && r.sampleEnabled);
    if (!enabled) {
      const dupSeen = new Map();
      const dupNames = new Set();
      for (const r of records) {
        const nm = String(r.laneName || "").trim();
        if (!nm) continue;
        const k = `${r.batchId || "single"}\u0000${r.group}\u0000${nm}`;
        if (dupSeen.has(k)) dupNames.add(`${r.group}/${nm}`);
        dupSeen.set(k, true);
      }
      if (dupNames.size) {
        notes.push(
          _t(
            "stats.warnPseudoRep",
            "偵測到同一圖組、同一分組內有同名泳道（{names}{etc}），可能是同一樣本的技術重複；目前每道泳道皆被視為獨立樣本（n 以泳道數計），恐造成偽重複使 p 值偏小。若為技術重複，請在「泳道設定」勾選「啟用樣本編號 (Sample ID)」並為同一樣本的泳道填入相同編號。",
            {
              names: [...dupNames].slice(0, 4).join(_listSep()),
              etc: dupNames.size > 4 ? _t("common.etc", " 等") : "",
            }
          )
        );
      }
      return { records, notes, pairConflicts: [], mergedLanes: 0, mergedSamples: 0 };
    }
    const hasMultiBatch = new Set(records.map((r) => r.batchId || "single")).size > 1;
    const out = [];
    const buckets = new Map();
    const missing = [];
    for (const r of records) {
      const sid = r.sampleEnabled ? String(r.sampleId || "").trim() : "";
      if (!sid) {
        if (r.sampleEnabled) missing.push(`${r.laneName || _t("common.lane", "泳道")}${_paren(_dispGroup(r.group))}`);
        out.push({ ...r, techRepN: 1 });
        continue;
      }
      const key = `${r.batchId || "single"}\u0000${r.group}\u0000${sid}`;
      let b = buckets.get(key);
      if (!b) {
        b = { first: r, sid, items: [] };
        buckets.set(key, b);
        out.push(b);
      }
      b.items.push(r);
    }
    let mergedLanes = 0;
    let mergedSamples = 0;
    const pairConflicts = [];
    const partialPairInherits = [];
    const result = out.map((o) => {
      if (!o.items) return o;
      const vals = o.items.map((it) => it.value).filter((v) => Number.isFinite(v));
      if (o.items.length > 1) {
        mergedLanes += o.items.length;
        mergedSamples += 1;
      }
      let resolvedPairId = o.first.pairId || "";
      const hasPairEnabled = o.items.some((it) => Boolean(it.pairEnabled));
      if (o.items.length > 1 && hasPairEnabled) {
        const pairVals = o.items
          .filter((it) => Boolean(it.pairEnabled))
          .map((it) => String(it.pairId || "").trim());
        const uniqueNonEmpty = [...new Set(pairVals.filter(Boolean))];
        const hasEmpty = pairVals.some((v) => !v);
        const batchPrefix = hasMultiBatch ? `${o.first.batchName || o.first.batchId || ""} ` : "";
        const sampleTag = `${batchPrefix}${_dispGroup(o.first.group)}/${o.sid}`;
        if (uniqueNonEmpty.length > 1) {
          pairConflicts.push(`${sampleTag}${_paren(uniqueNonEmpty.join(" vs "))}`);
          resolvedPairId = uniqueNonEmpty.join("/");
        } else if (uniqueNonEmpty.length === 1) {
          resolvedPairId = uniqueNonEmpty[0];
          if (hasEmpty) {
            partialPairInherits.push(`${sampleTag} → ${uniqueNonEmpty[0]}`);
          }
        } else {
          resolvedPairId = "";
        }
      }
      return {
        ...o.first,
        pairId: resolvedPairId,
        value: vals.length ? meanOf(vals) : o.first.value,
        techRepN: o.items.length,
        laneName: o.items.map((it) => it.laneName).filter(Boolean).join("+") || o.first.laneName,
      };
    });
    if (mergedSamples > 0) {
      notes.push(
        _t(
          "stats.warnSampleMerged",
          "已依樣本編號 (Sample ID) 將 {lanes} 道技術重複泳道合併為 {samples} 個獨立樣本（取均值）；統計 n 以獨立生物樣本計，避免偽重複。",
          { lanes: mergedLanes, samples: mergedSamples }
        )
      );
    }
    if (partialPairInherits.length) {
      notes.push(
        _t(
          "stats.warnPairInherited",
          "同一樣本編號 (Sample ID) 的技術重複泳道中，部分泳道漏填配對編號（Pair ID），已自動沿用同一樣本已填寫的編號（{list}{etc}）；建議補齊以利核對。",
          {
            list: partialPairInherits.slice(0, 4).join(_listSep()),
            etc: partialPairInherits.length > 4 ? _t("common.etcCountGroups", " 等共 {n} 組", { n: partialPairInherits.length }) : "",
          }
        )
      );
    }
    if (missing.length) {
      notes.push(
        _t(
          "stats.warnSampleMissing",
          "已啟用樣本編號，但以下泳道未填編號，將視為獨立樣本：{list}{etc}。",
          {
            list: missing.slice(0, 4).join(_listSep()),
            etc: missing.length > 4 ? _t("common.etcCountLanes", " 等共 {n} 道", { n: missing.length }) : "",
          }
        )
      );
    }
    return { records: result, notes, pairConflicts, mergedLanes, mergedSamples };
  }

  function summarizeGroups(rawRecords, controlGroupName, options = {}) {
    const collapsedReps = collapseTechnicalReplicates(rawRecords);
    const records = collapsedReps.records;
    const normalize = options.normalize !== false;
    const perBatchNorm = Boolean(options.perBatchNorm);
    const useLog2 = Boolean(options.useLog2);
    const isPaired = Boolean(options.isPaired);
    const useGG = options.useGG !== false;
    const useWelchAnova = Boolean(options.useWelchAnova) && !isPaired;
    const testMethod = options.testMethod || "anova_dunnett";
    const laneOrderIncomplete = Boolean(options.laneOrderIncomplete);

    // 1. 決定線性顯示值（Fold Change 或原始值）與統計檢定值（可含 Log2 轉換）
    const batchIds = [...new Set(records.map((r) => r.batchId || "single"))];
    const hasMultiBatch = batchIds.length > 1;
    const applyPerBatch = normalize && perBatchNorm && hasMultiBatch;

    // 計算各批次對照組均值（包含所有有限值再檢核均值 > 0，確保對照組歸一化後均值嚴格為 1.0）
    const batchCtrlMean = new Map();
    if (applyPerBatch) {
      for (const bid of batchIds) {
        const vals = records
          .filter((r) => (r.batchId || "single") === bid && r.group === controlGroupName)
          .map((r) => r.value)
          .filter((v) => Number.isFinite(v));
        const bm = vals.length ? meanOf(vals) : 0;
        batchCtrlMean.set(bid, bm > 0 ? bm : 0);
      }
    }

    const globalCtrlVals = records
      .filter((r) => r.group === controlGroupName)
      .map((r) => r.value)
      .filter((v) => Number.isFinite(v));
    const rawGlobalCtrlMean = globalCtrlVals.length ? meanOf(globalCtrlVals) : 0;
    const globalCtrlMean = rawGlobalCtrlMean > 0 ? rawGlobalCtrlMean : 0;

    const groupLinearMap = new Map();
    const groupStatMap = new Map();
    const batchGroupRecords = new Map(); // bid -> Map(group -> Array<{ linearVal, rawVal, statVal }>)
    const hasExplicitPair = records.some((r) => Boolean(r.pairEnabled));
    const useKeyedPairing = hasMultiBatch || hasExplicitPair;
    const pairGroupRecords = new Map(); // pairKey -> Map(group -> Array<{ linearVal, rawVal, statVal }>)
    const pairLabelMap = new Map(); // pairKey -> readable label
    const pairBatchIdMap = new Map(); // pairKey -> bid
    const pairKeyList = [];
    const missingPairIdNotes = [];
    const warnings = [...collapsedReps.notes];
    let hasNonPositiveForLog2 = false;
    const nonPositiveLog2Groups = new Set();
    let missingBatchCtrl = false;
    const missingGlobalCtrl = Boolean(normalize && !applyPerBatch && globalCtrlMean <= 0 && records.length > 0);

    // 預先計算各筆記錄的線性顯示值與檢定基準值
    const preparedRecs = records.map((rec) => {
      const g = rec.group || "未分組";
      const bid = rec.batchId || "single";
      const batchName = rec.batchName || bid;
      const laneName = rec.laneName || "";
      const protein = rec.protein || "";
      const pairEnabled = Boolean(rec.pairEnabled);
      const rawPairId = pairEnabled ? String(rec.pairId || "").trim() : "";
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
      const sampleId = rec.sampleEnabled ? String(rec.sampleId || "").trim() : "";
      const techRepN = rec.techRepN || 1;
      return { g, bid, batchName, laneName, protein, pairEnabled, rawPairId, sampleId, techRepN, rawVal: rec.value, linearVal, baseStatVal };
    });

    const exportRecords = [];

    for (const pr of preparedRecs) {
      const { g, bid, batchName, laneName, protein, pairEnabled, rawPairId, sampleId, techRepN, rawVal, linearVal, baseStatVal } = pr;
      if (!groupLinearMap.has(g)) {
        groupLinearMap.set(g, []);
        groupStatMap.set(g, []);
      }

      const isNonPos = !(Number.isFinite(baseStatVal) && baseStatVal > 0);
      if (isNonPos && !(isPaired && useKeyedPairing)) {
        hasNonPositiveForLog2 = true;
        nonPositiveLog2Groups.add(g);
      }

      let statVal = baseStatVal;
      if (useLog2) {
        statVal = !isNonPos ? Math.log2(baseStatVal) : null;
      }

      exportRecords.push({
        protein,
        batchId: bid,
        batchName,
        laneName,
        group: g,
        pairEnabled,
        pairId: rawPairId,
        sampleId,
        techRepN,
        rawValue: rawVal,
        linearValue: linearVal,
        statValue: statVal,
      });

      groupLinearMap.get(g).push(linearVal);
      groupStatMap.get(g).push(statVal);
      if (!batchGroupRecords.has(bid)) batchGroupRecords.set(bid, new Map());
      const bgMap = batchGroupRecords.get(bid);
      if (!bgMap.has(g)) bgMap.set(g, []);
      bgMap.get(g).push({ linearVal, rawVal, statVal });

      if (isPaired && useKeyedPairing) {
        if (pairEnabled && !rawPairId) {
          const prefix = hasMultiBatch ? _t("stats.batchPrefix", "{batch} 的 ", { batch: batchName }) : "";
          missingPairIdNotes.push(`${prefix}${laneName || _t("common.lane", "泳道")}${_paren(_dispGroup(g))}`);
        } else {
          const pairKey = pairEnabled ? (hasMultiBatch ? `${bid}::${rawPairId}` : rawPairId) : bid;
          const pairLabel = pairEnabled ? (hasMultiBatch ? `${batchName} · ${rawPairId}` : rawPairId) : batchName;
          if (!pairGroupRecords.has(pairKey)) {
            pairGroupRecords.set(pairKey, new Map());
            pairLabelMap.set(pairKey, pairLabel);
            pairBatchIdMap.set(pairKey, bid);
            pairKeyList.push(pairKey);
          }
          const pgMap = pairGroupRecords.get(pairKey);
          if (!pgMap.has(g)) pgMap.set(g, []);
          pgMap.get(g).push({ linearVal, rawVal, statVal });
        }
      }
    }

    if (missingBatchCtrl) {
      warnings.push(_t("stats.warnPartialCtrl", "部分圖組缺少所選對照組（Control）或對照組灰階為 0，已改用總對照組均值替代歸一化。"));
    }
    if (missingGlobalCtrl) {
      warnings.push(_t("stats.warnCtrlNonPos", "所選對照組（Control）缺乏有效正值（均值 ≤ 0），無法歸一化至 1.0，圖表已維持原始尺度。"));
    }

    const groupNames = [...groupLinearMap.keys()];
    let pairedError = null;
    let pairedCollapsedTechReps = false;
    let pairMode = null;
    let pairLabels = null;
    let statGroups = groupNames.map((g) => ({ group: g, values: groupStatMap.get(g) }));

    // 配對模式嚴格依配對鍵（單膜 Pair ID、多膜 batchId 或圖組+Pair ID）配對，防止錯配與單配對內技術重複偽重複
    if (isPaired && useKeyedPairing && groupNames.length >= 2) {
      pairMode = hasExplicitPair ? (hasMultiBatch ? "batch_and_pair_id" : "pair_id") : "batch";
      if (collapsedReps.pairConflicts.length) {
        const list = collapsedReps.pairConflicts;
        pairedError = _t(
          "stats.errPairConflict",
          "同一樣本編號 (Sample ID) 的技術重複泳道填寫了不一致的配對編號（Pair ID）：{list}{etc}，無法進行配對檢定；請至「條帶分析與定量 → 泳道設定」將同一生物樣本的配對編號修正為一致。",
          {
            list: list.slice(0, 4).join(_listSep()),
            etc: list.length > 4 ? _t("common.etcCountGroups", " 等共 {n} 組", { n: list.length }) : "",
          }
        );
      } else if (missingPairIdNotes.length) {
        pairedError = _t(
          "stats.errPairMissing",
          "已啟用泳道配對編號（Pair ID），但以下泳道尚未填寫配對編號（{list}{etc}），無法進行配對檢定；請至「條帶分析與定量 → 泳道設定」補填編號（如 P1、P2）或取消勾選配對編號。",
          {
            list: missingPairIdNotes.slice(0, 4).join(_listSep()),
            etc: missingPairIdNotes.length > 4 ? _t("common.etcCountLanes", " 等共 {n} 道", { n: missingPairIdNotes.length }) : "",
          }
        );
      } else {
        const missingPairGroups = [];
        const countSet = new Set();
        let hasTechReplicates = false;
        const unitName = hasExplicitPair
          ? hasMultiBatch
            ? _t("stats.unitPairUnit", "配對單位")
            : _t("stats.unitPairId", "配對編號")
          : _t("stats.unitBatch", "圖組（批次）");

        for (const pKey of pairKeyList) {
          const pgMap = pairGroupRecords.get(pKey) || new Map();
          const pLabel = pairLabelMap.get(pKey) || pKey;
          for (const g of groupNames) {
            const list = pgMap.get(g) || [];
            if (list.length === 0) {
              missingPairGroups.push(
                _t("stats.missingPairGroupItem", "{unit} {label} 缺少「{group}」", {
                  unit: unitName,
                  label: pLabel,
                  group: _dispGroup(g),
                })
              );
            } else {
              countSet.add(list.length);
              if (list.length > 1) hasTechReplicates = true;
            }
          }
        }

        if (missingPairGroups.length) {
          pairedError = _t(
            "stats.errPairIncomplete",
            "配對模式要求每個{unit}皆包含所有實驗分組，目前資料不完整（{list}{etc}），無法進行配對檢定。",
            {
              unit: unitName,
              list: missingPairGroups.slice(0, 3).join(_listSep()),
              etc: missingPairGroups.length > 3 ? _t("common.etc", " 等") : "",
            }
          );
        } else {
          // 嚴格依 pairKeyList 順序建構各組配對值（同時重排顯示值以確保散點與配對連線完全對齊）；
          // 若單一配對單位內同組有多個技術重複，先取該單位內組均值再配對以避免偽重複
          const pairedStatMap = new Map();
          const pairedLinMap = new Map();
          const pairMeansGrid = [];
          for (const pKey of pairKeyList) {
            const pgMap = pairGroupRecords.get(pKey);
            const row = new Map();
            for (const g of groupNames) {
              const items = pgMap.get(g);
              const rawMean = meanOf(items.map((it) => it.rawVal));
              const linMean = meanOf(items.map((it) => it.linearVal));
              row.set(g, { rawMean, linMean });
            }
            pairMeansGrid.push(row);
          }

          const collapsedCtrlVals = pairMeansGrid
            .map((row) => row.get(controlGroupName)?.rawMean)
            .filter((v) => Number.isFinite(v));
          const rawCollapsedCtrlMean = collapsedCtrlVals.length ? meanOf(collapsedCtrlVals) : 0;
          const collapsedCtrlMean = rawCollapsedCtrlMean > 0 ? rawCollapsedCtrlMean : 0;

          // 逐批次歸一化遇不平衡技術重複時，先以各批次折疊後的對照組均值歸一化，確保圖表對照組均值嚴格為 1.000
          const collapsedBatchCtrlMean = new Map();
          if (hasTechReplicates && normalize && applyPerBatch) {
            const byBid = new Map();
            pairKeyList.forEach((pKey, idx) => {
              const bid = pairBatchIdMap.get(pKey) || "single";
              const ctrlVal = pairMeansGrid[idx]?.get(controlGroupName)?.rawMean;
              if (Number.isFinite(ctrlVal)) {
                if (!byBid.has(bid)) byBid.set(bid, []);
                byBid.get(bid).push(ctrlVal);
              }
            });
            for (const [bid, vals] of byBid.entries()) {
              const m = vals.length ? meanOf(vals) : 0;
              collapsedBatchCtrlMean.set(bid, m > 0 ? m : 0);
            }
          }

          groupNames.forEach((g) => {
            pairedStatMap.set(g, []);
            pairedLinMap.set(g, []);
          });
          pairMeansGrid.forEach((row, rowIdx) => {
            const pKey = pairKeyList[rowIdx];
            const rowBid = pairBatchIdMap.get(pKey) || "single";
            const rowBatchCtrl = collapsedBatchCtrlMean.get(rowBid) || 0;
            for (const g of groupNames) {
              const { rawMean, linMean } = row.get(g);
              const isNonPosMean = !(Number.isFinite(rawMean) && rawMean > 0);
              if (isNonPosMean) {
                hasNonPositiveForLog2 = true;
                nonPositiveLog2Groups.add(g);
              }
              let sVal = rawMean;
              if (useLog2) {
                sVal = !isNonPosMean ? Math.log2(rawMean) : null;
              }
              // 配對模式合併單位內技術重複時，無論全域或逐批次歸一化皆以折疊後對照均值歸一化，確保對照組顯示均值嚴格為 1.0
              let displayLinVal = linMean;
              if (hasTechReplicates && normalize) {
                if (applyPerBatch) {
                  const div = rowBatchCtrl > 0 ? rowBatchCtrl : collapsedCtrlMean > 0 ? collapsedCtrlMean : 1;
                  displayLinVal = rawMean / div;
                } else {
                  displayLinVal = collapsedCtrlMean > 0 ? rawMean / collapsedCtrlMean : rawMean;
                }
              }
              pairedStatMap.get(g).push(sVal);
              pairedLinMap.get(g).push(displayLinVal);
            }
          });
          statGroups = groupNames.map((g) => ({ group: g, values: pairedStatMap.get(g) }));
          groupNames.forEach((g) => groupLinearMap.set(g, pairedLinMap.get(g)));
          pairLabels = pairKeyList.map((k) => pairLabelMap.get(k) || k);
          if (hasTechReplicates) {
            pairedCollapsedTechReps = true;
            const unevenNote =
              countSet.size > 1
                ? _t("stats.unevenTechRepNote", "（各{unit}／分組技術重複泳道數不盡相同，已分別取各{unit}組均值後配對）", {
                    unit: unitName,
                  })
                : "";
            warnings.push(
              _t(
                "stats.warnPairedTechRep",
                "配對模式下偵測到單一{unit}內同組含多個技術重複泳道，已自動先計算各{unit}內組均值再進行配對檢定（配對樣本數 n = {n}）{uneven}，以避免偽重複。",
                { unit: unitName, n: pairKeyList.length, uneven: unevenNote }
              )
            );
          }
        }
      }
      if (pairedError) {
        warnings.push(pairedError);
      }
    } else if (collapsedReps.pairConflicts.length) {
      const list = collapsedReps.pairConflicts;
      warnings.push(
        _t(
          "stats.warnPairConflictUnpaired",
          "偵測到同一樣本編號 (Sample ID) 的技術重複泳道填寫了不一致的配對編號（Pair ID）：{list}{etc}；目前為獨立樣本模式不影響檢定，若後續切換至配對模式請先修正為一致。",
          {
            list: list.slice(0, 4).join(_listSep()),
            etc: list.length > 4 ? _t("common.etcCountGroups", " 等共 {n} 組", { n: list.length }) : "",
          }
        )
      );
    }
    if (isPaired && !useKeyedPairing && groupNames.length >= 2) {
      pairMode = "lane_order";
      if (laneOrderIncomplete) {
        pairedError = _t(
          "stats.errSingleBlotDropped",
          "單一圖組（單張膜）未啟用泳道「配對編號 (Pair ID)」，且偵測到部分泳道因缺測量框（ROI）或內參為 0 被排除；為避免剩餘泳道依左右順序靜默錯配，已中止配對檢定。請先補齊缺漏框選／內參，或至「條帶分析與定量 → 泳道設定」勾選啟用配對編號。"
        );
        warnings.push(pairedError);
      } else {
        warnings.push(
          _t(
            "stats.warnSingleBlotOrder",
            "單一圖組（單張膜）目前未啟用泳道「配對編號 (Pair ID)」，配對模式係依各實驗分組中泳道由左至右的順序兩兩配對；請確認各組內樣本順序完全對應，或至「條帶分析與定量 → 泳道設定」勾選啟用配對編號以嚴格指定配對關係。"
          )
        );
      }
    }

    const hasNonPositiveVal = hasNonPositiveForLog2;
    const log2Blocked = Boolean(useLog2 && hasNonPositiveVal);
    if (log2Blocked) {
      const affectedList = [...nonPositiveLog2Groups].map(_dispGroup).join(_listSep());
      const altAdvice =
        groupNames.length >= 3
          ? isPaired
            ? _t("stats.altLinearRm", "線性尺度下的配對 RM-ANOVA（GG 校正）")
            : _t("stats.altLinearBf", "線性尺度下的「不假設等變異數（Brown-Forsythe ANOVA + Dunnett's T3）」")
          : isPaired
            ? _t("stats.altLinearPairedT", "線性尺度下的配對 t 檢定")
            : _t("stats.altLinearWelchT", "線性尺度下的 Welch's t-test");
      warnings.push(
        _t(
          "stats.warnLog2Blocked",
          "偵測到「{groups}」含有 ≤ 0 數值（例如完整 Knockout 或無表現量背景組），數學上無法執行 Log2 轉換（若強行以偽常數替代會嚴重扭曲 Knockout 組與其他組的顯著性判定），已停用本次 Log2 顯著性檢定；請取消勾選「Log2 轉換統計」，改用{alt}，或確認背景扣除與 ROI 框選。",
          { groups: affectedList, alt: altAdvice }
        )
      );
    }

    // 偵測多批次膜間強度落差（供配對模式 Log2 引導）
    let batchIntensityRatio = 1;
    if (hasMultiBatch) {
      const bMeans = batchIds
        .map((bid) => {
          const bgMap = batchGroupRecords.get(bid);
          if (!bgMap) return 0;
          const allRaw = [];
          for (const items of bgMap.values()) {
            for (const it of items) {
              if (Number.isFinite(it.rawVal) && it.rawVal > 0) allRaw.push(it.rawVal);
            }
          }
          return allRaw.length ? meanOf(allRaw) : 0;
        })
        .filter((v) => v > 0);
      if (bMeans.length >= 2) {
        batchIntensityRatio = Math.max(...bMeans) / Math.min(...bMeans);
      }
    }

    if (isPaired && hasMultiBatch && !useLog2 && !pairedError) {
      const ratioTxt =
        batchIntensityRatio >= 1.5
          ? _t("stats.batchRatioTxt", "（偵測到不同批次的原始強度相差約 {ratio} 倍）", {
              ratio: batchIntensityRatio.toFixed(1),
            })
          : "";
      const chartScaleTxt = applyPerBatch
        ? _t("stats.chartScalePerBatch", "，而圖表顯示逐批次歸一化倍數")
        : normalize
          ? _t("stats.chartScaleGlobal", "，而圖表顯示總對照組歸一化倍數")
          : "";
      if (hasNonPositiveVal) {
        if (batchIntensityRatio >= 1.5) {
          warnings.push(
            _t(
              "stats.warnPairedLinearNonPos",
              "配對模式統計使用原始線性尺度{chartScale}{ratio}。因資料含有 ≤ 0 數值（如完整 Knockout 組）不適用 Log2 轉換，目前維持原始線性尺度執行配對檢定。",
              { chartScale: chartScaleTxt, ratio: ratioTxt }
            )
          );
        }
      } else {
        warnings.push(
          _t(
            "stats.warnPairedSuggestLog2",
            "配對模式統計使用原始尺度{chartScale}{ratio}。Western Blot 跨膜誤差多屬「乘性倍數」，直接對原始值執行配對檢定會大幅降低檢定力，強烈建議勾選「Log2 轉換統計」使配對檢定與倍率尺度一致。",
            { chartScale: chartScaleTxt, ratio: ratioTxt }
          )
        );
      }
    }

    // 兩組防呆：當組數剛好為 2 時，強制改用 t-test（Welch / Paired），不執行 ANOVA
    const effectiveTestMethod =
      groupNames.length === 2 && (testMethod === "anova_dunnett" || testMethod === "anova_tukey")
        ? "welch"
        : testMethod;

    // 3 組以上使用未校正 t-test 警告
    if (groupNames.length >= 3 && effectiveTestMethod === "welch") {
      warnings.push(
        _t(
          "stats.warnMultiGroupTTest",
          "目前共有 {k} 個實驗分組，卻選擇未進行多重比較校正的 t-test，會顯著提高假陽性率（Type I error）；3 組以上比較建議改選「ANOVA + Dunnett's」或「ANOVA + Tukey-Kramer」。",
          { k: groupNames.length }
        )
      );
    }

    // 異質變異數檢查（僅納入 n >= 2 且全為有限數值的組別，避免把單一樣本組 n=1 或 Log2 阻斷的 null 誤判為變異數為 0）
    const multiSampleGroups = log2Blocked ? [] : statGroups.filter((g) => g.values.length >= 2);
    const singleSampleGroupNames = statGroups.filter((g) => g.values.length < 2).map((g) => g.group);
    const groupVars = multiSampleGroups.map((g) => varianceOf(g.values));
    const maxVar = groupVars.length ? Math.max(...groupVars) : 0;
    const minVar = groupVars.length ? Math.min(...groupVars) : 0;
    const hasZeroVarGroup = groupVars.length >= 2 && maxVar > 0 && minVar <= 1e-18;
    const varRatio = minVar > 1e-18 ? maxVar / minVar : hasZeroVarGroup ? Infinity : 1;
    const ctrlGrpStat = statGroups.find((g) => g.group === controlGroupName);
    const ctrlZeroVarFromBatchNorm = Boolean(
      !log2Blocked &&
        !isPaired &&
        applyPerBatch &&
        ctrlGrpStat &&
        ctrlGrpStat.values.length >= 2 &&
        varianceOf(ctrlGrpStat.values) <= 1e-18 &&
        maxVar > 0
    );

    if (!isPaired && groupNames.length === 2 && ctrlZeroVarFromBatchNorm) {
      warnings.push(
        hasNonPositiveVal
          ? _t(
              "stats.warnDegenerateTNonPos",
              "偵測到逐批次歸一化後對照組變異數為 0（各批次皆固定為 1.0），獨立樣本 Welch's t-test 在數學上退化為線性倍數的單樣本 t 檢定；因資料含 ≤ 0 數值不適用 Log2，建議改用線性「配對模式 (Paired)」。"
            )
          : _t(
              "stats.warnDegenerateT",
              "偵測到逐批次歸一化後對照組變異數為 0（各批次皆固定為 1.0），獨立樣本 Welch's t-test 在數學上退化為線性倍數的單樣本 t 檢定；因 Western Blot 跨膜誤差多屬乘性倍率，建議改用「配對模式 (Paired) + Log2 轉換統計」（即 Ratio Paired t-test）。"
            )
      );
    } else if (!isPaired && effectiveTestMethod === "welch" && applyPerBatch && !ctrlZeroVarFromBatchNorm) {
      let validCtrlBatches = 0;
      for (const bid of batchIds) {
        if ((batchCtrlMean.get(bid) || 0) > 0) validCtrlBatches++;
      }
      if (validCtrlBatches >= 2) {
        const pairedHint = hasNonPositiveVal
          ? _t("stats.pairedHintLinear", "「配對模式 (Paired)」")
          : _t("stats.pairedHintLog2", "「配對模式 (Paired) + Log2 轉換統計」");
        warnings.push(
          _t(
            "stats.warnPerBatchWelchT",
            "提示：已同時啟用「跨圖組逐批次歸一化」（{batches} 批次）與獨立樣本 Welch's t-test。逐批次歸一化會將各批對照組均值釘為 1.0 而壓低對照組樣本變異數，Welch's t-test 未對對照組額外扣除批次自由度，p 值可能略偏寬鬆；若各圖組屬配對重複實驗，建議優先改用{hint}。",
            { batches: validCtrlBatches, hint: pairedHint }
          )
        );
      }
    }

    if (!isPaired && groupNames.length >= 3) {
      if (singleSampleGroupNames.length) {
        warnings.push(
          _t(
            "stats.warnSingleSample",
            "以下實驗分組僅有 1 個樣本（n = 1，無法估算該組內變異）：{groups}。建議補充獨立重複實驗至每組 n ≥ 3。",
            { groups: singleSampleGroupNames.map(_dispGroup).join(_listSep()) }
          )
        );
      }
      if (ctrlZeroVarFromBatchNorm) {
        const rmAdvice = hasNonPositiveVal
          ? _t("stats.rmAdviceLinear", "「配對 / 重複測量 (RM-ANOVA) + GG」")
          : _t("stats.rmAdviceLog2", "「配對 / 重複測量 (RM-ANOVA) + GG + Log2」");
        if (effectiveTestMethod === "welch") {
          warnings.push(
            _t(
              "stats.warnDegenerateAnovaWelchT",
              "偵測到逐批次歸一化後對照組變異數為 0（每批次僅 1 道對照組，SD = 0），獨立樣本 Welch's t-test 退化為單樣本檢定；3 組以上請改用{advice}。",
              { advice: rmAdvice }
            )
          );
        } else if (useWelchAnova) {
          warnings.push(
            _t(
              "stats.warnDegenerateAnovaHetero",
              "偵測到對照組經逐批次歸一化後變異數為 0（每批次僅 1 道對照組，SD = 0），已停用 Welch / Brown-Forsythe 與 Dunnett's T3 以免忽略對照組變異造成失真；請改用{advice}。",
              { advice: rmAdvice }
            )
          );
        } else {
          warnings.push(
            _t(
              "stats.warnDegenerateAnovaStd",
              "偵測到對照組經逐批次歸一化後變異數為 0（每批次僅 1 道對照組，SD = 0），已停用傳統 One-way ANOVA 以免產生失真 p 值；請改用{advice}。",
              { advice: rmAdvice }
            )
          );
        }
      } else if (hasZeroVarGroup) {
        if (useWelchAnova) {
          warnings.push(
            _t(
              "stats.warnZeroVarBf",
              "偵測到有組別變異數為 0（例如完整 Knockout / 無訊號條帶全為 0）：Welch ANOVA 因無法計算倒數權重已略過，已自動改以 Brown-Forsythe ANOVA 與 Dunnett's T3 執行不假設等變異數檢定。"
            )
          );
        } else {
          warnings.push(
            _t(
              "stats.warnZeroVarStd",
              "偵測到有組別變異數為 0（例如完整 Knockout / 無訊號條帶全為 0），可能違反傳統 One-way ANOVA 等變異假設；若各組離散程度落差大，建議勾選「不假設等變異數（Brown-Forsythe + Dunnett's T3）」作為輔助核對。"
            )
          );
        }
      } else if (!useLog2 && !useWelchAnova && maxVar > 0 && minVar > 1e-18 && varRatio > 4) {
        const logAlt = hasNonPositiveVal ? "" : _t("stats.logAltOr", "或「Log2 轉換統計」");
        warnings.push(
          _t(
            "stats.warnHighVarRatio",
            "組間變異數差異過大（最大為最小的 {ratio} 倍），建議勾選「不假設等變異數 (Welch / Brown-Forsythe + Dunnett's T3)」{logAlt}。",
            { ratio: varRatio.toFixed(1), logAlt }
          )
        );
      }
    }

    if (!isPaired && hasMultiBatch && !applyPerBatch) {
      warnings.push(
        _t(
          "stats.warnMultiBatchNorm",
          "偵測到跨多個圖組（多批次）合併統計，建議同時勾選「依對照組均值歸一化」與「跨圖組逐批次歸一化」以消除跨膜批次誤差。"
        )
      );
    }

    // 計算 ANOVA / RM-ANOVA / Welch & Brown-Forsythe ANOVA
    let anova = null;
    let brownForsythe = null;
    let batchDfDeduct = 0;
    if (!log2Blocked && (effectiveTestMethod === "anova_dunnett" || effectiveTestMethod === "anova_tukey")) {
      if (isPaired) {
        anova = pairedError ? null : rmOneWayAnova(statGroups, useGG);
      } else if (groupNames.length >= 3 && ctrlZeroVarFromBatchNorm) {
        anova = null;
        brownForsythe = null;
      } else if (useWelchAnova && groupNames.length >= 3) {
        anova = welchAnova(statGroups);
        brownForsythe = brownForsytheAnova(statGroups);
        if (brownForsythe?.error) brownForsythe = null;
        // 若僅因合理零變異組（如 KO 全 0）導致 Welch 無法算倒數權重但 Brown-Forsythe 成功，不重複報錯
        if (anova?.error && brownForsythe && hasZeroVarGroup) {
          anova = null;
        }
        if (applyPerBatch) {
          let validCtrlBatches = 0;
          for (const bid of batchIds) {
            if ((batchCtrlMean.get(bid) || 0) > 0) validCtrlBatches++;
          }
          if (validCtrlBatches >= 2) {
            const rmHint = hasNonPositiveVal
              ? _t("stats.rmHintLinear", "「配對 RM-ANOVA + GG」")
              : _t("stats.rmHintLog2", "「配對 RM-ANOVA + GG + Log2」");
            warnings.push(
              _t(
                "stats.warnPerBatchHetero",
                "提示：已同時啟用「跨圖組逐批次歸一化」（{batches} 批次）與「不假設等變異數（Welch / Brown-Forsythe + Dunnett's T3）」。逐批次歸一化會將各批對照組均值釘為 1.0 而壓低對照組樣本變異數，異質變異檢定未對對照組額外扣除批次自由度，對照組相關 p 值可能略偏寬鬆；若各圖組屬配對重複實驗，建議優先改用{hint}。",
                { batches: validCtrlBatches, hint: rmHint }
              )
            );
          }
        }
      } else {
        // Unpaired 跨批次逐批次歸一化固定了每個有效批次的對照組均值，扣除 (有效批次數 - 1) 個自由度
        let validCtrlBatches = 0;
        if (!isPaired && applyPerBatch) {
          for (const bid of batchIds) {
            if ((batchCtrlMean.get(bid) || 0) > 0) validCtrlBatches++;
          }
        }
        batchDfDeduct = !isPaired && applyPerBatch ? Math.max(0, validCtrlBatches - 1) : 0;
        anova = oneWayAnova(statGroups, batchDfDeduct);
        if (anova && batchDfDeduct > 0) {
          anova.batchDfDeduct = batchDfDeduct;
        }
        if (!anova && batchDfDeduct > 0) {
          warnings.push(
            _t(
              "stats.warnDfExhausted",
              "扣除跨批次歸一化所消耗的批次自由度後，組內剩餘自由度不足，無法執行 One-way ANOVA；請增加每組重複數或改用配對 RM-ANOVA 模式。"
            )
          );
        }
      }
      if (anova?.error) {
        if (isPaired && !pairedError) {
          pairedError = anova.error;
        }
        warnings.push(anova.error);
        anova = null;
      }
    }

    const useGgPostHoc = Boolean(isPaired && anova?.ggApplied);
    const hasUnequalOmnibus = Boolean(anova || brownForsythe);
    const useT3PostHoc = Boolean(!isPaired && useWelchAnova && groupNames.length >= 3 && hasUnequalOmnibus);

    if (isPaired && groupNames.length >= 3 && !useGG) {
      warnings.push(
        _t(
          "stats.warnNoGg",
          "目前未啟用 Geisser-Greenhouse 球狀性校正（假設球狀性成立）；若各組重複測量間變異差異較大，建議勾選 GG 校正（GraphPad Prism 預設標準）。"
        )
      );
    }

    const ctrlIdx = groupNames.indexOf(controlGroupName);
    const ctrlStatVals = ctrlIdx >= 0 ? statGroups[ctrlIdx].values : [];
    const n0 = ctrlStatVals.length;
    const ctrlStatMean = log2Blocked ? NaN : meanOf(ctrlStatVals);
    const treatGroups = statGroups.filter((g) => g.group !== controlGroupName);
    const rhos =
      n0 > 0 ? treatGroups.map((g) => Math.sqrt(g.values.length / (g.values.length + n0))) : [];

    // 兩兩比較結果（Tukey-Kramer / GG 逐對配對 Tukey / Dunnett's T3）
    const pairwise = [];
    if (!log2Blocked && effectiveTestMethod === "anova_tukey" && ((anova && anova.df2 > 0) || useT3PostHoc)) {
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
            meanDiff: dispM1 - dispM2,
            statMeanDiff: m1 - m2,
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
      const stVals = statGroups[idx].values;
      const n = linVals.length;
      const stN = stVals.length;
      const mean = meanOf(linVals);
      const sd = Math.sqrt(varianceOf(linVals));
      const sem = n > 0 ? sd / Math.sqrt(n) : 0;
      const isCtrl = group === controlGroupName;

      let pValue = null;
      let tStat = null;
      let tDf = null;
      let postHocStat = null;
      let postHocDf = null;
      let postHocStatName = "";
      if (!isCtrl && !log2Blocked) {
        if (effectiveTestMethod === "anova_tukey") {
          const pair = pairwise.find(
            (p) => (p.i === ctrlIdx && p.j === idx) || (p.j === ctrlIdx && p.i === idx)
          );
          pValue = pair ? pair.pValue : null;
        } else if (effectiveTestMethod === "anova_dunnett") {
          if (((anova && anova.df2 > 0) || useT3PostHoc) && stN > 0 && n0 > 0) {
            const stMean = meanOf(stVals);
            if (useT3PostHoc) {
              const wp = welchPairStats(stVals, ctrlStatVals);
              // vs 對照組模式僅做 k - 1 次比較，比照 GraphPad Prism 以 m = k - 1 進行 Dunnett's T3 (SMM) 校正
              pValue = wp ? dunnettT3PValue(wp.tAbs, wp.df, Math.max(1, groupNames.length - 1)) : null;
              postHocStat = wp ? wp.tAbs : null;
              postHocDf = wp ? wp.df : null;
              postHocStatName = "t (Dunnett's T3)";
            } else if (useGgPostHoc) {
              // GraphPad Prism GG 標準：逐對配對差值標準誤 SE_diff，自由度 df = n - 1
              const seDiff = pairedDiffSe(stVals, ctrlStatVals);
              const dfPair = stN - 1;
              const dAbs =
                seDiff != null && seDiff > 1e-18
                  ? Math.abs(stMean - ctrlStatMean) / seDiff
                  : Math.abs(stMean - ctrlStatMean) <= 1e-12
                    ? 0
                    : Infinity;
              pValue = dfPair > 0 ? dunnettTwoSidedPValue(dAbs, dfPair, rhos) : null;
              postHocStat = dfPair > 0 ? dAbs : null;
              postHocDf = dfPair > 0 ? dfPair : null;
              postHocStatName = "d (Dunnett GG)";
            } else {
              const sp = Math.sqrt(anova.msWithin);
              const se = sp * Math.sqrt(1 / stN + 1 / n0);
              const dAbs = se > 1e-18 ? Math.abs(stMean - ctrlStatMean) / se : stMean === ctrlStatMean ? 0 : Infinity;
              pValue = dunnettTwoSidedPValue(dAbs, anova.df2, rhos);
              postHocStat = dAbs;
              postHocDf = anova.df2;
              postHocStatName = "d (Dunnett)";
            }
          }
        } else {
          if (isPaired && pairedError) {
            pValue = null;
          } else if (isPaired && stVals.length !== ctrlStatVals.length) {
            const msg = _t(
              "stats.warnPairedUnequalN",
              "配對 t 檢定要求比較組別樣本數必須相等（{group} n={n1}，{ctrl} n={n2}），已略過該組配對計算。",
              { group: _dispGroup(group), n1: stVals.length, ctrl: _dispGroup(controlGroupName), n2: ctrlStatVals.length }
            );
            if (!pairedError) pairedError = msg;
            warnings.push(msg);
            pValue = null;
          } else {
            const res = isPaired ? pairedTTestDetail(stVals, ctrlStatVals) : welchTTestDetail(stVals, ctrlStatVals);
            pValue = res ? res.pValue : null;
            tStat = res ? res.tStat : null;
            tDf = res ? res.df : null;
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
        tStat,
        df: tDf,
        postHocStat,
        postHocDf,
        postHocStatName,
        sig: isCtrl ? _t("stats.sigCtrl", "對照組") : sigStars(pValue),
      };
    });

    // 智慧統計方法建議（依實際組數、樣本數、批次數與變異數分佈自動判斷）
    const ns = statGroups.map((g) => g.values.length);
    const minN = ns.length ? Math.min(...ns) : 0;
    const maxN = ns.length ? Math.max(...ns) : 0;
    const equalN = minN === maxN;
    const kCount = groupNames.length;
    const pairMetaTxt =
      isPaired && !pairedError
        ? pairMode === "pair_id"
          ? _t("stats.metaPairSingleId", "、單一圖組（依配對編號）")
          : pairMode === "batch_and_pair_id"
            ? _t("stats.metaPairBatchId", "、跨 {n} 個圖組（依圖組 + 配對編號）", { n: batchIds.length })
            : hasMultiBatch
              ? _t("stats.metaMultiBatch", "、跨 {n} 個圖組", { n: batchIds.length })
              : _t("stats.metaPairSingleOrder", "、單一圖組（依泳道順序）")
        : hasMultiBatch
          ? _t("stats.metaMultiBatch", "、跨 {n} 個圖組", { n: batchIds.length })
          : _t("stats.metaSingleBatch", "、單一圖組");
    const extraMetaTxt = log2Blocked
      ? _t("stats.metaNonPos", "、含 ≤ 0 數值（不適用 Log2）")
      : kCount >= 2 && minN >= 2
        ? hasZeroVarGroup
          ? _t("stats.metaZeroVar", "、含變異數為 0 組別")
          : _t("stats.metaVarRatio", "、組間變異數比 {ratio}", {
              ratio: Number.isFinite(varRatio) ? `${varRatio.toFixed(1)}x` : "∞",
            })
        : "";
    const dataMeta = _t("stats.dataMeta", "共 {k} 組、樣本數 n={n}{pairMeta}{extra}", {
      k: kCount,
      n: equalN ? minN : `${minN}–${maxN}`,
      pairMeta: pairMetaTxt,
      extra: extraMetaTxt,
    });

    let recommendation = { title: "", detail: "", meta: dataMeta, matched: false };
    if (pairedError) {
      recommendation = {
        meta: dataMeta,
        matched: false,
        title: _t("stats.recPairErrTitle", "配對資料結構不一致，請修正分組或改用獨立樣本模式"),
        detail: pairedError,
      };
    } else if (log2Blocked) {
      const affectedList = [...nonPositiveLog2Groups].map(_dispGroup).join(_listSep());
      recommendation = {
        meta: dataMeta,
        matched: false,
        title:
          kCount >= 3 && !isPaired
            ? _t("stats.recLog2Blk3Title", "含 0 值資料不適用 Log2：建議取消勾選 Log2，改用線性「Brown-Forsythe + Dunnett's T3」")
            : _t("stats.recLog2Blk2Title", "含 0 值資料不適用 Log2：建議取消勾選「Log2 轉換統計」改用線性尺度檢定"),
        detail: _t(
          "stats.recLog2BlkDetail",
          "「{groups}」含有 ≤ 0 數值（如完整 Knockout 或無訊號條帶）。Log2 無法處理 0 值，強行以偽常數替代會扭曲顯著性；請取消勾選「Log2 轉換統計」，3 組以上獨立樣本建議搭配「不假設等變異數（Brown-Forsythe + Dunnett's T3）」。",
          { groups: affectedList }
        ),
      };
    } else if (kCount < 2 || (!anova && minN < 2)) {
      recommendation = {
        meta: dataMeta,
        matched: false,
        title: _t("stats.recLowNTitle", "樣本數不足，尚無法執行顯著性檢定"),
        detail: _t("stats.recLowNDetail", "建議每個實驗分組至少有 n ≥ 3 個獨立重複樣本（可新增多個獨立重複圖組後全選合併統計）。"),
      };
    } else if (minN < 2) {
      recommendation = {
        meta: dataMeta,
        matched: false,
        title: _t("stats.recSingleNTitle", "部分分組僅有單一樣本 (n = 1)，統計檢定力偏低"),
        detail: _t("stats.recSingleNDetail", "雖可由其他組估算共同組內變異（One-way ANOVA），但 n = 1 的組別無法評估自身變異數；建議補充獨立重複實驗至每組 n ≥ 3。"),
      };
    } else if (kCount === 2) {
      if (ctrlZeroVarFromBatchNorm) {
        recommendation = {
          meta: dataMeta,
          matched: false,
          title: hasNonPositiveVal
            ? _t("stats.rec2DegNonPosTitle", "建議改用線性「配對模式 (Paired)」（Paired t-test）")
            : _t("stats.rec2DegLogTitle", "建議改用「配對模式 (Paired) + Log2 轉換統計」（Ratio Paired t-test）"),
          detail: hasNonPositiveVal
            ? _t(
                "stats.rec2DegNonPosDetail",
                "每批次僅 1 道對照組並逐批次歸一化後，對照組皆固定為 1.0（SD = 0），獨立樣本 Welch's t-test 僅能對線性倍數做單樣本檢定；因資料含 ≤ 0 數值（如完整 Knockout 組）不適用 Log2，建議改選線性「配對模式」執行配對 t 檢定。"
              )
            : _t(
                "stats.rec2DegLogDetail",
                "每批次僅 1 道對照組並逐批次歸一化後，對照組皆固定為 1.0（SD = 0），獨立樣本 Welch's t-test 僅能對線性倍數做單樣本檢定；改選「配對模式」並勾選「Log2 轉換統計」（同批次多道技術重複將自動折疊為批次均值配對）等同於生醫期刊標準的 Ratio Paired t-test，可同時消除跨膜乘性誤差並維持對稱變異。"
              ),
        };
      } else if (equalN && hasMultiBatch) {
        const pairedOk = !isPaired || useLog2 || hasNonPositiveVal || batchIntensityRatio < 1.5;
        recommendation = {
          meta: dataMeta,
          matched: isPaired ? pairedOk : true,
          title: isPaired
            ? pairedOk
              ? _t("stats.rec2MatchPairedTitle", "目前設定符合建議：配對 t 檢定{log}", {
                  log: useLog2 ? _t("stats.recLogSuffix", " + Log2 轉換") : "",
                })
              : _t("stats.rec2NeedLogTitle", "建議於配對模式同時勾選「Log2 轉換統計」")
            : hasNonPositiveVal
              ? _t("stats.rec2MatchWelchNonPosTitle", "目前設定符合建議：獨立樣本 Welch's t-test（若屬同膜配對重複亦可改選線性配對模式）")
              : _t("stats.rec2MatchWelchTitle", "目前設定符合建議：獨立樣本 Welch's t-test（若屬同膜配對重複亦可改選配對模式 + Log2）"),
          detail: hasNonPositiveVal
            ? _t(
                "stats.rec2MultiNonPosDetail",
                "兩組比較已自動套用 t 檢定。因資料含有 ≤ 0 數值不適用 Log2 轉換，若屬同批次配對重複實驗請使用線性「配對模式」；若為完全獨立樣本則維持「獨立樣本 Welch's t-test」。"
              )
            : _t(
                "stats.rec2MultiDetail",
                "兩組比較已自動套用 t 檢定。若每個圖組代表一次同批次配對重複實驗（如 Rep 1–3 同膜對照），選「配對模式」並勾選「Log2 轉換統計」可正確消除跨膜乘性誤差；若為完全獨立樣本則維持「獨立樣本 Welch's t-test」。"
              ),
        };
      } else if (!equalN && isPaired) {
        recommendation = {
          meta: dataMeta,
          matched: false,
          title: _t("stats.rec2UnequalTitle", "建議切換：獨立樣本 Welch's t-test"),
          detail: _t("stats.rec2UnequalDetail", "兩組樣本數不相等，無法進行配對 t 檢定；請將實驗設計模式切換為「獨立樣本 (Unpaired)」。"),
        };
      } else {
        recommendation = {
          meta: dataMeta,
          matched: true,
          title: isPaired
            ? _t("stats.rec2PairedOkTitle", "目前設定符合建議：配對 t 檢定（Paired t-test）")
            : _t("stats.rec2WelchOkTitle", "目前設定符合建議：獨立樣本 Welch's t-test"),
          detail: equalN
            ? _t(
                "stats.rec2EqualDetail",
                "兩組比較不需使用 ANOVA；Welch's t-test 不假設兩組變異數相等，為目前最穩健的選擇（若兩組為配對樣本，亦可選配對模式）。"
              )
            : _t("stats.rec2UnequalOkDetail", "兩組樣本數不相等，Welch's t-test 可直接處理不等樣本數與異質變異。"),
        };
      }
    } else {
      // k >= 3
      const isAnovaMethod = effectiveTestMethod === "anova_dunnett" || effectiveTestMethod === "anova_tukey";
      const pairedLogOk = !isPaired || !hasMultiBatch || useLog2 || hasNonPositiveVal;
      if (ctrlZeroVarFromBatchNorm) {
        const isMatched = Boolean(equalN && isPaired && useGG && isAnovaMethod && pairedLogOk);
        const needLogNote = hasMultiBatch && !hasNonPositiveVal ? _t("stats.recLogSuffix", " + Log2 轉換") : "";
        const rmExtra =
          hasMultiBatch && !hasNonPositiveVal
            ? _t("stats.recDegRmExtraLog", "與「Log2 轉換統計」（消除跨膜乘性亮度差異）")
            : hasNonPositiveVal
              ? _t("stats.recDegRmExtraNonPos", "（因資料含 ≤ 0 數值不適用 Log2，維持線性尺度）")
              : "";
        recommendation = {
          meta: dataMeta,
          matched: isMatched,
          title: isMatched
            ? _t("stats.recDegRmOkTitle", "目前設定符合建議：配對模式 RM-ANOVA + Geisser-Greenhouse 校正{log}", { log: needLogNote })
            : equalN
              ? _t("stats.recDegRmStrongTitle", "強烈建議：配對模式 RM-ANOVA + Geisser-Greenhouse 校正{log}", { log: needLogNote })
              : _t("stats.recDegCheckTitle", "偵測到對照組逐批次歸一化後變異數為 0，請檢查歸一化與分組設定"),
          detail: equalN
            ? _t(
                "stats.recDegRmDetail",
                "每張膜僅 1 道對照組並逐批次歸一化後，對照組會全為 1.0（SD=0），不適合 Unpaired ANOVA 或 Welch ANOVA；使用「配對 / 重複測量 (RM-ANOVA)」並勾選 GG 校正{extra}最為恰當。",
                { extra: rmExtra }
              )
            : _t("stats.recDegOtherDetail", "對照組經逐批次歸一化後數值完全相同（SD=0），建議每批增加對照組重複數或改用配對重複測量設計。"),
        };
      } else if (hasZeroVarGroup) {
        const isMatched = Boolean(
          isAnovaMethod && ((!isPaired && useWelchAnova) || (isPaired && equalN && useGG && pairedLogOk))
        );
        const activeLabel = isPaired
          ? _t("stats.recActiveRm", "配對 RM-ANOVA + GG 校正{log}", { log: useLog2 ? " + Log2" : "" })
          : "Brown-Forsythe ANOVA + Dunnett's T3";
        recommendation = {
          meta: dataMeta,
          matched: isMatched,
          title: isMatched
            ? _t("stats.recMatchFmt", "目前設定符合建議：{label}", { label: activeLabel })
            : _t("stats.recZeroVarTitle", "建議：不假設等變異數（Brown-Forsythe ANOVA + Dunnett's T3）或配對 RM-ANOVA (GG)"),
          detail: _t(
            "stats.recZeroVarDetail",
            "偵測到部分組別變異數為 0（例如完整 Knockout / 無訊號條帶全為 0）。含 0 值資料不適用 Log2 轉換；獨立樣本下建議勾選「不假設等變異數」以 Brown-Forsythe ANOVA + Dunnett's T3 穩健處理，或依實驗設計選擇線性配對 RM-ANOVA (GG)。"
          ),
        };
      } else if (varRatio > 4) {
        const isMatched = Boolean(
          isAnovaMethod && ((!isPaired && (useWelchAnova || useLog2)) || (isPaired && equalN && useGG && pairedLogOk))
        );
        const activeLabel = isPaired
          ? _t("stats.recActiveRm", "配對 RM-ANOVA + GG 校正{log}", { log: useLog2 ? " + Log2" : "" })
          : useWelchAnova
            ? "Welch / Brown-Forsythe + Dunnett's T3"
            : _t("stats.recActiveAnovaLog", "One-way ANOVA + Log2 轉換");
        const logOptTitle = hasNonPositiveVal ? "" : _t("stats.recLogOptParen", "（或勾選 Log2 轉換）");
        const pairedLogTitle = hasNonPositiveVal ? "" : _t("stats.recLogSuffix", " + Log2 轉換");
        recommendation = {
          meta: dataMeta,
          matched: isMatched,
          title: isMatched
            ? _t("stats.recMatchFmt", "目前設定符合建議：{label}", { label: activeLabel })
            : equalN && hasMultiBatch
              ? _t("stats.recHeteroMultiTitle", "建議：配對 RM-ANOVA (GG){log}（或獨立樣本 Welch / Brown-Forsythe + Dunnett's T3）", {
                  log: pairedLogTitle,
                })
              : _t("stats.recHeteroSingleTitle", "建議：獨立樣本 Welch / Brown-Forsythe ANOVA + Dunnett's T3{logOpt}", {
                  logOpt: logOptTitle,
                }),
          detail: hasNonPositiveVal
            ? _t(
                "stats.recHeteroNonPosDetail",
                "目前組間變異數差異顯著（> 4 倍），違反傳統 One-way ANOVA 等變異假設。因資料含有 ≤ 0 數值不適用 Log2 轉換，若屬多批次配對重複實驗建議線性「配對 RM-ANOVA (GG)」；若為獨立樣本，請勾選「不假設等變異數 (Welch / Brown-Forsythe + Dunnett's T3)」。"
              )
            : _t(
                "stats.recHeteroDetail",
                "目前組間變異數差異顯著（> 4 倍），違反傳統 One-way ANOVA 等變異假設。若屬多批次配對重複實驗，建議「配對 RM-ANOVA (GG) + Log2 轉換」；若為獨立樣本，請勾選「不假設等變異數 (Welch / Brown-Forsythe + Dunnett's T3)」或「Log2 轉換統計」。"
              ),
        };
      } else if (equalN && hasMultiBatch) {
        const isMatched = Boolean(
          isAnovaMethod && ((isPaired && useGG && pairedLogOk) || (!isPaired && applyPerBatch))
        );
        const activeLabel = isPaired
          ? _t("stats.recActiveRm", "配對 RM-ANOVA + GG 校正{log}", { log: useLog2 ? " + Log2" : "" })
          : useWelchAnova
            ? "Welch / Brown-Forsythe + Dunnett's T3"
            : _t("stats.recActiveAnovaBatch", "獨立樣本 One-way ANOVA + 逐批次歸一化");
        const pairedLogTitle = hasNonPositiveVal ? "" : _t("stats.recLogSuffix", " + Log2 轉換");
        recommendation = {
          meta: dataMeta,
          matched: isMatched,
          title: isMatched
            ? _t("stats.recMatchFmt", "目前設定符合建議：{label}", { label: activeLabel })
            : _t("stats.recMultiBatchTitle", "建議：配對 RM-ANOVA (GG){log} 或 獨立樣本 One-way ANOVA + 逐批次歸一化", {
                log: pairedLogTitle,
              }),
          detail: hasNonPositiveVal
            ? _t(
                "stats.recMultiBatchNonPosDetail",
                "若各圖組為同批次配對重複（Rep 1–3），因資料含 ≤ 0 數值不適用 Log2，選線性「配對 RM-ANOVA + GG 校正」即可；若為獨立樣本，用「One-way ANOVA + Dunnett's（比對照組）或 Tukey-Kramer（兩兩互比）」搭配逐批次歸一化（若變異落差大可勾選 Brown-Forsythe + Dunnett's T3）。"
              )
            : _t(
                "stats.recMultiBatchDetail",
                "若各圖組為同批次配對重複（Rep 1–3），選「配對 RM-ANOVA + GG 校正」並勾選「Log2 轉換統計」可消除跨膜乘性誤差並維持高檢定力；若為獨立樣本，用「One-way ANOVA + Dunnett's（比對照組）或 Tukey-Kramer（兩兩互比）」搭配逐批次歸一化即可。"
              ),
        };
      } else {
        const isMatched = Boolean(isAnovaMethod && (!isPaired || (equalN && useGG && pairedLogOk)));
        const activeLabel = isPaired
          ? _t("stats.recActiveRm", "配對 RM-ANOVA + GG 校正{log}", { log: useLog2 ? " + Log2" : "" })
          : useWelchAnova
            ? "Welch / Brown-Forsythe + Dunnett's T3"
            : effectiveTestMethod === "anova_tukey"
              ? _t("stats.recActiveAnovaTukey", "獨立樣本 One-way ANOVA + Tukey-Kramer")
              : _t("stats.recActiveAnovaDunnett", "獨立樣本 One-way ANOVA + Dunnett's");
        recommendation = {
          meta: dataMeta,
          matched: isMatched,
          title: isMatched
            ? _t("stats.recMatchFmt", "目前設定符合建議：{label}", { label: activeLabel })
            : _t("stats.recStdTitle", "建議：獨立樣本 One-way ANOVA + Dunnett's（比對照組）或 Tukey-Kramer（兩兩互比）"),
          detail: _t(
            "stats.recStdDetail",
            "各組變異數分佈均勻（≤ 4 倍），符合標準單因子變異數分析假設；若僅需與 Control 比較請選 Dunnett's，若需所有組別兩兩互相比較請選 Tukey-Kramer。"
          ),
        };
      }
    }

    const statScaleMode = useLog2
      ? "log2"
      : !isPaired && applyPerBatch
        ? "per_batch_norm"
        : "raw";
    const displayScaleDiffersFromStat = Boolean(
      useLog2 || (normalize && (isPaired || !applyPerBatch))
    );

    const canDrawPairLines = Boolean(
      isPaired &&
        !pairedError &&
        kCount >= 2 &&
        equalN &&
        minN >= 1
    );

    let pairedMatrix = null;
    if (isPaired && !pairedError && groupNames.length >= 2) {
      const pairN = statGroups[0]?.values?.length || 0;
      if (pairN >= 1 && statGroups.every((sg) => sg.values.length === pairN)) {
        const rows = [];
        for (let rIdx = 0; rIdx < pairN; rIdx++) {
          const label =
            Array.isArray(pairLabels) && pairLabels[rIdx]
              ? pairLabels[rIdx]
              : `Pair #${rIdx + 1}`;
          rows.push({
            pairLabel: label,
            statValues: statGroups.map((sg) => sg.values[rIdx]),
            linearValues: groupNames.map((g) => groupLinearMap.get(g)?.[rIdx] ?? null),
          });
        }
        pairedMatrix = { groupNames: [...groupNames], rows };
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
      applyPerBatch,
      batchDfDeduct: anova?.batchDfDeduct || 0,
      pairedCollapsedTechReps,
      pairMode,
      pairLabels,
      pairedMatrix,
      canDrawPairLines,
      pairedError,
      log2Blocked,
      exportRecords,
      techRepMergedSamples: collapsedReps.mergedSamples,
      techRepMergedLanes: collapsedReps.mergedLanes,
      statScaleMode,
      displayScaleDiffersFromStat,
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
    if (step < 1e-4 || (absVal > 0 && absVal < 1e-4)) {
      return val.toExponential(1).replace(/\.0e/, "e");
    }
    if (step < 1) {
      const mag = Math.floor(Math.log10(step));
      const norm = step / Math.pow(10, mag);
      const decimals = Math.min(6, Math.max(1, -mag + (Math.abs(norm - 2.5) < 1e-6 ? 1 : 0)));
      return val.toFixed(decimals);
    }
    const stepHasFraction = Math.abs(step - Math.round(step)) > 1e-6;
    if (stepHasFraction) {
      return val.toFixed(1);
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

  // 高反差期刊黑白灰階色盤（白 → 黑 → 淺灰 → 深灰，後續延續明暗交錯高對比；單蛋白與多蛋白合併圖一致）
  const JOURNAL_BW_PALETTE = [
    "#ffffff",
    "#141414",
    "#c8c8c8",
    "#707070",
    "#e6e6e6",
    "#3d3d3d",
    "#9e9e9e",
    "#545454",
  ];

  function getJournalBwFill(idx) {
    const n = JOURNAL_BW_PALETTE.length;
    return JOURNAL_BW_PALETTE[((idx % n) + n) % n];
  }

  function renderBarChartSvg(summaries, options = {}) {
    const title = options.title != null ? String(options.title) : "";
    const yLabel = options.yLabel || "Relative Expression";
    const errorType = options.errorType || "sd";
    const showDots = Boolean(options.showDots);
    const showPairLines = Boolean(options.showPairLines);
    const canDrawPairLines = Boolean(options.canDrawPairLines);
    const showSig = options.showSig !== false;
    const journalBw = Boolean(options.journalBw);
    const pairwise = Array.isArray(options.pairwise) ? options.pairwise : [];
    const isTukey = options.testMethod === "anova_tukey";
    const pairCount =
      summaries.length >= 2 &&
      summaries.every((s) => Array.isArray(s.values) && s.values.length === summaries[0].values.length)
        ? summaries[0].values.length
        : 0;
    const activePairLines = Boolean(showPairLines && canDrawPairLines && pairCount >= 1);

    const palette = ["#0f766e", "#2563eb", "#d97706", "#7c3aed", "#dc2626", "#059669", "#475569"];
    const barW = 54;
    const maxLabelW = summaries.reduce((m, s) => Math.max(m, estimateLabelWidth(_dispGroup(s.group), 12)), 0);
    const rotateXLabels = maxLabelW > 130;
    const effectiveLabelW = rotateXLabels ? Math.min(130, maxLabelW * 0.78) : maxLabelW;
    const slotW = Math.min(200, Math.max(90, Math.ceil(effectiveLabelW) + 20));
    const gap = Math.max(36, slotW - barW);

    let maxDataVal = 0;
    for (const s of summaries) {
      const err = errorType === "sem" ? s.sem : s.sd;
      const topDot = (showDots || activePairLines) && s.values.length ? Math.max(...s.values) : 0;
      maxDataVal = Math.max(maxDataVal, s.mean + err, topDot);
    }
    if (maxDataVal <= 0) maxDataVal = 1;

    // 預留少量頂部緩衝給非 Tukey 星號
    const targetTop = isTukey ? maxDataVal * 1.12 : maxDataVal * 1.18;
    const { yMax, ticks } = computeCleanYAxis(targetTop);
    const maxTickW = ticks.reduce((m, tk) => Math.max(m, estimateLabelWidth(tk.label, 11)), 0);
    const firstLabelW = summaries.length ? estimateLabelWidth(_dispGroup(summaries[0].group), 11.5) : 0;
    const rotatedLeftOverhang = rotateXLabels
      ? Math.max(0, Math.ceil(firstLabelW * Math.cos((28 * Math.PI) / 180) - (gap + barW / 2)) + 16)
      : 0;
    const padL = Math.max(76, Math.ceil(maxTickW) + 46, rotatedLeftOverhang + 24);
    const padR = rotateXLabels
      ? 32
      : Math.max(32, Math.ceil(effectiveLabelW / 2) - Math.floor(barW / 2) + 16);

    // 篩選顯著的兩兩比較括號，並以貪心區間排層（水平不重疊之括號共用同一層，最多 6 層）最大化圖面呈現數量
    const sigPairs =
      showSig && isTukey
        ? pairwise
            .filter((p) => p.sig && p.sig !== "ns" && p.sig !== "—")
            .sort((a, b) => a.j - a.i - (b.j - b.i) || a.i - b.i)
        : [];
    const MAX_BRACKET_TIERS = 6;
    const placedSigPairs = [];
    const tierOccupied = [];
    for (const pair of sigPairs) {
      const pMin = Math.min(pair.i, pair.j);
      const pMax = Math.max(pair.i, pair.j);
      let assignedTier = -1;
      for (let t = 0; t < MAX_BRACKET_TIERS; t++) {
        const occ = tierOccupied[t] || [];
        // 嚴格不重疊且不共端點（pMax < o.min || pMin > o.max），避免相鄰括號腳位重疊
        const conflict = occ.some((o) => !(pMax < o.min || pMin > o.max));
        if (!conflict) {
          assignedTier = t;
          if (!tierOccupied[t]) tierOccupied[t] = [];
          tierOccupied[t].push({ min: pMin, max: pMax });
          break;
        }
      }
      if (assignedTier >= 0) {
        placedSigPairs.push({ ...pair, tier: assignedTier });
      }
    }
    const usedBracketTiers = tierOccupied.length;
    const omittedSigPairs = Math.max(0, sigPairs.length - placedSigPairs.length);
    const rotatedLabelH = rotateXLabels
      ? Math.min(130, Math.ceil(maxLabelW * Math.sin((28 * Math.PI) / 180)) + 10)
      : 0;
    const extraFootH = rotatedLabelH + (omittedSigPairs > 0 ? 18 : 0);
    const padB = (rotateXLabels ? 56 : 64) + extraFootH;

    const bracketBandH = usedBracketTiers ? usedBracketTiers * 24 + 14 : 0;
    const padT = 54 + bracketBandH;
    const contentW = summaries.length * (barW + gap) + gap;
    const minTitlePlotW = Math.ceil(estimateLabelWidth(title, 15)) + 48 - padL - padR;
    const sigTruncNoteText =
      omittedSigPairs > 0
        ? _t("stats.svgSigTruncNote", "註：圖上已顯示 {shown} 組顯著配對（另有 {omitted} 組顯著比較請見下方兩兩比較表）", {
            shown: placedSigPairs.length,
            omitted: omittedSigPairs,
          })
        : "";
    const minFooterPlotW = sigTruncNoteText ? Math.ceil(estimateLabelWidth(sigTruncNoteText, 10)) + 24 - padL - padR : 0;
    const plotW = Math.max(300, contentW, minTitlePlotW, minFooterPlotW);
    const xStartOffset = (plotW - contentW) / 2;
    const plotH = 260;
    const totalW = padL + plotW + padR;
    const totalH = padT + plotH + padB;

    const yToPx = (v) => padT + plotH - (v / yMax) * plotH;
    const cxOf = (idx) => padL + xStartOffset + gap + idx * (barW + gap) + barW / 2;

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

    // 先繪製所有組別的長條與誤差線，同時記錄散點座標，讓配對連線與散點統一疊加在長條最上層
    const pointGrid = [];
    summaries.forEach((s, idx) => {
      const cx = cxOf(idx);
      const x = cx - barW / 2;
      const yTop = yToPx(s.mean);
      const barH = Math.max(0, padT + plotH - yTop);
      const color = palette[idx % palette.length];
      const barFill = journalBw ? getJournalBwFill(idx) : color;
      const barFillOpacity = journalBw ? "1" : "0.78";
      const barStroke = journalBw ? "#0f172a" : color;
      const err = errorType === "sem" ? s.sem : s.sd;

      parts.push(
        `<rect x="${x.toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW}" height="${barH.toFixed(1)}" fill="${barFill}" fill-opacity="${barFillOpacity}" stroke="${barStroke}" stroke-width="1.5" rx="3"/>`
      );

      if (err > 0) {
        const yErrTop = yToPx(s.mean + err);
        if (journalBw) {
          // 黑白期刊模式僅繪製上誤差線，避免下段誤差線與深黑柱體重疊並對齊多數期刊柱狀圖慣例
          parts.push(
            `<line x1="${cx.toFixed(1)}" y1="${yErrTop.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yTop.toFixed(1)}" stroke="#0f172a" stroke-width="1.5"/>`
          );
          parts.push(
            `<line x1="${(cx - 8).toFixed(1)}" y1="${yErrTop.toFixed(1)}" x2="${(cx + 8).toFixed(1)}" y2="${yErrTop.toFixed(1)}" stroke="#0f172a" stroke-width="1.5"/>`
          );
        } else {
          const clippedBottom = s.mean - err < 0;
          const yErrBot = yToPx(clippedBottom ? 0 : s.mean - err);
          parts.push(
            `<line x1="${cx.toFixed(1)}" y1="${yErrTop.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yErrBot.toFixed(1)}" stroke="#0f172a" stroke-width="1.5"/>`
          );
          parts.push(
            `<line x1="${(cx - 8).toFixed(1)}" y1="${yErrTop.toFixed(1)}" x2="${(cx + 8).toFixed(1)}" y2="${yErrTop.toFixed(1)}" stroke="#0f172a" stroke-width="1.5"/>`
          );
          if (!clippedBottom) {
            parts.push(
              `<line x1="${(cx - 8).toFixed(1)}" y1="${yErrBot.toFixed(1)}" x2="${(cx + 8).toFixed(1)}" y2="${yErrBot.toFixed(1)}" stroke="#0f172a" stroke-width="1.5"/>`
            );
          }
        }
      }

      const spread = activePairLines ? Math.min(14, barW * 0.26) : Math.min(26, barW * 0.52);
      const pts = (s.values || []).map((val, j) => {
        const offset = s.values.length > 1 ? (j / (s.values.length - 1) - 0.5) * spread : 0;
        return { x: cx + offset, y: yToPx(val) };
      });
      pointGrid.push(pts);

      // 非 Tukey 模式（Dunnett / Welch / Paired t）：於柱上方標示 vs 對照組顯著性
      if (showSig && !isTukey && !s.isCtrl && s.sig && s.sig !== "ns" && s.sig !== "—") {
        const topVal = Math.max(s.mean + err, (showDots || activePairLines) && s.values.length ? Math.max(...s.values) : 0);
        const ySig = yToPx(topVal) - 10;
        parts.push(
          `<text x="${cx.toFixed(1)}" y="${Math.max(padT + 10, ySig).toFixed(1)}" text-anchor="middle" font-family="Arial, sans-serif" font-size="${s.sig === "ns" ? 11 : 14}" font-weight="700" fill="#0f172a">${escapeXml(s.sig)}</text>`
        );
      }

      // X 軸標籤（長名稱自動斜排避免相鄰組名重疊）
      const dispGroupLabel = _dispGroup(s.group);
      if (rotateXLabels) {
        const lx = cx;
        const ly = padT + plotH + 18;
        parts.push(
          `<text x="${lx.toFixed(1)}" y="${ly}" text-anchor="end" transform="rotate(-28 ${lx.toFixed(1)} ${ly})" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="11.5" font-weight="600" fill="#1e293b">${escapeXml(dispGroupLabel)}</text>`
        );
        parts.push(
          `<text x="${cx.toFixed(1)}" y="${padT + plotH + 18 + rotatedLabelH + 10}" text-anchor="middle" font-family="Arial, sans-serif" font-size="10" fill="#64748b">n=${s.n}</text>`
        );
      } else {
        parts.push(
          `<text x="${cx.toFixed(1)}" y="${padT + plotH + 22}" text-anchor="middle" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="12" font-weight="600" fill="#1e293b">${escapeXml(dispGroupLabel)}</text>`
        );
        parts.push(
          `<text x="${cx.toFixed(1)}" y="${padT + plotH + 38}" text-anchor="middle" font-family="Arial, sans-serif" font-size="10" fill="#64748b">n=${s.n}</text>`
        );
      }
    });

    // 配對連線層（置於長條之上、散點之下，清楚呈現同一配對個體跨組的變化趨勢）
    if (activePairLines) {
      for (let j = 0; j < pairCount; j++) {
        const coords = [];
        for (let idx = 0; idx < pointGrid.length; idx++) {
          const pt = pointGrid[idx][j];
          if (pt) coords.push(`${pt.x.toFixed(1)},${pt.y.toFixed(1)}`);
        }
        if (coords.length >= 2) {
          parts.push(
            `<polyline points="${coords.join(" ")}" fill="none" stroke="#475569" stroke-opacity="0.72" stroke-width="1.35" stroke-linejoin="round" stroke-linecap="round"/>`
          );
        }
      }
    }

    // 散點層（置於配對連線之上）
    if (showDots || activePairLines) {
      const dotR = showDots ? "3.4" : "2.4";
      const dotStroke = showDots ? "#0f172a" : "#475569";
      const dotStrokeW = showDots ? "1.4" : "1.2";
      pointGrid.forEach((pts) => {
        pts.forEach((pt) => {
          parts.push(
            `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="${dotR}" fill="#ffffff" stroke="${dotStroke}" stroke-width="${dotStrokeW}"/>`
          );
        });
      });
    }

    // Tukey / Dunnett's T3 兩兩比較顯著性括號（水平不重疊括號自動併排同層，最多 6 層；超出時於圖底註明）
    if (showSig && isTukey && placedSigPairs.length) {
      placedSigPairs.forEach((pair) => {
        const x1 = cxOf(pair.i);
        const x2 = cxOf(pair.j);
        const midX = (x1 + x2) / 2;
        const yLine = padT - 12 - pair.tier * 24;
        const tickLen = 6;
        parts.push(
          `<path d="M ${x1.toFixed(1)} ${(yLine + tickLen).toFixed(1)} L ${x1.toFixed(1)} ${yLine.toFixed(1)} L ${x2.toFixed(1)} ${yLine.toFixed(1)} L ${x2.toFixed(1)} ${(yLine + tickLen).toFixed(1)}" fill="none" stroke="#0f172a" stroke-width="1.3"/>`
        );
        parts.push(
          `<text x="${midX.toFixed(1)}" y="${(yLine - 3).toFixed(1)}" text-anchor="middle" font-family="Arial, sans-serif" font-size="13" font-weight="700" fill="#0f172a">${escapeXml(pair.sig)}</text>`
        );
      });
      if (omittedSigPairs > 0) {
        parts.push(
          `<text x="${(totalW / 2).toFixed(1)}" y="${totalH - 8}" text-anchor="middle" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="10" fill="#64748b">${escapeXml(sigTruncNoteText)}</text>`
        );
      }
    }

    parts.push(`</svg>`);
    return { svg: parts.join("\n"), width: totalW, height: totalH };
  }

  const GROUPED_COLOR_PALETTE = [
    "#0f766e",
    "#2563eb",
    "#d97706",
    "#7c3aed",
    "#dc2626",
    "#059669",
    "#475569",
    "#0891b2",
    "#be185d",
  ];
  function getGroupedSeriesStyle(seriesIdx, journalBw = false) {
    if (journalBw) {
      return {
        fill: getJournalBwFill(seriesIdx),
        fillOpacity: "1",
        stroke: "#0f172a",
      };
    }
    const color = GROUPED_COLOR_PALETTE[seriesIdx % GROUPED_COLOR_PALETTE.length];
    return {
      fill: color,
      fillOpacity: "0.78",
      stroke: color,
    };
  }

  /**
   * 繪製多蛋白分組柱狀圖 SVG（類似 paper.jpg：頂部水平圖例、X 軸為實驗分組、各組並列不同蛋白柱體）
   */
  function renderGroupedBarChartSvg(seriesList, groupOrder, options = {}) {
    const safeSeries = Array.isArray(seriesList) ? seriesList : [];
    const safeGroups = Array.isArray(groupOrder) ? groupOrder : [];
    const yLabel = options.yLabel || "Relative Expression";
    const errorType = options.errorType || "sd";
    const showDots = Boolean(options.showDots);
    const showSig = options.showSig !== false;
    const journalBw = Boolean(options.journalBw);
    const isTukey = options.testMethod === "anova_tukey";
    const hasNonPairwiseProtein = Boolean(options.hasNonPairwiseProtein);

    const pCount = Math.max(1, safeSeries.length);
    const gCount = Math.max(1, safeGroups.length);

    let barW;
    let innerGap;
    if (pCount <= 2) {
      barW = 32;
      innerGap = 5;
    } else if (pCount === 3) {
      barW = 26;
      innerGap = 4;
    } else if (pCount === 4) {
      barW = 22;
      innerGap = 4;
    } else if (pCount === 5) {
      barW = 19;
      innerGap = 4;
    } else {
      barW = Math.max(15, Math.floor(116 / pCount));
      innerGap = 4;
    }
    const clusterW = pCount * barW + Math.max(0, pCount - 1) * innerGap;

    const maxLabelW = safeGroups.reduce((m, g) => Math.max(m, estimateLabelWidth(_dispGroup(g), 12)), 0);
    const rotateXLabels = maxLabelW > Math.max(110, clusterW + 18);
    const effectiveLabelW = rotateXLabels ? Math.min(130, maxLabelW * 0.78) : maxLabelW;
    const slotW = Math.max(clusterW + 28, Math.ceil(effectiveLabelW) + 20);
    const clusterGap = Math.max(28, slotW - clusterW);

    const summaryMaps = safeSeries.map((ser) => {
      const mp = new Map();
      (ser.summaries || []).forEach((s) => mp.set(s.group, s));
      return mp;
    });

    let maxDataVal = 0;
    for (const ser of safeSeries) {
      for (const s of ser.summaries || []) {
        const err = errorType === "sem" ? s.sem : s.sd;
        const topDot = showDots && s.values && s.values.length ? Math.max(...s.values) : 0;
        maxDataVal = Math.max(maxDataVal, s.mean + err, topDot);
      }
    }
    if (maxDataVal <= 0) maxDataVal = 1;

    const targetTop = isTukey ? maxDataVal * 1.12 : maxDataVal * 1.22;
    const { yMax, ticks } = computeCleanYAxis(targetTop);
    const maxTickW = ticks.reduce((m, tk) => Math.max(m, estimateLabelWidth(tk.label, 11)), 0);
    const firstLabelW = safeGroups.length ? estimateLabelWidth(_dispGroup(safeGroups[0]), 11.5) : 0;
    const rotatedLeftOverhang = rotateXLabels
      ? Math.max(0, Math.ceil(firstLabelW * Math.cos((28 * Math.PI) / 180) - (clusterGap + clusterW / 2)) + 16)
      : 0;
    const padL = Math.max(76, Math.ceil(maxTickW) + 46, rotatedLeftOverhang + 24);
    const padR = rotateXLabels
      ? 32
      : Math.max(32, Math.ceil(effectiveLabelW / 2) - Math.floor(clusterW / 2) + 16);

    // 先預估單一圖例最大寬度，確保超長蛋白名稱會同步撐寬 SVG，不致於在頂部裁切
    const swatchW = 14;
    const swatchH = 11;
    const legendItemGap = 18;
    const legendItemsMeta = safeSeries.map((ser, pIdx) => {
      const lbl = String(ser.protein || _t("common.untitledProtein", "未命名蛋白"));
      const width = swatchW + 6 + Math.ceil(estimateLabelWidth(lbl, 12));
      return { pIdx, label: lbl, width };
    });
    const maxSingleLegendW = legendItemsMeta.reduce((m, it) => Math.max(m, it.width), 0);
    const minLegendPlotW = maxSingleLegendW + 32 - padL - padR;

    const hasTukeyFooter = Boolean(showSig && isTukey);
    const tukeyFooterText = hasTukeyFooter
      ? hasNonPairwiseProtein
        ? _t("stats.svgMultiMixedNote", "註：多蛋白合併圖之顯著性請見下方分組摘要表（2 組蛋白）與兩兩比較表（3 組以上蛋白）")
        : _t("stats.svgMultiPairNote", "註：多蛋白合併圖之兩兩比較顯著性請見下方各蛋白兩兩比較表（單選蛋白時可於圖上顯示比較括號）")
      : "";
    const minFooterPlotW = tukeyFooterText ? Math.ceil(estimateLabelWidth(tukeyFooterText, 10)) + 24 - padL - padR : 0;

    const contentW = gCount * (clusterW + clusterGap) + clusterGap;
    const plotW = Math.max(360, contentW, minLegendPlotW, minFooterPlotW);
    const xStartOffset = (plotW - contentW) / 2;
    const plotH = 260;

    // 頂部圖例自動換行排版（置中對齊繪圖區，模擬 paper.jpg 頂部蛋白圖例）
    const maxLegendRowW = Math.max(plotW, maxSingleLegendW, 320);
    const legendRows = [];
    let curRow = [];
    let curRowW = 0;
    legendItemsMeta.forEach((item) => {
      const nextW = curRow.length ? curRowW + legendItemGap + item.width : item.width;
      if (curRow.length && nextW > maxLegendRowW) {
        legendRows.push({ items: curRow, width: curRowW });
        curRow = [item];
        curRowW = item.width;
      } else {
        curRow.push(item);
        curRowW = nextW;
      }
    });
    if (curRow.length) legendRows.push({ items: curRow, width: curRowW });

    const legendRowH = 22;
    const padT = 20 + legendRows.length * legendRowH + 14;
    const rotatedLabelH = rotateXLabels
      ? Math.min(130, Math.ceil(maxLabelW * Math.sin((28 * Math.PI) / 180)) + 10)
      : 0;
    const extraFootH = rotatedLabelH + (hasTukeyFooter ? 18 : 0);
    const padB = (rotateXLabels ? 56 : 64) + extraFootH;

    const totalW = padL + plotW + padR;
    const totalH = padT + plotH + padB;
    const yToPx = (v) => padT + plotH - (v / yMax) * plotH;

    const parts = [];
    parts.push(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="${totalH}" viewBox="0 0 ${totalW} ${totalH}">`
    );
    parts.push(`<rect x="0" y="0" width="${totalW}" height="${totalH}" fill="#ffffff"/>`);

    // 頂部圖例
    const legendCenterX = padL + plotW / 2;
    legendRows.forEach((row, rIdx) => {
      let curX = Math.max(16, Math.min(totalW - 16 - row.width, legendCenterX - row.width / 2));
      const rowY = 16 + rIdx * legendRowH;
      row.items.forEach((item) => {
        const st = getGroupedSeriesStyle(item.pIdx, journalBw);
        parts.push(
          `<rect x="${curX.toFixed(1)}" y="${rowY.toFixed(1)}" width="${swatchW}" height="${swatchH}" fill="${st.fill}" fill-opacity="${st.fillOpacity}" stroke="${st.stroke}" stroke-width="1.35" rx="1.5"/>`
        );
        parts.push(
          `<text x="${(curX + swatchW + 6).toFixed(1)}" y="${(rowY + 9.5).toFixed(1)}" text-anchor="start" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="12" font-weight="700" fill="#0f172a">${escapeXml(item.label)}</text>`
        );
        curX += item.width + legendItemGap;
      });
    });

    // Y 軸整潔刻度與水平格線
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

    const capHalf = Math.min(7, Math.max(4, barW * 0.3));
    const barStrokeW = barW <= 20 ? "1.25" : "1.4";
    const barRx = barW <= 20 ? "1.5" : "2.5";
    const allDots = [];

    safeGroups.forEach((gName, gIdx) => {
      const clusterX = padL + xStartOffset + clusterGap + gIdx * (clusterW + clusterGap);
      const clusterCx = clusterX + clusterW / 2;
      const nList = [];

      safeSeries.forEach((ser, pIdx) => {
        const s = summaryMaps[pIdx].get(gName);
        if (!s) return;
        nList.push(s.n);
        const x = clusterX + pIdx * (barW + innerGap);
        const cx = x + barW / 2;
        const yTop = yToPx(s.mean);
        const barH = Math.max(0, padT + plotH - yTop);
        const st = getGroupedSeriesStyle(pIdx, journalBw);
        const err = errorType === "sem" ? s.sem : s.sd;

        parts.push(
          `<rect x="${x.toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW}" height="${barH.toFixed(1)}" fill="${st.fill}" fill-opacity="${st.fillOpacity}" stroke="${st.stroke}" stroke-width="${barStrokeW}" rx="${barRx}"/>`
        );

        if (err > 0) {
          const yErrTop = yToPx(s.mean + err);
          if (journalBw) {
            // 黑白期刊模式僅繪製上誤差線，避免下段誤差線與深黑柱體重疊並對齊多數期刊柱狀圖慣例
            parts.push(
              `<line x1="${cx.toFixed(1)}" y1="${yErrTop.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yTop.toFixed(1)}" stroke="#0f172a" stroke-width="1.35"/>`
            );
            parts.push(
              `<line x1="${(cx - capHalf).toFixed(1)}" y1="${yErrTop.toFixed(1)}" x2="${(cx + capHalf).toFixed(1)}" y2="${yErrTop.toFixed(1)}" stroke="#0f172a" stroke-width="1.35"/>`
            );
          } else {
            const clippedBottom = s.mean - err < 0;
            const yErrBot = yToPx(clippedBottom ? 0 : s.mean - err);
            parts.push(
              `<line x1="${cx.toFixed(1)}" y1="${yErrTop.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yErrBot.toFixed(1)}" stroke="#0f172a" stroke-width="1.35"/>`
            );
            parts.push(
              `<line x1="${(cx - capHalf).toFixed(1)}" y1="${yErrTop.toFixed(1)}" x2="${(cx + capHalf).toFixed(1)}" y2="${yErrTop.toFixed(1)}" stroke="#0f172a" stroke-width="1.35"/>`
            );
            if (!clippedBottom) {
              parts.push(
                `<line x1="${(cx - capHalf).toFixed(1)}" y1="${yErrBot.toFixed(1)}" x2="${(cx + capHalf).toFixed(1)}" y2="${yErrBot.toFixed(1)}" stroke="#0f172a" stroke-width="1.35"/>`
              );
            }
          }
        }

        if (showDots && Array.isArray(s.values) && s.values.length) {
          const spread = Math.min(14, barW * 0.56);
          s.values.forEach((val, j) => {
            const offset = s.values.length > 1 ? (j / (s.values.length - 1) - 0.5) * spread : 0;
            allDots.push({ x: cx + offset, y: yToPx(val) });
          });
        }

        if (showSig && !isTukey && !s.isCtrl && s.sig && s.sig !== "ns" && s.sig !== "—") {
          const topVal = Math.max(s.mean + err, showDots && s.values && s.values.length ? Math.max(...s.values) : 0);
          const ySig = yToPx(topVal) - 8;
          const pitch = barW + innerGap;
          let sigFontSize;
          if (s.sig === "ns") {
            sigFontSize = barW <= 16 ? 8.5 : 9.5;
          } else {
            const baseSigSize = barW <= 16 ? 9.5 : barW <= 22 ? 11.5 : 13;
            const estSigW = s.sig.length * baseSigSize * 0.56;
            sigFontSize =
              estSigW > pitch - 2
                ? Math.max(7.5, Number(((pitch - 2) / (s.sig.length * 0.56)).toFixed(1)))
                : baseSigSize;
          }
          parts.push(
            `<text x="${cx.toFixed(1)}" y="${Math.max(padT + 10, ySig).toFixed(1)}" text-anchor="middle" font-family="Arial, sans-serif" font-size="${sigFontSize}" font-weight="700" fill="#0f172a">${escapeXml(s.sig)}</text>`
          );
        }
      });

      let nText = "";
      if (nList.length) {
        const minN = Math.min(...nList);
        const maxN = Math.max(...nList);
        nText = minN === maxN ? `n=${minN}` : `n=${minN}–${maxN}`;
      }

      const dispGroupLabel = _dispGroup(gName);
      if (rotateXLabels) {
        const lx = clusterCx;
        const ly = padT + plotH + 18;
        parts.push(
          `<text x="${lx.toFixed(1)}" y="${ly}" text-anchor="end" transform="rotate(-28 ${lx.toFixed(1)} ${ly})" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="11.5" font-weight="600" fill="#1e293b">${escapeXml(dispGroupLabel)}</text>`
        );
        if (nText) {
          parts.push(
            `<text x="${clusterCx.toFixed(1)}" y="${padT + plotH + 18 + rotatedLabelH + 10}" text-anchor="middle" font-family="Arial, sans-serif" font-size="10" fill="#64748b">${nText}</text>`
          );
        }
      } else {
        parts.push(
          `<text x="${clusterCx.toFixed(1)}" y="${padT + plotH + 22}" text-anchor="middle" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="12" font-weight="600" fill="#1e293b">${escapeXml(dispGroupLabel)}</text>`
        );
        if (nText) {
          parts.push(
            `<text x="${clusterCx.toFixed(1)}" y="${padT + plotH + 38}" text-anchor="middle" font-family="Arial, sans-serif" font-size="10" fill="#64748b">${nText}</text>`
          );
        }
      }
    });

    // 散點層統一置於長條與誤差線之上
    if (showDots && allDots.length) {
      const dotR = barW <= 20 ? "2.4" : "2.8";
      allDots.forEach((pt) => {
        parts.push(
          `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="${dotR}" fill="#ffffff" stroke="#0f172a" stroke-width="1.25"/>`
        );
      });
    }

    if (hasTukeyFooter) {
      parts.push(
        `<text x="${(totalW / 2).toFixed(1)}" y="${totalH - 8}" text-anchor="middle" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="10" fill="#64748b">${escapeXml(tukeyFooterText)}</text>`
      );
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
    renderGroupedBarChartSvg,
    getGroupedSeriesStyle,
    computeCleanYAxis,
  };
})(window);
