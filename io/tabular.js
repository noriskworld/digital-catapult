/**
 * Pure tabular CSV/TSV parser, header-line inspector (a.1), coding-window
 * presets, and strict physical/coded design validator (a.2).
 *
 * Intentionally zero-DOE: imports only from `constants.js` (no imports from
 * `doe/analysis.js`, `doe/designs.js`, `physics.js`, DOM, or `node:*`) so a
 * stripped simulation-only bundle can reuse it without pulling in ANOVA/RSM.
 */

import { FACTOR_BOUNDS, clamp, effectiveStopAngle } from '../constants.js';

export const FACTOR_KEYS = [
  'pullBackAngle',
  'stopAngle',
  'bungeePosition',
  'armHole',
  'pinElevation'
];

const COURSE_CENTRES = {
  armHole: 3,
  pinElevation: 2.25
};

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
  ccdReady: {
    label: 'CCD-Ready (Headroom)',
    factors: [
      { letter: 'A', name: 'Pull-back',  key: 'pullBackAngle',  low: 145, high: 175, unit: '°' },
      { letter: 'B', name: 'Stop Angle', key: 'stopAngle',      low: 98,  high: 110, unit: '°' },
      { letter: 'C', name: 'Bungee',     key: 'bungeePosition', low: 2,   high: 4,   unit: ''  },
      { letter: 'D', name: 'Arm Hole',   key: 'armHole',        low: 2,   high: 4,   unit: ''  },
      { letter: 'E', name: 'Pin Elev',   key: 'pinElevation',   low: 2,   high: 4,   unit: ''  }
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

/**
 * Derives coding centre and half-range directly from `low`/`high` so callers
 * never rely on stale cached properties.
 *
 * @param {{low: number, high: number}} factor
 * @returns {{centre: number, halfRange: number}}
 */
export function factorStats(factor) {
  return {
    centre: (factor.low + factor.high) / 2,
    halfRange: (factor.high - factor.low) / 2
  };
}

/**
 * Converts a single Step 1 cell value between Actual and Coded (-1/+1) units.
 * Returns `null` for non-finite inputs and never silently clamps unless asked.
 *
 * @param {number} value
 * @param {{key: string, low: number, high: number}} factor
 * @param {'actual'|'coded'} fromMode
 * @param {'actual'|'coded'} toMode
 * @param {{clampActual?: boolean, bounds?: Record<string, {min: number, max: number}>}} [options]
 * @returns {number|null}
 */
export function convertStep1Value(value, factor, fromMode, toMode, {
  clampActual = false,
  bounds = FACTOR_BOUNDS
} = {}) {
  if (!Number.isFinite(value)) return null;
  if (fromMode === toMode) return value;

  const { centre, halfRange } = factorStats(factor);
  if (fromMode === 'actual' && toMode === 'coded') {
    return halfRange === 0 ? 0 : (value - centre) / halfRange;
  }

  const raw = centre + value * halfRange;
  if (!clampActual) return raw;
  const b = bounds[factor.key];
  return b ? clamp(raw, b.min, b.max) : raw;
}

/**
 * Maps a headerless table's columns left-to-right against the active (included)
 * factor subset or the full factor list. Any other column count is flagged as a
 * mismatch so the UI can block import until columns are mapped manually.
 *
 * @param {number} colCount
 * @param {string[]} activeFactorKeys
 * @param {string[]} [allFactorKeys=FACTOR_KEYS]
 * @returns {{mapping: string[], status: 'active-match'|'all-match'|'mismatch', mismatch: boolean, expectedCounts: number[]}}
 */
export function autoMapHeaderless(colCount, activeFactorKeys, allFactorKeys = FACTOR_KEYS) {
  const expectedCounts = activeFactorKeys.length === allFactorKeys.length
    ? [allFactorKeys.length]
    : [activeFactorKeys.length, allFactorKeys.length];

  if (colCount === activeFactorKeys.length && colCount > 0) {
    return {
      mapping: [...activeFactorKeys],
      status: 'active-match',
      mismatch: false,
      expectedCounts
    };
  }
  if (colCount === allFactorKeys.length && colCount > 0) {
    return {
      mapping: [...allFactorKeys],
      status: 'all-match',
      mismatch: false,
      expectedCounts
    };
  }
  return {
    mapping: new Array(Math.max(0, colCount)).fill('ignore'),
    status: 'mismatch',
    mismatch: true,
    expectedCounts
  };
}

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
  let tabs = 0;
  let semis = 0;
  let commas = 0;
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') i++;
        else inQuotes = false;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === '\t') {
      tabs++;
    } else if (ch === ';') {
      semis++;
    } else if (ch === ',') {
      commas++;
    }
  }
  if (tabs > 0) return '\t';
  if (commas === 0 && semis > 0) return ';';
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
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') return false;
  if (typeof value === 'string' && value.trim() === '') return false;
  return Number.isFinite(Number(value));
}

function roundTo(val, decimals = 4) {
  if (!Number.isFinite(val)) return val;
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

function factorMetaMap(codingLevels) {
  const map = {};
  for (const f of codingLevels ?? []) map[f.key] = f;
  return map;
}

function formatCompact(val, decimals = 3) {
  if (!Number.isFinite(val)) return String(val);
  const f = 10 ** decimals;
  const r = Math.round(val * f) / f;
  return String(Object.is(r, -0) ? 0 : r);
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
 *   rawRows: string[][],
 *   hasHeader: boolean,
 *   headers: string[],
 *   dataRows: string[][],
 *   dataRowIndices: number[],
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
      rawRows: [],
      hasHeader: false,
      headers: [],
      dataRows: [],
      dataRowIndices: [],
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
  const nonEmptyRow0 = allRows[0].filter(c => c !== '');
  const allNonNumericRow0 = nonEmptyRow0.length > 0 && nonEmptyRow0.every(c => !isNumericCell(c));
  const hasKnownTokenInRow0 = firstNorm.some(looksLikeHeaderToken);
  const hasHeader = allNonNumericRow0 && (hasKnownTokenInRow0 || allRows.length >= 2);

  const headers = hasHeader
    ? allRows[0]
    : Array.from({ length: colCount }, (_, i) => `Col ${i + 1}`);
  const dataRows = hasHeader ? allRows.slice(1) : allRows;
  const dataRowIndices = dataRows.map((_, i) => (hasHeader ? i + 1 : i));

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
    rawRows: allRows,
    hasHeader,
    headers,
    dataRows,
    dataRowIndices,
    colCount,
    mapping,
    suggestedScale,
    hasReplicates,
    isCourseCsv
  };
}

/**
 * Converts an inspected table and column mapping into physical catapult
 * configurations, optionally decoding Coded (-1/+1) values and collapsing
 * shot-level replicate rows.
 *
 * Defaults to `clampOutOfRange = true` for backward compatibility with legacy
 * programmatic callers and tests, while always reporting structured
 * `violations`, `duds`, and `sourceRowIndices`. Strict UI flows pass
 * `clampOutOfRange: false` so out-of-range and partially corrupt cells block
 * import unless the user explicitly opts into clamping.
 *
 * @param {ReturnType<typeof inspectTabularText>} inspected
 * @param {object} [options]
 * @param {string[]} [options.mapping]
 * @param {boolean} [options.hasHeader]
 * @param {'actual'|'coded'} [options.scale='actual']
 * @param {Array<{key: string, letter?: string, name?: string, unit?: string, low: number, high: number}>} [options.codingFactors]
 * @param {boolean} [options.collapseReplicates=true]
 * @param {Record<string, number>} [options.unmappedDefaults]
 * @param {boolean} [options.clampOutOfRange=true]
 * @param {Record<string, {min: number, max: number, default: number}>} [options.bounds]
 * @returns {{
 *   rows: Array<{pullBackAngle: number, stopAngle: number, bungeePosition: number, armHole: number, pinElevation: number}>,
 *   skipped: number,
 *   collapsed: number,
 *   clamped: number,
 *   unmappedKeys: string[],
 *   violations: Array<object>,
 *   duds: Array<object>,
 *   sourceRowIndices: number[]
 * }}
 */
export function buildConfigsFromTable(inspected, {
  mapping = inspected.mapping,
  hasHeader = inspected.hasHeader,
  scale = 'actual',
  codingFactors = CODING_WINDOWS.screening.factors,
  collapseReplicates = true,
  unmappedDefaults = {},
  clampOutOfRange = true,
  bounds = FACTOR_BOUNDS
} = {}) {
  const dataOffset = hasHeader ? 1 : 0;
  const dataRows = hasHeader ? inspected.allRows.slice(1) : inspected.allRows;
  const colOf = role => mapping.indexOf(role);

  const repCol = colOf('repCol');
  const orderCol = colOf('orderCol');
  const batchCol = colOf('batchCol');
  const factorCols = Object.fromEntries(FACTOR_KEYS.map(k => [k, colOf(k)]));
  const mappedFactorKeys = FACTOR_KEYS.filter(k => factorCols[k] !== -1);
  const unmappedKeys = FACTOR_KEYS.filter(k => factorCols[k] === -1);

  if (mappedFactorKeys.length === 0) {
    return {
      rows: [],
      skipped: dataRows.length,
      collapsed: 0,
      clamped: 0,
      unmappedKeys,
      violations: [],
      duds: [],
      sourceRowIndices: []
    };
  }

  const levelByKey = factorMetaMap(codingFactors);

  const defaultActualFor = key => {
    if (Number.isFinite(unmappedDefaults[key])) return unmappedDefaults[key];
    if (scale === 'coded' && levelByKey[key]) {
      return factorStats(levelByKey[key]).centre;
    }
    if (inspected.isCourseCsv && COURSE_CENTRES[key] !== undefined) return COURSE_CENTRES[key];
    return bounds[key].default;
  };

  const rows = [];
  const violations = [];
  const duds = [];
  const sourceRowIndices = [];
  let skipped = 0;
  let collapsed = 0;
  let clamped = 0;
  const seenKeys = new Set();
  let prevFactorKey = null;

  for (let i = 0; i < dataRows.length; i++) {
    const cells = dataRows[i];
    const sourceRowIndex = i + dataOffset;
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

    const rowIndex = rows.length;
    const rowObj = {};
    const rowViolations = [];
    let rowClamped = false;

    for (const key of FACTOR_KEYS) {
      const b = bounds[key];
      const fMeta = levelByKey[key];
      const letter = fMeta?.letter ?? key;
      const unit = fMeta?.unit ?? '';
      const col = factorCols[key];
      const isMapped = col !== -1;
      const raw = isMapped ? (cells[col] ?? '') : '';
      const hasNum = isNumericCell(raw);

      if (isMapped && !hasNum) {
        const isMissing = raw === '' || String(raw).trim() === '';
        rowViolations.push({
          rowIndex,
          sourceRowIndex,
          colIndex: col,
          key,
          letter,
          unit,
          kind: isMissing ? 'missing' : 'non-numeric',
          raw,
          message: isMissing
            ? `Row ${rowIndex + 1} · ${letter}: missing value`
            : `Row ${rowIndex + 1} · ${letter}: "${raw}" is not numeric`
        });
        if (!clampOutOfRange) {
          rowObj[key] = NaN;
          continue;
        }
      }

      let rawActual;
      if (scale === 'coded') {
        const lvl = levelByKey[key] ?? { low: b.min, high: b.max };
        const { centre, halfRange } = factorStats(lvl);
        rawActual = hasNum ? centre + Number(raw) * halfRange : defaultActualFor(key);
      } else {
        rawActual = hasNum ? Number(raw) : defaultActualFor(key);
      }

      const outLow = rawActual < b.min - 1e-9;
      const outHigh = rawActual > b.max + 1e-9;
      if (outLow || outHigh) {
        const actualDisp = scale === 'coded' ? roundTo(rawActual, 4) : rawActual;
        rowViolations.push({
          rowIndex,
          sourceRowIndex,
          colIndex: col,
          key,
          letter,
          unit,
          kind: 'out-of-range',
          raw: isMapped ? raw : rawActual,
          actual: actualDisp,
          min: b.min,
          max: b.max,
          side: outLow ? 'low' : 'high',
          message: outLow
            ? `Row ${rowIndex + 1} · ${letter}: ${formatCompact(actualDisp, 3)}${unit} < min ${b.min}${unit}`
            : `Row ${rowIndex + 1} · ${letter}: ${formatCompact(actualDisp, 3)}${unit} > max ${b.max}${unit}`
        });
      }

      if (clampOutOfRange) {
        const bounded = clamp(rawActual, b.min, b.max);
        if (Math.abs(bounded - rawActual) > 1e-9) rowClamped = true;
        rowObj[key] = scale === 'coded' ? roundTo(bounded, 4) : bounded;
      } else {
        rowObj[key] = scale === 'coded' ? roundTo(rawActual, 4) : rawActual;
      }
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

    violations.push(...rowViolations);
    if (
      Number.isFinite(rowObj.pullBackAngle)
      && Number.isFinite(rowObj.stopAngle)
      && Number.isFinite(rowObj.pinElevation)
    ) {
      const effStop = effectiveStopAngle(rowObj.stopAngle, rowObj.pinElevation);
      if (rowObj.pullBackAngle <= effStop + 1e-9) {
        duds.push({
          rowIndex,
          sourceRowIndex,
          pullBackAngle: rowObj.pullBackAngle,
          effectiveStop: effStop
        });
      }
    }

    if (rowClamped) clamped++;
    rows.push(rowObj);
    sourceRowIndices.push(sourceRowIndex);
  }

  return { rows, skipped, collapsed, clamped, unmappedKeys, violations, duds, sourceRowIndices };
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

/**
 * Strictly validates Step 1 design rows against physical limits (both raw
 * Actual values and decoded Coded values), missing/non-numeric entries,
 * generalized Coded/Actual scale mismatch across any active factor subset,
 * and advisory infeasible dud corners (`pullBack <= effectiveStop`).
 *
 * @param {Array<Record<string, number|string|null|undefined>|Array<number|string|null|undefined>>} rows
 * @param {object} [options]
 * @param {'actual'|'coded'} [options.mode='actual']
 * @param {Array<{letter?: string, name?: string, key: string, unit?: string, low: number, high: number, included?: boolean}>} [options.codingLevels]
 * @param {Record<string, {min: number, max: number}>} [options.bounds=FACTOR_BOUNDS]
 * @returns {{
 *   valid: boolean,
 *   errors: Array<object>,
 *   warnings: Array<object>,
 *   duds: Array<object>,
 *   scaleMismatch: null | {current: 'actual'|'coded', suggested: 'actual'|'coded', reason: string},
 *   outOfRangeCells: Array<object>,
 *   decodedRows: Array<Record<string, number>>
 * }}
 */
export function validateDesignRows(rows, {
  mode = 'actual',
  codingLevels = CODING_WINDOWS.screening.factors,
  bounds = FACTOR_BOUNDS
} = {}) {
  const errors = [];
  const warnings = [];
  const duds = [];
  const outOfRangeCells = [];
  const decodedRows = [];

  const includedFactors = codingLevels.filter(f => f.included !== false);
  const scaleFactors = includedFactors.length > 0 ? includedFactors : codingLevels;
  const includedKeySet = new Set(scaleFactors.map(f => f.key));
  const includedRawEntries = [];

  (rows ?? []).forEach((row, rIdx) => {
    const decoded = {};
    codingLevels.forEach((f, cIdx) => {
      const b = bounds[f.key];
      const letter = f.letter ?? f.key;
      const name = f.name ?? f.key;
      const unit = f.unit ?? '';
      const raw = Array.isArray(row) ? row[cIdx] : row?.[f.key];
      const isMissing = raw === '' || raw === null || raw === undefined
        || (typeof raw === 'string' && raw.trim() === '');
      const num = !isMissing && typeof raw !== 'boolean' ? Number(raw) : NaN;

      if (isMissing || !Number.isFinite(num)) {
        errors.push({
          rowIndex: rIdx,
          colIndex: cIdx,
          key: f.key,
          letter,
          name,
          unit,
          kind: isMissing ? 'missing' : 'non-numeric',
          raw,
          message: isMissing
            ? `Run #${rIdx + 1} · ${letter}: missing value`
            : `Run #${rIdx + 1} · ${letter}: "${raw}" is not numeric`
        });
        decoded[f.key] = NaN;
        return;
      }

      if (includedKeySet.has(f.key)) {
        includedRawEntries.push({ key: f.key, val: num });
      }

      const isCodedCell = mode === 'coded' && f.included !== false;
      const { centre, halfRange } = factorStats(f);
      if (isCodedCell && halfRange <= 0) {
        errors.push({
          rowIndex: rIdx,
          colIndex: cIdx,
          key: f.key,
          letter,
          name,
          unit,
          kind: 'invalid-window',
          raw: num,
          message: `Run #${rIdx + 1} · ${letter}: degenerate coding window (Low must be < High)`
        });
        decoded[f.key] = NaN;
        return;
      }
      const actual = isCodedCell ? centre + num * halfRange : num;
      decoded[f.key] = actual;

      if (!b) return;
      const outLow = actual < b.min - 1e-9;
      const outHigh = actual > b.max + 1e-9;
      if (outLow || outHigh) {
        const entry = {
          rowIndex: rIdx,
          colIndex: cIdx,
          key: f.key,
          letter,
          name,
          unit,
          kind: 'out-of-range',
          raw: num,
          actual,
          min: b.min,
          max: b.max,
          side: outLow ? 'low' : 'high',
          message: isCodedCell
            ? `Run #${rIdx + 1} · ${letter}: coded ${formatCompact(num, 3)} → ${formatCompact(actual, 3)}${unit} outside physical ${b.min}–${b.max}${unit}`
            : `Run #${rIdx + 1} · ${letter}: ${formatCompact(actual, 3)}${unit} outside physical ${b.min}–${b.max}${unit}`
        };
        errors.push(entry);
        outOfRangeCells.push(entry);
      }
    });

    decodedRows.push(decoded);

    if (
      Number.isFinite(decoded.pullBackAngle)
      && Number.isFinite(decoded.stopAngle)
      && Number.isFinite(decoded.pinElevation)
    ) {
      const effStop = effectiveStopAngle(decoded.stopAngle, decoded.pinElevation);
      if (decoded.pullBackAngle <= effStop + 1e-9) {
        const dud = {
          rowIndex: rIdx,
          pullBackAngle: decoded.pullBackAngle,
          effectiveStop: effStop,
          message: `Run #${rIdx + 1}: pull-back ${formatCompact(decoded.pullBackAngle, 2)}° ≤ effective stop ${formatCompact(effStop, 2)}° (0 m dud)`
        };
        duds.push(dud);
        warnings.push({ kind: 'dud', ...dud });
      }
    }
  });

  // Generalized Coded/Actual scale mismatch detection across any active subset.
  let scaleMismatch = null;
  if (includedRawEntries.length > 0) {
    const abVals = includedRawEntries
      .filter(e => e.key === 'pullBackAngle' || e.key === 'stopAngle')
      .map(e => e.val);
    const allVals = includedRawEntries.map(e => e.val);

    if (mode === 'actual') {
      if (abVals.length > 0 && abVals.every(v => Math.abs(v) <= 3.5)) {
        scaleMismatch = {
          current: 'actual',
          suggested: 'coded',
          reason: 'Values in A/B are within [−3.5, +3.5] — this table looks like Coded (−1 / +1) units.'
        };
      } else if (allVals.every(v => Math.abs(v) <= 3.5) && allVals.some(v => v <= 0)) {
        scaleMismatch = {
          current: 'actual',
          suggested: 'coded',
          reason: 'Active factor values include zero/negative numbers within [−3.5, +3.5] — this looks like Coded (−1 / +1) units.'
        };
      }
    } else if (mode === 'coded') {
      if (allVals.some(v => Math.abs(v) > 3.5)) {
        scaleMismatch = {
          current: 'coded',
          suggested: 'actual',
          reason: 'Some active factor values exceed ±3.5 — this table looks like Actual (uncoded) physical units.'
        };
      } else if (
        outOfRangeCells.some(c => includedKeySet.has(c.key))
        && includedRawEntries.every(e => {
          const b = bounds[e.key];
          return e.val >= 1 && b && e.val >= b.min - 1e-9 && e.val <= b.max + 1e-9;
        })
      ) {
        scaleMismatch = {
          current: 'coded',
          suggested: 'actual',
          reason: 'Decoded values exceed physical limits, but raw values fit Actual physical units (all ≥ 1).'
        };
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    duds,
    scaleMismatch,
    outOfRangeCells,
    decodedRows
  };
}
