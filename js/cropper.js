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
  cvBadge,
  cvIcon,
  isHeicImageFile,
  normalizeImageFileForBrowser,
  openModal,
  requireAdmin,
  showToast
} from './utils.js';

// ---------- 1:1 PHOTO CROPPER & FIREBASE PIC/APPLICANT UPLOAD ----------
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

  ctx.fillStyle = '#0A1729';
  ctx.fillRect(0, 0, stageSize, stageSize);

  ctx.save();
  ctx.translate(halfStage + offsetX, halfStage + offsetY);
  ctx.rotate((rotationDeg * Math.PI) / 180);
  ctx.scale(scale, scale);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
  ctx.restore();

  ctx.fillStyle = 'rgba(1, 39, 80, 0.58)';
  ctx.fillRect(0, 0, stageSize, cropY);
  ctx.fillRect(0, cropY + cropSize, stageSize, stageSize - (cropY + cropSize));
  ctx.fillRect(0, cropY, cropX, cropSize);
  ctx.fillRect(cropX + cropSize, cropY, stageSize - (cropX + cropSize), cropSize);

  ctx.save();
  ctx.beginPath();
  ctx.rect(cropX, cropY, cropSize, cropSize);
  ctx.arc(halfStage, halfStage, cropSize / 2, 0, Math.PI * 2, true);
  ctx.fillStyle = 'rgba(1, 39, 80, 0.36)';
  ctx.fill('evenodd');
  ctx.restore();

  // Rule-of-thirds 3x3 guide lines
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

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.50)';
  ctx.strokeRect(cropX + 0.5, cropY + 0.5, cropSize - 1, cropSize - 1);

  ctx.beginPath();
  ctx.arc(halfStage, halfStage, cropSize / 2 - 0.5, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(242, 201, 76, 0.85)';
  ctx.lineWidth = 1.4;
  ctx.stroke();

  const bLen = Math.max(16, Math.round(cropSize * 0.085));
  const x1 = cropX;
  const y1 = cropY;
  const x2 = cropX + cropSize;
  const y2 = cropY + cropSize;
  ctx.strokeStyle = '#F2C94C';
  ctx.lineWidth = 3.2;
  ctx.lineCap = 'square';
  ctx.beginPath();
  ctx.moveTo(x1, y1 + bLen); ctx.lineTo(x1, y1); ctx.lineTo(x1 + bLen, y1);
  ctx.moveTo(x2 - bLen, y1); ctx.lineTo(x2, y1); ctx.lineTo(x2, y1 + bLen);
  ctx.moveTo(x1, y2 - bLen); ctx.lineTo(x1, y2); ctx.lineTo(x1 + bLen, y2);
  ctx.moveTo(x2 - bLen, y2); ctx.lineTo(x2, y2); ctx.lineTo(x2, y2 - bLen);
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
    session.pointers.set(e.pointerId, getLocalPos(e.clientX, e.clientY));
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
    showToast('Tidak ada foto di clipboard. Salin gambar terlebih dahulu.', 'error');
  } catch (err) {
    if (err && err.name === 'NotAllowedError') {
      showToast('Izin baca clipboard ditolak browser. Gunakan Ctrl + V atau pilih file.', 'error');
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
    <div class="cv-modal-head flex items-center justify-between gap-3">
      <div class="flex items-center gap-2">
        <h3 class="cv-modal-title">Upload Foto Profil</h3>
        ${cvBadge('Rasio 1:1', 'navy')}
      </div>
      <button type="button" data-action="pic-crop-cancel" class="cv-btn-icon" aria-label="Tutup dialog" title="Tutup">
        ${cvIcon('x', 18)}
      </button>
    </div>

    <div class="cv-modal-body space-y-4">
      <div id="pic-photo-dropzone" tabindex="0" class="cv-dropzone space-y-3">
        <div class="w-12 h-12 mx-auto rounded-xl bg-[#EBF1F7] text-[#012750] flex items-center justify-center">
          ${cvIcon('upload', 22)}
        </div>
        <div class="text-sm font-bold">
          Klik untuk pilih file, tarik ke sini, atau tekan
          <span class="inline-block px-2 py-0.5 mx-0.5 rounded-md bg-white border border-slate-300 text-xs font-bold tnum">Ctrl + V</span>
        </div>
        <p class="text-xs text-slate-500 max-w-xs mx-auto leading-relaxed">
          Mendukung JPG, PNG, WebP, dan HEIC/HEIF. Foto langsung masuk ke editor crop 1:1.
        </p>
      </div>

      <div class="grid grid-cols-2 gap-2.5">
        <button type="button" data-action="pic-photo-browse" class="cv-btn cv-btn-secondary w-full">
          ${cvIcon('upload', 16)}
          <span>Pilih File</span>
        </button>
        <button type="button" data-action="pic-photo-paste-clipboard" class="cv-btn cv-btn-primary w-full">
          ${cvIcon('clipboard', 16)}
          <span>Paste Foto</span>
        </button>
      </div>
    </div>

    <div class="cv-modal-foot flex items-center justify-end">
      <button type="button" data-action="pic-crop-cancel" class="cv-btn cv-btn-secondary cv-btn-sm">Batal</button>
    </div>
  `;

  const dropzone = document.getElementById('pic-photo-dropzone');
  const photoInput = document.getElementById('pic-form-photo-input');
  if (dropzone) {
    bindDropzone(dropzone, photoInput, (file) => openPicCropModal(file), {
      dragClasses: ['is-dragover'],
      bindInputChange: false
    });
  }

  openModal('modal-pic-crop');
  setTimeout(() => {
    document.getElementById('pic-photo-dropzone')?.focus();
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

    const stageSize = 280;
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
      <div class="cv-modal-head flex items-center justify-between gap-3">
        <div class="flex items-center gap-2">
          <h3 class="cv-modal-title">Atur Foto Profil</h3>
          ${cvBadge('Crop 1:1', 'navy')}
        </div>
        <button type="button" data-action="pic-crop-cancel" class="cv-btn-icon" aria-label="Tutup dialog" title="Tutup">
          ${cvIcon('x', 18)}
        </button>
      </div>

      <div class="cv-modal-body flex flex-col items-center gap-4">
        <div class="cv-crop-stage">
          <canvas id="pic-crop-canvas" class="block touch-none cursor-grab active:cursor-grabbing select-none"></canvas>
        </div>

        <p class="text-xs text-slate-500 text-center">
          Geser foto untuk mengatur posisi &bull; Gunakan tombol atau slider untuk zoom
        </p>

        <div class="w-full max-w-[340px] flex items-center gap-2.5">
          <button type="button" data-action="pic-crop-zoom-out" class="cv-btn-icon border border-slate-300" title="Perkecil" aria-label="Perkecil zoom">
            ${cvIcon('zoomOut', 18)}
          </button>
          <input id="pic-crop-zoom" type="range" min="1" max="4" step="0.01" value="1.00" class="flex-1 accent-[#012750] cursor-pointer" aria-label="Zoom foto" />
          <button type="button" data-action="pic-crop-zoom-in" class="cv-btn-icon border border-slate-300" title="Perbesar" aria-label="Perbesar zoom">
            ${cvIcon('zoomIn', 18)}
          </button>
          <span id="pic-crop-zoom-label" class="tnum text-xs font-bold w-11 text-right">1.0×</span>
        </div>

        <div class="flex items-center justify-center gap-2.5">
          <button type="button" data-action="pic-crop-rotate" class="cv-btn cv-btn-secondary cv-btn-sm" title="Putar 90 derajat">
            ${cvIcon('rotateCw', 16)}
            <span>Putar 90&deg;</span>
          </button>
          <button type="button" data-action="pic-crop-reset" class="cv-btn cv-btn-ghost cv-btn-sm" title="Reset posisi & zoom">
            Reset
          </button>
        </div>
      </div>

      <div class="cv-modal-foot flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2.5">
        <button type="button" data-action="pic-crop-cancel" class="cv-btn cv-btn-secondary">Batal</button>
        <button type="button" data-action="pic-crop-apply" class="cv-btn cv-btn-primary">Gunakan Foto</button>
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
  octx.fillStyle = '#FFFFFF';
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
