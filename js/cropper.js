import {
  renderPicFormModal
} from './pic.js';
import {
  state
} from './state.js';
import {
  bindDropzone
} from './ui-kit.js';
import {
  closeModal,
  isHeicImageFile,
  normalizeImageFileForBrowser,
  openModal,
  requireAdmin,
  showToast
} from './utils.js';

// ---------- 7D-4. ADD / EDIT / DELETE PIC MODAL, 1:1 PHOTO CROPPER & FIREBASE CRUD ----------
async function loadImageFileForCrop(file) {
  const isHeic = isHeicImageFile(file);
  if (!file || (!isHeic && (!file.type || !file.type.startsWith('image/')))) {
    throw new Error('File harus berupa gambar (JPG, PNG, WebP, atau HEIC/HEIF).');
  }
  const readyFile = await normalizeImageFileForBrowser(file);
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(readyFile);
    const img = new Image();
    img.onload = () => {
      if (!img.naturalWidth || !img.naturalHeight) {
        URL.revokeObjectURL(objectUrl);
        reject(new Error('Dimensi gambar tidak valid.'));
        return;
      }
      resolve({ img, objectUrl });
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Format gambar tidak dapat diproses.'));
    };
    img.src = objectUrl;
  });
}

function getPicCropMetrics(session) {
  const { img, rotationDeg, cropSize, zoom } = session;
  const isSwapped = (rotationDeg % 180) !== 0;
  const effW = isSwapped ? img.naturalHeight : img.naturalWidth;
  const effH = isSwapped ? img.naturalWidth : img.naturalHeight;
  const minScale = Math.max(cropSize / effW, cropSize / effH);
  const scale = minScale * zoom;
  const maxOffsetX = Math.max(0, (effW * scale - cropSize) / 2);
  const maxOffsetY = Math.max(0, (effH * scale - cropSize) / 2);
  return { effW, effH, minScale, scale, maxOffsetX, maxOffsetY };
}

function clampPicCropOffsets(session) {
  if (!session) return;
  const { maxOffsetX, maxOffsetY } = getPicCropMetrics(session);
  session.offsetX = Math.max(-maxOffsetX, Math.min(maxOffsetX, session.offsetX));
  session.offsetY = Math.max(-maxOffsetY, Math.min(maxOffsetY, session.offsetY));
}

function syncPicCropZoomUI(session) {
  if (!session) return;
  const slider = document.getElementById('pic-crop-zoom');
  const label = document.getElementById('pic-crop-zoom-label');
  if (slider) slider.value = session.zoom.toFixed(2);
  if (label) label.textContent = `${session.zoom.toFixed(1)}×`;
}

function setPicCropZoom(nextZoom, pivotX = 0, pivotY = 0) {
  const session = state.picCropSession;
  if (!session) return;
  const prevScale = getPicCropMetrics(session).scale;
  session.zoom = Math.max(1, Math.min(4, Number(nextZoom) || 1));
  const nextScale = getPicCropMetrics(session).scale;
  const factor = prevScale > 0 ? (nextScale / prevScale) : 1;
  session.offsetX = pivotX - (pivotX - session.offsetX) * factor;
  session.offsetY = pivotY - (pivotY - session.offsetY) * factor;
  clampPicCropOffsets(session);
  syncPicCropZoomUI(session);
  drawPicCropCanvas();
}

function rotatePicCrop90() {
  const session = state.picCropSession;
  if (!session) return;
  session.rotationDeg = (session.rotationDeg + 90) % 360;
  // Rotate current framing offset 90° clockwise so focus stays intuitive
  const prevX = session.offsetX;
  session.offsetX = -session.offsetY;
  session.offsetY = prevX;
  clampPicCropOffsets(session);
  drawPicCropCanvas();
}

function resetPicCropTransform() {
  const session = state.picCropSession;
  if (!session) return;
  session.zoom = 1;
  session.offsetX = 0;
  session.offsetY = 0;
  session.rotationDeg = 0;
  clampPicCropOffsets(session);
  syncPicCropZoomUI(session);
  drawPicCropCanvas();
}

function drawPicCropCanvas() {
  const session = state.picCropSession;
  const canvas = document.getElementById('pic-crop-canvas');
  if (!session || !canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const { stageSize, cropSize, img, rotationDeg, offsetX, offsetY } = session;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const targetPixelSize = Math.round(stageSize * dpr);
  if (canvas.width !== targetPixelSize || canvas.height !== targetPixelSize) {
    canvas.width = targetPixelSize;
    canvas.height = targetPixelSize;
    canvas.style.width = `${stageSize}px`;
    canvas.style.height = `${stageSize}px`;
  }

  const cropX = (stageSize - cropSize) / 2;
  const cropY = (stageSize - cropSize) / 2;
  const halfStage = stageSize / 2;
  const { scale } = getPicCropMetrics(session);

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  // 1. Dark canvas background
  ctx.fillStyle = '#05070A';
  ctx.fillRect(0, 0, stageSize, stageSize);

  // 2. Draw user photo with current pan, rotation, and zoom
  ctx.save();
  ctx.translate(halfStage + offsetX, halfStage + offsetY);
  ctx.rotate((rotationDeg * Math.PI) / 180);
  ctx.scale(scale, scale);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
  ctx.restore();

  // 3. Dimmed outer mask outside the 1:1 square
  ctx.fillStyle = 'rgba(0, 0, 0, 0.72)';
  ctx.fillRect(0, 0, stageSize, cropY); // Top
  ctx.fillRect(0, cropY + cropSize, stageSize, stageSize - (cropY + cropSize)); // Bottom
  ctx.fillRect(0, cropY, cropX, cropSize); // Left
  ctx.fillRect(cropX + cropSize, cropY, stageSize - (cropX + cropSize), cropSize); // Right

  // 4. Soft circular avatar preview mask inside 1:1 square (highlights exact circular profile area)
  ctx.save();
  ctx.beginPath();
  ctx.rect(cropX, cropY, cropSize, cropSize);
  ctx.arc(halfStage, halfStage, cropSize / 2, 0, Math.PI * 2, true);
  ctx.fillStyle = 'rgba(0, 0, 0, 0.44)';
  ctx.fill('evenodd');
  ctx.restore();

  // 5. Rule-of-thirds 3x3 grid inside 1:1 square
  ctx.save();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.34)';
  ctx.lineWidth = 1;
  const third = cropSize / 3;
  ctx.beginPath();
  ctx.moveTo(cropX + third, cropY);
  ctx.lineTo(cropX + third, cropY + cropSize);
  ctx.moveTo(cropX + third * 2, cropY);
  ctx.lineTo(cropX + third * 2, cropY + cropSize);
  ctx.moveTo(cropX, cropY + third);
  ctx.lineTo(cropX + cropSize, cropY + third);
  ctx.moveTo(cropX, cropY + third * 2);
  ctx.lineTo(cropX + cropSize, cropY + third * 2);
  ctx.stroke();

  // 6. Subtle 1:1 square outline & inscribed circle guide ring
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.48)';
  ctx.lineWidth = 1;
  ctx.strokeRect(cropX + 0.5, cropY + 0.5, cropSize - 1, cropSize - 1);

  ctx.beginPath();
  ctx.arc(halfStage, halfStage, cropSize / 2 - 0.5, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
  ctx.lineWidth = 1.25;
  ctx.stroke();

  // 7. Bold white corner L-brackets (LINE-style 1:1 frame)
  const bLen = Math.max(16, Math.round(cropSize * 0.085));
  const x1 = cropX;
  const y1 = cropY;
  const x2 = cropX + cropSize;
  const y2 = cropY + cropSize;
  ctx.strokeStyle = '#FFFFFF';
  ctx.lineWidth = 3.2;
  ctx.lineCap = 'square';
  ctx.beginPath();
  // Top-left
  ctx.moveTo(x1, y1 + bLen);
  ctx.lineTo(x1, y1);
  ctx.lineTo(x1 + bLen, y1);
  // Top-right
  ctx.moveTo(x2 - bLen, y1);
  ctx.lineTo(x2, y1);
  ctx.lineTo(x2, y1 + bLen);
  // Bottom-left
  ctx.moveTo(x1, y2 - bLen);
  ctx.lineTo(x1, y2);
  ctx.lineTo(x1 + bLen, y2);
  // Bottom-right
  ctx.moveTo(x2 - bLen, y2);
  ctx.lineTo(x2, y2);
  ctx.lineTo(x2, y2 - bLen);
  ctx.stroke();
  ctx.restore();

  ctx.restore();
}

function bindPicCropCanvasInteractions(canvas) {
  if (!canvas) return;

  const getLocalPos = (clientX, clientY) => {
    const rect = canvas.getBoundingClientRect();
    return { x: clientX - rect.left, y: clientY - rect.top };
  };

  canvas.addEventListener('pointerdown', (e) => {
    const session = state.picCropSession;
    if (!session) return;
    e.preventDefault();
    try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
    const pos = getLocalPos(e.clientX, e.clientY);
    session.pointers.set(e.pointerId, pos);
  });

  canvas.addEventListener('pointermove', (e) => {
    const session = state.picCropSession;
    if (!session || !session.pointers.has(e.pointerId)) return;
    e.preventDefault();

    const prevPos = session.pointers.get(e.pointerId);
    const nextPos = getLocalPos(e.clientX, e.clientY);

    if (session.pointers.size === 1) {
      session.offsetX += nextPos.x - prevPos.x;
      session.offsetY += nextPos.y - prevPos.y;
      session.pointers.set(e.pointerId, nextPos);
      clampPicCropOffsets(session);
      drawPicCropCanvas();
    } else if (session.pointers.size >= 2) {
      const entries = Array.from(session.pointers.entries());
      const pA = entries[0][0] === e.pointerId ? prevPos : entries[0][1];
      const pB = entries[1][0] === e.pointerId ? prevPos : entries[1][1];
      const nA = entries[0][0] === e.pointerId ? nextPos : entries[0][1];
      const nB = entries[1][0] === e.pointerId ? nextPos : entries[1][1];

      const prevDist = Math.hypot(pB.x - pA.x, pB.y - pA.y);
      const nextDist = Math.hypot(nB.x - nA.x, nB.y - nA.y);
      const prevMidX = (pA.x + pB.x) / 2;
      const prevMidY = (pA.y + pB.y) / 2;
      const nextMidX = (nA.x + nB.x) / 2;
      const nextMidY = (nA.y + nB.y) / 2;

      session.pointers.set(e.pointerId, nextPos);
      session.offsetX += nextMidX - prevMidX;
      session.offsetY += nextMidY - prevMidY;

      if (prevDist > 8 && nextDist > 8) {
        const halfStage = session.stageSize / 2;
        const ratio = nextDist / prevDist;
        setPicCropZoom(session.zoom * ratio, nextMidX - halfStage, nextMidY - halfStage);
      } else {
        clampPicCropOffsets(session);
        drawPicCropCanvas();
      }
    }
  });

  const releasePointer = (e) => {
    const session = state.picCropSession;
    if (!session) return;
    session.pointers.delete(e.pointerId);
    try {
      if (canvas.hasPointerCapture(e.pointerId)) {
        canvas.releasePointerCapture(e.pointerId);
      }
    } catch (_) {}
  };

  canvas.addEventListener('pointerup', releasePointer);
  canvas.addEventListener('pointercancel', releasePointer);

  // Desktop scroll-wheel zoom centered on pointer
  canvas.addEventListener('wheel', (e) => {
    const session = state.picCropSession;
    if (!session) return;
    e.preventDefault();
    const pos = getLocalPos(e.clientX, e.clientY);
    const halfStage = session.stageSize / 2;
    const delta = e.deltaY < 0 ? 0.14 : -0.14;
    setPicCropZoom(session.zoom + delta, pos.x - halfStage, pos.y - halfStage);
  }, { passive: false });
}

function closePicCropModal() {
  if (state.picCropSession?.objectUrl) {
    try { URL.revokeObjectURL(state.picCropSession.objectUrl); } catch (_) {}
  }
  state.picCropSession = null;
  state.picCropMode = null;
  state.picCropOnApply = null;
  const mount = document.getElementById('pic-crop-mount');
  if (mount) mount.innerHTML = '';
  closeModal('modal-pic-crop');
  const photoInput = document.getElementById('pic-form-photo-input');
  if (photoInput) photoInput.value = '';
}

async function pastePicPhotoFromClipboard() {
  if (!requireAdmin() || !state.picEditDraft) return;
  if (!navigator.clipboard || typeof navigator.clipboard.read !== 'function') {
    showToast('Gunakan Ctrl + V untuk paste foto, atau klik area upload untuk memilih file.', 'info');
    return;
  }
  try {
    const clipboardItems = await navigator.clipboard.read();
    for (const item of clipboardItems) {
      const imgType = (item.types || []).find((t) => t.startsWith('image/'));
      if (imgType) {
        const blob = await item.getType(imgType);
        const ext = imgType.split('/')[1] || 'png';
        const pastedFile = new File([blob], `pic-photo-paste.${ext}`, { type: imgType });
        await openPicCropModal(pastedFile);
        return;
      }
    }
    showToast('Tidak ada foto di clipboard. Salin gambar/screenshot terlebih dahulu.', 'error');
  } catch (err) {
    if (err && err.name === 'NotAllowedError') {
      showToast('Izin baca clipboard ditolak browser. Gunakan Ctrl + V atau klik pilih file.', 'error');
    } else {
      showToast('Gagal membaca clipboard. Gunakan Ctrl + V atau pilih file foto.', 'error');
    }
  }
}

function openPicPhotoPickerModal() {
  if (!requireAdmin() || !state.picEditDraft) return;
  if (state.picCropSession?.objectUrl) {
    try { URL.revokeObjectURL(state.picCropSession.objectUrl); } catch (_) {}
  }
  state.picCropSession = null;
  state.picCropMode = 'picker';

  const mount = document.getElementById('pic-crop-mount');
  if (!mount) return;

  mount.innerHTML = `
    <div class="px-5 py-3.5 border-b border-line flex items-center justify-between shrink-0 bg-surface">
      <div class="flex items-center gap-2">
        <h3 class="text-sm sm:text-base font-bold text-white">Upload Foto Profil</h3>
        <span class="px-2 py-0.5 rounded-md bg-brand/15 border border-brand/35 font-mono text-[11px] font-bold text-brand">1:1</span>
      </div>
      <button type="button" data-action="pic-crop-cancel" class="text-slate-400 hover:text-white text-2xl leading-none px-1" aria-label="Tutup">&times;</button>
    </div>

    <div class="p-5 sm:p-6 space-y-4 bg-[#0B0F15]">
      <!-- Dashed Cyan Upload / Drag-Drop / Paste Zone (Matches Import Dropzone UI) -->
      <div id="pic-photo-dropzone" tabindex="0" class="rounded-2xl border-2 border-dashed border-brand/85 hover:border-brand bg-canvas/80 p-6 sm:p-8 text-center transition-colors cursor-pointer focus:outline-none focus:border-brand">
        <div class="space-y-3">
          <div class="w-12 h-12 mx-auto rounded-xl bg-elevated border border-line-strong flex items-center justify-center text-brand">
            <svg class="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
              <polyline points="17 8 12 3 7 8"></polyline>
              <line x1="12" y1="3" x2="12" y2="15"></line>
            </svg>
          </div>
          <div class="text-sm sm:text-base font-bold text-white leading-snug">
            Klik untuk pilih file, tarik ke sini, atau tekan
            <span class="inline-block px-2 py-0.5 mx-0.5 rounded-md bg-elevated border border-line-strong font-mono text-brand-soft text-xs align-middle">Ctrl + V</span>
            untuk paste foto
          </div>
          <p class="text-xs text-slate-400 leading-relaxed max-w-xs mx-auto">
            Mendukung <strong class="text-slate-200">Foto / Screenshot</strong> (JPG, PNG, WEBP, HEIC/HEIF). Foto yang dipilih atau di-paste akan langsung masuk ke editor crop 1:1.
          </p>
        </div>
      </div>

      <!-- Quick Buttons (Especially helpful on Mobile/HP where Ctrl+V is unavailable) -->
      <div class="grid grid-cols-2 gap-2.5">
        <button type="button" data-action="pic-photo-browse" class="inline-flex items-center justify-center gap-2 px-3.5 py-2.5 rounded-xl bg-elevated hover:bg-slate-700 border border-line-strong text-xs sm:text-sm font-bold text-white transition-colors">
          <svg class="w-4 h-4 text-brand shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
            <polyline points="17 8 12 3 7 8"></polyline>
            <line x1="12" y1="3" x2="12" y2="15"></line>
          </svg>
          <span>Pilih File</span>
        </button>
        <button type="button" data-action="pic-photo-paste-clipboard" class="inline-flex items-center justify-center gap-2 px-3.5 py-2.5 rounded-xl bg-brand/15 hover:bg-brand/25 border border-brand/50 text-xs sm:text-sm font-bold text-brand-soft transition-colors">
          <svg class="w-4 h-4 text-brand shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
            <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path>
            <rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect>
          </svg>
          <span>Paste Foto</span>
        </button>
      </div>
    </div>

    <div class="px-5 py-3.5 border-t border-line bg-surface flex items-center justify-end shrink-0">
      <button type="button" data-action="pic-crop-cancel" class="px-4 py-2 rounded-lg bg-elevated hover:bg-slate-700 text-sm font-semibold text-slate-200 transition-colors">
        Batal
      </button>
    </div>
  `;

  const dropzone = document.getElementById('pic-photo-dropzone');
  const photoInput = document.getElementById('pic-form-photo-input');
  if (dropzone) {
    bindDropzone(dropzone, photoInput, (file) => openPicCropModal(file), {
      dragClasses: ['bg-brand/10', 'border-brand'],
      bindInputChange: false
    });
  }

  openModal('modal-pic-crop');
  setTimeout(() => {
    const dz = document.getElementById('pic-photo-dropzone');
    if (dz) dz.focus();
  }, 40);
}

async function openPicCropModal(file) {
  const hasCustomApply = typeof state.picCropOnApply === 'function';
  if (hasCustomApply) {
    if (!state.user) return;
  } else if (!requireAdmin() || !state.picEditDraft) {
    return;
  }
  try {
    if (isHeicImageFile(file)) {
      showToast('Mengonversi foto HEIC/HEIF...', 'info');
    }
    const { img, objectUrl } = await loadImageFileForCrop(file);
    if (state.picCropSession?.objectUrl) {
      try { URL.revokeObjectURL(state.picCropSession.objectUrl); } catch (_) {}
    }

    const stageSize = Math.max(240, Math.min(360, window.innerWidth - 52, window.innerHeight - 290));
    const cropSize = Math.round(stageSize * 0.84);

    state.picCropMode = 'crop';
    state.picCropSession = {
      img,
      objectUrl,
      stageSize,
      cropSize,
      zoom: 1,
      offsetX: 0,
      offsetY: 0,
      rotationDeg: 0,
      pointers: new Map()
    };

    const mount = document.getElementById('pic-crop-mount');
    if (!mount) return;

    mount.innerHTML = `
      <div class="px-5 py-3.5 border-b border-line flex items-center justify-between shrink-0 bg-surface">
        <div class="flex items-center gap-2">
          <h3 class="text-sm sm:text-base font-bold text-white">Atur Foto Profil</h3>
          <span class="px-2 py-0.5 rounded-md bg-brand/15 border border-brand/35 font-mono text-[11px] font-bold text-brand">1:1</span>
        </div>
        <button type="button" data-action="pic-crop-cancel" class="text-slate-400 hover:text-white text-2xl leading-none px-1" aria-label="Tutup">&times;</button>
      </div>

      <div class="p-4 sm:p-5 flex flex-col items-center gap-3.5 overflow-y-auto bg-[#05070A]">
        <div class="relative rounded-xl overflow-hidden border border-line-strong shadow-2xl bg-[#05070A]">
          <canvas id="pic-crop-canvas" class="block touch-none cursor-grab active:cursor-grabbing select-none"></canvas>
        </div>

        <p class="text-[11px] text-slate-400 text-center">
          Geser foto untuk mengatur posisi &bull; Cubit atau gunakan slider untuk zoom
        </p>

        <!-- Zoom Slider Row -->
        <div class="w-full max-w-[360px] flex items-center gap-2.5 px-1">
          <button type="button" data-action="pic-crop-zoom-out" class="w-8 h-8 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-slate-200 flex items-center justify-center shrink-0 transition-colors" title="Perkecil">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><line x1="5" y1="12" x2="19" y2="12"></line></svg>
          </button>
          <input id="pic-crop-zoom" type="range" min="1" max="4" step="0.01" value="1.00" class="flex-1 accent-[#02c3f9] cursor-pointer" aria-label="Zoom foto" />
          <button type="button" data-action="pic-crop-zoom-in" class="w-8 h-8 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-slate-200 flex items-center justify-center shrink-0 transition-colors" title="Perbesar">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
          </button>
          <span id="pic-crop-zoom-label" class="font-mono text-xs font-bold text-slate-300 w-10 text-right">1.0×</span>
        </div>

        <!-- Rotate 90° & Reset Toolbar -->
        <div class="w-full max-w-[360px] flex items-center justify-center gap-3 pt-0.5">
          <button type="button" data-action="pic-crop-rotate" class="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-semibold text-white transition-colors" title="Putar 90°">
            <svg class="w-4 h-4 text-brand" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 12a9 9 0 1 1-2.64-6.36"></path>
              <polyline points="21 3 21 9 15 9"></polyline>
            </svg>
            Putar 90&deg;
          </button>
          <button type="button" data-action="pic-crop-reset" class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-elevated hover:bg-slate-700 border border-line text-xs font-semibold text-slate-300 hover:text-white transition-colors" title="Reset posisi &amp; zoom">
            Reset
          </button>
        </div>
      </div>

      <div class="px-5 py-3.5 border-t border-line bg-surface flex items-center justify-end gap-2.5 shrink-0">
        <button type="button" data-action="pic-crop-cancel" class="px-4 py-2 rounded-lg bg-elevated hover:bg-slate-700 text-sm font-semibold text-slate-200 transition-colors">
          Batal
        </button>
        <button type="button" data-action="pic-crop-apply" class="px-5 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-sm font-extrabold transition-colors">
          Gunakan Foto
        </button>
      </div>
    `;

    const canvas = document.getElementById('pic-crop-canvas');
    bindPicCropCanvasInteractions(canvas);

    const zoomSlider = document.getElementById('pic-crop-zoom');
    if (zoomSlider) {
      zoomSlider.addEventListener('input', (ev) => {
        setPicCropZoom(parseFloat(ev.target.value), 0, 0);
      });
    }

    openModal('modal-pic-crop');
    drawPicCropCanvas();
  } catch (err) {
    showToast(err.message || 'Gagal membuka editor foto profil.', 'error');
  }
}

function applyPicCrop() {
  const session = state.picCropSession;
  const customCb = typeof state.picCropOnApply === 'function' ? state.picCropOnApply : null;
  if (!session || (!state.picEditDraft && !customCb)) {
    state.picCropOnApply = null;
    closePicCropModal();
    return;
  }

  const outSize = 256;
  const ratio = outSize / session.cropSize;
  const { scale } = getPicCropMetrics(session);

  const outCanvas = document.createElement('canvas');
  outCanvas.width = outSize;
  outCanvas.height = outSize;
  const octx = outCanvas.getContext('2d');
  octx.fillStyle = '#090B0E';
  octx.fillRect(0, 0, outSize, outSize);
  octx.imageSmoothingEnabled = true;
  octx.imageSmoothingQuality = 'high';
  octx.translate(outSize / 2 + session.offsetX * ratio, outSize / 2 + session.offsetY * ratio);
  octx.rotate((session.rotationDeg * Math.PI) / 180);
  octx.scale(scale * ratio, scale * ratio);
  octx.drawImage(session.img, -session.img.naturalWidth / 2, -session.img.naturalHeight / 2);

  let croppedDataUrl = outCanvas.toDataURL('image/jpeg', 0.8);
  for (const q of [0.68, 0.56, 0.45]) {
    if (croppedDataUrl.length <= 58000) break;
    croppedDataUrl = outCanvas.toDataURL('image/jpeg', q);
  }
  if (customCb) {
    closePicCropModal();
    customCb(croppedDataUrl);
    return;
  }
  state.picEditDraft.photoDataUrl = croppedDataUrl;
  closePicCropModal();
  renderPicFormModal();
  showToast('Foto profil berhasil diatur (1:1). Klik Simpan untuk menerapkan.', 'success');
}

export {
  applyPicCrop,
  closePicCropModal,
  openPicCropModal,
  openPicPhotoPickerModal,
  pastePicPhotoFromClipboard,
  resetPicCropTransform,
  rotatePicCrop90,
  setPicCropZoom
};
