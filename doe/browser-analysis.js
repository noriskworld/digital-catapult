/**
 * Browser-safe DOE analysis orchestrator for the in-app Step 1-5 DOE workflow
 * and per-configuration summary table.
 *
 * Pure module: no DOM access and no `node:` imports, so it works identically
 * inside the standalone file:// bundle and in `node:test`.
 */

import {
  plackettBurman,
  aliasStructure,
  aliasCorrelations
} from './designs.js';
import {
  fit,
  fitSaturated,
  lackOfFit,
  curvatureTest,
  optimiseToTarget
} from './analysis.js';
import {
  calculateLaunch,
  simulateShot,
  predictSigma,
  makeRng
} from '../physics.js';
import { DEFAULT_NOISE_SCALE } from '../constants.js';
export {
  CODING_WINDOWS,
  FACTOR_KEYS,
  factorStats,
  convertStep1Value,
  autoMapHeaderless,
  inspectTabularText,
  buildConfigsFromTable,
  parseConfigCsv,
  validateDesignRows
} from '../io/tabular.js';

/** Metadata for all five catapult input factors, in standard A-E order. */
export const ALL_FACTORS = [
  { letter: 'A', name: 'Pull-back angle', key: 'pullBackAngle', unit: 'deg' },
  { letter: 'B', name: 'Stop angle', key: 'stopAngle', unit: 'deg' },
  { letter: 'C', name: 'Bungee position', key: 'bungeePosition', unit: '' },
  { letter: 'D', name: 'Arm hole', key: 'armHole', unit: '' },
  { letter: 'E', name: 'Pin elevation', key: 'pinElevation', unit: '' }
];

function settingsOf(shot) {
  return shot.config ?? shot.settings;
}

function configKey(settings) {
  return ALL_FACTORS.map(f => Number(settings[f.key]).toFixed(6)).join('|');
}

function roundKey(value) {
  return Math.abs(value) < 1e-9 ? '0' : value.toFixed(6);
}

function pointKey(row) {
  return row.map(roundKey).join(',');
}

function meanOf(values) {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function sampleSd(values, mean = meanOf(values)) {
  if (values.length < 2) return null;
  const ss = values.reduce((sum, v) => sum + (v - mean) ** 2, 0);
  return Math.sqrt(ss / (values.length - 1));
}

function paramCount(k, order) {
  if (order === 'main') return 1 + k;
  if (order === 'interaction') return 1 + k + (k * (k - 1)) / 2;
  return 1 + 2 * k + (k * (k - 1)) / 2;
}

function distinctCount(rows) {
  return new Set(rows.map(pointKey)).size;
}

function remapLabel(internalLabel, activeFactors) {
  return internalLabel.replace(/[A-H]/g, ch => {
    const idx = ch.charCodeAt(0) - 65;
    return activeFactors[idx]?.letter ?? ch;
  });
}

function buildAliasInfo(designMeta, activeFactors) {
  if (!designMeta || activeFactors.length !== designMeta.k) return null;

  if (designMeta.type === 'fractional' && Array.isArray(designMeta.generators)) {
    const info = aliasStructure(designMeta.k, designMeta.generators);
    const aliases = {};
    for (const [effect, list] of Object.entries(info.aliases)) {
      aliases[remapLabel(effect, activeFactors)] = list.map(item => remapLabel(item, activeFactors));
    }
    return {
      type: 'regular',
      resolution: info.resolution,
      words: info.words.map(w => remapLabel(w, activeFactors)),
      aliases
    };
  }

  if (designMeta.type === 'pb') {
    const matrix = plackettBurman(designMeta.k, designMeta.runs);
    const entries = aliasCorrelations(matrix, designMeta.k);
    const aliases = {};
    let worstOverall = 0;
    for (const entry of entries) {
      const label = remapLabel(entry.effect, activeFactors);
      worstOverall = Math.max(worstOverall, entry.worst);
      const nonzero = Object.entries(entry.correlations)
        .filter(([, r]) => Math.abs(r) > 1e-9)
        .map(([pair, r]) => `${remapLabel(pair, activeFactors)} (${r >= 0 ? '+' : ''}${r.toFixed(2)})`);
      aliases[label] = nonzero;
    }
    return {
      type: 'pb',
      resolution: 3,
      words: [],
      worstCorrelation: worstOverall,
      aliases
    };
  }

  return null;
}

/**
 * Groups raw shot records by exact 5-factor configuration, preserving
 * first-seen order. Used by the Config Summary tab.
 *
 * @param {Array<object>} shots
 * @param {number|null} [target=null]
 * @returns {Array<object>}
 */
export function summarizeByConfig(shots, target = null) {
  const groups = new Map();
  const hasTarget = target !== null && Number.isFinite(target);

  for (const shot of shots) {
    const settings = settingsOf(shot);
    const key = configKey(settings);
    if (!groups.has(key)) {
      groups.set(key, {
        ids: [],
        idSet: new Set(),
        color: shot.color ?? '#38bdf8',
        settings: Object.fromEntries(ALL_FACTORS.map(f => [f.key, Number(settings[f.key])])),
        distances: [],
        predictedSigma: Number(shot.sigma ?? shot.predictedSigma ?? 0)
      });
    }
    const g = groups.get(key);
    const rawId = shot.config?.id ?? shot.run ?? shot.id;
    if (rawId !== undefined && rawId !== null && rawId !== '') {
      const idStr = String(rawId);
      if (!g.idSet.has(idStr)) {
        g.idSet.add(idStr);
        g.ids.push(idStr);
      }
    }
    g.distances.push(Number(shot.distance));
  }

  return [...groups.values()].map(g => {
    const n = g.distances.length;
    const mean = meanOf(g.distances);
    const sd = sampleSd(g.distances, mean);
    const cv = sd !== null && mean > 0 ? (100 * sd) / mean : null;
    return {
      ids: g.ids,
      color: g.color,
      settings: g.settings,
      n,
      mean,
      sd,
      cv,
      predictedSigma: g.predictedSigma,
      targetError: hasTarget ? mean - target : null
    };
  });
}

function tryFitOrder(X, y, candidateOrder, notes, autoMode) {
  const k = X[0].length;
  const n = X.length;
  const p = paramCount(k, candidateOrder);

  if (n > p) {
    try {
      return { fitResult: fit(X, y, candidateOrder), saturated: false, order: candidateOrder };
    } catch (err) {
      if (!autoMode) throw err;
      notes.push(`Skipped ${candidateOrder} model: ${err.message}`);
      return null;
    }
  }
  if (n === p) {
    try {
      return { fitResult: fitSaturated(X, y, candidateOrder), saturated: true, order: candidateOrder };
    } catch (err) {
      if (!autoMode) throw err;
      notes.push(`Skipped saturated ${candidateOrder} model: ${err.message}`);
      return null;
    }
  }
  if (!autoMode) {
    throw new Error(`Not enough runs (${n}) to fit a ${candidateOrder} model (${p} parameters).`);
  }
  return null;
}

function buildResult({
  response,
  requestedOrder,
  fitted,
  fitX,
  fitY,
  totalShots,
  activeFactors,
  fixedFactors,
  curvature = null,
  aliasInfo = null,
  notes = [],
  extra = {}
}) {
  const { fitResult, saturated, order } = fitted;
  const terms = fitResult.terms.map(t => {
    const label = remapLabel(t.label, activeFactors);
    const entry = {
      ...t,
      internalLabel: t.label,
      label,
      aliases: aliasInfo?.aliases?.[label] ?? []
    };
    return entry;
  });

  const lof = !saturated ? lackOfFit(fitX, fitY, fitResult) : null;
  if (saturated) {
    notes.push('Saturated fit (0 residual df): using Lenth\'s PSE/ME/SME instead of F/p-values.');
  }

  return {
    ok: true,
    response,
    order,
    requestedOrder,
    saturated,
    n: fitX.length,
    totalShots,
    activeFactors,
    fixedFactors,
    intercept: fitResult.intercept,
    terms,
    rSquared: saturated ? null : fitResult.rSquared,
    adjustedRSquared: saturated ? null : fitResult.adjustedRSquared,
    residualDf: saturated ? 0 : fitResult.residualDf,
    residualSd: saturated ? null : Math.sqrt(Math.max(0, fitResult.meanSquareError)),
    modelF: saturated ? null : fitResult.modelF,
    modelPValue: saturated ? null : fitResult.modelPValue,
    lenth: saturated ? fitResult.lenth : null,
    lackOfFit: lof,
    curvature,
    aliasInfo,
    predict: saturated ? null : fitResult.predict,
    notes,
    ...extra
  };
}

/**
 * Analyses collected shots using coded active factors.
 *
 * @param {Array<object>} shots
 * @param {object} [options]
 * @param {'auto'|'main'|'interaction'|'quadratic'} [options.order='auto']
 * @param {'mean'|'variation'} [options.response='mean']
 * @param {object|null} [options.designMeta=null] - metadata from the loaded DOE design
 * @returns {object}
 */
export function analyzeCollectedShots(shots, {
  order = 'auto',
  response = 'mean',
  designMeta = null
} = {}) {
  if (!Array.isArray(shots) || shots.length < 2) {
    return { ok: false, reason: 'Run at least two shots across different settings to analyse results.' };
  }

  const activeFactors = [];
  const fixedFactors = {};
  for (const factor of ALL_FACTORS) {
    const values = shots.map(s => Number(settingsOf(s)[factor.key]));
    const min = Math.min(...values);
    const max = Math.max(...values);
    if (max - min > 1e-9) {
      const centre = (min + max) / 2;
      const halfRange = (max - min) / 2;
      const levels = new Set(values.map(v => v.toFixed(6))).size;
      activeFactors.push({ ...factor, min, max, centre, halfRange, levels });
    } else {
      fixedFactors[factor.key] = min;
    }
  }

  const k = activeFactors.length;
  if (k === 0) {
    return { ok: false, reason: 'Need at least two distinct factor settings to fit a model.' };
  }

  const allCoded = shots.map(s => {
    const settings = settingsOf(s);
    return activeFactors.map(f => (Number(settings[f.key]) - f.centre) / f.halfRange);
  });
  const allY = shots.map(s => Number(s.distance));
  const aliasInfo = buildAliasInfo(designMeta, activeFactors);
  const notes = [];

  if (response === 'variation') {
    const groups = new Map();
    shots.forEach((shot, i) => {
      const key = pointKey(allCoded[i]);
      if (!groups.has(key)) groups.set(key, { coded: allCoded[i], values: [], subGroups: new Map() });
      const bucket = groups.get(key);
      bucket.values.push(allY[i]);
      const runId = shot.config?.id ?? shot.run ?? null;
      if (runId !== null && runId !== undefined) {
        const subKey = `${shot.batch ?? ''}|${runId}`;
        if (!bucket.subGroups.has(subKey)) bucket.subGroups.set(subKey, []);
        bucket.subGroups.get(subKey).push(allY[i]);
      }
    });

    const replicated = [];
    let skippedUnreplicated = 0;
    let skippedZeroSd = 0;
    let minReps = Infinity;
    let maxReps = 0;

    const pushSeries = (coded, values) => {
      const sd = sampleSd(values);
      if (!(sd > 0)) {
        skippedZeroSd++;
        return;
      }
      minReps = Math.min(minReps, values.length);
      maxReps = Math.max(maxReps, values.length);
      replicated.push({ coded, sd, logSd: Math.log(sd) });
    };

    for (const g of groups.values()) {
      const replicatedSubs = g.subGroups.size >= 2
        ? [...g.subGroups.values()].filter(vals => vals.length >= 2)
        : [];
      if (replicatedSubs.length >= 2) {
        for (const vals of replicatedSubs) pushSeries(g.coded, vals);
        continue;
      }
      if (g.values.length < 2) {
        skippedUnreplicated++;
        continue;
      }
      pushSeries(g.coded, g.values);
    }

    if (replicated.length < k + 1) {
      return {
        ok: false,
        reason: 'Variation analysis requires at least 2 replicates per setting with non-zero noise.'
      };
    }
    if (skippedUnreplicated > 0) {
      notes.push(`Skipped ${skippedUnreplicated} unreplicated setting${skippedUnreplicated === 1 ? '' : 's'}.`);
    }
    if (skippedZeroSd > 0) {
      notes.push(`Skipped ${skippedZeroSd} setting${skippedZeroSd === 1 ? '' : 's'} with zero SD.`);
    }

    const varX = replicated.map(r => r.coded);
    const varY = replicated.map(r => r.logSd);
    const autoMode = order === 'auto';
    const candidates = autoMode
      ? (k >= 2 && varX.length > paramCount(k, 'interaction') ? ['interaction', 'main'] : ['main'])
      : [order];

    let fitted = null;
    for (const cand of candidates) {
      try {
        fitted = tryFitOrder(varX, varY, cand, notes, autoMode);
        if (fitted) break;
      } catch (err) {
        return { ok: false, reason: err.message };
      }
    }
    if (!fitted) {
      return {
        ok: false,
        reason: `Not enough replicated settings (${varX.length}) to fit a variation model for ${k} active factors.`
      };
    }

    const sds = replicated.map(r => r.sd);
    return buildResult({
      response: 'variation',
      requestedOrder: order,
      fitted,
      fitX: varX,
      fitY: varY,
      totalShots: shots.length,
      activeFactors,
      fixedFactors,
      aliasInfo,
      notes,
      extra: {
        sdMin: Math.min(...sds),
        sdMax: Math.max(...sds),
        minReps,
        maxReps,
        predictSpread: fitted.saturated ? null : point => Math.exp(fitted.fitResult.predict(point))
      }
    });
  }

  // Mean distance analysis.
  const isCentreRow = row => row.every(v => Math.abs(v) < 1e-9);
  const isCornerRow = row => !isCentreRow(row) && row.every(v => Math.abs(Math.abs(v) - 1) < 1e-6);

  const centreIndices = [];
  const cornerIndices = [];
  let hasNonCornerNonCentre = false;

  allCoded.forEach((row, i) => {
    if (isCentreRow(row)) centreIndices.push(i);
    else if (isCornerRow(row)) cornerIndices.push(i);
    else hasNonCornerNonCentre = true;
  });

  const isFactorialWithCentre = !hasNonCornerNonCentre && centreIndices.length >= 2 && cornerIndices.length >= 2;
  const cornerX = cornerIndices.map(i => allCoded[i]);
  const cornerY = cornerIndices.map(i => allY[i]);

  const allAtLeast3 = activeFactors.every(f => f.levels >= 3);
  const distinctAll = distinctCount(allCoded);
  const distinctCorners = distinctCount(cornerX);
  const autoMode = order === 'auto';

  let candidates;
  if (autoMode) {
    candidates = [];
    if (allAtLeast3 && distinctAll >= paramCount(k, 'quadratic')) {
      candidates.push('quadratic');
    }
    const interDistinct = isFactorialWithCentre ? distinctCorners : distinctAll;
    if (k >= 2 && interDistinct >= paramCount(k, 'interaction')) {
      candidates.push('interaction');
    }
    candidates.push('main');
  } else {
    candidates = [order];
  }

  let fitted = null;
  let usedFitX = allCoded;
  let usedFitY = allY;
  let curvature = null;

  for (const cand of candidates) {
    const reserveCentres = isFactorialWithCentre && cand !== 'quadratic';
    const fx = reserveCentres ? cornerX : allCoded;
    const fy = reserveCentres ? cornerY : allY;

    try {
      const attempt = tryFitOrder(fx, fy, cand, notes, autoMode);
      if (attempt) {
        fitted = attempt;
        usedFitX = fx;
        usedFitY = fy;
        if (reserveCentres) {
          curvature = curvatureTest(allCoded, allY);
          notes.push(
            `Centre runs (${centreIndices.length} shots) were reserved for the curvature test; model fitted on ${fx.length} corner shots.`
          );
        }
        break;
      }
    } catch (err) {
      return { ok: false, reason: err.message };
    }
  }

  if (!fitted) {
    return {
      ok: false,
      reason: `Not enough runs (${allCoded.length}) to fit a ${order} model for ${k} active factors.`
    };
  }

  return buildResult({
    response: 'mean',
    requestedOrder: order,
    fitted,
    fitX: usedFitX,
    fitY: usedFitY,
    totalShots: shots.length,
    activeFactors,
    fixedFactors,
    curvature,
    aliasInfo,
    notes
  });
}

function decodeActivePoint(point, activeFactors, fixedFactors) {
  const settings = { ...fixedFactors };
  activeFactors.forEach((f, i) => {
    settings[f.key] = f.centre + point[i] * f.halfRange;
  });
  return settings;
}

/**
 * Finds the most repeatable (and, when a variation model is available, least
 * repeatable) factor settings that hit `target` within the active coded cube.
 *
 * @param {object} meanAnalysis - output of analyzeCollectedShots(..., { response: 'mean' })
 * @param {object|null} variationAnalysis - output of analyzeCollectedShots(..., { response: 'variation' })
 * @param {number} target - desired mean distance in metres
 * @returns {{ok: boolean, reason?: string, target?: number, hasSpreadModel?: boolean,
 *            robust?: object, fragile?: object|null}}
 */
export function optimizeFromAnalysis(meanAnalysis, variationAnalysis, target) {
  if (!meanAnalysis?.ok || typeof meanAnalysis.predict !== 'function') {
    return { ok: false, reason: 'Need a non-saturated mean distance model before optimising.' };
  }
  if (!Number.isFinite(target) || target <= 0) {
    return { ok: false, reason: 'Enter a positive target distance in metres.' };
  }

  const active = meanAnalysis.activeFactors;
  const k = active.length;

  const sameFactors = variationAnalysis?.ok
    && typeof variationAnalysis.predictSpread === 'function'
    && variationAnalysis.activeFactors.length === k
    && variationAnalysis.activeFactors.every((f, i) =>
      f.key === active[i].key
      && Math.abs(f.centre - active[i].centre) < 1e-6
      && Math.abs(f.halfRange - active[i].halfRange) < 1e-6
    );

  const predictMean = meanAnalysis.predict;
  const predictSpread = sameFactors ? variationAnalysis.predictSpread : null;

  const formatSolution = sol => ({
    point: sol.point,
    coded: Object.fromEntries(active.map((f, i) => [f.letter, sol.point[i]])),
    settings: decodeActivePoint(sol.point, active, meanAnalysis.fixedFactors),
    predictedMean: sol.predictedMean,
    predictedSpread: predictSpread ? sol.predictedSpread : null,
    miss: Math.abs(sol.predictedMean - target)
  });

  const robust = formatSolution(optimiseToTarget({
    predictMean,
    predictSpread,
    k,
    target,
    spreadWeight: 1
  }));
  const fragile = predictSpread
    ? formatSolution(optimiseToTarget({
        predictMean,
        predictSpread,
        k,
        target,
        spreadWeight: -1
      }))
    : null;

  return {
    ok: true,
    target,
    hasSpreadModel: Boolean(predictSpread),
    robust,
    fragile,
    reachable: robust.miss <= 0.1
  };
}

/**
 * Optimises a list of target distances against the fitted mean (and optional
 * variation) model, returning one entry per target in input order.
 *
 * @param {object} meanAnalysis
 * @param {object|null} variationAnalysis
 * @param {number[]} targets
 * @param {{strategy?: 'robust'|'fragile'}} [options]
 * @returns {Array<object>}
 */
export function optimizeMultipleTargets(meanAnalysis, variationAnalysis, targets, {
  strategy = 'robust'
} = {}) {
  return targets.map(target => {
    const res = optimizeFromAnalysis(meanAnalysis, variationAnalysis, target);
    if (!res.ok) {
      return {
        target,
        ok: false,
        reason: res.reason,
        reachable: false,
        hasSpreadModel: false,
        strategy,
        selected: null,
        robust: null,
        fragile: null,
        spreadReductionPct: null
      };
    }

    const selected = strategy === 'fragile' && res.fragile ? res.fragile : res.robust;
    const spreadReductionPct = res.hasSpreadModel && res.fragile && res.fragile.predictedSpread > 0
      ? 100 * (1 - res.robust.predictedSpread / res.fragile.predictedSpread)
      : null;

    return {
      target,
      ok: true,
      reachable: selected.miss <= 0.1,
      hasSpreadModel: res.hasSpreadModel,
      strategy,
      selected,
      robust: res.robust,
      fragile: res.fragile,
      spreadReductionPct
    };
  });
}

/**
 * Runs isolated confirmation shots for one or more candidate target settings
 * without touching Step 2's collected DOE data.
 *
 * @param {Array<{target?: number|null, settings: object, predictedMean?: number|null, predictedSpread?: number|null}>} candidates
 * @param {{replicates?: number, seed?: number|null, noiseScale?: number}} [options]
 * @returns {Array<object>}
 */
export function runConfirmationBatch(candidates, {
  replicates = 30,
  seed = null,
  noiseScale = DEFAULT_NOISE_SCALE
} = {}) {
  const rng = seed === null ? Math.random : makeRng(seed);

  return candidates.map(cand => {
    const s = cand.settings;
    const target = Number.isFinite(cand.target) ? cand.target : null;
    const predictedMean = Number.isFinite(cand.predictedMean) ? cand.predictedMean : null;
    const predictedSpread = Number.isFinite(cand.predictedSpread) ? cand.predictedSpread : null;

    const nominal = calculateLaunch(
      s.pullBackAngle, s.stopAngle, s.bungeePosition,
      s.armHole, s.pinElevation
    );
    const trueSigma = predictSigma(s, noiseScale);

    const distances = [];
    for (let i = 0; i < replicates; i++) {
      distances.push(simulateShot(s, rng, noiseScale).distance);
    }

    const observedMean = meanOf(distances);
    const observedSd = sampleSd(distances, observedMean);
    const cv = observedSd !== null && observedMean > 0 ? (100 * observedSd) / observedMean : null;
    const halfWidth95 = observedSd !== null ? (1.96 * observedSd) / Math.sqrt(replicates) : null;
    const targetBias = target !== null ? observedMean - target : null;
    const predBias = predictedMean !== null ? observedMean - predictedMean : null;
    const targetInCi = halfWidth95 !== null && target !== null ? Math.abs(targetBias) <= halfWidth95 : null;
    const predInCi = halfWidth95 !== null && predictedMean !== null ? Math.abs(predBias) <= halfWidth95 : null;

    return {
      target,
      settings: s,
      valid: nominal.valid,
      predictedMean,
      predictedSpread,
      n: replicates,
      observedMean,
      observedSd,
      cv,
      halfWidth95,
      trueSigma,
      targetBias,
      predBias,
      targetInCi,
      predInCi,
      distances
    };
  });
}
