(() => {
  "use strict";

  /* =========================================================================
   * CẤU HÌNH API ESP32-C3 (ST7735 160×80 / 80×160)
   *
   * Các endpoint gọn nhẹ phía firmware:
   *   GET  /api/status    -> { mode, batteryPct, isCharging, scrollCfg, gifSize }
   *   POST /api/mode      -> JSON { mode: "static"|"anim"|"scroll", orientation }
   *   POST /upload        -> FormData field "file" (25,600 B RGB565 ảnh tĩnh)
   *   POST /api/anim/gif  -> Raw binary chunk (16 KB/lần) kèm query offset, total, chunk, chunks, final
   *   POST /api/scroll    -> JSON { text, fgColor, bgColor, fg565, bg565, speed, width, height, orientation }
   *   POST /api/wifi/off  -> Trả 200 rồi tắt SoftAP / Wi-Fi
   * ========================================================================= */
  const ESP32_CONFIG = {
    screen: { width: 160, height: 80 },
    statusUrl: "/api/status",
    modeUrl: "/api/mode",
    staticUploadUrl: "/upload",
    animGifUrl: "/api/anim/gif",
    scrollUrl: "/api/scroll",
    wifiOffUrl: "/api/wifi/off",
    formFieldName: "file",
    filename: "image.raw",
    endian: "big",
    maxGifBytes: 350 * 1024,          // 350 KB giới hạn an toàn cho ESP32-C3 LittleFS
    gifChunkBytes: 16 * 1024,         // Gửi từng mảnh 16 KB để tránh tràn RAM
    maxVideoInputBytes: 40 * 1024 * 1024,
    maxVideoFrames: 32,
    maxScrollChars: 120,
    statusPollMs: 20000,
    timeoutMs: 15000
  };

  const state = {
    mode: "static",           // "static" | "anim" | "scroll"
    orientation: "landscape", // "landscape" (160x80) | "portrait" (80x160)
    flip180: false,
    gifBakedFlip: false,
    // Static image
    hasImage: false,
    srcCanvas: null,
    srcW: 0,
    srcH: 0,
    coverScale: 1,
    zoomPct: 100,
    offsetX: 0,
    offsetY: 0,
    brighten: false,
    // Animation GIF
    gifBytes: null,           // Uint8Array
    gifUrl: null,             // ObjectURL for live <img> preview
    gifTooLarge: false,
    videoEl: null,
    videoUrl: null,
    videoDuration: 0,
    videoFps: 8,
    videoStart: 0,
    videoDur: 2.5,
    // Full-bleed marquee
    scrollText: "Hanh Cute",
    scrollFg: "#FFEBF5",
    scrollBg: "#2D243B",
    scrollSpeed: 48,
    scrollOffset: 0,
    scrollLastTs: 0,
    // Device / UI
    busy: false,
    wifiOffDone: false,
    wifiConfirmTimer: null,
    statusTimer: null,
    statusSupported: true
  };

  const exportCanvas = document.createElement("canvas");
  const exportCtx = exportCanvas.getContext("2d", { willReadFrequently: true });
  const measureCanvas = document.createElement("canvas");
  const measureCtx = measureCanvas.getContext("2d");
  const lutBuf = new Uint8Array(256);

  const $ = (id) => document.getElementById(id);
  const battBadge = $("battBadge");
  const battIcon = $("battIcon");
  const battText = $("battText");
  const chrgTag = $("chrgTag");
  const statusBadge = $("statusBadge");
  const statusText = $("statusText");

  const modeTabs = $("modeTabs");
  const tabButtons = [$("tabStatic"), $("tabAnim"), $("tabScroll")];
  const panels = { static: $("panelStatic"), anim: $("panelAnim"), scroll: $("panelScroll") };

  const orientToggle = $("orientToggle");
  const btnLandscape = $("btnLandscape");
  const btnPortrait = $("btnPortrait");
  const btnFlip180 = $("btnFlip180");
  const btnReset = $("btnReset");
  const hairclip = $("hairclip");
  const screenBox = $("screenBox");
  const previewCanvas = $("previewCanvas");
  const previewCtx = previewCanvas.getContext("2d");
  const gifPreview = $("gifPreview");
  const emptyOverlay = $("emptyOverlay");
  const emptyIcon = $("emptyIcon");
  const emptyText = $("emptyText");

  // Static controls
  const zoomSlider = $("zoomSlider");
  const zoomVal = $("zoomVal");
  const zoomMinus = $("zoomMinus");
  const zoomPlus = $("zoomPlus");
  const btnBrighten = $("btnBrighten");
  const btnChoose = $("btnChoose");
  const fileStatic = $("fileStatic");

  // Animation controls
  const gifLimitBox = $("gifLimitBox");
  const gifLimitLabel = $("gifLimitLabel");
  const gifSizeLabel = $("gifSizeLabel");
  const gifLimitFill = $("gifLimitFill");
  const btnGifPick = $("btnGifPick");
  const btnVideoPick = $("btnVideoPick");
  const fileGif = $("fileGif");
  const fileVideo = $("fileVideo");
  const videoTrimBox = $("videoTrimBox");
  const videoName = $("videoName");
  const videoMeta = $("videoMeta");
  const vidStart = $("vidStart");
  const vidStartVal = $("vidStartVal");
  const vidDur = $("vidDur");
  const vidDurVal = $("vidDurVal");
  const vidFps = $("vidFps");
  const vidFpsVal = $("vidFpsVal");
  const btnEncodeGif = $("btnEncodeGif");

  // Marquee controls
  const scrollTextEl = $("scrollText");
  const scrollCharCount = $("scrollCharCount");
  const scrollFgEl = $("scrollFg");
  const scrollBgEl = $("scrollBg");
  const scrollSpeedEl = $("scrollSpeed");
  const scrollSpeedVal = $("scrollSpeedVal");

  // Actions
  const btnApply = $("btnApply");
  const applyText = $("applyText");
  const btnWifiOff = $("btnWifiOff");
  const wifiOffText = $("wifiOffText");
  const progressWrap = $("progressWrap");
  const progressLabel = $("progressLabel");
  const progressPct = $("progressPct");
  const progressBar = $("progressBar");
  const bannerSuccess = $("bannerSuccess");
  const successMsg = $("successMsg");
  const bannerWarn = $("bannerWarn");
  const warnMsg = $("warnMsg");
  const bannerError = $("bannerError");
  const errorMsg = $("errorMsg");
  const footerHint = $("footerHint");

  const activePointers = new Map();
  let pinchStartDist = 0;
  let pinchStartZoom = 100;
  let rafStaticPending = false;
  let marqueeRafId = 0;
  let morphTimer = null;
  let flipCleanupTimer = null;

  /* -----------------------------------------------------------------------
   * Helpers
   * ----------------------------------------------------------------------- */
  function getTargetSize() {
    const baseW = ESP32_CONFIG.screen.width;
    const baseH = ESP32_CONFIG.screen.height;
    return state.orientation === "landscape"
      ? { w: baseW, h: baseH }
      : { w: baseH, h: baseW };
  }

  function getExpectedStaticBytes() {
    const { w, h } = getTargetSize();
    return w * h * 2;
  }

  function fmtKB(bytes) {
    return (bytes / 1024).toFixed(bytes >= 10240 ? 0 : 1) + " KB";
  }

  function rgbTo565(r, g, b) {
    return ((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3);
  }

  function hexTo565(hex) {
    const clean = (hex || "#000000").replace("#", "");
    const num = parseInt(clean.length === 3 ? clean.replace(/(.)/g, "$1$1") : clean, 16) || 0;
    return rgbTo565((num >> 16) & 255, (num >> 8) & 255, num & 255);
  }

  function quantizeImgDataToRGB565(imgData) {
    const data = imgData.data;
    const out = new Uint8Array((data.length >> 2) * 2);
    for (let i = 0, o = 0; i < data.length; i += 4, o += 2) {
      const r5 = data[i] >> 3;
      const g6 = data[i + 1] >> 2;
      const b5 = data[i + 2] >> 3;
      data[i] = (r5 << 3) | (r5 >> 2);
      data[i + 1] = (g6 << 2) | (g6 >> 4);
      data[i + 2] = (b5 << 3) | (b5 >> 2);
      data[i + 3] = 255;
      const v = (r5 << 11) | (g6 << 5) | b5;
      out[o] = (v >> 8) & 0xFF;
      out[o + 1] = v & 0xFF;
    }
    return out;
  }

  function setStatus(text, kind) {
    statusText.textContent = text;
    statusBadge.className = "status-badge" + (kind ? " is-" + kind : "");
  }

  function hideBanners() {
    bannerSuccess.classList.remove("visible");
    bannerWarn.classList.remove("visible");
    bannerError.classList.remove("visible");
  }

  function showBanner(type, text) {
    if (type === "success") {
      bannerError.classList.remove("visible");
      bannerWarn.classList.remove("visible");
      successMsg.textContent = text;
      bannerSuccess.classList.add("visible");
    } else if (type === "warn") {
      warnMsg.textContent = text;
      bannerWarn.classList.add("visible");
    } else {
      bannerSuccess.classList.remove("visible");
      errorMsg.textContent = text;
      bannerError.classList.add("visible");
    }
  }

  function setProgress(pct, label) {
    const clamped = Math.max(0, Math.min(100, Math.round(pct)));
    progressWrap.classList.add("visible");
    progressBar.style.width = clamped + "%";
    progressPct.textContent = clamped + "%";
    if (label) progressLabel.textContent = label;
  }

  function hideProgress() {
    progressWrap.classList.remove("visible");
  }

  async function fetchWithTimeout(url, opts = {}, timeoutMs = ESP32_CONFIG.timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...opts, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  function updateApplyState() {
    if (state.mode === "static") {
      applyText.textContent = "Áp dụng & Lưu";
      btnApply.disabled = state.busy || state.wifiOffDone || !state.hasImage;
    } else if (state.mode === "anim") {
      applyText.textContent = "Lưu & Nạp";
      btnApply.disabled = state.busy || state.wifiOffDone || !state.gifBytes || state.gifTooLarge;
    } else {
      applyText.textContent = "Lưu & Hiển thị";
      btnApply.disabled = state.busy || state.wifiOffDone || !state.scrollText.trim();
    }
  }

  function setBusy(flag) {
    state.busy = flag;
    btnChoose.disabled = flag;
    btnGifPick.disabled = flag;
    btnVideoPick.disabled = flag;
    btnEncodeGif.disabled = flag || !state.videoEl;
    if (btnFlip180) btnFlip180.disabled = flag || state.wifiOffDone;
    btnWifiOff.disabled = flag || state.wifiOffDone;
    updateApplyState();
  }

  function syncScreenVisuals() {
    const showGif = state.mode === "anim" && Boolean(state.gifUrl);
    gifPreview.classList.toggle("hidden", !showGif);
    previewCanvas.style.opacity = showGif ? "0" : "";

    if (state.mode === "scroll") {
      screenBox.style.backgroundColor = state.scrollBg;
      emptyOverlay.classList.add("hidden");
    } else {
      screenBox.style.backgroundColor = "";
      if (state.mode === "static") {
        emptyIcon.src = "./assets/icons/image.svg";
        emptyText.textContent = "Chạm để chọn ảnh";
        emptyOverlay.classList.toggle("hidden", state.hasImage);
      } else {
        emptyIcon.src = "./assets/icons/film.svg";
        emptyText.textContent = "Chạm để chọn .gif";
        emptyOverlay.classList.toggle("hidden", Boolean(state.gifUrl) || Boolean(state.videoEl));
      }
    }
  }

  /* -----------------------------------------------------------------------
   * Pure-JS GIF89a LZW Encoder (zero dependencies, 256-color fixed palette)
   * ----------------------------------------------------------------------- */
  function buildGifPalette() {
    const pal = new Uint8Array(256 * 3);
    let p = 0;
    // 0..215: 6x6x6 RGB cube
    for (let r = 0; r < 6; r++) {
      for (let g = 0; g < 6; g++) {
        for (let b = 0; b < 6; b++) {
          pal[p++] = r * 51;
          pal[p++] = g * 51;
          pal[p++] = b * 51;
        }
      }
    }
    // 216..255: 40 smooth neutral grays for crisp skin/text
    for (let i = 0; i < 40; i++) {
      const v = Math.round((i * 255) / 39);
      pal[p++] = v;
      pal[p++] = v;
      pal[p++] = v;
    }
    return pal;
  }

  function rgbaToPaletteIndices(rgba, w, h) {
    // Fast O(1) mapping with light 2x2 Bayer ordered dithering
    const bayer = [0, 2, 3, 1];
    const idx = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      const rowOff = y * w;
      for (let x = 0; x < w; x++) {
        const pi = (rowOff + x) << 2;
        const d = (bayer[((y & 1) << 1) | (x & 1)] - 1.5) * 10;
        let r = rgba[pi] + d;
        let g = rgba[pi + 1] + d;
        let b = rgba[pi + 2] + d;
        r = r < 0 ? 0 : (r > 255 ? 255 : r);
        g = g < 0 ? 0 : (g > 255 ? 255 : g);
        b = b < 0 ? 0 : (b > 255 ? 255 : b);
        const ri = Math.min(5, Math.floor((r + 25.5) / 51));
        const gi = Math.min(5, Math.floor((g + 25.5) / 51));
        const bi = Math.min(5, Math.floor((b + 25.5) / 51));
        idx[rowOff + x] = ri * 36 + gi * 6 + bi;
      }
    }
    return idx;
  }

  function lzwEncodeIndices(indices) {
    const CLEAR = 256;
    const EOI = 257;
    const out = [];
    let curByte = 0;
    let curBits = 0;

    const writeBits = (code, bits) => {
      curByte |= code << curBits;
      curBits += bits;
      while (curBits >= 8) {
        out.push(curByte & 0xFF);
        curByte >>= 8;
        curBits -= 8;
      }
    };

    const TABLE_SIZE = 5003;
    const keys = new Int32Array(TABLE_SIZE).fill(-1);
    const vals = new Int16Array(TABLE_SIZE);
    let codeSize = 9;
    let nextCode = 258;

    const resetTable = () => {
      keys.fill(-1);
      codeSize = 9;
      nextCode = 258;
    };

    writeBits(CLEAR, codeSize);
    if (indices.length === 0) {
      writeBits(EOI, codeSize);
      if (curBits > 0) out.push(curByte & 0xFF);
      return out;
    }

    let ent = indices[0];
    for (let i = 1; i < indices.length; i++) {
      const k = indices[i];
      const fkey = (k << 12) | ent;
      let h = (fkey * 2654435761) >>> 0;
      h = h % TABLE_SIZE;
      let found = -1;
      while (keys[h] !== -1) {
        if (keys[h] === fkey) { found = vals[h]; break; }
        h++;
        if (h === TABLE_SIZE) h = 0;
      }
      if (found !== -1) {
        ent = found;
      } else {
        writeBits(ent, codeSize);
        if (nextCode < 4096) {
          keys[h] = fkey;
          vals[h] = nextCode++;
          if (nextCode > (1 << codeSize) && codeSize < 12) codeSize++;
        } else {
          writeBits(CLEAR, codeSize);
          resetTable();
        }
        ent = k;
      }
    }
    writeBits(ent, codeSize);
    writeBits(EOI, codeSize);
    if (curBits > 0) out.push(curByte & 0xFF);
    return out;
  }

  function encodeFramesToGif(framesRgba, w, h, fps) {
    const buf = [];
    const pushBytes = (arr) => { for (let i = 0; i < arr.length; i++) buf.push(arr[i]); };
    const pushU16 = (v) => { buf.push(v & 0xFF, (v >> 8) & 0xFF); };

    // Header "GIF89a"
    pushBytes([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
    // Logical Screen Descriptor
    pushU16(w);
    pushU16(h);
    buf.push(0xF7, 0x00, 0x00); // GCT=1, 256 colors
    // Global Color Table
    pushBytes(buildGifPalette());
    // NETSCAPE2.0 infinite loop extension
    pushBytes([0x21, 0xFF, 0x0B, 0x4E, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2E, 0x30, 0x03, 0x01, 0x00, 0x00, 0x00]);

    const delayCS = Math.max(2, Math.round(100 / Math.max(1, fps)));
    for (let f = 0; f < framesRgba.length; f++) {
      // Graphic Control Extension
      pushBytes([0x21, 0xF9, 0x04, 0x04, delayCS & 0xFF, (delayCS >> 8) & 0xFF, 0x00, 0x00]);
      // Image Descriptor
      buf.push(0x2C);
      pushU16(0); pushU16(0);
      pushU16(w); pushU16(h);
      buf.push(0x00);
      // LZW Image Data
      buf.push(8); // minCodeSize
      const lzw = lzwEncodeIndices(rgbaToPaletteIndices(framesRgba[f], w, h));
      for (let off = 0; off < lzw.length; off += 255) {
        const chunkLen = Math.min(255, lzw.length - off);
        buf.push(chunkLen);
        for (let j = 0; j < chunkLen; j++) buf.push(lzw[off + j]);
      }
      buf.push(0x00); // block terminator
    }
    buf.push(0x3B); // trailer
    return new Uint8Array(buf);
  }

  /* -----------------------------------------------------------------------
   * Device Status (GET /api/status) & Battery/CHRG
   * ----------------------------------------------------------------------- */
  function renderBattery(pct, isCharging) {
    if (typeof pct !== "number" || Number.isNaN(pct)) {
      battBadge.classList.add("hidden");
      return;
    }
    const clamped = Math.max(0, Math.min(100, Math.round(pct)));
    battBadge.classList.remove("hidden");
    battText.textContent = clamped + "%";
    battBadge.classList.toggle("is-charging", Boolean(isCharging));
    battBadge.classList.toggle("is-low", !isCharging && clamped <= 20);
    battIcon.src = isCharging ? "./assets/icons/battery-charging.svg" : "./assets/icons/battery.svg";
    chrgTag.classList.toggle("hidden", !isCharging);
  }

  async function fetchDeviceStatus(hydrateControls = false) {
    if (location.protocol === "file:" || state.wifiOffDone || !state.statusSupported) return;
    try {
      const res = await fetchWithTimeout(ESP32_CONFIG.statusUrl, { cache: "no-store" }, 4000);
      if (res.status === 404) { state.statusSupported = false; return; }
      if (!res.ok) return;
      const data = await res.json();
      renderBattery(data.batteryPct, data.isCharging);

      if (hydrateControls) {
        if (data.scrollCfg && typeof data.scrollCfg === "object") {
          const sc = data.scrollCfg;
          if (typeof sc.text === "string" && sc.text) {
            state.scrollText = sc.text.slice(0, ESP32_CONFIG.maxScrollChars);
            scrollTextEl.value = state.scrollText;
          }
          if (typeof sc.fgColor === "string") { state.scrollFg = sc.fgColor; scrollFgEl.value = sc.fgColor; }
          if (typeof sc.bgColor === "string") { state.scrollBg = sc.bgColor; scrollBgEl.value = sc.bgColor; }
          if (typeof sc.speed === "number") { state.scrollSpeed = sc.speed; scrollSpeedEl.value = String(sc.speed); }
          syncScrollControls();
        }
        if (data.mode === "static" || data.mode === "anim" || data.mode === "scroll") {
          switchMode(data.mode, true);
        }
      }
    } catch (_) {}
  }

  /* -----------------------------------------------------------------------
   * Mode switching
   * ----------------------------------------------------------------------- */
  function stopMarqueeLoop() {
    if (marqueeRafId) {
      cancelAnimationFrame(marqueeRafId);
      marqueeRafId = 0;
    }
  }

  function startMarqueeLoop() {
    stopMarqueeLoop();
    state.scrollLastTs = performance.now();
    const tick = (now) => {
      if (state.mode !== "scroll") { marqueeRafId = 0; return; }
      const dt = Math.min(0.08, (now - state.scrollLastTs) / 1000);
      state.scrollLastTs = now;
      state.scrollOffset += state.scrollSpeed * dt;
      renderMarqueeFrame();
      marqueeRafId = requestAnimationFrame(tick);
    };
    marqueeRafId = requestAnimationFrame(tick);
  }

  function switchMode(nextMode, silent = false) {
    if (state.mode === nextMode && !silent) return;
    stopMarqueeLoop();
    state.mode = nextMode;
    modeTabs.setAttribute("data-active", nextMode);

    tabButtons.forEach((btn) => {
      const active = btn.dataset.mode === nextMode;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    });
    Object.keys(panels).forEach((k) => panels[k].classList.toggle("active", k === nextMode));

    screenBox.classList.toggle("is-non-drag", nextMode !== "static");
    if (!silent) hideBanners();
    syncScreenVisuals();
    updateApplyState();

    if (nextMode === "static") {
      footerHint.textContent = "Kéo để căn ảnh, chụm 2 ngón để phóng to.";
      renderStaticPreview();
    } else if (nextMode === "anim") {
      footerHint.textContent = "Tải file .gif nhẹ hoặc cắt video ngắn rồi nhấn Lưu & Nạp.";
      updateGifLimitUI();
      if (!state.gifUrl && state.videoEl) drawVideoFrameToPreview();
    } else {
      footerHint.textContent = "Nền phủ kín 100% đúng tỷ lệ màn ST7735.";
      state.scrollOffset = 0;
      syncScrollControls();
      renderMarqueeFrame();
      startMarqueeLoop();
    }
  }

  /* -----------------------------------------------------------------------
   * Static image engine
   * ----------------------------------------------------------------------- */
  function loadImageFromBlob(blob, maxSide = 1024) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        let tw = img.naturalWidth || img.width;
        let th = img.naturalHeight || img.height;
        if (!tw || !th) { URL.revokeObjectURL(url); reject(new Error("Không đọc được kích thước ảnh.")); return; }
        if (maxSide > 0 && Math.max(tw, th) > maxSide) {
          const r = maxSide / Math.max(tw, th);
          tw = Math.max(1, Math.round(tw * r));
          th = Math.max(1, Math.round(th * r));
        }
        const c = document.createElement("canvas");
        c.width = tw;
        c.height = th;
        c.getContext("2d").drawImage(img, 0, 0, tw, th);
        URL.revokeObjectURL(url);
        resolve(c);
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Không mở được định dạng ảnh này.")); };
      img.src = url;
    });
  }

  function buildBrightenLUT() {
    const bOffset = 18 * 2.1;
    const cMapped = 12 * 2.2;
    const factor = (259 * (cMapped + 255)) / (255 * (259 - cMapped));
    for (let i = 0; i < 256; i++) {
      let v = factor * (i - 128) + 128 + bOffset;
      lutBuf[i] = v < 0 ? 0 : (v > 255 ? 255 : v | 0);
    }
    return lutBuf;
  }

  function computeCoverScale() {
    if (!state.hasImage) return 1;
    const { w, h } = getTargetSize();
    return Math.max(w / state.srcW, h / state.srcH);
  }

  function clampOffset() {
    if (!state.hasImage) { state.offsetX = 0; state.offsetY = 0; return; }
    const { w, h } = getTargetSize();
    const scale = state.coverScale * (state.zoomPct / 100);
    const maxX = Math.max(0, (state.srcW * scale - w) / 2);
    const maxY = Math.max(0, (state.srcH * scale - h) / 2);
    state.offsetX = Math.max(-maxX, Math.min(maxX, state.offsetX));
    state.offsetY = Math.max(-maxY, Math.min(maxY, state.offsetY));
  }

  function syncStaticControls() {
    zoomSlider.value = String(Math.round(state.zoomPct));
    zoomVal.textContent = Math.round(state.zoomPct) + "%";
    btnBrighten.classList.toggle("active", state.brighten);
    btnBrighten.setAttribute("aria-pressed", String(state.brighten));
  }

  function ensurePreviewCanvasSize(w, h) {
    const scale = 2;
    if (previewCanvas.width !== w * scale || previewCanvas.height !== h * scale) {
      previewCanvas.width = w * scale;
      previewCanvas.height = h * scale;
    }
  }

  function renderStaticToExport(bakeFlip = false) {
    const { w, h } = getTargetSize();
    if (exportCanvas.width !== w || exportCanvas.height !== h) {
      exportCanvas.width = w;
      exportCanvas.height = h;
    }
    exportCtx.fillStyle = "#000000";
    exportCtx.fillRect(0, 0, w, h);
    if (!state.hasImage || !state.srcCanvas) return null;

    clampOffset();
    const scale = state.coverScale * (state.zoomPct / 100);
    const dw = state.srcW * scale;
    const dh = state.srcH * scale;
    exportCtx.imageSmoothingEnabled = true;
    exportCtx.imageSmoothingQuality = "high";
    if (bakeFlip) {
      exportCtx.save();
      exportCtx.translate(w, h);
      exportCtx.rotate(Math.PI);
      exportCtx.drawImage(state.srcCanvas, (w - dw) / 2 + state.offsetX, (h - dh) / 2 + state.offsetY, dw, dh);
      exportCtx.restore();
    } else {
      exportCtx.drawImage(state.srcCanvas, (w - dw) / 2 + state.offsetX, (h - dh) / 2 + state.offsetY, dw, dh);
    }

    const imgData = exportCtx.getImageData(0, 0, w, h);
    if (state.brighten) {
      const lut = buildBrightenLUT();
      const d = imgData.data;
      for (let i = 0; i < d.length; i += 4) {
        d[i] = lut[d[i]];
        d[i + 1] = lut[d[i + 1]];
        d[i + 2] = lut[d[i + 2]];
      }
    }
    const bytes = quantizeImgDataToRGB565(imgData);
    exportCtx.putImageData(imgData, 0, 0);
    return bytes;
  }

  function renderStaticPreview() {
    rafStaticPending = false;
    const { w, h } = getTargetSize();
    ensurePreviewCanvasSize(w, h);
    if (!state.hasImage) {
      previewCtx.fillStyle = "#EDE7F7";
      previewCtx.fillRect(0, 0, previewCanvas.width, previewCanvas.height);
      return;
    }
    renderStaticToExport();
    previewCtx.imageSmoothingEnabled = false;
    previewCtx.clearRect(0, 0, previewCanvas.width, previewCanvas.height);
    previewCtx.drawImage(exportCanvas, 0, 0, previewCanvas.width, previewCanvas.height);
  }

  function scheduleStaticRender() {
    if (!rafStaticPending) {
      rafStaticPending = true;
      requestAnimationFrame(renderStaticPreview);
    }
  }

  async function handleStaticFile(file) {
    if (!file) return;
    hideBanners();
    if (!file.type.startsWith("image/")) {
      showBanner("error", "Vui lòng chọn tệp hình ảnh (JPG, PNG, WebP...).");
      return;
    }
    try {
      const sc = await loadImageFromBlob(file, 1024);
      state.srcCanvas = sc;
      state.srcW = sc.width;
      state.srcH = sc.height;
      state.hasImage = true;
      state.zoomPct = 100;
      state.offsetX = 0;
      state.offsetY = 0;
      state.coverScale = computeCoverScale();
      syncScreenVisuals();
      syncStaticControls();
      hideProgress();
      renderStaticPreview();
      updateApplyState();
      setStatus("Đã chọn ảnh", "");
    } catch (err) {
      showBanner("error", err.message || "Không mở được ảnh này.");
    }
  }

  /* -----------------------------------------------------------------------
   * Animation Mode: Branch 1 (.gif) & Branch 2 (short video -> .gif)
   * ----------------------------------------------------------------------- */
  function setGifPreviewData(uint8Bytes, isOverLimit = false) {
    if (state.gifUrl) { URL.revokeObjectURL(state.gifUrl); state.gifUrl = null; }
    state.gifBytes = uint8Bytes;
    state.gifTooLarge = isOverLimit;
    if (uint8Bytes && !isOverLimit) {
      state.gifUrl = URL.createObjectURL(new Blob([uint8Bytes], { type: "image/gif" }));
      gifPreview.src = state.gifUrl;
    } else if (uint8Bytes && isOverLimit) {
      // Still clear preview URL so user doesn't accidentally upload an oversized file
      gifPreview.removeAttribute("src");
    } else {
      gifPreview.removeAttribute("src");
    }
    updateGifLimitUI(uint8Bytes ? uint8Bytes.byteLength : 0, isOverLimit);
    syncScreenVisuals();
    updateApplyState();
  }

  function updateGifLimitUI(sizeBytes = 0, isOver = false) {
    const max = ESP32_CONFIG.maxGifBytes;
    const pct = Math.min(100, Math.round((sizeBytes / max) * 100));
    gifLimitFill.style.width = pct + "%";
    gifSizeLabel.textContent = `${fmtKB(sizeBytes)} / ${fmtKB(max)}`;
    gifLimitBox.classList.toggle("is-over", isOver || sizeBytes > max);
    gifLimitBox.classList.toggle("is-warn", !isOver && sizeBytes > max * 0.78 && sizeBytes <= max);
    gifLimitLabel.textContent = (isOver || sizeBytes > max)
      ? "File GIF quá nặng — hãy giảm độ dài hoặc FPS"
      : `Giới hạn GIF: tối đa ${fmtKB(max)}`;
  }

  function isValidGifHeader(bytes) {
    if (!bytes || bytes.length < 10) return false;
    const h = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
    return h === "GIF87a" || h === "GIF89a";
  }

  async function handleGifFile(file) {
    if (!file) return;
    hideBanners();
    hideProgress();
    videoTrimBox.classList.add("hidden");
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      if (!isValidGifHeader(buf)) {
        setGifPreviewData(null, false);
        showBanner("error", "File này không phải ảnh GIF hợp lệ.");
        return;
      }
      if (buf.byteLength > ESP32_CONFIG.maxGifBytes) {
        setGifPreviewData(buf, true);
        setStatus("GIF quá nặng", "error");
        showBanner("error", `File GIF nặng ${fmtKB(buf.byteLength)}, vượt giới hạn ${fmtKB(ESP32_CONFIG.maxGifBytes)}. Hãy nén nhỏ hơn hoặc chuyển từ video ngắn.`);
        return;
      }
      setGifPreviewData(buf, false);
      state.gifBakedFlip = false;
      applyFlip180UI();
      setStatus("Sẵn sàng nạp GIF", "");
    } catch (err) {
      showBanner("error", err.message || "Không đọc được file GIF.");
    }
  }

  function clearVideoResource() {
    if (state.videoUrl) { URL.revokeObjectURL(state.videoUrl); state.videoUrl = null; }
    if (state.videoEl) {
      state.videoEl.removeAttribute("src");
      state.videoEl.load();
      state.videoEl = null;
    }
    state.videoDuration = 0;
  }

  function drawVideoFrameToPreview() {
    if (!state.videoEl || !state.videoEl.videoWidth) return;
    const { w, h } = getTargetSize();
    ensurePreviewCanvasSize(w, h);
    const v = state.videoEl;
    const scale = Math.max(previewCanvas.width / v.videoWidth, previewCanvas.height / v.videoHeight);
    const dw = v.videoWidth * scale;
    const dh = v.videoHeight * scale;
    previewCtx.fillStyle = "#000000";
    previewCtx.fillRect(0, 0, previewCanvas.width, previewCanvas.height);
    previewCtx.drawImage(v, (previewCanvas.width - dw) / 2, (previewCanvas.height - dh) / 2, dw, dh);
  }

  function seekVideo(video, targetTime) {
    return new Promise((resolve) => {
      const clamped = Math.max(0, Math.min(Math.max(0, (video.duration || 0) - 0.02), targetTime));
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        video.removeEventListener("seeked", finish);
        clearTimeout(t);
        resolve();
      };
      const t = setTimeout(finish, 900);
      video.addEventListener("seeked", finish, { once: true });
      try {
        if (Math.abs(video.currentTime - clamped) < 0.01) finish();
        else video.currentTime = clamped;
      } catch (_) {
        finish();
      }
    });
  }

  async function handleVideoFile(file) {
    if (!file) return;
    hideBanners();
    hideProgress();
    if (!file.type.startsWith("video/")) {
      showBanner("error", "Vui lòng chọn tệp video (MP4, WebM, MOV...).");
      return;
    }
    if (file.size > ESP32_CONFIG.maxVideoInputBytes) {
      showBanner("error", "Video quá nặng (>40 MB). Hãy chọn clip ngắn hơn nhé.");
      return;
    }
    clearVideoResource();
    setGifPreviewData(null, false);

    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    v.muted = true;
    v.playsInline = true;
    v.preload = "auto";
    v.src = url;

    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Không đọc được video (quá thời gian chờ).")), 8000);
        v.onloadeddata = () => { clearTimeout(timer); resolve(); };
        v.onerror = () => { clearTimeout(timer); reject(new Error("Trình duyệt không hỗ trợ định dạng video này.")); };
      });
      state.videoEl = v;
      state.videoUrl = url;
      state.videoDuration = Math.max(0.2, v.duration || 0);
      state.videoStart = 0;
      state.videoDur = Math.min(2.5, state.videoDuration);
      state.videoFps = 8;

      const maxStart = Math.max(0, state.videoDuration - 0.5);
      vidStart.max = maxStart.toFixed(1);
      vidStart.value = "0";
      vidStartVal.textContent = "0.0 s";
      vidDur.max = Math.min(4.0, Math.max(0.8, state.videoDuration)).toFixed(1);
      vidDur.value = state.videoDur.toFixed(1);
      vidDurVal.textContent = state.videoDur.toFixed(1) + " s";
      vidFps.value = "8";
      vidFpsVal.textContent = "8 fps";
      videoName.textContent = file.name;
      videoMeta.textContent = `${state.videoDuration.toFixed(1)}s`;
      videoTrimBox.classList.remove("hidden");

      await seekVideo(v, 0);
      drawVideoFrameToPreview();
      syncScreenVisuals();
      setStatus("Đã chọn video", "");
    } catch (err) {
      URL.revokeObjectURL(url);
      showBanner("error", err.message || "Không mở được video.");
    }
  }

  async function encodeVideoToGif() {
    if (!state.videoEl || state.busy) return;
    hideBanners();
    setBusy(true);
    setStatus("Đang tạo GIF...", "uploading");

    try {
      const v = state.videoEl;
      const { w, h } = getTargetSize();
      const fps = Math.max(6, Math.min(10, Number(vidFps.value) || 8));
      const start = Math.max(0, Math.min(Math.max(0, state.videoDuration - 0.2), Number(vidStart.value) || 0));
      const avail = Math.max(0.2, state.videoDuration - start);
      const dur = Math.max(0.3, Math.min(avail, Number(vidDur.value) || 2));
      const count = Math.min(ESP32_CONFIG.maxVideoFrames, Math.max(2, Math.round(dur * fps)));

      if (exportCanvas.width !== w || exportCanvas.height !== h) {
        exportCanvas.width = w;
        exportCanvas.height = h;
      }

      const framesRgba = [];
      const bakeFlip = state.flip180;
      const scale = Math.max(w / v.videoWidth, h / v.videoHeight);
      const dw = v.videoWidth * scale;
      const dh = v.videoHeight * scale;

      for (let i = 0; i < count; i++) {
        const t = start + (i / fps);
        setProgress(Math.round((i / count) * 78), `Đang cắt frame ${i + 1}/${count}...`);
        await seekVideo(v, t);
        exportCtx.fillStyle = "#000000";
        exportCtx.fillRect(0, 0, w, h);
        if (bakeFlip) {
          exportCtx.save();
          exportCtx.translate(w, h);
          exportCtx.rotate(Math.PI);
          exportCtx.drawImage(v, (w - dw) / 2, (h - dh) / 2, dw, dh);
          exportCtx.restore();
        } else {
          exportCtx.drawImage(v, (w - dw) / 2, (h - dh) / 2, dw, dh);
        }
        framesRgba.push(new Uint8ClampedArray(exportCtx.getImageData(0, 0, w, h).data));
      }

      setProgress(88, "Đang nén sang file .gif...");
      await new Promise((r) => setTimeout(r, 16));
      const gifBytes = encodeFramesToGif(framesRgba, w, h, fps);
      setProgress(100, "Tạo GIF xong!");

      if (gifBytes.byteLength > ESP32_CONFIG.maxGifBytes) {
        setGifPreviewData(gifBytes, true);
        state.gifBakedFlip = bakeFlip;
        applyFlip180UI();
        setStatus("GIF quá nặng", "error");
        showBanner("error", `GIF tạo ra nặng ${fmtKB(gifBytes.byteLength)}, vượt giới hạn ${fmtKB(ESP32_CONFIG.maxGifBytes)}. Hãy giảm Độ dài hoặc FPS rồi bấm "Tạo file .gif" lại.`);
      } else {
        setGifPreviewData(gifBytes, false);
        state.gifBakedFlip = bakeFlip;
        applyFlip180UI();
        setStatus("Sẵn sàng nạp GIF", "");
        showBanner("success", `Đã tạo GIF ${fmtKB(gifBytes.byteLength)} (${count} frame, ${fps} fps). Nhấn "Lưu & Nạp" để gửi lên kẹp tóc.`);
      }
    } catch (err) {
      setStatus("Lỗi tạo GIF", "error");
      showBanner("error", err.message || "Không chuyển được video sang GIF.");
      hideProgress();
    } finally {
      setBusy(false);
    }
  }

  /* -----------------------------------------------------------------------
   * Full-bleed Marquee Text Engine (100% edge-to-edge ST7735 ratio)
   * ----------------------------------------------------------------------- */
  function syncScrollControls() {
    scrollCharCount.textContent = `${state.scrollText.length} / ${ESP32_CONFIG.maxScrollChars}`;
    scrollSpeedVal.textContent = `${state.scrollSpeed} px/s`;
    if (state.mode === "scroll") {
      screenBox.style.backgroundColor = state.scrollBg;
    }
  }

  function renderMarqueeFrame() {
    const { w, h } = getTargetSize();
    ensurePreviewCanvasSize(w, h);
    if (exportCanvas.width !== w || exportCanvas.height !== h) {
      exportCanvas.width = w;
      exportCanvas.height = h;
    }

    // 100% full-bleed background color (zero border/bar/padding)
    exportCtx.fillStyle = state.scrollBg;
    exportCtx.fillRect(0, 0, w, h);

    const txt = state.scrollText.trim() || " ";
    const fontPx = Math.max(16, Math.round(Math.min(w, h) * 0.44));
    exportCtx.font = `700 ${fontPx}px "Quicksand", sans-serif`;
    exportCtx.textBaseline = "middle";
    exportCtx.fillStyle = state.scrollFg;

    measureCtx.font = exportCtx.font;
    const textW = Math.ceil(measureCtx.measureText(txt).width);
    const loopW = textW + w;
    let off = state.scrollOffset % loopW;
    if (off < 0) off += loopW;
    const x = w - off;

    exportCtx.fillText(txt, x, h / 2 + 1);
    const imgData = exportCtx.getImageData(0, 0, w, h);
    quantizeImgDataToRGB565(imgData);
    exportCtx.putImageData(imgData, 0, 0);

    previewCtx.imageSmoothingEnabled = false;
    previewCtx.drawImage(exportCanvas, 0, 0, previewCanvas.width, previewCanvas.height);
  }

  /* -----------------------------------------------------------------------
   * Save handlers (Static / Chunked GIF / Marquee)
   * ----------------------------------------------------------------------- */
  async function setDeviceMode(payload) {
    const res = await fetchWithTimeout(ESP32_CONFIG.modeUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (!res.ok) throw new Error(`Không chuyển được chế độ (${res.status}).`);
  }

  async function saveStatic() {
    setProgress(20, "Đang chuyển sang RGB565...");
    await new Promise((r) => requestAnimationFrame(() => r()));
    const rgb565 = renderStaticToExport(state.flip180);
    const expected = getExpectedStaticBytes();
    if (!rgb565 || rgb565.byteLength !== expected) {
      throw new Error("Kích thước ảnh xuất không hợp lệ.");
    }
    const { w, h } = getTargetSize();
    const form = new FormData();
    form.append(ESP32_CONFIG.formFieldName, new Blob([rgb565], { type: "application/octet-stream" }), ESP32_CONFIG.filename);
    form.append("width", String(w));
    form.append("height", String(h));
    form.append("orientation", state.orientation);
    form.append("flip180", "0");
    form.append("endian", ESP32_CONFIG.endian);

    setProgress(55, "Đang gửi ảnh tĩnh lên kẹp tóc...");
    const res = await fetchWithTimeout(ESP32_CONFIG.staticUploadUrl, { method: "POST", body: form });
    if (!res.ok) throw new Error(`Không lưu được ảnh tĩnh (HTTP ${res.status}).`);

    setProgress(88, "Đang áp dụng chế độ...");
    await setDeviceMode({ mode: "static", orientation: state.orientation, flip180: false });
    setProgress(100, "Hoàn tất!");
    setStatus("Đã lưu", "success");
    showBanner("success", "Đã lưu ảnh tĩnh và hiển thị lên kẹp tóc.");
  }

  async function saveAnimGif() {
    if (!state.gifBytes || state.gifTooLarge) {
      throw new Error("Chưa có file GIF hợp lệ để nạp.");
    }
    const data = state.gifBytes;
    const total = data.byteLength;
    const chunkSize = ESP32_CONFIG.gifChunkBytes;
    const chunks = Math.ceil(total / chunkSize);
    const { w, h } = getTargetSize();
    const needFwFlip = state.flip180 !== state.gifBakedFlip;

    for (let i = 0; i < chunks; i++) {
      const offset = i * chunkSize;
      const slice = data.subarray(offset, Math.min(total, offset + chunkSize));
      const isFinal = i === chunks - 1 ? 1 : 0;
      const pct = 8 + Math.round((i / chunks) * 84);
      setProgress(pct, `Đang nạp GIF: phần ${i + 1} / ${chunks}...`);

      const qs = `?offset=${offset}&total=${total}&chunk=${i}&chunks=${chunks}&final=${isFinal}&w=${w}&h=${h}&orientation=${encodeURIComponent(state.orientation)}&flip180=${needFwFlip ? 1 : 0}`;
      try {
        const res = await fetchWithTimeout(ESP32_CONFIG.animGifUrl + qs, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: slice
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } catch (err) {
        const why = err && err.name === "AbortError" ? "quá thời gian chờ" : (err.message || "mất kết nối");
        throw new Error(`Lỗi nạp GIF ở phần ${i + 1}/${chunks} (${why}). Hãy nhấn "Lưu & Nạp" để thử lại.`);
      }
    }

    setProgress(95, "Đang chuyển sang chế độ Ảnh động...");
    await setDeviceMode({ mode: "anim", orientation: state.orientation, flip180: needFwFlip, gifSize: total });
    setProgress(100, "Hoàn tất!");
    setStatus("Đã nạp GIF", "success");
    showBanner("success", `Đã nạp xong file GIF (${fmtKB(total)}, ${chunks} phần) lên kẹp tóc.`);
  }

  async function saveScroll() {
    const text = state.scrollText.trim();
    if (!text) throw new Error("Hãy nhập nội dung chữ chạy trước khi lưu.");
    const { w, h } = getTargetSize();
    setProgress(40, "Đang lưu cấu hình chữ chạy...");
    const payload = {
      text: text.slice(0, ESP32_CONFIG.maxScrollChars),
      fgColor: state.scrollFg,
      bgColor: state.scrollBg,
      fg565: hexTo565(state.scrollFg),
      bg565: hexTo565(state.scrollBg),
      speed: state.scrollSpeed,
      width: w,
      height: h,
      orientation: state.orientation,
      flip180: state.flip180
    };
    const res = await fetchWithTimeout(ESP32_CONFIG.scrollUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (!res.ok) throw new Error(`Không lưu được chữ chạy (HTTP ${res.status}).`);

    setProgress(85, "Đang hiển thị chữ chạy...");
    await setDeviceMode({ mode: "scroll", orientation: state.orientation, flip180: state.flip180 });
    setProgress(100, "Hoàn tất!");
    setStatus("Đã lưu", "success");
    showBanner("success", "Đã lưu và hiển thị chữ chạy lên kẹp tóc.");
  }

  /* -----------------------------------------------------------------------
   * Orientation toggle (zero-layout-shift smooth morph)
   * ----------------------------------------------------------------------- */
  function setOrientation(next) {
    if (state.orientation === next) return;
    state.orientation = next;
    const isLand = next === "landscape";

    if (morphTimer) { clearTimeout(morphTimer); morphTimer = null; }
    if (flipCleanupTimer) { clearTimeout(flipCleanupTimer); flipCleanupTimer = null; }

    orientToggle.classList.toggle("is-portrait", !isLand);
    btnLandscape.classList.toggle("active", isLand);
    btnPortrait.classList.toggle("active", !isLand);
    btnLandscape.setAttribute("aria-pressed", String(isLand));
    btnPortrait.setAttribute("aria-pressed", String(!isLand));

    screenBox.classList.add("is-morphing");
    hairclip.classList.remove("flip-to-portrait", "flip-to-landscape");
    void hairclip.offsetWidth;
    hairclip.classList.toggle("is-landscape", isLand);
    hairclip.classList.toggle("is-portrait", !isLand);
    hairclip.classList.add(isLand ? "flip-to-landscape" : "flip-to-portrait");

    morphTimer = setTimeout(() => {
      morphTimer = null;
      if (state.hasImage) {
        state.coverScale = computeCoverScale();
        state.offsetX = 0;
        state.offsetY = 0;
        clampOffset();
      }
      if (state.mode === "static") renderStaticPreview();
      else if (state.mode === "anim" && !state.gifUrl && state.videoEl) drawVideoFrameToPreview();
      else if (state.mode === "scroll") renderMarqueeFrame();

      requestAnimationFrame(() => screenBox.classList.remove("is-morphing"));
    }, 150);

    flipCleanupTimer = setTimeout(() => {
      flipCleanupTimer = null;
      hairclip.classList.remove("flip-to-portrait", "flip-to-landscape");
    }, 440);
  }

  function applyFlip180UI() {
    screenBox.classList.toggle("is-flipped", state.flip180);
    gifPreview.classList.toggle("is-flipped", state.gifUrl ? (state.flip180 !== state.gifBakedFlip) : state.flip180);
    if (btnFlip180) {
      btnFlip180.classList.toggle("is-flipped", state.flip180);
      btnFlip180.setAttribute("aria-pressed", String(state.flip180));
    }
  }

  function toggleFlip180() {
    if (state.busy || state.wifiOffDone) return;
    state.flip180 = !state.flip180;
    applyFlip180UI();
  }

  function resetCurrentMode() {
    hideBanners();
    hideProgress();
    if (state.mode === "static") {
      state.zoomPct = 100;
      state.offsetX = 0;
      state.offsetY = 0;
      state.brighten = false;
      if (state.hasImage) state.coverScale = computeCoverScale();
      syncStaticControls();
      renderStaticPreview();
    } else if (state.mode === "anim") {
      clearVideoResource();
      videoTrimBox.classList.add("hidden");
      setGifPreviewData(null, false);
      previewCtx.fillStyle = "#EDE7F7";
      previewCtx.fillRect(0, 0, previewCanvas.width, previewCanvas.height);
    } else {
      state.scrollText = "Hanh Cute";
      state.scrollFg = "#FFEBF5";
      state.scrollBg = "#2D243B";
      state.scrollSpeed = 48;
      state.scrollOffset = 0;
      scrollTextEl.value = state.scrollText;
      scrollFgEl.value = state.scrollFg;
      scrollBgEl.value = state.scrollBg;
      scrollSpeedEl.value = "48";
      syncScrollControls();
      updateApplyState();
    }
  }

  /* -----------------------------------------------------------------------
   * Pointer gestures (Static pan + pinch zoom)
   * ----------------------------------------------------------------------- */
  function getPointerDist() {
    const pts = Array.from(activePointers.values());
    return pts.length < 2 ? 0 : Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
  }

  screenBox.addEventListener("pointerdown", (e) => {
    if (state.mode !== "static" || !state.hasImage) return;
    e.preventDefault();
    try { screenBox.setPointerCapture(e.pointerId); } catch (_) {}
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    screenBox.classList.add("is-dragging");
    if (activePointers.size === 2) {
      pinchStartDist = getPointerDist();
      pinchStartZoom = state.zoomPct;
    }
  });
  screenBox.addEventListener("pointermove", (e) => {
    if (state.mode !== "static" || !state.hasImage || !activePointers.has(e.pointerId)) return;
    const prev = activePointers.get(e.pointerId);
    const cur = { x: e.clientX, y: e.clientY };
    if (activePointers.size === 1) {
      const rect = screenBox.getBoundingClientRect();
      const { w, h } = getTargetSize();
      if (rect.width > 0 && rect.height > 0) {
        const dir = state.flip180 ? -1 : 1;
        state.offsetX += dir * (cur.x - prev.x) * (w / rect.width);
        state.offsetY += dir * (cur.y - prev.y) * (h / rect.height);
        clampOffset();
        scheduleStaticRender();
      }
      activePointers.set(e.pointerId, cur);
    } else if (activePointers.size === 2) {
      activePointers.set(e.pointerId, cur);
      const dist = getPointerDist();
      if (pinchStartDist > 10 && dist > 10) {
        state.zoomPct = Math.max(100, Math.min(400, pinchStartZoom * (dist / pinchStartDist)));
        clampOffset();
        syncStaticControls();
        scheduleStaticRender();
      }
    }
  });
  function endPointer(e) {
    activePointers.delete(e.pointerId);
    if (activePointers.size < 2) pinchStartDist = 0;
    if (activePointers.size === 0) screenBox.classList.remove("is-dragging");
  }
  screenBox.addEventListener("pointerup", endPointer);
  screenBox.addEventListener("pointercancel", endPointer);
  screenBox.addEventListener("pointerleave", (e) => {
    if (!screenBox.hasPointerCapture || !screenBox.hasPointerCapture(e.pointerId)) endPointer(e);
  });
  screenBox.addEventListener("wheel", (e) => {
    if (state.mode !== "static" || !state.hasImage) return;
    e.preventDefault();
    state.zoomPct = Math.max(100, Math.min(400, state.zoomPct + (e.deltaY < 0 ? 12 : -12)));
    clampOffset();
    syncStaticControls();
    scheduleStaticRender();
  }, { passive: false });

  /* -----------------------------------------------------------------------
   * Events
   * ----------------------------------------------------------------------- */
  tabButtons.forEach((btn) => btn.addEventListener("click", () => switchMode(btn.dataset.mode)));
  btnLandscape.addEventListener("click", () => setOrientation("landscape"));
  btnPortrait.addEventListener("click", () => setOrientation("portrait"));
  if (btnFlip180) btnFlip180.addEventListener("click", toggleFlip180);
  btnReset.addEventListener("click", resetCurrentMode);

  emptyOverlay.addEventListener("click", () => {
    if (state.mode === "static") fileStatic.click();
    else if (state.mode === "anim") fileGif.click();
  });
  emptyOverlay.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); emptyOverlay.click(); }
  });

  // Static
  btnChoose.addEventListener("click", () => fileStatic.click());
  fileStatic.addEventListener("change", () => {
    if (fileStatic.files && fileStatic.files[0]) handleStaticFile(fileStatic.files[0]);
    fileStatic.value = "";
  });
  zoomSlider.addEventListener("input", () => {
    state.zoomPct = Number(zoomSlider.value);
    zoomVal.textContent = Math.round(state.zoomPct) + "%";
    clampOffset();
    scheduleStaticRender();
  });
  zoomMinus.addEventListener("click", () => {
    state.zoomPct = Math.max(100, state.zoomPct - 15);
    clampOffset(); syncStaticControls(); scheduleStaticRender();
  });
  zoomPlus.addEventListener("click", () => {
    state.zoomPct = Math.min(400, state.zoomPct + 15);
    clampOffset(); syncStaticControls(); scheduleStaticRender();
  });
  btnBrighten.addEventListener("click", () => {
    state.brighten = !state.brighten;
    syncStaticControls();
    scheduleStaticRender();
  });

  // Animation (.gif or video -> .gif)
  btnGifPick.addEventListener("click", () => fileGif.click());
  fileGif.addEventListener("change", () => {
    if (fileGif.files && fileGif.files[0]) handleGifFile(fileGif.files[0]);
    fileGif.value = "";
  });
  btnVideoPick.addEventListener("click", () => fileVideo.click());
  fileVideo.addEventListener("change", () => {
    if (fileVideo.files && fileVideo.files[0]) handleVideoFile(fileVideo.files[0]);
    fileVideo.value = "";
  });
  vidStart.addEventListener("input", async () => {
    state.videoStart = Number(vidStart.value);
    vidStartVal.textContent = state.videoStart.toFixed(1) + " s";
    if (state.videoEl && !state.gifUrl) {
      await seekVideo(state.videoEl, state.videoStart);
      drawVideoFrameToPreview();
    }
  });
  vidDur.addEventListener("input", () => {
    state.videoDur = Number(vidDur.value);
    vidDurVal.textContent = state.videoDur.toFixed(1) + " s";
  });
  vidFps.addEventListener("input", () => {
    state.videoFps = Number(vidFps.value);
    vidFpsVal.textContent = `${state.videoFps} fps`;
  });
  btnEncodeGif.addEventListener("click", encodeVideoToGif);

  // Marquee
  scrollTextEl.addEventListener("input", () => {
    state.scrollText = scrollTextEl.value.slice(0, ESP32_CONFIG.maxScrollChars);
    syncScrollControls();
    updateApplyState();
  });
  scrollFgEl.addEventListener("input", () => { state.scrollFg = scrollFgEl.value; });
  scrollBgEl.addEventListener("input", () => {
    state.scrollBg = scrollBgEl.value;
    if (state.mode === "scroll") screenBox.style.backgroundColor = state.scrollBg;
  });
  document.querySelectorAll(".swatch").forEach((sw) => {
    sw.addEventListener("click", () => {
      state.scrollFg = sw.dataset.fg;
      state.scrollBg = sw.dataset.bg;
      scrollFgEl.value = state.scrollFg;
      scrollBgEl.value = state.scrollBg;
      if (state.mode === "scroll") screenBox.style.backgroundColor = state.scrollBg;
    });
  });
  scrollSpeedEl.addEventListener("input", () => {
    state.scrollSpeed = Number(scrollSpeedEl.value);
    scrollSpeedVal.textContent = `${state.scrollSpeed} px/s`;
  });

  // Apply / Save
  btnApply.addEventListener("click", async () => {
    if (state.busy || state.wifiOffDone) return;
    hideBanners();
    setBusy(true);
    setStatus("Đang gửi...", "uploading");

    try {
      if (state.mode === "static") await saveStatic();
      else if (state.mode === "anim") await saveAnimGif();
      else await saveScroll();
    } catch (err) {
      setStatus("Lỗi gửi", "error");
      const msg = err && err.name === "AbortError"
        ? "Quá thời gian chờ kẹp tóc phản hồi. Kiểm tra Wi-Fi rồi thử lại."
        : (err && err.message) || "Không lưu được dữ liệu lên kẹp tóc.";
      showBanner("error", msg);
      hideProgress();
    } finally {
      setBusy(false);
    }
  });

  // Double-tap Wi-Fi / AP Off
  btnWifiOff.addEventListener("click", async () => {
    if (state.busy || state.wifiOffDone) return;
    if (!btnWifiOff.classList.contains("is-confirm")) {
      btnWifiOff.classList.add("is-confirm");
      wifiOffText.textContent = "Bấm lần nữa để tắt Wi-Fi";
      if (state.wifiConfirmTimer) clearTimeout(state.wifiConfirmTimer);
      state.wifiConfirmTimer = setTimeout(() => {
        btnWifiOff.classList.remove("is-confirm");
        wifiOffText.textContent = "Tắt Wi-Fi";
        state.wifiConfirmTimer = null;
      }, 4000);
      return;
    }

    if (state.wifiConfirmTimer) { clearTimeout(state.wifiConfirmTimer); state.wifiConfirmTimer = null; }
    btnWifiOff.classList.remove("is-confirm");
    hideBanners();
    setBusy(true);
    setStatus("Đang tắt Wi-Fi...", "uploading");

    try {
      await fetchWithTimeout(ESP32_CONFIG.wifiOffUrl, { method: "POST" }, 5000);
    } catch (_) {}

    state.wifiOffDone = true;
    if (state.statusTimer) { clearInterval(state.statusTimer); state.statusTimer = null; }
    stopMarqueeLoop();
    wifiOffText.textContent = "Đã tắt Wi-Fi";
    setStatus("Đã tắt AP", "");
    showBanner("success", "Đã tắt Wi-Fi trên kẹp tóc để tiết kiệm pin. Bạn có thể đóng trang này.");
    setBusy(false);
  });

  // Init
  setStatus(location.protocol === "file:" ? "Xem thử" : "Sẵn sàng", location.protocol === "file:" ? "preview" : "");
  syncStaticControls();
  syncScrollControls();
  updateGifLimitUI(0, false);
  syncScreenVisuals();
  applyFlip180UI();
  renderStaticPreview();
  updateApplyState();

  fetchDeviceStatus(true);
  state.statusTimer = setInterval(() => {
    if (!document.hidden && !state.busy) fetchDeviceStatus(false);
  }, ESP32_CONFIG.statusPollMs);
})();
