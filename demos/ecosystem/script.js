(() => {
  'use strict';

  const G = 0, GY = 1, R = 2, RY = 3, B = 4, BY = 5;
  const DIRS = [
    [-1, -1], [0, -1], [1, -1],
    [-1, 0],           [1, 0],
    [-1, 1],  [0, 1],  [1, 1],
  ];
  // Flat-top odd-q hex neighbors: [even cols, odd cols]
  const HEX_DIRS = [
    [[1, 0], [1, -1], [0, -1], [-1, -1], [-1, 0], [0, 1]],
    [[1, 1], [1, 0], [0, -1], [-1, 0], [-1, 1], [0, 1]],
  ];
  const SQRT3 = Math.sqrt(3);
  const COLORS = {
    [G]: [34, 197, 94], [GY]: [134, 239, 172],
    [R]: [239, 68, 68], [RY]: [252, 165, 165],
    [B]: [59, 130, 246], [BY]: [147, 197, 253],
  };
  const HEX = {
    green: '#22c55e', greenY: '#86efac',
    red: '#ef4444', redY: '#fca5a5',
    blue: '#3b82f6', blueY: '#93c5fd',
  };
  const MAX_STACK = 4;
  const MIN_PAUSE_MS = 0;

  const $ = (id) => document.getElementById(id);
  const worldCanvas = $('world');
  const worldHexCanvas = $('world-hex');
  const hexCtx = worldHexCanvas.getContext('2d', { alpha: false });
  // Prefer WebGL for GPU-scaled display; fall back to Canvas2D
  const gl = worldCanvas.getContext('webgl', {
    alpha: false, antialias: false, preserveDrawingBuffer: false, powerPreference: 'high-performance',
  }) || worldCanvas.getContext('experimental-webgl', {
    alpha: false, antialias: false, preserveDrawingBuffer: false,
  });
  const wctx = gl ? null : worldCanvas.getContext('2d', { alpha: false, desynchronized: true });
  const useGPU = !!gl;
  const btnStart = $('btn-start');
  const btnPause = $('btn-pause');
  const btnStep = $('btn-step');
  const btnReset = $('btn-reset');
  const tickMsInput = $('cfg-tick-ms');
  const tickSlider = $('cfg-tick-slider');

  let cfg = null;
  let gridW = 0;
  let gridH = 0;
  let agents = [];
  let occupancy = null;
  let turn = 0;
  let running = false;
  let timer = null;
  let activeColors = { green: true, red: true, blue: true };
  let inited = false;

  // Reused render buffers (avoids GC thrash that slows the page over time)
  let worldImg = null;
  let worldPriority = null;
  let sortedAgents = [];
  let cellCounts = null;
  let cellOffsets = null;

  let configLocked = false;
  let cellBestType = null;
  let gpu = null; // WebGL helpers
  let gridRGBA = null;
  let isHex = false;
  let hexRadius = 0;
  let hexCenterX = 0;
  let hexCenterY = 0;
  let hexCenterCube = { q: 0, r: 0, s: 0 };
  let validHexCells = null; // Uint8Array 1 = inside hexagonal board
  let validHexList = []; // list of cell indices inside the hex board
  let validHexCount = 0;

  const hist = {
    green: [], greenA: [], greenY: [],
    red: [], redA: [], redY: [],
    blue: [], blueA: [], blueY: [],
    eatenG: [], eatenByR: [], eatenByB: [],
    blueAteGreen: [], blueAteRed: [],
    diedR: [], diedB: [],
  };

  function num(id, def) {
    const el = $(id);
    if (!el) return def;
    const v = parseFloat(el.value);
    return Number.isFinite(v) ? v : def;
  }

  function setDisabled(el, disabled) {
    if (!el) return;
    el.disabled = disabled;
    const wrap = el.closest('label, .pct-row');
    if (wrap) wrap.classList.toggle('is-disabled', disabled);
  }

  function updateDependentFields() {
    const spont = $('cfg-g-spontaneous').checked;
    const immortal = $('cfg-b-immortal').checked;
    const rTurns = $('cfg-r-repro-turns') && $('cfg-r-repro-turns').checked;
    const bTurns = $('cfg-b-repro-turns') && $('cfg-b-repro-turns').checked;

    // Herbivores: spontaneous ↔ breeding are mutually exclusive
    setDisabled($('cfg-g-repro'), configLocked || spont);
    setDisabled($('cfg-g-mature'), configLocked || spont);
    setDisabled($('cfg-g-spawn-pct'), configLocked || !spont);

    // Foxes: show either eats or timer reproduction
    const lblREats = $('lbl-r-eats');
    const lblRRepro = $('lbl-r-repro');
    if (lblREats) lblREats.hidden = rTurns;
    if (lblRRepro) lblRRepro.hidden = !rTurns;
    setDisabled($('cfg-r-eats'), configLocked || rTurns);
    setDisabled($('cfg-r-repro'), configLocked || !rTurns);
    setDisabled($('cfg-r-repro-turns'), configLocked);

    // Hunters: immortal disables reproduce / starve / mature
    const lblBEats = $('lbl-b-eats');
    const lblBRepro = $('lbl-b-repro');
    if (lblBEats) lblBEats.hidden = bTurns;
    if (lblBRepro) lblBRepro.hidden = !bTurns;
    setDisabled($('cfg-b-repro-turns'), configLocked || immortal);
    setDisabled($('cfg-b-eats'), configLocked || immortal || bTurns);
    setDisabled($('cfg-b-repro'), configLocked || immortal || !bTurns);
    setDisabled($('cfg-b-starve'), configLocked || immortal);
    setDisabled($('cfg-b-mature'), configLocked || immortal);
  }

  function enforceReproVsStarve(reproId, starveId) {
    const reproEl = $(reproId);
    const starveEl = $(starveId);
    if (!reproEl || !starveEl) return;
    const starve = Math.max(0, Math.round(num(starveId, 0)));
    const minRepro = starve + 1;
    let repro = Math.max(1, Math.round(num(reproId, minRepro)));
    if (repro <= starve) {
      repro = minRepro;
      reproEl.value = String(repro);
    }
    reproEl.min = String(minRepro);
  }

  function syncPredatorReproConstraints() {
    if ($('cfg-r-repro-turns') && $('cfg-r-repro-turns').checked) {
      enforceReproVsStarve('cfg-r-repro', 'cfg-r-starve');
    }
    if ($('cfg-b-repro-turns') && $('cfg-b-repro-turns').checked) {
      enforceReproVsStarve('cfg-b-repro', 'cfg-b-starve');
    }
  }

  $('cfg-g-spontaneous').addEventListener('change', () => {
    updateDependentFields();
    if (!inited) {
      const c = readConfig();
      activeColors = {
        green: c.pGreen > 0 || c.gSpontaneous,
        red: c.pRed > 0,
        blue: c.pBlue > 0,
      };
      updateLegend();
    }
  });
  $('cfg-b-immortal').addEventListener('change', () => {
    updateDependentFields();
    updateLegend();
  });

  ['cfg-r-repro-turns', 'cfg-b-repro-turns'].forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('change', () => {
      syncPredatorReproConstraints();
      updateDependentFields();
    });
  });
  ['cfg-r-starve', 'cfg-r-repro', 'cfg-b-starve', 'cfg-b-repro'].forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('change', () => {
      syncPredatorReproConstraints();
    });
  });

  syncPredatorReproConstraints();
  updateDependentFields();

  ['cfg-g-mature', 'cfg-r-mature', 'cfg-b-mature', 'cfg-p-green', 'cfg-p-red', 'cfg-p-blue'].forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('change', () => {
      if (inited && configLocked) return;
      const c = cfg || readConfig();
      if (!cfg) {
        activeColors = {
          green: c.pGreen > 0 || c.gSpontaneous,
          red: c.pRed > 0,
          blue: c.pBlue > 0,
        };
      }
      updateLegend();
    });
  });

  function readTickMs() {
    return Math.max(MIN_PAUSE_MS, Math.min(5000, Math.round(num('cfg-tick-ms', 100))));
  }

  function syncTickControls(ms) {
    tickMsInput.value = String(ms);
    const clamped = Math.max(0, Math.min(2000, ms));
    tickSlider.value = String(clamped);
    if (cfg) cfg.tickMs = ms;
  }

  tickSlider.addEventListener('input', () => {
    syncTickControls(parseInt(tickSlider.value, 10));
  });
  tickMsInput.addEventListener('change', () => {
    syncTickControls(readTickMs());
  });

  function readConfig() {
    syncPredatorReproConstraints();
    const rReproMode = ($('cfg-r-repro-turns') && $('cfg-r-repro-turns').checked) ? 'turns' : 'eats';
    const bReproMode = ($('cfg-b-repro-turns') && $('cfg-b-repro-turns').checked) ? 'turns' : 'eats';
    const rStarve = Math.max(0, Math.round(num('cfg-r-starve', 20)));
    const bStarve = Math.max(0, Math.round(num('cfg-b-starve', 30)));
    let rRepro = Math.max(1, Math.round(num('cfg-r-repro', rStarve + 1)));
    let bRepro = Math.max(1, Math.round(num('cfg-b-repro', bStarve + 1)));
    if (rReproMode === 'turns' && rRepro <= rStarve) rRepro = rStarve + 1;
    if (bReproMode === 'turns' && bRepro <= bStarve) bRepro = bStarve + 1;
    return {
      width: Math.max(10, Math.min(1000, Math.round(num('cfg-width', 500)))),
      height: Math.max(10, Math.min(1000, Math.round(num('cfg-height', 500)))),
      shape: ($('cfg-shape') && $('cfg-shape').value === 'hex') ? 'hex' : 'square',
      history: Math.max(10, Math.min(5000, Math.round(num('cfg-history', 600)))),
      tickMs: readTickMs(),
      labelGreen: $('cfg-label-green').value.trim() || 'Rabbits',
      labelRed: $('cfg-label-red').value.trim() || 'Foxes',
      labelBlue: $('cfg-label-blue').value.trim() || 'Hunters',
      pGreen: Math.max(0, num('cfg-p-green', 20)) / 100,
      pRed: Math.max(0, num('cfg-p-red', 5)) / 100,
      pBlue: Math.max(0, num('cfg-p-blue', 0.1)) / 100,
      gRepro: Math.max(0, Math.round(num('cfg-g-repro', 5))),
      gMature: Math.max(0, Math.round(num('cfg-g-mature', 0))),
      gSpontaneous: $('cfg-g-spontaneous').checked,
      gSpawnPct: Math.max(0, num('cfg-g-spawn-pct', 0.5)) / 100,
      rReproMode,
      rEats: Math.max(0, Math.round(num('cfg-r-eats', 3))),
      rRepro,
      rStarve,
      rMature: Math.max(0, Math.round(num('cfg-r-mature', 0))),
      bReproMode,
      bEats: Math.max(0, Math.round(num('cfg-b-eats', 5))),
      bRepro,
      bStarve,
      bMature: Math.max(0, Math.round(num('cfg-b-mature', 0))),
      bImmortal: $('cfg-b-immortal').checked,
    };
  }

  function applyLabels() {
    const c = cfg || readConfig();
    document.querySelectorAll('.dyn-green').forEach((el) => { el.textContent = c.labelGreen; });
    document.querySelectorAll('.dyn-red').forEach((el) => { el.textContent = c.labelRed; });
    document.querySelectorAll('.dyn-blue').forEach((el) => { el.textContent = c.labelBlue; });
    const gr = $('label-green-ref');
    const rr = $('label-red-ref');
    const br = $('label-blue-ref');
    if (gr) gr.textContent = c.labelGreen.toLowerCase();
    if (rr) rr.textContent = c.labelRed.toLowerCase();
    if (br) br.textContent = c.labelBlue.toLowerCase();
    updateLegend();
  }

  function updateLegend() {
    const el = $('board-legend');
    if (!el) return;
    const c = cfg || readConfig();
    const colors = activeColors;
    // Prefer live config for mature/immortal/spontaneous when not mid-run with locked cfg fields
    const gMature = c.gMature;
    const rMature = c.rMature;
    const bMature = c.bMature;
    const gSpontaneous = c.gSpontaneous;
    const bImmortal = c.bImmortal;

    const parts = [];
    if (colors.green) {
      parts.push(`<span><i class="dot g"></i> Adult ${esc(c.labelGreen)}</span>`);
      if (gMature > 0 && !gSpontaneous) {
        parts.push(`<span><i class="dot gl"></i> Young ${esc(c.labelGreen)}</span>`);
      }
    }
    if (colors.red) {
      parts.push(`<span><i class="dot r"></i> Adult ${esc(c.labelRed)}</span>`);
      if (rMature > 0) {
        parts.push(`<span><i class="dot rl"></i> Young ${esc(c.labelRed)}</span>`);
      }
    }
    if (colors.blue) {
      parts.push(`<span><i class="dot b"></i> Adult ${esc(c.labelBlue)}</span>`);
      if (bMature > 0 && !bImmortal) {
        parts.push(`<span><i class="dot bl"></i> Young ${esc(c.labelBlue)}</span>`);
      }
    }
    el.innerHTML = parts.join('');
  }

  function esc(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  ['cfg-label-green', 'cfg-label-red', 'cfg-label-blue'].forEach((id) => {
    $(id).addEventListener('input', () => {
      if (cfg) {
        cfg.labelGreen = $('cfg-label-green').value.trim() || 'Rabbits';
        cfg.labelRed = $('cfg-label-red').value.trim() || 'Foxes';
        cfg.labelBlue = $('cfg-label-blue').value.trim() || 'Hunters';
      }
      applyLabels();
      drawAllCharts();
    });
  });

  function makeAgent(x, y, type) {
    return { x, y, type, age: 0, hunger: 0, eats: 0, reproTimer: 0, cell: y * gridW + x, dead: false };
  }

  function idx(x, y) { return y * gridW + x; }

  // Horizontal wrap left↔right; vertical edges are walls (no top↔bottom wrap)
  function wrapX(v) {
    if (v < 0) return v + gridW;
    if (v >= gridW) return v - gridW;
    return v;
  }
  function wrapY(v) {
    if (v < 0) return 0;
    if (v >= gridH) return gridH - 1;
    return v;
  }

  function oddqToCube(col, row) {
    const q = col;
    const r = row - ((col - (col & 1)) >> 1);
    return { q, r, s: -q - r };
  }

  function cubeDistance(a, b) {
    return (Math.abs(a.q - b.q) + Math.abs(a.r - b.r) + Math.abs(a.s - b.s)) / 2;
  }

  function inHexBoard(x, y) {
    if (!isHex) return true;
    if (x < 0 || y < 0 || x >= gridW || y >= gridH) return false;
    return validHexCells[idx(x, y)] === 1;
  }

  function rebuildHexBoardMask() {
    validHexList = [];
    const cells = cellCount();
    validHexCells = new Uint8Array(cells);
    hexCenterX = Math.floor((gridW - 1) / 2);
    hexCenterY = Math.floor((gridH - 1) / 2);
    hexRadius = Math.max(0, Math.floor((Math.min(gridW, gridH) - 1) / 2));
    hexCenterCube = oddqToCube(hexCenterX, hexCenterY);
    for (let y = 0; y < gridH; y++) {
      for (let x = 0; x < gridW; x++) {
        const c = idx(x, y);
        if (cubeDistance(oddqToCube(x, y), hexCenterCube) <= hexRadius) {
          validHexCells[c] = 1;
          validHexList.push(c);
        }
      }
    }
    validHexCount = validHexList.length;
  }

  function cellCount() { return gridW * gridH; }

  function clearHistory() {
    Object.keys(hist).forEach((k) => { hist[k] = []; });
  }

  function ensureCellBuffers() {
    const cells = cellCount();
    if (!cellCounts || cellCounts.length !== cells) {
      cellCounts = new Uint32Array(cells);
      cellOffsets = new Uint32Array(cells);
    } else {
      cellCounts.fill(0);
    }
  }

  function initWorld() {
    cfg = readConfig();
    applyLabels();
    updateChartsTitle();
    gridW = cfg.width;
    gridH = cfg.height;
    isHex = cfg.shape === 'hex';
    agents = [];
    occupancy = new Uint8Array(cellCount());
    turn = 0;
    clearHistory();
    ensureCellBuffers();
    worldImg = null;
    worldPriority = null;
    if (gpu) { gpu.texW = 0; gpu.texH = 0; }
    if (isHex) rebuildHexBoardMask();
    else {
      validHexCells = null;
      validHexList = [];
      validHexCount = cellCount();
    }
    activeColors = {
      green: cfg.pGreen > 0 || cfg.gSpontaneous,
      red: cfg.pRed > 0,
      blue: cfg.pBlue > 0,
    };
    updateLegend();
    updateWorldCanvasMode();

    if (isHex) {
      for (let i = 0; i < validHexList.length; i++) {
        const c = validHexList[i];
        const x = c % gridW;
        const y = (c / gridW) | 0;
        let n = 0;
        if (Math.random() < cfg.pGreen && n < MAX_STACK) {
          agents.push(makeAgent(x, y, G)); n++;
        }
        if (Math.random() < cfg.pRed && n < MAX_STACK) {
          agents.push(makeAgent(x, y, R)); n++;
        }
        if (Math.random() < cfg.pBlue && n < MAX_STACK) {
          agents.push(makeAgent(x, y, B)); n++;
        }
        occupancy[c] = n;
      }
    } else {
      for (let y = 0; y < gridH; y++) {
        for (let x = 0; x < gridW; x++) {
          let n = 0;
          if (Math.random() < cfg.pGreen && n < MAX_STACK) {
            agents.push(makeAgent(x, y, G)); n++;
          }
          if (Math.random() < cfg.pRed && n < MAX_STACK) {
            agents.push(makeAgent(x, y, R)); n++;
          }
          if (Math.random() < cfg.pBlue && n < MAX_STACK) {
            agents.push(makeAgent(x, y, B)); n++;
          }
          occupancy[idx(x, y)] = n;
        }
      }
    }

    inited = true;
    updateChartVisibility();
    recordStats(0, 0, 0, 0, 0, 0, 0);
    drawWorld();
    drawAllCharts();
    updateStatUI(0, 0, 0);
  }

  function updateWorldCanvasMode() {
    if (isHex) {
      worldCanvas.hidden = true;
      worldHexCanvas.hidden = false;
    } else {
      worldCanvas.hidden = false;
      worldHexCanvas.hidden = true;
    }
  }

  function countTypes() {
    let g = 0, ga = 0, gy = 0, r = 0, ra = 0, ry = 0, b = 0, ba = 0, by = 0;
    for (let i = 0; i < agents.length; i++) {
      switch (agents[i].type) {
        case G: g++; ga++; break;
        case GY: g++; gy++; break;
        case R: r++; ra++; break;
        case RY: r++; ry++; break;
        case B: b++; ba++; break;
        case BY: b++; by++; break;
      }
    }
    return { g, ga, gy, r, ra, ry, b, ba, by };
  }

  function pushHist(arr, v) {
    arr.push(v);
    const max = (cfg && cfg.history) || Math.max(10, Math.round(num('cfg-history', 600)));
    while (arr.length > max) arr.shift();
  }

  function updateChartsTitle() {
    const el = $('charts-title');
    if (!el) return;
    const n = (cfg && cfg.history) || Math.max(10, Math.round(num('cfg-history', 600)));
    el.textContent = `Population history (last ${n} turns)`;
  }

  function recordStats(eatenG, eatenByR, eatenByB, blueAteGreen, blueAteRed, diedR, diedB) {
    const c = countTypes();
    pushHist(hist.green, c.g);
    pushHist(hist.greenA, c.ga);
    pushHist(hist.greenY, c.gy);
    pushHist(hist.red, c.r);
    pushHist(hist.redA, c.ra);
    pushHist(hist.redY, c.ry);
    pushHist(hist.blue, c.b);
    pushHist(hist.blueA, c.ba);
    pushHist(hist.blueY, c.by);
    pushHist(hist.eatenG, eatenG);
    pushHist(hist.eatenByR, eatenByR);
    pushHist(hist.eatenByB, eatenByB);
    pushHist(hist.blueAteGreen, blueAteGreen);
    pushHist(hist.blueAteRed, blueAteRed);
    pushHist(hist.diedR, diedR);
    pushHist(hist.diedB, diedB);
  }

  function updateStatUI(eaten, died, dt) {
    const c = countTypes();
    const pixels = isHex && validHexCount > 0
      ? validHexCount
      : (gridW > 0 && gridH > 0 ? gridW * gridH : 1);
    const pct = (n) => ((n / pixels) * 100).toFixed(2) + '%';

    $('st-green').textContent = c.g;
    $('st-green-a').textContent = c.ga;
    $('st-green-y').textContent = c.gy;
    $('st-green-pct').textContent = pct(c.g);
    $('st-red').textContent = c.r;
    $('st-red-a').textContent = c.ra;
    $('st-red-y').textContent = c.ry;
    $('st-red-pct').textContent = pct(c.r);
    $('st-blue').textContent = c.b;
    $('st-blue-a').textContent = c.ba;
    $('st-blue-y').textContent = c.by;
    $('st-blue-pct').textContent = pct(c.b);
    $('st-pixels').textContent = gridW > 0
      ? (isHex
        ? `hex ${gridW}×${gridH} · ${pixels.toLocaleString()} cells`
        : `${gridW}×${gridH} (${pixels.toLocaleString()})`)
      : '—';
    $('st-turn').textContent = turn;
    $('st-ms').textContent = dt != null ? Number(dt).toFixed(1) : '—';
    $('st-eaten').textContent = eaten;
    $('st-died').textContent = died;
  }

  function maxOf(arr) {
    let m = 1;
    for (let i = 0; i < arr.length; i++) if (arr[i] > m) m = arr[i];
    return m;
  }

  // Linear counting-sort by cell (O(n + occupied) — only scan cells that have agents)
  function sortAgentsByCell() {
    const n = agents.length;
    if (n <= 1) return;
    const cells = cellCount();
    ensureCellBuffers();

    for (let i = 0; i < n; i++) cellCounts[agents[i].cell]++;

    // Build dense prefix only over touched cells via a compact pass on agents' unique keys
    // Full prefix over all cells is fine up to ~500²; for larger grids use agent-driven offsets.
    if (cells <= 300000) {
      let sum = 0;
      for (let c = 0; c < cells; c++) {
        const v = cellCounts[c];
        if (v) {
          cellOffsets[c] = sum;
          sum += v;
          cellCounts[c] = 0;
        }
      }
    } else {
      // Sparse: sort a copy of keys then assign offsets
      const keys = new Uint32Array(n);
      for (let i = 0; i < n; i++) keys[i] = agents[i].cell;
      keys.sort();
      let sum = 0;
      let prev = 0xffffffff;
      for (let i = 0; i < n; i++) {
        const c = keys[i];
        if (c !== prev) {
          cellOffsets[c] = sum;
          sum += cellCounts[c];
          cellCounts[c] = 0;
          prev = c;
        }
      }
    }

    if (sortedAgents.length < n) sortedAgents.length = n;
    for (let i = 0; i < n; i++) {
      const a = agents[i];
      const c = a.cell;
      sortedAgents[cellOffsets[c] + cellCounts[c]++] = a;
    }
    for (let i = 0; i < n; i++) agents[i] = sortedAgents[i];
  }

  function step() {
    const t0 = performance.now();
    if (!cfg || !occupancy) return 0;

    // --- Move (left↔right wrap on square; hex board has hex walls; max 4 per cell)
    for (let i = 0; i < agents.length; i++) {
      const a = agents[i];
      let nx;
      let ny;
      if (isHex) {
        const dirs = HEX_DIRS[a.x & 1];
        const d = dirs[(Math.random() * 6) | 0];
        nx = a.x + d[0];
        ny = a.y + d[1];
        // Hex map: no wrap — stay if neighbor is outside the hexagonal board
        if (!inHexBoard(nx, ny)) continue;
      } else {
        const d = DIRS[(Math.random() * 8) | 0];
        nx = wrapX(a.x + d[0]);
        ny = wrapY(a.y + d[1]);
      }
      const ni = idx(nx, ny);
      const oi = a.cell;
      if (occupancy[ni] < MAX_STACK) {
        occupancy[oi]--;
        occupancy[ni]++;
        a.x = nx;
        a.y = ny;
        a.cell = ni;
      }
    }

    sortAgentsByCell();

    let eatenG = 0, eatenByR = 0, eatenByB = 0;
    let blueAteGreen = 0, blueAteRed = 0;
    let i = 0;
    const n = agents.length;
    while (i < n) {
      const key = agents[i].cell;
      let j = i + 1;
      while (j < n && agents[j].cell === key) j++;

      let hasGreen = false, hasRed = false, hasBlue = false;
      for (let k = i; k < j; k++) {
        const t = agents[k].type;
        if (t === G || t === GY) hasGreen = true;
        else if (t === R || t === RY) hasRed = true;
        else hasBlue = true;
      }

      // Reds eat greens; blues eat greens and reds (hypercarnivores)
      const greensEatenHere = hasGreen && (hasRed || hasBlue);

      if (greensEatenHere) {
        for (let k = i; k < j; k++) {
          const a = agents[k];
          if (a.type === G || a.type === GY) {
            a.dead = true;
            eatenG++;
            if (hasRed) eatenByR++;
            if (hasBlue) {
              eatenByB++;
              blueAteGreen++;
            }
          }
        }
        // Reds still get the rabbit meal this turn even if a hunter also shares the cell
        for (let k = i; k < j; k++) {
          const a = agents[k];
          if (a.type === R || a.type === RY) {
            a.hunger = 0;
            a.eats++;
            a.ate = true;
          } else if (a.type === B || a.type === BY) {
            a.hunger = 0;
            a.eats++;
            a.ate = true;
          }
        }
      }

      if (hasRed && hasBlue) {
        // Each blue eats at most one red (2 reds + 1 blue → only 1 red dies)
        let blueSlots = 0;
        for (let k = i; k < j; k++) {
          const t = agents[k].type;
          if (t === B || t === BY) blueSlots++;
        }
        let redsKilledHere = 0;
        for (let k = i; k < j && blueSlots > 0; k++) {
          const a = agents[k];
          if (a.type === R || a.type === RY) {
            a.dead = true;
            blueAteRed++;
            eatenByB++;
            blueSlots--;
            redsKilledHere++;
          }
        }
        // Credit that many blues with a fox meal (if they did not already eat a green)
        let credit = redsKilledHere;
        for (let k = i; k < j && credit > 0; k++) {
          const a = agents[k];
          if (a.dead) continue;
          if (a.type === B || a.type === BY) {
            if (!a.ate) {
              a.hunger = 0;
              a.eats++;
            }
            a.ate = true;
            credit--;
          }
        }
      }

      for (let k = i; k < j; k++) {
        const a = agents[k];
        if (a.dead) continue;
        if (a.ate) { a.ate = false; continue; }
        if (a.type === R || a.type === RY) a.hunger++;
        else if ((a.type === B || a.type === BY) && !cfg.bImmortal) a.hunger++;
      }
      i = j;
    }

    let diedR = 0, diedB = 0;
    const survivors = [];
    occupancy.fill(0);

    for (let ai = 0; ai < agents.length; ai++) {
      const a = agents[ai];
      if (a.dead) { a.dead = false; continue; }

      if (a.type === GY) {
        if (cfg.gMature === 0) {
          a.type = G;
          a.age = 0;
        } else {
          a.age++;
          if (a.age >= cfg.gMature) { a.type = G; a.age = 0; }
        }
      } else if (a.type === RY) {
        if (cfg.rMature === 0) {
          a.type = R;
          a.age = 0;
        } else {
          a.age++;
          if (a.age >= cfg.rMature) { a.type = R; a.age = 0; }
        }
      } else if (a.type === BY) {
        if (cfg.bMature === 0) {
          a.type = B;
          a.age = 0;
        } else {
          a.age++;
          if (a.age >= cfg.bMature) { a.type = B; a.age = 0; }
        }
      }

      if (a.type === R || a.type === RY) {
        if (a.hunger > cfg.rStarve) { diedR++; continue; }
      }
      if ((a.type === B || a.type === BY) && !cfg.bImmortal) {
        if (a.hunger > cfg.bStarve) { diedB++; continue; }
      }

      survivors.push(a);
      occupancy[a.cell]++;
    }

    const babies = [];
    for (let ai = 0; ai < survivors.length; ai++) {
      const a = survivors[ai];
      const cell = a.cell;

      if (a.type === G && !cfg.gSpontaneous) {
        a.reproTimer++;
        if (cfg.gRepro === 0 || a.reproTimer >= cfg.gRepro) {
          if (occupancy[cell] < MAX_STACK) {
            // mature=0 → no young stage; born as adult
            babies.push(makeAgent(a.x, a.y, cfg.gMature === 0 ? G : GY));
            occupancy[cell]++;
            a.reproTimer = 0;
          }
        }
      }

      if (a.type === R) {
        if (cfg.rReproMode === 'turns') {
          a.reproTimer++;
          if (a.reproTimer >= cfg.rRepro && occupancy[cell] < MAX_STACK) {
            babies.push(makeAgent(a.x, a.y, cfg.rMature === 0 ? R : RY));
            occupancy[cell]++;
            a.reproTimer = 0;
          }
        } else if (cfg.rEats === 0 || a.eats >= cfg.rEats) {
          if (occupancy[cell] < MAX_STACK) {
            babies.push(makeAgent(a.x, a.y, cfg.rMature === 0 ? R : RY));
            occupancy[cell]++;
            a.eats = 0;
          }
        }
      }

      if (a.type === B && !cfg.bImmortal) {
        if (cfg.bReproMode === 'turns') {
          a.reproTimer++;
          if (a.reproTimer >= cfg.bRepro && occupancy[cell] < MAX_STACK) {
            babies.push(makeAgent(a.x, a.y, cfg.bMature === 0 ? B : BY));
            occupancy[cell]++;
            a.reproTimer = 0;
          }
        } else if (cfg.bEats === 0 || a.eats >= cfg.bEats) {
          if (occupancy[cell] < MAX_STACK) {
            babies.push(makeAgent(a.x, a.y, cfg.bMature === 0 ? B : BY));
            occupancy[cell]++;
            a.eats = 0;
          }
        }
      }
    }
    for (let bi = 0; bi < babies.length; bi++) survivors.push(babies[bi]);

    if (cfg.gSpontaneous && cfg.gSpawnPct > 0) {
      activeColors.green = true;
      updateLegend();
      if (isHex) {
        const target = Math.min(Math.round(validHexCount * cfg.gSpawnPct), 25000);
        if (validHexCount <= 62500) {
          for (let i = 0; i < validHexList.length; i++) {
            const c = validHexList[i];
            if (occupancy[c] === 0 && Math.random() < cfg.gSpawnPct) {
              survivors.push(makeAgent(c % gridW, (c / gridW) | 0, G));
              occupancy[c] = 1;
            }
          }
        } else {
          let added = 0;
          let guard = 0;
          while (added < target && guard < target * 10) {
            guard++;
            const c = validHexList[(Math.random() * validHexCount) | 0];
            if (occupancy[c] === 0) {
              survivors.push(makeAgent(c % gridW, (c / gridW) | 0, G));
              occupancy[c] = 1;
              added++;
            }
          }
        }
      } else {
        const cells = cellCount();
        if (cells <= 62500) {
          for (let c = 0; c < cells; c++) {
            if (occupancy[c] === 0 && Math.random() < cfg.gSpawnPct) {
              survivors.push(makeAgent(c % gridW, (c / gridW) | 0, G));
              occupancy[c] = 1;
            }
          }
        } else {
          const target = Math.min(Math.round(cells * cfg.gSpawnPct), 25000);
          let added = 0;
          let guard = 0;
          while (added < target && guard < target * 10) {
            guard++;
            const c = (Math.random() * cells) | 0;
            if (occupancy[c] === 0) {
              survivors.push(makeAgent(c % gridW, (c / gridW) | 0, G));
              occupancy[c] = 1;
              added++;
            }
          }
        }
      }
    }

    agents = survivors;
    turn++;

    const dt = performance.now() - t0;
    recordStats(eatenG, eatenByR, eatenByB, blueAteGreen, blueAteRed, diedR, diedB);
    drawWorld();
    drawAllCharts();
    updateStatUI(eatenG + blueAteRed, diedR + diedB, dt);
    return dt;
  }

  function initGPU() {
    if (!gl) return null;
    const vsSrc = `
      attribute vec2 a_pos;
      varying vec2 v_uv;
      void main() {
        v_uv = vec2(a_pos.x * 0.5 + 0.5, 1.0 - (a_pos.y * 0.5 + 0.5));
        gl_Position = vec4(a_pos, 0.0, 1.0);
      }`;
    const fsSrc = `
      precision mediump float;
      uniform sampler2D u_tex;
      varying vec2 v_uv;
      void main() {
        gl_FragColor = texture2D(u_tex, v_uv);
      }`;
    function compile(type, src) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        console.warn(gl.getShaderInfoLog(s));
        return null;
      }
      return s;
    }
    const vs = compile(gl.VERTEX_SHADER, vsSrc);
    const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
    if (!vs || !fs) return null;
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      console.warn(gl.getProgramInfoLog(prog));
      return null;
    }
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      -1, -1, 1, -1, -1, 1,
      -1, 1, 1, -1, 1, 1,
    ]), gl.STATIC_DRAW);
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const aPos = gl.getAttribLocation(prog, 'a_pos');
    const uTex = gl.getUniformLocation(prog, 'u_tex');
    return { prog, buf, tex, aPos, uTex, texW: 0, texH: 0 };
  }

  if (useGPU) {
    gpu = initGPU();
    if (!gpu) {
      console.warn('WebGL init failed; board will not render until reload with 2D fallback.');
    } else {
      const tip = document.querySelector('.canvas-toolbar .field-note');
      if (tip) tip.textContent = 'Drag corner to resize · WebGL (GPU) display · left↔right wrap only';
    }
  }

  function syncWorldCanvasSize() {
    const wrap = $('canvas-wrap');
    if (!wrap) return false;
    const toolbar = wrap.querySelector('.canvas-toolbar');
    const legend = wrap.querySelector('.legend');
    const style = getComputedStyle(wrap);
    const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const extraY = (toolbar ? toolbar.offsetHeight : 0) + (legend ? legend.offsetHeight : 0) + 16;
    const availW = Math.max(120, Math.floor(wrap.clientWidth - padX));
    const availH = Math.max(120, Math.floor(wrap.clientHeight - padY - extraY));
    let aspect = 1;
    if (gridW > 0 && gridH > 0) {
      if (isHex && hexRadius > 0) {
        // Flat-top hex board silhouette (radius rings around center)
        const unitsW = 2 * hexRadius + 2;
        const unitsH = SQRT3 * (hexRadius + 1);
        aspect = unitsW / unitsH;
      } else if (isHex) {
        const unitsW = 1.5 * (gridW - 1) + 2;
        const unitsH = SQRT3 * (gridH + 0.5);
        aspect = unitsW / unitsH;
      } else {
        aspect = gridW / gridH;
      }
    }
    let cw = availW;
    let ch = Math.round(availW / aspect);
    if (ch > availH) {
      ch = availH;
      cw = Math.round(availH * aspect);
    }
    cw = Math.max(120, cw);
    ch = Math.max(120, ch);
    const target = isHex ? worldHexCanvas : worldCanvas;
    const resized = target.width !== cw || target.height !== ch;
    if (resized) {
      target.width = cw;
      target.height = ch;
    }
    target.style.width = cw + 'px';
    target.style.height = ch + 'px';
    if (!isHex && gl) gl.viewport(0, 0, cw, ch);
    return resized;
  }

  function buildCellBest() {
    const cells = cellCount();
    if (!cellBestType || cellBestType.length !== cells) cellBestType = new Int8Array(cells);
    cellBestType.fill(-1);
    const prioOf = (t) => (t === B ? 5 : t === BY ? 4 : t === R ? 3 : t === RY ? 2 : t === G ? 1 : 0);
    const occupied = [];
    for (let i = 0; i < agents.length; i++) {
      const a = agents[i];
      const c = a.cell;
      const cur = cellBestType[c];
      if (cur < 0) occupied.push(c);
      if (cur < 0 || prioOf(a.type) >= prioOf(cur)) cellBestType[c] = a.type;
    }
    return occupied;
  }

  function buildCellColors() {
    const cells = cellCount();
    buildCellBest();
    if (!gridRGBA || gridRGBA.length !== cells * 4) gridRGBA = new Uint8Array(cells * 4);
    for (let c = 0; c < cells; c++) {
      const o = c * 4;
      const t = cellBestType[c];
      if (t < 0) {
        gridRGBA[o] = 2; gridRGBA[o + 1] = 6; gridRGBA[o + 2] = 23; gridRGBA[o + 3] = 255;
      } else {
        const col = COLORS[t];
        gridRGBA[o] = col[0]; gridRGBA[o + 1] = col[1]; gridRGBA[o + 2] = col[2]; gridRGBA[o + 3] = 255;
      }
    }
  }

  function drawHexPath(ctx, cx, cy, size) {
    ctx.beginPath();
    for (let i = 0; i < 6; i++) {
      const angle = (Math.PI / 3) * i;
      const px = cx + size * Math.cos(angle);
      const py = cy + size * Math.sin(angle);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
  }

  function cubeToOddq(q, r) {
    return { x: q, y: r + ((q - (q & 1)) >> 1) };
  }

  function oddqPixel(x, y, ox, oy, hexSize) {
    return {
      cx: ox + hexSize * (1.5 * x),
      cy: oy + hexSize * (SQRT3 * (y + 0.5 * (x & 1))),
    };
  }

  function drawWorldHex() {
    const W = worldHexCanvas.width;
    const H = worldHexCanvas.height;
    const ctx = hexCtx;
    // Outside the hexagonal matrix
    ctx.fillStyle = '#0b1220';
    ctx.fillRect(0, 0, W, H);
    if (!gridW || !gridH || !validHexCount || hexRadius <= 0) return;

    // Layout fits the hex silhouette, not the unused rectangular corners
    const unitsW = 2 * hexRadius + 2;
    const unitsH = SQRT3 * (hexRadius + 1);
    const hexSize = Math.min(W / unitsW, H / unitsH);
    const mapW = hexSize * unitsW;
    const mapH = hexSize * unitsH;
    // Origin so hexCenter lands at canvas center
    const centerPix = {
      cx: hexSize * (1.5 * hexCenterX),
      cy: hexSize * (SQRT3 * (hexCenterY + 0.5 * (hexCenterX & 1))),
    };
    const ox = W / 2 - centerPix.cx;
    const oy = H / 2 - centerPix.cy;

    // Six corners of the playable hex (cube offsets from board center)
    const cornerOffsets = [
      [hexRadius, 0],
      [hexRadius, -hexRadius],
      [0, -hexRadius],
      [-hexRadius, 0],
      [-hexRadius, hexRadius],
      [0, hexRadius],
    ];
    const mid = oddqPixel(hexCenterX, hexCenterY, ox, oy, hexSize);
    ctx.beginPath();
    for (let i = 0; i < 6; i++) {
      const q = hexCenterCube.q + cornerOffsets[i][0];
      const r = hexCenterCube.r + cornerOffsets[i][1];
      const { x, y } = cubeToOddq(q, r);
      const p = oddqPixel(x, y, ox, oy, hexSize);
      const dx = p.cx - mid.cx;
      const dy = p.cy - mid.cy;
      const len = Math.hypot(dx, dy) || 1;
      const ex = p.cx + (dx / len) * hexSize;
      const ey = p.cy + (dy / len) * hexSize;
      if (i === 0) ctx.moveTo(ex, ey);
      else ctx.lineTo(ex, ey);
    }
    ctx.closePath();
    ctx.fillStyle = '#020617';
    ctx.fill();
    ctx.strokeStyle = 'rgba(34, 197, 94, 0.28)';
    ctx.lineWidth = Math.max(1, hexSize * 0.12);
    ctx.stroke();

    const drawR = hexSize * 0.96;
    // When cells are large enough, draw empty hexes so the matrix reads clearly
    if (hexSize >= 5 && validHexCount <= 12000) {
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.18)';
      ctx.lineWidth = 1;
      for (let i = 0; i < validHexList.length; i++) {
        const c = validHexList[i];
        const x = c % gridW;
        const y = (c / gridW) | 0;
        const p = oddqPixel(x, y, ox, oy, hexSize);
        drawHexPath(ctx, p.cx, p.cy, drawR);
        ctx.stroke();
      }
    }

    const occupied = buildCellBest();
    for (let i = 0; i < occupied.length; i++) {
      const c = occupied[i];
      if (!validHexCells || validHexCells[c] !== 1) continue;
      const t = cellBestType[c];
      if (t < 0) continue;
      const x = c % gridW;
      const y = (c / gridW) | 0;
      const p = oddqPixel(x, y, ox, oy, hexSize);
      const col = COLORS[t];
      ctx.fillStyle = `rgb(${col[0]},${col[1]},${col[2]})`;
      if (hexSize < 2.2) {
        ctx.fillRect(p.cx - 0.6, p.cy - 0.6, 1.4, 1.4);
      } else {
        drawHexPath(ctx, p.cx, p.cy, drawR);
        ctx.fill();
      }
    }
  }

  function drawWorldGPU() {
    if (!gpu || !gridW || !gridH) {
      gl.clearColor(0.008, 0.024, 0.09, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }
    buildCellColors();
    gl.viewport(0, 0, worldCanvas.width, worldCanvas.height);
    gl.useProgram(gpu.prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, gpu.buf);
    gl.enableVertexAttribArray(gpu.aPos);
    gl.vertexAttribPointer(gpu.aPos, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, gpu.tex);
    if (gpu.texW !== gridW || gpu.texH !== gridH) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gridW, gridH, 0, gl.RGBA, gl.UNSIGNED_BYTE, gridRGBA);
      gpu.texW = gridW;
      gpu.texH = gridH;
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gridW, gridH, gl.RGBA, gl.UNSIGNED_BYTE, gridRGBA);
    }
    gl.uniform1i(gpu.uTex, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  function drawWorld2D() {
    const W = worldCanvas.width;
    const H = worldCanvas.height;
    wctx.fillStyle = '#020617';
    wctx.fillRect(0, 0, W, H);
    if (!gridW || !gridH || !agents.length) return;

    buildCellColors();
    if (!worldImg || worldImg.width !== gridW || worldImg.height !== gridH) {
      worldImg = wctx.createImageData(gridW, gridH);
    }
    worldImg.data.set(gridRGBA);
    const tmp = drawWorld2D._tmp || (drawWorld2D._tmp = document.createElement('canvas'));
    if (tmp.width !== gridW || tmp.height !== gridH) {
      tmp.width = gridW;
      tmp.height = gridH;
    }
    const tctx = tmp.getContext('2d');
    tctx.putImageData(worldImg, 0, 0);
    wctx.imageSmoothingEnabled = false;
    wctx.drawImage(tmp, 0, 0, W, H);
  }

  function drawWorld() {
    syncWorldCanvasSize();
    if (isHex) drawWorldHex();
    else if (gpu) drawWorldGPU();
    else if (wctx) drawWorld2D();
  }

  function seriesVaries(data) {
    if (!data || data.length < 5) return true; // keep until enough history
    let min = data[0];
    let max = data[0];
    for (let i = 1; i < data.length; i++) {
      const v = data[i];
      if (v < min) min = v;
      if (v > max) max = v;
      if (max !== min) return true;
    }
    return false;
  }

  function filterVarying(series) {
    return series.filter((s) => seriesVaries(s.data));
  }

  function showCard(id, on) {
    const el = $(id);
    if (el) el.classList.toggle('hidden', !on);
  }

  function updateChartVisibility() {
    // Base visibility from active colors; flat filtering applied in drawAllCharts
    const preyHunted = activeColors.green && (activeColors.red || activeColors.blue);
    showCard('card-green-split', false);
    showCard('card-red-split', false);
    showCard('card-blue-split', false);
    showCard('card-pair-gr', activeColors.green && activeColors.red);
    showCard('card-pair-gb', activeColors.green && activeColors.blue);
    showCard('card-pair-rb', activeColors.red && activeColors.blue);
    showCard('card-hunted', preyHunted);
    showCard('card-kills', preyHunted);
    showCard('card-eaten', preyHunted);
    showCard('card-died', activeColors.red || activeColors.blue);
    showCard('card-total', activeColors.green || activeColors.red || activeColors.blue);
  }

  function formatNum(n) {
    if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
    return String(Math.round(n));
  }

  function fitCanvasToCard(canvas) {
    const card = canvas.parentElement;
    if (!card) return;
    const style = getComputedStyle(card);
    const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const title = card.querySelector('h3');
    const titleH = title ? title.offsetHeight + 8 : 24;
    const w = Math.max(160, Math.floor(card.clientWidth - padX));
    const h = Math.max(100, Math.floor(card.clientHeight - padY - titleH));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
  }

  function drawLineChart(canvas, series, opts = {}) {
    if (!canvas || canvas.closest('.hidden')) return;
    if (!series.length) return;
    fitCanvasToCard(canvas);
    const ctx = canvas.getContext('2d');
    const W = canvas.width;
    const H = canvas.height;
    const leftLabel = opts.dual ? (series.find((s) => !s.right)?.label || '') : '';
    const rightLabel = opts.dual ? (series.find((s) => s.right)?.label || '') : '';
    const pad = {
      l: opts.dual ? 58 : 42,
      r: opts.dual ? 58 : 12,
      t: opts.dual ? 22 : 10,
      b: 22,
    };
    const iw = W - pad.l - pad.r;
    const ih = H - pad.t - pad.b;

    ctx.fillStyle = '#020617';
    ctx.fillRect(0, 0, W, H);

    ctx.strokeStyle = 'rgba(148,163,184,0.1)';
    ctx.lineWidth = 1;
    for (let g = 0; g <= 4; g++) {
      const y = pad.t + (ih * g) / 4;
      ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(pad.l + iw, y); ctx.stroke();
    }

    const leftVals = [];
    const rightVals = [];
    for (let s = 0; s < series.length; s++) {
      const ser = series[s];
      if (opts.dual && ser.right) {
        for (let i = 0; i < ser.data.length; i++) rightVals.push(ser.data[i]);
      } else {
        for (let i = 0; i < ser.data.length; i++) leftVals.push(ser.data[i]);
      }
    }
    const maxL = maxOf(leftVals);
    const maxR = maxOf(rightVals);

    function plot(ser, maxV) {
      if (!ser.data.length) return;
      const nPts = Math.max(ser.data.length - 1, 1);
      ctx.beginPath();
      ctx.strokeStyle = ser.color;
      ctx.lineWidth = 1.6;
      for (let i = 0; i < ser.data.length; i++) {
        const x = pad.l + (iw * i) / nPts;
        const y = pad.t + ih - (ser.data[i] / maxV) * ih;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }

    for (let s = 0; s < series.length; s++) {
      const ser = series[s];
      plot(ser, opts.dual && ser.right ? maxR : maxL);
    }

    // Axis numeric ticks
    const leftColor = series.find((s) => !s.right)?.color || '#64748b';
    const rightColor = series.find((s) => s.right)?.color || '#64748b';

    ctx.font = '10px Inter, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillStyle = leftColor;
    ctx.fillText(formatNum(maxL), pad.l - 4, pad.t + 8);
    ctx.fillText('0', pad.l - 4, pad.t + ih);

    if (opts.dual) {
      ctx.textAlign = 'left';
      ctx.fillStyle = rightColor;
      ctx.fillText(formatNum(maxR), pad.l + iw + 4, pad.t + 8);
      ctx.fillText('0', pad.l + iw + 4, pad.t + ih);

      // Side labels: who owns each scale
      ctx.save();
      ctx.font = 'bold 10px Inter, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillStyle = leftColor;
      ctx.translate(12, pad.t + ih / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText(leftLabel, 0, 0);
      ctx.restore();

      ctx.save();
      ctx.font = 'bold 10px Inter, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillStyle = rightColor;
      ctx.translate(W - 12, pad.t + ih / 2);
      ctx.rotate(Math.PI / 2);
      ctx.fillText(rightLabel, 0, 0);
      ctx.restore();
    }

    ctx.textAlign = 'left';
    let lx = pad.l;
    const ly = H - 6;
    for (let s = 0; s < series.length; s++) {
      const ser = series[s];
      const side = opts.dual ? (ser.right ? ' (right)' : ' (left)') : '';
      ctx.fillStyle = ser.color;
      ctx.fillRect(lx, ly - 7, 8, 8);
      ctx.fillStyle = '#94a3b8';
      const text = ser.label + side;
      ctx.fillText(text, lx + 11, ly);
      lx += ctx.measureText(text).width + 28;
    }
  }

  function drawAllCharts() {
    const lg = (cfg && cfg.labelGreen) || $('cfg-label-green').value || 'Rabbits';
    const lr = (cfg && cfg.labelRed) || $('cfg-label-red').value || 'Foxes';
    const lb = (cfg && cfg.labelBlue) || $('cfg-label-blue').value || 'Hunters';

    let totalSeries = [];
    if (activeColors.green) totalSeries.push({ label: lg, color: HEX.green, data: hist.green });
    if (activeColors.red) totalSeries.push({ label: lr, color: HEX.red, data: hist.red });
    if (activeColors.blue) totalSeries.push({ label: lb, color: HEX.blue, data: hist.blue });
    totalSeries = filterVarying(totalSeries);
    showCard('card-total', totalSeries.length > 0);
    if (totalSeries.length) drawLineChart($('chart-total'), totalSeries);

    // Adult vs young charts only when that species has a young stage
    const gHasYoung = activeColors.green && cfg && cfg.gMature > 0 && !cfg.gSpontaneous;
    const rHasYoung = activeColors.red && cfg && cfg.rMature > 0;
    const bHasYoung = activeColors.blue && cfg && cfg.bMature > 0 && !cfg.bImmortal;

    if (gHasYoung) {
      const sv = filterVarying([
        { label: 'Adult', color: HEX.green, data: hist.greenA },
        { label: 'Young', color: HEX.greenY, data: hist.greenY },
      ]);
      showCard('card-green-split', sv.length > 0);
      if (sv.length) drawLineChart($('chart-green-split'), sv);
    } else showCard('card-green-split', false);

    if (rHasYoung) {
      const sv = filterVarying([
        { label: 'Adult', color: HEX.red, data: hist.redA },
        { label: 'Young', color: HEX.redY, data: hist.redY },
      ]);
      showCard('card-red-split', sv.length > 0);
      if (sv.length) drawLineChart($('chart-red-split'), sv);
    } else showCard('card-red-split', false);

    if (bHasYoung) {
      const sv = filterVarying([
        { label: 'Adult', color: HEX.blue, data: hist.blueA },
        { label: 'Young', color: HEX.blueY, data: hist.blueY },
      ]);
      showCard('card-blue-split', sv.length > 0);
      if (sv.length) drawLineChart($('chart-blue-split'), sv);
    } else showCard('card-blue-split', false);

    // Dual-scale pairs: both series must vary
    const showPair = (id, leftOn, rightOn, leftSer, rightSer) => {
      if (!leftOn || !rightOn) { showCard(id, false); return; }
      const ok = seriesVaries(leftSer.data) && seriesVaries(rightSer.data);
      showCard(id, ok);
      if (ok) drawLineChart($(id.replace('card-', 'chart-')), [leftSer, rightSer], { dual: true });
    };
    showPair('card-pair-gr', activeColors.green, activeColors.red,
      { label: lg, color: HEX.green, data: hist.green },
      { label: lr, color: HEX.red, data: hist.red, right: true });
    showPair('card-pair-gb', activeColors.green, activeColors.blue,
      { label: lg, color: HEX.green, data: hist.green },
      { label: lb, color: HEX.blue, data: hist.blue, right: true });
    showPair('card-pair-rb', activeColors.red, activeColors.blue,
      { label: lr, color: HEX.red, data: hist.red },
      { label: lb, color: HEX.blue, data: hist.blue, right: true });

    const preyHunted = activeColors.green && (activeColors.red || activeColors.blue);
    if (activeColors.blue && activeColors.green && activeColors.red) {
      const leftSer = { label: lg, color: HEX.green, data: hist.blueAteGreen };
      const rightSer = { label: lr, color: HEX.red, data: hist.blueAteRed, right: true };
      const eitherVary = seriesVaries(leftSer.data) || seriesVaries(rightSer.data);
      showCard('card-hunter-diet', eitherVary);
      if (eitherVary) {
        drawLineChart($('chart-hunter-diet'), [leftSer, rightSer], { dual: true });
      }
    } else if (activeColors.blue && (activeColors.green || activeColors.red)) {
      const diet = [];
      if (activeColors.green) diet.push({ label: lg, color: HEX.green, data: hist.blueAteGreen });
      if (activeColors.red) diet.push({ label: lr, color: HEX.red, data: hist.blueAteRed });
      const dietV = filterVarying(diet);
      showCard('card-hunter-diet', dietV.length > 0);
      if (dietV.length) drawLineChart($('chart-hunter-diet'), dietV);
    } else {
      showCard('card-hunter-diet', false);
    }

    if (preyHunted) {
      const hunted = filterVarying([{ label: `${lg} hunted`, color: HEX.green, data: hist.eatenG }]);
      showCard('card-hunted', hunted.length > 0);
      if (hunted.length) drawLineChart($('chart-hunted'), hunted);

      const killSeries = [];
      if (activeColors.red) killSeries.push({ label: `${lr} kills`, color: HEX.red, data: hist.eatenByR });
      if (activeColors.blue) killSeries.push({ label: `${lb} kills`, color: HEX.blue, data: hist.eatenByB });
      const kills = filterVarying(killSeries);
      showCard('card-kills', kills.length > 0);
      if (kills.length) drawLineChart($('chart-kills'), kills);

      const eatenSeries = [{ label: `${lg} hunted`, color: HEX.greenY, data: hist.eatenG }];
      if (activeColors.red) eatenSeries.push({ label: `by ${lr}`, color: HEX.red, data: hist.eatenByR });
      if (activeColors.blue) eatenSeries.push({ label: `by ${lb}`, color: HEX.blue, data: hist.eatenByB });
      const eaten = filterVarying(eatenSeries);
      showCard('card-eaten', eaten.length > 0);
      if (eaten.length) drawLineChart($('chart-eaten'), eaten);
    } else {
      showCard('card-hunted', false);
      showCard('card-kills', false);
      showCard('card-eaten', false);
    }

    if (activeColors.red || activeColors.blue) {
      const diedSeries = [];
      if (activeColors.red) diedSeries.push({ label: `${lr} starved`, color: HEX.red, data: hist.diedR });
      if (activeColors.blue) diedSeries.push({ label: `${lb} starved`, color: HEX.blue, data: hist.diedB });
      const died = filterVarying(diedSeries);
      showCard('card-died', died.length > 0);
      if (died.length) drawLineChart($('chart-died'), died);
    } else showCard('card-died', false);
  }

  function stopTimer() {
    if (timer) { clearTimeout(timer); timer = null; }
  }

  function scheduleNext() {
    if (!running) return;
    const pause = (cfg && cfg.tickMs != null) ? cfg.tickMs : readTickMs();
    const runStep = () => {
      if (!running) return;
      requestAnimationFrame(() => {
        if (!running) return;
        cfg.tickMs = readTickMs();
        step();
        scheduleNext();
      });
    };
    if (pause <= 0) runStep();
    else timer = setTimeout(runStep, pause);
  }

  function lockConfig(locked) {
    configLocked = locked;
    document.querySelectorAll('#config-panel input, #config-panel select').forEach((el) => {
      if (el.id.startsWith('cfg-label-')) return;
      if (el.id === 'cfg-tick-ms' || el.id === 'cfg-tick-slider') return;
      if (el.id === 'cfg-g-spontaneous' || el.id === 'cfg-b-immortal') {
        el.disabled = locked;
        return;
      }
      // Dependent fields handled below
      if (el.id === 'cfg-g-repro' || el.id === 'cfg-g-mature' || el.id === 'cfg-g-spawn-pct') return;
      if (el.id === 'cfg-r-repro-turns' || el.id === 'cfg-r-eats' || el.id === 'cfg-r-repro') return;
      if (el.id === 'cfg-b-repro-turns' || el.id === 'cfg-b-eats' || el.id === 'cfg-b-repro'
        || el.id === 'cfg-b-starve' || el.id === 'cfg-b-mature') return;
      el.disabled = locked;
    });
    updateDependentFields();
  }

  function start() {
    if (!inited) initWorld();
    running = true;
    btnStart.textContent = 'Running…';
    btnStart.classList.add('running');
    btnStart.disabled = true;
    btnPause.disabled = false;
    btnStep.disabled = true;
    lockConfig(true);
    // Run first step soon, then keep the configured pause between turns
    timer = setTimeout(() => {
      if (!running) return;
      requestAnimationFrame(() => {
        if (!running) return;
        step();
        scheduleNext();
      });
    }, 0);
  }

  function pause() {
    running = false;
    stopTimer();
    btnStart.textContent = 'Resume';
    btnStart.classList.remove('running');
    btnStart.disabled = false;
    btnPause.disabled = true;
    btnStep.disabled = false;
  }

  function reset() {
    running = false;
    stopTimer();
    btnStart.textContent = 'Start';
    btnStart.classList.remove('running');
    btnStart.disabled = false;
    btnPause.disabled = true;
    btnStep.disabled = true;
    lockConfig(false);
    inited = false;
    cfg = null;
    agents = [];
    turn = 0;
    clearHistory();
    activeColors = { green: true, red: true, blue: true };
    if (gpu) { gpu.texW = 0; gpu.texH = 0; }
    applyLabels();
    cfg = readConfig();
    activeColors = {
      green: cfg.pGreen > 0 || cfg.gSpontaneous,
      red: cfg.pRed > 0,
      blue: cfg.pBlue > 0,
    };
    updateLegend();
    cfg = null;
    updateChartVisibility();
    drawAllCharts();
    syncWorldCanvasSize();
    drawWorld();
    updateStatUI(0, 0, 0);
    $('st-turn').textContent = '0';
  }

  btnStart.addEventListener('click', start);
  btnPause.addEventListener('click', pause);
  btnStep.addEventListener('click', () => { if (inited) step(); });
  btnReset.addEventListener('click', reset);

  // When one chart is resized, match all chart cards to the same size
  let syncingCharts = false;
  let chartResizeTimer = null;
  const chartRo = new ResizeObserver((entries) => {
    if (syncingCharts) return;
    const source = entries.find((e) => e.target.classList.contains('chart-card'))?.target;
    if (!source) return;
    clearTimeout(chartResizeTimer);
    chartResizeTimer = setTimeout(() => {
      if (syncingCharts) return;
      const w = Math.round(source.getBoundingClientRect().width);
      const h = Math.round(source.getBoundingClientRect().height);
      if (w < 120 || h < 120) return;
      syncingCharts = true;
      document.querySelectorAll('.chart-card').forEach((card) => {
        card.style.width = `${w}px`;
        card.style.height = `${h}px`;
      });
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          syncingCharts = false;
          drawAllCharts();
        });
      });
    }, 30);
  });
  document.querySelectorAll('.chart-card').forEach((card) => chartRo.observe(card));

  let worldResizeTimer = null;
  const worldRo = new ResizeObserver(() => {
    clearTimeout(worldResizeTimer);
    worldResizeTimer = setTimeout(() => drawWorld(), 60);
  });
  const canvasWrap = $('canvas-wrap');
  if (canvasWrap) worldRo.observe(canvasWrap);

  applyLabels();
  updateDependentFields();
  updateChartVisibility();
  updateChartsTitle();
  {
    const c = readConfig();
    activeColors = {
      green: c.pGreen > 0 || c.gSpontaneous,
      red: c.pRed > 0,
      blue: c.pBlue > 0,
    };
    updateLegend();
  }
  // Auto-start simulation on load
  start();
})();
