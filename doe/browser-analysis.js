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
import { DEFAULT_NOISE_SCALE, FACTOR_BOUNDS, clamp } from '../constants.js';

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
  return internalLabel.replace(/[A-E]/g, ch => {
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

/* --------------------------------- Coding windows & Step 1 CSV/TSV parser */

const COURSE_CENTRES = {
  armHole: 3,
  pinElevation: 2.25
};

const FACTOR_KEYS = [
  'pullBackAngle',
  'stopAngle',
  'bungeePosition',
  'armHole',
  'pinElevation'
];

/**
 * Standard DOE coding windows (all five factors A-E always present with
 * low < high so coded <-> actual conversion never divides by zero).
 */
export const CODING_WINDOWS = {
  screening: {
    label: 'Screening (Labs 1–2)',
    factors: [
      { letter: 'A', name: 'Pull-back',  key: 'pullBackAngle',  low: 130, high: 190, unit: '°' },
      { letter: 'B', name: 'Stop Angle', key: 'stopAngle',      low: 95,  high: 110, unit: '°' },
      { letter: 'C', name: 'Bungee',     key: 'bungeePosition', low: 2,   high: 4,   unit: ''  },
      { letter: 'D', name: 'Arm Hole',   key: 'armHole',        low: 2,   high: 4,   unit: ''  },
      { letter: 'E', name: 'Pin Elev',   key: 'pinElevation',   low: 1.5, high: 3.0, unit: ''  }
    ]
  },
  rsm: {
    label: 'Response Surface (Labs 3–5)',
    factors: [
      { letter: 'A', name: 'Pull-back',  key: 'pullBackAngle',  low: 150, high: 190, unit: '°' },
      { letter: 'B', name: 'Stop Angle', key: 'stopAngle',      low: 95,  high: 112, unit: '°' },
      { letter: 'C', name: 'Bungee',     key: 'bungeePosition', low: 1.5, high: 4.5, unit: ''  },
      { letter: 'D', name: 'Arm Hole',   key: 'armHole',        low: 2,   high: 4,   unit: ''  },
      { letter: 'E', name: 'Pin Elev',   key: 'pinElevation',   low: 1.5, high: 3.0, unit: ''  }
    ]
  },
  full: {
    label: 'Full Physical Range',
    factors: [
      { letter: 'A', name: 'Pull-back',  key: 'pullBackAngle',  low: 90, high: 200, unit: '°' },
      { letter: 'B', name: 'Stop Angle', key: 'stopAngle',      low: 90, high: 120, unit: '°' },
      { letter: 'C', name: 'Bungee',     key: 'bungeePosition', low: 1,  high: 5,   unit: ''  },
      { letter: 'D', name: 'Arm Hole',   key: 'armHole',        low: 1,  high: 5,   unit: ''  },
      { letter: 'E', name: 'Pin Elev',   key: 'pinElevation',   low: 1,  high: 5,   unit: ''  }
    ]
  }
};

function splitDelimitedLine(line, delimiter) {
  const cells = [];
  let cur = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function detectDelimiter(line) {
  if (line.includes('\t')) return '\t';
  if (!line.includes(',') && line.includes(';')) return ';';
  return ',';
}

function isIgnoredMetadataHeader(norm) {
  if (!norm) return true;
  return /^(centerpt|pttype|blocks?|y|response|stddev|sd|cv)$/.test(norm)
    || /^(distance|predicted|velocity|launch|noise)/.test(norm);
}

function matchFactorHeader(norm, { allowCoded = false } = {}) {
  if (!norm) return null;
  if (!allowCoded && norm.includes('coded')) return null;

  if (allowCoded) {
    if (norm === 'acoded') return 'pullBackAngle';
    if (norm === 'bcoded') return 'stopAngle';
    if (norm === 'ccoded') return 'bungeePosition';
    if (norm === 'dcoded') return 'armHole';
    if (norm === 'ecoded') return 'pinElevation';
    return null;
  }

  if (/^(pull|pullback|pullbackangle|pullangledeg|apullbackangle|x1|a)$/.test(norm) || norm.includes('pull')) {
    return 'pullBackAngle';
  }
  if (/^(stop|stopangle|stopangledeg|bstopangle|x2|b)$/.test(norm) || norm.includes('stop')) {
    return 'stopAngle';
  }
  if (/^(bungee|bungeepos|bungeeposition|cbungeeposition|x3|c)$/.test(norm) || norm.includes('bungee')) {
    return 'bungeePosition';
  }
  if (/^(arm|armhole|darmhole|x4|d)$/.test(norm) || /^(arm|darm)|armhole|armpos/.test(norm)) {
    return 'armHole';
  }
  if (/^(pin|pinelev|pinelevation|epinelevation|x5|e)$/.test(norm) || /^(pin|epin)|pinelev|pinpos/.test(norm)) {
    return 'pinElevation';
  }
  return null;
}

function isNumericCell(value) {
  if (value === undefined || value === null || value === '') return false;
  return Number.isFinite(Number(value));
}

function roundTo(val, decimals = 4) {
  const f = 10 ** decimals;
  const r = Math.round(val * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

function looksLikeHeaderToken(norm) {
  if (!norm) return false;
  if (isIgnoredMetadataHeader(norm)) return true;
  if (/^(stdorder|runorder|configid|run|shot|replicate|rep|batch|[a-e])$/.test(norm)) return true;
  return Boolean(matchFactorHeader(norm, { allowCoded: false }) || matchFactorHeader(norm, { allowCoded: true }));
}

/**
 * Parses raw CSV, TSV, or spreadsheet clipboard text into a tabular structure,
 * auto-detecting header row, column roles (handling Minitab/JMP metadata and
 * arbitrary column order), replicate column presence, and Coded (-1/+1) vs
 * Actual units.
 *
 * @param {string} text
 * @returns {{
 *   delimiter: string,
 *   allRows: string[][],
 *   hasHeader: boolean,
 *   headers: string[],
 *   dataRows: string[][],
 *   colCount: number,
 *   mapping: string[],
 *   suggestedScale: 'coded'|'actual',
 *   hasReplicates: boolean,
 *   isCourseCsv: boolean
 * }}
 */
export function inspectTabularText(text) {
  const cleaned = String(text ?? '').replace(/^\uFEFF/, '').trim();
  if (!cleaned) {
    return {
      delimiter: ',',
      allRows: [],
      hasHeader: false,
      headers: [],
      dataRows: [],
      colCount: 0,
      mapping: [],
      suggestedScale: 'actual',
      hasReplicates: false,
      isCourseCsv: false
    };
  }

  const lines = cleaned.split(/\r?\n/).filter(l => l.trim() !== '');
  const delimiter = detectDelimiter(lines[0]);
  const parsedRows = lines.map(l => splitDelimitedLine(l, delimiter));
  const colCount = Math.max(...parsedRows.map(r => r.length));
  const allRows = parsedRows.map(r => {
    const padded = [...r];
    while (padded.length < colCount) padded.push('');
    return padded;
  });

  const firstNorm = allRows[0].map(h => h.toLowerCase().replace(/[^a-z0-9]/g, ''));
  const hasNonNumericInRow0 = allRows[0].some(cell => cell !== '' && !isNumericCell(cell));
  const hasKnownTokenInRow0 = firstNorm.some(looksLikeHeaderToken);
  const hasHeader = hasNonNumericInRow0 && (allRows.length >= 2 || hasKnownTokenInRow0);

  const headers = hasHeader
    ? allRows[0]
    : Array.from({ length: colCount }, (_, i) => `Col ${i + 1}`);
  const dataRows = hasHeader ? allRows.slice(1) : allRows;

  const mapping = new Array(colCount).fill('ignore');
  const assignedRoles = new Set();
  let matchedCodedHeaders = false;

  if (hasHeader) {
    // Metadata columns: prefer StdOrder over RunOrder for orderCol.
    const stdOrderIdx = firstNorm.findIndex(n => n === 'stdorder');
    if (stdOrderIdx !== -1) {
      mapping[stdOrderIdx] = 'orderCol';
      assignedRoles.add('orderCol');
    }

    firstNorm.forEach((norm, idx) => {
      if (mapping[idx] !== 'ignore') return;
      if (isIgnoredMetadataHeader(norm)) return;

      if (!assignedRoles.has('repCol') && /^(shot|replicate|rep)$/.test(norm)) {
        mapping[idx] = 'repCol';
        assignedRoles.add('repCol');
        return;
      }
      if (!assignedRoles.has('orderCol') && /^(configid|run|runorder)$/.test(norm)) {
        mapping[idx] = 'orderCol';
        assignedRoles.add('orderCol');
        return;
      }
      if (!assignedRoles.has('batchCol') && norm === 'batch') {
        mapping[idx] = 'batchCol';
        assignedRoles.add('batchCol');
        return;
      }

      const role = matchFactorHeader(norm, { allowCoded: false });
      if (role && !assignedRoles.has(role)) {
        mapping[idx] = role;
        assignedRoles.add(role);
      }
    });

    // Pass 2: fall back to *_coded headers only if no uncoded factor matched.
    const hasFactorMapped = FACTOR_KEYS.some(k => assignedRoles.has(k));
    if (!hasFactorMapped) {
      firstNorm.forEach((norm, idx) => {
        const role = matchFactorHeader(norm, { allowCoded: true });
        if (role && !assignedRoles.has(role)) {
          mapping[idx] = role;
          assignedRoles.add(role);
          matchedCodedHeaders = true;
        }
      });
    }
  }

  // Fallback for headerless numeric tables: map up to first 5 numeric cols.
  if (!FACTOR_KEYS.some(k => assignedRoles.has(k))) {
    const sampleRow = dataRows[0] ?? [];
    let factorIdx = 0;
    for (let c = 0; c < colCount && factorIdx < FACTOR_KEYS.length; c++) {
      if (mapping[c] !== 'ignore') continue;
      const colLooksNumeric = dataRows.length > 0
        ? isNumericCell(sampleRow[c]) || dataRows.slice(0, 10).some(r => isNumericCell(r[c]))
        : true;
      if (colLooksNumeric) {
        mapping[c] = FACTOR_KEYS[factorIdx++];
        assignedRoles.add(mapping[c]);
      }
    }
  }

  let suggestedScale = 'actual';
  if (matchedCodedHeaders) {
    suggestedScale = 'coded';
  } else {
    const pullIdx = mapping.indexOf('pullBackAngle');
    const stopIdx = mapping.indexOf('stopAngle');
    const sampled = [];
    for (const row of dataRows.slice(0, 50)) {
      if (pullIdx !== -1 && isNumericCell(row[pullIdx])) sampled.push(Number(row[pullIdx]));
      if (stopIdx !== -1 && isNumericCell(row[stopIdx])) sampled.push(Number(row[stopIdx]));
    }
    if (sampled.length > 0 && sampled.every(v => Math.abs(v) <= 3.5)) {
      suggestedScale = 'coded';
    } else if (sampled.length === 0) {
      const otherIndices = ['bungeePosition', 'armHole', 'pinElevation']
        .map(key => mapping.indexOf(key))
        .filter(idx => idx !== -1);
      const fallback = [];
      for (const row of dataRows.slice(0, 50)) {
        for (const idx of otherIndices) {
          if (isNumericCell(row[idx])) fallback.push(Number(row[idx]));
        }
      }
      if (fallback.length > 0 && fallback.some(v => v <= 0) && fallback.every(v => Math.abs(v) <= 3.5)) {
        suggestedScale = 'coded';
      }
    }
  }

  const isCourseCsv = hasHeader && firstNorm.some(h => h === 'stdorder' || /^[a-e]coded$/.test(h));
  const hasReplicates = mapping.includes('repCol');

  return {
    delimiter,
    allRows,
    hasHeader,
    headers,
    dataRows,
    colCount,
    mapping,
    suggestedScale,
    hasReplicates,
    isCourseCsv
  };
}

/**
 * Converts an inspected table and column mapping into clamped physical catapult
 * configurations, optionally decoding Coded (-1/+1) values and collapsing
 * shot-level replicate rows.
 *
 * @param {ReturnType<typeof inspectTabularText>} inspected
 * @param {object} [options]
 * @param {string[]} [options.mapping]
 * @param {boolean} [options.hasHeader]
 * @param {'actual'|'coded'} [options.scale='actual']
 * @param {Array<{key: string, low: number, high: number}>} [options.codingFactors]
 * @param {boolean} [options.collapseReplicates=true]
 * @param {Record<string, number>} [options.unmappedDefaults]
 * @returns {{
 *   rows: Array<{pullBackAngle: number, stopAngle: number, bungeePosition: number, armHole: number, pinElevation: number}>,
 *   skipped: number,
 *   collapsed: number,
 *   clamped: number,
 *   unmappedKeys: string[]
 * }}
 */
export function buildConfigsFromTable(inspected, {
  mapping = inspected.mapping,
  hasHeader = inspected.hasHeader,
  scale = 'actual',
  codingFactors = CODING_WINDOWS.screening.factors,
  collapseReplicates = true,
  unmappedDefaults = {}
} = {}) {
  const dataRows = hasHeader ? inspected.allRows.slice(1) : inspected.allRows;
  const colOf = role => mapping.indexOf(role);

  const repCol = colOf('repCol');
  const orderCol = colOf('orderCol');
  const batchCol = colOf('batchCol');
  const factorCols = Object.fromEntries(FACTOR_KEYS.map(k => [k, colOf(k)]));
  const mappedFactorKeys = FACTOR_KEYS.filter(k => factorCols[k] !== -1);
  const unmappedKeys = FACTOR_KEYS.filter(k => factorCols[k] === -1);

  if (mappedFactorKeys.length === 0) {
    return { rows: [], skipped: dataRows.length, collapsed: 0, clamped: 0, unmappedKeys };
  }

  const levelByKey = Object.fromEntries(codingFactors.map(f => [f.key, f]));

  const defaultActualFor = key => {
    if (scale === 'coded' && levelByKey[key]) {
      return (levelByKey[key].low + levelByKey[key].high) / 2;
    }
    if (Number.isFinite(unmappedDefaults[key])) return unmappedDefaults[key];
    if (inspected.isCourseCsv && COURSE_CENTRES[key] !== undefined) return COURSE_CENTRES[key];
    return FACTOR_BOUNDS[key].default;
  };

  const rows = [];
  let skipped = 0;
  let collapsed = 0;
  let clamped = 0;
  const seenKeys = new Set();
  let prevFactorKey = null;

  for (const cells of dataRows) {
    const hasAnyNumeric = mappedFactorKeys.some(k => isNumericCell(cells[factorCols[k]]));
    if (!hasAnyNumeric) {
      skipped++;
      continue;
    }

    if (collapseReplicates && repCol !== -1 && orderCol !== -1) {
      const batchVal = batchCol !== -1 ? (cells[batchCol] ?? '') : '';
      const orderVal = cells[orderCol] ?? '';
      const runKey = `${batchVal}|${orderVal}`;
      if (seenKeys.has(runKey)) {
        collapsed++;
        continue;
      }
      seenKeys.add(runKey);
    }

    const rowObj = {};
    let rowClamped = false;

    for (const key of FACTOR_KEYS) {
      const b = FACTOR_BOUNDS[key];
      const col = factorCols[key];
      const raw = col !== -1 ? cells[col] : '';
      const hasNum = isNumericCell(raw);

      let rawActual;
      if (scale === 'coded') {
        const lvl = levelByKey[key] ?? { low: b.min, high: b.max };
        const centre = (lvl.low + lvl.high) / 2;
        const half = (lvl.high - lvl.low) / 2;
        rawActual = hasNum ? centre + Number(raw) * half : defaultActualFor(key);
      } else {
        rawActual = hasNum ? Number(raw) : defaultActualFor(key);
      }

      const bounded = clamp(rawActual, b.min, b.max);
      if (Math.abs(bounded - rawActual) > 1e-9) rowClamped = true;
      rowObj[key] = scale === 'coded' ? roundTo(bounded, 4) : bounded;
    }

    if (collapseReplicates && repCol !== -1 && orderCol === -1) {
      const repNum = Number(cells[repCol]);
      const factorKey = FACTOR_KEYS.map(k => rowObj[k]).join('|');
      if (Number.isFinite(repNum) && repNum > 1 && factorKey === prevFactorKey) {
        collapsed++;
        continue;
      }
      prevFactorKey = factorKey;
    }

    if (rowClamped) clamped++;
    rows.push(rowObj);
  }

  return { rows, skipped, collapsed, clamped, unmappedKeys };
}

/**
 * Convenience parser kept for direct programmatic imports and backward
 * compatibility. Supports both named headers (including course data CSVs and
 * simulator exports) and plain positional 5-column numeric tables.
 *
 * @param {string} text
 * @returns {{
 *   rows: Array<{pullBackAngle: number, stopAngle: number, bungeePosition: number, armHole: number, pinElevation: number}>,
 *   skipped: number,
 *   collapsed: number,
 *   clamped: number,
 *   detectedFormat: 'named'|'positional'
 * }}
 */
export function parseConfigCsv(text) {
  const inspected = inspectTabularText(text);
  if (inspected.allRows.length === 0) {
    return { rows: [], skipped: 0, collapsed: 0, clamped: 0, detectedFormat: 'positional' };
  }

  // Named format requires recognizable pull-back and stop headers.
  const isNamed = inspected.hasHeader
    && inspected.mapping.includes('pullBackAngle')
    && inspected.mapping.includes('stopAngle');

  if (isNamed) {
    const built = buildConfigsFromTable(inspected, {
      mapping: inspected.mapping,
      hasHeader: true,
      scale: inspected.suggestedScale,
      collapseReplicates: true
    });
    return {
      rows: built.rows,
      skipped: built.skipped,
      collapsed: built.collapsed,
      clamped: built.clamped,
      detectedFormat: 'named'
    };
  }

  // Positional mode preserves strict 2-numeric-column requirement.
  const rows = [];
  let skipped = 0;
  let clamped = 0;
  for (const cells of inspected.allRows) {
    if (cells.length < 2 || !isNumericCell(cells[0]) || !isNumericCell(cells[1])) {
      skipped++;
      continue;
    }
    const rowObj = {};
    let rowClamped = false;
    FACTOR_KEYS.forEach((key, idx) => {
      const b = FACTOR_BOUNDS[key];
      const hasNum = isNumericCell(cells[idx]);
      const rawVal = hasNum ? Number(cells[idx]) : b.default;
      const bounded = clamp(rawVal, b.min, b.max);
      if (hasNum && bounded !== rawVal) rowClamped = true;
      rowObj[key] = bounded;
    });
    if (rowClamped) clamped++;
    rows.push(rowObj);
  }

  return {
    rows,
    skipped,
    collapsed: 0,
    clamped,
    detectedFormat: 'positional'
  };
}

