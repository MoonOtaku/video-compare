/* ============================================================
   视频对比工具 · Video Compare
   纯前端实现：canvas 合成 + WebAudio 混音 + MediaRecorder 录制
   ============================================================ */
(() => {
  'use strict';

  /* ------------------------------------------------------------
     工具函数
     ------------------------------------------------------------ */
  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  function fmt(t) {
    if (!Number.isFinite(t) || t < 0) t = 0;
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return `${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`;
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    let n = bytes;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i += 1; }
    return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
  }

  function baseName(name) {
    const base = String(name || 'video').replace(/\.[^.]+$/, '');
    return base.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 28) || 'video';
  }

  function isVideoFile(file) {
    if (!file) return false;
    if (file.type && file.type.startsWith('video/')) return true;
    return /\.(mp4|m4v|webm|mov|ogv|mkv)$/i.test(file.name || '');
  }

  /* ------------------------------------------------------------
     DOM
     ------------------------------------------------------------ */
  const canvas = $('#compare');
  const ctx = canvas.getContext('2d');
  const exportCanvas = document.createElement('canvas');
  const exportCtx = exportCanvas.getContext('2d');
  const placeholder = $('#placeholder');
  const pool = $('#videoPool');
  const playBtn = $('#playBtn');
  const restartBtn = $('#restartBtn');
  const curTimeEl = $('#curTime');
  const durTimeEl = $('#durTime');
  const fitSelect = $('#fitSelect');
  const audioSelect = $('#audioSelect');
  const resSelect = $('#resSelect');
  const exportBtn = $('#exportBtn');
  const exportProgress = $('#exportProgress');
  const progressFill = $('#progressFill');
  const progressText = $('#progressText');
  const cancelExportBtn = $('#cancelExport');
  const exportResult = $('#exportResult');
  const resultVideo = $('#resultVideo');
  const downloadLink = $('#downloadLink');
  const resultMeta = $('#resultMeta');

  /* ------------------------------------------------------------
     状态
     ------------------------------------------------------------ */
  const state = {
    videos: [null, null],   // { el, url, name, size, duration, width, height, start, end, ready, trimmer, audioNode }
    split: 0.5,             // 分割条位置 0..1
    fit: 'contain',
    audioMode: 'video1',
    playing: false,
    currentT: 0,            // 对比时间轴上的当前位置（秒）
    exporting: false,
    exportState: null
  };

  let rafId = 0;
  let audioCtx = null;
  let masterGain = null;
  let exportAudioDest = null;
  let toastTimer = 0;
  let wakeLock = null;
  let slots = [];
  let previewBusy = false;
  let previewTarget = null;
  let exportPreviewTick = 0;
  let loopTick = 0;

  /* ------------------------------------------------------------
     裁剪条组件
     ------------------------------------------------------------ */
  class Trimmer {
    constructor(root, onChange) {
      this.root = root;
      this.onChange = onChange;
      this.track = $('.track', root);
      this.rangeEl = $('.range', root);
      this.hStart = $('.handle.start', root);
      this.hEnd = $('.handle.end', root);
      this.playhead = $('.playhead', root);
      this.startInput = $('.start-input', root);
      this.endInput = $('.end-input', root);
      this.durEl = $('.trim-dur', root);
      this.duration = 0;
      this.start = 0;
      this.end = 0;
      this.gap = 0.05;

      this.bindHandle(this.hStart, 'start');
      this.bindHandle(this.hEnd, 'end');
      this.bindKey(this.hStart, 'start');
      this.bindKey(this.hEnd, 'end');

      this.startInput.addEventListener('change', () => this.commitInput('start'));
      this.endInput.addEventListener('change', () => this.commitInput('end'));
      this.startInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { this.commitInput('start'); this.startInput.blur(); }
      });
      this.endInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { this.commitInput('end'); this.endInput.blur(); }
      });

      this.render();
    }

    setDuration(d) {
      this.duration = Math.max(0, Number.isFinite(d) ? d : 0);
      this.gap = Math.min(0.1, Math.max(0.02, this.duration * 0.01));
      this.start = 0;
      this.end = this.duration;
      const max = this.duration.toFixed(2);
      this.startInput.min = '0';
      this.startInput.max = max;
      this.endInput.min = '0';
      this.endInput.max = max;
      this.render();
    }

    timeFromEvent(e) {
      const rect = this.track.getBoundingClientRect();
      if (!rect.width) return 0;
      const ratio = clamp((e.clientX - rect.left) / rect.width, 0, 1);
      return Math.round(ratio * this.duration * 20) / 20; // 0.05s 步进
    }

    applyTime(which, t) {
      if (which === 'start') {
        this.start = clamp(t, 0, Math.max(0, this.end - this.gap));
      } else {
        this.end = clamp(t, this.start + this.gap, this.duration);
      }
      this.render();
      this.onChange(false, false, which);
    }

    bindHandle(el, which) {
      el.addEventListener('pointerdown', (e) => {
        if (!this.duration) return;
        e.preventDefault();
        e.stopPropagation();
        try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        el.classList.add('dragging');
        this.onChange(false, true, which);

        const move = (ev) => this.applyTime(which, this.timeFromEvent(ev));
        const up = () => {
          el.classList.remove('dragging');
          el.removeEventListener('pointermove', move);
          el.removeEventListener('pointerup', up);
          el.removeEventListener('pointercancel', up);
          this.onChange(true, false, which);
        };
        el.addEventListener('pointermove', move);
        el.addEventListener('pointerup', up);
        el.addEventListener('pointercancel', up);
      });
    }

    bindKey(el, which) {
      el.addEventListener('keydown', (e) => {
        if (!this.duration) return;
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        e.stopPropagation();
        const step = (e.shiftKey ? 0.5 : 0.05) * (e.key === 'ArrowRight' ? 1 : -1);
        const cur = which === 'start' ? this.start : this.end;
        this.applyTime(which, cur + step);
        this.onChange(true, false, which);
      });
    }

    commitInput(which) {
      if (!this.duration) return;
      const input = which === 'start' ? this.startInput : this.endInput;
      const val = parseFloat(input.value);
      if (!Number.isFinite(val)) { this.render(); return; }
      this.applyTime(which, val);
      this.onChange(true, false, which);
    }

    render() {
      const d = this.duration || 1;
      const sp = clamp(this.start / d, 0, 1) * 100;
      const ep = clamp(this.end / d, 0, 1) * 100;
      this.hStart.style.left = `${sp}%`;
      this.hEnd.style.left = `${ep}%`;
      this.rangeEl.style.left = `${sp}%`;
      this.rangeEl.style.width = `${Math.max(0, ep - sp)}%`;
      this.startInput.value = this.start.toFixed(2);
      this.endInput.value = this.end.toFixed(2);
      this.durEl.textContent = `片段 ${fmt(this.end - this.start)}`;
      this.hStart.setAttribute('aria-valuemin', '0');
      this.hStart.setAttribute('aria-valuemax', this.end.toFixed(2));
      this.hStart.setAttribute('aria-valuenow', this.start.toFixed(2));
      this.hEnd.setAttribute('aria-valuemin', this.start.toFixed(2));
      this.hEnd.setAttribute('aria-valuemax', this.duration.toFixed(2));
      this.hEnd.setAttribute('aria-valuenow', this.end.toFixed(2));
    }

    setPlayhead(t) {
      if (!this.duration) { this.playhead.style.left = '0%'; return; }
      const p = clamp(t / this.duration, 0, 1) * 100;
      this.playhead.style.left = `${p}%`;
    }
  }

  /* ------------------------------------------------------------
     提示
     ------------------------------------------------------------ */
  function toast(msg) {
    let el = $('#toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
  }

  /* ------------------------------------------------------------
     视频加载
     ------------------------------------------------------------ */
  function waitForMeta(el, timeout = 8000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        el.removeEventListener('loadedmetadata', ok);
        el.removeEventListener('error', fail);
      };
      const ok = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const fail = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('无法解码该视频，请换用 MP4 (H.264) 或 WebM 格式'));
      };
      const timer = setTimeout(fail, timeout);
      el.addEventListener('loadedmetadata', ok);
      el.addEventListener('error', fail);
      if (el.readyState >= 1) ok();
    });
  }

  function fixDuration(el) {
    return new Promise((resolve) => {
      if (Number.isFinite(el.duration) && el.duration > 0) { resolve(el.duration); return; }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        el.removeEventListener('durationchange', onChange);
        resolve(Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0);
      };
      const onChange = () => { if (Number.isFinite(el.duration) && el.duration > 0) finish(); };
      el.addEventListener('durationchange', onChange);
      const timer = setTimeout(finish, 2500);
      try { el.currentTime = 1e101; } catch { finish(); }
    });
  }

  function waitForFrame(v, timeout = 2500) {
    return new Promise((resolve) => {
      if (!v || !v.el || v.el.readyState >= 2) { resolve(); return; }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        v.el.removeEventListener('loadeddata', finish);
        resolve();
      };
      v.el.addEventListener('loadeddata', finish);
      setTimeout(finish, timeout);
    });
  }

  async function seekVideoTo(v, t, timeout = 1500) {
    if (!v || !v.ready) return;
    await waitForFrame(v, timeout);
    const target = clamp(t, 0, Math.max(0, v.duration - 0.001));
    if (!v.el.seeking && Math.abs(v.el.currentTime - target) < 0.015) return;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        v.el.removeEventListener('seeked', finish);
        resolve();
      };
      v.el.addEventListener('seeked', finish);
      try { v.el.currentTime = target; } catch { finish(); }
      setTimeout(finish, timeout);
    });
  }

  async function seekAll(t, timeout = 900) {
    const [a, b] = state.videos;
    const jobs = [];
    const seekOne = (v) => {
      if (!v) return;
      const lo = v.start;
      const hi = Math.max(lo, v.end - 0.001);
      jobs.push(seekVideoTo(v, clamp(v.start + t, lo, hi), timeout));
    };
    seekOne(a);
    seekOne(b);
    await Promise.all(jobs);
  }

  function updateSlotUI(index) {
    const s = slots[index];
    const v = state.videos[index];
    if (v) {
      s.card.classList.add('has-video');
      s.info.hidden = false;
      s.dropzone.hidden = true;
      s.fileName.textContent = v.name;
      s.fileName.title = v.name;
      s.fileMeta.textContent = `${fmt(v.duration)} · ${v.width}×${v.height} · ${formatBytes(v.size)}`;
    } else {
      s.card.classList.remove('has-video');
      s.info.hidden = true;
      s.dropzone.hidden = false;
      s.input.value = '';
      s.trimmer.setDuration(0);
      s.trimmer.setPlayhead(0);
      s.stripGen += 1;
      clearMini(index);
    }
  }

  function clearSlot(index, silent = false) {
    if (state.exporting) {
      if (!silent) toast('正在导出，请稍后再操作');
      return;
    }
    if (state.playing) pause();
    const v = state.videos[index];
    if (v) {
      if (v.audioNode) {
        try { v.audioNode.src.disconnect(); } catch { /* ignore */ }
        try { v.audioNode.gain.disconnect(); } catch { /* ignore */ }
      }
      try { v.el.pause(); } catch { /* ignore */ }
      v.el.removeAttribute('src');
      try { v.el.load(); } catch { /* ignore */ }
      v.el.remove();
      URL.revokeObjectURL(v.url);
      state.videos[index] = null;
    }
    state.currentT = 0;
    updateSlotUI(index);
    setCanvasSize();
    updateAll();
  }

  async function loadFile(index, file) {
    if (!isVideoFile(file)) { toast('请选择视频文件（MP4 / WebM / MOV）'); return; }
    if (state.exporting) { toast('正在导出，请稍后再更换视频'); return; }
    if (state.playing) pause();

    clearSlot(index, true);

    const url = URL.createObjectURL(file);
    const el = document.createElement('video');
    el.preload = 'auto';
    el.playsInline = true;
    el.setAttribute('playsinline', '');
    el.src = url;
    el.style.cssText = 'position:fixed;left:0;bottom:0;width:2px;height:2px;opacity:0;pointer-events:none;';
    pool.appendChild(el);

    try {
      await waitForMeta(el);
    } catch (err) {
      URL.revokeObjectURL(url);
      el.remove();
      toast(err && err.message ? err.message : '视频加载失败');
      return;
    }

    let duration = el.duration;
    if (!Number.isFinite(duration) || duration <= 0) {
      duration = await fixDuration(el);
    }
    if (!Number.isFinite(duration) || duration <= 0) {
      URL.revokeObjectURL(url);
      el.remove();
      toast('无法读取视频时长，文件可能已损坏');
      return;
    }

    const v = {
      el,
      url,
      name: file.name || 'video',
      size: file.size || 0,
      duration,
      width: el.videoWidth,
      height: el.videoHeight,
      start: 0,
      end: duration,
      ready: true,
      trimmer: slots[index].trimmer,
      audioNode: null
    };
    state.videos[index] = v;

    slots[index].trimmer.setDuration(duration);
    if (audioCtx) { attachAudio(v); applyAudio(); }

    if (state.playing) pause();
    state.currentT = 0;
    updateSlotUI(index);
    setCanvasSize();
    updateAll();
    setMiniSize(index);
    buildFilmstrip(index);

    await seekVideoTo(v, 0);
    draw();
    drawMini(index);
  }

  /* ------------------------------------------------------------
     裁剪变化（拖动/输入/键盘调整时实时预览对应帧）
     ------------------------------------------------------------ */
  function onTrimChanged(index, final, started, which) {
    const v = state.videos[index];
    if (!v) return;
    if (state.playing) pause();
    v.start = v.trimmer.start;
    v.end = v.trimmer.end;

    // 拖起点 → 预览起点帧；拖终点 → 预览终点帧
    const previewT = which === 'end' ? (v.end - v.start) : 0;
    state.currentT = previewT;

    updateTransport();
    updatePlayhead();
    updateTimeReadout();
    requestPreview(previewT);
  }

  // 拖动时 seek 可能较慢，只保留最新的预览目标，避免排队卡顿
  function requestPreview(t) {
    previewTarget = t;
    if (!previewBusy) pumpPreview();
  }

  /* ------------------------------------------------------------
     每个视频卡片内的实时预览小窗 + 时间轴缩略图
     ------------------------------------------------------------ */
  function setMiniSize(index) {
    const s = slots[index];
    const v = state.videos[index];
    if (!s || !v || !v.width || !v.height) return;
    const h = 180;
    let w = clamp(Math.round(h * v.width / v.height), 96, 320);
    w -= w % 2;
    if (s.mini.width !== w || s.mini.height !== h) {
      s.mini.width = w;
      s.mini.height = h;
    }
  }

  function drawMini(index) {
    const s = slots[index];
    const v = state.videos[index];
    if (!s || !v || !v.ready) return;
    const c = s.mini;
    const cx = s.miniCtx;
    cx.fillStyle = '#000000';
    cx.fillRect(0, 0, c.width, c.height);
    const el = v.el;
    if (el.readyState >= 2 && el.videoWidth && el.videoHeight) {
      const r = fitRect(el.videoWidth, el.videoHeight, c.width, c.height, 'contain');
      try { cx.drawImage(el, r.x, r.y, r.w, r.h); } catch { /* ignore */ }
    }
    s.miniTime.textContent = fmt(el.currentTime);
  }

  function clearMini(index) {
    const s = slots[index];
    if (!s) return;
    s.miniCtx.fillStyle = '#000000';
    s.miniCtx.fillRect(0, 0, s.mini.width, s.mini.height);
    s.miniTime.textContent = '0:00.0';
    s.track.style.backgroundImage = '';
    s.track.style.backgroundSize = '';
  }

  // 异步生成时间轴缩略图背景（独立 video 元素，不影响主播放）
  async function buildFilmstrip(index) {
    const s = slots[index];
    const v = state.videos[index];
    if (!s || !v) return;
    const gen = ++s.stripGen;
    const N = 10;
    const FW = 64;
    const FH = 40;
    const strip = document.createElement('canvas');
    strip.width = N * FW;
    strip.height = FH;
    const sc = strip.getContext('2d');
    const tmp = document.createElement('video');
    tmp.muted = true;
    tmp.preload = 'auto';
    tmp.playsInline = true;
    tmp.src = v.url;
    tmp.style.cssText = 'position:fixed;left:0;bottom:0;width:2px;height:2px;opacity:0;pointer-events:none;';
    pool.appendChild(tmp);
    const tv = { el: tmp, ready: true, duration: v.duration };
    try {
      await waitForMeta(tmp);
      for (let i = 0; i < N; i += 1) {
        if (s.stripGen !== gen) return;
        const t = ((i + 0.5) / N) * v.duration;
        await seekVideoTo(tv, t, 1200);
        if (s.stripGen !== gen) return;
        if (tmp.readyState >= 2 && tmp.videoWidth && tmp.videoHeight) {
          const r = fitRect(tmp.videoWidth, tmp.videoHeight, FW, FH, 'cover');
          sc.save();
          sc.beginPath();
          sc.rect(i * FW, 0, FW, FH);
          sc.clip();
          try { sc.drawImage(tmp, i * FW + r.x, r.y, r.w, r.h); } catch { /* ignore */ }
          sc.restore();
        }
      }
      if (s.stripGen !== gen) return;
      s.track.style.backgroundImage = `url(${strip.toDataURL('image/jpeg', 0.72)})`;
      s.track.style.backgroundSize = '100% 100%';
    } catch { /* ignore */ } finally {
      tmp.removeAttribute('src');
      try { tmp.load(); } catch { /* ignore */ }
      tmp.remove();
    }
  }

  function waitPreviewIdle() {
    return new Promise((resolve) => {
      const check = () => {
        if (!previewBusy) resolve();
        else setTimeout(check, 30);
      };
      check();
    });
  }

  async function pumpPreview() {
    if (previewBusy) return;
    previewBusy = true;
    try {
      while (previewTarget !== null) {
        const t = previewTarget;
        previewTarget = null;
        if (state.playing || state.exporting) break;
        await seekAll(t);
        if (state.playing || state.exporting) break;
        draw();
        drawMini(0);
        drawMini(1);
      }
    } finally {
      previewBusy = false;
      if (previewTarget !== null && !state.playing && !state.exporting) pumpPreview();
    }
  }

  /* ------------------------------------------------------------
     音频（WebAudio 混音）
     ------------------------------------------------------------ */
  function ensureAudio() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      audioCtx = new AC();
      masterGain = audioCtx.createGain();
      masterGain.gain.value = 1;
      masterGain.connect(audioCtx.destination);
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    state.videos.forEach((v) => { if (v) attachAudio(v); });
    applyAudio();
  }

  function attachAudio(v) {
    if (!audioCtx || !masterGain || !v || v.audioNode) return;
    try {
      const src = audioCtx.createMediaElementSource(v.el);
      const gain = audioCtx.createGain();
      gain.gain.value = 0;
      src.connect(gain);
      gain.connect(masterGain);
      v.audioNode = { src, gain };
    } catch (err) {
      console.warn('attachAudio failed:', err);
    }
  }

  function applyAudio() {
    const mode = state.audioMode;
    const gains = [0, 0];
    if (mode === 'video1') gains[0] = 1;
    else if (mode === 'video2') gains[1] = 1;
    else if (mode === 'mix') { gains[0] = 0.65; gains[1] = 0.65; }
    state.videos.forEach((v, i) => {
      if (v && v.audioNode) v.audioNode.gain.gain.value = gains[i];
    });
  }

  function getExportAudioTrack() {
    if (!audioCtx || !masterGain) return null;
    if (!exportAudioDest) {
      exportAudioDest = audioCtx.createMediaStreamDestination();
      masterGain.connect(exportAudioDest);
    }
    const track = exportAudioDest.stream.getAudioTracks()[0];
    return track || null;
  }

  /* ------------------------------------------------------------
     画布绘制
     ------------------------------------------------------------ */
  function fitRect(sw, sh, dw, dh, mode) {
    const scale = mode === 'cover' ? Math.max(dw / sw, dh / sh) : Math.min(dw / sw, dh / sh);
    const w = sw * scale;
    const h = sh * scale;
    return { x: (dw - w) / 2, y: (dh - h) / 2, w, h };
  }

  function drawVideoRegion(v, clipX, clipY, clipW, clipH, W, H) {
    if (!v || !v.ready || clipW <= 0 || clipH <= 0) return;
    const el = v.el;
    if (el.readyState < 2 || !el.videoWidth || !el.videoHeight) return;
    const r = fitRect(el.videoWidth, el.videoHeight, W, H, state.fit);
    ctx.save();
    ctx.beginPath();
    ctx.rect(clipX, clipY, clipW, clipH);
    ctx.clip();
    try { ctx.drawImage(el, r.x, r.y, r.w, r.h); } catch { /* ignore */ }
    ctx.restore();
  }

  // 把视频完整适配绘制到指定区域（导出并排画面用）
  function paintVideo(c, v, x, y, w, h, fit) {
    if (!v || !v.ready || w <= 0 || h <= 0) return;
    const el = v.el;
    if (el.readyState < 2 || !el.videoWidth || !el.videoHeight) return;
    const r = fitRect(el.videoWidth, el.videoHeight, w, h, fit);
    c.save();
    c.beginPath();
    c.rect(x, y, w, h);
    c.clip();
    try { c.drawImage(el, x + r.x, y + r.y, r.w, r.h); } catch { /* ignore */ }
    c.restore();
  }

  // 导出帧：视频 1 在左、视频 2 在右，等宽并排，无分割条
  function drawExportFrame() {
    const W = exportCanvas.width;
    const H = exportCanvas.height;
    const half = W / 2;
    exportCtx.fillStyle = '#000000';
    exportCtx.fillRect(0, 0, W, H);
    const [a, b] = state.videos;
    if (a) paintVideo(exportCtx, a, 0, 0, half, H, state.fit);
    if (b) paintVideo(exportCtx, b, half, 0, half, H, state.fit);
  }

  // 导出期间预览画布直接显示并排导出画面（无分割条）
  function blitExportToPreview() {
    try { ctx.drawImage(exportCanvas, 0, 0, canvas.width, canvas.height); } catch { /* ignore */ }
  }

  // 导出结束/取消后恢复单画面分割对比预览
  function restorePreview(es) {
    if (es && es.previewW && es.previewH) {
      canvas.width = es.previewW;
      canvas.height = es.previewH;
    }
    draw();
  }

  function drawDivider(splitX, W, H, forExport) {
    const lw = Math.max(2, Math.round(W / 640));
    ctx.save();
    ctx.strokeStyle = 'rgba(0,0,0,0.55)';
    ctx.lineWidth = lw + 2;
    ctx.beginPath();
    ctx.moveTo(splitX, 0);
    ctx.lineTo(splitX, H);
    ctx.stroke();

    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.moveTo(splitX, 0);
    ctx.lineTo(splitX, H);
    ctx.stroke();

    if (!forExport) {
      const R = Math.max(18, Math.round(H * 0.05));
      const cx = splitX;
      const cy = H / 2;

      ctx.beginPath();
      ctx.arc(cx, cy, R, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(12,16,24,0.82)';
      ctx.fill();
      ctx.lineWidth = Math.max(2, R * 0.1);
      ctx.strokeStyle = 'rgba(255,255,255,0.95)';
      ctx.stroke();

      ctx.fillStyle = '#ffffff';
      const s = R * 0.38;
      // 左箭头
      ctx.beginPath();
      ctx.moveTo(cx - s * 0.6, cy);
      ctx.lineTo(cx - s * 0.08, cy - s * 0.55);
      ctx.lineTo(cx - s * 0.08, cy + s * 0.55);
      ctx.closePath();
      ctx.fill();
      // 右箭头
      ctx.beginPath();
      ctx.moveTo(cx + s * 0.6, cy);
      ctx.lineTo(cx + s * 0.08, cy - s * 0.55);
      ctx.lineTo(cx + s * 0.08, cy + s * 0.55);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  function draw(forExport = false) {
    const W = canvas.width;
    const H = canvas.height;
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, W, H);

    const [a, b] = state.videos;
    const hasA = !!(a && a.ready);
    const hasB = !!(b && b.ready);
    const splitX = Math.round(W * state.split);

    if (hasA && hasB) {
      drawVideoRegion(a, 0, 0, splitX, H, W, H);
      drawVideoRegion(b, splitX, 0, W - splitX, H, W, H);
      drawDivider(splitX, W, H, forExport);
    } else if (hasA) {
      drawVideoRegion(a, 0, 0, W, H, W, H);
    } else if (hasB) {
      drawVideoRegion(b, 0, 0, W, H, W, H);
    }
  }

  function setCanvasSize() {
    const base = (state.videos[0] && state.videos[0].ready) ? state.videos[0]
      : (state.videos[1] && state.videos[1].ready) ? state.videos[1]
        : null;
    const targetH = parseInt(resSelect.value, 10) || 720;
    let w = 1280;
    let h = 720;
    if (base && base.width && base.height) {
      const ratio = base.width / base.height;
      h = targetH;
      w = Math.round(h * ratio);
      if (w > 1920) { w = 1920; h = Math.round(w / ratio); }
    }
    w = Math.max(2, w - (w % 2));
    h = Math.max(2, h - (h % 2));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    draw();
  }

  /* ------------------------------------------------------------
     播放控制
     ------------------------------------------------------------ */
  function compareDuration() {
    const [a, b] = state.videos;
    if (!a || !b) return 0;
    return Math.max(0, Math.min(a.end - a.start, b.end - b.start));
  }

  function canCompare() {
    const [a, b] = state.videos;
    return !!(a && b && a.ready && b.ready && compareDuration() > 0.05);
  }

  function updatePlayhead() {
    for (const v of state.videos) {
      if (v && v.trimmer) v.trimmer.setPlayhead(v.start + state.currentT);
    }
  }

  function updateTimeReadout() {
    curTimeEl.textContent = fmt(state.currentT);
    durTimeEl.textContent = fmt(compareDuration());
  }

  function updateTransport() {
    const ok = canCompare() && !state.exporting;
    playBtn.disabled = !ok;
    restartBtn.disabled = !ok;
    exportBtn.disabled = !ok;
    playBtn.classList.toggle('playing', state.playing);
    playBtn.setAttribute('aria-label', state.playing ? '暂停' : '播放');
    fitSelect.disabled = state.exporting;
    audioSelect.disabled = state.exporting;
    resSelect.disabled = state.exporting;
    for (const s of slots) s.removeBtn.disabled = state.exporting;
  }

  function updateAll() {
    const anyReady = state.videos.some((v) => v && v.ready);
    placeholder.hidden = anyReady;
    updateTransport();
    updateTimeReadout();
    updatePlayhead();
    draw();
  }

  async function play() {
    if (!canCompare() || state.playing || state.exporting) return;
    ensureAudio();
    previewTarget = null;
    const dur = compareDuration();
    if (state.currentT >= dur - 0.02) state.currentT = 0;

    state.playing = true;
    updateTransport();
    await waitPreviewIdle();
    if (!state.playing) return;
    await seekAll(state.currentT);
    if (!state.playing) return;

    const [a, b] = state.videos;
    let results;
    try {
      results = await Promise.allSettled([a.el.play(), b.el.play()]);
    } catch {
      results = [{ status: 'rejected' }];
    }
    if (results.some((r) => r.status === 'rejected')) {
      pause();
      toast('浏览器阻止了播放，请再点一次播放按钮');
      return;
    }
    if (!state.playing) {
      try { a.el.pause(); b.el.pause(); } catch { /* ignore */ }
      return;
    }
    cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(loop);
  }

  function pause() {
    state.playing = false;
    cancelAnimationFrame(rafId);
    for (const v of state.videos) {
      if (v && v.el) { try { v.el.pause(); } catch { /* ignore */ } }
    }
    updateTransport();
    updateTimeReadout();
  }

  function togglePlay() {
    if (state.exporting || !canCompare()) return;
    if (state.playing) pause(); else play();
  }

  function restart() {
    if (!canCompare() || state.exporting) return;
    pause();
    previewTarget = null;
    state.currentT = 0;
    updatePlayhead();
    updateTimeReadout();
    seekAll(0).then(() => {
      if (!state.playing && !state.exporting) {
        draw();
        drawMini(0);
        drawMini(1);
      }
    });
  }

  function loop() {
    if (!state.playing) return;
    const [a, b] = state.videos;
    const dur = compareDuration();
    if (!a || !b || dur <= 0) { pause(); return; }

    let t = a.el.currentTime - a.start;
    if (!Number.isFinite(t) || t < 0) t = 0;
    if (t >= dur) { finishPlayback(); return; }
    state.currentT = t;

    // 以视频 1 为主时钟，校正视频 2 的漂移
    const targetB = b.start + t;
    if (!b.el.seeking && !b.el.ended && Math.abs(b.el.currentTime - targetB) > 0.12) {
      try { b.el.currentTime = targetB; } catch { /* ignore */ }
    }

    if (state.exporting) {
      // 导出帧画到并排画布（录制源），预览画布同步显示并排画面（无分割条）
      drawExportFrame();
      exportPreviewTick += 1;
      if (exportPreviewTick % 2 === 0) {
        blitExportToPreview();
        drawMini(0);
        drawMini(1);
      }
      updateExportProgress(t, dur);
    } else {
      draw();
      loopTick += 1;
      if (loopTick % 4 === 0) {
        drawMini(0);
        drawMini(1);
      }
    }
    updatePlayhead();
    updateTimeReadout();
    rafId = requestAnimationFrame(loop);
  }

  function finishPlayback() {
    const [a, b] = state.videos;
    const dur = compareDuration();
    state.currentT = dur;
    state.playing = false;
    cancelAnimationFrame(rafId);
    if (a) { try { a.el.pause(); } catch { /* ignore */ } }
    if (b) { try { b.el.pause(); } catch { /* ignore */ } }
    if (state.exporting) {
      drawExportFrame();
      blitExportToPreview();
    } else {
      draw();
    }
    updatePlayhead();
    updateTimeReadout();
    updateTransport();
    if (state.exporting) stopExport();
  }

  /* ------------------------------------------------------------
     导出
     ------------------------------------------------------------ */
  function pickRecorder(stream) {
    if (typeof MediaRecorder === 'undefined') return null;
    const bitrate = Math.round(clamp(exportCanvas.width * exportCanvas.height * 4.5, 1500000, 24000000));
    const base = { videoBitsPerSecond: bitrate, audioBitsPerSecond: 128000 };
    const candidates = [
      'video/mp4;codecs=avc1.640028,mp4a.40.2',
      'video/mp4;codecs=avc1.4D401F,mp4a.40.2',
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4;codecs=avc1,mp4a.40.2',
      'video/mp4',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm'
    ];
    for (const mime of candidates) {
      let supported = false;
      try { supported = MediaRecorder.isTypeSupported(mime); } catch { /* ignore */ }
      if (!supported) continue;
      try {
        const recorder = new MediaRecorder(stream, { ...base, mimeType: mime });
        return { recorder, mime };
      } catch { /* try next */ }
    }
    try {
      const recorder = new MediaRecorder(stream, base);
      return { recorder, mime: recorder.mimeType || 'video/webm' };
    } catch {
      return null;
    }
  }

  function updateExportProgress(t, dur) {
    const p = clamp(t / dur, 0, 1);
    progressFill.style.width = `${(p * 100).toFixed(1)}%`;
    progressText.textContent = `录制中 ${fmt(t)} / ${fmt(dur)} · ${Math.round(p * 100)}%`;
  }

  async function acquireWakeLock() {
    try {
      if (navigator.wakeLock && navigator.wakeLock.request) {
        wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch { wakeLock = null; }
  }

  async function releaseWakeLock() {
    try {
      if (wakeLock) await wakeLock.release();
    } catch { /* ignore */ }
    wakeLock = null;
  }

  function stopExport() {
    const es = state.exportState;
    if (!es) return;
    try {
      if (es.recorder.state !== 'inactive') es.recorder.stop();
    } catch { /* ignore */ }
  }

  function cancelExport() {
    const es = state.exportState;
    if (!es) return;
    es.cancelled = true;
    pause();
    if (es.recorder.state === 'inactive') {
      // 尚未开始录制，直接收尾
      es.stream.getVideoTracks().forEach((t) => { try { t.stop(); } catch { /* ignore */ } });
      releaseWakeLock();
      state.exporting = false;
      state.exportState = null;
      exportProgress.hidden = true;
      updateTransport();
      restorePreview(es);
      toast('已取消导出');
    } else {
      try { es.recorder.stop(); } catch { /* ignore */ }
    }
  }

  function showExportResult(blob, ext, dur) {
    if (resultVideo.src) {
      try { URL.revokeObjectURL(resultVideo.src); } catch { /* ignore */ }
    }
    const url = URL.createObjectURL(blob);
    resultVideo.src = url;
    const [a, b] = state.videos;
    const name = `compare-${baseName(a && a.name)}-vs-${baseName(b && b.name)}.${ext}`;
    downloadLink.href = url;
    downloadLink.download = name;
    resultMeta.textContent = `${ext.toUpperCase()} · ${formatBytes(blob.size)} · ${fmt(dur)} · ${exportCanvas.width}×${exportCanvas.height}`;
    exportResult.hidden = false;

    // 自动下载一次
    try {
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch { /* ignore */ }
    toast('导出完成，已开始下载');
  }

  async function startExport() {
    if (!canCompare() || state.exporting) return;
    if (typeof MediaRecorder === 'undefined' || typeof canvas.captureStream !== 'function') {
      toast('当前浏览器不支持导出，请使用新版 Chrome / Edge');
      return;
    }
    if (state.playing) pause();
    previewTarget = null;
    ensureAudio();

    const dur = compareDuration();

    // 导出画布：单画面宽度 × 2，视频 1 在左、视频 2 在右，等宽并排
    const singleW = canvas.width;
    const singleH = canvas.height;
    exportCanvas.width = singleW * 2;
    exportCanvas.height = singleH;
    const stream = exportCanvas.captureStream(30);

    if (state.audioMode !== 'none') {
      const track = getExportAudioTrack();
      if (track) stream.addTrack(track);
    }

    const picked = pickRecorder(stream);
    if (!picked) {
      stream.getVideoTracks().forEach((t) => { try { t.stop(); } catch { /* ignore */ } });
      toast('无法启动录制，当前浏览器可能不支持 MediaRecorder');
      return;
    }
    const { recorder, mime } = picked;
    const ext = mime.includes('mp4') ? 'mp4' : 'webm';
    const chunks = [];

    const es = { recorder, stream, mime, ext, chunks, cancelled: false, failed: false, duration: dur, previewW: singleW, previewH: singleH };
    state.exportState = es;
    state.exporting = true;

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size) chunks.push(e.data);
    };
    recorder.onerror = () => {
      es.cancelled = true;
      es.failed = true;
      try { if (recorder.state !== 'inactive') recorder.stop(); } catch { /* ignore */ }
    };
    recorder.onstop = () => {
      stream.getVideoTracks().forEach((t) => { try { t.stop(); } catch { /* ignore */ } });
      releaseWakeLock();
      state.exporting = false;
      state.exportState = null;
      exportProgress.hidden = true;
      updateTransport();
      restorePreview(es);
      if (es.cancelled) {
        toast(es.failed ? '导出失败，请重试或更换浏览器' : '已取消导出');
        return;
      }
      const blob = new Blob(chunks, { type: mime.split(';')[0] || 'video/webm' });
      if (!blob.size) {
        toast('导出失败：没有录到数据');
        return;
      }
      showExportResult(blob, ext, dur);
    };

    exportProgress.hidden = false;
    progressFill.style.width = '0%';
    progressText.textContent = '准备中…';
    updateTransport();

    // 预览画布切换为并排尺寸，导出期间直接展示导出画面（无分割条）
    canvas.width = exportCanvas.width;
    canvas.height = exportCanvas.height;

    await acquireWakeLock();
    await waitPreviewIdle();

    state.currentT = 0;
    exportPreviewTick = 0;
    drawExportFrame();
    blitExportToPreview();
    updatePlayhead();
    updateTimeReadout();
    await seekAll(0);
    if (state.exportState !== es) return; // 已被取消
    drawExportFrame();
    blitExportToPreview();

    try {
      recorder.start(250);
    } catch (err) {
      es.cancelled = true;
      state.exporting = false;
      state.exportState = null;
      exportProgress.hidden = true;
      updateTransport();
      restorePreview(es);
      stream.getVideoTracks().forEach((t) => { try { t.stop(); } catch { /* ignore */ } });
      releaseWakeLock();
      toast('无法开始录制：' + (err && err.message ? err.message : err));
      return;
    }

    state.playing = true;
    const [a, b] = state.videos;
    try {
      await Promise.all([a.el.play(), b.el.play()]);
    } catch (err) {
      es.cancelled = true;
      es.failed = true;
      pause();
      stopExport();
      toast('无法开始播放：' + (err && err.message ? err.message : err));
      return;
    }
    if (!state.playing) return;
    cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(loop);
  }

  /* ------------------------------------------------------------
     对比条交互
     ------------------------------------------------------------ */
  function splitFromEvent(e) {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width) return 0.5;
    return clamp((e.clientX - rect.left) / rect.width, 0.02, 0.98);
  }

  let draggingSplit = false;

  canvas.addEventListener('pointerdown', (e) => {
    if (!canCompare() || state.exporting) return;
    e.preventDefault();
    draggingSplit = true;
    try { canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    canvas.classList.add('dragging');
    state.split = splitFromEvent(e);
    draw();
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!draggingSplit) return;
    state.split = splitFromEvent(e);
    draw();
  });

  const endSplitDrag = (e) => {
    if (!draggingSplit) return;
    draggingSplit = false;
    canvas.classList.remove('dragging');
    try { canvas.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  };
  canvas.addEventListener('pointerup', endSplitDrag);
  canvas.addEventListener('pointercancel', endSplitDrag);

  canvas.addEventListener('keydown', (e) => {
    if (!canCompare() || state.exporting) return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const step = e.shiftKey ? 0.1 : 0.02;
    state.split = clamp(state.split + (e.key === 'ArrowRight' ? step : -step), 0.02, 0.98);
    draw();
  });

  /* ------------------------------------------------------------
     初始化与事件绑定
     ------------------------------------------------------------ */
  slots = $$('.source-card').map((card, index) => {
    const trimmer = new Trimmer($('.trimmer', card), (final, started, which) => onTrimChanged(index, final, started, which));
    const slot = {
      card,
      trimmer,
      dropzone: $('.dropzone', card),
      input: $('input[type=file]', card),
      info: $('.source-info', card),
      fileName: $('.file-name', card),
      fileMeta: $('.file-meta', card),
      removeBtn: $('.remove', card),
      track: $('.track', card),
      mini: $('.mini-preview', card),
      miniCtx: $('.mini-preview', card).getContext('2d'),
      miniTime: $('.mini-time', card),
      stripGen: 0
    };

    slot.dropzone.addEventListener('click', () => {
      if (state.exporting) { toast('正在导出，请稍后再操作'); return; }
      slot.input.click();
    });
    slot.dropzone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        slot.input.click();
      }
    });
    slot.input.addEventListener('change', () => {
      const file = slot.input.files && slot.input.files[0];
      if (file) loadFile(index, file);
    });
    slot.dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      slot.dropzone.classList.add('dragover');
    });
    slot.dropzone.addEventListener('dragleave', () => slot.dropzone.classList.remove('dragover'));
    slot.dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      slot.dropzone.classList.remove('dragover');
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) loadFile(index, file);
    });
    slot.removeBtn.addEventListener('click', () => clearSlot(index));

    return slot;
  });

  // 防止文件拖到页面空白处被浏览器直接打开
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  playBtn.addEventListener('click', togglePlay);
  restartBtn.addEventListener('click', restart);
  exportBtn.addEventListener('click', startExport);
  cancelExportBtn.addEventListener('click', cancelExport);

  fitSelect.addEventListener('change', () => {
    state.fit = fitSelect.value;
    draw();
  });

  audioSelect.addEventListener('change', () => {
    state.audioMode = audioSelect.value;
    if (audioCtx) applyAudio();
  });

  resSelect.addEventListener('change', () => {
    if (state.exporting) return;
    setCanvasSize();
  });

  document.addEventListener('keydown', (e) => {
    if (e.code !== 'Space') return;
    const tag = (e.target && e.target.tagName ? e.target.tagName : '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'button' || tag === 'a') return;
    e.preventDefault();
    togglePlay();
  });

  // 初始绘制
  setCanvasSize();
  updateAll();
})();
