import './style.css';
import { calculateLaunch, simulateShot, predictSigma, makeRng } from './physics.js';
import { CatapultStudio } from './studio.js';
import { FACTOR_BOUNDS, NOISE_PRESETS, DEFAULT_NOISE_SCALE, clamp } from './constants.js';
import {
  fullFactorial2, fractionalFactorial2, plackettBurman, boxBehnken,
  centralComposite, rotatableAlpha, checkAlphaFeasibility,
  withCentrePoints, randomiseRunOrder, encode
} from './doe/designs.js';
import {
  CODING_WINDOWS,
  FACTOR_KEYS,
  factorStats,
  convertStep1Value,
  autoMapHeaderless,
  inspectTabularText,
  buildConfigsFromTable,
  validateDesignRows
} from './io/tabular.js';
import {
  summarizeByConfig,
  analyzeCollectedShots,
  optimizeMultipleTargets,
  runConfirmationBatch
} from './doe/browser-analysis.js';

const RUN_COLORS = [
  '#ef4444', '#38bdf8', '#10b981', '#f59e0b',
  '#a855f7', '#ec4899', '#14b8a6', '#f97316'
];

/** Beyond this many shots in one batch, only the first live replicate per config is animated. */
const MAX_ANIMATED_SHOTS = 24;
const MAX_RUNS = 256;

let studio;
let configSeq = 0;
let batchSeq = 0;
/** Active step in the 5-step workflow (1..5). */
let activeStep = 1;
/** When true, opening one step automatically collapses the others. */
let autoCollapse = true;
/** Tracks whether Step 3 was explicitly cleared by the user. */
let analysisCleared = false;
/** Every shot recorded since the last Step 2 Clear - this is the export set. */
let collectedShots = [];
/** Metadata for the last loaded standard design, used to show alias structure. */
let loadedDesignMeta = null;
let loadedDesignLabel = null;
/** Snapshot of design metadata for the shots currently collected in Step 2. */
let executedDesignMeta = null;
/** Step 4 multi-target optimisation rows: one entry per table row. */
let optRows = [{ target: 10, result: null }];
/** Step 5 multi-target confirmation rows: one entry per table row. */
let confirmRows = [];
/** Draw source for shot noise; seeded on demand so a class can share a data set. */
let rng = Math.random;
let activeSeed = null;

const cloneCodingWindow = key => (
  (CODING_WINDOWS[key] ?? CODING_WINDOWS.screening).factors.map(f => ({
    ...f,
    type: 'continuous',
    included: true,
    holdValue: factorStats(f).centre
  }))
);
/** Step 1 display mode: 'actual' (uncoded) or 'coded' (-1 / +1). */
let step1Mode = 'actual';
/** Step 1 design source: 'custom' (Mode A) or 'standard' (Mode B). */
let step1Source = 'custom';
/** Selected DOE coding window key ('screening' | 'rsm' | 'ccdReady' | 'full' | 'custom'). */
let codingWindowKey = 'screening';
/** Editable DOE Low (-1) / High (+1) + Include / Hold factor definitions (A-E). */
let codingLevels = cloneCodingWindow('screening');
/** Active Mode B generator state (independent of #design-select.value). */
let activeDesignKey = null;
let activeDesignFactorKeys = [];
let designAlphaMode = 'face';
let designCentrePoints = 0;
/** Pending table shrink target waiting for inline user confirmation. */
let pendingShrinkTarget = null;
/** True while Step 2 batch flights are animating on the shared studio canvas. */
let isBatchAnimating = false;
/** Latest strict a.2 validation result for the Step 1 grid. */
let lastGridValidation = {
  valid: true, errors: [], warnings: [], duds: [],
  scaleMismatch: null, outOfRangeCells: [], decodedRows: []
};
/** Active highlight in the standalone top-level Catapult Studio ('all'|'A'|'B'|'C'|'D'|'E'|'Y'). */
let highlightedItem = 'all';
/** Active Column Mapper state while importing or pasting tabular data. */
let mapperState = null;

function formatCompactNum(val, decimals = 4) {
  if (!Number.isFinite(val)) return '—';
  const f = 10 ** decimals;
  const r = Math.round(val * f) / f;
  return String(Object.is(r, -0) ? 0 : r);
}

function escHtml(value) {
  return String(value).replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[ch]);
}

function fmtP(p) {
  if (!Number.isFinite(p)) return '—';
  if (p < 1e-4) return p.toExponential(1);
  return p.toFixed(4);
}

function cap(s) {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

const VALID_THEMES = ['dark', 'light', 'schneider'];

/** Applies an in-memory color theme without using browser storage. */
function applyTheme(theme) {
  const selected = VALID_THEMES.includes(theme) ? theme : 'dark';
  document.documentElement.dataset.theme = selected;
  document.querySelectorAll('.theme-btn[data-theme-value]').forEach(btn => {
    const active = btn.dataset.themeValue === selected;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  if (studio) studio.draw();
}

document.addEventListener('DOMContentLoaded', () => {
  populateNoiseOptions();
  updateNoiseVisualState();
  syncConfirmNoisePill();

  // Theme switcher (Dark / Light / Schneider — in-memory only, zero browser storage).
  document.querySelectorAll('.theme-btn').forEach(btn => {
    btn.addEventListener('click', () => applyTheme(btn.dataset.themeValue));
  });
  applyTheme('dark');

  // Guide toggle (collapsed by default so the Studio & 5-step bar sit above the fold).
  const guideToggle = document.getElementById('guide-toggle-btn');
  const guideSection = document.getElementById('guide-section');
  guideToggle?.addEventListener('click', () => {
    const isHidden = guideSection.classList.toggle('hidden');
    guideToggle.textContent = isHidden ? 'Show DOE & User Guide' : 'Hide DOE & User Guide';
    guideToggle.setAttribute('aria-expanded', String(!isHidden));
  });

  // Top workflow bar & accordion headers.
  document.querySelectorAll('.step-pill').forEach(pill => {
    pill.addEventListener('click', () => openStep(Number(pill.dataset.step), { scroll: true }));
  });
  document.querySelectorAll('.btn-next-step[data-next]').forEach(btn => {
    btn.addEventListener('click', () => openStep(Number(btn.dataset.next), { scroll: true }));
  });
  document.querySelectorAll('.step-card .step-header').forEach(header => {
    const stepNum = Number(header.closest('.step-card').dataset.step);
    header.addEventListener('click', e => {
      if (e.target.closest('button, input, select, label')) return;
      toggleStepHeader(stepNum);
    });
    header.addEventListener('keydown', e => {
      if (e.target !== header) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleStepHeader(stepNum);
      }
    });
  });

  document.getElementById('auto-collapse-input')?.addEventListener('change', e => {
    autoCollapse = Boolean(e.target.checked);
    if (autoCollapse) {
      document.querySelectorAll('.step-card').forEach(card => {
        const isCurrent = Number(card.dataset.step) === activeStep;
        card.classList.toggle('collapsed', !isCurrent);
      });
      syncStepControls();
    }
  });
  document.getElementById('expand-all-btn')?.addEventListener('click', expandAllSteps);
  document.getElementById('collapse-all-btn')?.addEventListener('click', collapseAllSteps);
  document.getElementById('clean-slate-btn')?.addEventListener('click', cleanSlate);

  // Per-step Expand/Collapse buttons.
  for (let n = 1; n <= 5; n++) {
    document.getElementById(`toggle-step-${n}-btn`)?.addEventListener('click', e => {
      e.stopPropagation();
      toggleStepHeader(n);
    });
  }

  // Per-step Clear buttons (clear data/results only, never remove the step).
  document.getElementById('clear-step-1-btn')?.addEventListener('click', e => { e.stopPropagation(); clearStep1(); });
  document.getElementById('clear-step-2-btn')?.addEventListener('click', e => { e.stopPropagation(); clearStep2(); });
  document.getElementById('clear-step-3-btn')?.addEventListener('click', e => { e.stopPropagation(); clearStep3(); });
  document.getElementById('clear-step-4-btn')?.addEventListener('click', e => { e.stopPropagation(); clearStep4(); });
  document.getElementById('clear-step-5-btn')?.addEventListener('click', e => { e.stopPropagation(); clearStep5(); });

  // Standalone top-level Catapult Studio controls.
  document.getElementById('toggle-studio-btn')?.addEventListener('click', () => toggleStudioPanel());
  document.getElementById('studio-exit-batch-btn')?.addEventListener('click', () => studio?.clearBatch());
  document.querySelectorAll('.hl-pill[data-hl-btn]').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.hlBtn;
      setHighlightedItem(id, { animate: id !== 'all' });
    });
  });
  document.getElementById('hl-prev-btn')?.addEventListener('click', () => stepHighlight(-1, { animate: true }));
  document.getElementById('hl-next-btn')?.addEventListener('click', () => stepHighlight(1, { animate: true }));
  document.getElementById('studio-tour-btn')?.addEventListener('click', () => {
    if (!studio?.tourActive) ensureStudioVisible();
    studio?.toggleTour();
  });
  document.getElementById('studio-slowmo-btn')?.addEventListener('click', () => {
    if (!studio) return;
    syncSlowMoButton(studio.setSlowMo(!studio.slowMo));
  });
  document.getElementById('studio-fire-btn')?.addEventListener('click', () => {
    ensureStudioVisible();
    studio?.fireTestShot({ stochastic: true });
  });
  document.getElementById('studio-add-row-btn')?.addEventListener('click', addStudioSettingsToDesign);

  // Step 1: Design (mode toggle, Include/Hold + DOE levels, Source A/B, grid, Column Mapper).
  document.getElementById('mode-actual-btn')?.addEventListener('click', () => setStep1Mode('actual'));
  document.getElementById('mode-coded-btn')?.addEventListener('click', () => setStep1Mode('coded'));
  document.getElementById('toggle-levels-btn')?.addEventListener('click', toggleLevelsPanel);
  document.getElementById('coding-window-select')?.addEventListener('change', e => {
    if (e.target.value === 'custom') codingWindowKey = 'custom';
    else setCodingWindow(e.target.value);
  });
  document.getElementById('coding-levels-tbody')?.addEventListener('input', handleLevelInputChange);
  document.getElementById('coding-levels-tbody')?.addEventListener('change', handleLevelControlChange);
  document.getElementById('coding-levels-tbody')?.addEventListener('click', e => {
    const animBtn = e.target.closest('.btn-anim-factor');
    if (animBtn?.dataset.factorLetter) {
      ensureStudioVisible({ scroll: true });
      setHighlightedItem(animBtn.dataset.factorLetter, { animate: true });
    }
  });
  document.getElementById('coding-levels-tbody')?.addEventListener('mouseover', e => {
    const tr = e.target.closest('tr[data-factor-letter]');
    if (tr && !studio?.tourActive && !studio?.activeAnimKind && !studio?.hasBatch()) {
      setHighlightedItem(tr.dataset.factorLetter, { animate: false });
    }
  });
  document.getElementById('coding-levels-tbody')?.addEventListener('focusin', e => {
    const tr = e.target.closest('tr[data-factor-letter]');
    if (tr && !studio?.tourActive && !studio?.activeAnimKind && !studio?.hasBatch()) {
      setHighlightedItem(tr.dataset.factorLetter, { animate: false });
    }
  });

  // Design Source switcher: (A) Custom DOE vs (B) Standard DOE Generator.
  document.getElementById('source-custom-btn')?.addEventListener('click', () => setStep1Source('custom'));
  document.getElementById('source-standard-btn')?.addEventListener('click', () => setStep1Source('standard'));

  document.getElementById('add-row-btn').addEventListener('click', () => {
    clearActiveDesign();
    clearPendingShrink();
    addConfigRow();
    validateStep1Grid();
    updateStepSummaries();
  });
  // Resize strictly on change or Enter (never on input, so typing "15" won't truncate at "1").
  document.getElementById('run-count-input')?.addEventListener('change', e => {
    setRunCount(e.target.value);
  });
  document.getElementById('run-count-input')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      setRunCount(e.target.value);
    }
  });
  document.getElementById('shrink-confirm-bar')?.addEventListener('click', e => {
    if (e.target.closest('[data-shrink-confirm]')) {
      if (pendingShrinkTarget !== null) {
        applyRunCountResize(pendingShrinkTarget);
      }
      clearPendingShrink();
    } else if (e.target.closest('[data-shrink-cancel]')) {
      clearPendingShrink();
      syncRunCountInput();
    }
  });
  document.getElementById('design-validation-bar')?.addEventListener('click', e => {
    if (e.target.closest('[data-action="clamp-all"]')) {
      clampOutOfRangeCells();
    } else if (e.target.closest('[data-action="switch-scale"]')) {
      const next = e.target.closest('[data-action="switch-scale"]').dataset.targetScale;
      if (next === 'actual' || next === 'coded') setStep1Mode(next);
    }
  });
  document.getElementById('import-csv-btn')?.addEventListener('click', () => {
    document.getElementById('import-csv-input')?.click();
  });
  document.getElementById('import-csv-input')?.addEventListener('change', handleCsvFileImport);
  document.getElementById('paste-table-btn')?.addEventListener('click', () => {
    const panel = document.getElementById('import-mapper-panel');
    if (!panel) return;
    if (!panel.classList.contains('hidden')) {
      closeImportMapper();
      return;
    }
    setStep1Source('custom', { keepTable: true });
    panel.classList.remove('hidden');
    document.getElementById('paste-textarea')?.focus();
    if (document.getElementById('paste-textarea')?.value.trim()) {
      refreshMapperFromText(document.getElementById('paste-textarea').value, 'pasted table');
    }
  });
  document.getElementById('mapper-close-btn')?.addEventListener('click', closeImportMapper);
  document.getElementById('mapper-cancel-btn')?.addEventListener('click', closeImportMapper);
  document.getElementById('paste-textarea')?.addEventListener('input', e => {
    refreshMapperFromText(e.target.value, 'pasted table');
  });
  document.getElementById('mapper-scale-actual')?.addEventListener('click', () => setMapperScale('actual'));
  document.getElementById('mapper-scale-coded')?.addEventListener('click', () => setMapperScale('coded'));
  document.getElementById('mapper-window-select')?.addEventListener('change', e => {
    if (!mapperState) return;
    mapperState.windowKey = e.target.value;
    mapperState.allowClamp = false;
    renderImportMapper();
  });
  document.getElementById('mapper-header-check')?.addEventListener('change', e => {
    if (!mapperState) return;
    mapperState.hasHeader = Boolean(e.target.checked);
    mapperState.allowClamp = false;
    if (!mapperState.manualMappingEdited) {
      applyDefaultMapperColumns(mapperState);
    }
    renderImportMapper();
  });
  document.getElementById('mapper-autoinclude-check')?.addEventListener('change', e => {
    if (!mapperState) return;
    mapperState.autoIncludeMapped = Boolean(e.target.checked);
    renderImportMapper();
  });
  document.getElementById('mapper-collapse-check')?.addEventListener('change', e => {
    if (!mapperState) return;
    mapperState.collapseReplicates = Boolean(e.target.checked);
    renderImportMapper();
  });
  document.getElementById('mapper-validation-bar')?.addEventListener('click', e => {
    if (!mapperState) return;
    if (e.target.closest('[data-mapper-action="clamp"]')) {
      mapperState.allowClamp = true;
      renderImportMapper();
    } else if (e.target.closest('[data-mapper-action="unclamp"]')) {
      mapperState.allowClamp = false;
      renderImportMapper();
    } else if (e.target.closest('[data-mapper-action="switch-scale"]')) {
      const next = e.target.closest('[data-mapper-action="switch-scale"]').dataset.targetScale;
      if (next === 'actual' || next === 'coded') setMapperScale(next);
    }
  });
  document.getElementById('mapper-preview-table')?.addEventListener('change', handleMapperRoleChange);
  document.getElementById('mapper-replace-btn')?.addEventListener('click', () => commitImportMapper('replace'));
  document.getElementById('mapper-append-btn')?.addEventListener('click', () => commitImportMapper('append'));

  const designSelect = document.getElementById('design-select');
  let designSelectKeyNav = false;
  designSelect?.addEventListener('keydown', e => {
    if (['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageDown', 'PageUp'].includes(e.key)) {
      designSelectKeyNav = true;
    } else if (e.key === 'Enter') {
      designSelectKeyNav = false;
      if (designSelect.value) selectStandardDesign(designSelect.value);
    }
  });
  designSelect?.addEventListener('pointerdown', () => { designSelectKeyNav = false; });
  designSelect?.addEventListener('blur', () => { designSelectKeyNav = false; });
  designSelect?.addEventListener('change', e => {
    if (!designSelectKeyNav && e.target.value) selectStandardDesign(e.target.value);
  });
  document.getElementById('design-cp-input')?.addEventListener('change', e => {
    const val = clamp(Number.parseInt(e.target.value, 10) || 0, 0, 6);
    e.target.value = String(val);
    designCentrePoints = val;
    if (activeDesignKey) generateActiveDesign();
  });
  document.getElementById('design-alpha-select')?.addEventListener('change', e => {
    designAlphaMode = e.target.value || 'face';
    if (activeDesignKey === 'ccd') generateActiveDesign();
  });
  document.getElementById('ccd-headroom-banner')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-ccd-action]');
    if (!btn) return;
    const action = btn.dataset.ccdAction;
    if (action === 'window-ccdReady') {
      setCodingWindow('ccdReady', { preserveIncluded: true, regenerate: true });
    } else if (action === 'face' || action === 'max-feasible' || action === 'inscribed') {
      designAlphaMode = action;
      if (activeDesignKey === 'ccd') generateActiveDesign();
    }
  });
  document.getElementById('design-window-hint')?.addEventListener('click', e => {
    if (e.target.closest('[data-window-hint="rsm"]')) {
      setCodingWindow('rsm', { preserveIncluded: true, regenerate: true });
    }
  });
  document.getElementById('randomise-rows-btn')?.addEventListener('click', randomiseConfigTable);
  document.getElementById('config-tbody').addEventListener('click', e => {
    if (e.target.closest('.btn-delete-row')) {
      e.target.closest('tr').remove();
      clearActiveDesign();
      clearPendingShrink();
      renumberConfigRows();
      showPreview();
      validateStep1Grid();
      updateStepSummaries();
    }
  });
  document.getElementById('config-tbody').addEventListener('input', e => {
    const inp = e.target.closest('input.grid-input');
    if (inp) {
      delete inp.dataset.exactValue;
      delete inp.dataset.displayValue;
    }
    clearActiveDesign();
    updateCellTooltips();
    showPreview();
    validateStep1Grid();
    updateStepSummaries();
  });
  document.getElementById('config-tbody').addEventListener('focusin', e => {
    const inp = e.target.closest('input.grid-input');
    if (!inp) return;
    if (!studio || studio.tourActive || studio.activeAnimKind || studio.hasBatch()) return;
    if (inp.dataset.factorLetter) setHighlightedItem(inp.dataset.factorLetter, { animate: false });
    const tr = inp.closest('tr');
    if (tr) {
      const vals = readRowInputs(tr);
      if (vals.every(Number.isFinite)) {
        const actual = Object.fromEntries(codingLevels.map((f, i) => {
          if (step1Mode === 'coded' && f.included !== false) {
            return [f.key, convertStep1Value(vals[i], f, 'coded', 'actual', { clampActual: true })];
          }
          return [f.key, clamp(vals[i], FACTOR_BOUNDS[f.key].min, FACTOR_BOUNDS[f.key].max)];
        }));
        studio.setSettings(actual, { source: 'grid' });
      }
    }
  });
  document.getElementById('config-tbody').addEventListener('keydown', handleGridKeydown);
  document.addEventListener('paste', handleGlobalStep1Paste);

  // Step 2: Execute.
  document.getElementById('launch-btn').addEventListener('click', runBatch);
  document.getElementById('export-csv-btn')?.addEventListener('click', exportResultsToCSV);
  document.getElementById('copy-results-btn')?.addEventListener('click', copyResultsToClipboard);
  document.getElementById('copy-summary-btn')?.addEventListener('click', copySummaryToClipboard);
  document.getElementById('noise-slider')?.addEventListener('input', e => {
    setNoiseScale(Number(e.target.value), { source: 'slider' });
  });
  document.getElementById('noise-scale-input')?.addEventListener('input', e => {
    const val = Number(e.target.value);
    if (e.target.value !== '' && Number.isFinite(val) && val >= 0 && val <= 5) {
      setNoiseScale(val, { source: 'input' });
    }
  });
  document.getElementById('noise-scale-input')?.addEventListener('change', e => {
    setNoiseScale(e.target.value === '' ? DEFAULT_NOISE_SCALE : Number(e.target.value), { source: 'change' });
  });
  document.getElementById('noise-select')?.addEventListener('change', e => {
    if (e.target.value !== 'custom') setNoiseScale(Number(e.target.value), { source: 'select' });
  });
  document.getElementById('target-input')?.addEventListener('input', () => {
    studio?.setTarget(selectedTarget());
    if (studio?.hasBatch()) refreshStudioTelemetry();
    refreshSummary();
  });
  document.getElementById('tab-raw-btn')?.addEventListener('click', () => setResultsTab('raw'));
  document.getElementById('tab-summary-btn')?.addEventListener('click', () => setResultsTab('summary'));

  // Step 3: Analyse.
  document.getElementById('analysis-response-select')?.addEventListener('change', () => {
    analysisCleared = false;
    refreshAnalysis();
    updateStepSummaries();
  });
  document.getElementById('analysis-model-select')?.addEventListener('change', () => {
    analysisCleared = false;
    refreshAnalysis();
    updateStepSummaries();
  });
  document.getElementById('run-analysis-btn')?.addEventListener('click', () => {
    analysisCleared = false;
    refreshAnalysis();
    updateStepSummaries();
  });

  // Step 4: Multi-target Optimise.
  document.getElementById('opt-add-target-btn')?.addEventListener('click', addOptTargetsFromInput);
  document.getElementById('opt-add-target-input')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addOptTargetsFromInput();
    }
  });
  document.getElementById('opt-strategy-select')?.addEventListener('change', () => {
    if (optRows.some(r => r.result)) runMultiTargetOptimiser();
  });
  document.getElementById('opt-run-all-btn')?.addEventListener('click', runMultiTargetOptimiser);
  document.getElementById('opt-send-confirm-btn')?.addEventListener('click', sendOptimisedToConfirm);
  document.getElementById('opt-tbody')?.addEventListener('input', handleOptTableInput);
  document.getElementById('opt-tbody')?.addEventListener('click', handleOptTableClick);

  // Step 5: Multi-target Confirm.
  document.getElementById('confirm-add-row-btn')?.addEventListener('click', addManualConfirmRow);
  document.getElementById('confirm-run-btn')?.addEventListener('click', runConfirmationsUI);
  document.getElementById('confirm-copy-btn')?.addEventListener('click', copyConfirmationsToClipboard);
  document.getElementById('confirm-export-btn')?.addEventListener('click', exportConfirmationsToCSV);
  document.getElementById('confirm-tbody')?.addEventListener('input', handleConfirmTableInput);
  document.getElementById('confirm-tbody')?.addEventListener('click', handleConfirmTableClick);

  // Keep the unified top-level Catapult Studio crisp through resizes without discarding the last batch.
  window.addEventListener('resize', () => {
    if (!document.getElementById('studio-section')?.classList.contains('collapsed')) {
      studio?.syncBackingStore();
    }
  });

  // Initialize standalone top-level Catapult Studio + Step 1 editable DOE levels.
  renderCodingLevelsTable();
  updateConfigTableHeaders();
  studio = new CatapultStudio('studio-canvas', {
    getCodingLevels: () => codingLevels,
    getNoiseScale: () => selectedNoiseScale(),
    onHighlightChange: id => syncHighlightUI(id),
    onSettingsChange: (s, info) => renderStudioTelemetry(s, info),
    onTourStateChange: running => syncTourButton(running),
    onBatchStateChange: active => {
      document.getElementById('studio-exit-batch-btn')?.classList.toggle('hidden', !active);
      refreshStudioTelemetry();
      updateCallout();
    }
  });
  studio.setTarget(selectedTarget());
  setHighlightedItem('all', { animate: false });

  // Three starting configurations spanning the factor space.
  addConfigRow({ pullBackAngle: 180, stopAngle: 100, bungeePosition: 3, armHole: 3, pinElevation: 2 });
  addConfigRow({ pullBackAngle: 150, stopAngle: 110, bungeePosition: 2, armHole: 2, pinElevation: 1 });
  addConfigRow({ pullBackAngle: 120, stopAngle: 95, bungeePosition: 1, armHole: 1, pinElevation: 3 });
  setNoiseScale(DEFAULT_NOISE_SCALE);
  syncStep1SourceUI();
  renderDesignCatalog();
  syncRunCountInput();
  validateStep1Grid();
  renderOptTable();
  renderConfirmTable();
  updateResultsCount();
  updateStepSummaries();
  openStep(1, { scroll: false });
  studio?.scheduleWelcomeShot(480);
});

/* ----------------------------------------------------- 5-step workflow nav */

function toggleStudioPanel(forceOpen = null) {
  const section = document.getElementById('studio-section');
  const btn = document.getElementById('toggle-studio-btn');
  if (!section) return;
  const shouldCollapse = forceOpen === null ? !section.classList.contains('collapsed') : !forceOpen;
  section.classList.toggle('collapsed', shouldCollapse);
  if (btn) {
    btn.textContent = shouldCollapse ? 'Expand' : 'Collapse';
    btn.setAttribute('aria-expanded', String(!shouldCollapse));
  }
  if (shouldCollapse) {
    if (studio && !studio.hasBatch()) studio.cancelAnimations();
  } else {
    studio?.syncBackingStore();
  }
}

function ensureStudioVisible({ scroll = false } = {}) {
  const section = document.getElementById('studio-section');
  if (!section) return;
  if (section.classList.contains('collapsed')) {
    toggleStudioPanel(true);
  }
  if (scroll) {
    const rect = section.getBoundingClientRect();
    if (rect.bottom < 120 || rect.top < -80) {
      section.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }
}

function syncStepControls() {
  document.querySelectorAll('.step-card').forEach(card => {
    const n = Number(card.dataset.step);
    const isOpen = !card.classList.contains('collapsed');
    card.querySelector('.step-header')?.setAttribute('aria-expanded', String(isOpen));
    const btn = document.getElementById(`toggle-step-${n}-btn`);
    if (btn) {
      btn.textContent = isOpen ? 'Collapse' : 'Expand';
      btn.setAttribute('aria-expanded', String(isOpen));
    }
  });
}

function toggleStepHeader(stepNum) {
  const card = document.getElementById(`step-${stepNum}`);
  if (!card) return;
  const isCollapsed = card.classList.contains('collapsed');

  if (!isCollapsed) {
    card.classList.add('collapsed');
    card.classList.remove('active');
    document.querySelector(`.step-pill[data-step="${stepNum}"]`)?.classList.remove('active');
    syncStepControls();
    return;
  }

  openStep(stepNum, { scroll: true });
}

function expandAllSteps() {
  autoCollapse = false;
  const autoBox = document.getElementById('auto-collapse-input');
  if (autoBox) autoBox.checked = false;

  document.querySelectorAll('.step-card').forEach(card => {
    card.classList.remove('collapsed');
  });
  syncStepControls();

  if (!analysisCleared) refreshAnalysis();
  setStatus('Expanded all 5 steps (Auto-collapse paused).', 'info');
}

function collapseAllSteps() {
  document.querySelectorAll('.step-card').forEach(card => {
    card.classList.add('collapsed');
    card.classList.remove('active');
  });
  document.querySelectorAll('.step-pill').forEach(pill => {
    pill.classList.remove('active');
  });
  syncStepControls();
  setStatus('Collapsed all 5 steps.', 'info');
}

function openStep(stepNum, { scroll = true } = {}) {
  activeStep = stepNum;

  document.querySelectorAll('.step-card').forEach(card => {
    const n = Number(card.dataset.step);
    const shouldOpen = n === stepNum || (!autoCollapse && !card.classList.contains('collapsed'));
    card.classList.toggle('collapsed', !shouldOpen);
    card.classList.toggle('active', n === stepNum);
  });
  syncStepControls();

  document.querySelectorAll('.step-pill').forEach(pill => {
    pill.classList.toggle('active', Number(pill.dataset.step) === stepNum);
  });

  if (stepNum === 3 && !analysisCleared) {
    refreshAnalysis();
  }

  if (scroll) {
    const targetCard = document.getElementById(`step-${stepNum}`);
    targetCard?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

function setPillDone(stepNum, done) {
  document.querySelector(`.step-pill[data-step="${stepNum}"]`)?.classList.toggle('done', Boolean(done));
}

function updateStepSummaries() {
  // Step 1: Design
  const rowCount = document.querySelectorAll('#config-tbody tr').length;
  const s1 = document.getElementById('step-1-summary');
  if (s1) {
    const modeTag = step1Mode === 'coded' ? ' · Coded' : '';
    if (rowCount === 0) s1.textContent = 'Empty';
    else if (loadedDesignLabel) s1.textContent = `${loadedDesignLabel} · ${rowCount} runs${modeTag}`;
    else s1.textContent = `${rowCount} config${rowCount === 1 ? '' : 's'}${modeTag}`;
  }
  setPillDone(1, rowCount > 0);

  // Step 2: Execute
  const s2 = document.getElementById('step-2-summary');
  if (s2) {
    if (collectedShots.length === 0) s2.textContent = 'Not run yet';
    else {
      const cfgCount = summarizeByConfig(collectedShots).length;
      const seedBit = activeSeed !== null ? ` · Seed ${activeSeed}` : '';
      s2.textContent = `${collectedShots.length} shots · ${cfgCount} configs${seedBit}`;
    }
  }
  setPillDone(2, collectedShots.length > 0);

  // Step 3: Analyse (live summary even while collapsed — helps Lab 6 loops)
  const s3 = document.getElementById('step-3-summary');
  let step3Done = false;
  if (s3) {
    if (analysisCleared) {
      s3.textContent = 'Cleared';
    } else if (collectedShots.length < 2) {
      s3.textContent = 'Waiting for data';
    } else {
      const response = document.getElementById('analysis-response-select')?.value || 'mean';
      const order = document.getElementById('analysis-model-select')?.value || 'auto';
      const r = analyzeCollectedShots(collectedShots, { order, response, designMeta: executedDesignMeta });
      if (!r.ok) {
        s3.textContent = r.reason;
      } else {
        step3Done = true;
        if (r.saturated) {
          const curv = r.curvature ? ` · Curv p=${fmtP(r.curvature.pValue)}` : '';
          s3.textContent = `Saturated · Lenth PSE ${r.lenth ? r.lenth.pse.toFixed(2) : '—'}${curv}`;
        } else {
          const lof = r.lackOfFit ? ` · LoF p=${fmtP(r.lackOfFit.pValue)}` : '';
          const curv = r.curvature ? ` · Curv p=${fmtP(r.curvature.pValue)}` : '';
          s3.textContent = `${cap(r.order)} · R² ${r.rSquared.toFixed(4)}${lof}${curv}`;
        }
      }
    }
  }
  setPillDone(3, step3Done);

  // Step 4: Optimise
  const s4 = document.getElementById('step-4-summary');
  const optimised = optRows.filter(r => r.result?.ok);
  if (s4) {
    if (optimised.length === 0) s4.textContent = 'No targets optimised';
    else {
      const targetsText = optimised.map(r => Number(r.target).toFixed(1).replace(/\.0$/, '')).join(', ');
      s4.textContent = `${optimised.length}/${optRows.length} optimised (${targetsText} m)`;
    }
  }
  setPillDone(4, optimised.length > 0);

  // Step 5: Confirm
  const s5 = document.getElementById('step-5-summary');
  const confirmed = confirmRows.filter(r => r.confirmation);
  if (s5) {
    if (confirmed.length === 0) {
      s5.textContent = confirmRows.length ? `${confirmRows.length} queued` : 'Not confirmed yet';
    } else {
      const shotsTotal = confirmed.reduce((sum, r) => sum + r.confirmation.n, 0);
      s5.textContent = `${confirmed.length} target${confirmed.length === 1 ? '' : 's'} confirmed · ${shotsTotal} shots`;
    }
  }
  setPillDone(5, confirmed.length > 0);
}

/* ------------------------------------------------------- per-step clear & reset */

function cancelIfAnimating() {
  studio?.cancelAnimations();
}

function clearStep1() {
  document.getElementById('config-tbody').innerHTML = '';
  const ds = document.getElementById('design-select');
  if (ds) ds.value = '';
  closeImportMapper();
  clearPendingShrink();
  configSeq = 0;
  clearActiveDesign();
  syncRunCountInput();
  showPreview();
  validateStep1Grid();
  updateStepSummaries();
  setStatus('Step 1 design table cleared.', 'info');
}

function clearStep2() {
  cancelIfAnimating();
  document.getElementById('results-tbody').innerHTML = '';
  document.getElementById('summary-tbody').innerHTML = '';
  collectedShots = [];
  executedDesignMeta = null;
  batchSeq = 0;
  studio?.clearBatch();
  analysisCleared = false;
  updateResultsCount();
  refreshSummary();
  refreshAnalysis();
  updateStepSummaries();
  setStatus('Step 2 execution results cleared.', 'info');
}

function clearStep3() {
  analysisCleared = true;
  const resp = document.getElementById('analysis-response-select');
  const model = document.getElementById('analysis-model-select');
  if (resp) resp.value = 'mean';
  if (model) model.value = 'auto';

  const msgEl = document.getElementById('analysis-message');
  if (msgEl) {
    msgEl.textContent = 'Step 3 analysis cleared. Click Run Analysis to re-fit from Step 2 results.';
    msgEl.className = 'analysis-message';
  }
  document.getElementById('analysis-diagnostics')?.classList.add('hidden');
  document.getElementById('analysis-pareto')?.classList.add('hidden');
  document.getElementById('analysis-table-wrap')?.classList.add('hidden');
  document.getElementById('analysis-notes')?.classList.add('hidden');
  updateStepSummaries();
  setStatus('Step 3 analysis cleared.', 'info');
}

function clearStep4() {
  optRows = [{ target: selectedTarget() ?? 10, result: null }];
  const addInput = document.getElementById('opt-add-target-input');
  if (addInput) addInput.value = '';
  const msgEl = document.getElementById('opt-message');
  if (msgEl) {
    msgEl.textContent = 'Add one or more target distances (one row per target), then click Optimise All Targets.';
    msgEl.className = 'analysis-message';
  }
  renderOptTable();
  updateStepSummaries();
  setStatus('Step 4 optimisation results cleared.', 'info');
}

function clearStep5() {
  confirmRows = [];
  const banner = document.getElementById('confirm-summary-banner');
  if (banner) {
    banner.textContent = '';
    banner.classList.add('hidden');
  }
  renderConfirmTable();
  updateStepSummaries();
  setStatus('Step 5 confirmation results cleared.', 'info');
}

function cleanSlate() {
  cancelIfAnimating();
  isBatchAnimating = false;

  // Standalone Catapult Studio
  toggleStudioPanel(true);

  // Step 1
  document.getElementById('config-tbody').innerHTML = '';
  const ds = document.getElementById('design-select');
  if (ds) ds.value = '';
  closeImportMapper();
  clearPendingShrink();
  step1Mode = 'actual';
  step1Source = 'custom';
  designAlphaMode = 'face';
  designCentrePoints = 0;
  const cpInput = document.getElementById('design-cp-input');
  if (cpInput) cpInput.value = '0';
  syncModeButtons();
  syncStep1SourceUI();
  codingWindowKey = 'screening';
  codingLevels = cloneCodingWindow('screening');
  const panel = document.getElementById('levels-panel');
  const toggleBtn = document.getElementById('toggle-levels-btn');
  if (panel) panel.classList.remove('hidden');
  if (toggleBtn) {
    toggleBtn.textContent = '📐 Hide DOE Levels';
    toggleBtn.setAttribute('aria-expanded', 'true');
  }
  renderCodingLevelsTable();
  updateConfigTableHeaders();
  renderDesignCatalog();
  studio?.setTarget(null);
  studio?.reset();
  if (studio) studio.setSlowMo(false);
  syncSlowMoButton(false);
  setHighlightedItem('all', { animate: false });
  configSeq = 0;
  clearActiveDesign();
  syncRunCountInput();
  validateStep1Grid();

  // Step 2
  const rep = document.getElementById('replicates-input');
  const seed = document.getElementById('seed-input');
  const target = document.getElementById('target-input');
  const skip = document.getElementById('skip-anim-input');
  if (rep) rep.value = '1';
  if (seed) seed.value = '';
  if (target) target.value = '';
  if (skip) skip.checked = false;
  setNoiseScale(DEFAULT_NOISE_SCALE);
  setResultsTab('raw');
  document.getElementById('results-tbody').innerHTML = '';
  document.getElementById('summary-tbody').innerHTML = '';
  collectedShots = [];
  executedDesignMeta = null;
  batchSeq = 0;
  activeSeed = null;
  rng = Math.random;

  // Step 3
  analysisCleared = false;
  const resp = document.getElementById('analysis-response-select');
  const model = document.getElementById('analysis-model-select');
  if (resp) resp.value = 'mean';
  if (model) model.value = 'auto';

  // Step 4
  optRows = [{ target: 10, result: null }];
  const strat = document.getElementById('opt-strategy-select');
  const addOpt = document.getElementById('opt-add-target-input');
  const optMsg = document.getElementById('opt-message');
  if (strat) strat.value = 'robust';
  if (addOpt) addOpt.value = '';
  if (optMsg) {
    optMsg.textContent = 'Add one or more target distances (one row per target), then click Optimise All Targets.';
    optMsg.className = 'analysis-message';
  }
  renderOptTable();

  // Step 5
  confirmRows = [];
  const cRep = document.getElementById('confirm-replicates-input');
  const cSeed = document.getElementById('confirm-seed-input');
  const cBanner = document.getElementById('confirm-summary-banner');
  if (cRep) cRep.value = '30';
  if (cSeed) cSeed.value = '';
  if (cBanner) {
    cBanner.textContent = '';
    cBanner.classList.add('hidden');
  }
  renderConfirmTable();

  // Restore Auto-collapse, collapse 2–5, open Step 1, refresh displays.
  autoCollapse = true;
  const autoBox = document.getElementById('auto-collapse-input');
  if (autoBox) autoBox.checked = true;
  document.querySelectorAll('.step-card').forEach(card => {
    const isOne = Number(card.dataset.step) === 1;
    card.classList.toggle('collapsed', !isOne);
    card.classList.toggle('active', isOne);
  });
  openStep(1, { scroll: false });
  syncStepControls();
  updateResultsCount();
  refreshSummary();
  refreshAnalysis();
  showPreview();
  updateStepSummaries();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  setStatus('Clean slate — all 5 steps reset. Ready at Step 1.', 'info');
}

/* ----------------------------------------------------------- noise & target */

function formatNoiseScale(val) {
  return String(Math.round(val * 1000) / 1000);
}

function populateNoiseOptions() {
  const select = document.getElementById('noise-select');
  if (!select) return;

  for (const preset of NOISE_PRESETS) {
    const option = document.createElement('option');
    option.value = String(preset.value);
    option.textContent = `${preset.value}x - ${preset.label.replace(/ \(default\)$/, '')}`;
    option.title = preset.note;
    if (preset.value === DEFAULT_NOISE_SCALE) option.selected = true;
    select.appendChild(option);
  }
}

function setNoiseScale(rawValue, { source = 'api' } = {}) {
  const parsed = Number(rawValue);
  const clamped = Number.isFinite(parsed) ? clamp(parsed, 0, 5) : DEFAULT_NOISE_SCALE;
  const val = Math.round(clamped * 1000) / 1000;

  const numInput = document.getElementById('noise-scale-input');
  if (numInput && source !== 'input') {
    numInput.value = formatNoiseScale(val);
  }

  const slider = document.getElementById('noise-slider');
  if (slider) {
    slider.value = String(Math.min(1, val));
  }

  const select = document.getElementById('noise-select');
  if (select) {
    select.querySelector('option[value="custom"]')?.remove();
    const matched = NOISE_PRESETS.find(p => Math.abs(p.value - val) < 1e-6);
    if (matched) {
      select.value = String(matched.value);
    } else {
      const custom = document.createElement('option');
      custom.value = 'custom';
      custom.textContent = `Custom (${formatNoiseScale(val)}x)`;
      select.appendChild(custom);
      select.value = 'custom';
    }
  }

  updateNoiseVisualState();
  syncConfirmNoisePill();
  studio?.syncToCodingWindow({ resetToCentre: false });
}

function selectedNoiseScale() {
  const numInput = document.getElementById('noise-scale-input');
  if (numInput && numInput.value !== '') {
    const raw = Number(numInput.value);
    if (Number.isFinite(raw)) return Math.round(clamp(raw, 0, 5) * 1000) / 1000;
  }
  const raw = Number(document.getElementById('noise-select')?.value);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_NOISE_SCALE;
}

function updateNoiseVisualState() {
  const scale = selectedNoiseScale();
  const targets = [
    document.getElementById('noise-select'),
    document.getElementById('noise-scale-input')
  ].filter(Boolean);
  for (const el of targets) {
    el.classList.remove('noise-elevated', 'noise-off');
    if (scale === 0) el.classList.add('noise-off');
    else if (scale !== DEFAULT_NOISE_SCALE) el.classList.add('noise-elevated');
  }
}

function syncConfirmNoisePill() {
  const pill = document.getElementById('confirm-noise-pill');
  if (pill) pill.textContent = `Random Effects: ${formatNoiseScale(selectedNoiseScale())}x`;
}

function selectedTarget() {
  const raw = document.getElementById('target-input')?.value.trim();
  if (!raw) return null;
  const val = Number(raw);
  return Number.isFinite(val) && val > 0 ? val : null;
}

/* -------------------------------------------------------------- status bar */

function setStatus(message, tone = 'info') {
  const el = document.getElementById('status-bar');
  if (!el) return;
  el.textContent = message;
  el.className = `status-bar global-status status-${tone}`;
  el.hidden = !message;
}

/* ------------------------------------------------------- animation & arena */

function showPreview() {
  if (studio?.hasBatch()) {
    cancelIfAnimating();
    studio.clearBatch();
  }
}

/* ----------------------------------- Step 1: X/Y diagram, levels & grid */

const FACTOR_HEADER_IDS = {
  pullBackAngle: 'th-pull',
  stopAngle: 'th-stop',
  bungeePosition: 'th-bungee',
  armHole: 'th-arm',
  pinElevation: 'th-pin'
};

const FACTOR_DESCRIPTIONS = {
  A: 'Arm loading angle. Higher pull-back stretches the band further and stores more elastic energy.',
  B: 'Mechanical arm stop angle. Controls the initial launch trajectory angle (lofted vs. flat).',
  C: 'Rubber band stiffness setting (88 to 200 N/m). Primary driver of both energy and variation.',
  D: 'Cup placement along the arm (0.6 to 1.0 m from pivot). Trades radius against rotational inertia.',
  E: 'Raises the stop pin by +1.5° per unit, shifting the effective release angle slightly higher.'
};

const MAPPER_ROLE_OPTIONS = [
  ['ignore', 'Ignore'],
  ['pullBackAngle', 'A · Pull-back'],
  ['stopAngle', 'B · Stop Angle'],
  ['bungeePosition', 'C · Bungee'],
  ['armHole', 'D · Arm Hole'],
  ['pinElevation', 'E · Pin Elev'],
  ['repCol', 'Replicate / Shot'],
  ['orderCol', 'Run / StdOrder'],
  ['batchCol', 'Batch']
];

function syncModeButtons() {
  const actualBtn = document.getElementById('mode-actual-btn');
  const codedBtn = document.getElementById('mode-coded-btn');
  if (actualBtn) {
    actualBtn.classList.toggle('active', step1Mode === 'actual');
    actualBtn.setAttribute('aria-pressed', String(step1Mode === 'actual'));
  }
  if (codedBtn) {
    codedBtn.classList.toggle('active', step1Mode === 'coded');
    codedBtn.setAttribute('aria-pressed', String(step1Mode === 'coded'));
  }
}

function toggleLevelsPanel() {
  const panel = document.getElementById('levels-panel');
  const btn = document.getElementById('toggle-levels-btn');
  if (!panel) return;
  const hidden = panel.classList.toggle('hidden');
  if (btn) {
    btn.textContent = hidden ? '📐 Show DOE Levels' : '📐 Hide DOE Levels';
    btn.setAttribute('aria-expanded', String(!hidden));
  }
}

function updateConfigTableHeaders() {
  for (const f of codingLevels) {
    const th = document.getElementById(FACTOR_HEADER_IDS[f.key]);
    if (!th) continue;
    const b = FACTOR_BOUNDS[f.key];
    const u = f.unit;
    const isHeld = f.included === false;
    th.classList.toggle('col-held', isHeld);
    if (isHeld) {
      th.innerHTML = `${f.letter} &middot; ${escHtml(f.name)}<br><small>Held: ${formatCompactNum(f.holdValue, 3)}${u}</small>`;
    } else if (step1Mode === 'coded') {
      th.innerHTML = `${f.letter} &middot; ${escHtml(f.name)}<br><small>&minus;1: ${formatCompactNum(f.low, 2)}${u} &middot; +1: ${formatCompactNum(f.high, 2)}${u}</small>`;
    } else {
      th.innerHTML = `${f.letter} &middot; ${escHtml(f.name)}<br><small>${b.min}${u} &ndash; ${b.max}${u}</small>`;
    }
  }
}

function setCellNumericValue(inp, numVal, decimals = 4) {
  if (!inp) return;
  const disp = numVal === null || !Number.isFinite(numVal) ? '' : formatCompactNum(numVal, decimals);
  inp.value = disp;
  if (disp !== '') {
    inp.dataset.exactValue = String(numVal);
    inp.dataset.displayValue = disp;
  } else {
    delete inp.dataset.exactValue;
    delete inp.dataset.displayValue;
  }
}

function readCellString(inp) {
  if (!inp) return '';
  if (inp.dataset.exactValue !== undefined && inp.value === inp.dataset.displayValue) {
    return inp.dataset.exactValue;
  }
  return inp.value;
}

function readRowInputs(tr) {
  const values = [];
  for (const key of FACTOR_KEYS) {
    const inp = tr.querySelector(INPUT_SELECTORS[key]);
    const raw = readCellString(inp).trim();
    values.push(raw === '' ? NaN : Number(raw));
  }
  return values;
}

function readRawRowStrings(tr) {
  return FACTOR_KEYS.map(key => readCellString(tr.querySelector(INPUT_SELECTORS[key])));
}

function updateCellTooltips() {
  const rows = document.querySelectorAll('#config-tbody tr');
  for (const tr of rows) {
    const raw = readRowInputs(tr);
    codingLevels.forEach((f, idx) => {
      const inp = tr.querySelector(INPUT_SELECTORS[f.key]);
      if (!inp) return;
      if (f.included === false) {
        inp.title = `Held constant at ${formatCompactNum(f.holdValue, 3)}${f.unit}`;
        return;
      }
      if (!Number.isFinite(raw[idx])) {
        inp.title = '';
        return;
      }
      if (step1Mode === 'coded') {
        const actual = convertStep1Value(raw[idx], f, 'coded', 'actual', { clampActual: false });
        inp.title = `Actual: ${formatCompactNum(actual, 3)}${f.unit}`;
      } else {
        const coded = convertStep1Value(raw[idx], f, 'actual', 'coded');
        inp.title = `Coded: ${formatCompactNum(coded, 3)}`;
      }
    });
  }
}

function setStep1Mode(nextMode) {
  if (nextMode !== 'actual' && nextMode !== 'coded') return;
  if (nextMode === step1Mode) return;

  const rows = [...document.querySelectorAll('#config-tbody tr')];
  const convertedRows = [];

  for (const tr of rows) {
    const vals = readRowInputs(tr);
    const nextRow = codingLevels.map((f, i) => {
      if (f.included === false) {
        return Number.isFinite(f.holdValue) ? f.holdValue : vals[i];
      }
      // Uses factorStats-backed helper (fixes prior f.centre/f.halfRange NaN bug) and never silently clamps.
      return convertStep1Value(vals[i], f, step1Mode, nextMode, { clampActual: false });
    });
    convertedRows.push(nextRow);
  }

  step1Mode = nextMode;
  syncModeButtons();

  rows.forEach((tr, rIdx) => {
    const nextVals = convertedRows[rIdx];
    codingLevels.forEach((f, cIdx) => {
      const inp = tr.querySelector(INPUT_SELECTORS[f.key]);
      if (!inp) return;
      setCellNumericValue(inp, nextVals[cIdx], 4);
    });
  });

  updateConfigTableHeaders();
  updateCellTooltips();
  validateStep1Grid();
  updateStepSummaries();
  showPreview();
  setStatus(
    nextMode === 'coded'
      ? `Switched Step 1 to Coded (−1 / +1) mode using ${codingWindowKey === 'custom' ? 'Custom' : (CODING_WINDOWS[codingWindowKey]?.label ?? 'current')} DOE levels.`
      : 'Switched Step 1 to Actual (Uncoded) physical units.',
    'info'
  );
}

function setCodingWindow(key, { preserveIncluded = true, preserveHold = true, regenerate = true } = {}) {
  if (!CODING_WINDOWS[key]) return;
  const prevByKey = Object.fromEntries(codingLevels.map(f => [f.key, f]));
  codingWindowKey = key;
  codingLevels = cloneCodingWindow(key).map(f => {
    const prev = prevByKey[f.key];
    const included = preserveIncluded && prev ? prev.included !== false : true;
    const holdValue = preserveHold && prev && !included && Number.isFinite(prev.holdValue)
      ? prev.holdValue
      : f.holdValue;
    return { ...f, included, holdValue };
  });

  const sel = document.getElementById('coding-window-select');
  if (sel) sel.value = key;
  renderCodingLevelsTable();
  syncHeldCellsInGrid();
  updateConfigTableHeaders();
  renderDesignCatalog();

  if (regenerate && step1Source === 'standard' && activeDesignKey) {
    generateActiveDesign({ quiet: false });
  } else {
    renderCcdControlsAndBanner();
    validateStep1Grid();
  }

  studio?.syncToCodingWindow({ resetToCentre: true });
  updateCallout();
  updateCellTooltips();
  showPreview();
  updateStepSummaries();
}

function syncHeldCellsInGrid() {
  const rows = document.querySelectorAll('#config-tbody tr');
  for (const tr of rows) {
    codingLevels.forEach(f => {
      const inp = tr.querySelector(INPUT_SELECTORS[f.key]);
      if (!inp) return;
      const td = inp.closest('td');
      const isHeld = f.included === false;
      inp.disabled = isHeld;
      inp.classList.toggle('grid-input-held', isHeld);
      td?.classList.toggle('grid-cell-held', isHeld);
      if (isHeld) {
        setCellNumericValue(inp, f.holdValue, 4);
      }
    });
  }
}

function renderCodingLevelsTable() {
  const tbody = document.getElementById('coding-levels-tbody');
  const sel = document.getElementById('coding-window-select');
  if (sel) sel.value = codingWindowKey;
  if (!tbody) return;

  tbody.innerHTML = codingLevels.map(f => {
    const b = FACTOR_BOUNDS[f.key];
    const span = b.max - b.min;
    const isIncluded = f.included !== false;
    const { centre } = factorStats(f);
    const lowPct = clamp(((f.low - b.min) / span) * 100, 0, 100);
    const widthPct = Math.max(2, clamp(((f.high - f.low) / span) * 100, 0, 100 - lowPct));
    const centrePct = clamp(((centre - b.min) / span) * 100, 0, 100);
    const cls = [
      highlightedItem === f.letter ? 'is-highlighted' : '',
      !isIncluded ? 'is-excluded' : ''
    ].filter(Boolean).join(' ');

    const barCell = isIncluded
      ? `<div class="range-track" title="Physical ${b.min}–${b.max}${f.unit} | DOE ${formatCompactNum(f.low, 2)}–${formatCompactNum(f.high, 2)}${f.unit}">
           <div class="range-doe-fill" style="left:${lowPct.toFixed(1)}%;width:${widthPct.toFixed(1)}%"></div>
           <div class="range-doe-centre" style="left:${centrePct.toFixed(1)}%"></div>
         </div>`
      : `<span class="held-track-label">Held constant</span>`;

    const midCell = isIncluded
      ? `${formatCompactNum(centre, 3)}${f.unit}`
      : `<input type="number" class="level-input hold-input" data-factor-key="${f.key}" min="${b.min}" max="${b.max}" step="${b.step}" value="${formatCompactNum(f.holdValue, 3)}" aria-label="${f.name} hold value" title="Constant physical value used while ${f.letter} is excluded from the DOE">`;

    return `
      <tr data-factor-letter="${f.letter}" data-factor-key="${f.key}"${cls ? ` class="${cls}"` : ''}>
        <td class="level-inc-cell">
          <input type="checkbox" class="include-factor-check" data-factor-key="${f.key}"${isIncluded ? ' checked' : ''} aria-label="Include ${f.letter} ${f.name} in DOE">
        </td>
        <td class="level-factor-cell">${f.letter} &middot; ${escHtml(f.name)}</td>
        <td class="level-phys-cell">${b.min}&ndash;${b.max}${f.unit}</td>
        <td class="level-bar-cell">${barCell}</td>
        <td><input type="number" class="level-input" data-factor-key="${f.key}" data-bound="low" min="${b.min}" max="${b.max}" step="${b.step}" value="${formatCompactNum(f.low, 3)}" aria-label="${f.name} low (-1) level"${isIncluded ? '' : ' disabled'}></td>
        <td class="level-centre-cell">${midCell}</td>
        <td><input type="number" class="level-input" data-factor-key="${f.key}" data-bound="high" min="${b.min}" max="${b.max}" step="${b.step}" value="${formatCompactNum(f.high, 3)}" aria-label="${f.name} high (+1) level"${isIncluded ? '' : ' disabled'}></td>
        <td class="level-anim-cell"><button class="btn-anim-factor" type="button" data-factor-letter="${f.letter}" title="Animate ${f.letter} · ${escHtml(f.name)} from −1 to +1 on the catapult">&#9654;</button></td>
      </tr>
    `;
  }).join('');
}

function handleLevelControlChange(e) {
  const cb = e.target.closest('input.include-factor-check');
  if (!cb) return;
  const key = cb.dataset.factorKey;
  const f = codingLevels.find(item => item.key === key);
  if (!f) return;

  const nextIncluded = Boolean(cb.checked);
  if (!nextIncluded && codingLevels.filter(item => item.included !== false).length <= 1) {
    cb.checked = true;
    setStatus('Keep at least 1 factor included in the DOE.', 'warning');
    return;
  }

  f.included = nextIncluded;
  if (!nextIncluded) {
    const b = FACTOR_BOUNDS[key];
    f.holdValue = clamp(Number.isFinite(f.holdValue) ? f.holdValue : factorStats(f).centre, b.min, b.max);
  }

  clearActiveDesign();
  renderCodingLevelsTable();

  // Convert cells cleanly when re-including a factor while in Coded mode.
  const rows = document.querySelectorAll('#config-tbody tr');
  for (const tr of rows) {
    const inp = tr.querySelector(INPUT_SELECTORS[key]);
    if (!inp) continue;
    const td = inp.closest('td');
    inp.disabled = !nextIncluded;
    inp.classList.toggle('grid-input-held', !nextIncluded);
    td?.classList.toggle('grid-cell-held', !nextIncluded);
    if (!nextIncluded) {
      setCellNumericValue(inp, f.holdValue, 4);
    } else if (step1Mode === 'coded') {
      const coded = convertStep1Value(f.holdValue, f, 'actual', 'coded');
      setCellNumericValue(inp, coded === null ? 0 : coded, 4);
    }
  }

  updateConfigTableHeaders();
  updateCellTooltips();
  renderDesignCatalog();
  renderCcdControlsAndBanner();
  studio?.syncToCodingWindow({ resetToCentre: false });
  updateCallout();
  validateStep1Grid();
  updateStepSummaries();
  setStatus(
    nextIncluded
      ? `Included ${f.letter} · ${f.name} in the DOE.`
      : `Excluded ${f.letter} · ${f.name} — held constant at ${formatCompactNum(f.holdValue, 3)}${f.unit}.`,
    'info'
  );
}

function handleLevelInputChange(e) {
  const holdInp = e.target.closest('input.hold-input');
  if (holdInp) {
    const key = holdInp.dataset.factorKey;
    const f = codingLevels.find(item => item.key === key);
    if (!f) return;
    const b = FACTOR_BOUNDS[key];
    const val = Number(holdInp.value);
    const valid = holdInp.value !== '' && Number.isFinite(val) && val >= b.min && val <= b.max;
    holdInp.classList.toggle('level-input-error', !valid);
    if (!valid) return;

    f.holdValue = val;
    syncHeldCellsInGrid();
    updateConfigTableHeaders();
    renderDesignCatalog();
    studio?.syncToCodingWindow({ resetToCentre: false });
    updateCallout();
    updateCellTooltips();
    validateStep1Grid();
    showPreview();
    return;
  }

  const inp = e.target.closest('input.level-input');
  if (!inp) return;
  const key = inp.dataset.factorKey;
  const tr = inp.closest('tr');
  const f = codingLevels.find(item => item.key === key);
  if (!f || !tr || f.included === false) return;

  const b = FACTOR_BOUNDS[key];
  const lowInp = tr.querySelector('input[data-bound="low"]');
  const highInp = tr.querySelector('input[data-bound="high"]');
  const lowVal = Number(lowInp?.value);
  const highVal = Number(highInp?.value);

  const valid = Number.isFinite(lowVal) && Number.isFinite(highVal)
    && lowVal >= b.min && highVal <= b.max && lowVal < highVal;

  if (!valid) {
    lowInp?.classList.toggle('level-input-error', !Number.isFinite(lowVal) || lowVal < b.min || lowVal >= highVal);
    highInp?.classList.toggle('level-input-error', !Number.isFinite(highVal) || highVal > b.max || lowVal >= highVal);
    return;
  }

  lowInp?.classList.remove('level-input-error');
  highInp?.classList.remove('level-input-error');

  f.low = lowVal;
  f.high = highVal;
  codingWindowKey = 'custom';
  const sel = document.getElementById('coding-window-select');
  if (sel) sel.value = 'custom';

  const span = b.max - b.min;
  const { centre } = factorStats(f);
  const lowPct = clamp(((f.low - b.min) / span) * 100, 0, 100);
  const widthPct = Math.max(2, clamp(((f.high - f.low) / span) * 100, 0, 100 - lowPct));
  const centrePct = clamp(((centre - b.min) / span) * 100, 0, 100);

  const fill = tr.querySelector('.range-doe-fill');
  const tick = tr.querySelector('.range-doe-centre');
  const cCell = tr.querySelector('.level-centre-cell');
  if (fill) {
    fill.style.left = `${lowPct.toFixed(1)}%`;
    fill.style.width = `${widthPct.toFixed(1)}%`;
  }
  if (tick) tick.style.left = `${centrePct.toFixed(1)}%`;
  if (cCell) cCell.textContent = `${formatCompactNum(centre, 3)}${f.unit}`;

  updateConfigTableHeaders();
  if (step1Source === 'standard' && activeDesignKey) {
    generateActiveDesign({ quiet: true });
  } else {
    renderCcdControlsAndBanner();
    validateStep1Grid();
  }
  studio?.syncToCodingWindow({ resetToCentre: false });
  updateCallout();
  updateCellTooltips();
  showPreview();
}

const HIGHLIGHT_SEQUENCE = ['all', 'A', 'B', 'C', 'D', 'E', 'Y'];

function stepHighlight(delta, { animate = false } = {}) {
  const idx = HIGHLIGHT_SEQUENCE.indexOf(highlightedItem);
  const nextIdx = ((idx < 0 ? 0 : idx) + delta + HIGHLIGHT_SEQUENCE.length) % HIGHLIGHT_SEQUENCE.length;
  const nextId = HIGHLIGHT_SEQUENCE[nextIdx];
  setHighlightedItem(nextId, { animate: animate && nextId !== 'all' });
}

function syncTourButton(running) {
  const btn = document.getElementById('studio-tour-btn');
  if (!btn) return;
  btn.textContent = running ? '■ Stop Tour' : '▶ Demo Tour';
  btn.classList.toggle('primary', running);
  btn.classList.toggle('secondary', !running);
}

function syncSlowMoButton(enabled) {
  const btn = document.getElementById('studio-slowmo-btn');
  if (!btn) return;
  btn.textContent = enabled ? '🐢 Slow-Mo: 0.5×' : '🐢 Slow-Mo';
  btn.classList.toggle('slowmo-active', Boolean(enabled));
  btn.setAttribute('aria-pressed', String(Boolean(enabled)));
}

let lastStudioTelemetry = null;

function renderStudioTelemetry(s, info = {}) {
  lastStudioTelemetry = s ? { s, info } : lastStudioTelemetry;
  refreshStudioTelemetry();
}

function refreshStudioTelemetry() {
  const el = document.getElementById('studio-telemetry');
  if (!el) return;
  const batch = studio?.getBatchSummary();
  if (batch) {
    const targetChip = batch.targetM !== null
      ? `<span class="tel-chip">Target <strong>${formatCompactNum(batch.targetM, 1)} m</strong></span>`
      : '';
    const dudChip = batch.dudCount > 0
      ? `<span class="tel-chip tel-dud">${batch.dudCount} dud${batch.dudCount === 1 ? '' : 's'} (0 m)</span>`
      : '';
    el.innerHTML = `
      <span class="tel-chip">Batch <strong>${batch.configCount} config${batch.configCount === 1 ? '' : 's'} &middot; ${batch.allCount} shot${batch.allCount === 1 ? '' : 's'}</strong></span>
      <span class="tel-chip tel-y">Mean <strong>${batch.meanDist.toFixed(2)} m</strong></span>
      <span class="tel-chip">Range <strong>${batch.minDist.toFixed(1)}&ndash;${batch.maxDist.toFixed(1)} m</strong></span>
      ${targetChip}
      ${dudChip}
      <span class="tel-tip">Showing ${batch.shownCount} trajectory line${batch.shownCount === 1 ? '' : 's'} &middot; Click canvas or &times; Exit Batch View for interactive mode</span>
    `;
    return;
  }

  if (!lastStudioTelemetry?.s) return;
  const { s, info = {} } = lastStudioTelemetry;
  const { launch, sigma, noiseScale = DEFAULT_NOISE_SCALE } = info;
  const yChip = launch?.valid
    ? `<span class="tel-chip tel-y">Ŷ <strong>${launch.distance.toFixed(2)} m</strong> &middot; &sigma; &plusmn;<strong>${sigma.toFixed(2)} m</strong></span>`
    : `<span class="tel-chip tel-dud">No launch: ${escHtml(launch?.reason || 'pull-back ≤ stop + pin')}</span>`;

  el.innerHTML = `
    <span class="tel-chip">A <strong>${formatCompactNum(s.pullBackAngle, 1)}&deg;</strong></span>
    <span class="tel-chip">B <strong>${formatCompactNum(s.stopAngle, 1)}&deg;</strong></span>
    <span class="tel-chip">C <strong>${formatCompactNum(s.bungeePosition, 2)}</strong></span>
    <span class="tel-chip">D <strong>${formatCompactNum(s.armHole, 2)}</strong></span>
    <span class="tel-chip">E <strong>${formatCompactNum(s.pinElevation, 2)}</strong></span>
    ${yChip}
    <span class="tel-tip">Drag handles A&ndash;E on canvas &middot; Double-click arm to fire &middot; Noise ${formatNoiseScale(noiseScale)}x</span>
  `;
}

function addStudioSettingsToDesign() {
  if (!studio) return;
  const s = studio.getSettings();
  clearActiveDesign();
  clearPendingShrink();
  addConfigRow({
    pullBackAngle: Number(formatCompactNum(s.pullBackAngle, 2)),
    stopAngle: Number(formatCompactNum(s.stopAngle, 2)),
    bungeePosition: Number(formatCompactNum(s.bungeePosition, 2)),
    armHole: Number(formatCompactNum(s.armHole, 2)),
    pinElevation: Number(formatCompactNum(s.pinElevation, 2))
  });
  showPreview();
  validateStep1Grid();
  updateStepSummaries();
  setStatus(
    `Added studio settings (A=${formatCompactNum(s.pullBackAngle, 1)}°, B=${formatCompactNum(s.stopAngle, 1)}°, C=${formatCompactNum(s.bungeePosition, 2)}, D=${formatCompactNum(s.armHole, 2)}, E=${formatCompactNum(s.pinElevation, 2)}) to Step 1 design table.`,
    'success'
  );
}

function syncHighlightUI(id) {
  highlightedItem = id || 'all';
  document.querySelectorAll('.hl-pill[data-hl-btn]').forEach(btn => {
    const isActive = btn.dataset.hlBtn === highlightedItem;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', String(isActive));
  });
  document.querySelectorAll('#coding-levels-tbody tr[data-factor-letter]').forEach(tr => {
    tr.classList.toggle('is-highlighted', tr.dataset.factorLetter === highlightedItem);
  });
  updateCallout();
}

function updateCallout() {
  const el = document.getElementById('factor-callout');
  if (!el) return;
  if (studio?.hasBatch()) {
    el.innerHTML = '<strong>DOE Batch View (Step 2 Execute):</strong> Showing trajectories from your latest run on the shared studio tape. Click <strong>&times; Exit Batch View</strong>, click the canvas, or click any factor pill A&ndash;E to return to interactive studio mode.';
    return;
  }
  if (highlightedItem === 'all') {
    el.innerHTML = '<strong>All factors (X) &rarr; Y:</strong> Click any factor pill A&ndash;E (or <strong>&#9654;</strong> below) to fire live <strong>&minus;1 vs +1 comparison shots</strong>, click <strong>&#128034; Slow-Mo</strong> to inspect release mechanics at 0.5&times;, click <strong>&#9654; Demo Tour</strong>, or drag any handle directly on the catapult.';
    return;
  }
  if (highlightedItem === 'Y') {
    el.innerHTML = '<strong>Y &middot; Distance from Pivot (m) &amp; Variation (&sigma;):</strong> Distance is measured from 0 m at the pivot to landing on the yellow tape (zoomed in the 10&times; loupe). The translucent bell curve shows predicted <em>&plusmn;2&sigma;</em>; the 5-shot burst reveals emergent scatter from replicates.';
    return;
  }
  const f = codingLevels.find(item => item.letter === highlightedItem);
  if (!f) return;
  const b = FACTOR_BOUNDS[f.key];
  if (f.included === false) {
    el.innerHTML = `<strong>${f.letter} &middot; ${escHtml(f.name)} (Held constant):</strong> Excluded from DOE, held at <strong>${formatCompactNum(f.holdValue, 3)}${f.unit}</strong> (Physical ${b.min}&ndash;${b.max}${f.unit}). ${FACTOR_DESCRIPTIONS[f.letter]}`;
    return;
  }
  const { centre } = factorStats(f);
  el.innerHTML = `<strong>${f.letter} &middot; ${escHtml(f.name)}:</strong> Physical ${b.min}&ndash;${b.max}${f.unit} &nbsp;|&nbsp; DOE &minus;1 = <strong>${formatCompactNum(f.low, 3)}${f.unit}</strong>, 0 = <strong>${formatCompactNum(centre, 3)}${f.unit}</strong>, +1 = <strong>${formatCompactNum(f.high, 3)}${f.unit}</strong>. ${FACTOR_DESCRIPTIONS[f.letter]}`;
}

function setHighlightedItem(id, { animate = false } = {}) {
  const next = id || 'all';
  syncHighlightUI(next);
  studio?.setHighlighted(next, { animate });
}

function syncRunCountInput() {
  const input = document.getElementById('run-count-input');
  if (!input) return;
  const count = document.querySelectorAll('#config-tbody tr').length;
  input.value = String(Math.max(1, count));
}

function renumberConfigRows() {
  const rows = document.querySelectorAll('#config-tbody tr');
  rows.forEach((tr, index) => {
    tr.dataset.id = index + 1;
    const badge = tr.querySelector('.row-num-badge');
    if (badge) badge.textContent = `#${index + 1}`;
  });
  configSeq = rows.length;
  syncRunCountInput();
}

function clearPendingShrink() {
  pendingShrinkTarget = null;
  const bar = document.getElementById('shrink-confirm-bar');
  if (bar) {
    bar.innerHTML = '';
    bar.classList.add('hidden');
  }
}

function applyRunCountResize(target, { wasClamped = false } = {}) {
  const tbody = document.getElementById('config-tbody');
  if (!tbody) return;
  const current = tbody.querySelectorAll('tr').length;

  if (target > current) {
    for (let i = 0; i < target - current; i++) addConfigRow();
  } else if (target < current) {
    for (let i = 0; i < current - target; i++) {
      tbody.lastElementChild?.remove();
    }
    renumberConfigRows();
  } else {
    syncRunCountInput();
  }

  if (target !== current) {
    clearActiveDesign();
  }
  showPreview();
  validateStep1Grid();
  updateStepSummaries();
  setStatus(
    `Set design table to ${target} run${target === 1 ? '' : 's'}${wasClamped ? ` (clamped to 1–${MAX_RUNS})` : ''}.`,
    'info'
  );
}

function setRunCount(rawValue) {
  const trimmed = String(rawValue ?? '').trim();
  if (!/^\d+$/.test(trimmed)) {
    clearPendingShrink();
    syncRunCountInput();
    setStatus(`Runs must be a whole number between 1 and ${MAX_RUNS}.`, 'error');
    return;
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    clearPendingShrink();
    syncRunCountInput();
    setStatus(`Runs must be a whole number between 1 and ${MAX_RUNS}.`, 'error');
    return;
  }

  const target = clamp(parsed, 1, MAX_RUNS);
  const wasClamped = target !== parsed;
  const tbody = document.getElementById('config-tbody');
  if (!tbody) return;
  const current = tbody.querySelectorAll('tr').length;

  if (target < current) {
    const dropCount = current - target;
    pendingShrinkTarget = target;
    const bar = document.getElementById('shrink-confirm-bar');
    if (bar) {
      bar.innerHTML = `
        <span class="banner-text">Remove the last <strong>${dropCount}</strong> run${dropCount === 1 ? '' : 's'} (shrinking table from ${current} to ${target} row${target === 1 ? '' : 's'})?</span>
        <span class="banner-actions">
          <button class="btn delete btn-sm" type="button" data-shrink-confirm>Confirm Shrink</button>
          <button class="btn outline btn-sm" type="button" data-shrink-cancel>Cancel</button>
        </span>
      `;
      bar.classList.remove('hidden');
    }
    return;
  }

  clearPendingShrink();
  applyRunCountResize(target, { wasClamped });
}

function defaultSettingsObject() {
  const obj = {};
  for (const f of codingLevels) {
    obj[f.key] = f.included === false && Number.isFinite(f.holdValue)
      ? f.holdValue
      : FACTOR_BOUNDS[f.key].default;
  }
  return obj;
}

function addConfigRow(settingsOrPull, stop, bungee, arm, pin) {
  configSeq++;
  const tr = document.createElement('tr');
  tr.dataset.id = configSeq;

  const base = defaultSettingsObject();
  const actualObj = (settingsOrPull && typeof settingsOrPull === 'object')
    ? { ...base, ...settingsOrPull }
    : settingsOrPull === undefined
      ? base
      : {
          pullBackAngle: settingsOrPull,
          stopAngle: stop ?? base.stopAngle,
          bungeePosition: bungee ?? base.bungeePosition,
          armHole: arm ?? base.armHole,
          pinElevation: pin ?? base.pinElevation
        };

  // Excluded factors always hold their configured physical holdValue.
  for (const f of codingLevels) {
    if (f.included === false && Number.isFinite(f.holdValue)) {
      actualObj[f.key] = f.holdValue;
    }
  }

  const colClasses = ['inp-pull', 'inp-stop', 'inp-bungee', 'inp-arm', 'inp-pin'];
  const cell = (idx, f, cls) => {
    const isHeld = f.included === false;
    return `<td class="grid-cell${isHeld ? ' grid-cell-held' : ''}"><input type="text" inputmode="decimal" value="" class="grid-input ${cls}${isHeld ? ' grid-input-held' : ''}" data-col="${idx}" data-factor-letter="${f.letter}" aria-label="${f.letter} ${f.name}"${isHeld ? ' disabled' : ''}></td>`;
  };

  tr.innerHTML = `
    <td class="grid-row-num"><span class="row-num-badge">#${configSeq}</span></td>
    ${codingLevels.map((f, idx) => cell(idx, f, colClasses[idx])).join('')}
    <td class="grid-action"><button class="btn-row-del btn-delete-row" type="button" title="Remove run" aria-label="Remove run">&times;</button></td>
  `;

  codingLevels.forEach(f => {
    const inp = tr.querySelector(INPUT_SELECTORS[f.key]);
    if (!inp) return;
    const isHeld = f.included === false;
    const rawVal = !isHeld && step1Mode === 'coded'
      ? convertStep1Value(actualObj[f.key], f, 'actual', 'coded')
      : actualObj[f.key];
    setCellNumericValue(inp, rawVal, 4);
  });

  document.getElementById('config-tbody').appendChild(tr);
  renumberConfigRows();
  updateCellTooltips();
}

function handleGridKeydown(e) {
  const inp = e.target.closest('input.grid-input');
  if (!inp) return;
  const tr = inp.closest('tr');
  const tbody = tr?.parentElement;
  if (!tr || !tbody) return;
  const col = Number(inp.dataset.col);
  const rows = [...tbody.querySelectorAll('tr')];
  const rIdx = rows.indexOf(tr);
  const maxCol = codingLevels.length - 1;

  const focusCell = (rowIdx, colIdx) => {
    const target = rows[rowIdx]?.querySelector(`input.grid-input[data-col="${colIdx}"]:not(:disabled)`);
    if (target) {
      e.preventDefault();
      target.focus();
      target.select();
      return true;
    }
    return false;
  };

  const focusHorizontal = dir => {
    for (let c = col + dir; c >= 0 && c <= maxCol; c += dir) {
      if (focusCell(rIdx, c)) return;
    }
  };

  if (e.key === 'ArrowDown' || e.key === 'Enter') {
    focusCell(rIdx + 1, col);
  } else if (e.key === 'ArrowUp') {
    focusCell(rIdx - 1, col);
  } else if (e.key === 'ArrowLeft' && inp.selectionStart === 0 && inp.selectionEnd === 0 && col > 0) {
    focusHorizontal(-1);
  } else if (e.key === 'ArrowRight' && inp.selectionStart === inp.value.length && inp.selectionEnd === inp.value.length && col < maxCol) {
    focusHorizontal(1);
  }
}

/* --------------------------------- Design Source (A Custom / B Standard DOE) */

function getIncludedFactors() {
  return codingLevels.filter(f => f.included !== false);
}

function getDesignCatalogFor(k) {
  if (k === 2) {
    return [
      {
        key: 'full', optionLabel: 'Full factorial — 2^2 (4 + CP runs)', shortLabel: 'Full 2^2',
        defaultCp: 0, meta: () => ({ type: 'full', k: 2 }),
        build: cp => withCentrePoints(fullFactorial2(2), cp)
      },
      {
        key: 'ccd', optionLabel: 'Response surface — CCD 2F (8 + CP runs)', shortLabel: 'CCD 2F',
        defaultCp: 3, isCcd: true, meta: () => ({ type: 'ccd', k: 2 }),
        build: (cp, alphaArg) => centralComposite(2, { alpha: alphaArg, centrePoints: cp })
      }
    ];
  }
  if (k === 3) {
    return [
      {
        key: 'full', optionLabel: 'Full factorial — 2^3 (8 + CP runs)', shortLabel: 'Full 2^3',
        defaultCp: 0, meta: () => ({ type: 'full', k: 3 }),
        build: cp => withCentrePoints(fullFactorial2(3), cp)
      },
      {
        key: 'bbd', optionLabel: 'Response surface — Box-Behnken 3F (12 + CP runs)', shortLabel: 'Box-Behnken 3F',
        defaultCp: 3, meta: () => ({ type: 'bbd', k: 3 }),
        build: cp => boxBehnken(3, cp)
      },
      {
        key: 'ccd', optionLabel: 'Response surface — CCD 3F (14 + CP runs)', shortLabel: 'CCD 3F',
        defaultCp: 3, isCcd: true, meta: () => ({ type: 'ccd', k: 3 }),
        build: (cp, alphaArg) => centralComposite(3, { alpha: alphaArg, centrePoints: cp })
      }
    ];
  }
  if (k === 4) {
    return [
      {
        key: 'frac-iv', optionLabel: 'Screening — 2^(4-1) res IV, D=ABC (8 + CP runs)', shortLabel: '2^(4-1) res IV',
        defaultCp: 0, meta: () => ({ type: 'fractional', k: 4, generators: ['D=ABC'] }),
        build: cp => withCentrePoints(fractionalFactorial2(4, ['D=ABC']), cp)
      },
      {
        key: 'full', optionLabel: 'Full factorial — 2^4 (16 + CP runs)', shortLabel: 'Full 2^4',
        defaultCp: 0, meta: () => ({ type: 'full', k: 4 }),
        build: cp => withCentrePoints(fullFactorial2(4), cp)
      },
      {
        key: 'bbd', optionLabel: 'Response surface — Box-Behnken 4F (24 + CP runs)', shortLabel: 'Box-Behnken 4F',
        defaultCp: 3, meta: () => ({ type: 'bbd', k: 4 }),
        build: cp => boxBehnken(4, cp)
      },
      {
        key: 'ccd', optionLabel: 'Response surface — CCD 4F (24 + CP runs)', shortLabel: 'CCD 4F',
        defaultCp: 3, isCcd: true, meta: () => ({ type: 'ccd', k: 4 }),
        build: (cp, alphaArg) => centralComposite(4, { alpha: alphaArg, centrePoints: cp })
      }
    ];
  }
  if (k === 5) {
    return [
      {
        key: 'frac-iii', optionLabel: 'Screening — 2^(5-2) res III (8 + CP runs)', shortLabel: '2^(5-2) res III',
        defaultCp: 0, meta: () => ({ type: 'fractional', k: 5, generators: ['D=AB', 'E=AC'] }),
        build: cp => withCentrePoints(fractionalFactorial2(5, ['D=AB', 'E=AC']), cp)
      },
      {
        key: 'pb-12', optionLabel: 'Screening — Plackett-Burman (12 + CP runs)', shortLabel: 'Plackett-Burman 12',
        defaultCp: 0, meta: () => ({ type: 'pb', k: 5, runs: 12 }),
        build: cp => withCentrePoints(plackettBurman(5, 12), cp)
      },
      {
        key: 'frac-v', optionLabel: 'De-alias — 2^(5-1) res V (16 + CP runs)', shortLabel: '2^(5-1) res V',
        defaultCp: 0, meta: () => ({ type: 'fractional', k: 5, generators: ['E=ABCD'] }),
        build: cp => withCentrePoints(fractionalFactorial2(5, ['E=ABCD']), cp)
      },
      {
        key: 'full', optionLabel: 'Full factorial — 2^5 (32 + CP runs)', shortLabel: 'Full 2^5',
        defaultCp: 0, meta: () => ({ type: 'full', k: 5 }),
        build: cp => withCentrePoints(fullFactorial2(5), cp)
      },
      {
        key: 'bbd', optionLabel: 'Response surface — Box-Behnken 5F (40 + CP runs)', shortLabel: 'Box-Behnken 5F',
        defaultCp: 6, meta: () => ({ type: 'bbd', k: 5 }),
        build: cp => boxBehnken(5, cp)
      },
      {
        key: 'ccd', optionLabel: 'Response surface — CCD 5F half-fraction, E=ABCD (26 + CP runs)', shortLabel: 'CCD 5F (half-frac)',
        defaultCp: 3, isCcd: true, halfFraction: true, meta: () => ({ type: 'ccd', k: 5, halfFraction: true }),
        build: (cp, alphaArg) => centralComposite(5, { alpha: alphaArg, centrePoints: cp, halfFraction: true })
      }
    ];
  }
  return [];
}

function clearActiveDesign() {
  activeDesignKey = null;
  activeDesignFactorKeys = [];
  loadedDesignMeta = null;
  loadedDesignLabel = null;
  renderActiveDesignPill();
  renderCcdControlsAndBanner();
  renderDesignWindowHint();
}

function renderActiveDesignPill() {
  const pill = document.getElementById('active-design-pill');
  if (!pill) return;
  const rowCount = document.querySelectorAll('#config-tbody tr').length;
  if (loadedDesignLabel && rowCount > 0) {
    pill.textContent = `Loaded: ${loadedDesignLabel} · ${rowCount} runs`;
    pill.classList.remove('hidden');
  } else {
    pill.textContent = '';
    pill.classList.add('hidden');
  }
}

function setStep1Source(nextSource, { keepTable = true } = {}) {
  if (nextSource !== 'custom' && nextSource !== 'standard') return;
  step1Source = nextSource;
  if (nextSource === 'custom') {
    activeDesignKey = null;
    activeDesignFactorKeys = [];
    if (!keepTable) {
      document.getElementById('config-tbody').innerHTML = '';
      configSeq = 0;
      clearActiveDesign();
    }
  }
  syncStep1SourceUI();
  renderDesignCatalog();
  renderCcdControlsAndBanner();
  renderDesignWindowHint();
  renderActiveDesignPill();
  validateStep1Grid();
  updateStepSummaries();
}

function syncStep1SourceUI() {
  const customBtn = document.getElementById('source-custom-btn');
  const stdBtn = document.getElementById('source-standard-btn');
  const modeAToolbar = document.getElementById('mode-a-toolbar');
  const modeBToolbar = document.getElementById('mode-b-toolbar');
  const isStd = step1Source === 'standard';

  customBtn?.classList.toggle('active', !isStd);
  customBtn?.setAttribute('aria-pressed', String(!isStd));
  stdBtn?.classList.toggle('active', isStd);
  stdBtn?.setAttribute('aria-pressed', String(isStd));
  modeAToolbar?.classList.toggle('hidden', isStd);
  modeBToolbar?.classList.toggle('hidden', !isStd);
}

function renderDesignCatalog() {
  const included = getIncludedFactors();
  const held = codingLevels.filter(f => f.included === false);
  const chip = document.getElementById('mode-b-factors-chip');
  const sel = document.getElementById('design-select');
  const k = included.length;

  if (chip) {
    if (k < 2) {
      chip.className = 'mode-b-factors-chip is-warn';
      chip.textContent = `Active: ${k} factor (${included.map(f => f.letter).join(', ') || 'none'}) — select 2 to 5 factors above to generate a standard DOE design.`;
    } else {
      chip.className = 'mode-b-factors-chip';
      const heldBit = held.length
        ? ` · Held: ${held.map(f => `${f.letter} = ${formatCompactNum(f.holdValue, 3)}${f.unit}`).join(', ')}`
        : ' · All 5 factors active';
      chip.textContent = `Active: ${k} factor${k === 1 ? '' : 's'} (${included.map(f => f.letter).join(', ')})${heldBit}`;
    }
  }

  if (!sel) return;
  const catalog = getDesignCatalogFor(k);
  if (catalog.length === 0) {
    sel.disabled = true;
    sel.innerHTML = '<option value="">Select 2–5 factors above…</option>';
    return;
  }

  sel.disabled = false;
  sel.innerHTML = [
    '<option value="">Choose a design to load…</option>',
    ...catalog.map(item => `<option value="${item.key}">${escHtml(item.optionLabel)}</option>`)
  ].join('');
  sel.value = '';
}

function ccdAlphaInfo(included) {
  const k = included.length;
  const alphaRot = rotatableAlpha(k, { halfFraction: k === 5 });
  const feasRot = checkAlphaFeasibility(included, alphaRot, FACTOR_BOUNDS);
  const maxAlpha = feasRot.maxAlpha;
  const hasMaxFeasible = maxAlpha > 1.005 && maxAlpha < alphaRot - 0.005;
  return { k, alphaRot, feasRot, maxAlpha, hasMaxFeasible };
}

function renderCcdControlsAndBanner() {
  const alphaWrap = document.getElementById('design-alpha-wrap');
  const alphaSel = document.getElementById('design-alpha-select');
  const banner = document.getElementById('ccd-headroom-banner');
  const isCcdActive = step1Source === 'standard' && activeDesignKey === 'ccd';

  if (!isCcdActive) {
    alphaWrap?.classList.add('hidden');
    if (banner) {
      banner.innerHTML = '';
      banner.classList.add('hidden');
    }
    return;
  }

  const included = getIncludedFactors();
  if (included.length < 2) {
    alphaWrap?.classList.add('hidden');
    banner?.classList.add('hidden');
    return;
  }

  const { alphaRot, feasRot, maxAlpha, hasMaxFeasible } = ccdAlphaInfo(included);
  if (designAlphaMode === 'max-feasible' && !hasMaxFeasible) {
    designAlphaMode = feasRot.feasible ? 'rotatable' : 'face';
  }

  alphaWrap?.classList.remove('hidden');
  if (alphaSel) {
    const opts = [
      ['face', 'Face-centered (α = 1.0)'],
      ['rotatable', `Rotatable CCC (α = ${formatCompactNum(alphaRot, 3)} · ${feasRot.feasible ? 'Fits ✓' : 'Overshoots ✗'})`]
    ];
    if (hasMaxFeasible) {
      opts.push(['max-feasible', `Max feasible uniform (α = ${formatCompactNum(maxAlpha, 3)})`]);
    }
    opts.push(['inscribed', `Inscribed CCI (cube ±${formatCompactNum(1 / alphaRot, 3)}, axial ±1)`]);
    alphaSel.innerHTML = opts.map(([val, lbl]) => (
      `<option value="${val}"${val === designAlphaMode ? ' selected' : ''}>${escHtml(lbl)}</option>`
    )).join('');
  }

  if (!banner) return;
  if (designAlphaMode === 'rotatable' && !feasRot.feasible) {
    const details = feasRot.overshoots.map(o => {
      const parts = [];
      if (o.overLow) parts.push(`${formatCompactNum(o.lowActual, 1)}${o.unit} < ${o.min}${o.unit}`);
      if (o.overHigh) parts.push(`${formatCompactNum(o.highActual, 1)}${o.unit} > ${o.max}${o.unit}`);
      return `<strong>${o.letter}</strong> (${parts.join(', ')})`;
    }).join(' · ');
    const maxBtn = hasMaxFeasible
      ? `<button class="btn outline btn-sm" type="button" data-ccd-action="max-feasible">Use Max Feasible α (${formatCompactNum(maxAlpha, 3)})</button>`
      : '';
    banner.className = 'validation-banner banner-error';
    banner.innerHTML = `
      <span class="banner-text"><strong>CCD Headroom Lesson:</strong> Rotatable CCC (α = ${formatCompactNum(alphaRot, 3)}) overshoots physical limits: ${details}. Axial points are left unclamped so Step 2 stays blocked until you pick a remedy:</span>
      <span class="banner-actions">
        <button class="btn outline btn-sm" type="button" data-ccd-action="face">Use Face-Centered (1.0)</button>
        ${maxBtn}
        <button class="btn outline btn-sm" type="button" data-ccd-action="inscribed">Use Inscribed (CCI)</button>
        <button class="btn secondary btn-sm" type="button" data-ccd-action="window-ccdReady">Use CCD-Ready Headroom Window</button>
      </span>
    `;
    banner.classList.remove('hidden');
  } else if (designAlphaMode === 'rotatable' && feasRot.feasible) {
    banner.className = 'validation-banner banner-ok';
    banner.innerHTML = `<span class="banner-text"><strong>✓ Fits inside physical limits:</strong> Rotatable CCC (α = ${formatCompactNum(alphaRot, 3)}) stays within all factor bounds with zero overshoot (max feasible α = ${formatCompactNum(maxAlpha, 3)}).</span>`;
    banner.classList.remove('hidden');
  } else if (designAlphaMode === 'inscribed') {
    banner.className = 'validation-banner banner-info';
    banner.innerHTML = `<span class="banner-text"><strong>Inscribed (CCI):</strong> Axial stars stay at ±1 and factorial cube shrinks to ±${formatCompactNum(1 / alphaRot, 3)} to preserve rotatability inside tight physical stops. (Fresh round only — cannot augment an existing unit cube.)</span>`;
    banner.classList.remove('hidden');
  } else if (designAlphaMode === 'max-feasible') {
    banner.className = 'validation-banner banner-info';
    banner.innerHTML = `<span class="banner-text"><strong>Max Feasible Uniform α = ${formatCompactNum(maxAlpha, 3)}:</strong> Symmetric compromise pushing axial stars right up to the nearest physical stop without overshoot.</span>`;
    banner.classList.remove('hidden');
  } else {
    banner.innerHTML = '';
    banner.classList.add('hidden');
  }
}

function renderDesignWindowHint() {
  const hint = document.getElementById('design-window-hint');
  if (!hint) return;
  const includedKeys = getIncludedFactors().map(f => f.key);
  const isLab3Bbd = step1Source === 'standard'
    && activeDesignKey === 'bbd'
    && includedKeys.length === 3
    && includedKeys[0] === 'pullBackAngle'
    && includedKeys[1] === 'stopAngle'
    && includedKeys[2] === 'bungeePosition'
    && codingWindowKey === 'screening';

  if (isLab3Bbd) {
    hint.className = 'validation-banner banner-info';
    hint.innerHTML = `
      <span class="banner-text">Lab 3 uses the <strong>RSM window</strong> (A: 150–190°, B: 95–112°, C: 1.5–4.5) rather than Screening levels.</span>
      <span class="banner-actions">
        <button class="btn secondary btn-sm" type="button" data-window-hint="rsm">Apply RSM Window</button>
      </span>
    `;
    hint.classList.remove('hidden');
  } else {
    hint.innerHTML = '';
    hint.classList.add('hidden');
  }
}

function selectStandardDesign(key) {
  const included = getIncludedFactors();
  const entry = getDesignCatalogFor(included.length).find(d => d.key === key);
  if (!entry) {
    setStatus('Select a valid design for the currently included factors.', 'error');
    return;
  }

  activeDesignKey = key;
  activeDesignFactorKeys = included.map(f => f.key);
  designCentrePoints = entry.defaultCp;
  if (entry.isCcd) designAlphaMode = 'face';

  const cpInput = document.getElementById('design-cp-input');
  if (cpInput) cpInput.value = String(designCentrePoints);
  const sel = document.getElementById('design-select');
  if (sel) sel.value = '';

  generateActiveDesign({ quiet: false });
}

function generateActiveDesign({ quiet = false } = {}) {
  const included = getIncludedFactors();
  const catalog = getDesignCatalogFor(included.length);
  const entry = catalog.find(d => d.key === activeDesignKey);
  if (!entry) {
    clearActiveDesign();
    return;
  }

  let alphaArg = 'face';
  let alphaTag = '';
  let ccdOvershoot = false;

  if (entry.isCcd) {
    const info = ccdAlphaInfo(included);
    if (designAlphaMode === 'max-feasible' && !info.hasMaxFeasible) {
      designAlphaMode = info.feasRot.feasible ? 'rotatable' : 'face';
    }
    if (designAlphaMode === 'rotatable') {
      alphaArg = 'rotatable';
      alphaTag = ` · CCC α=${formatCompactNum(info.alphaRot, 3)}`;
      ccdOvershoot = !info.feasRot.feasible;
    } else if (designAlphaMode === 'max-feasible') {
      alphaArg = info.maxAlpha;
      alphaTag = ` · α=${formatCompactNum(info.maxAlpha, 3)}`;
    } else if (designAlphaMode === 'inscribed') {
      alphaArg = 'inscribed';
      alphaTag = ' · CCI';
    } else {
      alphaArg = 'face';
      alphaTag = ' · Face-centered';
    }
  }

  const cp = clamp(Number.parseInt(designCentrePoints, 10) || 0, 0, 6);
  designCentrePoints = cp;
  const rows = entry.build(cp, alphaArg);

  document.getElementById('config-tbody').innerHTML = '';
  configSeq = 0;
  clearPendingShrink();

  for (const codedRow of rows) {
    const rowObj = {};
    for (const f of codingLevels) {
      rowObj[f.key] = f.included === false ? f.holdValue : factorStats(f).centre;
    }
    included.forEach((f, idx) => {
      const { centre, halfRange } = factorStats(f);
      rowObj[f.key] = centre + codedRow[idx] * halfRange;
    });
    addConfigRow(rowObj);
  }

  activeDesignFactorKeys = included.map(f => f.key);
  loadedDesignMeta = entry.meta();
  const cpTag = cp > 0 ? ` + ${cp} CP` : '';
  loadedDesignLabel = `${entry.shortLabel}${alphaTag}${cpTag}`;

  renderActiveDesignPill();
  renderCcdControlsAndBanner();
  renderDesignWindowHint();
  syncRunCountInput();
  showPreview();
  const validation = validateStep1Grid();
  updateStepSummaries();

  if (!quiet) {
    const held = codingLevels.filter(f => f.included === false);
    const heldNote = held.length
      ? ` Held constant: ${held.map(f => `${f.letter}=${formatCompactNum(f.holdValue, 3)}`).join(', ')}.`
      : '';
    if (ccdOvershoot || !validation.valid) {
      setStatus(`Loaded ${loadedDesignLabel} (${rows.length} runs). ${validation.errors.length} axial cell(s) exceed physical limits — pick a CCD remedy above before running.${heldNote}`, 'error');
    } else {
      setStatus(`Loaded ${loadedDesignLabel}: ${rows.length} runs.${heldNote} Continue to Step 2: Execute.`, 'success');
    }
  }
}

function randomiseConfigTable() {
  const rows = [...document.querySelectorAll('#config-tbody tr')];
  if (rows.length < 2) {
    setStatus('Add at least two configurations to randomise run order.', 'error');
    return;
  }

  clearPendingShrink();
  const savedActiveKey = activeDesignKey;
  const savedFactorKeys = [...activeDesignFactorKeys];
  const savedMeta = loadedDesignMeta;
  const savedLabel = loadedDesignLabel;

  const currentRows = rows.map(tr => FACTOR_KEYS.map(key => {
    const inp = tr.querySelector(INPUT_SELECTORS[key]);
    return {
      value: inp ? inp.value : '',
      exactValue: inp?.dataset.exactValue,
      displayValue: inp?.dataset.displayValue
    };
  }));
  const shuffled = randomiseRunOrder(currentRows, Math.random);

  document.getElementById('config-tbody').innerHTML = '';
  configSeq = 0;
  for (const rawCells of shuffled) {
    const obj = {};
    codingLevels.forEach((f, idx) => {
      const cell = rawCells[idx];
      const str = cell.exactValue !== undefined && cell.value === cell.displayValue
        ? cell.exactValue
        : cell.value;
      const trimmed = String(str ?? '').trim();
      const val = trimmed === '' ? NaN : Number(trimmed);
      if (f.included === false) obj[f.key] = f.holdValue;
      else if (step1Mode === 'coded') obj[f.key] = Number.isFinite(val) ? convertStep1Value(val, f, 'coded', 'actual', { clampActual: false }) : NaN;
      else obj[f.key] = Number.isFinite(val) ? val : NaN;
    });
    addConfigRow(obj);
    // Preserve exact cell display text and high-precision exactValue metadata.
    const lastTr = document.getElementById('config-tbody').lastElementChild;
    if (lastTr) {
      codingLevels.forEach((f, idx) => {
        if (f.included !== false) {
          const inp = lastTr.querySelector(INPUT_SELECTORS[f.key]);
          if (!inp) return;
          const cell = rawCells[idx];
          inp.value = cell.value;
          if (cell.exactValue !== undefined && cell.value === cell.displayValue) {
            inp.dataset.exactValue = cell.exactValue;
            inp.dataset.displayValue = cell.displayValue;
          } else {
            delete inp.dataset.exactValue;
            delete inp.dataset.displayValue;
          }
        }
      });
    }
  }

  activeDesignKey = savedActiveKey;
  activeDesignFactorKeys = savedFactorKeys;
  loadedDesignMeta = savedMeta;
  loadedDesignLabel = savedLabel;

  showPreview();
  validateStep1Grid();
  updateStepSummaries();
  setStatus(`Randomised order of ${shuffled.length} configurations. Note: seeded runs differ from standard order.`, 'info');
}

function applyImportedConfigs(parsed, { mode = 'replace', sourceLabel = 'data' } = {}) {
  if (!parsed || parsed.rows.length === 0) {
    setStatus(`Nothing imported from ${sourceLabel} - no valid numeric configuration rows found.`, 'error');
    return false;
  }

  if (mode === 'replace') {
    document.getElementById('config-tbody').innerHTML = '';
    configSeq = 0;
  }

  for (const r of parsed.rows) {
    addConfigRow(r);
  }

  clearActiveDesign();
  clearPendingShrink();
  syncRunCountInput();
  showPreview();
  validateStep1Grid();
  updateStepSummaries();

  const notes = [];
  if (parsed.collapsed) notes.push(`${parsed.collapsed} replicate row${parsed.collapsed === 1 ? '' : 's'} collapsed`);
  if (parsed.skipped) notes.push(`${parsed.skipped} non-numeric row${parsed.skipped === 1 ? '' : 's'} skipped`);
  if (parsed.clamped) notes.push(`${parsed.clamped} row${parsed.clamped === 1 ? '' : 's'} clamped to bounds`);
  const verb = mode === 'replace' ? 'Imported' : 'Appended';
  const suffix = notes.length ? ` (${notes.join(', ')})` : '';
  setStatus(`${verb} ${parsed.rows.length} run${parsed.rows.length === 1 ? '' : 's'} from ${sourceLabel}${suffix}.`, 'success');
  return true;
}

/* ------------------------------------------- Live a.2 Grid Validation */

function syncLaunchButtonState() {
  const launchBtn = document.getElementById('launch-btn');
  if (!launchBtn) return;
  const rowCount = document.querySelectorAll('#config-tbody tr').length;
  launchBtn.disabled = isBatchAnimating || rowCount === 0 || !lastGridValidation.valid;
}

function validateStep1Grid() {
  const trs = [...document.querySelectorAll('#config-tbody tr')];
  const rawRows = trs.map(tr => readRawRowStrings(tr));
  const validation = validateDesignRows(rawRows, {
    mode: step1Mode,
    codingLevels,
    bounds: FACTOR_BOUNDS
  });
  lastGridValidation = validation;

  // Clear previous cell/row error/dud classes.
  trs.forEach(tr => {
    tr.classList.remove('row-error', 'row-dud');
    tr.querySelectorAll('td.cell-error').forEach(td => td.classList.remove('cell-error'));
  });

  // Restore base tooltips before layering error/dud hints.
  updateCellTooltips();

  const errRows = new Set();
  for (const err of validation.errors) {
    const tr = trs[err.rowIndex];
    if (!tr) continue;
    errRows.add(err.rowIndex);
    const f = codingLevels[err.colIndex];
    const inp = f ? tr.querySelector(INPUT_SELECTORS[f.key]) : null;
    const td = inp?.closest('td');
    td?.classList.add('cell-error');
    if (inp) inp.title = err.message;
  }
  errRows.forEach(rIdx => trs[rIdx]?.classList.add('row-error'));

  for (const dud of validation.duds) {
    const tr = trs[dud.rowIndex];
    if (!tr) continue;
    tr.classList.add('row-dud');
    const badge = tr.querySelector('.row-num-badge');
    if (badge) badge.title = dud.message;
  }

  const bar = document.getElementById('design-validation-bar');
  if (bar) {
    const hasErr = validation.errors.length > 0;
    const hasMismatch = Boolean(validation.scaleMismatch);
    const hasDuds = validation.duds.length > 0;
    if (!hasErr && !hasMismatch && !hasDuds) {
      bar.innerHTML = '';
      bar.classList.add('hidden');
    } else {
      const parts = [];
      const actions = [];
      if (hasErr) {
        const oobCount = validation.outOfRangeCells.length;
        const otherCount = validation.errors.length - oobCount;
        const firstMsg = validation.errors[0].message;
        const countBits = [];
        if (oobCount) countBits.push(`${oobCount} out-of-range cell${oobCount === 1 ? '' : 's'}`);
        if (otherCount) countBits.push(`${otherCount} missing/non-numeric cell${otherCount === 1 ? '' : 's'}`);
        parts.push(`<strong>Blocked:</strong> ${countBits.join(' and ')} (e.g. ${escHtml(firstMsg)}).`);
        if (oobCount > 0) {
          actions.push(`<button class="btn outline btn-sm" type="button" data-action="clamp-all">Clamp ${oobCount} cell${oobCount === 1 ? '' : 's'} to physical limits</button>`);
        }
      }
      if (hasMismatch) {
        const target = validation.scaleMismatch.suggested;
        parts.push(`<strong>Scale check:</strong> ${escHtml(validation.scaleMismatch.reason)}`);
        actions.push(`<button class="btn secondary btn-sm" type="button" data-action="switch-scale" data-target-scale="${target}">Switch to ${target === 'coded' ? 'Coded (−1 / +1)' : 'Actual Units'}</button>`);
      }
      if (hasDuds) {
        parts.push(`<strong>Advisory:</strong> ${validation.duds.length} run${validation.duds.length === 1 ? '' : 's'} will be a 0 m dud (pull-back ≤ stop + 1.5·pin).`);
      }
      bar.className = `validation-banner ${hasErr ? 'banner-error' : 'banner-warn'}`;
      bar.innerHTML = `
        <span class="banner-text">${parts.join(' ')}</span>
        ${actions.length ? `<span class="banner-actions">${actions.join('')}</span>` : ''}
      `;
      bar.classList.remove('hidden');
    }
  }

  syncLaunchButtonState();
  return validation;
}

function clampOutOfRangeCells() {
  const trs = [...document.querySelectorAll('#config-tbody tr')];
  const oob = lastGridValidation.outOfRangeCells;
  if (!oob.length) return;

  let touchedHold = false;
  for (const err of oob) {
    const f = codingLevels[err.colIndex];
    const b = f ? FACTOR_BOUNDS[f.key] : null;
    if (!f || !b) continue;
    const clampedActual = clamp(err.actual, b.min, b.max);
    if (f.included === false) {
      f.holdValue = clampedActual;
      touchedHold = true;
      continue;
    }
    const tr = trs[err.rowIndex];
    const inp = tr?.querySelector(INPUT_SELECTORS[f.key]);
    if (!inp) continue;
    const nextVal = step1Mode === 'coded'
      ? convertStep1Value(clampedActual, f, 'actual', 'coded')
      : clampedActual;
    setCellNumericValue(inp, nextVal, 4);
  }

  if (touchedHold) {
    renderCodingLevelsTable();
    syncHeldCellsInGrid();
    updateConfigTableHeaders();
  }

  clearActiveDesign();
  updateCellTooltips();
  validateStep1Grid();
  updateStepSummaries();
  showPreview();
  setStatus(`Clamped ${oob.length} out-of-range cell${oob.length === 1 ? '' : 's'} to physical limits.`, 'warning');
}

/* ------------------------------------------- Interactive Column Mapper UI */

function applyDefaultMapperColumns(state) {
  if (state.hasHeader) {
    state.mapping = [...state.inspected.mapping];
    state.headerlessStatus = null;
    return;
  }
  const activeKeys = getIncludedFactors().map(f => f.key);
  const res = autoMapHeaderless(state.inspected.colCount, activeKeys, FACTOR_KEYS);
  state.mapping = [...res.mapping];
  state.headerlessStatus = res;
}

function openImportMapper(text, sourceLabel = 'pasted table') {
  setStep1Source('custom', { keepTable: true });
  const panel = document.getElementById('import-mapper-panel');
  const ta = document.getElementById('paste-textarea');
  if (panel) panel.classList.remove('hidden');
  if (ta && ta.value !== text) ta.value = text;
  refreshMapperFromText(text, sourceLabel);
}

function closeImportMapper() {
  mapperState = null;
  const panel = document.getElementById('import-mapper-panel');
  const ta = document.getElementById('paste-textarea');
  if (ta) ta.value = '';
  if (panel) panel.classList.add('hidden');
  document.getElementById('mapper-controls')?.classList.add('hidden');
  document.getElementById('mapper-row1-preview')?.classList.add('hidden');
  document.getElementById('mapper-preview-wrap')?.classList.add('hidden');
  document.getElementById('mapper-validation-bar')?.classList.add('hidden');
  document.getElementById('mapper-summary')?.classList.add('hidden');
  const repBtn = document.getElementById('mapper-replace-btn');
  const appBtn = document.getElementById('mapper-append-btn');
  if (repBtn) repBtn.disabled = true;
  if (appBtn) appBtn.disabled = true;
}

function refreshMapperFromText(text, sourceLabel = 'pasted table') {
  const raw = String(text ?? '');
  if (!raw.trim()) {
    mapperState = null;
    document.getElementById('mapper-controls')?.classList.add('hidden');
    document.getElementById('mapper-row1-preview')?.classList.add('hidden');
    document.getElementById('mapper-preview-wrap')?.classList.add('hidden');
    document.getElementById('mapper-validation-bar')?.classList.add('hidden');
    document.getElementById('mapper-summary')?.classList.add('hidden');
    const repBtn = document.getElementById('mapper-replace-btn');
    const appBtn = document.getElementById('mapper-append-btn');
    if (repBtn) repBtn.disabled = true;
    if (appBtn) appBtn.disabled = true;
    return;
  }

  const inspected = inspectTabularText(raw);
  mapperState = {
    rawText: raw,
    sourceLabel,
    inspected,
    mapping: [...inspected.mapping],
    hasHeader: inspected.hasHeader,
    scale: inspected.suggestedScale,
    windowKey: codingWindowKey,
    collapseReplicates: inspected.hasReplicates,
    autoIncludeMapped: true,
    allowClamp: false,
    manualMappingEdited: false,
    headerlessStatus: null
  };
  applyDefaultMapperColumns(mapperState);
  renderImportMapper();
}

function setMapperScale(scale) {
  if (!mapperState || (scale !== 'actual' && scale !== 'coded')) return;
  mapperState.scale = scale;
  mapperState.allowClamp = false;
  renderImportMapper();
}

function handleMapperRoleChange(e) {
  const sel = e.target.closest('select.mapper-role-select');
  if (!sel || !mapperState) return;
  const colIdx = Number(sel.dataset.colIndex);
  const role = sel.value;

  // Prevent duplicate assignments for unique roles.
  if (role !== 'ignore') {
    mapperState.mapping = mapperState.mapping.map((existing, idx) => (
      idx !== colIdx && existing === role ? 'ignore' : existing
    ));
  }
  mapperState.mapping[colIdx] = role;
  mapperState.manualMappingEdited = true;
  mapperState.allowClamp = false;
  renderImportMapper();
}

function mapperCodingFactors() {
  if (!mapperState) return codingLevels;
  if (mapperState.windowKey === 'custom') return codingLevels;
  return CODING_WINDOWS[mapperState.windowKey]?.factors ?? codingLevels;
}

function effectiveMapperMapping(mapping, autoIncludeMapped) {
  if (autoIncludeMapped) return mapping;
  return mapping.map(role => {
    const f = codingLevels.find(item => item.key === role);
    return f && f.included === false ? 'ignore' : role;
  });
}

function mapperUnmappedDefaults(effectiveMapping) {
  const defaults = {};
  for (const f of codingLevels) {
    if (f.included === false && !effectiveMapping.includes(f.key)) {
      defaults[f.key] = f.holdValue;
    }
  }
  return defaults;
}

function renderImportMapper() {
  if (!mapperState) return;
  const {
    inspected, mapping, hasHeader, scale, windowKey,
    collapseReplicates, autoIncludeMapped, allowClamp,
    manualMappingEdited, headerlessStatus
  } = mapperState;

  const effectiveMapping = effectiveMapperMapping(mapping, autoIncludeMapped);

  const controls = document.getElementById('mapper-controls');
  const row1Preview = document.getElementById('mapper-row1-preview');
  const previewWrap = document.getElementById('mapper-preview-wrap');
  const table = document.getElementById('mapper-preview-table');
  const valBar = document.getElementById('mapper-validation-bar');
  const summary = document.getElementById('mapper-summary');
  const badge = document.getElementById('mapper-detect-badge');
  const actualBtn = document.getElementById('mapper-scale-actual');
  const codedBtn = document.getElementById('mapper-scale-coded');
  const winSel = document.getElementById('mapper-window-select');
  const hdrCheck = document.getElementById('mapper-header-check');
  const autoIncWrap = document.getElementById('mapper-autoinclude-wrap');
  const autoIncCheck = document.getElementById('mapper-autoinclude-check');
  const colWrap = document.getElementById('mapper-collapse-wrap');
  const colCheck = document.getElementById('mapper-collapse-check');
  const repBtn = document.getElementById('mapper-replace-btn');
  const appBtn = document.getElementById('mapper-append-btn');

  controls?.classList.remove('hidden');
  previewWrap?.classList.remove('hidden');
  summary?.classList.remove('hidden');

  if (actualBtn) {
    actualBtn.classList.toggle('active', scale === 'actual');
    actualBtn.setAttribute('aria-pressed', String(scale === 'actual'));
  }
  if (codedBtn) {
    codedBtn.classList.toggle('active', scale === 'coded');
    codedBtn.setAttribute('aria-pressed', String(scale === 'coded'));
  }
  if (badge) {
    badge.textContent = inspected.suggestedScale === 'coded'
      ? 'Auto: Coded (−1 / +1)'
      : 'Auto: Actual';
  }
  if (winSel) {
    winSel.classList.toggle('hidden', scale !== 'coded');
    winSel.value = windowKey;
  }
  if (hdrCheck) hdrCheck.checked = hasHeader;
  const excludedMappedRoles = mapping.filter(role => {
    const f = codingLevels.find(item => item.key === role);
    return f && f.included === false;
  });
  autoIncWrap?.classList.toggle('hidden', excludedMappedRoles.length === 0);
  if (autoIncCheck) autoIncCheck.checked = autoIncludeMapped;

  const hasRepRole = effectiveMapping.includes('repCol');
  if (colWrap) colWrap.classList.toggle('hidden', !hasRepRole);
  if (colCheck) colCheck.checked = collapseReplicates;

  // a.1 Row 1 verification preview strip.
  if (row1Preview && inspected.allRows.length > 0) {
    const row0Text = inspected.allRows[0].map(c => c || '∅').join(' | ');
    row1Preview.innerHTML = hasHeader
      ? `<strong>Row 1 (header):</strong> ${escHtml(row0Text)} &mdash; matched by name`
      : `<strong>Row 1 (Run #1):</strong> ${escHtml(row0Text)} &mdash; mapped left-to-right onto active columns`;
    row1Preview.classList.remove('hidden');
  }

  const headers = hasHeader
    ? inspected.allRows[0]
    : Array.from({ length: inspected.colCount }, (_, i) => `Col ${i + 1}`);
  const dataOffset = hasHeader ? 1 : 0;
  const previewRows = (hasHeader ? inspected.allRows.slice(1) : inspected.allRows).slice(0, 6);

  const unmappedDefaults = mapperUnmappedDefaults(effectiveMapping);
  const built = buildConfigsFromTable(inspected, {
    mapping: effectiveMapping,
    hasHeader,
    scale,
    codingFactors: mapperCodingFactors(),
    collapseReplicates,
    unmappedDefaults,
    clampOutOfRange: allowClamp
  });

  const oobViolations = built.violations.filter(v => v.kind === 'out-of-range');
  const corruptViolations = built.violations.filter(v => v.kind !== 'out-of-range');
  const headerlessMismatch = !hasHeader && Boolean(headerlessStatus?.mismatch) && !manualMappingEdited;

  // Index violations by (sourceRowIndex, colIndex) for preview highlighting.
  const violationCellMap = new Map();
  for (const v of built.violations) {
    if (v.colIndex >= 0) {
      const k = `${v.sourceRowIndex}|${v.colIndex}`;
      const existing = violationCellMap.get(k);
      if (!existing || (existing.kind === 'out-of-range' && v.kind !== 'out-of-range')) {
        violationCellMap.set(k, { kind: v.kind, message: v.message });
      }
    }
  }

  // Generalized scale-mismatch check on active mapped columns only.
  const mappedFactors = mapperCodingFactors().filter(f => effectiveMapping.includes(f.key));
  let scaleMismatch = null;
  if (mappedFactors.length > 0 && built.sourceRowIndices.length > 0) {
    const rawMappedRows = built.sourceRowIndices.slice(0, 50).map(sIdx => {
      const src = inspected.allRows[sIdx] ?? [];
      return mappedFactors.map(f => {
        const colIdx = effectiveMapping.indexOf(f.key);
        const val = src[colIdx];
        return val !== undefined && val !== '' && Number.isFinite(Number(val)) ? val : NaN;
      });
    });
    const probe = validateDesignRows(rawMappedRows, {
      mode: scale,
      codingLevels: mappedFactors.map(f => ({ ...f, included: true })),
      bounds: FACTOR_BOUNDS
    });
    scaleMismatch = probe.scaleMismatch;
  }

  const colClass = role => {
    if (role === 'ignore') return 'col-ignored';
    if (role === 'repCol' || role === 'orderCol' || role === 'batchCol') return 'col-meta';
    return 'col-mapped';
  };

  if (table) {
    const roleRow = mapping.map((role, idx) => `
      <th class="${colClass(effectiveMapping[idx])}">
        <select class="mapper-role-select" data-col-index="${idx}" aria-label="Role for column ${idx + 1}">
          ${MAPPER_ROLE_OPTIONS.map(([val, lbl]) => (
            `<option value="${val}"${val === role ? ' selected' : ''}>${lbl}</option>`
          )).join('')}
        </select>
      </th>
    `).join('');

    const headerRow = headers.map((h, idx) => (
      `<th class="${colClass(effectiveMapping[idx])}">${escHtml(h || `Col ${idx + 1}`)}</th>`
    )).join('');

    const bodyRows = previewRows.map((row, pIdx) => {
      const srcRowIdx = pIdx + dataOffset;
      return `
        <tr>
          ${row.map((cell, idx) => {
            const isNum = cell !== '' && Number.isFinite(Number(cell));
            const vEntry = violationCellMap.get(`${srcRowIdx}|${idx}`);
            const isClampedCell = Boolean(vEntry && allowClamp && vEntry.kind === 'out-of-range');
            const statusCls = vEntry ? (isClampedCell ? ' cell-clamped' : ' cell-error') : '';
            const titleText = vEntry ? (isClampedCell ? `Will be clamped on import: ${vEntry.message}` : vEntry.message) : '';
            const titleAttr = titleText ? ` title="${escHtml(titleText)}"` : '';
            return `<td class="${colClass(effectiveMapping[idx])}${isNum ? ' num-cell' : ''}${statusCls}"${titleAttr}>${escHtml(cell)}</td>`;
          }).join('')}
        </tr>
      `;
    }).join('');

    table.innerHTML = `<thead><tr>${roleRow}</tr><tr>${headerRow}</tr></thead><tbody>${bodyRows}</tbody>`;
  }

  // a.1 / a.2 validation banner inside the mapper.
  if (valBar) {
    const parts = [];
    const actions = [];
    let tone = '';

    if (headerlessMismatch) {
      tone = 'banner-error';
      const exp = headerlessStatus.expectedCounts.join(' or ');
      parts.push(`<strong>Column-count mismatch:</strong> Headerless paste has ${inspected.colCount} column${inspected.colCount === 1 ? '' : 's'}, expected ${exp}. Assign roles manually above or check <em>First row is header</em>.`);
    }
    if (corruptViolations.length > 0) {
      tone = 'banner-error';
      parts.push(`<strong>Invalid cells:</strong> ${corruptViolations.length} missing/non-numeric value${corruptViolations.length === 1 ? '' : 's'} (e.g. ${escHtml(corruptViolations[0].message)}). Fix the source data before importing.`);
    }
    if (oobViolations.length > 0) {
      if (allowClamp) {
        if (!tone) tone = 'banner-warn';
        parts.push(`<strong>Clamp enabled:</strong> ${oobViolations.length} out-of-range cell${oobViolations.length === 1 ? '' : 's'} will be clamped to physical limits on import.`);
        actions.push(`<button class="btn outline btn-sm" type="button" data-mapper-action="unclamp">Undo Clamp Opt-In</button>`);
      } else {
        tone = 'banner-error';
        parts.push(`<strong>Out of physical range:</strong> ${oobViolations.length} cell${oobViolations.length === 1 ? '' : 's'} (e.g. ${escHtml(oobViolations[0].message)}).`);
        if (corruptViolations.length === 0) {
          actions.push(`<button class="btn outline btn-sm" type="button" data-mapper-action="clamp">Clamp ${oobViolations.length} cell${oobViolations.length === 1 ? '' : 's'} to physical limits</button>`);
        }
      }
    }
    if (scaleMismatch) {
      if (!tone) tone = 'banner-warn';
      const target = scaleMismatch.suggested;
      parts.push(`<strong>Scale check:</strong> ${escHtml(scaleMismatch.reason)}`);
      actions.push(`<button class="btn secondary btn-sm" type="button" data-mapper-action="switch-scale" data-target-scale="${target}">Switch to ${target === 'coded' ? 'Coded (−1 / +1)' : 'Actual Units'}</button>`);
    }
    if (built.duds.length > 0) {
      if (!tone) tone = 'banner-warn';
      parts.push(`<strong>Advisory:</strong> ${built.duds.length} run${built.duds.length === 1 ? '' : 's'} will be a 0 m dud (pull-back ≤ stop + 1.5·pin).`);
    }

    if (parts.length === 0) {
      valBar.innerHTML = '';
      valBar.classList.add('hidden');
    } else {
      valBar.className = `validation-banner ${tone || 'banner-info'}`;
      valBar.innerHTML = `
        <span class="banner-text">${parts.join(' ')}</span>
        ${actions.length ? `<span class="banner-actions">${actions.join('')}</span>` : ''}
      `;
      valBar.classList.remove('hidden');
    }
  }

  if (summary) {
    if (built.rows.length === 0) {
      summary.className = 'mapper-summary is-error';
      summary.textContent = headerlessMismatch
        ? 'Column-count mismatch — map columns above before importing.'
        : 'No valid runs ready — assign at least one active factor column (A–E) above.';
    } else {
      summary.className = 'mapper-summary';
      const parts = [`Ready: ${built.rows.length} run${built.rows.length === 1 ? '' : 's'}`];
      if (scale === 'coded') {
        const winLabel = windowKey === 'custom' ? 'Custom' : (CODING_WINDOWS[windowKey]?.label ?? windowKey);
        parts.push(`Coded (−1/+1) → ${winLabel}`);
      } else {
        parts.push('Actual units');
      }
      if (built.collapsed) parts.push(`${built.collapsed} replicate row${built.collapsed === 1 ? '' : 's'} collapsed`);
      if (built.skipped) parts.push(`${built.skipped} skipped`);
      if (built.clamped) parts.push(`${built.clamped} row${built.clamped === 1 ? '' : 's'} clamped`);
      if (!autoIncludeMapped && excludedMappedRoles.length > 0) {
        const heldLabels = excludedMappedRoles.map(k => codingLevels.find(f => f.key === k)?.letter ?? k).join(', ');
        parts.push(`ignored excluded col${excludedMappedRoles.length === 1 ? '' : 's'} (${heldLabels} held constant)`);
      }
      if (built.unmappedKeys.length > 0) {
        const centreMap = Object.fromEntries(mapperCodingFactors().map(f => [f.key, f]));
        const defaults = built.unmappedKeys.map(k => {
          const f = centreMap[k];
          const val = Number.isFinite(unmappedDefaults[k])
            ? unmappedDefaults[k]
            : scale === 'coded' && f
              ? factorStats(f).centre
              : (inspected.isCourseCsv && (k === 'armHole' || k === 'pinElevation')
                  ? (k === 'armHole' ? 3 : 2.25)
                  : FACTOR_BOUNDS[k].default);
          return `${f?.letter ?? k}=${formatCompactNum(val, 2)}`;
        }).join(', ');
        parts.push(`unmapped ${defaults}`);
      }
      summary.textContent = parts.join(' · ');
    }
  }

  const canApply = built.rows.length > 0
    && !headerlessMismatch
    && corruptViolations.length === 0
    && (oobViolations.length === 0 || allowClamp);
  if (repBtn) {
    repBtn.disabled = !canApply;
    repBtn.textContent = canApply ? `Replace Table (${built.rows.length})` : 'Replace Design Table';
  }
  if (appBtn) {
    appBtn.disabled = !canApply;
    appBtn.textContent = canApply ? `Append Rows (${built.rows.length})` : 'Append Rows';
  }
}

function commitImportMapper(mode) {
  if (!mapperState) return;
  const {
    inspected, mapping, hasHeader, scale, windowKey,
    collapseReplicates, autoIncludeMapped, allowClamp,
    manualMappingEdited, headerlessStatus, sourceLabel
  } = mapperState;

  if (!hasHeader && headerlessStatus?.mismatch && !manualMappingEdited) {
    setStatus('Resolve the column-count mismatch before importing.', 'error');
    return;
  }

  const effectiveMapping = effectiveMapperMapping(mapping, autoIncludeMapped);
  const built = buildConfigsFromTable(inspected, {
    mapping: effectiveMapping,
    hasHeader,
    scale,
    codingFactors: mapperCodingFactors(),
    collapseReplicates,
    unmappedDefaults: mapperUnmappedDefaults(effectiveMapping),
    clampOutOfRange: allowClamp
  });
  const oobCount = built.violations.filter(v => v.kind === 'out-of-range').length;
  const corruptCount = built.violations.length - oobCount;

  if (built.rows.length === 0) {
    setStatus('Nothing imported - assign at least one active factor column (A–E).', 'error');
    return;
  }
  if (corruptCount > 0 || (oobCount > 0 && !allowClamp)) {
    setStatus('Import blocked by invalid or out-of-range cells — fix the data or opt into clamping.', 'error');
    return;
  }

  const prevLevels = codingLevels.map(f => ({ ...f }));
  const prevWindowKey = codingWindowKey;
  const switchingWindow = scale === 'coded' && windowKey !== 'custom' && Boolean(CODING_WINDOWS[windowKey]);
  const windowChanged = switchingWindow && windowKey !== prevWindowKey;

  const newlyIncludedKeys = new Set();
  if (autoIncludeMapped) {
    for (const f of codingLevels) {
      if (f.included === false && effectiveMapping.includes(f.key)) {
        newlyIncludedKeys.add(f.key);
      }
    }
  }

  if (switchingWindow) {
    setCodingWindow(windowKey, { preserveIncluded: true, preserveHold: true, regenerate: false });
  }

  if (newlyIncludedKeys.size > 0) {
    for (const f of codingLevels) {
      if (newlyIncludedKeys.has(f.key)) f.included = true;
    }
  }

  // Keep existing rows on the exact same coded scale when appending across coding windows.
  if (mode === 'append' && (newlyIncludedKeys.size > 0 || (step1Mode === 'coded' && windowChanged))) {
    const existingTrs = [...document.querySelectorAll('#config-tbody tr')];
    for (const tr of existingTrs) {
      codingLevels.forEach((f, idx) => {
        const inp = tr.querySelector(INPUT_SELECTORS[f.key]);
        if (!inp) return;
        const prevF = prevLevels[idx];
        if (newlyIncludedKeys.has(f.key)) {
          inp.disabled = false;
          inp.classList.remove('grid-input-held');
          inp.closest('td')?.classList.remove('grid-cell-held');
          if (step1Mode === 'coded') {
            const coded = convertStep1Value(prevF.holdValue, f, 'actual', 'coded');
            setCellNumericValue(inp, coded === null ? 0 : coded, 4);
          } else {
            setCellNumericValue(inp, prevF.holdValue, 4);
          }
        } else if (step1Mode === 'coded' && windowChanged && f.included !== false) {
          const rawStr = readCellString(inp).trim();
          const num = rawStr === '' ? NaN : Number(rawStr);
          if (Number.isFinite(num)) {
            const actualVal = convertStep1Value(num, prevF, 'coded', 'actual', { clampActual: false });
            const nextCoded = convertStep1Value(actualVal, f, 'actual', 'coded');
            setCellNumericValue(inp, nextCoded, 4);
          }
        }
      });
    }
  }

  if (newlyIncludedKeys.size > 0) {
    renderCodingLevelsTable();
    updateConfigTableHeaders();
    renderDesignCatalog();
  }

  const ok = applyImportedConfigs(built, { mode, sourceLabel });
  if (ok) closeImportMapper();
}

async function handleCsvFileImport(e) {
  const input = e.target;
  const file = input?.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    openImportMapper(text, file.name);
    setStatus(`Previewing ${file.name} — verify Row 1 header, column mapping, and limits, then click Replace or Append.`, 'info');
  } catch {
    setStatus(`Could not read ${file.name}.`, 'error');
  } finally {
    input.value = '';
  }
}

function handleGlobalStep1Paste(e) {
  if (document.getElementById('step-1')?.classList.contains('collapsed')) return;
  if (e.target === document.getElementById('paste-textarea')) return;
  if (e.target?.closest?.('#studio-section, #levels-panel, #step-2, #step-3, #step-4, #step-5')) return;

  const pasteData = e.clipboardData?.getData('text');
  if (!pasteData || !/[\r\n\t,;]/.test(pasteData)) return;

  e.preventDefault();
  openImportMapper(pasteData, 'clipboard');
  setStatus('Opened Column Mapper for pasted data — verify header row and limits, then click Replace or Append.', 'info');
}

const INPUT_SELECTORS = {
  pullBackAngle: '.inp-pull',
  stopAngle: '.inp-stop',
  bungeePosition: '.inp-bungee',
  armHole: '.inp-arm',
  pinElevation: '.inp-pin'
};

function readConfigs({ silent = false } = {}) {
  const rows = [...document.querySelectorAll('#config-tbody tr')];
  const validation = validateStep1Grid();
  if (!validation.valid) {
    if (!silent) {
      const first = validation.errors[0]?.message ?? 'Invalid values in Step 1.';
      setStatus(`Execution blocked: ${validation.errors.length} invalid or out-of-range cell${validation.errors.length === 1 ? '' : 's'} (${first}). Fix or click Clamp in Step 1.`, 'error');
    }
    return null;
  }

  const configs = validation.decodedRows.map((decoded, idx) => {
    const config = { id: rows[idx].dataset.id };
    for (const key of FACTOR_KEYS) {
      const b = FACTOR_BOUNDS[key];
      config[key] = clamp(decoded[key], b.min, b.max);
    }
    return config;
  });
  configs.clampedCount = 0;
  return configs;
}

/* ---------------------------------------------------------- Step 2: Execute */

function runBatch() {
  const configs = readConfigs();
  if (!configs) return;
  if (configs.length === 0) {
    setStatus('Add at least one configuration in Step 1 before running.', 'error');
    return;
  }

  const seedRaw = document.getElementById('seed-input')?.value.trim() ?? '';
  if (seedRaw !== '') {
    const parsedSeed = Number(seedRaw);
    if (!Number.isFinite(parsedSeed)) {
      setStatus('Seed must be a number (or leave blank for random).', 'error');
      return;
    }
    activeSeed = parsedSeed;
    rng = makeRng(activeSeed);
  } else {
    activeSeed = null;
    rng = Math.random;
  }

  const repInput = document.getElementById('replicates-input');
  const replicates = clamp(parseInt(repInput?.value, 10) || 1, 1, 30);
  if (repInput) repInput.value = replicates;

  cancelIfAnimating();

  isBatchAnimating = true;
  syncLaunchButtonState();
  try {
    batchSeq++;
    analysisCleared = false;

    const noiseScale = selectedNoiseScale();
    const shots = [];
    let duds = 0;

    configs.forEach((config, idx) => {
      const launch = calculateLaunch(
        config.pullBackAngle, config.stopAngle, config.bungeePosition,
        config.armHole, config.pinElevation
      );
      if (!launch.valid) duds++;
      const sigma = predictSigma(config, noiseScale);

      for (let rep = 1; rep <= replicates; rep++) {
        // Always draw, even for a dud, to keep seeded data sets reproducible.
        const sim = simulateShot(config, rng, noiseScale);
        const distance = sim.distance;
        const shotLaunch = launch.valid ? launch : (sim.launch?.valid ? sim.launch : launch);

        shots.push({
          batch: batchSeq,
          rep,
          config,
          launch: shotLaunch,
          sigma,
          noiseScale,
          distance,
          color: RUN_COLORS[idx % RUN_COLORS.length]
        });
      }
    });

    if (collectedShots.length === 0) {
      executedDesignMeta = loadedDesignMeta ? { ...loadedDesignMeta } : null;
    } else if (JSON.stringify(loadedDesignMeta) !== JSON.stringify(executedDesignMeta)) {
      executedDesignMeta = null;
    }
    collectedShots.push(...shots);
    const frag = document.createDocumentFragment();
    shots.forEach(shot => frag.appendChild(createResultRow(shot)));
    document.getElementById('results-tbody').appendChild(frag);

    updateResultsCount();
    refreshSummary();
    if (!document.getElementById('step-3')?.classList.contains('collapsed')) {
      refreshAnalysis();
    }
    updateStepSummaries();

    const clampNote = configs.clampedCount > 0
      ? ` ${configs.clampedCount} out-of-range value${configs.clampedCount === 1 ? ' was' : 's were'} clamped.`
      : '';
    const seedNote = activeSeed === null ? '' : ` Seed ${activeSeed}.`;
    const noiseNote = noiseScale === DEFAULT_NOISE_SCALE
      ? ''
      : noiseScale === 0
        ? ' Noise is off, so every replicate is identical.'
        : ` Noise ${noiseScale}x.`;
    const message = duds
      ? `Fired ${shots.length} shot${shots.length === 1 ? '' : 's'}. ${duds} configuration${duds === 1 ? '' : 's'} did not launch - check that pull-back clears the effective stop angle.${clampNote}${seedNote}${noiseNote}`
      : `Fired ${shots.length} shot${shots.length === 1 ? '' : 's'} across ${configs.length} configuration${configs.length === 1 ? '' : 's'}.${clampNote}${seedNote}${noiseNote}`;
    setStatus(message, duds ? 'error' : (configs.clampedCount > 0 ? 'warning' : 'success'));

    const skipAnim = Boolean(document.getElementById('skip-anim-input')?.checked);
    const live = shots.filter(s => s.distance > 0);
    const animated = pickAnimatedShots(live);
    const allDists = shots.map(s => s.distance);
    const summary = {
      meanDist: allDists.length ? allDists.reduce((a, b) => a + b, 0) / allDists.length : 0,
      minDist: allDists.length ? Math.min(...allDists) : 0,
      maxDist: allDists.length ? Math.max(...allDists) : 0,
      dudCount: shots.length - live.length
    };
    if (animated.length === 0) {
      studio?.cancelAnimations();
      studio?.clearBatch();
      isBatchAnimating = false;
      syncLaunchButtonState();
    } else if (skipAnim) {
      studio?.showBatch(animated, {
        targetM: selectedTarget(),
        totalShots: shots.length,
        configCount: configs.length,
        summary
      });
      isBatchAnimating = false;
      syncLaunchButtonState();
    } else if (studio) {
      ensureStudioVisible({ scroll: true });
      studio.animateBatch(animated, {
        targetM: selectedTarget(),
        totalShots: shots.length,
        configCount: configs.length,
        summary,
        onComplete: () => {
          isBatchAnimating = false;
          syncLaunchButtonState();
        }
      });
    } else {
      isBatchAnimating = false;
      syncLaunchButtonState();
    }
  } catch (err) {
    isBatchAnimating = false;
    syncLaunchButtonState();
    throw err;
  }
}

function createResultRow(shot) {
  const c = shot.config;
  const tr = document.createElement('tr');
  tr.innerHTML = `
    <td>
      <span class="color-dot" style="background-color:${shot.color}"></span>
      <strong>#${escHtml(c.id)}</strong><span class="rep-tag">b${shot.batch}·r${shot.rep}</span>
    </td>
    <td>${formatCompactNum(c.pullBackAngle, 2)}&deg;</td>
    <td>${formatCompactNum(c.stopAngle, 2)}&deg;</td>
    <td>${formatCompactNum(c.bungeePosition, 2)}</td>
    <td>${formatCompactNum(c.armHole, 2)}</td>
    <td>${formatCompactNum(c.pinElevation, 2)}</td>
    <td class="result-dist">${shot.distance.toFixed(2)} m</td>
    <td class="result-var">&plusmn; ${shot.sigma.toFixed(3)} m</td>
    <td>${shot.launch.releaseVelocity.toFixed(1)} m/s</td>
  `;
  return tr;
}

function pickAnimatedShots(live) {
  if (live.length <= MAX_ANIMATED_SHOTS) return live;
  const seen = new Set();
  return live.filter(s => {
    const key = `${s.batch}|${s.config?.id ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/* ----------------------------------------------------- results summary tabs */

function setResultsTab(tab) {
  const isSummary = tab === 'summary';
  document.getElementById('tab-raw-btn')?.classList.toggle('active', !isSummary);
  document.getElementById('tab-summary-btn')?.classList.toggle('active', isSummary);
  document.getElementById('tab-raw-btn')?.setAttribute('aria-selected', String(!isSummary));
  document.getElementById('tab-summary-btn')?.setAttribute('aria-selected', String(isSummary));
  document.getElementById('raw-table-wrap')?.classList.toggle('hidden', isSummary);
  document.getElementById('summary-table-wrap')?.classList.toggle('hidden', !isSummary);
  document.getElementById('copy-summary-btn')?.classList.toggle('hidden', !isSummary);
  if (isSummary) refreshSummary();
}

function updateResultsCount() {
  const badge = document.getElementById('results-count');
  if (!badge) return;
  const cfgCount = summarizeByConfig(collectedShots).length;
  badge.textContent = collectedShots.length === 0
    ? '0 shots'
    : `${collectedShots.length} shot${collectedShots.length === 1 ? '' : 's'} · ${cfgCount} config${cfgCount === 1 ? '' : 's'}`;
}

function refreshSummary() {
  const tbody = document.getElementById('summary-tbody');
  const targetCol = document.getElementById('summary-target-col');
  if (!tbody) return;

  const target = selectedTarget();
  const hasTarget = target !== null;
  targetCol?.classList.toggle('hidden', !hasTarget);

  const rows = summarizeByConfig(collectedShots, target);
  tbody.innerHTML = '';
  const frag = document.createDocumentFragment();

  for (const r of rows) {
    const tr = document.createElement('tr');
    const idText = r.ids.length ? r.ids.map(id => `#${id}`).join(', ') : '—';
    const deltaCell = hasTarget
      ? `<td class="${Math.abs(r.targetError) < 0.25 ? 'delta-good' : 'delta-warn'}">${r.targetError >= 0 ? '+' : ''}${r.targetError.toFixed(3)} m</td>`
      : '';
    tr.innerHTML = `
      <td><span class="color-dot" style="background-color:${r.color}"></span><strong>${escHtml(idText)}</strong></td>
      <td>${formatCompactNum(r.settings.pullBackAngle, 2)}&deg;</td>
      <td>${formatCompactNum(r.settings.stopAngle, 2)}&deg;</td>
      <td>${formatCompactNum(r.settings.bungeePosition, 2)}</td>
      <td>${formatCompactNum(r.settings.armHole, 2)}</td>
      <td>${formatCompactNum(r.settings.pinElevation, 2)}</td>
      <td>${r.n}</td>
      <td class="result-dist">${r.mean.toFixed(3)} m</td>
      <td>${r.sd === null ? '—' : `${r.sd.toFixed(4)} m`}</td>
      <td>${r.cv === null ? '—' : `${r.cv.toFixed(2)}%`}</td>
      <td class="result-var">&plusmn; ${r.predictedSigma.toFixed(3)} m</td>
      ${deltaCell}
    `;
    frag.appendChild(tr);
  }
  tbody.appendChild(frag);
}

/* ---------------------------------------------------------- Step 3: Analyse */

function fmtF(value, decimals = 1) {
  if (value === Infinity) return '∞';
  return Number.isFinite(value) ? value.toFixed(decimals) : '—';
}

function refreshAnalysis() {
  const msgEl = document.getElementById('analysis-message');
  const diagEl = document.getElementById('analysis-diagnostics');
  const paretoEl = document.getElementById('analysis-pareto');
  const tableEl = document.getElementById('analysis-table-wrap');
  const notesEl = document.getElementById('analysis-notes');

  if (analysisCleared) return;

  const response = document.getElementById('analysis-response-select')?.value || 'mean';
  const order = document.getElementById('analysis-model-select')?.value || 'auto';

  const result = analyzeCollectedShots(collectedShots, {
    order,
    response,
    designMeta: executedDesignMeta
  });

  if (!result.ok) {
    msgEl.textContent = result.reason;
    msgEl.className = 'analysis-message warn';
    diagEl.classList.add('hidden');
    paretoEl.classList.add('hidden');
    tableEl.classList.add('hidden');
    notesEl.classList.add('hidden');
    return;
  }

  const parts = [];
  const respLabel = response === 'mean' ? 'Mean distance (m)' : 'Variation ln(s)';
  parts.push(`${respLabel} — fitted ${result.order} model on ${result.n} ${response === 'variation' ? 'replicated settings' : 'shots'} (${result.activeFactors.map(f => f.letter).join(', ')} active).`);
  if (result.aliasInfo?.type === 'regular') {
    parts.push(`Resolution ${result.aliasInfo.resolution}: I = ${result.aliasInfo.words.join(' = ')}.`);
  } else if (result.aliasInfo?.type === 'pb') {
    parts.push(`Plackett-Burman (non-regular): partial aliasing up to ±${result.aliasInfo.worstCorrelation.toFixed(2)}.`);
  }
  msgEl.textContent = parts.join(' ');
  msgEl.className = `analysis-message${result.saturated || result.aliasInfo?.resolution === 3 ? ' warn' : ''}`;

  const cards = [];
  if (result.saturated) {
    cards.push({ label: 'Residual df', value: '0 (Saturated)', sub: 'No F/p tests available', cls: 'alert' });
    if (result.lenth) {
      cards.push({ label: 'Lenth PSE', value: result.lenth.pse.toFixed(4), sub: `df = ${result.lenth.df.toFixed(2)}` });
      cards.push({ label: 'Lenth ME / SME', value: `${result.lenth.me.toFixed(3)} / ${result.lenth.sme.toFixed(3)}`, sub: 'α = 0.05 thresholds' });
    }
  } else {
    cards.push({ label: 'R² / Adj R²', value: `${result.rSquared.toFixed(4)}`, sub: `Adj R² = ${result.adjustedRSquared.toFixed(4)}`, cls: result.rSquared > 0.9 ? 'good' : '' });
    cards.push({ label: 'Residual SD', value: `${result.residualSd.toFixed(4)}`, sub: `${result.residualDf} residual df` });
    cards.push({ label: 'Model F / p', value: fmtF(result.modelF, 1), sub: `p = ${fmtP(result.modelPValue)}` });
  }
  if (result.lackOfFit) {
    const sig = result.lackOfFit.pValue < 0.05;
    cards.push({
      label: 'Lack of Fit',
      value: `F = ${fmtF(result.lackOfFit.fStatistic, 2)}`,
      sub: `(${result.lackOfFit.lackOfFitDf}, ${result.lackOfFit.pureErrorDf}) df · p = ${fmtP(result.lackOfFit.pValue)}`,
      cls: sig ? 'alert' : 'good'
    });
  }
  if (result.curvature) {
    const sig = result.curvature.pValue < 0.05;
    cards.push({
      label: 'Curvature',
      value: `F = ${fmtF(result.curvature.fStatistic, 2)}`,
      sub: `p = ${fmtP(result.curvature.pValue)} · Δ = ${result.curvature.difference.toFixed(3)} m`,
      cls: sig ? 'alert' : 'good'
    });
  }
  diagEl.innerHTML = cards.map(c => `
    <div class="diag-card ${c.cls ?? ''}">
      <div class="diag-label">${escHtml(c.label)}</div>
      <div class="diag-value">${escHtml(c.value)}</div>
      <div class="diag-sub">${escHtml(c.sub)}</div>
    </div>
  `).join('');
  diagEl.classList.remove('hidden');

  const sorted = [...result.terms].sort((a, b) => Math.abs(b.effect) - Math.abs(a.effect));
  const maxRef = result.saturated && result.lenth ? Math.max(result.lenth.me, result.lenth.sme) : 0;
  const maxEffect = Math.max(1e-9, maxRef, ...sorted.map(t => Math.abs(t.effect)));

  const refLines = result.saturated && result.lenth
    ? `<div class="pareto-ref" style="left:${Math.min(100, (result.lenth.me / maxEffect) * 100)}%" title="Lenth ME = ${result.lenth.me.toFixed(3)}"></div>
       <div class="pareto-ref sme" style="left:${Math.min(100, (result.lenth.sme / maxEffect) * 100)}%" title="Lenth SME = ${result.lenth.sme.toFixed(3)}"></div>`
    : '';

  paretoEl.innerHTML = `
    <h3>Pareto of Effects (coded −1 to +1)</h3>
    <div class="pareto-list">
      ${sorted.map(t => {
        const pct = Math.min(100, (Math.abs(t.effect) / maxEffect) * 100);
        const isSig = result.saturated ? t.active : t.pValue < 0.05;
        return `
          <div class="pareto-row">
            <span class="pareto-label">${escHtml(t.label)}</span>
            <div class="pareto-track">
              <div class="pareto-bar ${t.effect >= 0 ? 'pos' : 'neg'} ${isSig ? 'sig' : ''}" style="width:${pct}%"></div>
              ${refLines}
            </div>
            <span class="pareto-val">${t.effect >= 0 ? '+' : ''}${t.effect.toFixed(3)}</span>
          </div>
        `;
      }).join('')}
    </div>
    <div class="pareto-legend">
      <span class="pareto-legend-item"><span class="pareto-swatch pos" aria-hidden="true"></span>Positive effect</span>
      <span class="pareto-legend-item"><span class="pareto-swatch neg" aria-hidden="true"></span>Negative effect</span>
      ${result.saturated
        ? (result.lenth
            ? '<span>Lines: amber = Lenth ME, red = Lenth SME</span>'
            : '<span>Saturated fit (too few terms for Lenth PSE)</span>')
        : '<span>Highlighted bar: p &lt; 0.05</span>'}
    </div>
  `;
  paretoEl.classList.remove('hidden');

  const hasAliases = sorted.some(t => t.aliases && t.aliases.length > 0);
  tableEl.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Term</th>
          <th>Effect</th>
          <th>Coef</th>
          <th>SS</th>
          ${result.saturated ? '<th>Lenth Call</th>' : '<th>F</th><th>p-value</th>'}
          <th>% Contrib</th>
          ${hasAliases ? '<th>Aliased with</th>' : ''}
        </tr>
      </thead>
      <tbody>
        ${sorted.map(t => {
          const aliasText = t.aliases?.length ? escHtml(t.aliases.slice(0, 4).join(', ')) : '—';
          const callBadge = t.clear
            ? '<span class="sig-badge active">Active (&gt; SME)</span>'
            : t.active
              ? '<span class="sig-badge candidate">Candidate (&gt; ME)</span>'
              : '<span class="sig-badge inert">—</span>';
          return `
            <tr>
              <td><strong>${escHtml(t.label)}</strong></td>
              <td>${t.effect.toFixed(3)}</td>
              <td>${t.coefficient.toFixed(3)}</td>
              <td>${t.sumSquares.toFixed(2)}</td>
              ${result.saturated
                ? `<td>${callBadge}</td>`
                : `<td>${fmtF(t.fStatistic, 1)}</td><td>${fmtP(t.pValue)}</td>`}
              <td>${t.percentContribution.toFixed(2)}%</td>
              ${hasAliases ? `<td><small>${aliasText}</small></td>` : ''}
            </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  `;
  tableEl.classList.remove('hidden');

  const noteItems = [...result.notes];
  const fixedEntries = Object.entries(result.fixedFactors);
  if (fixedEntries.length) {
    noteItems.push(`Held constant: ${fixedEntries.map(([k, v]) => `${k} = ${v}`).join(', ')}.`);
  }
  if (noteItems.length) {
    notesEl.innerHTML = noteItems.map(n => `<li>${escHtml(n)}</li>`).join('');
    notesEl.classList.remove('hidden');
  } else {
    notesEl.classList.add('hidden');
  }
}

/* ------------------------------------------- Step 4: Multi-target Optimise */

function addOptTargetsFromInput() {
  const input = document.getElementById('opt-add-target-input');
  const raw = input?.value.trim() ?? '';

  if (raw === '') {
    const last = optRows.at(-1)?.target;
    const nextTarget = Number.isFinite(last) ? Number((last + 2).toFixed(1)) : 10;
    optRows.push({ target: nextTarget, result: null });
    renderOptTable();
    updateStepSummaries();
    return;
  }

  const parsed = raw
    .split(/[\s,;]+/)
    .map(Number)
    .filter(n => Number.isFinite(n) && n > 0);

  if (parsed.length === 0) {
    setStatus('Enter one or more positive target distances (e.g. 8, 10, 12).', 'error');
    return;
  }

  for (const t of parsed) optRows.push({ target: t, result: null });
  input.value = '';
  renderOptTable();
  updateStepSummaries();
  setStatus(`Added ${parsed.length} target${parsed.length === 1 ? '' : 's'} to Step 4.`, 'info');
}

function handleOptTableInput(e) {
  const input = e.target.closest('.opt-row-target');
  if (!input) return;
  const tr = input.closest('tr');
  const idx = Number(tr?.dataset.idx);
  if (!Number.isInteger(idx) || !optRows[idx]) return;
  const val = parseFloat(input.value);
  optRows[idx].target = Number.isFinite(val) ? val : NaN;
  optRows[idx].result = null;
  if (tr) {
    tr.classList.remove('opt-row-error');
    while (tr.cells.length > 2) tr.deleteCell(1);
    const removeCell = tr.cells[1];
    for (let i = 0; i < 7; i++) {
      const td = document.createElement('td');
      td.textContent = '—';
      tr.insertBefore(td, removeCell);
    }
  }
  updateStepSummaries();
}

function handleOptTableClick(e) {
  const btn = e.target.closest('.btn-remove-opt-row');
  if (!btn) return;
  const idx = Number(btn.closest('tr')?.dataset.idx);
  if (!Number.isInteger(idx)) return;
  optRows.splice(idx, 1);
  renderOptTable();
  updateStepSummaries();
}

function renderOptTable() {
  const tbody = document.getElementById('opt-tbody');
  if (!tbody) return;
  tbody.innerHTML = '';

  const frag = document.createDocumentFragment();
  optRows.forEach((row, idx) => {
    const tr = document.createElement('tr');
    tr.dataset.idx = idx;
    const r = row.result;

    const targetCell = `<td><input type="number" class="opt-row-target" step="0.5" min="0.5" max="50" value="${Number.isFinite(row.target) ? row.target : ''}" aria-label="Target distance"></td>`;
    const removeCell = `<td><button class="btn delete btn-sm btn-remove-opt-row" type="button">Remove</button></td>`;

    if (!r) {
      tr.innerHTML = `
        ${targetCell}
        <td>—</td><td>—</td><td>—</td><td>—</td><td>—</td>
        <td>—</td><td>—</td>
        ${removeCell}
      `;
    } else if (!r.ok) {
      tr.classList.add('opt-row-error');
      tr.innerHTML = `
        ${targetCell}
        <td colspan="7" class="opt-warn-text">${escHtml(r.reason)}</td>
        ${removeCell}
      `;
    } else {
      const s = r.selected.settings;
      const reachBadge = r.reachable
        ? ''
        : ' <span class="opt-warn-text" title="Outside fitted cube">(edge)</span>';
      const sdCell = r.selected.predictedSpread !== null
        ? `${r.selected.predictedSpread.toFixed(4)} m${r.strategy === 'robust' && r.spreadReductionPct !== null
            ? `<span class="spread-drop">-${r.spreadReductionPct.toFixed(1)}% vs fragile</span>`
            : ''}`
        : '—';
      tr.innerHTML = `
        ${targetCell}
        <td>${s.pullBackAngle.toFixed(1)}&deg;</td>
        <td>${s.stopAngle.toFixed(1)}&deg;</td>
        <td>${s.bungeePosition.toFixed(2)}</td>
        <td>${s.armHole.toFixed(2)}</td>
        <td>${s.pinElevation.toFixed(2)}</td>
        <td class="result-dist">${r.selected.predictedMean.toFixed(3)} m${reachBadge}</td>
        <td>${sdCell}</td>
        ${removeCell}
      `;
    }
    frag.appendChild(tr);
  });
  tbody.appendChild(frag);
}

function runMultiTargetOptimiser() {
  const msgEl = document.getElementById('opt-message');
  if (optRows.length === 0) {
    msgEl.textContent = 'Add at least one target distance row first.';
    msgEl.className = 'analysis-message warn';
    return false;
  }

  const targets = optRows.map(r => Number(r.target));
  if (targets.some(t => !Number.isFinite(t) || t <= 0)) {
    msgEl.textContent = 'Every target distance must be a positive number.';
    msgEl.className = 'analysis-message error';
    setStatus('Fix invalid target distances in Step 4.', 'error');
    return false;
  }

  const order = document.getElementById('analysis-model-select')?.value || 'auto';
  const meanAnalysis = analyzeCollectedShots(collectedShots, {
    order, response: 'mean', designMeta: executedDesignMeta
  });
  if (!meanAnalysis.ok || typeof meanAnalysis.predict !== 'function') {
    msgEl.textContent = meanAnalysis.ok
      ? 'Need a non-saturated mean distance model before optimising (run replicates in Step 2 or pick a smaller model in Step 3).'
      : meanAnalysis.reason;
    msgEl.className = 'analysis-message warn';
    return false;
  }

  const variationAnalysis = analyzeCollectedShots(collectedShots, {
    order: 'auto', response: 'variation', designMeta: executedDesignMeta
  });
  const strategy = document.getElementById('opt-strategy-select')?.value || 'robust';
  const results = optimizeMultipleTargets(meanAnalysis, variationAnalysis, targets, { strategy });

  results.forEach((res, i) => { optRows[i].result = res; });
  renderOptTable();
  updateStepSummaries();

  const unreachable = results.filter(r => r.ok && !r.reachable).length;
  const hasSpread = results.some(r => r.hasSpreadModel);
  const stratLabel = strategy === 'fragile' ? 'least repeatable (fragile)' : 'most repeatable (robust)';

  if (!hasSpread) {
    msgEl.textContent = `Optimised ${results.length} target${results.length === 1 ? '' : 's'} using the ${meanAnalysis.order} mean model only (no variation model — requires ≥ 2 replicates per setting with non-zero noise).${unreachable ? ` ${unreachable} target(s) hit the cube edge.` : ''}`;
    msgEl.className = 'analysis-message warn';
  } else {
    msgEl.textContent = `Optimised ${results.length} target${results.length === 1 ? '' : 's'} for ${stratLabel} settings using ${meanAnalysis.order} mean + ${variationAnalysis.order} ln(s) models.${unreachable ? ` ${unreachable} target(s) hit the cube edge.` : ''}`;
    msgEl.className = `analysis-message${unreachable ? ' warn' : ''}`;
  }

  setStatus(`Optimised ${results.length} target${results.length === 1 ? '' : 's'} in Step 4.`, unreachable ? 'warning' : 'success');
  return true;
}

function sendOptimisedToConfirm() {
  if (optRows.length > 0 && optRows.some(r => !r.result)) {
    if (!runMultiTargetOptimiser()) return;
  }
  const valid = optRows.filter(r => r.result?.ok);
  if (valid.length === 0) return;

  confirmRows = valid.map(row => {
    const sol = row.result.selected;
    const s = sol.settings;
    return {
      target: Number(row.target),
      settings: {
        pullBackAngle: Number(s.pullBackAngle.toFixed(1)),
        stopAngle: Number(s.stopAngle.toFixed(1)),
        bungeePosition: Number(s.bungeePosition.toFixed(2)),
        armHole: Number(s.armHole.toFixed(2)),
        pinElevation: Number(s.pinElevation.toFixed(2))
      },
      predictedMean: sol.predictedMean,
      predictedSpread: sol.predictedSpread,
      confirmation: null
    };
  });

  const banner = document.getElementById('confirm-summary-banner');
  if (banner) banner.classList.add('hidden');
  renderConfirmTable();
  updateStepSummaries();
  openStep(5, { scroll: true });
  setStatus(`Sent ${confirmRows.length} target setting${confirmRows.length === 1 ? '' : 's'} to Step 5: Confirm.`, 'success');
}

/* --------------------------------------------- Step 5: Multi-target Confirm */

function addManualConfirmRow() {
  confirmRows.push({
    target: selectedTarget() ?? 10,
    settings: {
      pullBackAngle: FACTOR_BOUNDS.pullBackAngle.default,
      stopAngle: FACTOR_BOUNDS.stopAngle.default,
      bungeePosition: FACTOR_BOUNDS.bungeePosition.default,
      armHole: FACTOR_BOUNDS.armHole.default,
      pinElevation: FACTOR_BOUNDS.pinElevation.default
    },
    predictedMean: null,
    predictedSpread: null,
    confirmation: null
  });
  renderConfirmTable();
  updateStepSummaries();
}

function handleConfirmTableInput(e) {
  const input = e.target.closest('input[data-field]');
  if (!input) return;
  const tr = input.closest('tr');
  const idx = Number(tr?.dataset.idx);
  if (!Number.isInteger(idx) || !confirmRows[idx]) return;
  const field = input.dataset.field;
  const val = parseFloat(input.value);
  if (field === 'target') {
    confirmRows[idx].target = Number.isFinite(val) ? val : null;
  } else {
    confirmRows[idx].settings[field] = Number.isFinite(val) ? val : NaN;
    confirmRows[idx].predictedMean = null;
    confirmRows[idx].predictedSpread = null;
    if (tr?.cells[6]) tr.cells[6].textContent = '—';
  }
  confirmRows[idx].confirmation = null;
  if (tr) {
    if (tr.cells[7]) tr.cells[7].textContent = '—';
    if (tr.cells[8]) tr.cells[8].textContent = '—';
    if (tr.cells[9]) tr.cells[9].textContent = '—';
  }
  updateStepSummaries();
}

function handleConfirmTableClick(e) {
  const btn = e.target.closest('.btn-remove-confirm-row');
  if (!btn) return;
  const idx = Number(btn.closest('tr')?.dataset.idx);
  if (!Number.isInteger(idx)) return;
  confirmRows.splice(idx, 1);
  renderConfirmTable();
  updateStepSummaries();
}

function renderConfirmTable() {
  const tbody = document.getElementById('confirm-tbody');
  if (!tbody) return;
  tbody.innerHTML = '';

  const numInput = (field, val, attrs, label) =>
    `<input type="number" data-field="${field}" ${attrs} value="${Number.isFinite(val) ? val : ''}" aria-label="${label}">`;

  const frag = document.createDocumentFragment();
  confirmRows.forEach((row, idx) => {
    const tr = document.createElement('tr');
    tr.dataset.idx = idx;
    const s = row.settings;
    const c = row.confirmation;

    let obsMean = '—';
    let obsSd = '—';
    let statusCell = '—';

    if (c) {
      if (!c.valid) {
        obsMean = '0.000 m';
        obsSd = '—';
        statusCell = '<span class="sig-badge confirm-dud">Dud launch</span>';
      } else {
        obsMean = c.halfWidth95 !== null
          ? `${c.observedMean.toFixed(3)} ± ${c.halfWidth95.toFixed(3)} m`
          : `${c.observedMean.toFixed(3)} m`;
        obsSd = c.observedSd !== null
          ? `${c.observedSd.toFixed(4)} m (${c.cv !== null ? c.cv.toFixed(2) : '—'}%)`
          : '—';

        if (c.targetBias !== null) {
          const hit = c.targetInCi === true || Math.abs(c.targetBias) <= 0.1;
          const sign = c.targetBias >= 0 ? '+' : '';
          statusCell = hit
            ? `<span class="sig-badge confirm-pass">✓ Hit (${sign}${c.targetBias.toFixed(3)} m)</span>`
            : `<span class="sig-badge confirm-miss">Δ ${sign}${c.targetBias.toFixed(3)} m</span>`;
        } else {
          statusCell = '<span class="sig-badge active">Done</span>';
        }
      }
    }

    tr.innerHTML = `
      <td>${numInput('target', row.target, 'step="0.5" min="0.5" max="50"', 'Target')}</td>
      <td>${numInput('pullBackAngle', s.pullBackAngle, `step="any" min="${FACTOR_BOUNDS.pullBackAngle.min}" max="${FACTOR_BOUNDS.pullBackAngle.max}"`, 'Pull-back')}</td>
      <td>${numInput('stopAngle', s.stopAngle, `step="any" min="${FACTOR_BOUNDS.stopAngle.min}" max="${FACTOR_BOUNDS.stopAngle.max}"`, 'Stop')}</td>
      <td>${numInput('bungeePosition', s.bungeePosition, `step="any" min="${FACTOR_BOUNDS.bungeePosition.min}" max="${FACTOR_BOUNDS.bungeePosition.max}"`, 'Bungee')}</td>
      <td>${numInput('armHole', s.armHole, `step="any" min="${FACTOR_BOUNDS.armHole.min}" max="${FACTOR_BOUNDS.armHole.max}"`, 'Arm Hole')}</td>
      <td>${numInput('pinElevation', s.pinElevation, `step="any" min="${FACTOR_BOUNDS.pinElevation.min}" max="${FACTOR_BOUNDS.pinElevation.max}"`, 'Pin Elevation')}</td>
      <td>${row.predictedMean !== null ? `${row.predictedMean.toFixed(3)} m` : '—'}</td>
      <td class="result-dist">${obsMean}</td>
      <td>${obsSd}</td>
      <td>${statusCell}</td>
      <td><button class="btn delete btn-sm btn-remove-confirm-row" type="button">Remove</button></td>
    `;
    frag.appendChild(tr);
  });
  tbody.appendChild(frag);
}

function runConfirmationsUI() {
  if (confirmRows.length === 0) {
    setStatus('Add at least one row (or send targets from Step 4) before confirming.', 'error');
    return;
  }

  const repInput = document.getElementById('confirm-replicates-input');
  const replicates = clamp(parseInt(repInput?.value, 10) || 30, 1, 100);
  if (repInput) repInput.value = replicates;

  const seedRaw = document.getElementById('confirm-seed-input')?.value.trim() ?? '';
  let seed = null;
  if (seedRaw !== '') {
    const parsed = Number(seedRaw);
    if (!Number.isFinite(parsed)) {
      setStatus('Confirmation seed must be a number (or leave blank for random).', 'error');
      return;
    }
    seed = parsed;
  }

  // Validate and clamp factor settings in each confirmation row.
  let clamped = 0;
  for (const row of confirmRows) {
    for (const [key, b] of Object.entries(FACTOR_BOUNDS)) {
      const val = Number(row.settings[key]);
      if (!Number.isFinite(val)) {
        setStatus('Every confirmation row must have valid numeric settings.', 'error');
        return;
      }
      const bounded = clamp(val, b.min, b.max);
      if (bounded !== val) clamped++;
      row.settings[key] = bounded;
    }
  }

  const noiseScale = selectedNoiseScale();
  const results = runConfirmationBatch(confirmRows, { replicates, seed, noiseScale });
  results.forEach((c, i) => { confirmRows[i].confirmation = c; });

  renderConfirmTable();
  updateStepSummaries();

  const totalShots = confirmRows.length * replicates;
  const withTarget = results.filter(c => c.targetBias !== null && c.valid);
  const mae = withTarget.length
    ? withTarget.reduce((s, c) => s + Math.abs(c.targetBias), 0) / withTarget.length
    : null;
  const withSd = results.filter(c => c.observedSd !== null && c.valid);
  const avgSd = withSd.length
    ? withSd.reduce((s, c) => s + c.observedSd, 0) / withSd.length
    : null;

  const banner = document.getElementById('confirm-summary-banner');
  if (banner) {
    const bits = [`Confirmed ${results.length} target${results.length === 1 ? '' : 's'} (${totalShots} isolated shots at Noise ${noiseScale}x${seed !== null ? `, Seed ${seed}` : ''}).`];
    if (mae !== null) bits.push(`Mean |error vs target| = ${mae.toFixed(3)} m.`);
    if (avgSd !== null) bits.push(`Average observed SD = ${avgSd.toFixed(4)} m.`);
    bits.push('Step 2 DOE data was not modified.');
    banner.textContent = bits.join(' ');
    banner.className = 'analysis-message';
    banner.classList.remove('hidden');
  }

  const clampNote = clamped ? ` ${clamped} out-of-range value${clamped === 1 ? ' was' : 's were'} clamped.` : '';
  setStatus(`Confirmed ${results.length} target${results.length === 1 ? '' : 's'} (${totalShots} shots).${clampNote}`, clamped ? 'warning' : 'success');
}

const CONFIRM_HEADERS = [
  'Target_m', 'Pull_Angle_deg', 'Stop_Angle_deg', 'Bungee_Pos', 'Arm_Hole', 'Pin_Elevation',
  'Pred_Mean_m', 'Pred_SD_m', 'n', 'Obs_Mean_m', 'CI95_HalfWidth_m', 'Obs_SD_m',
  'CV_pct', 'Target_Bias_m', 'Target_In_95CI'
];

function confirmExportRows() {
  return confirmRows
    .filter(r => r.confirmation)
    .map(r => {
      const s = r.settings;
      const c = r.confirmation;
      return [
        c.target ?? '', s.pullBackAngle, s.stopAngle, s.bungeePosition, s.armHole, s.pinElevation,
        r.predictedMean !== null ? r.predictedMean.toFixed(3) : '',
        r.predictedSpread !== null ? r.predictedSpread.toFixed(4) : '',
        c.n, c.observedMean.toFixed(3),
        c.halfWidth95 !== null ? c.halfWidth95.toFixed(3) : '',
        c.observedSd !== null ? c.observedSd.toFixed(4) : '',
        c.cv !== null ? c.cv.toFixed(2) : '',
        c.targetBias !== null ? c.targetBias.toFixed(3) : '',
        c.targetInCi === null ? '' : String(c.targetInCi)
      ];
    });
}

function exportConfirmationsToCSV() {
  const rows = confirmExportRows();
  if (rows.length === 0) {
    setStatus('No confirmation results to export - run Step 5 first.', 'error');
    return;
  }
  const csv = [CONFIRM_HEADERS.join(','), ...rows.map(r => r.join(','))].join('\n');
  downloadCsv(csv, `catapult_confirm_${new Date().toISOString().slice(0, 10)}.csv`);
  setStatus(`Exported ${rows.length} confirmation target rows to CSV.`, 'success');
}

async function copyConfirmationsToClipboard() {
  const rows = confirmExportRows();
  if (rows.length === 0) {
    setStatus('No confirmation results to copy - run Step 5 first.', 'error');
    return;
  }
  const tsv = [CONFIRM_HEADERS.join('\t'), ...rows.map(r => r.join('\t'))].join('\n');
  if (await copyToClipboard(tsv)) {
    setStatus(`Copied ${rows.length} confirmation rows (tab-separated) to the clipboard.`, 'success');
  } else {
    setStatus('This browser blocked clipboard access. Use Export CSV instead.', 'error');
  }
}

/* -------------------------------------------------------------- data export */

const EXPORT_HEADERS = [
  'Batch', 'Config_ID', 'Replicate', 'Noise_Scale',
  'Pull_Angle_deg', 'Stop_Angle_deg', 'Bungee_Pos', 'Arm_Hole', 'Pin_Elevation',
  'A_coded', 'B_coded', 'C_coded', 'D_coded', 'E_coded',
  'Distance_m', 'Predicted_Sigma_m', 'Release_Velocity_mps', 'Launch_Angle_deg'
];

function exportRows() {
  return collectedShots.map(s => {
    const coded = encode(s.config, codingLevels).map(v => formatCompactNum(v, 4));
    return [
      s.batch, s.config.id, s.rep, s.noiseScale,
      s.config.pullBackAngle, s.config.stopAngle, s.config.bungeePosition,
      s.config.armHole, s.config.pinElevation,
      ...coded,
      s.distance.toFixed(3), s.sigma.toFixed(3),
      s.launch.releaseVelocity.toFixed(2), s.launch.launchAngleDeg.toFixed(2)
    ];
  });
}

function downloadCsv(csv, filename) {
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function exportResultsToCSV() {
  if (collectedShots.length === 0) {
    setStatus('No results to export - run a batch in Step 2 first.', 'error');
    return;
  }
  const csv = [EXPORT_HEADERS.join(','), ...exportRows().map(r => r.join(','))].join('\n');
  downloadCsv(csv, `catapult_doe_${new Date().toISOString().slice(0, 10)}.csv`);
  setStatus(`Exported ${collectedShots.length} shots to CSV.`, 'success');
}

async function copyToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await Promise.race([
        navigator.clipboard.writeText(text),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), 1500))
      ]);
      return true;
    } catch {
      // Fall through to legacy path.
    }
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.cssText = 'position:fixed;top:-1000px;left:0;opacity:0';
  document.body.appendChild(textarea);
  textarea.select();
  textarea.setSelectionRange(0, text.length);

  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  }
  textarea.remove();
  return copied;
}

async function copyResultsToClipboard() {
  if (collectedShots.length === 0) {
    setStatus('No results to copy - run a batch in Step 2 first.', 'error');
    return;
  }
  const tsv = [EXPORT_HEADERS.join('\t'), ...exportRows().map(r => r.join('\t'))].join('\n');
  setStatus('Copying...', 'info');
  if (await copyToClipboard(tsv)) {
    setStatus(`Copied ${collectedShots.length} shots (tab-separated) to the clipboard.`, 'success');
  } else {
    setStatus('This browser blocked clipboard access. Use Export CSV instead - it saves the same data as a file.', 'error');
  }
}

async function copySummaryToClipboard() {
  const target = selectedTarget();
  const rows = summarizeByConfig(collectedShots, target);
  if (rows.length === 0) {
    setStatus('No summary rows to copy - run a batch in Step 2 first.', 'error');
    return;
  }
  const headers = [
    'Config_IDs', 'Pull_Angle_deg', 'Stop_Angle_deg', 'Bungee_Pos',
    'Arm_Hole', 'Pin_Elevation', 'n', 'Mean_m', 'Observed_SD_m', 'CV_pct',
    'Predicted_Sigma_m', ...(target !== null ? ['Vs_Target_m'] : [])
  ];
  const lines = rows.map(r => [
    r.ids.join(' '), r.settings.pullBackAngle, r.settings.stopAngle,
    r.settings.bungeePosition, r.settings.armHole, r.settings.pinElevation,
    r.n, r.mean.toFixed(3), r.sd === null ? '' : r.sd.toFixed(4),
    r.cv === null ? '' : r.cv.toFixed(2), r.predictedSigma.toFixed(3),
    ...(target !== null ? [r.targetError.toFixed(3)] : [])
  ].join('\t'));

  if (await copyToClipboard([headers.join('\t'), ...lines].join('\n'))) {
    setStatus(`Copied ${rows.length} configuration summary rows (tab-separated) to the clipboard.`, 'success');
  } else {
    setStatus('This browser blocked clipboard access. Use Export CSV instead.', 'error');
  }
}
