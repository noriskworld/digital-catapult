import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  fullFactorial2, fractionalFactorial2, aliasStructure, boxBehnken,
  withCentrePoints, replicate, randomiseRunOrder, decode, encode,
  plackettBurman, aliasCorrelations
} from '../doe/designs.js';
import {
  fit, fitSaturated, lenthPSE, lackOfFit, curvatureTest, optimiseToTarget, fPValue, modelTerms
} from '../doe/analysis.js';
import {
  FACTORS, RSM_FACTORS, runDesign, shotLevel, settingsFor, confirm, toCsv
} from '../doe/catapult-doe.js';
import {
  summarizeByConfig, analyzeCollectedShots, optimizeFromAnalysis,
  optimizeMultipleTargets, runConfirmationBatch, parseConfigCsv,
  CODING_WINDOWS, inspectTabularText, buildConfigsFromTable
} from '../doe/browser-analysis.js';
import { makeRng } from '../physics.js';

const column = (m, i) => m.map(r => r[i]);
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);

/* ------------------------------------------------------------------ designs */

test('full factorial has the right size, balance and orthogonality', () => {
  for (const k of [2, 3, 5]) {
    const d = fullFactorial2(k);
    assert.equal(d.length, 2 ** k);
    for (let i = 0; i < k; i++) {
      assert.equal(dot(column(d, i), column(d, i).map(() => 1)), 0, 'column not balanced');
      for (let j = i + 1; j < k; j++) {
        assert.equal(dot(column(d, i), column(d, j)), 0, 'columns not orthogonal');
      }
    }
    assert.equal(new Set(d.map(r => r.join())).size, d.length, 'duplicate runs');
  }
});

test('fractional factorial columns obey their generators', () => {
  const d = fractionalFactorial2(5, ['D=AB', 'E=AC']);
  assert.equal(d.length, 8);
  for (const row of d) {
    const [A, B, C, D, E] = row;
    assert.equal(D, A * B, 'D column is not A*B');
    assert.equal(E, A * C, 'E column is not A*C');
  }
});

test('a resolution V half-fraction stays orthogonal in every column', () => {
  const d = fractionalFactorial2(5, ['E=ABCD']);
  assert.equal(d.length, 16);
  for (let i = 0; i < 5; i++) {
    for (let j = i + 1; j < 5; j++) {
      assert.equal(dot(column(d, i), column(d, j)), 0);
    }
  }
});

test('alias structure finds every defining word, not just the generators', () => {
  const a = aliasStructure(5, ['D=AB', 'E=AC']);
  // ABD and ACE are the generators; their product BCDE must also appear.
  assert.deepEqual(a.words, ['ABD', 'ACE', 'BCDE']);
  assert.equal(a.resolution, 3);
  assert.ok(a.aliases.A.includes('BD') && a.aliases.A.includes('CE'));
  assert.ok(a.aliases.D.includes('AB'));
});

test('resolution V design aliases main effects only with high-order terms', () => {
  const a = aliasStructure(5, ['E=ABCD']);
  assert.deepEqual(a.words, ['ABCDE']);
  assert.equal(a.resolution, 5);
  // No main effect is aliased with any two-factor interaction.
  for (const letter of 'ABCDE') {
    assert.ok(a.aliases[letter].every(x => x.length > 2), `${letter} aliased with a 2FI`);
  }
});

test('every Plackett-Burman size is balanced and fully orthogonal', () => {
  for (const runs of [8, 12, 16, 20, 24]) {
    const d = plackettBurman(runs - 1, runs);
    assert.equal(d.length, runs, `${runs}-run design has the wrong row count`);
    for (let i = 0; i < runs - 1; i++) {
      assert.equal(column(d, i).reduce((a, b) => a + b, 0), 0, `column ${i} not balanced`);
      for (let j = i + 1; j < runs - 1; j++) {
        assert.equal(dot(column(d, i), column(d, j)), 0, `columns ${i},${j} not orthogonal`);
      }
    }
  }
});

test('Plackett-Burman picks the smallest run count that fits, and refuses to overfill', () => {
  assert.equal(plackettBurman(5).length, 8);
  assert.equal(plackettBurman(7).length, 8);
  assert.equal(plackettBurman(8).length, 12);
  assert.equal(plackettBurman(11).length, 12);
  assert.throws(() => plackettBurman(12, 12), /at most 11 factors/);
  assert.throws(() => plackettBurman(3, 10), /No Plackett-Burman generator/);
});

test('a 12-run Plackett-Burman partially aliases every main effect at one third', () => {
  const entries = aliasCorrelations(plackettBurman(5, 12));
  assert.equal(entries.length, 5);
  for (const { effect, worst, correlations } of entries) {
    // Six two-factor interactions do not contain this effect; each is aliased
    // at exactly +/-1/3 -- the signature that makes the design non-regular.
    assert.equal(Object.keys(correlations).length, 6, `${effect} has the wrong alias count`);
    assert.ok(Math.abs(worst - 1 / 3) < 1e-12, `${effect} worst correlation is ${worst}`);
    for (const [pair, r] of Object.entries(correlations)) {
      assert.ok(Math.abs(Math.abs(r) - 1 / 3) < 1e-12, `${effect} vs ${pair} is ${r}`);
    }
  }
});

test('a regular resolution III design confounds completely rather than partially', () => {
  // The contrast that justifies teaching both: same resolution, different shape
  // of bias. Here D is fully confounded with AB and clean against everything else.
  const entries = aliasCorrelations(fractionalFactorial2(5, ['D=AB', 'E=AC']));
  const d = entries.find(e => e.effect === 'D');
  assert.equal(d.correlations.AB, 1);
  for (const [pair, r] of Object.entries(d.correlations)) {
    if (pair !== 'AB') assert.equal(r, 0, `D unexpectedly correlated with ${pair}`);
  }
});

test('Box-Behnken matches the standard run counts and never visits a cube corner', () => {
  for (const [k, expected] of [[3, 15], [4, 27], [5, 46]]) {
    const d = boxBehnken(k);
    assert.equal(d.length, expected, `k=${k}`);
    for (const row of d) {
      const nonZero = row.filter(v => v !== 0).length;
      assert.ok(nonZero === 2 || nonZero === 0, 'a run set other than exactly one pair');
    }
  }
  assert.throws(() => boxBehnken(2));
  assert.throws(() => boxBehnken(6));
});

test('centre points, replication and randomisation preserve the design', () => {
  const base = fullFactorial2(3);
  const withCp = withCentrePoints(base, 4);
  assert.equal(withCp.length, 12);
  assert.equal(withCp.filter(r => r.every(v => v === 0)).length, 4);

  assert.equal(replicate(base, 3).length, 24);

  const shuffled = randomiseRunOrder(base, makeRng(9));
  assert.equal(shuffled.length, base.length);
  assert.deepEqual(
    [...shuffled].map(r => r.join()).sort(),
    [...base].map(r => r.join()).sort(),
    'randomisation changed the set of runs'
  );
});

test('decode and encode round-trip', () => {
  for (const coded of [[-1, -1, -1, -1, -1], [1, 0, -0.5, 0.25, 1], [0, 0, 0, 0, 0]]) {
    const settings = decode(coded, FACTORS);
    const back = encode(settings, FACTORS);
    back.forEach((v, i) => assert.ok(Math.abs(v - coded[i]) < 1e-12));
  }
  // Coded 0 must be the midpoint of the declared range.
  const centre = decode([0, 0, 0, 0, 0], FACTORS);
  FACTORS.forEach(f => assert.equal(centre[f.key], (f.low + f.high) / 2));
});

/* ----------------------------------------------------------------- analysis */

test('F p-values match published critical values', () => {
  const cases = [[4.9646, 1, 10], [3.0984, 3, 20], [2.9013, 5, 15], [4.0012, 1, 60]];
  for (const [f, d1, d2] of cases) {
    assert.ok(Math.abs(fPValue(f, d1, d2) - 0.05) < 5e-4, `F=${f} (${d1},${d2})`);
  }
  assert.ok(Math.abs(fPValue(1, 10, 10) - 0.5) < 1e-6);
  assert.equal(fPValue(-1, 1, 1), 1);
});

test('model terms are generated in the right shape', () => {
  assert.deepEqual(modelTerms(3, 'main').map(t => t.label), ['A', 'B', 'C']);
  assert.deepEqual(modelTerms(3, 'interaction').map(t => t.label),
    ['A', 'B', 'C', 'AB', 'AC', 'BC']);
  assert.deepEqual(modelTerms(3, 'quadratic').map(t => t.label),
    ['A', 'B', 'C', 'AB', 'AC', 'BC', 'A^2', 'B^2', 'C^2']);
});

test('the fit recovers coefficients it was built from', () => {
  const design = replicate(fullFactorial2(3), 2);
  // y = 10 + 3A - 2B + 0.5C + 1.5AB, exactly
  const truth = p => 10 + 3 * p[0] - 2 * p[1] + 0.5 * p[2] + 1.5 * p[0] * p[1];
  const y = design.map(truth);
  const f = fit(design, y, 'interaction');

  assert.ok(Math.abs(f.intercept - 10) < 1e-10);
  const coefficient = label => f.terms.find(t => t.label === label).coefficient;
  assert.ok(Math.abs(coefficient('A') - 3) < 1e-10);
  assert.ok(Math.abs(coefficient('B') + 2) < 1e-10);
  assert.ok(Math.abs(coefficient('C') - 0.5) < 1e-10);
  assert.ok(Math.abs(coefficient('AB') - 1.5) < 1e-10);
  assert.ok(Math.abs(coefficient('AC')) < 1e-10);
  assert.ok(f.rSquared > 0.999999, 'a noiseless fit should be exact');
  // The effect is twice the coefficient in coded units.
  assert.ok(Math.abs(f.terms.find(t => t.label === 'A').effect - 6) < 1e-10);
});

test('the fit recovers a quadratic from a Box-Behnken design', () => {
  const design = boxBehnken(3);
  const truth = p => 8 - 1.5 * p[0] + 0.75 * p[1] * p[1] + 0.4 * p[0] * p[2];
  const f = fit(design, design.map(truth), 'quadratic');
  const coefficient = label => f.terms.find(t => t.label === label).coefficient;
  assert.ok(Math.abs(coefficient('A') + 1.5) < 1e-9);
  assert.ok(Math.abs(coefficient('B^2') - 0.75) < 1e-9);
  assert.ok(Math.abs(coefficient('AC') - 0.4) < 1e-9);
  assert.ok(Math.abs(coefficient('C^2')) < 1e-9);
});

test('a saturated design is refused rather than silently fitted', () => {
  // 16 runs cannot support 16 parameters (intercept + 5 main + 10 two-factor).
  const design = fractionalFactorial2(5, ['E=ABCD']);
  assert.throws(() => fit(design, design.map(() => 1), 'interaction'), /Not enough runs/);
});

test('lack of fit separates pure error from model inadequacy', () => {
  const design = replicate(fullFactorial2(2), 4);
  // A curved truth that a main-effects model cannot capture.
  const y = design.map(p => 5 + 2 * p[0] + 3 * p[0] * p[1]);
  const linear = fit(design, y, 'main');
  const result = lackOfFit(design, y, linear);
  assert.ok(result, 'replicated runs should yield a pure-error estimate');
  assert.ok(result.pureErrorSS < 1e-18, 'identical runs must have zero pure error');
  assert.ok(result.lackOfFitSS > 1, 'the missing interaction should show as lack of fit');

  // The correct model leaves nothing behind.
  const full = fit(design, y, 'interaction');
  assert.ok(full.residualSS < 1e-18);
});

test('the curvature test fires only when the centre departs from the corners', () => {
  const design = withCentrePoints(fullFactorial2(2), 4);
  // Centre runs must carry some spread, or pure error is zero and every
  // departure however tiny looks infinitely significant.
  const noise = [0.05, -0.04, 0.03, -0.04];
  let i = 0;
  const linear = design.map(p =>
    p.every(v => v === 0) ? 5 + noise[i++] : 5 + 2 * p[0] + p[1]);
  const flat = curvatureTest(design, linear);
  assert.ok(flat.pValue > 0.05, `a flat surface should not show curvature (p=${flat.pValue})`);

  // Same design, but the centre runs sit well above the corner average. Give
  // the centre runs a little spread so pure error is non-zero, as it would be.
  const wobble = [0.05, -0.04, 0.03, -0.04];
  let c = 0;
  const domed = design.map(p =>
    p.every(v => v === 0) ? 9 + wobble[c++] : 5 + 2 * p[0] + p[1]);
  const bent = curvatureTest(design, domed);
  assert.ok(bent.pValue < 0.05, 'a domed surface should show curvature');
  assert.ok(bent.difference < 0, 'factorial mean should sit below the centre mean');
});

test('an infinite F is the most significant result, not the least', () => {
  // Replicates that agree exactly give zero pure error and an infinite F. If
  // that were reported as p = 1 the conclusion would be exactly backwards.
  assert.equal(fPValue(Infinity, 1, 3), 0);
  assert.equal(fPValue(NaN, 1, 3), 1);
  assert.equal(fPValue(0, 1, 3), 1);

  const design = withCentrePoints(fullFactorial2(2), 4);
  const exact = design.map(p => (p.every(v => v === 0) ? 9 : 5 + 2 * p[0] + p[1]));
  const bent = curvatureTest(design, exact);
  assert.equal(bent.fStatistic, Infinity);
  assert.equal(bent.pValue, 0);
});

test('the optimiser hits a target and is reproducible', () => {
  const predictMean = p => 5 + 2 * p[0] + p[1] + 0.5 * p[2];
  const first = optimiseToTarget({ predictMean, k: 3, target: 6.5 });
  const second = optimiseToTarget({ predictMean, k: 3, target: 6.5 });

  assert.ok(Math.abs(first.predictedMean - 6.5) < 1e-4);
  assert.deepEqual(first.point, second.point, 'the same problem gave two answers');
  first.point.forEach(v => assert.ok(v >= -1 && v <= 1, 'left the coded cube'));
});

test('the optimiser trades along the ridge to minimise or maximise spread', () => {
  // Mean depends only on A; spread only on C. Every C hits the target.
  const predictMean = p => 5 * p[0];
  const predictSpread = p => 1 + p[2];

  const low = optimiseToTarget({ predictMean, predictSpread, k: 3, target: 0, spreadWeight: 1 });
  const high = optimiseToTarget({ predictMean, predictSpread, k: 3, target: 0, spreadWeight: -1 });

  assert.ok(Math.abs(low.predictedMean) < 1e-4 && Math.abs(high.predictedMean) < 1e-4);
  assert.ok(low.point[2] < -0.99, `expected C at -1, got ${low.point[2]}`);
  assert.ok(high.point[2] > 0.99, `expected C at +1, got ${high.point[2]}`);
});

test('the optimiser respects tightened bounds', () => {
  const predictMean = p => 5 + 2 * p[0] + p[1] + 0.5 * p[2];
  const r = optimiseToTarget({
    predictMean, k: 3, target: 6.5, lower: [0.2, -1, -1], upper: [0.4, 1, 1]
  });
  assert.ok(r.point[0] >= 0.2 - 1e-9 && r.point[0] <= 0.4 + 1e-9);
});

/* ------------------------------------------------------- catapult integration */

test('every run of every course design is a valid launch', () => {
  const designs = [
    [fractionalFactorial2(5, ['D=AB', 'E=AC']), FACTORS],
    [fractionalFactorial2(5, ['E=ABCD']), FACTORS],
    [withCentrePoints(fullFactorial2(5), 4), FACTORS],
    [boxBehnken(3), RSM_FACTORS]
  ];
  for (const [design, factors] of designs) {
    const { runs } = runDesign(design, { factors, replicates: 2, seed: 11 });
    for (const run of runs) {
      assert.ok(run.nominal > 0.5,
        `a design point produced no throw: ${JSON.stringify(run.settings)}`);
      assert.ok(run.distances.every(d => d > 0), 'a shot recorded zero distance');
    }
  }
});

test('a seed reproduces a whole data set', () => {
  const design = boxBehnken(3);
  const options = { factors: RSM_FACTORS, replicates: 3, seed: 4242 };
  assert.deepEqual(runDesign(design, options).means, runDesign(design, options).means);
  assert.notDeepEqual(
    runDesign(design, options).means,
    runDesign(design, { ...options, seed: 4243 }).means
  );
});

test('runDesign honours the noise scale', () => {
  const design = fractionalFactorial2(5, ['E=ABCD']);
  const options = { replicates: 4, seed: 606 };

  const quiet = runDesign(design, { ...options, noiseScale: 0 });
  // Identical replicates leave floating-point residue of order 1e-15 rather
  // than an exact zero, because a mean of n identical values need not round
  // back to that value. Assert what is true, not what is tidy.
  assert.ok(quiet.spreads.every(s => Math.abs(s) < 1e-12),
    `zero noise should give zero within-run spread, got ${Math.max(...quiet.spreads)}`);
  quiet.runs.forEach(r => assert.ok(Math.abs(r.mean - r.nominal) < 1e-12));

  const normal = runDesign(design, { ...options, noiseScale: 1 });
  const loud = runDesign(design, { ...options, noiseScale: 4 });
  const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
  assert.ok(mean(loud.spreads) > mean(normal.spreads) * 2,
    'four times the noise should visibly widen the runs');
});

test('raising the noise costs a small factor its significance', () => {
  // E is the smallest real effect. It should be found easily on a quiet machine
  // and lost on a loud one, using the same design and the same seed.
  const design = fractionalFactorial2(5, ['E=ABCD']);
  const pFor = noiseScale => {
    const { design: X, response: y } = shotLevel(
      runDesign(design, { replicates: 2, seed: 2468, noiseScale })
    );
    return fit(X, y, 'interaction').terms.find(t => t.label === 'E').pValue;
  };

  assert.ok(pFor(0.5) < 0.05, 'E should be detected on a quiet machine');
  assert.ok(pFor(6) > 0.05, 'E should be lost on a very noisy one');
});

test('factors outside a response-surface subset are held at their centre', () => {
  const settings = settingsFor([1, -1, 0], RSM_FACTORS);
  assert.equal(settings.armHole, 3);
  assert.equal(settings.pinElevation, 2.25);
  assert.equal(settings.pullBackAngle, RSM_FACTORS[0].high);
  assert.equal(settings.stopAngle, RSM_FACTORS[1].low);
});

test('shotLevel expands runs to one row per shot', () => {
  const design = boxBehnken(3);
  const result = runDesign(design, { factors: RSM_FACTORS, replicates: 4, seed: 8 });
  const { design: X, response: y } = shotLevel(result);
  assert.equal(X.length, design.length * 4);
  assert.equal(y.length, X.length);
  assert.deepEqual(X[0], design[0]);
  assert.deepEqual(X[4], design[1]);
});

test('the course study reaches its documented conclusions', () => {
  // Screening must rank pull-back first and pin elevation last.
  const screening = fractionalFactorial2(5, ['D=AB', 'E=AC']);
  const s = shotLevel(runDesign(screening, { replicates: 3, seed: 1001 }));
  const ranked = [...fit(s.design, s.response, 'main').terms]
    .sort((a, b) => b.percentContribution - a.percentContribution)
    .map(t => t.label);
  assert.equal(ranked[0], 'A', 'pull-back should dominate the screening');
  assert.equal(ranked[4], 'E', 'pin elevation should rank last');

  // The response surface must be curved, and the quadratic must fit it well.
  const bbd = boxBehnken(3);
  const r = runDesign(bbd, { factors: RSM_FACTORS, replicates: 15, seed: 3003 });
  const rsm = shotLevel(r);
  const quadratic = fit(rsm.design, rsm.response, 'quadratic');
  assert.ok(quadratic.rSquared > 0.99, `R2 was only ${quadratic.rSquared}`);
  assert.ok(quadratic.terms.find(t => t.label === 'B^2').pValue < 0.01,
    'the stop-angle quadratic term should be significant');
});

/* ------------------------------------------- signed generators & new APIs */

test('signed generators build alternate fractions and clean defining relations', () => {
  const d = fractionalFactorial2(5, ['E=-ABCD']);
  assert.equal(d.length, 16);
  for (const row of d) {
    const [A, B, C, D, E] = row;
    assert.equal(E, -A * B * C * D);
  }
  const aliases = aliasStructure(5, ['E=-ABCD']);
  assert.deepEqual(aliases.words, ['ABCDE']);
  assert.equal(aliases.resolution, 5);
  assert.throws(() => fractionalFactorial2(5, ['Z=AB']), /invalid target/);
  assert.throws(() => fractionalFactorial2(5, ['E=ABZ']), /invalid source/);
});

test('fit supports reduced models and exponent notation like A^2', () => {
  const design = boxBehnken(3);
  const y = design.map(p => 5 + 2 * p[0] - 0.8 * p[1] * p[1] + 0.5 * p[0] * p[1]);
  const f = fit(design, y, ['A', 'AB', 'B^2']);
  assert.ok(Math.abs(f.terms.find(t => t.label === 'A').coefficient - 2) < 1e-9);
  assert.ok(Math.abs(f.terms.find(t => t.label === 'AB').coefficient - 0.5) < 1e-9);
  assert.ok(Math.abs(f.terms.find(t => t.label === 'B^2').coefficient + 0.8) < 1e-9);
  assert.throws(() => fit(design, y, ['A^x']), /not a valid factor expression/);
  assert.throws(() => fit(design, y, ['D']), /outside A-C/);
});

test('lenthPSE and fitSaturated handle saturated designs cleanly', () => {
  assert.equal(lenthPSE([1, 2]), null);
  const l = lenthPSE([0.1, -0.2, 0.15, -0.05, 5.0, -4.5, 0.1, -0.1]);
  assert.ok(l.pse > 0 && l.me > l.pse && l.sme > l.me);

  const design = fractionalFactorial2(5, ['E=ABCD']);
  const noise = [0.08, -0.05, 0.04, -0.07, 0.06, -0.09, 0.03, -0.04, -0.06, 0.07, -0.05, 0.08, -0.03, 0.06, -0.08, 0.05];
  const y = design.map((p, i) => 10 + 4 * p[0] + noise[i]);
  const s = fitSaturated(design, y, 'interaction');
  assert.equal(s.saturated, true);
  assert.ok(s.lenth.pse > 0.01);
  assert.equal(s.terms.find(t => t.label === 'A').clear, true);
  assert.equal(s.terms.find(t => t.label === 'B').active, false);
});

test('confirm and toCsv produce reproducible summaries and CSV rows', () => {
  const settings = { pullBackAngle: 170, stopAngle: 105, bungeePosition: 3, armHole: 3, pinElevation: 2.25 };
  const c1 = confirm(settings, 200, 12345, 1);
  const c2 = confirm(settings, 200, 12345, 1);
  assert.deepEqual(c1, c2);
  assert.ok(c1.mean > 5 && c1.spread > 0 && c1.halfWidth95 > 0);

  const result = runDesign(fractionalFactorial2(5, ['D=AB', 'E=AC']), { replicates: 2, seed: 42 });
  const csv = toCsv(result.runs, FACTORS);
  const lines = csv.split('\n');
  assert.equal(lines.length, 1 + 8 * 2);
  assert.match(lines[0], /^StdOrder,A_pullBackAngle,.*,Shot,Distance_m$/);
});

/* ------------------------------------------- browser-analysis orchestrator */

test('summarizeByConfig groups replicates and computes SD, CV, and target error', () => {
  const run = runDesign(boxBehnken(3), { factors: RSM_FACTORS, replicates: 5, seed: 3003 });
  const summary = summarizeByConfig(run.shots, 10);
  assert.equal(summary.length, 13); // 12 edges + 3 identical centre points merged
  const centre = summary.find(r => r.n === 15);
  assert.ok(centre, 'expected 3 centre runs x 5 reps = 15 shots merged');
  assert.ok(centre.sd > 0 && centre.cv > 0);
  assert.ok(Math.abs(centre.targetError - (centre.mean - 10)) < 1e-12);
});

test('analyzeCollectedShots handles Res III aliases, Res V saturated + curvature, and RSM optimisation', () => {
  // Res III screening with alias metadata.
  const p1 = runDesign(fractionalFactorial2(5, ['D=AB', 'E=AC']), { replicates: 3, seed: 1001 });
  const p1Analysis = analyzeCollectedShots(p1.shots, {
    designMeta: { type: 'fractional', k: 5, generators: ['D=AB', 'E=AC'] }
  });
  assert.equal(p1Analysis.ok, true);
  assert.equal(p1Analysis.order, 'main');
  assert.equal(p1Analysis.aliasInfo.resolution, 3);
  assert.ok(p1Analysis.terms.find(t => t.label === 'D').aliases.includes('AB'));

  // Plackett-Burman partial aliasing metadata.
  const pb = runDesign(plackettBurman(5, 12), { replicates: 2, seed: 1201 });
  const pbAnalysis = analyzeCollectedShots(pb.shots, {
    designMeta: { type: 'pb', k: 5, runs: 12 }
  });
  assert.equal(pbAnalysis.ok, true);
  assert.equal(pbAnalysis.aliasInfo.type, 'pb');
  assert.ok(Math.abs(pbAnalysis.aliasInfo.worstCorrelation - 1 / 3) < 1e-9);

  // Unreplicated Res V + 4 CP falls back to saturated Lenth PSE and still computes curvature.
  const p2n1 = runDesign(withCentrePoints(fractionalFactorial2(5, ['E=ABCD']), 4), { replicates: 1, seed: 2002 });
  const p2Analysis = analyzeCollectedShots(p2n1.shots, {
    order: 'interaction',
    designMeta: { type: 'fractional', k: 5, generators: ['E=ABCD'] }
  });
  assert.equal(p2Analysis.ok, true);
  assert.equal(p2Analysis.saturated, true);
  assert.ok(p2Analysis.lenth && p2Analysis.curvature);
  assert.ok(p2Analysis.curvature.pValue < 0.05);

  // Box-Behnken RSM fits quadratic mean, ln(s) variation, and optimises to 10 m.
  const p3 = runDesign(boxBehnken(3), { factors: RSM_FACTORS, replicates: 15, seed: 3003 });
  const meanA = analyzeCollectedShots(p3.shots, { response: 'mean' });
  const varA = analyzeCollectedShots(p3.shots, { response: 'variation' });
  assert.equal(meanA.ok, true);
  assert.equal(meanA.order, 'quadratic');
  assert.ok(meanA.lackOfFit);
  assert.equal(varA.ok, true);
  assert.equal(varA.order, 'interaction');

  const opt = optimizeFromAnalysis(meanA, varA, 10);
  assert.equal(opt.ok, true);
  assert.equal(opt.hasSpreadModel, true);
  assert.equal(opt.reachable, true);
  assert.ok(opt.robust.predictedSpread < opt.fragile.predictedSpread);
});

test('analyzeCollectedShots preserves original factor letters for non-contiguous subsets and guards degenerate input', () => {
  const bdShots = [];
  for (const stop of [95, 110]) {
    for (const arm of [2, 4]) {
      for (let r = 0; r < 2; r++) {
        bdShots.push({
          config: { id: 'x', pullBackAngle: 170, stopAngle: stop, bungeePosition: 3, armHole: arm, pinElevation: 2 },
          distance: 5 + (stop - 95) * 0.2 + (arm - 2) * 0.8 + (r ? 0.05 : -0.05),
          sigma: 0.1
        });
      }
    }
  }
  const res = analyzeCollectedShots(bdShots);
  assert.equal(res.ok, true);
  assert.deepEqual(res.terms.map(t => t.label).sort(), ['B', 'BD', 'D']);

  const constant = bdShots.map(s => ({ ...s, config: { ...bdShots[0].config } }));
  assert.equal(analyzeCollectedShots(constant).ok, false);
  assert.equal(analyzeCollectedShots(bdShots, { response: 'variation' }).ok, true);
  const zeroNoise = bdShots.map(s => ({ ...s, distance: 5 }));
  assert.equal(analyzeCollectedShots(zeroNoise, { response: 'variation' }).ok, false);
});

test('optimizeMultipleTargets handles multiple targets, strategies, unreachable target, and mean-only fallback', () => {
  const p3 = runDesign(boxBehnken(3), { factors: RSM_FACTORS, replicates: 15, seed: 3003 });
  const meanA = analyzeCollectedShots(p3.shots, { response: 'mean' });
  const varA = analyzeCollectedShots(p3.shots, { response: 'variation' });

  const targets = [8, 10, 12, 14, 30];
  const robust = optimizeMultipleTargets(meanA, varA, targets, { strategy: 'robust' });
  const fragile = optimizeMultipleTargets(meanA, varA, targets, { strategy: 'fragile' });
  assert.equal(robust.length, 5);
  assert.equal(fragile.length, 5);

  for (let i = 0; i < 4; i++) {
    assert.equal(robust[i].ok, true);
    assert.equal(robust[i].reachable, true);
    assert.equal(robust[i].target, targets[i]);
    assert.ok(robust[i].selected.predictedSpread <= fragile[i].selected.predictedSpread);
    assert.ok(robust[i].spreadReductionPct >= 0);
  }
  assert.equal(robust[4].ok, true);
  assert.equal(robust[4].reachable, false);

  const meanOnly = optimizeMultipleTargets(meanA, null, [10], { strategy: 'robust' });
  assert.equal(meanOnly[0].ok, true);
  assert.equal(meanOnly[0].hasSpreadModel, false);
  assert.equal(meanOnly[0].selected.predictedSpread, null);
  assert.equal(meanOnly[0].spreadReductionPct, null);
});

test('runConfirmationBatch is seeded, respects noiseScale, and handles replicates=1 and duds', () => {
  const p3 = runDesign(boxBehnken(3), { factors: RSM_FACTORS, replicates: 15, seed: 3003 });
  const meanA = analyzeCollectedShots(p3.shots, { response: 'mean' });
  const varA = analyzeCollectedShots(p3.shots, { response: 'variation' });
  const opt = optimizeMultipleTargets(meanA, varA, [10, 12], { strategy: 'robust' });

  const candidates = opt.map(r => ({
    target: r.target,
    settings: r.selected.settings,
    predictedMean: r.selected.predictedMean,
    predictedSpread: r.selected.predictedSpread
  }));

  const run1 = runConfirmationBatch(candidates, { replicates: 30, seed: 9001, noiseScale: 1 });
  const run2 = runConfirmationBatch(candidates, { replicates: 30, seed: 9001, noiseScale: 1 });
  assert.deepEqual(run1, run2);
  assert.equal(run1.length, 2);
  for (const r of run1) {
    assert.equal(r.valid, true);
    assert.equal(r.n, 30);
    assert.ok(r.observedSd > 0 && r.halfWidth95 > 0 && r.cv > 0);
    assert.ok(Math.abs(r.targetBias) < 0.5);
  }

  const louder = runConfirmationBatch([candidates[0]], { replicates: 40, seed: 9002, noiseScale: 3 });
  assert.ok(louder[0].trueSigma > run1[0].trueSigma * 2.9);

  const single = runConfirmationBatch([candidates[0]], { replicates: 1, seed: 9003, noiseScale: 1 });
  assert.equal(single[0].observedSd, null);
  assert.equal(single[0].halfWidth95, null);
  assert.equal(single[0].cv, null);
  assert.equal(single[0].targetInCi, null);

  const dud = runConfirmationBatch([{
    target: 5,
    settings: { pullBackAngle: 95, stopAngle: 115, bungeePosition: 2, armHole: 2, pinElevation: 3 }
  }], { replicates: 5, seed: 9004 });
  assert.equal(dud[0].valid, false);
  assert.equal(dud[0].observedMean, 0);
});

test('parseConfigCsv handles positional CSV/TSV, clamping, and skipped non-numeric rows', () => {
  const csv = [
    '180, 100, 3, 3, 2',
    'not-a-row, bad, 1, 2, 3',
    '"250", "85", 6, 0.5, 9'
  ].join('\n');
  const parsed = parseConfigCsv(csv);
  assert.equal(parsed.detectedFormat, 'positional');
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.skipped, 1);
  assert.equal(parsed.clamped, 1);
  assert.deepEqual(parsed.rows[0], {
    pullBackAngle: 180, stopAngle: 100, bungeePosition: 3, armHole: 3, pinElevation: 2
  });
  assert.deepEqual(parsed.rows[1], {
    pullBackAngle: 200, stopAngle: 90, bungeePosition: 5, armHole: 1, pinElevation: 5
  });

  const tsv = '175\t102\t3\t\t\n160\t105';
  const parsedTsv = parseConfigCsv(tsv);
  assert.equal(parsedTsv.detectedFormat, 'positional');
  assert.equal(parsedTsv.rows.length, 2);
  assert.deepEqual(parsedTsv.rows[0], {
    pullBackAngle: 175, stopAngle: 102, bungeePosition: 3, armHole: 3, pinElevation: 2
  });
  assert.deepEqual(parsedTsv.rows[1], {
    pullBackAngle: 160, stopAngle: 105, bungeePosition: 3, armHole: 3, pinElevation: 2
  });
});

test('parseConfigCsv collapses replicates from named exports and committed course CSVs', () => {
  const exportCsv = [
    'Batch,Config_ID,Replicate,Noise_Scale,Pull_Angle_deg,Stop_Angle_deg,Bungee_Pos,Arm_Hole,Pin_Elevation,Distance_m',
    '1,1,1,1,170,104,3,3,2,10.1',
    '1,1,2,1,170,104,3,3,2,10.3',
    '1,2,1,1,185,108,4,2,1.5,12.2',
    '1,2,2,1,185,108,4,2,1.5,12.0'
  ].join('\n');
  const exp = parseConfigCsv(exportCsv);
  assert.equal(exp.detectedFormat, 'named');
  assert.equal(exp.rows.length, 2);
  assert.equal(exp.collapsed, 2);
  assert.equal(exp.skipped, 0);

  const p1 = parseConfigCsv(readFileSync('course/data/phase1-screening-2^(5-2).csv', 'utf8'));
  assert.equal(p1.detectedFormat, 'named');
  assert.equal(p1.rows.length, 8);
  assert.equal(p1.collapsed, 16);
  assert.equal(p1.skipped, 0);

  const p3 = parseConfigCsv(readFileSync('course/data/phase3-box-behnken.csv', 'utf8'));
  assert.equal(p3.detectedFormat, 'named');
  assert.equal(p3.rows.length, 15);
  assert.equal(p3.collapsed, 210);
  assert.equal(p3.skipped, 0);
  for (const row of p3.rows) {
    assert.equal(row.armHole, 3);
    assert.equal(row.pinElevation, 2.25);
  }
  // Distinct centre runs (StdOrder 13-15) must all be preserved.
  for (const row of p3.rows.slice(12)) {
    assert.equal(row.pullBackAngle, 170);
    assert.equal(row.stopAngle, 103.5);
    assert.equal(row.bungeePosition, 3);
  }
});

test('inspectTabularText and buildConfigsFromTable decode out-of-order Minitab coded worksheets', () => {
  const minitab = [
    'StdOrder\tRunOrder\tCenterPt\tBlocks\tC\tA\tE\tB\tD',
    '1\t4\t1\t1\t-1\t-1\t1\t-1\t1',
    '2\t1\t1\t1\t1\t1\t-1\t1\t-1',
    '3\t2\t0\t1\t0\t0\t0\t0\t0'
  ].join('\n');

  const inspected = inspectTabularText(minitab);
  assert.equal(inspected.hasHeader, true);
  assert.equal(inspected.suggestedScale, 'coded');
  assert.deepEqual(inspected.mapping, [
    'orderCol', 'ignore', 'ignore', 'ignore',
    'bungeePosition', 'pullBackAngle', 'pinElevation', 'stopAngle', 'armHole'
  ]);

  const built = buildConfigsFromTable(inspected, {
    mapping: inspected.mapping,
    hasHeader: true,
    scale: 'coded',
    codingFactors: CODING_WINDOWS.screening.factors
  });
  assert.equal(built.skipped, 0);
  assert.equal(built.clamped, 0);
  assert.deepEqual(built.rows, [
    { pullBackAngle: 130, stopAngle: 95, bungeePosition: 2, armHole: 4, pinElevation: 3 },
    { pullBackAngle: 190, stopAngle: 110, bungeePosition: 4, armHole: 2, pinElevation: 1.5 },
    { pullBackAngle: 160, stopAngle: 102.5, bungeePosition: 3, armHole: 3, pinElevation: 2.25 }
  ]);
});

test('buildConfigsFromTable handles CCD coded axial points, clamping, and manual remapping', () => {
  const axialText = 'A\tB\tC\n-1.414\t1.414\t0\n2.5\t0\t-2.5';
  const inspected = inspectTabularText(axialText);
  assert.equal(inspected.suggestedScale, 'coded');

  const customFactors = [
    { key: 'pullBackAngle', low: 150, high: 190 },
    { key: 'stopAngle', low: 95, high: 112 },
    { key: 'bungeePosition', low: 1.5, high: 4.5 },
    { key: 'armHole', low: 2, high: 4 },
    { key: 'pinElevation', low: 1.5, high: 3.0 }
  ];
  const built = buildConfigsFromTable(inspected, {
    mapping: inspected.mapping,
    hasHeader: true,
    scale: 'coded',
    codingFactors: customFactors
  });
  assert.equal(built.rows.length, 2);
  assert.equal(built.clamped, 1); // A=2.5 -> 220 clamped to 200; C=-2.5 -> -0.75 clamped to 1
  assert.ok(Math.abs(built.rows[0].pullBackAngle - (170 - 1.414 * 20)) < 1e-3);
  assert.equal(built.rows[0].armHole, 3);
  assert.equal(built.rows[0].pinElevation, 2.25);
  assert.equal(built.rows[1].pullBackAngle, 200);
  assert.equal(built.rows[1].bungeePosition, 1);

  // Manual column remapping: swap B and A explicitly on a 3-column coded table.
  const remapText = 'ColX\tColY\tColZ\n1\t-1\t1';
  const ri = inspectTabularText(remapText);
  const remapped = buildConfigsFromTable(ri, {
    mapping: ['stopAngle', 'pullBackAngle', 'bungeePosition'],
    hasHeader: true,
    scale: 'coded',
    codingFactors: CODING_WINDOWS.rsm.factors
  });
  assert.deepEqual(remapped.rows[0], {
    pullBackAngle: 150, stopAngle: 112, bungeePosition: 4.5, armHole: 3, pinElevation: 2.25
  });
  assert.deepEqual(remapped.unmappedKeys, ['armHole', 'pinElevation']);
});

test('inspectTabularText prefers actual columns on committed Box-Behnken course CSV', () => {
  const inspected = inspectTabularText(readFileSync('course/data/phase3-box-behnken.csv', 'utf8'));
  assert.equal(inspected.hasHeader, true);
  assert.equal(inspected.suggestedScale, 'actual');
  assert.equal(inspected.hasReplicates, true);
  assert.equal(inspected.isCourseCsv, true);

  const built = buildConfigsFromTable(inspected, {
    mapping: inspected.mapping,
    hasHeader: true,
    scale: inspected.suggestedScale,
    collapseReplicates: true
  });
  assert.equal(built.rows.length, 15);
  assert.equal(built.collapsed, 210);
  assert.equal(built.rows[12].pullBackAngle, 170);
  assert.equal(built.rows[14].pullBackAngle, 170);
  assert.equal(built.rows[0].armHole, 3);
  assert.equal(built.rows[0].pinElevation, 2.25);
});

test('curvatureTest and analyzeCollectedShots tolerate floating-point centre points', () => {
  const customFactors = [
    { letter: 'A', key: 'pullBackAngle', label: 'A', low: 150, high: 170, centre: 160, halfRange: 10 },
    { letter: 'B', key: 'stopAngle', label: 'B', low: 95, high: 110, centre: 102.5, halfRange: 7.5 },
    { letter: 'C', key: 'bungeePosition', label: 'C', low: 1.1, high: 1.3, centre: 1.2, halfRange: 0.1 },
    { letter: 'D', key: 'armHole', label: 'D', low: 2, high: 4, centre: 3, halfRange: 1 },
    { letter: 'E', key: 'pinElevation', label: 'E', low: 2, high: 2, centre: 2, halfRange: 0 }
  ];
  const baseCoded = [[-1, -1], [1, -1], [-1, 1], [1, 1], [0, 0], [0, 0], [0, 0]];
  const fpOffset = (1.1 + 1.3) / 2 - 1.2; // IEEE-754 ~2.22e-16
  assert.ok(fpOffset !== 0 && Math.abs(fpOffset) < 1e-12);
  const design = baseCoded.map(([a, c]) => [a, c === 0 ? fpOffset : c]);
  const y = [1, 3, 2, 4, 8.0, 8.1, 7.9];
  const curv = curvatureTest(design, y);
  assert.ok(curv !== null, 'curvatureTest should detect floating-point centre rows');
  assert.ok(curv.pValue < 0.05);

  const shots = [];
  for (const [a, c] of [[-1, -1], [1, -1], [-1, 1], [1, 1], [0, 0], [0, 0]]) {
    for (let rep = 0; rep < 2; rep++) {
      shots.push({
        config: {
          id: 'r',
          pullBackAngle: a === -1 ? 150 : a === 1 ? 170 : 160,
          stopAngle: 102.5,
          bungeePosition: c === -1 ? 1.1 : c === 1 ? 1.3 : (1.1 + 1.3) / 2,
          armHole: 3,
          pinElevation: 2
        },
        distance: (a === 0 && c === 0 ? 8 : 5 + a + c) + (rep ? 0.04 : -0.04),
        sigma: 0.05
      });
    }
  }
  const res = analyzeCollectedShots(shots, { codingFactors: customFactors, order: 'main' });
  assert.equal(res.ok, true);
  assert.ok(res.curvature, 'analyzeCollectedShots should return curvature test');
  assert.ok(res.curvature.pValue < 0.05);
});

test('fit, lackOfFit, and curvatureTest return 0 (p=1) instead of NaN on 0/0 F-ratios', () => {
  const design = [[-1], [1], [-1], [1], [0], [0]];
  const allZero = [0, 0, 0, 0, 0, 0];
  const fitted = fit(design, allZero, 'main');
  assert.equal(fitted.modelF, 0);
  assert.equal(fitted.modelPValue, 1);
  assert.equal(fitted.terms[0].fStatistic, 0);
  assert.equal(fitted.terms[0].pValue, 1);
  const lof = lackOfFit(design, allZero, fitted);
  assert.equal(lof.fStatistic, 0);
  assert.equal(lof.pValue, 1);
  const curv = curvatureTest(design, allZero);
  assert.equal(curv.fStatistic, 0);
  assert.equal(curv.pValue, 1);

  const exactLinear = [-1, 1, -1, 1, 0, 0];
  const exactFit = fit(design, exactLinear, 'main');
  assert.equal(exactFit.modelF, Infinity);
  assert.equal(exactFit.modelPValue, 0);
  assert.equal(exactFit.terms[0].fStatistic, Infinity);
  assert.equal(exactFit.terms[0].pValue, 0);
});

test('analyzeCollectedShots keeps per-run SDs for Box-Behnken variation matching run-study.mjs', () => {
  const csv = readFileSync('course/data/phase3-box-behnken.csv', 'utf8').trim().split('\n');
  const hdr = csv[0].split(',');
  const shots = csv.slice(1).map(line => {
    const row = Object.fromEntries(hdr.map((h, i) => [h, Number(line.split(',')[i])]));
    return {
      batch: 1,
      rep: row.Shot,
      distance: row.Distance_m,
      config: {
        id: row.StdOrder,
        pullBackAngle: row.A_pullBackAngle,
        stopAngle: row.B_stopAngle,
        bungeePosition: row.C_bungeePosition,
        armHole: row.D_armHole,
        pinElevation: row.E_pinElevation
      }
    };
  });
  const varA = analyzeCollectedShots(shots, { response: 'variation', order: 'auto' });
  assert.equal(varA.ok, true);
  assert.equal(varA.n, 15);
  assert.equal(varA.residualDf, 8);
  assert.ok(Math.abs(varA.rSquared - 0.8318) < 0.001, `expected R² ≈ 0.8318, got ${varA.rSquared}`);
  const bTerm = varA.terms.find(t => t.label === 'B');
  assert.ok(bTerm && bTerm.pValue < 0.05, `expected B significant (p ≈ 0.031), got ${bTerm?.pValue}`);
});

test('inspectTabularText ignores Warmup/Mapping headers and detects coded C/D/E subsets', () => {
  const decoy = inspectTabularText('Warmup,Mapping,Bungee,ArmHole,PinElevation\n1,2,3,4,5\n2,3,4,5,6');
  assert.equal(decoy.mapping[0], 'ignore');
  assert.equal(decoy.mapping[1], 'ignore');
  assert.equal(decoy.mapping[2], 'bungeePosition');
  assert.equal(decoy.mapping[3], 'armHole');
  assert.equal(decoy.mapping[4], 'pinElevation');
  assert.equal(decoy.suggestedScale, 'actual');

  const codedSubset = inspectTabularText('Bungee,ArmHole,PinElevation\n-1,-1,1\n1,1,-1');
  assert.equal(codedSubset.suggestedScale, 'coded');
});




