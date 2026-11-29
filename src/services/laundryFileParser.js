/**
 * ============================================================
 *  laundryFileParser.js — Đọc file đối soát của NHÀ GIẶT (Excel / PDF)
 * ============================================================
 *  Trả về: [{ TenHang, Do, Sach, NoDK, DoDays, SachDays }] — tổng DƠ/SẠCH cả tháng và số theo từng ngày
 *  (DoDays/SachDays = { [ngày 1..31]: số }, chỉ có với file Excel dạng bảng kê).
 *
 *  1) Excel "Bảng kê chi tiết giặt ủi" (mẫu M Hotel T09/2026):
 *       cột A = MẶT HÀNG, cột B = DƠ / SẠCH (2 dòng cho mỗi mặt hàng),
 *       cột C = NỢ ĐK, các cột ngày, cột "TỔNG CỘNG" = tổng cả tháng.
 *     Nếu ô TỔNG CỘNG bị trống thì cộng các cột ngày.
 *  2) Excel/CSV dạng phẳng: 1 dòng / mặt hàng với cột "Giao/Dơ" và "Nhận/Sạch".
 *  3) PDF: đọc ở mức THỬ NGHIỆM — dòng bắt đầu bằng tên mặt hàng + 2 số đầu tiên
 *     (Giao, Nhận). Cần kiểm tra lại kết quả trên màn hình đối soát.
 * ============================================================
 */
import * as XLSX from 'xlsx-js-style';
import { normLinenName } from './supabaseLinenService';

const n = (v) => {
  if (typeof v === 'number') return v;
  if (v === null || v === undefined || v === '') return NaN;
  const x = Number(String(v).replace(/[,\s]/g, ''));
  return Number.isFinite(x) ? x : NaN;
};

/** Đọc 1 khối bảng (bảng chính hoặc bảng Rewash) bắt đầu từ dòng tiêu đề "MẶT HÀNG" */
function parseBlock(rows, headerRow, endRow) {
  // cột TỔNG CỘNG + cột giá nằm ở dòng tiêu đề "MẶT HÀNG" hoặc 1-2 dòng phía trên nó
  let colTotal = -1;
  let colSl = -1;
  let colGia = -1;
  let colTien = -1;
  for (let r = Math.max(0, headerRow - 3); r <= Math.min(rows.length - 1, headerRow + 1); r++) {
    (rows[r] || []).forEach((cell, c) => {
      const k = normLinenName(cell);
      if (k === 'tongcong' && colTotal < 0) colTotal = c;
      if (k === 'tonggiat' && colSl < 0) colSl = c;
      if (k === 'dongia' && colGia < 0) colGia = c;
      if (k === 'thanhtien' && colTien < 0) colTien = c;
    });
  }

  // Cột nào là ngày nào: đọc dòng tiêu đề "MẶT HÀNG" (ô chứa số 1..31 hoặc ngày dạng 1900-01-N).
  // Cột đầu có thể là "ngày cuối tháng trước" (VD 30) -> cột sau cùng ngày đè lên nên không lẫn.
  const dayCols = {};
  const hdr = rows[headerRow] || [];
  const lim = colTotal > 0 ? colTotal : hdr.length;
  for (let c = 3; c < lim; c++) {
    let v = hdr[c];
    if (v instanceof Date) v = v.getUTCDate();
    v = n(v);
    if (Number.isInteger(v) && v >= 1 && v <= 31) dayCols[v] = c;
  }

  const first = (a, b, c) => {
    if (c < 0) return null;
    const x = n(a[c]);
    if (Number.isFinite(x)) return x;
    const y = n(b[c]);
    return Number.isFinite(y) ? y : null;
  };

  const out = [];
  for (let r = headerRow + 1; r < Math.min(rows.length - 1, endRow); r++) {
    const row = rows[r] || [];
    const typ = normLinenName(row[1]);
    const name = String(row[0] ?? '').trim();
    if (!(name && typ === 'do')) {
      if (out.length > 0 && typ !== 'sach') break; // hết khối bảng
      continue;
    }
    const next = rows[r + 1] || [];
    if (normLinenName(next[1]) !== 'sach') continue;

    const sumDays = (arr) => {
      let s = 0;
      for (let c = 3; c < (colTotal > 0 ? colTotal : arr.length); c++) {
        const v = n(arr[c]);
        if (Number.isFinite(v)) s += v;
      }
      return s;
    };
    let tDo = colTotal > 0 ? n(row[colTotal]) : NaN;
    let tSach = colTotal > 0 ? n(next[colTotal]) : NaN;
    if (!Number.isFinite(tDo)) tDo = sumDays(row);
    if (!Number.isFinite(tSach)) tSach = sumDays(next);
    const noDK = n(row[2]);
    const DoDays = {};
    const SachDays = {};
    Object.entries(dayCols).forEach(([d, c]) => {
      const a = n(row[c]);
      const b = n(next[c]);
      if (Number.isFinite(a) && a !== 0) DoDays[d] = a;
      if (Number.isFinite(b) && b !== 0) SachDays[d] = b;
    });
    out.push({
      TenHang: name, Do: tDo, Sach: tSach, NoDK: Number.isFinite(noDK) ? noDK : 0, DoDays, SachDays, hasDays: Object.keys(dayCols).length > 0,
      SlTinh: first(row, next, colSl), DonGia: first(row, next, colGia), ThanhTien: first(row, next, colTien),
    });
    r += 1;
  }
  return out;
}

/** Trả về { main, rw }: khối "MẶT HÀNG" đầu tiên = bảng chính, khối thứ hai = bảng Rewash */
function parseDetailedSheet(rows) {
  const headers = [];
  for (let r = 0; r < rows.length; r++) {
    if (normLinenName((rows[r] || [])[0]) === 'mathang') headers.push(r);
  }
  if (headers.length === 0) return null;
  const main = parseBlock(rows, headers[0], headers[1] !== undefined ? headers[1] - 2 : rows.length);
  const rw = headers[1] !== undefined ? parseBlock(rows, headers[1], rows.length) : [];
  return { main, rw };
}

function parseFlatSheet(rows) {
  for (let r = 0; r < Math.min(rows.length, 15); r++) {
    const row = rows[r] || [];
    const keys = row.map((c) => normLinenName(c));
    const cName = keys.findIndex((k) => /^(mathang|ten|tenhang|item|loai)/.test(k));
    const cDo = keys.findIndex((k) => /^(do|giao|gui|giaogiat|sldo)/.test(k));
    const cSach = keys.findIndex((k) => /^(sach|nhan|tra|nhantra|slsach)/.test(k));
    if (cName >= 0 && cDo >= 0 && cSach >= 0) {
      const out = [];
      for (let i = r + 1; i < rows.length; i++) {
        const name = String(rows[i]?.[cName] ?? '').trim();
        if (!name) continue;
        const d = n(rows[i][cDo]);
        const s = n(rows[i][cSach]);
        if (Number.isFinite(d) || Number.isFinite(s)) out.push({ TenHang: name, Do: Number.isFinite(d) ? d : 0, Sach: Number.isFinite(s) ? s : 0, NoDK: 0 });
      }
      return out;
    }
  }
  return null;
}

async function parseExcel(file) {
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: 'array' });
  for (const sheetName of wb.SheetNames) {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, raw: true, defval: null });
    const det = parseDetailedSheet(rows);
    if (det && det.main.length > 0) return det;
    const flat = parseFlatSheet(rows);
    if (flat && flat.length > 0) return { main: flat, rw: [] };
  }
  return { main: [], rw: [] };
}

async function parsePdf(file, catalogNames) {
  const pdfjsLib = await import('pdfjs-dist');
  const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
  pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;
  const doc = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
  const lines = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const content = await (await doc.getPage(p)).getTextContent();
    const byY = {};
    content.items.forEach((it) => {
      const y = Math.round(it.transform[5]);
      (byY[y] ||= []).push(it);
    });
    Object.keys(byY).sort((a, b) => b - a).forEach((y) => {
      lines.push(byY[y].sort((a, b) => a.transform[4] - b.transform[4]).map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim());
    });
  }
  const out = [];
  catalogNames.forEach((name) => {
    const key = normLinenName(name);
    const line = lines.find((l) => normLinenName(l).startsWith(key) || normLinenName(l.split(/\d/)[0]) === key);
    if (!line) return;
    const nums = (line.match(/-?\d[\d,.]*/g) || []).map((x) => n(x)).filter(Number.isFinite);
    if (nums.length >= 2) out.push({ TenHang: name, Do: nums[0], Sach: nums[1], NoDK: 0 });
  });
  return out;
}

/** Đọc file nhà giặt — catalogNames chỉ dùng cho PDF */
export async function parseLaundryFile(file, catalogNames = []) {
  const name = (file.name || '').toLowerCase();
  if (name.endsWith('.pdf')) return { records: await parsePdf(file, catalogNames), rwRecords: [], experimental: true };
  const { main, rw } = await parseExcel(file);
  return { records: main, rwRecords: rw, experimental: false };
}
