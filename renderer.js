/**
 * Renderer: microphone capture via Web Audio API and canvas EQ visualization.
 * Uses AnalyserNode.getByteFrequencyData + requestAnimationFrame for smooth updates.
 */

(function () {
  'use strict';

  const canvas = document.getElementById('eqCanvas');
  const ctx = canvas.getContext('2d');
  const btnStart = document.getElementById('btnStart');
  const btnStop = document.getElementById('btnStop');
  const statusLabel = document.getElementById('statusLabel');

  /** @type {MediaStream|null} */
  let mediaStream = null;
  /** @type {AudioContext|null} */
  let audioContext = null;
  /** @type {AnalyserNode|null} */
  let analyser = null;
  /** @type {Uint8Array|null} */
  let frequencyData = null;

  let animationId = null;
  /** Smoothed bar heights (0–1) for less jittery motion */
  const smoothed = [];

  const FFT_SIZE = 2048;
  /** How many vertical bars to draw (subset of frequency bins) */
  const BAR_COUNT = 64;
  const SMOOTHING = 0.65;

  function setStatus(text, listening) {
    statusLabel.textContent = text;
    statusLabel.classList.toggle('listening', !!listening);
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

  function drawFrame() {
    if (!analyser || !frequencyData) {
      return;
    }

    resizeCanvas();
    const w = canvas.width;
    const h = canvas.height;

    analyser.getByteFrequencyData(frequencyData);

    // Bin indices: skip very low bins (rumble), spread across spectrum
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
      const v = frequencyData[binIndex] / 255;
      smoothed[i] = smoothed[i] * SMOOTHING + v * (1 - SMOOTHING);
      barHeights.push(smoothed[i]);
    }

    // Clear with dark background
    ctx.fillStyle = '#0a0a0f';
    ctx.fillRect(0, 0, w, h);

    const gap = Math.max(2, Math.floor(w / 400));
    const totalGap = gap * (BAR_COUNT - 1);
    const barWidth = (w - totalGap) / BAR_COUNT;
    const baseY = h * 0.88;
    const maxBar = h * 0.72;
    const reflectTop = baseY + 4;
    const reflectHeight = h * 0.18;

    for (let i = 0; i < BAR_COUNT; i++) {
      const x = i * (barWidth + gap);
      const amp = barHeights[i];
      const barH = Math.max(2, amp * maxBar);
      const y = baseY - barH;

      const colorT = Math.pow(amp, 0.85);
      const fill = heatColor(colorT);

      // Glow: wider soft rect behind bar
      ctx.save();
      ctx.shadowColor = fill;
      ctx.shadowBlur = 18 * (0.4 + amp);
      ctx.fillStyle = fill;
      ctx.fillRect(x, y, barWidth, barH);
      ctx.restore();

      // Solid core
      ctx.fillStyle = fill;
      ctx.fillRect(x, y, barWidth, barH);

      // Highlight edge
      const grad = ctx.createLinearGradient(x, y, x + barWidth, y);
      grad.addColorStop(0, 'rgba(255,255,255,0.35)');
      grad.addColorStop(0.45, 'rgba(255,255,255,0)');
      grad.addColorStop(1, 'rgba(0,0,0,0.25)');
      ctx.fillStyle = grad;
      ctx.fillRect(x, y, barWidth, barH);

      // Reflection: short bar below baseline, vertical fade (subtle mirror)
      const refH = Math.min(barH * 0.52, reflectHeight);
      const refY = reflectTop;
      ctx.save();
      const fade = ctx.createLinearGradient(0, refY, 0, refY + reflectHeight);
      fade.addColorStop(0, fill);
      fade.addColorStop(1, 'rgba(10,10,15,0)');
      ctx.globalAlpha = 0.3 * (0.35 + amp);
      ctx.fillStyle = fade;
      ctx.fillRect(x, refY, barWidth, refH);
      ctx.restore();
    }

    // Soft floor line
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, baseY + 0.5);
    ctx.lineTo(w, baseY + 0.5);
    ctx.stroke();

    animationId = requestAnimationFrame(drawFrame);
  }

  async function startVisualizer() {
    btnStart.disabled = true;
    setStatus('Requesting microphone access…', false);

    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });

      audioContext = new AudioContext();
      if (audioContext.state === 'suspended') {
        await audioContext.resume();
      }
      const source = audioContext.createMediaStreamSource(mediaStream);

      analyser = audioContext.createAnalyser();
      analyser.fftSize = FFT_SIZE;
      analyser.smoothingTimeConstant = 0.5;

      source.connect(analyser);
      // Do not connect to destination — avoids feedback (mic → speakers)

      frequencyData = new Uint8Array(analyser.frequencyBinCount);

      btnStop.disabled = false;
      setStatus('Listening to microphone', true);

      if (animationId) {
        cancelAnimationFrame(animationId);
      }
      resizeCanvas();
      drawFrame();
    } catch (err) {
      console.error(err);
      setStatus('Microphone access denied or unavailable.', false);
      btnStart.disabled = false;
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
    frequencyData = null;
    smoothed.length = 0;

    btnStop.disabled = true;
    btnStart.disabled = false;

    if (!statusLabel.textContent.includes('denied')) {
      setStatus('Ready — click Start to use the microphone', false);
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

  window.addEventListener('resize', () => {
    resizeCanvas();
  });

  resizeCanvas();
  ctx.fillStyle = '#0a0a0f';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
})();
