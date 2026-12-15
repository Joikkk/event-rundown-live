import { db, get, ref } from './firebase.js';
import { getDefaultRubrics, getSelectionStages, getSortedFields, getSortedSections } from './form-builder.js';
import { ensureSheetJsLoaded, showToast, todayISO } from './utils.js';

const STAGE_SHEET_META = [
  { key: 'cv', sheet: 'Seleksi CV', hasAttendance: false, hasSlot: false },
  { key: 'interview', sheet: 'Wawancara', hasAttendance: false, hasSlot: true },
  { key: 'tutor1', sheet: 'Tutor 1', hasAttendance: true, hasSlot: true },
  { key: 'tutor2', sheet: 'Tutor 2', hasAttendance: true, hasSlot: true },
  { key: 'tutor3', sheet: 'Tutor 3', hasAttendance: true, hasSlot: true }
];

function buildUniqueSheetName(rawName, usedNames) {
  const cleaned = String(rawName || 'Tahap')
    .replace(/[:\\/?*[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 31) || 'Tahap';
  let candidate = cleaned;
  let n = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    const suffix = ` (${n})`;
    candidate = `${cleaned.slice(0, Math.max(1, 31 - suffix.length))}${suffix}`;
    n += 1;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

function fmtDate(ms) {
  if (!ms) return '';
  try {
    return new Date(Number(ms)).toLocaleString('id-ID', {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
    });
  } catch (_) {
    return '';
  }
}

function formatAnswerCell(field, val) {
  if (val === undefined || val === null) return '';
  if (field.type === 'photo') return '(Foto tidak di-export)';
  if (field.type === 'list' && Array.isArray(val)) {
    return val
      .filter((it) => it && String(it.title || it.org || '').trim())
      .map((it) => `${it.title || ''}${it.org ? ` - ${it.org}` : ''}${it.year ? ` (${it.year})` : ''}`)
      .join('; ');
  }
  if (Array.isArray(val)) return val.join(', ');
  return String(val);
}

function computeStageAverages(stageData, aspects) {
  const scoresMap = stageData?.scores || {};
  const evalEntries = Object.entries(scoresMap).filter(([, v]) => {
    if (!v || typeof v !== 'object') return false;
    const asp = v.aspects && typeof v.aspects === 'object' ? v.aspects : {};
    const hasAspect = Object.values(asp).some((val) => {
      const n = Number(val);
      return Number.isFinite(n) && n >= 1 && n <= 5;
    });
    return hasAspect || Boolean(String(v.notes || '').trim());
  });
  if (evalEntries.length === 0) return { evalCount: 0, aspectAvgs: {}, totalAvg: null, evalEntries: [] };
  const aspectAvgs = {};
  let sumAll = 0;
  let cntAll = 0;
  aspects.forEach((asp) => {
    let s = 0;
    let c = 0;
    evalEntries.forEach(([, ev]) => {
      const n = Number(ev.aspects?.[asp.id]);
      if (n >= 1 && n <= 5) { s += n; c += 1; }
    });
    if (c > 0) {
      aspectAvgs[asp.id] = Number((s / c).toFixed(2));
      sumAll += s / c;
      cntAll += 1;
    }
  });
  return {
    evalCount: evalEntries.length,
    aspectAvgs,
    totalAvg: cntAll > 0 ? Number((sumAll / cntAll).toFixed(2)) : null,
    evalEntries
  };
}

async function exportRecruitmentExcel({
  periodId,
  periodMeta,
  config,
  sections,
  applicants,
  selection,
  schedules,
  onProgress
}) {
  if (!periodId) return;
  const XLSX = await ensureSheetJsLoaded();

  const nonDeleted = Object.entries(applicants || {})
    .filter(([, a]) => a && typeof a === 'object' && a.status !== 'deleted')
    .map(([uid, a]) => ({ uid, ...a }));

  // Batch load forms & followUpLogs (photos intentionally excluded per §4.10)
  const formsMap = {};
  const logsMap = {};
  const batchSize = 25;
  for (let i = 0; i < nonDeleted.length; i += batchSize) {
    const chunk = nonDeleted.slice(i, i + batchSize);
    await Promise.all(chunk.map(async (app) => {
      const [fSnap, lSnap] = await Promise.all([
        get(ref(db, `recruitment/periods/${periodId}/forms/${app.uid}`)),
        get(ref(db, `recruitment/periods/${periodId}/followUpLogs/${app.uid}`))
      ]);
      formsMap[app.uid] = fSnap.val() || {};
      logsMap[app.uid] = lSnap.val() || {};
    }));
    if (typeof onProgress === 'function') {
      onProgress(Math.min(i + chunk.length, nonDeleted.length), nonDeleted.length);
    }
  }

  const wb = XLSX.utils.book_new();
  const activeSections = getSortedSections(sections, false);
  const allSections = getSortedSections(sections, true);
  const rubrics = config?.rubrics || getDefaultRubrics();
  const slotsMap = schedules?.slots || {};
  const assignMap = schedules?.assignments || {};
  const usedSheetNames = new Set(['ringkasan', 'pendaftar', 'hasil akhir', 'follow-up', 'jadwal']);
  const stageSheets = getSelectionStages(config)
    .filter((s) => !s.isFinal)
    .map((s) => ({
      key: s.key,
      label: s.label,
      sheet: buildUniqueSheetName(s.label, usedSheetNames),
      hasAttendance: s.hasAttendance === true,
      hasSlot: s.hasSchedule === true
    }));

  // ---- Sheet 1: Ringkasan ----
  const summaryRows = [];
  const countByStatus = { draft: 0, in_selection: 0, eliminated: 0, passed: 0, activated: 0 };
  const countByMajor = {};
  let lengkap = 0;
  nonDeleted.forEach((a) => {
    const st = a.status || 'draft';
    if (countByStatus[st] !== undefined) countByStatus[st] += 1;
    const doneCnt = activeSections.filter((s) => a.progress?.completed?.[s.id] === true).length;
    if (activeSections.length > 0 && doneCnt >= activeSections.length) lengkap += 1;
    const maj = a.major || '(Belum diisi)';
    countByMajor[maj] = (countByMajor[maj] || 0) + 1;
  });

  summaryRows.push({ Kategori: 'Folder Oprec', Keterangan: periodMeta?.name || periodId, Jumlah: '' });
  summaryRows.push({ Kategori: 'Total Pendaftar (Aktif)', Keterangan: 'Semua pendaftar (non-deleted)', Jumlah: nonDeleted.length });
  summaryRows.push({ Kategori: 'Progres Form', Keterangan: 'Lengkap', Jumlah: lengkap });
  summaryRows.push({ Kategori: 'Progres Form', Keterangan: 'Belum Lengkap', Jumlah: nonDeleted.length - lengkap });
  summaryRows.push({ Kategori: 'Status', Keterangan: 'Draft', Jumlah: countByStatus.draft });
  summaryRows.push({ Kategori: 'Status', Keterangan: 'Dalam Seleksi', Jumlah: countByStatus.in_selection });
  summaryRows.push({ Kategori: 'Status', Keterangan: 'Gugur / Tidak Lolos', Jumlah: countByStatus.eliminated });
  summaryRows.push({ Kategori: 'Status', Keterangan: 'Lolos Final (Belum Aktivasi)', Jumlah: countByStatus.passed });
  summaryRows.push({ Kategori: 'Status', Keterangan: 'Diaktifkan sebagai Member', Jumlah: countByStatus.activated });

  stageSheets.forEach((sm) => {
    let pass = 0;
    let fail = 0;
    nonDeleted.forEach((a) => {
      const dec = selection?.[a.uid]?.[sm.key]?.decision;
      if (dec === 'pass') pass += 1;
      else if (dec === 'fail') fail += 1;
    });
    summaryRows.push({ Kategori: `Tahap ${sm.label}`, Keterangan: 'Lolos', Jumlah: pass });
    summaryRows.push({ Kategori: `Tahap ${sm.label}`, Keterangan: 'Tidak Lolos', Jumlah: fail });
  });

  Object.entries(countByMajor).sort((a, b) => b[1] - a[1]).forEach(([maj, cnt]) => {
    summaryRows.push({ Kategori: 'Per Prodi', Keterangan: maj, Jumlah: cnt });
  });
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summaryRows), 'Ringkasan');

  // ---- Sheet 2: Pendaftar ----
  const pendaftarRows = nonDeleted.map((a) => {
    const doneCnt = activeSections.filter((s) => a.progress?.completed?.[s.id] === true).length;
    const row = {
      UID: a.uid,
      Nama: a.fullName || '',
      NIM: a.nim || '',
      Prodi: a.major || '',
      Email: a.email || '',
      'No HP': a.phone || '',
      Progres: `${doneCnt}/${activeSections.length}`,
      Status: a.status || 'draft',
      'Tahap Gugur': a.eliminatedAt || '',
      'Tanggal Daftar': fmtDate(a.createdAt),
      'Terakhir Aktif': fmtDate(a.lastActiveAt)
    };
    allSections.forEach((sec) => {
      const secAns = formsMap[a.uid]?.[sec.id]?.answers || {};
      getSortedFields(sec, true).forEach((f) => {
        if (f.type === 'photo') return;
        const colName = `[${sec.title}] ${f.label}${f.active === false ? ' (Arsip)' : ''}`;
        row[colName] = formatAnswerCell(f, secAns[f.id]);
      });
    });
    return row;
  });
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(pendaftarRows.length ? pendaftarRows : [{ Info: 'Belum ada pendaftar' }]), 'Pendaftar');

  // ---- Dynamic Stage Sheets ----
  stageSheets.forEach((sm) => {
    const aspects = Object.entries(rubrics?.[sm.key] || {})
      .filter(([, v]) => v && typeof v === 'object')
      .map(([id, v]) => ({ id, ...v }))
      .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));

    const stageRows = [];
    nonDeleted.forEach((a) => {
      const stData = selection?.[a.uid]?.[sm.key];
      const slotId = assignMap?.[a.uid]?.[sm.key];
      const slot = slotId ? slotsMap[slotId] : null;
      if (!stData && !slot && a.status === 'draft') return;

      const avg = computeStageAverages(stData, aspects);
      const base = {
        Nama: a.fullName || a.email || '',
        NIM: a.nim || '',
        Prodi: a.major || ''
      };
      if (sm.hasSlot) {
        base['Jadwal / Slot'] = slot ? `${slot.date || ''} ${slot.start || ''}-${slot.end || ''} (${slot.location || ''})` : '-';
        base['Pewawancara / Penilai Slot'] = slot ? (slot.evaluatorNames || (slot.evaluatorUids || []).join(', ')) : '-';
      }
      if (sm.hasAttendance) {
        base.Kehadiran = stData?.attendance || '-';
      }

      if (avg.evalEntries.length === 0) {
        const row = { ...base, Penilai: '-', 'Rata-rata Total': '' };
        aspects.forEach((asp) => { row[asp.label] = ''; });
        row.Catatan = '';
        row.Keputusan = stData?.decision || 'pending';
        row['Diputuskan Oleh'] = stData?.decidedBy || '';
        row['Waktu Keputusan'] = fmtDate(stData?.decidedAt);
        stageRows.push(row);
      } else {
        avg.evalEntries.forEach(([, ev]) => {
          const row = { ...base, Penilai: ev.evaluatorLabel || 'BPH', 'Rata-rata Total': avg.totalAvg ?? '' };
          aspects.forEach((asp) => {
            row[asp.label] = ev.aspects?.[asp.id] ?? '';
          });
          row.Catatan = ev.notes || '';
          row.Keputusan = stData?.decision || 'pending';
          row['Diputuskan Oleh'] = stData?.decidedBy || '';
          row['Waktu Keputusan'] = fmtDate(stData?.decidedAt);
          stageRows.push(row);
        });
      }
    });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(stageRows.length ? stageRows : [{ Info: 'Belum ada data penilaian' }]), sm.sheet);
  });

  // ---- Sheet: Hasil Akhir ----
  const finalRows = nonDeleted
    .filter((a) => a.status !== 'draft')
    .map((a) => {
      const sel = selection?.[a.uid] || {};
      const stageAvgs = stageSheets.map((sm) => {
        const asps = Object.entries(rubrics?.[sm.key] || {}).map(([id, v]) => ({ id, ...v }));
        return computeStageAverages(sel[sm.key], asps).totalAvg;
      }).filter((n) => typeof n === 'number');
      const overallAvg = stageAvgs.length > 0
        ? Number((stageAvgs.reduce((acc, v) => acc + v, 0) / stageAvgs.length).toFixed(2))
        : '';
      return {
        Nama: a.fullName || a.email || '',
        NIM: a.nim || '',
        Prodi: a.major || '',
        'Keputusan Final': sel.final?.decision || 'pending',
        'Rata-rata Keseluruhan': overallAvg,
        Catatan: sel.final?.notes || '',
        'Status Aktivasi': a.status === 'activated' ? 'Sudah Aktif (Member)' : (a.status === 'passed' ? 'Lolos (Belum Aktivasi)' : (a.status || '')),
        'Diputuskan Oleh': sel.final?.decidedBy || '',
        'Waktu Keputusan': fmtDate(sel.final?.decidedAt)
      };
    });
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(finalRows.length ? finalRows : [{ Info: 'Belum ada data hasil akhir' }]), 'Hasil Akhir');

  // ---- Sheet 9: Follow-up ----
  const fuRows = [];
  nonDeleted.forEach((a) => {
    const entries = Object.values(logsMap[a.uid] || {});
    entries.forEach((l) => {
      fuRows.push({
        Nama: a.fullName || a.email || '',
        NIM: a.nim || '',
        Channel: (l.channel || 'wa').toUpperCase(),
        Oleh: l.by || '',
        Waktu: fmtDate(l.at),
        'Progres Saat Itu': l.progress || ''
      });
    });
  });
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(fuRows.length ? fuRows : [{ Info: 'Belum ada riwayat follow-up' }]), 'Follow-up');

  // ---- Sheet 10: Jadwal ----
  const schedRows = [];
  Object.entries(slotsMap).forEach(([slotId, slot]) => {
    const assigned = nonDeleted.filter((a) => assignMap?.[a.uid]?.[slot.stage] === slotId);
    if (assigned.length === 0) {
      schedRows.push({
        Tahap: slot.stage || '',
        Tanggal: slot.date || '',
        Jam: `${slot.start || ''}-${slot.end || ''}`,
        Lokasi: slot.location || '',
        Kapasitas: slot.capacity || 0,
        Penilai: slot.evaluatorNames || (slot.evaluatorUids || []).join(', '),
        Pendaftar: '(Kosong)',
        NIM: ''
      });
    } else {
      assigned.forEach((a) => {
        schedRows.push({
          Tahap: slot.stage || '',
          Tanggal: slot.date || '',
          Jam: `${slot.start || ''}-${slot.end || ''}`,
          Lokasi: slot.location || '',
          Kapasitas: slot.capacity || 0,
          Penilai: slot.evaluatorNames || (slot.evaluatorUids || []).join(', '),
          Pendaftar: a.fullName || a.email || '',
          NIM: a.nim || ''
        });
      });
    }
  });
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(schedRows.length ? schedRows : [{ Info: 'Belum ada jadwal slot' }]), 'Jadwal');

  const safeGen = String(periodMeta?.gen || periodId).replace(/\s+/g, '-').replace(/[^a-zA-Z0-9_-]/g, '');
  const fileName = `Rekap-Oprec-${safeGen}-${todayISO()}.xlsx`;
  XLSX.writeFile(wb, fileName);
  showToast(`Rekap berhasil diunduh: ${fileName}`, 'success');
}

export {
  STAGE_SHEET_META,
  computeStageAverages,
  exportRecruitmentExcel
};
