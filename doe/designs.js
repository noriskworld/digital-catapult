/**
 * Design-of-experiments matrix generators.
 *
 * Every generator returns rows of *coded* factor levels, where -1 is the low
 * setting, +1 the high, and 0 the centre. Coding is what makes effects
 * comparable across factors with different units and ranges, and it is the
 * scale the analysis and the optimiser work in throughout.
 *
 * Pure functions - usable from the browser and from Node.
 */

/**
 * Full 2^k factorial: every combination of low and high.
 * Standard (Yates) order, so the first column alternates fastest.
 *
 * @param {number} k - number of factors
 * @returns {number[][]} 2^k rows of k coded levels
 */
export function fullFactorial2(k) {
  const rows = [];
  for (let i = 0; i < 2 ** k; i++) {
    const row = [];
    for (let f = 0; f < k; f++) row.push((i >> f) & 1 ? 1 : -1);
    rows.push(row);
  }
  return rows;
}

/**
 * Fractional factorial 2^(k-p), built by generating the last p factors from
 * products of the first (k - p) basis factors.
 *
 * A generator like "E=ABCD" says: column E is the elementwise product of
 * columns A, B, C and D. That choice is what determines the alias structure,
 * and therefore what the design can and cannot separate.
 *
 * @param {number} k - total factors
 * @param {string[]} generators - e.g. ['E=ABCD'] or ['D=AB', 'E=AC']
 * @returns {number[][]}
 */
export function fractionalFactorial2(k, generators) {
  const basis = k - generators.length;
  const base = fullFactorial2(basis);
  const letters = 'ABCDEFGH'.slice(0, k);

  return base.map(row => {
    const full = [...row];
    for (const gen of generators) {
      const [target, rawSource] = gen.replace(/\s/g, '').split('=');
      const targetIndex = letters.indexOf(target);
      if (targetIndex < 0) {
        throw new Error(`Generator "${gen}" names an invalid target factor "${target}"`);
      }
      const sign = rawSource.startsWith('-') ? -1 : 1;
      const source = rawSource.replace(/^[+-]/, '');
      let value = sign;
      for (const letter of source) {
        const idx = letters.indexOf(letter);
        if (idx < 0) {
          throw new Error(`Generator "${gen}" names an invalid source factor "${letter}"`);
        }
        value *= full[idx];
      }
      full[targetIndex] = value;
    }
    return full;
  });
}

/**
 * The defining relation and the alias structure of a fractional design.
 *
 * The defining words are the generators rewritten as products equal to I; every
 * effect is aliased with its product against each word. Students should read
 * this before trusting any coefficient from a fractional design.
 *
 * @param {number} k
 * @param {string[]} generators
 * @returns {{words: string[], resolution: number, aliases: Record<string, string[]>}}
 */
export function aliasStructure(k, generators) {
  const letters = 'ABCDEFGH'.slice(0, k).split('');

  // Each generator D=AB (or E=-ABCD) becomes the defining word ABD (or ABCDE).
  const generatorWords = generators.map(g => {
    const [target, rawSource] = g.replace(/\s/g, '').split('=');
    const source = rawSource.replace(/^[+-]/, '');
    return [...new Set((source + target).split(''))].sort().join('');
  });

  // The full defining relation includes every product of the generator words.
  const multiply = (w1, w2) => {
    const counts = {};
    for (const ch of w1 + w2) counts[ch] = (counts[ch] || 0) + 1;
    return Object.keys(counts).filter(ch => counts[ch] % 2 === 1).sort().join('');
  };

  const words = new Set(generatorWords);
  for (let added = true; added;) {
    added = false;
    for (const a of [...words]) {
      for (const b of generatorWords) {
        const product = multiply(a, b);
        if (product && !words.has(product)) { words.add(product); added = true; }
      }
    }
  }
  const wordList = [...words].sort((a, b) => a.length - b.length || a.localeCompare(b));

  // Effects worth reporting: main effects and two-factor interactions.
  const effects = [...letters];
  for (let i = 0; i < letters.length; i++) {
    for (let j = i + 1; j < letters.length; j++) effects.push(letters[i] + letters[j]);
  }

  const aliases = {};
  for (const effect of effects) {
    aliases[effect] = wordList
      .map(word => multiply(effect, word))
      .filter(alias => alias && alias !== effect)
      .sort((a, b) => a.length - b.length || a.localeCompare(b));
  }

  return {
    words: wordList,
    resolution: wordList.length ? Math.min(...wordList.map(w => w.length)) : Infinity,
    aliases
  };
}

/**
 * Cyclic generating rows for the Plackett-Burman designs, one per run count.
 *
 * Each string has N-1 entries and seeds N-1 rows by successive rotation; an
 * all-low run completes the design. N = 8 and N = 16 are powers of two and
 * reproduce a regular fractional factorial, which is exactly why they are worth
 * offering: they let a class see that Plackett-Burman is only a *different*
 * design when N is not a power of two.
 */
const PB_GENERATORS = {
  8:  '+++-+--',
  12: '++-+++---+-',
  16: '++++-+-++--+---',
  20: '++--++++-+-+----++-',
  24: '+++++-+-++--++--+-+----'
};

/**
 * Plackett-Burman screening design: N runs for up to N-1 factors, where N is a
 * multiple of four rather than a power of two.
 *
 * Built by rotating a cyclic generating row, then adding one run with every
 * factor low. Columns are orthogonal and balanced, so main effects are still
 * estimated independently of each other.
 *
 * The reason to reach for one is run economy at awkward factor counts: five
 * factors need 8 runs as a regular 2^(5-2), but eleven factors would need 16,
 * whereas a 12-run Plackett-Burman covers them all.
 *
 * The price is a *different kind* of confounding. A regular resolution III
 * design aliases each main effect completely with a few specific two-factor
 * interactions. A non-regular Plackett-Burman spreads that bias thinly across
 * many of them at once - for N = 12, every main effect is partially aliased
 * with every two-factor interaction it is not part of, at a correlation of
 * plus or minus one third. Use `aliasCorrelations` to see it.
 *
 * @param {number} k - factors to keep (columns beyond this are dropped)
 * @param {number} [runs] - 8, 12, 16, 20 or 24; defaults to the smallest that fits
 * @returns {number[][]} `runs` rows of k coded levels
 */
export function plackettBurman(k, runs = [8, 12, 16, 20, 24].find(n => n > k)) {
  const generator = PB_GENERATORS[runs];
  if (!generator) {
    throw new Error(`No Plackett-Burman generator for ${runs} runs (have 8, 12, 16, 20, 24)`);
  }
  if (k > runs - 1) {
    throw new Error(`A ${runs}-run Plackett-Burman holds at most ${runs - 1} factors, not ${k}`);
  }

  const seed = generator.split('').map(c => (c === '+' ? 1 : -1));
  const rows = [];
  for (let r = 0; r < seed.length; r++) {
    // Rotate right by r: row r column c takes seed[(c - r) mod length].
    rows.push(Array.from({ length: k }, (_, c) => seed[(c - r + seed.length) % seed.length]));
  }
  rows.push(new Array(k).fill(-1));
  return rows;
}

/**
 * Correlations between each main-effect column and each two-factor interaction
 * column - the honest way to read a non-regular design's confounding.
 *
 * `aliasStructure` answers the same question for regular fractional factorials,
 * where the answer is always 0 or +/-1 and can be derived from the generators
 * alone. A Plackett-Burman needs the design matrix itself, because its
 * correlations sit between those extremes.
 *
 * A correlation of +/-1 means the pair is fully confounded and no amount of data
 * will separate them. Anything strictly between 0 and 1 means the estimate is
 * biased by that fraction of the interaction - smaller than full confounding,
 * but spread over far more terms.
 *
 * @param {number[][]} design - coded rows
 * @param {number} [k=design[0].length] - main effects to report
 * @returns {Array<{effect: string, worst: number, correlations: Record<string, number>}>}
 */
export function aliasCorrelations(design, k = design[0].length) {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVW'.slice(0, k).split('');
  const n = design.length;
  const dot = (u, v) => u.reduce((s, x, i) => s + x * v[i], 0) / n;

  const main = letters.map((_, i) => design.map(row => row[i]));
  const pairs = [];
  for (let i = 0; i < k; i++) {
    for (let j = i + 1; j < k; j++) {
      pairs.push({ label: letters[i] + letters[j], i, j, column: design.map(row => row[i] * row[j]) });
    }
  }

  return letters.map((letter, i) => {
    const correlations = {};
    let worst = 0;
    for (const pair of pairs) {
      if (pair.i === i || pair.j === i) continue; // an effect is not aliased with itself
      const r = dot(main[i], pair.column);
      correlations[pair.label] = r;
      worst = Math.max(worst, Math.abs(r));
    }
    return { effect: letter, worst, correlations };
  });
}

/**
 * Box-Behnken design: every pair of factors is taken to its four corners while
 * the remaining factors sit at their centre. It needs only three levels per
 * factor and, unlike a central composite design, never visits a corner of the
 * cube - so it cannot ask for a setting outside the ranges you declared.
 *
 * @param {number} k - 3, 4 or 5 factors
 * @param {number} [centrePoints] - replicated centre runs (default: 3, or 6 for k=5)
 * @returns {number[][]}
 */
export function boxBehnken(k, centrePoints = k >= 5 ? 6 : 3) {
  if (k < 3 || k > 5) throw new Error('Box-Behnken is supported here for 3 to 5 factors');

  const rows = [];
  for (let i = 0; i < k; i++) {
    for (let j = i + 1; j < k; j++) {
      for (const a of [-1, 1]) {
        for (const b of [-1, 1]) {
          const row = new Array(k).fill(0);
          row[i] = a;
          row[j] = b;
          rows.push(row);
        }
      }
    }
  }
  for (let c = 0; c < centrePoints; c++) rows.push(new Array(k).fill(0));
  return rows;
}

/**
 * Rotatable axial distance alpha = n_f^(1/4) for a central composite design.
 * For k = 5 with halfFraction = true (2^(5-1) Res V cube), n_f = 16 -> alpha = 2.
 *
 * @param {number} k - 2 to 5 factors
 * @param {{halfFraction?: boolean}} [options]
 * @returns {number}
 */
export function rotatableAlpha(k, { halfFraction = (k === 5) } = {}) {
  if (!Number.isInteger(k) || k < 2 || k > 5) {
    throw new Error('Central composite design is supported here for 2 to 5 factors');
  }
  const nFactorial = k === 5 && halfFraction ? 16 : 2 ** k;
  return nFactorial ** 0.25;
}

/**
 * Central composite design (CCD): two-level cube points, axial star points at
 * ±alpha along each axis, and replicated centre runs.
 *
 * Supports:
 *   - `'face'` / `'ccf'` (default): alpha = 1.0, cube at ±1
 *   - `'rotatable'` / `'ccc'`: alpha = n_f^(1/4), cube at ±1
 *   - `'inscribed'` / `'cci'`: axial at ±1, cube shrunk to ±1/n_f^(1/4)
 *   - explicit positive numeric `alpha`: cube at ±1, axial at ±alpha
 *
 * When `blocked: true`, returns `{ rows, blocks, alphaValue, cubeScale, nFactorial }`
 * with Block 1 = cube + cube centres and Block 2 = axial + axial centres.
 *
 * @param {number} k - 2 to 5 factors
 * @param {object} [options]
 * @returns {number[][] | {rows: number[][], blocks: number[], alphaValue: number, cubeScale: number, nFactorial: number}}
 */
export function centralComposite(k, {
  alpha = 'face',
  centrePoints,
  centreCube,
  centreAxial,
  halfFraction = (k === 5),
  blocked = false
} = {}) {
  if (!Number.isInteger(k) || k < 2 || k > 5) {
    throw new Error('Central composite design is supported here for 2 to 5 factors');
  }

  const cubeBase = k === 5 && halfFraction
    ? fractionalFactorial2(5, ['E=ABCD'])
    : fullFactorial2(k);
  const nFactorial = cubeBase.length;
  const alphaRot = nFactorial ** 0.25;

  let cubeScale = 1;
  let axialDist = 1;
  if (typeof alpha === 'number') {
    if (!Number.isFinite(alpha) || alpha <= 0) {
      throw new Error(`Invalid CCD alpha: ${alpha} (must be a positive number)`);
    }
    axialDist = alpha;
  } else if (alpha === 'face' || alpha === 'ccf') {
    cubeScale = 1;
    axialDist = 1;
  } else if (alpha === 'rotatable' || alpha === 'ccc') {
    cubeScale = 1;
    axialDist = alphaRot;
  } else if (alpha === 'inscribed' || alpha === 'cci') {
    cubeScale = 1 / alphaRot;
    axialDist = 1;
  } else {
    throw new Error(`Unknown CCD alpha mode "${alpha}"`);
  }

  let nCubeCp;
  let nAxialCp;
  if (centreCube === undefined && centreAxial === undefined) {
    if (centrePoints !== undefined) {
      const cp = Math.max(0, Math.floor(centrePoints));
      if (blocked) {
        nCubeCp = Math.floor(cp / 2);
        nAxialCp = cp - nCubeCp;
      } else {
        nCubeCp = 0;
        nAxialCp = cp;
      }
    } else {
      nCubeCp = blocked ? 2 : 0;
      nAxialCp = blocked ? 2 : 3;
    }
  } else {
    nCubeCp = Math.max(0, Math.floor(centreCube ?? 0));
    nAxialCp = Math.max(0, Math.floor(centreAxial ?? 0));
  }

  const cube = cubeBase.map(row => row.map(v => v * cubeScale));
  const cubeCentres = Array.from({ length: nCubeCp }, () => new Array(k).fill(0));
  const axial = [];
  for (let i = 0; i < k; i++) {
    const low = new Array(k).fill(0);
    const high = new Array(k).fill(0);
    low[i] = -axialDist;
    high[i] = axialDist;
    axial.push(low, high);
  }
  const axialCentres = Array.from({ length: nAxialCp }, () => new Array(k).fill(0));

  const rows = [...cube, ...cubeCentres, ...axial, ...axialCentres];
  if (!blocked) return rows;

  const blocks = [
    ...new Array(cube.length + cubeCentres.length).fill(1),
    ...new Array(axial.length + axialCentres.length).fill(2)
  ];
  return { rows, blocks, alphaValue: axialDist, cubeScale, nFactorial };
}

/**
 * Generates Block 2 axial star + centre rows to augment an existing unit-cube
 * factorial design into a central composite design.
 *
 * Inscribed (CCI) is rejected because shrinking an already-run unit cube is
 * impossible without discarding Block 1 runs.
 *
 * @param {number[][]} cubeRows - coded rows from Block 1
 * @param {{alpha?: 'face'|'ccf'|'rotatable'|'ccc'|number, centreAxial?: number}} [options]
 * @returns {number[][]}
 */
export function augmentWithCcd(cubeRows, { alpha = 'face', centreAxial = 2 } = {}) {
  if (!Array.isArray(cubeRows) || cubeRows.length === 0 || !Array.isArray(cubeRows[0]) || cubeRows[0].length < 2) {
    throw new Error('Cannot augment an empty or <2-factor factorial design');
  }
  if (alpha === 'inscribed' || alpha === 'cci') {
    throw new Error('Inscribed (CCI) cannot augment an existing unit cube — start a fresh CCI round instead.');
  }

  const k = cubeRows[0].length;
  let nFactorial = 0;
  for (let r = 0; r < cubeRows.length; r++) {
    const row = cubeRows[r];
    if (!Array.isArray(row) || row.length !== k) {
      throw new Error(`Ragged Block 1 design matrix at row ${r + 1} (expected ${k} columns).`);
    }
    if (!row.every(Number.isFinite)) {
      throw new Error(`Non-numeric value in Block 1 row ${r + 1}.`);
    }
    const isCentre = row.every(v => Math.abs(v) < 1e-9);
    const isUnitCorner = row.every(v => Math.abs(Math.abs(v) - 1) < 1e-6);
    if (!isCentre && !isUnitCorner) {
      throw new Error(
        `Block 1 row ${r + 1} is not a unit-cube corner (±1) or centre (0) — inscribed or non-standard designs cannot be augmented with CCD axial runs.`
      );
    }
    if (isUnitCorner) nFactorial++;
  }
  if (nFactorial < 2) {
    throw new Error('Block 1 design must contain at least 2 unit-cube corner rows (±1) to augment.');
  }

  let axialDist;
  if (typeof alpha === 'number') {
    if (!Number.isFinite(alpha) || alpha <= 0) {
      throw new Error(`Invalid CCD alpha: ${alpha} (must be a positive number)`);
    }
    axialDist = alpha;
  } else if (alpha === 'face' || alpha === 'ccf') {
    axialDist = 1;
  } else if (alpha === 'rotatable' || alpha === 'ccc') {
    axialDist = nFactorial ** 0.25;
  } else {
    throw new Error(`Unknown CCD alpha mode "${alpha}"`);
  }

  const axial = [];
  for (let i = 0; i < k; i++) {
    const low = new Array(k).fill(0);
    const high = new Array(k).fill(0);
    low[i] = -axialDist;
    high[i] = axialDist;
    axial.push(low, high);
  }
  const nCp = Math.max(0, Math.floor(centreAxial));
  const centres = Array.from({ length: nCp }, () => new Array(k).fill(0));
  return [...axial, ...centres];
}

/**
 * Computes the largest symmetric axial distance alpha that keeps every active
 * factor's ±alpha star points inside its physical bounds. Floored to 3 decimal
 * places so applying the returned value never overshoots via rounding.
 *
 * @param {Array<{key: string, low: number, high: number}>} factors
 * @param {Record<string, {min: number, max: number}>} bounds
 * @returns {number}
 */
export function maxFeasibleAlpha(factors, bounds) {
  if (!Array.isArray(factors) || factors.length === 0) return 0;
  let minRatio = Infinity;
  let foundValid = false;
  for (const f of factors) {
    const b = bounds[f.key];
    if (!b) continue;
    const centre = (f.low + f.high) / 2;
    const halfRange = (f.high - f.low) / 2;
    if (halfRange <= 0) continue;
    foundValid = true;
    const ratio = Math.min(centre - b.min, b.max - centre) / halfRange;
    minRatio = Math.min(minRatio, ratio);
  }
  if (!foundValid || !Number.isFinite(minRatio)) return 0;
  return Math.max(0, Math.floor((minRatio + 1e-12) * 1000) / 1000);
}

/**
 * Checks whether axial star points at ±alpha keep all supplied factors inside
 * their physical bounds, reporting exact per-factor overshoots.
 *
 * @param {Array<{letter?: string, name?: string, key: string, unit?: string, low: number, high: number}>} factors
 * @param {number} alpha
 * @param {Record<string, {min: number, max: number}>} bounds
 * @returns {{feasible: boolean, alpha: number, maxAlpha: number, overshoots: Array<object>}}
 */
export function checkAlphaFeasibility(factors, alpha, bounds) {
  if (!Number.isFinite(alpha) || alpha <= 0) {
    throw new Error(`Invalid CCD alpha: ${alpha} (must be a positive number)`);
  }
  const overshoots = [];
  for (const f of factors ?? []) {
    const b = bounds[f.key];
    if (!b) continue;
    const centre = (f.low + f.high) / 2;
    const halfRange = (f.high - f.low) / 2;
    const lowActual = centre - alpha * halfRange;
    const highActual = centre + alpha * halfRange;
    const overLow = lowActual < b.min - 1e-9;
    const overHigh = highActual > b.max + 1e-9;
    if (overLow || overHigh) {
      overshoots.push({
        letter: f.letter ?? f.key,
        name: f.name ?? f.key,
        key: f.key,
        unit: f.unit ?? '',
        lowActual,
        highActual,
        min: b.min,
        max: b.max,
        overLow,
        overHigh
      });
    }
  }
  return {
    feasible: overshoots.length === 0,
    alpha,
    maxAlpha: maxFeasibleAlpha(factors, bounds),
    overshoots
  };
}

/**
 * Appends replicated centre points to a two-level design, which is how you test
 * for curvature without committing to a full response-surface design.
 *
 * @param {number[][]} design
 * @param {number} count
 * @returns {number[][]}
 */
export function withCentrePoints(design, count) {
  const k = design[0].length;
  return [...design, ...Array.from({ length: count }, () => new Array(k).fill(0))];
}

/**
 * Replicates each run of a design.
 *
 * @param {number[][]} design
 * @param {number} times
 * @returns {number[][]}
 */
export function replicate(design, times) {
  return Array.from({ length: times }, () => design).flat();
}

/**
 * Randomises run order - the defence against time-ordered lurking variables
 * such as a band warming up over a session.
 *
 * @param {number[][]} design
 * @param {() => number} rng
 * @returns {number[][]}
 */
export function randomiseRunOrder(design, rng) {
  const rows = [...design];
  for (let i = rows.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [rows[i], rows[j]] = [rows[j], rows[i]];
  }
  return rows;
}

/**
 * Converts coded levels to real machine settings.
 *
 * @param {number[]} codedRow
 * @param {Array<{name: string, key: string, low: number, high: number}>} factors
 * @returns {Record<string, number>} settings keyed for the simulator
 */
export function decode(codedRow, factors) {
  const settings = {};
  factors.forEach((factor, i) => {
    const centre = (factor.low + factor.high) / 2;
    const halfRange = (factor.high - factor.low) / 2;
    settings[factor.key] = centre + codedRow[i] * halfRange;
  });
  return settings;
}

/** Converts real settings back to coded units. */
export function encode(settings, factors) {
  return factors.map(factor => {
    const centre = (factor.low + factor.high) / 2;
    const halfRange = (factor.high - factor.low) / 2;
    return (settings[factor.key] - centre) / halfRange;
  });
}
