/**
 * Renderer: microphone capture via Web Audio API and canvas EQ visualization.
 * Uses AnalyserNode.getByteFrequencyData + requestAnimationFrame for smooth updates.
 * Multiple bar “looks” are selectable from the toolbar dropdown (including
 * vintage / broadcast styles similar to classic stock visualizer loops).
 */

(function () {
  'use strict';

  const canvas = document.getElementById('eqCanvas');
  const ctx = canvas.getContext('2d');
  const appRoot = document.getElementById('appRoot');
  const toolbarPanel = document.getElementById('toolbarPanel');
  const btnToggleMenu = document.getElementById('btnToggleMenu');
  const btnStart = document.getElementById('btnStart');
  const btnStop = document.getElementById('btnStop');
  const statusLabel = document.getElementById('statusLabel');
  const barStyleSelect = document.getElementById('barStyle');
  const audioInputMode = document.getElementById('audioInputMode');
  const desktopSourceSelect = document.getElementById('desktopSourceSelect');
  const btnChooseDesktopSource = document.getElementById('btnChooseDesktopSource');
  const desktopSourceGrid = document.getElementById('desktopSourceGrid');
  const desktopSourceInfo = document.getElementById('desktopSourceInfo');
  const btnUseNativePicker = document.getElementById('btnUseNativePicker');
  const desktopSourceModal = document.getElementById('desktopSourceModal');
  const btnCloseDesktopModal = document.getElementById('btnCloseDesktopModal');
  const btnRefreshDesktop = document.getElementById('btnRefreshDesktop');
  const micSensitivity = document.getElementById('micSensitivity');
  const sensitivityValue = document.getElementById('sensitivityValue');

  const STYLE_STORAGE_KEY = 'live-eq-bar-style';
  const INPUT_MODE_STORAGE_KEY = 'live-eq-audio-input-mode';
  const SENSITIVITY_STORAGE_KEY = 'live-eq-sensitivity';

  /** @type {'mic'|'desktop'|'picker'} */
  let activeInputMode = 'mic';
  let sensitivity = 1;

  /** @type {MediaStream|null} */
  let mediaStream = null;
  /** @type {AudioContext|null} */
  let audioContext = null;
  /** @type {AnalyserNode|null} */
  let analyser = null;
  /** @type {AnalyserNode|null} */
  let analyserL = null;
  /** @type {AnalyserNode|null} */
  let analyserR = null;
  /** @type {Uint8Array|null} */
  let frequencyData = null;
  /** @type {Float32Array|null} */
  let frequencyDataL = null;
  /** @type {Float32Array|null} */
  let frequencyDataR = null;
  /** @type {Uint8Array|null} — waveform buffer for oscilloscope / VU smoothing */
  let timeDomainData = null;

  let animationId = null;
  /** Smoothed stereo VU levels for “Stereo VU + bars” look */
  let vuSmoothedL = 0;
  let vuSmoothedR = 0;
  /** Smoothed bar heights (0–1) for less jittery motion */
  const smoothed = [];

  const FFT_SIZE = 2048;
  const LOG_DB_FFT_SIZE = 8192;
  const LOG_DB_F_MIN = 20;
  const LOG_DB_F_MAX = 20000;
  const LOG_DB_DISPLAY_MIN = -72;
  const LOG_DB_DISPLAY_MAX = 0;
  /** How many vertical bars to draw (subset of frequency bins) */
  const BAR_COUNT = 64;
  const SMOOTHING = 0.65;

  function usesLogDbStereoChart(styleId) {
    return styleId === 'logDbStereo';
  }

  function usesLogDbStereoCapture(styleId) {
    return usesLogDbStereoChart(styleId);
  }

  function configureLogDbAnalyser(node) {
    node.fftSize = LOG_DB_FFT_SIZE;
    node.smoothingTimeConstant = 0.75;
    node.minDecibels = -90;
    node.maxDecibels = 0;
  }

  function formatHzLabel(hz) {
    if (hz >= 1000) {
      const k = hz / 1000;
      return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`;
    }
    return String(Math.round(hz));
  }

  function getLogDbLayout(w, h) {
    const padL = Math.max(44, Math.round(w * 0.055));
    const padR = Math.max(14, Math.round(w * 0.02));
    const padT = Math.max(26, Math.round(h * 0.08));
    const padB = Math.max(30, Math.round(h * 0.1));
    const chartW = Math.max(1, w - padL - padR);
    const chartH = Math.max(1, h - padT - padB);
    return { w, h, padL, padR, padT, padB, chartW, chartH };
  }

  function dbAtFrequency(buf, sampleRate, fftSize, freq) {
    if (!buf || !buf.length || freq <= 0) {
      return LOG_DB_DISPLAY_MIN;
    }
    const binContin = (freq * fftSize) / sampleRate;
    const i0 = Math.floor(binContin);
    const i1 = i0 + 1;
    const frac = binContin - i0;
    if (i0 < 0) {
      return LOG_DB_DISPLAY_MIN;
    }
    const read = (i) => {
      if (i < 0 || i >= buf.length) {
        return LOG_DB_DISPLAY_MIN;
      }
      const v = buf[i];
      return Number.isFinite(v) ? v : LOG_DB_DISPLAY_MIN;
    };
    const v0 = read(i0);
    const v1 = read(i1);
    return v0 + (v1 - v0) * frac;
  }

  function applySensitivityDb(db) {
    const gainDb = 20 * Math.log10(Math.max(0.0001, sensitivity));
    return db + gainDb;
  }

  function clampDisplayDb(db) {
    return Math.max(LOG_DB_DISPLAY_MIN, Math.min(LOG_DB_DISPLAY_MAX, db));
  }

  function dbToY(db, layout) {
    const t = (clampDisplayDb(db) - LOG_DB_DISPLAY_MIN) / (LOG_DB_DISPLAY_MAX - LOG_DB_DISPLAY_MIN);
    return layout.padT + (1 - t) * layout.chartH;
  }

  function hzToX(hz, fMin, fMax, layout) {
    const logMin = Math.log10(fMin);
    const logMax = Math.log10(fMax);
    const t = (Math.log10(Math.max(fMin, hz)) - logMin) / (logMax - logMin);
    return layout.padL + t * layout.chartW;
  }

  function drawLogDbStereoChart(c, layout, sampleRate, fftSize, bufL, bufR) {
    const nyquist = sampleRate * 0.5;
    const fMin = LOG_DB_F_MIN;
    const fMax = Math.min(LOG_DB_F_MAX, nyquist);
    const logMin = Math.log10(fMin);
    const logMax = Math.log10(fMax);

    const bg = c.createLinearGradient(0, 0, 0, layout.h);
    bg.addColorStop(0, '#0c0e14');
    bg.addColorStop(1, '#07080c');
    c.fillStyle = bg;
    c.fillRect(0, 0, layout.w, layout.h);

    c.save();
    c.strokeStyle = 'rgba(255,255,255,0.08)';
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(layout.padL, layout.padT);
    c.lineTo(layout.padL, layout.padT + layout.chartH);
    c.lineTo(layout.padL + layout.chartW, layout.padT + layout.chartH);
    c.stroke();

    const dbTicks = [-60, -48, -36, -24, -12, 0];
    c.fillStyle = 'rgba(200,210,230,0.55)';
    c.font = `${Math.max(10, Math.round(layout.w * 0.011))}px system-ui,Segoe UI,sans-serif`;
    c.textAlign = 'right';
    c.textBaseline = 'middle';
    for (const db of dbTicks) {
      const y = dbToY(db, layout);
      c.strokeStyle = db === 0 ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.06)';
      c.beginPath();
      c.moveTo(layout.padL, y);
      c.lineTo(layout.padL + layout.chartW, y);
      c.stroke();
      c.fillText(`${db}`, layout.padL - 6, y);
    }

    const hzTicks = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000].filter((hz) => hz >= fMin && hz <= fMax);
    c.textAlign = 'center';
    c.textBaseline = 'top';
    for (const hz of hzTicks) {
      const x = hzToX(hz, fMin, fMax, layout);
      c.strokeStyle = 'rgba(255,255,255,0.06)';
      c.beginPath();
      c.moveTo(x, layout.padT);
      c.lineTo(x, layout.padT + layout.chartH);
      c.stroke();
      c.fillStyle = 'rgba(200,210,230,0.5)';
      c.fillText(formatHzLabel(hz), x, layout.padT + layout.chartH + 6);
    }
    c.restore();

    const cols = Math.min(Math.ceil(layout.chartW), 720);
    const pointsL = [];
    const pointsR = [];
    for (let col = 0; col < cols; col++) {
      const t = cols === 1 ? 0 : col / (cols - 1);
      const logF = logMin + t * (logMax - logMin);
      const freq = Math.pow(10, logF);
      const x = layout.padL + t * layout.chartW;
      const dbL = clampDisplayDb(applySensitivityDb(dbAtFrequency(bufL, sampleRate, fftSize, freq)));
      const dbR = clampDisplayDb(applySensitivityDb(dbAtFrequency(bufR, sampleRate, fftSize, freq)));
      pointsL.push({ x, y: dbToY(dbL, layout) });
      pointsR.push({ x, y: dbToY(dbR, layout) });
    }

    function strokeSpectrum(points, stroke, fillTop) {
      if (!points.length) {
        return;
      }
      c.save();
      c.beginPath();
      c.moveTo(points[0].x, points[0].y);
      for (let i = 1; i < points.length; i++) {
        c.lineTo(points[i].x, points[i].y);
      }
      c.strokeStyle = stroke;
      c.lineWidth = Math.max(1.5, layout.w * 0.0016);
      c.shadowColor = stroke;
      c.shadowBlur = 10;
      c.stroke();
      c.restore();

      c.save();
      c.globalAlpha = 0.14;
      c.beginPath();
      c.moveTo(points[0].x, points[0].y);
      for (let i = 1; i < points.length; i++) {
        c.lineTo(points[i].x, points[i].y);
      }
      c.lineTo(points[points.length - 1].x, fillTop);
      c.lineTo(points[0].x, fillTop);
      c.closePath();
      c.fillStyle = stroke;
      c.fill();
      c.restore();
    }

    strokeSpectrum(pointsL, 'rgba(70, 210, 255, 0.95)', layout.padT + layout.chartH);
    strokeSpectrum(pointsR, 'rgba(255, 120, 190, 0.95)', layout.padT + layout.chartH);

    const legendY = layout.padT + 8;
    const legendX = layout.padL + layout.chartW - 8;
    c.save();
    c.font = `${Math.max(10, Math.round(layout.w * 0.011))}px system-ui,Segoe UI,sans-serif`;
    c.textAlign = 'right';
    c.textBaseline = 'top';
    c.fillStyle = 'rgba(70, 210, 255, 0.95)';
    c.fillText('L', legendX - 44, legendY);
    c.fillStyle = 'rgba(255, 120, 190, 0.95)';
    c.fillText('R', legendX, legendY);
    c.fillStyle = 'rgba(200,210,230,0.45)';
    c.textAlign = 'left';
    c.fillText('dBFS', layout.padL, layout.padT - 2);
    c.restore();
  }

  function setStatus(text, listening) {
    if (!statusLabel) {
      return;
    }
    statusLabel.textContent = text;
    statusLabel.classList.toggle('listening', !!listening);
  }

  function setMenuOpen(open) {
    if (!appRoot || !toolbarPanel || !btnToggleMenu) {
      return;
    }
    appRoot.classList.toggle('menu-open', open);
    toolbarPanel.setAttribute('aria-hidden', open ? 'false' : 'true');
    btnToggleMenu.setAttribute('aria-expanded', open ? 'true' : 'false');
    const label = open ? 'Hide controls' : 'Show controls';
    btnToggleMenu.setAttribute('aria-label', label);
    btnToggleMenu.setAttribute('title', label);
  }

  function setDesktopModalOpen(open) {
    if (!desktopSourceModal) {
      return;
    }
    desktopSourceModal.hidden = !open;
    desktopSourceModal.setAttribute('aria-hidden', open ? 'false' : 'true');
    if (open) {
      // Always refresh sources when opening to avoid stale/blank modal state.
      loadDesktopSources();
    }
  }

  function updateSensitivityLabel() {
    if (!sensitivityValue) {
      return;
    }
    sensitivityValue.textContent = `${sensitivity.toFixed(2)}x`;
  }

  function restoreSensitivityFromStorage() {
    if (!micSensitivity) {
      return;
    }
    try {
      const saved = localStorage.getItem(SENSITIVITY_STORAGE_KEY);
      const parsed = saved ? Number(saved) : Number(micSensitivity.value);
      if (!Number.isNaN(parsed)) {
        sensitivity = Math.min(3, Math.max(0.4, parsed));
        micSensitivity.value = String(sensitivity);
      }
    } catch (_) {
      sensitivity = Number(micSensitivity.value) || 1;
    }
    updateSensitivityLabel();
  }

  function persistSensitivity() {
    try {
      localStorage.setItem(SENSITIVITY_STORAGE_KEY, String(sensitivity));
    } catch (_) {
      /* ignore */
    }
  }

  function resizeCanvas() {
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.floor(rect.width * dpr));
    const h = Math.max(1, Math.floor(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
  }

  /**
   * Map normalized value t in [0,1] to green → yellow → orange → red (classic EQ look).
   */
  function heatColor(t) {
    const x = Math.max(0, Math.min(1, t));
    let r;
    let g;
    let b;
    if (x < 0.33) {
      const u = x / 0.33;
      r = Math.round(40 + u * 180);
      g = Math.round(200 + u * 55);
      b = Math.round(60 + u * 20);
    } else if (x < 0.66) {
      const u = (x - 0.33) / 0.33;
      r = Math.round(220 + u * 35);
      g = Math.round(255 - u * 120);
      b = Math.round(80 - u * 40);
    } else {
      const u = (x - 0.66) / 0.34;
      r = Math.round(255);
      g = Math.round(135 - u * 115);
      b = Math.round(40 - u * 20);
    }
    return `rgb(${r},${g},${b})`;
  }

  /** Rainbow hue by bar index (0–1). */
  function columnHue(i, n) {
    return `hsl(${Math.round((i / n) * 300 + 20)}, 92%, ${52}%)`;
  }

  function columnHueLight(i, n, amp) {
    const L = 38 + amp * 32;
    return `hsl(${Math.round((i / n) * 300 + 20)}, 88%, ${L}%)`;
  }

  /** RMS level 0–1 from getByteTimeDomainData buffer (centered bytes). */
  function rmsFromTimeData(buf) {
    if (!buf || !buf.length) {
      return 0;
    }
    let s = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = (buf[i] - 128) / 128;
      s += v * v;
    }
    return Math.min(1, Math.sqrt(s / buf.length) * 2.2);
  }

  function meanSlice(arr, start, end) {
    let s = 0;
    let n = 0;
    for (let i = start; i < end && i < arr.length; i++) {
      s += arr[i];
      n++;
    }
    return n ? s / n : 0;
  }

  /** Downsample spectrum columns (max per bin) for wide “classic LED” columns. */
  function aggregateHeightsMax(heights, targetCols) {
    const n = heights.length;
    const out = [];
    const span = n / targetCols;
    for (let j = 0; j < targetCols; j++) {
      const i0 = Math.floor(j * span);
      const i1 = Math.floor((j + 1) * span);
      let mx = 0;
      for (let i = i0; i < i1 && i < n; i++) {
        if (heights[i] > mx) {
          mx = heights[i];
        }
      }
      out.push(mx);
    }
    return out;
  }

  /** Vintage stack color by row (0 = bottom). */
  function vintageLampColor(row, rows, lit) {
    if (!lit) {
      return '#3a3228';
    }
    const t = row / Math.max(1, rows - 1);
    if (t < 0.45) {
      return '#f2e6a8';
    }
    if (t < 0.72) {
      return '#e8b04a';
    }
    if (t < 0.88) {
      return '#e07030';
    }
    return '#c82820';
  }

  /** Subtle horizontal scanlines (CRT / loop background look). */
  function drawScanlines(c, w, h, step, color) {
    c.save();
    c.fillStyle = color;
    for (let y = 0; y < h; y += step) {
      c.fillRect(0, y, w, 1);
    }
    c.restore();
  }

  /**
   * Single upper-semicircle VU with needle; value 0–1.
   * Inspired by classic rack / broadcast meters (similar vibe to vintage bar loops).
   */
  function drawVuMeter(c, cx, cy, R, value, label) {
    const v = Math.max(0, Math.min(1, value));
    c.save();
    c.beginPath();
    c.arc(cx, cy, R, Math.PI, 0, true);
    c.lineTo(cx + R, cy + R * 0.55);
    c.lineTo(cx - R, cy + R * 0.55);
    c.closePath();
    const face = c.createRadialGradient(cx - R * 0.2, cy - R * 0.3, R * 0.1, cx, cy, R * 1.1);
    face.addColorStop(0, '#f5ebe0');
    face.addColorStop(1, '#c9b8a4');
    c.fillStyle = face;
    c.fill();
    c.strokeStyle = '#1f1810';
    c.lineWidth = Math.max(2, R * 0.06);
    c.stroke();

    // Ticks
    c.strokeStyle = 'rgba(30,20,10,0.35)';
    c.lineWidth = 1;
    for (let i = 0; i <= 10; i++) {
      const t = i / 10;
      const ang = Math.PI * (1 - t);
      const r0 = R * 0.78;
      const r1 = R * 0.92;
      c.beginPath();
      c.moveTo(cx + Math.cos(ang) * r0, cy - Math.sin(ang) * r0);
      c.lineTo(cx + Math.cos(ang) * r1, cy - Math.sin(ang) * r1);
      c.stroke();
    }

    const theta = Math.PI * (1 - v);
    const len = R * 0.68;
    c.beginPath();
    c.moveTo(cx, cy);
    c.lineTo(cx + Math.cos(theta) * len, cy - Math.sin(theta) * len);
    c.strokeStyle = '#120c08';
    c.lineWidth = Math.max(1.5, R * 0.04);
    c.stroke();
    c.beginPath();
    c.arc(cx + Math.cos(theta) * len, cy - Math.sin(theta) * len, R * 0.06, 0, Math.PI * 2);
    c.fillStyle = '#2a1810';
    c.fill();

    c.fillStyle = 'rgba(40,30,20,0.55)';
    c.font = `${Math.max(10, R * 0.18)}px system-ui,Segoe UI,sans-serif`;
    c.textAlign = 'center';
    c.fillText(label, cx, cy + R * 0.82);
    c.restore();
  }

  /**
   * Layout shared by all bar styles: positions are in canvas pixels.
   */
  function getLayout(w, h) {
    const gap = Math.max(2, Math.floor(w / 400));
    const totalGap = gap * (BAR_COUNT - 1);
    const barWidth = (w - totalGap) / BAR_COUNT;
    // Anchor bars to the very bottom of the canvas.
    const baseY = h - 1;
    const maxBar = h * 0.84;
    const reflectTop = Math.min(h - 1, baseY + 2);
    const reflectHeight = h * 0.12;
    const centerY = h * 0.5;
    return {
      w,
      h,
      gap,
      barWidth,
      baseY,
      maxBar,
      reflectTop,
      reflectHeight,
      centerY,
    };
  }

  /** Rounded rect fill; falls back to square on older engines. */
  function fillRoundRect(c, x, y, width, height, radius) {
    const r = Math.min(radius, width / 2, height / 2);
    if (typeof c.roundRect === 'function') {
      c.beginPath();
      c.roundRect(x, y, width, height, r);
      c.fill();
    } else {
      c.fillRect(x, y, width, height);
    }
  }

  function strokeRoundRect(c, x, y, width, height, radius) {
    const r = Math.min(radius, width / 2, height / 2);
    if (typeof c.roundRect === 'function') {
      c.beginPath();
      c.roundRect(x, y, width, height, r);
      c.stroke();
    } else {
      c.strokeRect(x, y, width, height);
    }
  }

  /** Soft reflection under a bar sitting on baseY (classic styles). Clamped to canvas bottom. */
  function drawReflection(c, x, refY, barWidth, barH, reflectHeight, fill, amp, canvasH) {
    const maxDown = Math.max(0, canvasH - refY);
    const refH = Math.min(barH * 0.52, reflectHeight, maxDown);
    if (refH < 1) {
      return;
    }
    c.save();
    const fade = c.createLinearGradient(0, refY, 0, refY + Math.max(refH, reflectHeight * 0.5));
    fade.addColorStop(0, fill);
    fade.addColorStop(1, 'rgba(10,10,15,0)');
    c.globalAlpha = 0.3 * (0.35 + amp);
    c.fillStyle = fade;
    c.fillRect(x, refY, barWidth, refH);
    c.restore();
  }

  function drawBaseline(c, L, styleId) {
    if (
      styleId === 'vuStereo' ||
      styleId === 'oscilloscope' ||
      styleId === 'vintageMeter' ||
      styleId === 'analogLamps' ||
      styleId === 'crtPhosphor' ||
      styleId === 'rackHiFi' ||
      styleId === 'ledGhostMatrix' ||
      styleId === 'kittGen2' ||
      styleId === 'logDbStereo'
    ) {
      return;
    }
    c.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    c.lineWidth = 1;
    c.beginPath();
    if (styleId === 'mirror') {
      c.moveTo(0, L.centerY + 0.5);
      c.lineTo(L.w, L.centerY + 0.5);
    } else {
      c.moveTo(0, L.baseY + 0.5);
      c.lineTo(L.w, L.baseY + 0.5);
    }
    c.stroke();
  }

  /**
   * Each style draws all bars for the current frame.
   * @param {CanvasRenderingContext2D} c
   * @param {ReturnType<typeof getLayout>} L
   * @param {number[]} heights — length BAR_COUNT, values 0–1
   */
  const barStyles = {
    classic(c, L, heights, _extra = {}) {
      const { gap, barWidth, baseY, maxBar, reflectTop, reflectHeight } = L;
      for (let i = 0; i < BAR_COUNT; i++) {
        const x = i * (barWidth + gap);
        const amp = heights[i];
        const barH = Math.max(2, amp * maxBar);
        const y = baseY - barH;
        const colorT = Math.pow(amp, 0.85);
        const fill = heatColor(colorT);

        c.save();
        c.shadowColor = fill;
        c.shadowBlur = 18 * (0.4 + amp);
        c.fillStyle = fill;
        c.fillRect(x, y, barWidth, barH);
        c.restore();

        c.fillStyle = fill;
        c.fillRect(x, y, barWidth, barH);

        const grad = c.createLinearGradient(x, y, x + barWidth, y);
        grad.addColorStop(0, 'rgba(255,255,255,0.35)');
        grad.addColorStop(0.45, 'rgba(255,255,255,0)');
        grad.addColorStop(1, 'rgba(0,0,0,0.25)');
        c.fillStyle = grad;
        c.fillRect(x, y, barWidth, barH);

        drawReflection(c, x, reflectTop, barWidth, barH, reflectHeight, fill, amp, L.h);
      }
    },

    neon(c, L, heights, _extra = {}) {
      const { gap, barWidth, baseY, maxBar, reflectTop, reflectHeight } = L;
      const rad = Math.max(3, barWidth * 0.2);
      for (let i = 0; i < BAR_COUNT; i++) {
        const x = i * (barWidth + gap);
        const amp = heights[i];
        const barH = Math.max(4, amp * maxBar);
        const y = baseY - barH;
        const colorT = Math.pow(amp, 0.75);
        const stroke = heatColor(colorT);

        c.save();
        c.shadowColor = stroke;
        c.shadowBlur = 22 * (0.35 + amp);
        c.lineWidth = Math.max(1.5, barWidth * 0.12);
        c.strokeStyle = stroke;
        c.fillStyle = 'rgba(0,0,0,0.15)';
        fillRoundRect(c, x, y, barWidth, barH, rad);
        strokeRoundRect(c, x, y, barWidth, barH, rad);
        c.restore();

        c.save();
        c.globalAlpha = 0.85;
        c.strokeStyle = 'rgba(255,255,255,0.55)';
        c.lineWidth = 1;
        strokeRoundRect(c, x + 1, y + 1, barWidth - 2, barH - 2, rad * 0.6);
        c.restore();

        drawReflection(c, x, reflectTop, barWidth, barH, reflectHeight, stroke, amp, L.h);
      }
    },

    spectrum(c, L, heights, _extra = {}) {
      const { gap, barWidth, baseY, maxBar, reflectTop, reflectHeight } = L;
      const rad = Math.max(2, barWidth * 0.15);
      for (let i = 0; i < BAR_COUNT; i++) {
        const x = i * (barWidth + gap);
        const amp = heights[i];
        const barH = Math.max(3, amp * maxBar);
        const y = baseY - barH;
        const fill = columnHueLight(i, BAR_COUNT, amp);

        const vg = c.createLinearGradient(x, y, x, baseY);
        vg.addColorStop(0, fill);
        vg.addColorStop(1, 'rgba(20,20,35,0.95)');

        c.save();
        c.shadowColor = columnHue(i, BAR_COUNT);
        c.shadowBlur = 14 * (0.35 + amp);
        c.fillStyle = vg;
        fillRoundRect(c, x, y, barWidth, barH, rad);
        c.restore();

        c.fillStyle = 'rgba(255,255,255,0.2)';
        c.fillRect(x + 1, y + 1, barWidth * 0.35, Math.min(barH * 0.35, 8));

        drawReflection(c, x, reflectTop, barWidth, barH, reflectHeight, fill, amp, L.h);
      }
    },

    laser(c, L, heights, _extra = {}) {
      const { gap, barWidth, baseY, maxBar } = L;
      const coreW = Math.max(2, barWidth * 0.22);
      for (let i = 0; i < BAR_COUNT; i++) {
        const cellX = i * (barWidth + gap);
        const cx = cellX + barWidth / 2 - coreW / 2;
        const amp = heights[i];
        const barH = Math.max(3, amp * maxBar);
        const y = baseY - barH;
        const colorT = Math.pow(amp, 0.9);
        const fill = heatColor(colorT);

        c.save();
        c.shadowColor = fill;
        c.shadowBlur = 28 * (0.25 + amp);
        c.fillStyle = fill;
        c.fillRect(cx, y, coreW, barH);
        c.restore();

        c.fillStyle = 'rgba(255,255,255,0.65)';
        c.fillRect(cx, y, Math.max(1, coreW * 0.35), Math.min(barH, 6));
      }
    },

    mirror(c, L, heights, _extra = {}) {
      const { gap, barWidth, centerY, maxBar } = L;
      const halfMax = maxBar * 0.42;
      for (let i = 0; i < BAR_COUNT; i++) {
        const x = i * (barWidth + gap);
        const amp = heights[i];
        const half = Math.max(2, amp * halfMax);
        const colorT = Math.pow(amp, 0.85);
        const fill = heatColor(colorT);

        c.save();
        c.shadowColor = fill;
        c.shadowBlur = 16 * (0.35 + amp);
        c.fillStyle = fill;
        c.fillRect(x, centerY - half, barWidth, half);
        c.fillRect(x, centerY, barWidth, half);
        c.restore();

        const gloss = c.createLinearGradient(x, centerY - half, x + barWidth, centerY + half);
        gloss.addColorStop(0, 'rgba(255,255,255,0.25)');
        gloss.addColorStop(0.5, 'rgba(255,255,255,0)');
        gloss.addColorStop(1, 'rgba(0,0,0,0.2)');
        c.fillStyle = gloss;
        c.fillRect(x, centerY - half, barWidth, half * 2);

        // Subtle reflection only under the lower half of the bar
        const bottomY = centerY + half;
        c.save();
        const fade = c.createLinearGradient(x, bottomY, x, bottomY + half * 1.25);
        fade.addColorStop(0, fill);
        fade.addColorStop(1, 'rgba(10,10,15,0)');
        c.globalAlpha = 0.2 * (0.35 + amp);
        c.fillStyle = fade;
        c.fillRect(x, bottomY, barWidth, half * 1.25);
        c.restore();
      }
    },

    segments(c, L, heights, _extra = {}) {
      const { gap, barWidth, baseY, maxBar } = L;
      const rows = 14;
      const segGap = Math.max(1, Math.floor(L.h / 500));
      const segH = Math.max(3, (maxBar - (rows - 1) * segGap) / rows);
      for (let i = 0; i < BAR_COUNT; i++) {
        const x = i * (barWidth + gap);
        const amp = heights[i];
        for (let r = 0; r < rows; r++) {
          const threshold = (r + 1) / rows;
          if (amp + 0.02 < threshold) {
            continue;
          }
          // Stack from baseline: bottom row r=0 sits on baseY
          const segY = baseY - (r + 1) * segH - r * segGap;
          const segAmp = Math.min(1, (amp * rows - r) / 1.5);
          const colorT = Math.pow(Math.max(0.15, segAmp / rows + amp * 0.7), 0.8);
          const fill = heatColor(colorT);
          c.save();
          c.shadowColor = fill;
          c.shadowBlur = 6;
          c.fillStyle = fill;
          fillRoundRect(c, x + 1, segY, barWidth - 2, segH, 2);
          c.restore();
        }
      }
    },

    ocean(c, L, heights, _extra = {}) {
      const { gap, barWidth, baseY, maxBar, reflectTop, reflectHeight } = L;
      for (let i = 0; i < BAR_COUNT; i++) {
        const x = i * (barWidth + gap);
        const amp = heights[i];
        const barH = Math.max(3, amp * maxBar);
        const y = baseY - barH;
        const vg = c.createLinearGradient(x, y, x, baseY);
        vg.addColorStop(0, `rgba(0, 220, 200, ${0.35 + amp * 0.55})`);
        vg.addColorStop(0.45, `rgba(60, 120, 255, ${0.4 + amp * 0.45})`);
        vg.addColorStop(1, 'rgba(40, 30, 90, 0.95)');

        c.save();
        c.shadowColor = 'rgba(0, 200, 220, 0.6)';
        c.shadowBlur = 14 * (0.3 + amp);
        c.fillStyle = vg;
        fillRoundRect(c, x, y, barWidth, barH, Math.max(2, barWidth * 0.12));
        c.restore();

        const fillMid = `rgba(120, 200, 255, ${0.5 + amp * 0.35})`;
        drawReflection(c, x, reflectTop, barWidth, barH, reflectHeight, fillMid, amp, L.h);
      }
    },

    /** Warm paper + dark bezel segments (vintage broadcast / loop style). */
    vintageMeter(c, L, heights, _extra = {}) {
      const g = c.createLinearGradient(0, 0, 0, L.h);
      g.addColorStop(0, '#4a3d2e');
      g.addColorStop(0.45, '#2a2218');
      g.addColorStop(1, '#120e0a');
      c.fillStyle = g;
      c.fillRect(0, 0, L.w, L.h);

      const { gap, barWidth, baseY, maxBar } = L;
      const rows = 16;
      const segGap = 2;
      const segH = Math.max(2, (maxBar - (rows - 1) * segGap) / rows);

      for (let i = 0; i < BAR_COUNT; i++) {
        const x = i * (barWidth + gap);
        const amp = heights[i];
        const inset = Math.max(1, barWidth * 0.08);
        c.strokeStyle = '#0a0806';
        c.lineWidth = 2;
        strokeRoundRect(c, x, baseY - maxBar - inset, barWidth, maxBar + inset * 1.2, 3);
        c.fillStyle = 'rgba(0,0,0,0.25)';
        fillRoundRect(c, x + inset * 0.5, baseY - maxBar, barWidth - inset, maxBar, 2);

        for (let r = 0; r < rows; r++) {
          const threshold = (r + 1) / rows;
          const lit = amp + 0.03 >= threshold;
          const segY = baseY - (r + 1) * segH - r * segGap;
          const fill = vintageLampColor(r, rows, lit);
          c.fillStyle = fill;
          fillRoundRect(c, x + inset, segY, barWidth - inset * 2, segH - 1, 1);
          c.strokeStyle = 'rgba(0,0,0,0.45)';
          c.lineWidth = 1;
          c.strokeRect(x + inset + 0.5, segY + 0.5, barWidth - inset * 2 - 1, segH - 2);
        }
      }
    },

    /** Incandescent “lamp” blocks with deep panel recess. */
    analogLamps(c, L, heights, _extra = {}) {
      c.fillStyle = '#0c0c0c';
      c.fillRect(0, 0, L.w, L.h);
      const { gap, barWidth, baseY, maxBar } = L;
      const rows = 12;
      const segGap = 3;
      const segH = Math.max(4, (maxBar - (rows - 1) * segGap) / rows);

      for (let i = 0; i < BAR_COUNT; i++) {
        const x = i * (barWidth + gap);
        const amp = heights[i];
        for (let r = 0; r < rows; r++) {
          const threshold = (r + 1) / rows;
          const lit = amp + 0.02 >= threshold;
          const segY = baseY - (r + 1) * segH - r * segGap;
          const bx = x + 1;
          const bw = barWidth - 2;
          const bh = segH - 2;
          c.fillStyle = lit ? '#1a140c' : '#050505';
          fillRoundRect(c, bx, segY, bw, bh, 2);
          if (lit) {
            const bulb = c.createRadialGradient(
              bx + bw * 0.35,
              segY + bh * 0.35,
              1,
              bx + bw * 0.5,
              segY + bh * 0.5,
              Math.max(bw, bh) * 0.85
            );
            bulb.addColorStop(0, 'rgba(255,252,220,0.95)');
            bulb.addColorStop(0.35, 'rgba(255,200,90,0.75)');
            bulb.addColorStop(0.7, 'rgba(200,90,30,0.45)');
            bulb.addColorStop(1, 'rgba(40,20,10,0.15)');
            c.fillStyle = bulb;
            fillRoundRect(c, bx + 1, segY + 1, bw - 2, bh - 2, 2);
          }
          c.strokeStyle = 'rgba(255,255,255,0.06)';
          c.lineWidth = 1;
          strokeRoundRect(c, bx + 0.5, segY + 0.5, bw - 1, bh - 1, 2);
        }
      }
    },

    /** Monochrome green phosphor on black + faint scanlines. */
    crtPhosphor(c, L, heights, _extra = {}) {
      c.fillStyle = '#030502';
      c.fillRect(0, 0, L.w, L.h);
      const { gap, barWidth, baseY, maxBar } = L;
      for (let i = 0; i < BAR_COUNT; i++) {
        const x = i * (barWidth + gap);
        const amp = heights[i];
        const barH = Math.max(2, amp * maxBar);
        const y = baseY - barH;
        const g = Math.min(255, 40 + amp * 210);
        const fill = `rgb(20,${g},55)`;
        c.save();
        c.shadowColor = `rgba(40,${Math.min(255, g + 40)},90,0.65)`;
        c.shadowBlur = 20 * (0.25 + amp);
        c.fillStyle = fill;
        c.fillRect(x, y, barWidth, barH);
        c.restore();
        c.fillStyle = 'rgba(200,255,210,0.2)';
        c.fillRect(x, y, Math.max(1, barWidth * 0.35), Math.min(barH, 6));
      }
      drawScanlines(c, L.w, L.h, 3, 'rgba(0,0,0,0.14)');
      c.save();
      const vg = c.createRadialGradient(L.w * 0.5, L.h * 0.45, L.h * 0.1, L.w * 0.5, L.h * 0.5, L.h * 0.75);
      vg.addColorStop(0, 'rgba(0,0,0,0)');
      vg.addColorStop(1, 'rgba(0,0,0,0.45)');
      c.fillStyle = vg;
      c.fillRect(0, 0, L.w, L.h);
      c.restore();
    },

    /** Wood-grain tone rack with cream window and bold bars. */
    rackHiFi(c, L, heights, _extra = {}) {
      const bg = c.createLinearGradient(0, 0, L.w, L.h);
      bg.addColorStop(0, '#3e2e22');
      bg.addColorStop(0.5, '#2a1e16');
      bg.addColorStop(1, '#1a120e');
      c.fillStyle = bg;
      c.fillRect(0, 0, L.w, L.h);

      const margin = L.w * 0.06;
      const panelX = margin;
      const panelY = L.h * 0.2;
      const panelW = L.w - margin * 2;
      const panelH = L.h * 0.78;
      c.fillStyle = '#d8cbb8';
      c.strokeStyle = '#0d0806';
      c.lineWidth = 3;
      fillRoundRect(c, panelX, panelY, panelW, panelH, 6);
      strokeRoundRect(c, panelX, panelY, panelW, panelH, 6);

      const innerX = panelX + panelW * 0.04;
      const innerY = panelY + panelH * 0.1;
      const innerW = panelW * 0.92;
      const innerH = panelH * 0.78;
      c.fillStyle = '#0f0e0c';
      fillRoundRect(c, innerX, innerY, innerW, innerH, 4);

      const baseY = innerY + innerH - 1;
      const maxBar = innerH * 0.9;
      const gap = Math.max(2, Math.floor(innerW / 400));
      const totalGap = gap * (BAR_COUNT - 1);
      const barWidth = (innerW - totalGap) / BAR_COUNT;

      for (let i = 0; i < BAR_COUNT; i++) {
        const x = innerX + i * (barWidth + gap);
        const amp = heights[i];
        const barH = Math.max(3, amp * maxBar);
        const y = baseY - barH;
        const colorT = Math.pow(amp, 0.82);
        const fill = heatColor(colorT);
        c.strokeStyle = 'rgba(0,0,0,0.65)';
        c.lineWidth = 2;
        c.fillStyle = '#f2ebe4';
        c.fillRect(x - 1, y - 1, barWidth + 2, barH + 2);
        c.fillStyle = fill;
        c.fillRect(x, y, barWidth, barH);
        c.strokeRect(x - 1, y - 1, barWidth + 2, barH + 2);
      }
    },

    /** Dual vintage VU meters + compact bar row (stereo-ish from mono spectrum). */
    vuStereo(c, L, heights, extra = {}) {
      const g = c.createLinearGradient(0, 0, 0, L.h);
      g.addColorStop(0, '#2c2620');
      g.addColorStop(1, '#12100c');
      c.fillStyle = g;
      c.fillRect(0, 0, L.w, L.h);

      const left = meanSlice(heights, 0, BAR_COUNT / 2);
      const right = meanSlice(heights, BAR_COUNT / 2, BAR_COUNT);
      const rms = extra.timeRms != null ? extra.timeRms : 0;
      const lNeed = Math.min(1, left * 0.82 + rms * 0.28);
      const rNeed = Math.min(1, right * 0.82 + rms * 0.28);
      const smooth = 0.88;
      vuSmoothedL = vuSmoothedL * smooth + lNeed * (1 - smooth);
      vuSmoothedR = vuSmoothedR * smooth + rNeed * (1 - smooth);

      const stripH = L.h * 0.46;
      const stripTop = L.h - stripH;
      const baseY = L.h - 1;
      const maxBar = stripH * 0.78;
      const gap = Math.max(2, Math.floor(L.w / 400));
      const totalGap = gap * (BAR_COUNT - 1);
      const barWidth = (L.w - totalGap) / BAR_COUNT;

      for (let i = 0; i < BAR_COUNT; i++) {
        const x = i * (barWidth + gap);
        const amp = heights[i];
        const barH = Math.max(2, amp * maxBar);
        const y = baseY - barH;
        const fill = heatColor(Math.pow(amp, 0.85));
        c.fillStyle = 'rgba(0,0,0,0.35)';
        fillRoundRect(c, x + 0.5, y - 1, barWidth - 1, barH + 2, 2);
        c.fillStyle = fill;
        fillRoundRect(c, x + 1, y, barWidth - 2, barH, 2);
      }

      c.strokeStyle = 'rgba(255,255,255,0.08)';
      c.beginPath();
      c.moveTo(0, stripTop - 0.5);
      c.lineTo(L.w, stripTop - 0.5);
      c.stroke();

      const R = Math.min(L.w, L.h) * 0.13;
      const y0 = L.h * 0.42;
      drawVuMeter(c, L.w * 0.28, y0, R, vuSmoothedL, 'L');
      drawVuMeter(c, L.w * 0.72, y0, R, vuSmoothedR, 'R');
    },

    /**
     * Classic segmented LED EQ: ~12 columns, stacked rounded segments,
     * green → yellow → red by row, dim “ghost” segments for inactive rows.
     */
    ledGhostMatrix(c, L, heights, _extra = {}) {
      const LED_COLS = 12;
      const LED_ROWS = 18;
      const cols = aggregateHeightsMax(heights, LED_COLS);

      c.fillStyle = '#000000';
      c.fillRect(0, 0, L.w, L.h);

      const colGap = Math.max(4, Math.floor(L.w / 140));
      const totalColGap = colGap * (LED_COLS - 1);
      const colW = (L.w - totalColGap) / LED_COLS;
      const baseY = L.h - 1;
      const maxStack = L.h * 0.84;
      const segGap = Math.max(2, Math.floor(maxStack / 90));
      const segH = Math.max(3, (maxStack - (LED_ROWS - 1) * segGap) / LED_ROWS);
      const rad = Math.max(1.5, Math.min(4, segH * 0.22));

      /** Row color zone: bottom ~55% green, next band yellow, top red. */
      function zoneForRow(r) {
        if (r < 10) {
          return 'g';
        }
        if (r < 14) {
          return 'y';
        }
        return 'r';
      }

      function dimFill(z) {
        if (z === 'g') {
          return 'rgb(4,36,10)';
        }
        if (z === 'y') {
          return 'rgb(38,36,6)';
        }
        return 'rgb(42,6,8)';
      }

      function litFill(z) {
        if (z === 'g') {
          return '#00ff66';
        }
        if (z === 'y') {
          return '#ffff00';
        }
        return '#ff0000';
      }

      for (let col = 0; col < LED_COLS; col++) {
        const x = col * (colW + colGap);
        const amp = cols[col];

        for (let r = 0; r < LED_ROWS; r++) {
          const segY = baseY - (r + 1) * segH - r * segGap;
          const z = zoneForRow(r);
          c.fillStyle = dimFill(z);
          fillRoundRect(c, x, segY, colW, segH, rad);
        }

        for (let r = 0; r < LED_ROWS; r++) {
          const threshold = (r + 1) / LED_ROWS;
          if (amp + 0.015 < threshold) {
            continue;
          }
          const segY = baseY - (r + 1) * segH - r * segGap;
          const z = zoneForRow(r);
          const fill = litFill(z);
          c.save();
          c.shadowColor = fill;
          c.shadowBlur = 8;
          c.fillStyle = fill;
          fillRoundRect(c, x, segY, colW, segH, rad);
          c.restore();
          c.fillStyle = 'rgba(255,255,255,0.22)';
          c.fillRect(x + 1, segY + 1, colW * 0.35, Math.min(segH * 0.45, 5));
        }
      }
    },

    /**
     * Center 3-bar KITT-like stack mirrored up/down from center line.
     * Matches the "Mirror (up & down)" behavior, but with 3 segmented red bars.
     */
    kittGen2(c, L, heights, _extra = {}) {
      c.fillStyle = '#000000';
      c.fillRect(0, 0, L.w, L.h);

      // Fewer rows => much thicker horizontal segment blocks.
      const ROWS = 10;
      const centerBand = meanSlice(heights, Math.floor(heights.length * 0.25), Math.floor(heights.length * 0.75));
      const sideBandL = meanSlice(heights, 0, Math.floor(heights.length * 0.35));
      const sideBandR = meanSlice(heights, Math.floor(heights.length * 0.65), heights.length);

      // Make center bar the dominant "main" meter; side bars track softer content.
      const centerAmp = Math.min(1, centerBand * 1.28 + Math.max(sideBandL, sideBandR) * 0.1);
      // Side bars must mirror each other exactly (same wave/amplitude).
      const sideSoftRaw = (sideBandL + sideBandR) * 0.5;
      const sideSoft = Math.min(sideSoftRaw, centerBand * 0.78);
      const amps = [
        Math.min(1, sideSoft * 0.72 + centerBand * 0.06),
        centerAmp,
        Math.min(1, sideSoft * 0.72 + centerBand * 0.06),
      ];

      // Keep KITT mode geometry fixed-size (not screen-scaled).
      const u = window.devicePixelRatio || 1;
      const barW = 34 * u;
      const barGap = 24 * u;
      const groupW = barW * 3 + barGap * 2;
      const startX = (L.w - groupW) / 2;
      const xs = [startX, startX + barW + barGap, startX + (barW + barGap) * 2];

      const centerY = L.h * 0.5;
      const stackMax = 162 * u;
      // More spacing between each horizontal segment block.
      const segGap = 6 * u;
      // Extra separation between the two innermost mirrored segments.
      const centerSplitGap = 8 * u;
      // Base segment height for the stack…
      let segH = Math.max(3, (stackMax - (ROWS - 1) * segGap) / ROWS);
      // …then shrink each box vertically without changing stack band.
      segH *= 0.7;
      const rad = Math.max(1.2, Math.min(3.5, segH * 0.25));

      function litColor(row) {
        const t = row / Math.max(1, ROWS - 1);
        if (t < 0.55) {
          return '#ff1212';
        }
        if (t < 0.82) {
          return '#ff2e2e';
        }
        return '#ff5454';
      }

      for (let i = 0; i < 3; i++) {
        const x = xs[i];
        const amp = amps[i];
        const sideFade = i === 1 ? 1 : 0.62;

        for (let r = 0; r < ROWS; r++) {
          const yUp = centerY - centerSplitGap / 2 - (r + 1) * segH - r * segGap;
          const yDown = centerY + centerSplitGap / 2 + r * (segH + segGap);
          const threshold = (r + 1) / ROWS;

          // Fade top/bottom ends of stacks (r grows away from center).
          const edgeT = r / Math.max(1, ROWS - 1);
          // Broader fade: affects more segments toward top/bottom.
          const endFade = Math.max(0.01, 1 - Math.pow(edgeT, 0.55) * 0.995);

          // Off segments (upper + lower) for mirrored stack.
          c.fillStyle = `rgba(34, 4, 6, ${(0.13 + endFade * 0.5) * (i === 1 ? 1 : 0.8)})`;
          fillRoundRect(c, x, yUp, barW, segH, rad);
          fillRoundRect(c, x, yDown, barW, segH, rad);

          if (amp + 0.015 < threshold) {
            continue;
          }

          const fill = litColor(r);
          c.save();
          c.shadowColor = fill;
          c.shadowBlur = (10 + (i === 1 ? 3 : 0)) * (0.45 + endFade * 0.78) * sideFade;
          c.fillStyle = fill;
          c.globalAlpha = (0.1 + endFade * 0.9) * sideFade;
          fillRoundRect(c, x, yUp, barW, segH, rad);
          fillRoundRect(c, x, yDown, barW, segH, rad);
          c.restore();

          c.fillStyle = `rgba(255,190,170,${(0.02 + endFade * 0.17) * sideFade})`;
          c.fillRect(x + 1, yUp + 1, barW * 0.38, Math.min(segH * 0.42, 5));
          c.fillRect(x + 1, yDown + 1, barW * 0.38, Math.min(segH * 0.42, 5));
        }
      }
    },

    /** Green phosphor waveform (time domain), vintage scope look. */
    oscilloscope(c, L, _heights, extra = {}) {
      c.fillStyle = '#061208';
      c.fillRect(0, 0, L.w, L.h);

      const mid = L.centerY;
      c.strokeStyle = 'rgba(30,90,45,0.35)';
      c.lineWidth = 1;
      for (let x = 0; x < L.w; x += 40) {
        c.beginPath();
        c.moveTo(x, 0);
        c.lineTo(x, L.h);
        c.stroke();
      }
      for (let y = 0; y < L.h; y += 40) {
        c.beginPath();
        c.moveTo(0, y);
        c.lineTo(L.w, y);
        c.stroke();
      }

      c.strokeStyle = 'rgba(50,140,70,0.25)';
      c.beginPath();
      c.moveTo(0, mid);
      c.lineTo(L.w, mid);
      c.stroke();

      const buf = extra.timeDomainData;
      if (buf && buf.length) {
        const ampY = L.h * 0.32;
        c.beginPath();
        for (let i = 0; i < buf.length; i++) {
          const v = (buf[i] - 128) / 128;
          const x = (i / (buf.length - 1)) * L.w;
          const y = mid - v * ampY;
          if (i === 0) {
            c.moveTo(x, y);
          } else {
            c.lineTo(x, y);
          }
        }
        c.save();
        c.strokeStyle = '#5dff8f';
        c.lineWidth = 2;
        c.shadowColor = 'rgba(80,255,140,0.55)';
        c.shadowBlur = 12;
        c.stroke();
        c.restore();
      }

      drawScanlines(c, L.w, L.h, 4, 'rgba(0,0,0,0.1)');
    },
  };

  function getBarStyleId() {
    const id = barStyleSelect.value;
    return barStyles[id] ? id : 'classic';
  }

  function restoreBarStyleFromStorage() {
    try {
      const saved = localStorage.getItem(STYLE_STORAGE_KEY);
      if (saved && barStyles[saved]) {
        barStyleSelect.value = saved;
      }
    } catch (_) {
      /* private mode or blocked storage */
    }
  }

  function persistBarStyle() {
    try {
      localStorage.setItem(STYLE_STORAGE_KEY, getBarStyleId());
    } catch (_) {
      /* ignore */
    }
  }

  function hasDesktopBridge() {
    return typeof window.desktopAudio !== 'undefined' && window.desktopAudio && typeof window.desktopAudio.getSources === 'function';
  }

  function restoreInputModeFromStorage() {
    try {
      const saved = localStorage.getItem(INPUT_MODE_STORAGE_KEY);
      if (saved === 'mic' || saved === 'desktop' || saved === 'picker') {
        audioInputMode.value = saved;
      }
    } catch (_) {
      /* ignore */
    }
  }

  function persistInputMode() {
    try {
      localStorage.setItem(INPUT_MODE_STORAGE_KEY, audioInputMode.value);
    } catch (_) {
      /* ignore */
    }
  }

  function updateDesktopSourceUi() {
    const mode = audioInputMode.value;
    const showList = mode === 'desktop' && hasDesktopBridge();
    // Keep native select hidden; we use thumbnail cards as the visual picker.
    desktopSourceSelect.hidden = true;
    if (btnChooseDesktopSource) {
      btnChooseDesktopSource.hidden = !showList;
    }
    btnRefreshDesktop.hidden = !showList;
    if (!showList) {
      desktopSourceSelect.disabled = true;
      if (btnChooseDesktopSource) {
        btnChooseDesktopSource.disabled = true;
      }
      btnRefreshDesktop.disabled = true;
      setDesktopModalOpen(false);
      return;
    }
    desktopSourceSelect.disabled = false;
    if (btnChooseDesktopSource) {
      btnChooseDesktopSource.disabled = false;
    }
    btnRefreshDesktop.disabled = false;
  }

  function setAudioControlsDisabled(disabled) {
    audioInputMode.disabled = disabled;
    const showList = audioInputMode.value === 'desktop' && hasDesktopBridge();
    desktopSourceSelect.disabled = disabled || !showList;
    if (btnChooseDesktopSource) {
      btnChooseDesktopSource.disabled = disabled || !showList;
    }
    if (desktopSourceGrid) {
      desktopSourceGrid.setAttribute('aria-disabled', disabled || !showList ? 'true' : 'false');
      desktopSourceGrid.querySelectorAll('.desktop-source-card').forEach((el) => {
        el.disabled = disabled || !showList;
      });
    }
    btnRefreshDesktop.disabled = disabled || !showList;
  }

  /** Fill screen/window list from Electron main (desktopCapturer). */
  async function loadDesktopSources() {
    if (desktopSourceInfo) {
      desktopSourceInfo.textContent = 'Loading…';
    }
    if (desktopSourceGrid) {
      desktopSourceGrid.innerHTML = '<div class="desktop-source-empty">Loading screens/windows…</div>';
    }
    if (!hasDesktopBridge()) {
      if (desktopSourceInfo) {
        desktopSourceInfo.textContent = 'Bridge unavailable';
      }
      if (desktopSourceGrid) {
        desktopSourceGrid.innerHTML =
          '<div class="desktop-source-empty">Desktop source bridge unavailable. Restart the app.</div>';
      }
      return;
    }
    desktopSourceSelect.innerHTML = '';
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = 'Select a source…';
    desktopSourceSelect.appendChild(placeholder);
    if (desktopSourceGrid) {
      desktopSourceGrid.innerHTML = '<div class="desktop-source-empty">Loading screens/windows…</div>';
    }
    try {
      const sources = await window.desktopAudio.getSources();
      if (desktopSourceInfo) {
        desktopSourceInfo.textContent = `${sources.length} source(s) found`;
      }
      const sorted = [...sources].sort((a, b) => {
        const as = /screen|entire|display/i.test(a.name) ? 0 : 1;
        const bs = /screen|entire|display/i.test(b.name) ? 0 : 1;
        return as - bs || a.name.localeCompare(b.name);
      });
      for (const s of sorted) {
        const opt = document.createElement('option');
        opt.value = s.id;
        opt.textContent = s.name;
        desktopSourceSelect.appendChild(opt);

        if (desktopSourceGrid) {
          const card = document.createElement('button');
          card.type = 'button';
          card.className = 'desktop-source-card';
          card.dataset.sourceId = s.id;
          const mediaWrap = document.createElement('div');
          if (s.thumbnailDataUrl) {
            const img = document.createElement('img');
            img.alt = '';
            img.src = s.thumbnailDataUrl;
            mediaWrap.appendChild(img);
          } else {
            const ph = document.createElement('div');
            ph.className = 'desktop-source-placeholder';
            ph.textContent = 'No preview';
            mediaWrap.appendChild(ph);
          }
          const name = document.createElement('div');
          name.className = 'name';
          name.title = s.name;
          name.textContent = s.name;
          card.appendChild(mediaWrap);
          card.appendChild(name);
          card.addEventListener('click', () => {
            desktopSourceSelect.value = s.id;
            desktopSourceGrid.querySelectorAll('.desktop-source-card').forEach((el) => {
              el.classList.toggle('is-selected', el.dataset.sourceId === s.id);
            });
            setDesktopModalOpen(false);
          });
          desktopSourceGrid.appendChild(card);
        }
      }
      if (sorted.length && desktopSourceSelect.options.length > 1) {
        desktopSourceSelect.selectedIndex = 1;
        if (desktopSourceGrid) {
          const firstId = desktopSourceSelect.value;
          desktopSourceGrid.querySelectorAll('.desktop-source-card').forEach((el) => {
            el.classList.toggle('is-selected', el.dataset.sourceId === firstId);
          });
        }
      } else if (desktopSourceGrid) {
        if (desktopSourceInfo) {
          desktopSourceInfo.textContent = 'No sources found';
        }
        desktopSourceGrid.innerHTML = '<div class="desktop-source-empty">No screen/window sources found.</div>';
      }
    } catch (err) {
      console.error(err);
      if (desktopSourceInfo) {
        desktopSourceInfo.textContent = 'Load failed';
      }
      const errOpt = document.createElement('option');
      errOpt.value = '';
      errOpt.textContent = 'Could not load sources';
      desktopSourceSelect.appendChild(errOpt);
      if (desktopSourceGrid) {
        desktopSourceGrid.innerHTML = '<div class="desktop-source-empty">Could not load sources.</div>';
      }
    }
  }

  /**
   * Loopback-style capture from a desktopCapturer id (Electron).
   * Keeps a silent video track so Chromium keeps the audio graph alive.
   */
  async function acquireDesktopStreamById(sourceId) {
    return navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'desktop',
          chromeMediaSourceId: sourceId,
        },
      },
      video: {
        mandatory: {
          chromeMediaSource: 'desktop',
          chromeMediaSourceId: sourceId,
        },
      },
    });
  }

  /** Windows-friendly: user picks a display and can tick “Share system audio”. */
  async function acquireDisplayMediaStream() {
    return navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: true,
    });
  }

  function drawFrame() {
    resizeCanvas();
    const w = canvas.width;
    const h = canvas.height;
    const styleId = getBarStyleId();

    if (usesLogDbStereoChart(styleId)) {
      if (!analyserL || !analyserR || !frequencyDataL || !frequencyDataR || !audioContext) {
        return;
      }

      analyserL.getFloatFrequencyData(frequencyDataL);
      analyserR.getFloatFrequencyData(frequencyDataR);

      ctx.fillStyle = '#0a0a0f';
      ctx.fillRect(0, 0, w, h);
      drawLogDbStereoChart(
        ctx,
        getLogDbLayout(w, h),
        audioContext.sampleRate,
        analyserL.fftSize,
        frequencyDataL,
        frequencyDataR
      );

      animationId = requestAnimationFrame(drawFrame);
      return;
    }

    if (!analyser || !frequencyData) {
      return;
    }

    analyser.getByteFrequencyData(frequencyData);

    const binCount = frequencyData.length;
    const lowSkip = 2;
    const usable = binCount - lowSkip - 1;

    while (smoothed.length < BAR_COUNT) {
      smoothed.push(0);
    }

    const barHeights = [];
    for (let i = 0; i < BAR_COUNT; i++) {
      const t = (i + 0.5) / BAR_COUNT;
      const binIndex = lowSkip + Math.floor(t * t * usable * 0.92);
      const raw = frequencyData[binIndex] / 255;
      const v = Math.min(1, raw * sensitivity);
      smoothed[i] = smoothed[i] * SMOOTHING + v * (1 - SMOOTHING);
      barHeights.push(smoothed[i]);
    }

    const needsTime = styleId === 'vuStereo' || styleId === 'oscilloscope';
    const extra = {};
    if (needsTime && timeDomainData) {
      analyser.getByteTimeDomainData(timeDomainData);
      extra.timeDomainData = timeDomainData;
      extra.timeRms = rmsFromTimeData(timeDomainData);
    }

    ctx.fillStyle = '#0a0a0f';
    ctx.fillRect(0, 0, w, h);

    const L = getLayout(w, h);
    barStyles[styleId](ctx, L, barHeights, extra);
    drawBaseline(ctx, L, styleId);

    animationId = requestAnimationFrame(drawFrame);
  }

  async function startVisualizer() {
    const mode = audioInputMode.value;
    btnStart.disabled = true;
    setAudioControlsDisabled(true);
    // Auto-hide controls when starting visualization.
    setMenuOpen(false);
    setDesktopModalOpen(false);

    try {
      if (mode === 'desktop' && !hasDesktopBridge()) {
        setStatus('Desktop source list needs the Electron app (not a plain browser tab).', false);
        btnStart.disabled = false;
        setAudioControlsDisabled(false);
        return;
      }

      if (mode === 'mic') {
        setStatus('Requesting microphone…', false);
        mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        activeInputMode = 'mic';
      } else if (mode === 'desktop') {
        setStatus('Starting desktop capture…', false);
        const sourceId = desktopSourceSelect.value;
        if (!sourceId) {
          setStatus('Pick a screen or window in the popup chooser.', false);
          await loadDesktopSources();
          setDesktopModalOpen(true);
          btnStart.disabled = false;
          setAudioControlsDisabled(false);
          return;
        }
        mediaStream = await acquireDesktopStreamById(sourceId);
        activeInputMode = 'desktop';
      } else if (mode === 'picker') {
        setStatus('Choose what to share — turn on “Share system audio” if you want PC sound (Windows).', false);
        mediaStream = await acquireDisplayMediaStream();
        if (!mediaStream.getAudioTracks().length) {
          mediaStream.getTracks().forEach((t) => t.stop());
          mediaStream = null;
          throw new Error('NO_SYSTEM_AUDIO');
        }
        activeInputMode = 'picker';
      }

      audioContext = new AudioContext();
      if (audioContext.state === 'suspended') {
        await audioContext.resume();
      }
      const graphSource = audioContext.createMediaStreamSource(mediaStream);
      const captureStyleId = getBarStyleId();

      if (usesLogDbStereoCapture(captureStyleId)) {
        const splitter = audioContext.createChannelSplitter(2);
        analyserL = audioContext.createAnalyser();
        analyserR = audioContext.createAnalyser();
        configureLogDbAnalyser(analyserL);
        configureLogDbAnalyser(analyserR);
        graphSource.connect(splitter);
        splitter.connect(analyserL, 0);
        splitter.connect(analyserR, 1);
        frequencyDataL = new Float32Array(analyserL.frequencyBinCount);
        frequencyDataR = new Float32Array(analyserR.frequencyBinCount);
      } else {
        analyser = audioContext.createAnalyser();
        analyser.fftSize = FFT_SIZE;
        analyser.smoothingTimeConstant = 0.5;
        graphSource.connect(analyser);
        frequencyData = new Uint8Array(analyser.frequencyBinCount);
        timeDomainData = new Uint8Array(analyser.fftSize);
      }

      btnStop.disabled = false;
      const listenLabel =
        activeInputMode === 'mic' ? 'Listening to microphone' : 'Capturing computer audio';
      setStatus(listenLabel, true);

      if (animationId) {
        cancelAnimationFrame(animationId);
      }
      resizeCanvas();
      drawFrame();
    } catch (err) {
      console.error(err);
      if (err && err.message === 'NO_SYSTEM_AUDIO') {
        setStatus('No audio in that share — try “This PC (screen or window)” or enable system audio in the picker.', false);
      } else if (mode === 'mic') {
        setStatus('Microphone access denied or unavailable.', false);
      } else {
        setStatus('Desktop capture was cancelled or failed.', false);
      }
      btnStart.disabled = false;
      setAudioControlsDisabled(false);
      await stopVisualizer();
    }
  }

  async function stopVisualizer() {
    if (animationId) {
      cancelAnimationFrame(animationId);
      animationId = null;
    }

    if (mediaStream) {
      mediaStream.getTracks().forEach((track) => track.stop());
      mediaStream = null;
    }

    if (audioContext) {
      await audioContext.close();
      audioContext = null;
    }

    analyser = null;
    analyserL = null;
    analyserR = null;
    frequencyData = null;
    frequencyDataL = null;
    frequencyDataR = null;
    timeDomainData = null;
    vuSmoothedL = 0;
    vuSmoothedR = 0;
    smoothed.length = 0;

    btnStop.disabled = true;
    btnStart.disabled = false;
    setAudioControlsDisabled(false);

    if (!statusLabel || !statusLabel.textContent.includes('denied')) {
      setStatus('Ready — choose audio source, then click Start', false);
    }

    resizeCanvas();
    ctx.fillStyle = '#0a0a0f';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }

  btnStart.addEventListener('click', () => {
    startVisualizer();
  });

  btnStop.addEventListener('click', () => {
    stopVisualizer();
  });

  barStyleSelect.addEventListener('change', () => {
    const nextStyle = getBarStyleId();
    const wasLogDb = usesLogDbStereoCapture(barStyleSelect.dataset.activeCapture || '');
    const willLogDb = usesLogDbStereoCapture(nextStyle);
    persistBarStyle();
    barStyleSelect.dataset.activeCapture = nextStyle;
    if (animationId && wasLogDb !== willLogDb) {
      stopVisualizer().then(() => {
        startVisualizer();
      });
    }
  });

  audioInputMode.addEventListener('change', () => {
    persistInputMode();
    updateDesktopSourceUi();
    if (audioInputMode.value === 'desktop' && hasDesktopBridge()) {
      loadDesktopSources();
    }
  });

  btnRefreshDesktop.addEventListener('click', () => {
    loadDesktopSources();
  });

  if (btnChooseDesktopSource) {
    btnChooseDesktopSource.addEventListener('click', () => {
      setDesktopModalOpen(true);
    });
  }

  if (btnUseNativePicker) {
    btnUseNativePicker.addEventListener('click', () => {
      audioInputMode.value = 'picker';
      persistInputMode();
      updateDesktopSourceUi();
      setDesktopModalOpen(false);
    });
  }

  if (btnCloseDesktopModal) {
    btnCloseDesktopModal.addEventListener('click', () => {
      setDesktopModalOpen(false);
    });
  }

  if (desktopSourceModal) {
    desktopSourceModal.addEventListener('click', (event) => {
      if (event.target === desktopSourceModal) {
        setDesktopModalOpen(false);
      }
    });
  }

  if (micSensitivity) {
    micSensitivity.addEventListener('input', () => {
      const parsed = Number(micSensitivity.value);
      sensitivity = Number.isNaN(parsed) ? 1 : parsed;
      updateSensitivityLabel();
      persistSensitivity();
    });
  }

  if (btnToggleMenu) {
    btnToggleMenu.addEventListener('click', () => {
      const isOpen = appRoot && appRoot.classList.contains('menu-open');
      setMenuOpen(!isOpen);
    });
  }

  window.addEventListener('resize', () => {
    resizeCanvas();
  });

  restoreBarStyleFromStorage();
  barStyleSelect.dataset.activeCapture = getBarStyleId();
  restoreInputModeFromStorage();
  restoreSensitivityFromStorage();
  updateDesktopSourceUi();
  if (audioInputMode.value === 'desktop' && hasDesktopBridge()) {
    loadDesktopSources();
  }
  setDesktopModalOpen(false);
  setMenuOpen(false);
  resizeCanvas();
  ctx.fillStyle = '#0a0a0f';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
})();
