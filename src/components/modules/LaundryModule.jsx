import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { Shirt, Eye, Download, Loader2, X, Save, FileUp, CheckCircle2, AlertTriangle, RefreshCw, BarChart3, PenLine, Scale } from 'lucide-react';
import * as XLSX from 'xlsx-js-style';
import { useStore } from '../../context/StoreContext';
import DecimalInput from '../common/DecimalInput';
import { fmtDateVN } from '../../utils/dateFormat';
import { buildStandardSheet } from '../../services/excelService';
import {
  getLinenCatalog, getLinenMonthly, getLinenDaily, saveLinenDay, saveLinenMonthly,
  saveLinenCatalogItem, computeLinenSummary, normLinenName, VAT_RATE, LINEN_FACTOR,
  getLaundryUpload, replaceLaundryUpload, saveLaundryRecords,
  previewLinenCarryOver, carryOverLinenMonth, getLinenFlags, saveLinenFlags,
} from '../../services/supabaseLinenService';
import { parseLaundryFile } from '../../services/laundryFileParser';
import { downloadLinenStatement } from '../../services/linenStatementExport';

const fmtNumber = (v) => (Number(v) || 0).toLocaleString('vi-VN');
const TABS = [
  { id: 'SUMMARY', label: 'BÁO CÁO TỔNG HỢP', desc: 'Nợ đầu/cuối kỳ, thành tiền, kết chuyển', Icon: BarChart3 },
  { id: 'DAILY', label: 'NHẬP LIỆU DAILY', desc: 'Nhập số Dơ / Sạch / Rewash từng ngày', Icon: PenLine },
  { id: 'RECON', label: 'ĐỐI SOÁT NHÀ GIẶT', desc: 'So số App với file của nhà giặt', Icon: Scale },
];

/** Thanh THẺ NHỎ (cấp 2) nằm ngay dưới thẻ lớn: views = các mục để chọn, actions = nút thao tác bên phải */
function SubBar({ views, actions }) {
  const badgeCls = { red: 'bg-red-100 text-red-700', green: 'bg-emerald-100 text-emerald-700' };
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-x-3 gap-y-2 border-b-2 border-slate-200 print:hidden">
      <div className="flex flex-wrap gap-1">
        {views.map((v) => (
          <button key={v.id} disabled={v.disabled} onClick={v.onClick} title={v.title}
            className={`-mb-[2px] flex items-center gap-1.5 rounded-t-lg border-b-[3px] px-4 py-2 text-xs font-bold transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${v.active ? 'border-emerald-600 bg-emerald-50 text-emerald-800' : 'border-transparent text-slate-500 hover:bg-slate-100 hover:text-[#141414]'}`}>
            {v.icon}{v.label}
            {v.badge && <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold ${badgeCls[v.badge.tone] || 'bg-slate-100 text-slate-600'}`}>{v.badge.text}</span>}
          </button>
        ))}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2 pb-1.5">{actions}</div>}
    </div>
  );
}

// Các loại linen khách sạn không dùng: chỉ ẨN khỏi màn hình nhập liệu/báo cáo để khỏi nhầm
// (không xoá khỏi danh mục; file Excel xuất ra vẫn đầy đủ như mẫu).
const HIDDEN_ITEMS = ['baomennho', 'drapnho'];
const isHiddenRow = (r) => HIDDEN_ITEMS.includes(normLinenName(r.TenHang));

/**
 * Di chuyển giữa các ô nhập bằng bàn phím (như Excel):
 *   ↓ / Enter = ô bên dưới, ↑ = ô bên trên, → / ← = ô bên cạnh (chỉ khi con trỏ đã ở mép số).
 * Mỗi ô nhập có data-g (tên lưới), data-r (hàng), data-c (cột). Gắn onKeyDown={gridKeyNav} vào khung chứa.
 */
function gridKeyNav(e) {
  const el = e.target;
  if (!el || !el.dataset || el.dataset.g === undefined) return;
  let dr = 0;
  let dc = 0;
  if (e.key === 'ArrowDown' || e.key === 'Enter') dr = 1;
  else if (e.key === 'ArrowUp') dr = -1;
  else if (e.key === 'ArrowRight') { if (el.selectionEnd !== el.value.length) return; dc = 1; }
  else if (e.key === 'ArrowLeft') { if (el.selectionStart !== 0) return; dc = -1; }
  else return;
  e.preventDefault();
  const g = el.dataset.g;
  let r = Number(el.dataset.r);
  let c = Number(el.dataset.c);
  const root = e.currentTarget;
  const find = (rr, cc) => root.querySelector(`[data-g="${g}"][data-r="${rr}"][data-c="${cc}"]`);
  for (let step = 0; step < 120; step++) {
    r += dr;
    c += dc;
    if (r < 0 || c < 0) return;
    let t = find(r, c);
    if (!t && dc !== 0) t = find(r - 1, c); // ô gộp 2 dòng (Nợ ĐK): thử dòng phía trên
    if (t && !t.disabled) {
      t.focus();
      setTimeout(() => t.select(), 0); // chọn sẵn cả số để gõ đè ngay
      return;
    }
    if (dc !== 0) return;
  }
}

const pad2 = (n) => String(n).padStart(2, '0');
const daysInMonth = (thang) => {
  const [y, m] = thang.split('-').map(Number);
  return new Date(y, m, 0).getDate();
};
/** Ngày mặc định của form daily: hôm nay nếu thuộc tháng đang chọn, ngược lại ngày 1 của tháng */
const defaultDay = (thang) => {
  const d = new Date();
  const today = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return today.startsWith(thang) ? today : `${thang}-01`;
};

// ====================================================================
// KẾT CHUYỂN SANG THÁNG SAU (xem trước -> xác nhận)
// ====================================================================
function CarryOverModal({ thang, preview, busy, onConfirm, onClose }) {
  const [y, m] = thang.split('-').map(Number);
  const [ny, nm] = preview.next.split('-').map(Number);
  const visible = preview.rows.filter((r) => !isHiddenRow(r) || r.newNo || r.newRw || r.oldNo || r.oldRw);
  const changed = visible.filter((r) => r.newNo !== r.oldNo || r.newRw !== r.oldRw).length;
  const th = 'border border-white/20 bg-slate-700 px-2 py-1.5 text-right';
  const td = 'border border-slate-200 px-2 py-1 text-right';
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className="flex max-h-[90vh] w-[820px] max-w-full flex-col rounded-lg bg-white p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-center justify-between border-b border-slate-200 pb-3">
          <h3 className="text-base font-bold">Kết chuyển Linen: tháng {pad2(m)}/{y} → tháng {pad2(nm)}/{ny}</h3>
          <button onClick={onClose}><X className="h-5 w-5 text-slate-400" /></button>
        </div>
        <p className="mb-2 text-xs text-slate-600">
          Nợ đầu kỳ tháng {pad2(nm)}/{ny} sẽ = Nợ cuối kỳ tháng {pad2(m)}/{y} (cả bảng Dơ/Sạch và bảng Rewash).
          Chỉ cập nhật 2 cột Nợ đầu kỳ, <strong>không đụng</strong> số Dơ/Sạch đã nhập của tháng {pad2(nm)}.
          {preview.nextHasData ? ' Tháng sau đã có dữ liệu — các ô vàng bên dưới là số sẽ được cập nhật lại.' : ''}
        </p>
        <p className={`mb-2 rounded-lg px-3 py-1.5 text-xs font-medium ${changed ? 'bg-amber-50 text-amber-700' : 'bg-emerald-50 text-emerald-700'}`}>
          {changed ? `${changed} loại sẽ thay đổi Nợ đầu kỳ tháng sau.` : 'Tháng sau đã có đúng số này — không có gì thay đổi.'}
        </p>
        <div className="flex-1 overflow-y-auto rounded border border-slate-200">
          <table className="w-full border-collapse text-xs">
            <thead className="sticky top-0 text-[11px] font-bold uppercase text-white">
              <tr>
                <th className="border border-white/20 bg-slate-700 px-2 py-1.5 text-left">Loại linen</th>
                <th className={th}>Nợ cuối T{pad2(m)}</th>
                <th className={th}>Nợ ĐK T{pad2(nm)} hiện tại</th>
                <th className={th}>Nợ RW cuối T{pad2(m)}</th>
                <th className={th}>Nợ ĐK RW T{pad2(nm)} hiện tại</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((r) => {
                const c1 = r.newNo !== r.oldNo;
                const c2 = r.newRw !== r.oldRw;
                return (
                  <tr key={r.TenHang}>
                    <td className="border border-slate-200 px-2 py-1 font-medium">{r.TenHang}</td>
                    <td className={`${td} font-semibold ${r.newNo < 0 ? 'text-red-600' : ''}`}>{fmtNumber(r.newNo)}</td>
                    <td className={`${td} ${c1 ? 'bg-yellow-100 font-bold' : ''}`}>{fmtNumber(r.oldNo)}{c1 ? ` → ${fmtNumber(r.newNo)}` : ''}</td>
                    <td className={`${td} font-semibold`}>{fmtNumber(r.newRw)}</td>
                    <td className={`${td} ${c2 ? 'bg-yellow-100 font-bold' : ''}`}>{fmtNumber(r.oldRw)}{c2 ? ` → ${fmtNumber(r.newRw)}` : ''}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="mt-3 flex items-center justify-end gap-2">
          <button onClick={onClose} className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium hover:bg-slate-100">Huỷ</button>
          <button onClick={onConfirm} disabled={busy}
            className="flex items-center gap-2 rounded-lg bg-emerald-600 px-5 py-2 text-sm font-bold text-white shadow-md hover:bg-emerald-700 disabled:opacity-50">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />} Xác nhận kết chuyển
          </button>
        </div>
      </div>
    </div>
  );
}

// ====================================================================
// TAB 1 — BÁO CÁO TỔNG HỢP LINEN
// ====================================================================
function SummaryTab({ thang, summary, dailyRows, canEdit, onMonthlyChange, onMonthlySave, onPriceChange, onPriceSave, savingKey }) {
  const totals = useMemo(() => {
    const sum = (f) => summary.reduce((a, r) => a + (Number(r[f]) || 0), 0);
    const tien = sum('ThanhTien');
    const vat = Math.round(tien * VAT_RATE);
    return { RWNoDK: sum('RWNoDK'), RWSach: sum('RWSach'), RWNoCuoi: sum('RWNoCuoi'), NoDK: sum('NoDK'), TongDo: sum('TongDo'), TongSach: sum('TongSach'), RW: sum('RW'), NoCuoi: sum('NoCuoi'), SlTinhTien: sum('SlTinhTien'), tien, vat, tong: tien + vat };
  }, [summary]);

  const shownRows = useMemo(() => summary.filter((r) => !isHiddenRow(r)), [summary]);
  const [exporting, setExporting] = useState(false);
  const [exportMsg, setExportMsg] = useState(null);
  const [carry, setCarry] = useState(null); // dữ liệu xem trước kết chuyển
  const [carryBusy, setCarryBusy] = useState(false);
  const [carryMsg, setCarryMsg] = useState(null);

  const openCarry = async () => {
    setCarryBusy(true);
    setCarryMsg(null);
    try {
      setCarry(await previewLinenCarryOver(thang));
    } catch (err) {
      setCarryMsg({ type: 'err', text: 'Lỗi: ' + err.message });
    } finally {
      setCarryBusy(false);
    }
  };
  const confirmCarry = async () => {
    setCarryBusy(true);
    try {
      const res = await carryOverLinenMonth(thang);
      const [ny, nm] = res.next.split('-');
      setCarry(null);
      setCarryMsg({ type: 'ok', text: `Đã kết chuyển Nợ cuối kỳ sang Nợ đầu kỳ tháng ${nm}/${ny} (${res.count} loại linen). Chọn tháng ${nm}/${ny} ở góc trên để kiểm tra.` });
    } catch (err) {
      setCarry(null);
      setCarryMsg({ type: 'err', text: 'Lỗi khi kết chuyển: ' + err.message });
    } finally {
      setCarryBusy(false);
    }
  };

  // Xuất file GIỐNG HỆT mẫu "Bảng kê chi tiết giặt ủi" (xem linenStatementExport.js)
  const handleExport = async () => {
    setExporting(true);
    setExportMsg(null);
    try {
      const { notInTemplate, rwNotInTemplate } = await downloadLinenStatement({ thang, summary, dailyRows });
      const msgs = [];
      if (notInTemplate.length > 0) msgs.push(`${notInTemplate.join(', ')} chưa có dòng trong mẫu bảng kê nên không được xuất ra file.`);
      if (rwNotInTemplate && rwNotInTemplate.length > 0) msgs.push(`Bảng Rewash trong mẫu không có dòng cho: ${rwNotInTemplate.join(', ')} nên số Rewash của các loại này không được xuất ra file.`);
      if (msgs.length) setExportMsg('Lưu ý: ' + msgs.join(' '));
    } catch (err) {
      setExportMsg('Lỗi khi xuất Excel: ' + err.message);
    } finally {
      setExporting(false);
    }
  };

  const th = 'sticky top-0 z-20 border border-white/20 bg-slate-700 px-2 py-2 text-left shadow-[0_1px_0_0_#141414]';
  const tdNum = 'border border-[#141414]/30 px-2 py-1 text-right';
  const inputCls = 'w-full min-w-[5rem] bg-transparent px-2 py-1 text-right focus:bg-yellow-300 focus:outline-none focus:ring-2 focus:ring-yellow-500 disabled:cursor-not-allowed disabled:opacity-60';

  return (
    <div>
      <SubBar
        views={[{ id: 'T', label: 'Bảng tổng hợp tháng', active: true }]}
        actions={<>
          {canEdit && (
            <button onClick={openCarry} disabled={carryBusy}
              className="flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white shadow hover:bg-emerald-700 disabled:opacity-50">
              {carryBusy && !carry ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />} Kết chuyển sang tháng sau
            </button>
          )}
          <button onClick={handleExport} disabled={exporting} className="flex items-center gap-1 rounded bg-[#141414] px-3 py-1.5 text-xs font-bold text-white hover:bg-slate-800 disabled:opacity-50">
            {exporting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />} Xuất Bảng Kê Chi Tiết Giặt Ủi (Excel)
          </button>
        </>} />
      <p className="mb-3 text-xs text-slate-500">
          Nợ cuối kỳ = Nợ đầu kỳ + Giao giặt (Dơ) − Nhận về (Sạch). Cột RW = tổng RW Dơ của tháng (lấy từ bảng Rewash, không tính tiền). Số Dơ/Sạch/RW lấy tự động từ tab Nhập Liệu Daily.
        </p>
      {carryMsg && <p className={`mb-2 rounded-lg px-3 py-2 text-xs font-medium ${carryMsg.type === 'ok' ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'}`}>{carryMsg.text}</p>}
      {carry && <CarryOverModal thang={thang} preview={carry} busy={carryBusy} onConfirm={confirmCarry} onClose={() => setCarry(null)} />}
      {exportMsg && <p className="mb-2 rounded bg-amber-50 px-3 py-2 text-xs text-amber-700">{exportMsg}</p>}

      <div className="max-h-[calc(100vh-260px)] overflow-auto rounded border border-[#141414] bg-white">
        <table className="w-full border-collapse text-xs">
          <thead className="text-xs font-bold uppercase tracking-wide text-white">
            <tr>
              {['STT', 'TÊN LOẠI LINEN', 'ĐVT', 'NỢ ĐẦU KỲ', 'GIAO GIẶT (DƠ)', 'NHẬN VỀ (SẠCH)', 'NỢ RW', 'NỢ CUỐI KỲ', 'SL TÍNH TIỀN', 'ĐƠN GIÁ', 'THÀNH TIỀN'].map((h, i) => (
                <th key={h} className={`${th} ${i === 7 ? '!bg-yellow-200 !text-[#141414]' : ''}`}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shownRows.map((r, idx) => (
              <tr key={r.TenHang} className={`hover:bg-amber-100 ${idx % 2 === 0 ? 'bg-white' : 'bg-slate-50'} ${savingKey === r.TenHang ? 'opacity-50' : ''}`}>
                <td className="border border-[#141414]/30 px-2 py-1 text-center">{idx + 1}</td>
                <td className="min-w-[160px] border border-[#141414]/30 px-2 py-1 font-medium">{r.TenHang}</td>
                <td className="border border-[#141414]/30 px-2 py-1 text-center">{r.DVT}</td>
                <td className="border border-[#141414]/30 bg-yellow-50 p-0">
                  <DecimalInput allowNegative hideZero={false} value={r.NoDK} disabled={!canEdit} placeholder="0"
                    onChange={(e) => onMonthlyChange(r.TenHang, 'no_dk', e.target.value)}
                    onBlur={() => onMonthlySave(r.TenHang, { NoDK: r.NoDK })} className={inputCls} />
                </td>
                <td className={tdNum}>{fmtNumber(r.TongDo)}</td>
                <td className={tdNum}>{fmtNumber(r.TongSach)}</td>
                <td className={`${tdNum} ${r.RWNoCuoi < 0 ? 'text-red-600' : ''}`} title="Nợ RW = Nợ đầu kỳ RW + RW Dơ − RW Sạch (hàng giặt lại còn bên nhà giặt), lấy từ bảng Rewash bên dưới.">{fmtNumber(r.RWNoCuoi)}</td>
                <td className={`border border-[#141414] bg-yellow-100 px-2 py-1 text-right font-bold ${r.NoCuoi < 0 ? 'text-red-600' : ''}`}>{fmtNumber(r.NoCuoi)}</td>
                <td className="border border-[#141414]/30 p-0" title={r.HeSo !== 1 ? `Để trống = tự tính: Tổng Sạch × ${r.HeSo}` : 'Để trống = tự tính: Tổng Sạch (Rewash không tính tiền)'}>
                  <DecimalInput hideZero={false} value={r.SlOverride === null ? '' : r.SlOverride} disabled={!canEdit}
                    placeholder={String(r.SlAuto)}
                    onChange={(e) => onMonthlyChange(r.TenHang, 'sl_tinh_tien', e.target.value === '' ? null : e.target.value)}
                    onBlur={() => onMonthlySave(r.TenHang, { SlTinhTien: r.SlOverride === null ? '' : r.SlOverride })} className={inputCls} />
                </td>
                <td className="border border-[#141414]/30 p-0">
                  <DecimalInput value={r.DonGia} disabled={!canEdit} placeholder="0"
                    onChange={(e) => onPriceChange(r.TenHang, e.target.value)}
                    onBlur={() => onPriceSave(r.TenHang)} className={`${inputCls} w-24`} />
                </td>
                <td className={`${tdNum} font-semibold`}>{fmtNumber(r.ThanhTien)}</td>
              </tr>
            ))}
            <tr className="bg-slate-100 font-bold">
              <td colSpan={3} className="border border-[#141414]/30 px-2 py-2 text-right">TỔNG CỘNG (CHƯA VAT)</td>
              <td className={tdNum}>{fmtNumber(totals.NoDK)}</td>
              <td className={tdNum}>{fmtNumber(totals.TongDo)}</td>
              <td className={tdNum}>{fmtNumber(totals.TongSach)}</td>
              <td className={tdNum}>{fmtNumber(totals.RWNoCuoi)}</td>
              <td className={tdNum}>{fmtNumber(totals.NoCuoi)}</td>
              <td className={tdNum}>{fmtNumber(totals.SlTinhTien)}</td>
              <td className={tdNum}></td>
              <td className={tdNum}>{fmtNumber(totals.tien)}</td>
            </tr>
            <tr className="bg-slate-50 font-semibold">
              <td colSpan={10} className="border border-[#141414]/30 px-2 py-1.5 text-right">VAT {VAT_RATE * 100}%</td>
              <td className={tdNum}>{fmtNumber(totals.vat)}</td>
            </tr>
            <tr className="bg-emerald-50 font-bold text-emerald-800">
              <td colSpan={10} className="border border-[#141414]/30 px-2 py-2 text-right">TỔNG THANH TOÁN</td>
              <td className={tdNum}>{fmtNumber(totals.tong)}</td>
            </tr>
          </tbody>
        </table>
      </div>

      {/* ---------- BẢNG 2: REWASH (GIẶT LẠI) ---------- */}
      <h3 className="mb-1 mt-5 text-xs font-bold uppercase tracking-wider text-slate-600">Bảng Rewash (hàng giặt lại — không tính tiền)</h3>
      <div className="overflow-auto rounded border border-[#141414] bg-white">
        <table className="w-full border-collapse text-xs">
          <thead className="text-xs font-bold uppercase tracking-wide text-white">
            <tr>
              {['STT', 'TÊN LOẠI LINEN', 'ĐVT', 'NỢ ĐẦU KỲ RW', 'RW DƠ (GỬI GIẶT LẠI)', 'RW SẠCH (NHẬN LẠI)', 'NỢ RW CUỐI KỲ'].map((h, i) => (
                <th key={h} className={`${th} !static ${i === 6 ? '!bg-yellow-200 !text-[#141414]' : i === 4 ? '!bg-amber-600' : ''}`}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shownRows.map((r, idx) => (
              <tr key={r.TenHang} className={`hover:bg-amber-100 ${idx % 2 === 0 ? 'bg-white' : 'bg-slate-50'}`}>
                <td className="border border-[#141414]/30 px-2 py-1 text-center">{idx + 1}</td>
                <td className="min-w-[160px] border border-[#141414]/30 px-2 py-1 font-medium">{r.TenHang}</td>
                <td className="border border-[#141414]/30 px-2 py-1 text-center">{r.DVT}</td>
                <td className="border border-[#141414]/30 bg-yellow-50 p-0">
                  <DecimalInput allowNegative hideZero={false} value={r.RWNoDK} disabled={!canEdit} placeholder="0"
                    onChange={(e) => onMonthlyChange(r.TenHang, 'rw_no_dk', e.target.value)}
                    onBlur={() => onMonthlySave(r.TenHang, { RWNoDK: r.RWNoDK })} className={inputCls} />
                </td>
                <td className={tdNum}>{fmtNumber(r.RW)}</td>
                <td className={tdNum}>{fmtNumber(r.RWSach)}</td>
                <td className={`border border-[#141414] bg-yellow-100 px-2 py-1 text-right font-bold ${r.RWNoCuoi < 0 ? 'text-red-600' : ''}`}>{fmtNumber(r.RWNoCuoi)}</td>
              </tr>
            ))}
            <tr className="bg-slate-100 font-bold">
              <td colSpan={3} className="border border-[#141414]/30 px-2 py-2 text-right">TỔNG CỘNG</td>
              <td className={tdNum}>{fmtNumber(totals.RWNoDK)}</td>
              <td className={tdNum}>{fmtNumber(totals.RW)}</td>
              <td className={tdNum}>{fmtNumber(totals.RWSach)}</td>
              <td className={tdNum}>{fmtNumber(totals.RWNoCuoi)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-[11px] text-slate-400">Nợ RW cuối kỳ = Nợ đầu kỳ RW + RW Dơ − RW Sạch. Rewash KHÔNG tính tiền và không ảnh hưởng số lượng tính tiền ở bảng trên (SL tính tiền = Sạch).</p>
    </div>
  );
}

// ====================================================================
// XEM NHANH BẢNG KÊ CẢ THÁNG (cửa sổ nổi) — có thể gõ sửa trực tiếp vào ô
// ====================================================================
// màu đánh dấu đối soát: App sai (đã sửa) = vàng, Nhà giặt sai = tím
const FLAG_BG = { app: 'bg-yellow-300', lg: 'bg-purple-300' };
const flagKey = (ten, d, f) => `${ten}|${Number(d)}|${f}`;

function QuickView({ thang, items, dailyRows, flags = {}, canEdit, onPickDay, onSaved, onClose }) {
  const [y, m] = thang.split('-').map(Number);
  const dim = daysInMonth(thang);
  const days = Array.from({ length: dim }, (_, i) => i + 1);
  const weekday = (d) => ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'][new Date(y, m - 1, d).getDay()];

  // edits: { 'TÊN|ngày|field': 'chuỗi đang gõ' }  (field: Do/Sach/RW/RWSach)  và  { 'TÊN|nodk|NoDK|RWNoDK': ... }
  const [edits, setEdits] = useState({});
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState(null);
  const dirty = Object.keys(edits).length;

  const dayMap = useMemo(() => {
    const mp = {};
    dailyRows.forEach((r) => {
      const d = Number(String(r.ngay).slice(8, 10));
      (mp[r.ten_hang] ||= {})[d] = { Do: Number(r.do_sl) || 0, Sach: Number(r.sach_sl) || 0, RW: Number(r.rw_sl) || 0, RWSach: Number(r.rw_sach_sl) || 0 };
    });
    return mp;
  }, [dailyRows]);

  const keyOf = (ten, d, f) => `${ten}|${d}|${f}`;
  const baseVal = (ten, d, f) => dayMap[ten]?.[d]?.[f] || 0;
  const getVal = (ten, d, f) => { const k = keyOf(ten, d, f); return k in edits ? edits[k] : baseVal(ten, d, f); };
  const numVal = (ten, d, f) => Number(getVal(ten, d, f)) || 0;
  const setEdit = (ten, d, f, v) => setEdits((p) => {
    const k = keyOf(ten, d, f);
    const next = { ...p };
    if (String(v) === String(baseVal(ten, d, f) || '') || (v === '' && !baseVal(ten, d, f))) delete next[k];
    else next[k] = v;
    return next;
  });

  const handleSave = async () => {
    setSaving(true);
    setMsg(null);
    try {
      // gom theo (ngày) -> mỗi loại linen bị sửa
      const perDay = {};
      const monthlyEdits = {};
      Object.entries(edits).forEach(([k, v]) => {
        const [ten, d, f] = k.split('|');
        if (d === 'nodk') { (monthlyEdits[ten] ||= {})[f] = v; return; }
        ((perDay[d] ||= {})[ten] ||= true);
      });
      for (const [d, tens] of Object.entries(perDay)) {
        const entries = Object.keys(tens).map((ten) => ({
          TenHang: ten, Do: getVal(ten, d, 'Do'), Sach: getVal(ten, d, 'Sach'), RW: getVal(ten, d, 'RW'), RWSach: getVal(ten, d, 'RWSach'),
        }));
        await saveLinenDay(thang, `${thang}-${pad2(Number(d))}`, entries);
      }
      for (const [ten, f] of Object.entries(monthlyEdits)) {
        await saveLinenMonthly(thang, ten, f);
      }
      await onSaved();
      setEdits({});
      setMsg({ type: 'ok', text: `Đã lưu ${dirty} ô thay đổi.` });
    } catch (err) {
      setMsg({ type: 'err', text: 'Lỗi khi lưu: ' + err.message });
    } finally {
      setSaving(false);
    }
  };

  const tryClose = () => {
    if (dirty > 0 && !window.confirm(`Còn ${dirty} ô đã sửa nhưng CHƯA LƯU. Đóng và bỏ các thay đổi này?`)) return;
    onClose();
  };
  const tryPick = (d) => {
    if (dirty > 0 && !window.confirm(`Còn ${dirty} ô đã sửa nhưng CHƯA LƯU. Chuyển ngày và bỏ các thay đổi này?`)) return;
    onPickDay(d);
  };

  const cell = (v) => (v ? fmtNumber(v) : '');
  const base = 'border border-[#141414]/30 px-1.5 py-0.5 text-right text-[11px]';
  const stickyName = 'sticky left-0 z-10 min-w-[120px] border border-[#141414]/30 bg-white px-2 py-0.5 text-left text-[11px] font-semibold';

  // ô nhập số (hoặc chỉ hiện số nếu không có quyền sửa)
  const renderInput = (g, rr, ten, d, f, tone, extra = '') => {
    const changed = `${ten}|${d}|${f}` in edits;
    const val = getVal(ten, d, f);
    const fl = flags[flagKey(ten, d, f)] || null;
    const flTitle = fl === 'app' ? 'App nhập sai — đã chỉnh lại' : fl === 'lg' ? 'Nhà giặt sai — giữ số App' : undefined;
    if (!canEdit) return <td title={flTitle} className={`${base} ${fl ? FLAG_BG[fl] : tone} ${extra}`}>{cell(Number(val) || 0)}</td>;
    return (
      <td title={flTitle} className={`border border-[#141414]/30 p-0 ${changed ? 'bg-yellow-200' : fl ? FLAG_BG[fl] : tone}`}>
        <DecimalInput data-g={g} data-r={rr} data-c={d} value={val} onChange={(e) => setEdit(ten, d, f, e.target.value)}
          className={`w-[34px] bg-transparent px-1 py-0.5 text-right text-[11px] focus:bg-yellow-200 focus:outline-none focus:ring-1 focus:ring-yellow-500 ${extra}`} />
      </td>
    );
  };

  const renderHead = (noLabel) => (
    <thead className="text-[10px] font-bold uppercase text-white">
      <tr>
        <th className="sticky left-0 z-20 border border-white/20 bg-slate-700 px-2 py-1 text-left" colSpan={2}>MẶT HÀNG</th>
        <th className="border border-white/20 bg-slate-700 px-1.5 py-1">{noLabel}</th>
        {days.map((d) => (
          <th key={d} className="min-w-[34px] cursor-pointer border border-white/20 bg-slate-700 px-1 py-1 hover:bg-amber-600" title={`Mở ngày ${d} để nhập ở form`} onClick={() => tryPick(`${thang}-${pad2(d)}`)}>
            <div className="font-normal opacity-80">{weekday(d)}</div>{d}
          </th>
        ))}
        <th className="border border-white/20 bg-slate-700 px-1.5 py-1">TỔNG</th>
        <th className="border border-white/20 bg-yellow-200 px-1.5 py-1 text-[#141414]">NỢ</th>
      </tr>
    </thead>
  );

  // kind: 'main' (Dơ/Sạch) hoặc 'rw' (Rewash Dơ/Sạch). Gọi như hàm (KHÔNG dùng như component) để ô nhập không mất con trỏ khi gõ.
  const renderBlock = (kind) => {
    const g = kind === 'main' ? 'qm' : 'qr';
    const fD = kind === 'main' ? 'Do' : 'RW';
    const fS = kind === 'main' ? 'Sach' : 'RWSach';
    const noField = kind === 'main' ? 'NoDK' : 'RWNoDK';
    return (
      <table className="border-collapse">
        {renderHead(kind === 'main' ? 'NỢ ĐK' : 'NỢ ĐK RW')}
        <tbody>
          {items.map((r, ii) => {
            const ten = r.TenHang;
            const tD = days.reduce((a, d) => a + numVal(ten, d, fD), 0);
            const tS = days.reduce((a, d) => a + numVal(ten, d, fS), 0);
            const nk = `${ten}|nodk|${noField}`;
            const noDK = nk in edits ? edits[nk] : (kind === 'main' ? r.NoDK : r.RWNoDK);
            const no = (Number(noDK) || 0) + tD - tS;
            return (
              <React.Fragment key={ten}>
                <tr>
                  <td rowSpan={2} className={stickyName}>{ten}</td>
                  <td className="border border-[#141414]/30 bg-red-50 px-1 text-center text-[10px] font-bold text-red-700">DƠ</td>
                  <td rowSpan={2} className={`border border-[#141414]/30 p-0 ${nk in edits ? 'bg-yellow-200' : 'bg-yellow-50'}`}>
                    {canEdit ? (
                      <DecimalInput data-g={g} data-r={ii * 2} data-c={0} allowNegative hideZero={false} value={noDK} onChange={(e) => setEdits((p) => ({ ...p, [nk]: e.target.value }))}
                        className="w-[44px] bg-transparent px-1 py-0.5 text-right text-[11px] font-semibold focus:bg-yellow-200 focus:outline-none focus:ring-1 focus:ring-yellow-500" />
                    ) : <span className="block px-1.5 text-right text-[11px] font-semibold">{fmtNumber(noDK)}</span>}
                  </td>
                  {days.map((d) => <React.Fragment key={d}>{renderInput(g, ii * 2, ten, d, fD, 'bg-red-50/40', 'font-medium text-red-600')}</React.Fragment>)}
                  <td className={`${base} font-semibold text-red-600`}>{fmtNumber(tD)}</td>
                  <td rowSpan={2} className={`${base} bg-yellow-100 font-bold ${no < 0 ? 'text-red-600' : ''}`}>{fmtNumber(no)}</td>
                </tr>
                <tr>
                  <td className="border border-[#141414]/30 bg-emerald-50 px-1 text-center text-[10px] font-bold text-emerald-700">SẠCH</td>
                  {days.map((d) => <React.Fragment key={d}>{renderInput(g, ii * 2 + 1, ten, d, fS, 'bg-emerald-50/40')}</React.Fragment>)}
                  <td className={`${base} font-semibold`}>{fmtNumber(tS)}</td>
                </tr>
              </React.Fragment>
            );
          })}
        </tbody>
      </table>
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-2" onClick={tryClose}>
      <div className="max-h-[94vh] w-full max-w-[98vw] overflow-auto rounded border border-[#141414] bg-white p-3 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="sticky left-0 mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-bold">XEM NHANH BẢNG KÊ GIẶT ỦI THÁNG {pad2(m)}/{y}</h2>
          <div className="flex flex-wrap items-center gap-2">
            {msg && <span className={`rounded-lg px-3 py-1 text-xs font-medium ${msg.type === 'ok' ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'}`}>{msg.text}</span>}
            {canEdit && (
              <button onClick={handleSave} disabled={saving || dirty === 0}
                className="flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-bold text-white shadow-md transition-all hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-40">
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />} Lưu thay đổi{dirty > 0 ? ` (${dirty} ô)` : ''}
              </button>
            )}
            <button onClick={tryClose} className="flex items-center gap-1 rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-bold hover:bg-[#E4E3E0]"><X className="h-3.5 w-3.5" /> Đóng</button>
          </div>
        </div>
        <p className="mb-2 text-[11px] text-slate-500">
          {canEdit ? 'Gõ trực tiếp vào ô để sửa/nhập (ô đã sửa có màu vàng), rồi bấm "Lưu thay đổi" — số tự đổ về đúng ngày và đúng loại linen. ' : ''}
          Dùng phím mũi tên (↑ ↓ ← →) hoặc Enter để chuyển ô, không cần bấm chuột. Bấm vào số ngày ở đầu cột để mở ngày đó ở form nhập. Ô trống = chưa có số liệu.
        </p>
        <p className="mb-2 flex flex-wrap items-center gap-3 text-[11px] text-slate-600">
          <span className="font-semibold">Chú thích đối soát:</span>
          <span className="flex items-center gap-1"><span className="inline-block h-3 w-5 rounded border border-slate-400 bg-yellow-300" /> App nhập sai (đã chỉnh lại)</span>
          <span className="flex items-center gap-1"><span className="inline-block h-3 w-5 rounded border border-slate-400 bg-purple-300" /> Nhà giặt sai (giữ số App)</span>
        </p>
        <div className="overflow-x-auto">{renderBlock('main')}</div>
        <h3 className="mb-1 mt-4 text-xs font-bold uppercase text-slate-600">Bảng Rewash (hàng giặt lại)</h3>
        <div className="overflow-x-auto">{renderBlock('rw')}</div>
      </div>
    </div>
  );
}

// ====================================================================
// TAB 2 — NHẬP LIỆU DAILY LAUNDRY
// ====================================================================
function DailyTab({ thang, catalog, dailyRows, summary, flags, canEdit, onSaved, onSavedAll }) {
  const [ngay, setNgay] = useState(() => defaultDay(thang));
  const [vals, setVals] = useState({});
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState(null);
  const [showView, setShowView] = useState(false);

  // đổi tháng làm việc -> đưa ngày về trong tháng đó
  useEffect(() => { setNgay(defaultDay(thang)); }, [thang]);

  // nạp số liệu đã lưu của ngày đang chọn
  useEffect(() => {
    const v = {};
    dailyRows.filter((r) => r.ngay === ngay).forEach((r) => { v[r.ten_hang] = { Do: r.do_sl, Sach: r.sach_sl, RW: r.rw_sl, RWSach: r.rw_sach_sl }; });
    setVals(v);
    setMsg(null);
  }, [ngay, dailyRows]);

  const inMonth = ngay.startsWith(thang);
  const enteredSet = useMemo(() => new Set(dailyRows.map((r) => r.ngay)), [dailyRows]);
  const dayEntered = enteredSet.has(ngay); // ngày đã có dữ liệu -> ô trống hiện số 0 rõ ràng
  const hiddenNames = useMemo(() => new Set(summary.filter(isHiddenRow).map((r) => r.TenHang)), [summary]);
  const shownCatalog = useMemo(() => catalog.filter((c) => !hiddenNames.has(c.TenHang)), [catalog, hiddenNames]);
  const noCuoiMap = useMemo(() => Object.fromEntries(summary.map((s) => [s.TenHang, s.NoCuoi])), [summary]);

  const setVal = (ten, field, value) => setVals((p) => ({ ...p, [ten]: { ...(p[ten] || {}), [field]: value } }));

  const dayTotals = useMemo(() => ({
    Do: catalog.reduce((a, c) => a + (Number(vals[c.TenHang]?.Do) || 0), 0),
    Sach: catalog.reduce((a, c) => a + (Number(vals[c.TenHang]?.Sach) || 0), 0),
    RW: catalog.reduce((a, c) => a + (Number(vals[c.TenHang]?.RW) || 0), 0),
    RWSach: catalog.reduce((a, c) => a + (Number(vals[c.TenHang]?.RWSach) || 0), 0),
  }), [catalog, vals]);
  const rwNoMap = useMemo(() => Object.fromEntries(summary.map((s) => [s.TenHang, s.RWNoCuoi])), [summary]);

  const handleSave = async () => {
    if (!inMonth) return;
    setSaving(true);
    setMsg(null);
    try {
      const existing = new Set(dailyRows.filter((r) => r.ngay === ngay).map((r) => r.ten_hang));
      const entries = catalog
        .filter((c) => existing.has(c.TenHang) || vals[c.TenHang]?.Do || vals[c.TenHang]?.Sach || vals[c.TenHang]?.RW || vals[c.TenHang]?.RWSach)
        .map((c) => ({ TenHang: c.TenHang, Do: vals[c.TenHang]?.Do, Sach: vals[c.TenHang]?.Sach, RW: vals[c.TenHang]?.RW, RWSach: vals[c.TenHang]?.RWSach }));
      if (entries.length === 0) {
        setMsg({ type: 'warn', text: 'Chưa nhập số liệu nào cho ngày này.' });
      } else {
        await saveLinenDay(thang, ngay, entries);
        await onSaved();
        setMsg({ type: 'ok', text: `Đã lưu số liệu ngày ${fmtDateVN(ngay)} (${entries.length} loại linen).` });
      }
    } catch (err) {
      setMsg({ type: 'err', text: 'Lỗi khi lưu: ' + err.message });
    } finally {
      setSaving(false);
    }
  };

  const inputCls = 'w-24 rounded border border-slate-300 bg-white px-2 py-1 text-right focus:bg-yellow-200 focus:outline-none focus:ring-2 focus:ring-yellow-500 disabled:cursor-not-allowed disabled:opacity-60';
  const [y, m] = thang.split('-').map(Number);

  // Nút lưu + thông báo đặt thêm ngay tại bảng Rewash (khỏi phải kéo lên đầu trang)
  const rwSaveBar = (
    <div className="flex flex-wrap items-center gap-3">
      <button onClick={handleSave} disabled={!canEdit || saving || !inMonth}
        className="flex items-center gap-2 rounded-lg bg-emerald-600 px-5 py-2 text-sm font-bold text-white shadow-md transition-all hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-40">
        {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Lưu số liệu ngày {fmtDateVN(ngay)}
      </button>
      {msg && (
        <span className={`rounded px-3 py-1.5 text-xs font-medium ${msg.type === 'ok' ? 'bg-emerald-50 text-emerald-700' : msg.type === 'warn' ? 'bg-amber-50 text-amber-700' : 'bg-red-50 text-red-700'}`}>{msg.text}</span>
      )}
    </div>
  );

  return (
    <div onKeyDown={gridKeyNav}>
      <SubBar views={[
        { id: 'DAY', label: 'Nhập theo ngày', active: !showView, onClick: () => setShowView(false) },
        { id: 'QUICK', label: 'Xem nhanh cả tháng', icon: <Eye className="h-3.5 w-3.5" />, active: showView, onClick: () => setShowView(true), title: 'Bảng cả tháng, sửa trực tiếp nhiều ngày' },
      ]} />
      {/* ---------- THANH CÔNG CỤ: chọn ngày + xem nhanh + lưu (gom trong 1 card) ---------- */}
      <div className="mb-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
          <div>
            <label className="mb-1 block text-xs font-semibold text-slate-600">Ngày phát sinh</label>
            <input type="date" value={ngay} min={`${thang}-01`} max={`${thang}-${pad2(daysInMonth(thang))}`} onChange={(e) => setNgay(e.target.value)}
              className="rounded-lg border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
          </div>
          <p className="pb-2 text-sm font-bold text-slate-800">Ngày {fmtDateVN(ngay)}</p>

          <div className="ml-auto flex flex-wrap items-center gap-3">
            <p className="text-xs text-slate-500">
              Tổng ngày: Dơ <strong className="text-slate-800">{fmtNumber(dayTotals.Do)}</strong> · Sạch <strong className="text-slate-800">{fmtNumber(dayTotals.Sach)}</strong> · RW Dơ <strong className="text-slate-800">{fmtNumber(dayTotals.RW)}</strong> · RW Sạch <strong className="text-slate-800">{fmtNumber(dayTotals.RWSach)}</strong>
            </p>
            <button onClick={handleSave} disabled={!canEdit || saving || !inMonth}
              className="flex items-center gap-2 rounded-lg bg-emerald-600 px-5 py-2 text-sm font-bold text-white shadow-md transition-all hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-40">
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Lưu số liệu ngày
            </button>
          </div>
        </div>

        {!inMonth && <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-700">Ngày đang chọn không thuộc tháng {pad2(m)}/{y}. Chọn ngày trong tháng làm việc để nhập.</p>}
        {msg && (
          <p className={`mt-3 rounded-lg px-3 py-2 text-xs font-medium ${msg.type === 'ok' ? 'bg-emerald-50 text-emerald-700' : msg.type === 'warn' ? 'bg-amber-50 text-amber-700' : 'bg-red-50 text-red-700'}`}>{msg.text}</p>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-xs font-medium text-slate-500">Chọn nhanh ngày:</span>
          {Array.from({ length: daysInMonth(thang) }, (_, i) => i + 1).map((d) => {
            const full = `${thang}-${pad2(d)}`;
            const selected = full === ngay;
            const entered = enteredSet.has(full);
            return (
              <button key={d} onClick={() => setNgay(full)} title={entered ? `Ngày ${d}: đã có số liệu` : `Ngày ${d}: chưa nhập`}
                className={`relative rounded-md px-2.5 py-1 text-xs font-medium transition-all ${selected ? 'bg-emerald-600 text-white shadow' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}>
                {pad2(d)}
                {entered && <span className={`absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full ${selected ? 'bg-white' : 'bg-emerald-500'}`} />}
              </button>
            );
          })}
        </div>
        <p className="mt-2 text-[11px] text-slate-400">Mẹo nhập nhanh: gõ số rồi nhấn <strong>Enter</strong> hoặc <strong>↓</strong> để xuống ô kế tiếp, <strong>→</strong> để sang ô bên phải (các phím mũi tên đều dùng được).</p>
        <p className="mt-2 flex items-center gap-1.5 text-[11px] text-slate-400">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" /> chấm xanh = ngày đã có số liệu
        </p>
      </div>

      <div className="max-h-[calc(100vh-340px)] overflow-auto rounded border border-[#141414] bg-white">
        <table className="w-full border-collapse text-sm">
          <thead className="text-xs font-bold uppercase tracking-wide text-white">
            <tr>
              <th className="sticky top-0 border border-white/20 bg-slate-700 px-2 py-2 text-left">STT</th>
              <th className="sticky top-0 border border-white/20 bg-slate-700 px-2 py-2 text-left">TÊN LOẠI LINEN</th>
              <th className="sticky top-0 border border-white/20 bg-slate-700 px-2 py-2 text-center">ĐVT</th>
              <th className="sticky top-0 border border-white/20 bg-red-700 px-2 py-2 text-right">DƠ — GIAO GIẶT</th>
              <th className="sticky top-0 border border-white/20 bg-emerald-700 px-2 py-2 text-right">SẠCH — NHẬN VỀ</th>
              <th className="sticky top-0 border border-white/20 bg-slate-700 px-2 py-2 text-right">NỢ HIỆN TẠI</th>
            </tr>
          </thead>
          <tbody>
            {shownCatalog.map((c, idx) => (
              <tr key={c.TenHang} className={idx % 2 === 0 ? 'bg-white' : 'bg-slate-50'}>
                <td className="border border-[#141414]/30 px-2 py-1 text-center">{idx + 1}</td>
                <td className="border border-[#141414]/30 px-2 py-1 font-medium">{c.TenHang}</td>
                <td className="border border-[#141414]/30 px-2 py-1 text-center">{c.DVT}</td>
                <td className="border border-[#141414]/30 bg-red-50 px-2 py-1 text-right">
                  <DecimalInput data-g="dm" data-r={idx} data-c={0} hideZero={!dayEntered} value={vals[c.TenHang]?.Do} onChange={(e) => setVal(c.TenHang, 'Do', e.target.value)} disabled={!canEdit || !inMonth} placeholder="0" className={inputCls} />
                </td>
                <td className="border border-[#141414]/30 bg-emerald-50 px-2 py-1 text-right">
                  <DecimalInput data-g="dm" data-r={idx} data-c={1} hideZero={!dayEntered} value={vals[c.TenHang]?.Sach} onChange={(e) => setVal(c.TenHang, 'Sach', e.target.value)} disabled={!canEdit || !inMonth} placeholder="0" className={inputCls} />
                </td>
                <td className={`border border-[#141414]/30 px-2 py-1 text-right font-semibold ${(noCuoiMap[c.TenHang] || 0) < 0 ? 'text-red-600' : ''}`}>{fmtNumber(noCuoiMap[c.TenHang])}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-[11px] text-slate-400">Nợ hiện tại = Nợ đầu kỳ + tổng Dơ − tổng Sạch của cả tháng (số đang nằm bên nhà giặt).</p>

      {/* ---------- BẢNG 2: REWASH DƠ / SẠCH ---------- */}
      <div className="mb-2 mt-5 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-bold uppercase tracking-wider text-slate-600">Bảng Rewash (hàng giặt lại) — Dơ / Sạch</h3>
        {rwSaveBar}
      </div>
      <div className="overflow-auto rounded border border-[#141414] bg-white">
        <table className="w-full border-collapse text-sm">
          <thead className="text-xs font-bold uppercase tracking-wide text-white">
            <tr>
              <th className="border border-white/20 bg-slate-700 px-2 py-2 text-left">STT</th>
              <th className="border border-white/20 bg-slate-700 px-2 py-2 text-left">TÊN LOẠI LINEN</th>
              <th className="border border-white/20 bg-slate-700 px-2 py-2 text-center">ĐVT</th>
              <th className="border border-white/20 bg-red-700 px-2 py-2 text-right">RW DƠ — GỬI GIẶT LẠI</th>
              <th className="border border-white/20 bg-emerald-700 px-2 py-2 text-right">RW SẠCH — NHẬN LẠI</th>
              <th className="border border-white/20 bg-slate-700 px-2 py-2 text-right">NỢ RW HIỆN TẠI</th>
            </tr>
          </thead>
          <tbody>
            {shownCatalog.map((c, idx) => (
              <tr key={c.TenHang} className={idx % 2 === 0 ? 'bg-white' : 'bg-slate-50'}>
                <td className="border border-[#141414]/30 px-2 py-1 text-center">{idx + 1}</td>
                <td className="border border-[#141414]/30 px-2 py-1 font-medium">{c.TenHang}</td>
                <td className="border border-[#141414]/30 px-2 py-1 text-center">{c.DVT}</td>
                <td className="border border-[#141414]/30 bg-red-50 px-2 py-1 text-right">
                  <DecimalInput data-g="dr" data-r={idx} data-c={0} hideZero={!dayEntered} value={vals[c.TenHang]?.RW} onChange={(e) => setVal(c.TenHang, 'RW', e.target.value)} disabled={!canEdit || !inMonth} placeholder="0" className={inputCls} />
                </td>
                <td className="border border-[#141414]/30 bg-emerald-50 px-2 py-1 text-right">
                  <DecimalInput data-g="dr" data-r={idx} data-c={1} hideZero={!dayEntered} value={vals[c.TenHang]?.RWSach} onChange={(e) => setVal(c.TenHang, 'RWSach', e.target.value)} disabled={!canEdit || !inMonth} placeholder="0" className={inputCls} />
                </td>
                <td className={`border border-[#141414]/30 px-2 py-1 text-right font-semibold ${(rwNoMap[c.TenHang] || 0) < 0 ? 'text-red-600' : ''}`}>{fmtNumber(rwNoMap[c.TenHang])}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-3">{rwSaveBar}</div>
      {showView && (
        <QuickView thang={thang} items={summary.filter((r) => !isHiddenRow(r))} dailyRows={dailyRows} flags={flags} canEdit={canEdit}
          onPickDay={(d) => { setNgay(d); setShowView(false); }} onSaved={onSavedAll} onClose={() => setShowView(false)} />
      )}
    </div>
  );
}

// ====================================================================
// TAB 3 — ĐỐI SOÁT VỚI NHÀ GIẶT  (bảng chính + bảng Rewash)
// ====================================================================
// kind 'main' = Dơ/Sạch ; kind 'rw' = Rewash Dơ/Sạch.  Trường 'A' = Giao (Dơ), 'B' = Nhận (Sạch).
const KINDS = {
  main: { label: 'BẢNG CHÍNH', a: 'do', b: 'sach', oa: 'rw', ob: 'rws', flA: 'Do', flB: 'Sach', nameA: 'Giao (Dơ)', nameB: 'Nhận (Sạch)', billing: true },
  rw: { label: 'REWASH', a: 'rw', b: 'rws', oa: 'do', ob: 'sach', flA: 'RW', flB: 'RWSach', nameA: 'Giao RW (Dơ)', nameB: 'Nhận RW (Sạch)', billing: false },
};
const linenFactor = (ten) => LINEN_FACTOR[normLinenName(ten)] || 1;

/** So sánh từng ngày của 1 loại linen: App (số đã nhập) với nhà giặt. Trả về mảng 1..dim */
function buildDays(ten, dim, appDays, lg, kind) {
  const K = KINDS[kind];
  const a = appDays[ten] || {};
  return Array.from({ length: dim }, (_, i) => {
    const d = i + 1;
    const appDo = Number(a[d]?.[K.a]) || 0;
    const appSach = Number(a[d]?.[K.b]) || 0;
    const lgDo = lg ? Number(lg.doDays[d]) || 0 : 0;
    const lgSach = lg ? Number(lg.sachDays[d]) || 0 : 0;
    return { d, appDo, appSach, lgDo, lgSach, dDo: appDo - lgDo, dSach: appSach - lgSach, oDo: Number(a[d]?.[K.oa]) || 0, oSach: Number(a[d]?.[K.ob]) || 0 };
  });
}

function reconcile(kind, summary, records, dailyRows, dim) {
  const main = kind === 'main';
  const app = {};
  summary.forEach((s) => { app[normLinenName(s.TenHang)] = { ten: s.TenHang, do: main ? s.TongDo : s.RW, sach: main ? s.TongSach : s.RWSach, s }; });
  const appDays = {};
  dailyRows.forEach((r) => {
    const d = Number(String(r.ngay).slice(8, 10));
    (appDays[r.ten_hang] ||= {})[d] = { do: Number(r.do_sl) || 0, sach: Number(r.sach_sl) || 0, rw: Number(r.rw_sl) || 0, rws: Number(r.rw_sach_sl) || 0 };
  });
  const laundry = {};
  records.forEach((r) => {
    const k = normLinenName(r.TenHang);
    const t = (laundry[k] ||= { ten: r.TenHang, do: 0, sach: 0, doDays: {}, sachDays: {}, hasDays: false, noDK: 0, sl: null, gia: null });
    t.do += Number(r.Do) || 0;
    t.sach += Number(r.Sach) || 0;
    t.noDK += Number(r.NoDK) || 0;
    if (r.SlTinh !== null && r.SlTinh !== undefined) t.sl = (t.sl || 0) + Number(r.SlTinh);
    if (r.DonGia !== null && r.DonGia !== undefined) t.gia = Number(r.DonGia);
    if (r.hasDays) t.hasDays = true;
    Object.entries(r.DoDays || {}).forEach(([d, v]) => { t.doDays[d] = (t.doDays[d] || 0) + v; });
    Object.entries(r.SachDays || {}).forEach(([d, v]) => { t.sachDays[d] = (t.sachDays[d] || 0) + v; });
  });
  const keys = [...summary.map((s) => normLinenName(s.TenHang)), ...Object.keys(laundry).filter((k) => !app[k])];
  return keys.map((k, i) => {
    const a = app[k] || { ten: laundry[k].ten, do: 0, sach: 0, missingInApp: true };
    const l = laundry[k] || { do: 0, sach: 0, doDays: {}, sachDays: {}, hasDays: false, noDK: 0, sl: null, gia: null, missing: true };
    const dDo = a.do - l.do;
    const dSach = a.sach - l.sach;
    const hasDays = !!l.hasDays;
    const days = buildDays(a.ten, dim, appDays, hasDays ? l : null, kind);
    const dayDiff = hasDays ? days.filter((x) => x.dDo !== 0 || x.dSach !== 0).length : 0;
    const parts = [];
    if (dDo !== 0) parts.push(`Giao: App ${dDo > 0 ? 'thừa' : 'thiếu'} ${Math.abs(dDo)}`);
    if (dSach !== 0) parts.push(`Nhận: App ${dSach > 0 ? 'thừa' : 'thiếu'} ${Math.abs(dSach)}`);
    return {
      kind, key: k, stt: i + 1, ten: a.ten, appDo: a.do, lgDo: l.do, dDo, appSach: a.sach, lgSach: l.sach, dSach,
      ok: dDo === 0 && dSach === 0, text: parts.join(' · '),
      hasDays, days, dayDiff, // dayDiff = số ngày có lệch
      lgMissing: !!l.missing, lgNoDK: l.noDK, lgSl: l.sl, lgGia: l.gia, appS: a.s || null,
      appNoDK: a.s ? (main ? a.s.NoDK : a.s.RWNoDK) : 0,
      note: a.missingInApp ? 'Không có trong danh mục App' : l.missing ? 'Nhà giặt không có dòng này' : '',
    };
  });
}

/** Áp các số ngày nhà giặt đã sửa vào 1 dòng (record) của nhà giặt. dayEdits: { [ngày]: { A?: số, B?: số } } */
function applyLgEdits(rec, ten, dayEdits, billing) {
  const r = { ...rec, TenHang: rec.TenHang || ten, DoDays: { ...(rec.DoDays || {}) }, SachDays: { ...(rec.SachDays || {}) }, hasDays: true };
  Object.entries(dayEdits).forEach(([d, e]) => {
    if ('A' in e) {
      const nv = Number(e.A) || 0;
      r.Do = (Number(r.Do) || 0) + nv - (Number(r.DoDays[d]) || 0);
      if (nv === 0) delete r.DoDays[d]; else r.DoDays[d] = nv;
    }
    if ('B' in e) {
      const nv = Number(e.B) || 0;
      const delta = nv - (Number(r.SachDays[d]) || 0);
      r.Sach = (Number(r.Sach) || 0) + delta;
      if (billing && r.SlTinh !== null && r.SlTinh !== undefined) r.SlTinh = Number(r.SlTinh) + delta * linenFactor(r.TenHang);
      if (nv === 0) delete r.SachDays[d]; else r.SachDays[d] = nv;
    }
  });
  return r;
}
const emptyRec = (ten) => ({ TenHang: ten, NoDK: 0, Do: 0, Sach: 0, DoDays: {}, SachDays: {}, hasDays: true, SlTinh: null, DonGia: null, ThanhTien: null });

// ====================================================================
// CỬA SỔ CHI TIẾT: ngày nào lệch; sửa được CẢ số App lẫn số Nhà giặt; chọn bên nào sai
// ====================================================================
function DayDetailModal({ row, kind, lgRecord, fileName, thang, flags = {}, canEdit, onClose, onSaved }) {
  const K = KINDS[kind];
  const [y, m] = thang.split('-').map(Number);
  const [onlyDiff, setOnlyDiff] = useState(row.hasDays);
  // { [ngày]: { A, B } } — chỉ ghi nhớ ô đã sửa
  const [appEdits, setAppEdits] = useState({});
  const [lgEdits, setLgEdits] = useState({});
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState(null);
  const dirty = new Set([...Object.keys(appEdits), ...Object.keys(lgEdits)]).size;
  const weekday = (d) => ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'][new Date(y, m - 1, d).getDay()];
  const num = (v) => Number(v) || 0;

  const view = row.days.map((x) => {
    const ea = appEdits[x.d] || {};
    const el = lgEdits[x.d] || {};
    const appDo = 'A' in ea ? num(ea.A) : x.appDo;
    const appSach = 'B' in ea ? num(ea.B) : x.appSach;
    const lgDo = 'A' in el ? num(el.A) : x.lgDo;
    const lgSach = 'B' in el ? num(el.B) : x.lgSach;
    return { ...x, curDo: appDo, curSach: appSach, curLgDo: lgDo, curLgSach: lgSach, curDDo: appDo - lgDo, curDSach: appSach - lgSach, baseDiff: x.dDo !== 0 || x.dSach !== 0, flDo: flags[flagKey(row.ten, x.d, K.flA)], flSach: flags[flagKey(row.ten, x.d, K.flB)] };
  });
  const shown = onlyDiff ? view.filter((x) => x.baseDiff || x.flDo || x.flSach || x.d in appEdits || x.d in lgEdits) : view;
  const totals = view.reduce((t, x) => ({ appDo: t.appDo + x.curDo, appSach: t.appSach + x.curSach, lgDo: t.lgDo + x.curLgDo, lgSach: t.lgSach + x.curLgSach }), { appDo: 0, appSach: 0, lgDo: 0, lgSach: 0 });

  const setApp = (d, f, v) => setAppEdits((p) => ({ ...p, [d]: { ...(p[d] || {}), [f]: v } }));
  const setLg = (d, f, v) => setLgEdits((p) => ({ ...p, [d]: { ...(p[d] || {}), [f]: v } }));
  // "App sai": lấy số nhà giặt đưa sang App
  const appWrong = (x) => {
    setLgEdits((p) => { const n = { ...p }; delete n[x.d]; return n; });
    setAppEdits((p) => ({ ...p, [x.d]: { A: x.curLgDo, B: x.curLgSach } }));
  };
  // "Nhà giặt sai": lấy số App đưa sang bên nhà giặt
  const laundryWrong = (x) => {
    setAppEdits((p) => { const n = { ...p }; delete n[x.d]; return n; });
    setLgEdits((p) => ({ ...p, [x.d]: { A: x.curDo, B: x.curSach } }));
  };
  const appWrongAll = () => {
    setLgEdits({});
    setAppEdits((p) => { const n = { ...p }; view.filter((x) => x.baseDiff).forEach((x) => { n[x.d] = { A: x.curLgDo, B: x.curLgSach }; }); return n; });
  };

  const clearFlag = async (x) => {
    try {
      const ngay = `${thang}-${pad2(x.d)}`;
      await saveLinenFlags(thang, [K.flA, K.flB].map((field) => ({ ngay, TenHang: row.ten, field, nguon: null })));
      await onSaved();
    } catch (err) {
      setMsg({ type: 'err', text: 'Lỗi: ' + err.message });
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setMsg(null);
    try {
      // 1) số App
      for (const [d, e] of Object.entries(appEdits)) {
        const x = row.days[Number(d) - 1];
        const A = 'A' in e ? e.A : x.appDo;
        const B = 'B' in e ? e.B : x.appSach;
        await saveLinenDay(thang, `${thang}-${pad2(Number(d))}`, [kind === 'main'
          ? { TenHang: row.ten, Do: A, Sach: B, RW: x.oDo, RWSach: x.oSach }
          : { TenHang: row.ten, Do: x.oDo, Sach: x.oSach, RW: A, RWSach: B }]);
      }
      // 2) số nhà giặt
      if (Object.keys(lgEdits).length) {
        const rec = applyLgEdits(lgRecord || emptyRec(row.ten), row.ten, lgEdits, K.billing);
        await saveLaundryRecords(thang, kind, fileName, [rec]);
      }
      // 3) đánh dấu bên sai: sửa số App => App sai (vàng); sửa số nhà giặt => Nhà giặt sai (tím)
      const flagItems = [];
      const days = new Set([...Object.keys(appEdits), ...Object.keys(lgEdits)]);
      days.forEach((d) => {
        const x = row.days[Number(d) - 1];
        const ngay = `${thang}-${pad2(Number(d))}`;
        [['A', K.flA, x.appDo, x.lgDo], ['B', K.flB, x.appSach, x.lgSach]].forEach(([f, field, a0, l0]) => {
          const ea = appEdits[d];
          const el = lgEdits[d];
          const aCh = ea && f in ea && num(ea[f]) !== a0;
          const lCh = el && f in el && num(el[f]) !== l0;
          if (aCh) flagItems.push({ ngay, TenHang: row.ten, field, nguon: 'app' });
          else if (lCh) flagItems.push({ ngay, TenHang: row.ten, field, nguon: 'lg' });
        });
      });
      if (flagItems.length) await saveLinenFlags(thang, flagItems);
      await onSaved();
      setAppEdits({});
      setLgEdits({});
      setMsg({ type: 'ok', text: `Đã lưu ${dirty} ngày. Bảng đối soát đã cập nhật.` });
    } catch (err) {
      setMsg({ type: 'err', text: 'Lỗi khi lưu: ' + err.message });
    } finally {
      setSaving(false);
    }
  };

  const tryClose = () => {
    if (dirty > 0 && !window.confirm(`Còn ${dirty} ngày đã sửa nhưng CHƯA LƯU. Đóng và bỏ các thay đổi này?`)) return;
    onClose();
  };

  const td = 'border border-slate-200 px-2 py-1';
  const diffCls = (v) => (v === 0 ? 'text-slate-400' : v > 0 ? 'font-bold text-red-600' : 'font-bold text-blue-600');
  const fmtDiff = (v) => `${v > 0 ? '+' : ''}${fmtNumber(v)}`;
  const inCls = 'w-full bg-transparent px-2 py-1 text-right focus:bg-yellow-200 focus:outline-none focus:ring-1 focus:ring-yellow-500';
  const cellBg = (ea, el, f, fl, x) => (ea && f in ea ? 'bg-yellow-300' : el && f in el ? 'bg-purple-300' : fl ? FLAG_BG[fl] : '');

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={tryClose}>
      <div className="flex max-h-[90vh] w-[1020px] max-w-full flex-col rounded-lg bg-white p-5 shadow-xl" onClick={(e) => e.stopPropagation()} onKeyDown={gridKeyNav}>
        <div className="mb-3 flex items-center justify-between border-b border-slate-200 pb-3">
          <h3 className="flex items-center gap-2 text-base font-bold text-[#141414]">
            <AlertTriangle className={`h-5 w-5 ${row.ok && row.dayDiff === 0 ? 'text-emerald-600' : 'text-red-600'}`} />
            Chi tiết đối soát{kind === 'rw' ? ' REWASH' : ''}: {row.ten} — tháng {pad2(m)}/{y}
          </h3>
          <button onClick={tryClose}><X className="h-5 w-5 text-slate-400" /></button>
        </div>

        {!row.hasDays && (
          <p className="mb-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-700">
            File nhà giặt này không có số theo từng ngày (có thể là file PDF), nên chỉ so được tổng cả tháng — bạn sửa số tổng nhà giặt ngay trong bảng đối soát bên ngoài. Cột "Nhà giặt" từng ngày để trống.
          </p>
        )}

        <div className="mb-3 flex flex-wrap items-center gap-3 text-xs">
          <span className="rounded-lg bg-slate-100 px-3 py-1.5">Tổng {K.nameA}: App <strong>{fmtNumber(totals.appDo)}</strong> · Nhà giặt <strong>{fmtNumber(totals.lgDo)}</strong> · <span className={diffCls(totals.appDo - totals.lgDo)}>{fmtDiff(totals.appDo - totals.lgDo)}</span></span>
          <span className="rounded-lg bg-slate-100 px-3 py-1.5">Tổng {K.nameB}: App <strong>{fmtNumber(totals.appSach)}</strong> · Nhà giặt <strong>{fmtNumber(totals.lgSach)}</strong> · <span className={diffCls(totals.appSach - totals.lgSach)}>{fmtDiff(totals.appSach - totals.lgSach)}</span></span>
          {row.hasDays && (
            <label className="flex cursor-pointer items-center gap-1">
              <input type="checkbox" checked={onlyDiff} onChange={(e) => setOnlyDiff(e.target.checked)} /> Chỉ hiện ngày lệch ({row.dayDiff})
            </label>
          )}
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {msg && <span className={`rounded-lg px-3 py-1 font-medium ${msg.type === 'ok' ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'}`}>{msg.text}</span>}
            {canEdit && row.hasDays && (
              <button onClick={appWrongAll} className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 font-medium text-sky-700 hover:bg-sky-100">
                App sai hết: lấy số nhà giặt cho mọi ngày lệch
              </button>
            )}
            {canEdit && (
              <button onClick={handleSave} disabled={saving || dirty === 0}
                className="flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-1.5 font-bold text-white shadow-md hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-40">
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />} Lưu điều chỉnh{dirty > 0 ? ` (${dirty} ngày)` : ''}
              </button>
            )}
          </div>
        </div>

        <p className="mb-2 flex flex-wrap items-center gap-3 text-[11px] text-slate-600">
          <span className="font-semibold">Chú thích:</span>
          <span className="flex items-center gap-1"><span className="inline-block h-3 w-5 rounded border border-slate-400 bg-yellow-200" /> Ô đang lệch (App ≠ Nhà giặt): ô App, ô Nhà giặt và ô Lệch cùng tô vàng</span>
          <span className="flex items-center gap-1"><span className="inline-block h-3 w-5 rounded border border-slate-400 bg-yellow-300" /> App sai (đã sửa)</span>
          <span className="flex items-center gap-1"><span className="inline-block h-3 w-5 rounded border border-slate-400 bg-purple-300" /> Nhà giặt sai (đã sửa)</span>
        </p>
        <div className="flex-1 overflow-y-auto rounded border border-slate-200">
          {shown.length === 0 ? (
            <p className="py-8 text-center text-sm text-slate-400">Không có ngày nào lệch 🎉</p>
          ) : (
            <table className="w-full border-collapse text-xs">
              <thead className="sticky top-0 z-10 text-[11px] font-bold uppercase text-white">
                <tr>
                  <th className="border border-white/20 bg-slate-700 px-2 py-1.5 text-left">Ngày</th>
                  <th className="border border-white/20 bg-red-700 px-2 py-1.5 text-right">{K.nameA} App</th>
                  <th className="border border-white/20 bg-red-700 px-2 py-1.5 text-right">Nhà giặt</th>
                  <th className="border border-white/20 bg-red-700 px-2 py-1.5 text-right">Lệch</th>
                  <th className="border border-white/20 bg-emerald-700 px-2 py-1.5 text-right">{K.nameB} App</th>
                  <th className="border border-white/20 bg-emerald-700 px-2 py-1.5 text-right">Nhà giặt</th>
                  <th className="border border-white/20 bg-emerald-700 px-2 py-1.5 text-right">Lệch</th>
                  <th className="border border-white/20 bg-slate-700 px-2 py-1.5 text-left">Trạng thái</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((x, idx) => {
                  const ok = x.curDDo === 0 && x.curDSach === 0;
                  const ea = appEdits[x.d];
                  const el = lgEdits[x.d];
                  const changedApp = !!ea;
                  const changedLg = !!el;
                  const flLg = x.flDo === 'lg' || x.flSach === 'lg';
                  const hasFlag = x.flDo || x.flSach;
                  const bgDo = cellBg(ea, el, 'A', x.flDo, x);
                  const bgSach = cellBg(ea, el, 'B', x.flSach, x);
                  const dfA = x.curDDo !== 0 ? 'bg-yellow-200' : ''; // ô đang lệch -> tô vàng
                  const dfB = x.curDSach !== 0 ? 'bg-yellow-200' : '';
                  return (
                    <tr key={x.d} className={changedApp ? 'bg-yellow-50' : changedLg || (!ok && flLg) ? 'bg-purple-50' : 'bg-white'}>
                      <td className={`${td} whitespace-nowrap font-semibold`}>{pad2(x.d)}/{pad2(m)} <span className="font-normal text-slate-400">{weekday(x.d)}</span></td>
                      <td className={`${td} p-0 ${ea && 'A' in ea ? 'bg-yellow-300' : dfA}`}>
                        {canEdit ? <DecimalInput hideZero={false} data-g="dd" data-r={idx} data-c={0} value={x.curDo} onChange={(e) => setApp(x.d, 'A', e.target.value)} className={inCls} />
                          : <span className="block px-2 text-right">{fmtNumber(x.curDo)}</span>}
                      </td>
                      <td className={`${td} p-0 ${el && 'A' in el ? 'bg-purple-300' : dfA}`}>
                        {!row.hasDays ? <span className="block px-2 text-right">—</span>
                          : canEdit ? <DecimalInput hideZero={false} data-g="dd" data-r={idx} data-c={1} value={x.curLgDo} onChange={(e) => setLg(x.d, 'A', e.target.value)} className={inCls} />
                            : <span className="block px-2 text-right">{fmtNumber(x.curLgDo)}</span>}
                      </td>
                      <td className={`${td} text-right ${dfA || (bgDo && !(ea && 'A' in ea) && !(el && 'A' in el) ? bgDo : '')} ${diffCls(x.curDDo)}`}>{row.hasDays ? fmtDiff(x.curDDo) : '—'}</td>
                      <td className={`${td} p-0 ${ea && 'B' in ea ? 'bg-yellow-300' : dfB}`}>
                        {canEdit ? <DecimalInput hideZero={false} data-g="dd" data-r={idx} data-c={2} value={x.curSach} onChange={(e) => setApp(x.d, 'B', e.target.value)} className={inCls} />
                          : <span className="block px-2 text-right">{fmtNumber(x.curSach)}</span>}
                      </td>
                      <td className={`${td} p-0 ${el && 'B' in el ? 'bg-purple-300' : dfB}`}>
                        {!row.hasDays ? <span className="block px-2 text-right">—</span>
                          : canEdit ? <DecimalInput hideZero={false} data-g="dd" data-r={idx} data-c={3} value={x.curLgSach} onChange={(e) => setLg(x.d, 'B', e.target.value)} className={inCls} />
                            : <span className="block px-2 text-right">{fmtNumber(x.curLgSach)}</span>}
                      </td>
                      <td className={`${td} text-right ${dfB || (bgSach && !(ea && 'B' in ea) && !(el && 'B' in el) ? bgSach : '')} ${diffCls(x.curDSach)}`}>{row.hasDays ? fmtDiff(x.curDSach) : '—'}</td>
                      <td className={`${td} text-[11px]`}>
                        {!row.hasDays ? '' : (
                          <span className="flex items-center justify-between gap-2">
                            <span>{changedApp && changedLg ? '🟡🟣 Đã sửa cả 2 bên, chưa lưu' : changedApp ? '🟡 App sai — đã sửa, chưa lưu' : changedLg ? '🟣 Nhà giặt sai — đã sửa, chưa lưu' : hasFlag && (ok || flLg) ? (flLg ? '🟣 Nhà giặt sai' : '🟡 App sai — đã chỉnh') : ok ? '🟢 Khớp' : '🔴 Lệch — chọn bên sai:'}</span>
                            <span className="flex items-center gap-1">
                              {canEdit && !ok && !changedApp && !changedLg && <button onClick={() => appWrong(x)} title="App sai: lấy số nhà giặt đưa sang App (ô nền vàng)" className="whitespace-nowrap rounded border border-yellow-400 bg-yellow-50 px-1.5 py-0.5 text-[10px] font-medium text-yellow-800 hover:bg-yellow-100">App sai</button>}
                              {canEdit && !ok && !changedApp && !changedLg && <button onClick={() => laundryWrong(x)} title="Nhà giặt sai: lấy số App đưa sang bên nhà giặt (ô nền tím)" className="whitespace-nowrap rounded border border-purple-400 bg-purple-50 px-1.5 py-0.5 text-[10px] font-medium text-purple-800 hover:bg-purple-100">Nhà giặt sai</button>}
                              {canEdit && (changedApp || changedLg) && <button onClick={() => { setAppEdits((p) => { const n = { ...p }; delete n[x.d]; return n; }); setLgEdits((p) => { const n = { ...p }; delete n[x.d]; return n; }); }} title="Huỷ sửa ngày này" className="rounded border border-slate-300 bg-white px-1.5 py-0.5 text-[10px] text-slate-500 hover:bg-slate-100">Huỷ</button>}
                              {canEdit && hasFlag && !changedApp && !changedLg && <button onClick={() => clearFlag(x)} title="Bỏ đánh dấu màu" className="rounded border border-slate-300 bg-white px-1.5 py-0.5 text-[10px] text-slate-500 hover:bg-slate-100">✕</button>}
                            </span>
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
        <p className="mt-2 text-[11px] text-slate-400">Chênh lệch = App − Nhà giặt (dương: App ghi nhiều hơn; âm: App ghi ít hơn). Bấm "App sai" hoặc "Nhà giặt sai" để tự đưa số bên đúng sang bên sai, hoặc gõ thẳng vào bất kỳ ô nào ở cả 2 bên (🟡 sửa số App, 🟣 sửa số nhà giặt), dùng ↑ ↓ ← → hoặc Enter để chuyển ô, rồi bấm "Lưu điều chỉnh". Số nhà giặt sau khi sửa được lưu lại, không mất khi tải lại trang.</p>
      </div>
    </div>
  );
}

// ====================================================================
// XEM NHANH ĐỐI SOÁT (giống Xem nhanh ở Nhập liệu daily + có giá tiền như file báo cáo)
// ====================================================================
function ReconQuickView({ thang, data, rowsMain, rowsRw, canEdit, onSaveRecords, onClose }) {
  const [y, m] = thang.split('-').map(Number);
  const dim = daysInMonth(thang);
  const days = Array.from({ length: dim }, (_, i) => i + 1);
  const weekday = (d) => ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'][new Date(y, m - 1, d).getDay()];
  const [src, setSrc] = useState('lg'); // 'lg' = số Nhà giặt (sửa được) | 'app' = số App (chỉ xem)
  const [edits, setEdits] = useState({}); // key: `${kind}|${ten}|${d}|${A/B}` hoặc `${kind}|${ten}|nodk|sl|gia`
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState(null);
  const dirty = Object.keys(edits).length;
  const num = (v) => Number(v) || 0;
  const editable = canEdit && src === 'lg';

  const baseDay = (row, d, f) => { const x = row.days[d - 1]; return src === 'lg' ? (f === 'A' ? x.lgDo : x.lgSach) : (f === 'A' ? x.appDo : x.appSach); };
  const dayVal = (row, d, f) => { const k = `${row.kind}|${row.ten}|${d}|${f}`; return src === 'lg' && k in edits ? edits[k] : baseDay(row, d, f); };
  const setDay = (row, d, f, v) => setEdits((p) => {
    const k = `${row.kind}|${row.ten}|${d}|${f}`;
    const n = { ...p };
    if (num(v) === num(row.days[d - 1][f === 'A' ? 'lgDo' : 'lgSach']) && v !== '') delete n[k]; else n[k] = v;
    return n;
  });
  const sideVal = (row, field, base) => { const k = `${row.kind}|${row.ten}|${field}`; return k in edits ? edits[k] : base; };
  const setSide = (row, field, v) => setEdits((p) => ({ ...p, [`${row.kind}|${row.ten}|${field}`]: v }));

  const calc = (row) => {
    let tA; let tB;
    if (src === 'lg') {
      tA = row.lgDo; tB = row.lgSach;
      days.forEach((d) => {
        const ka = `${row.kind}|${row.ten}|${d}|A`; const kb = `${row.kind}|${row.ten}|${d}|B`;
        if (ka in edits) tA += num(edits[ka]) - row.days[d - 1].lgDo;
        if (kb in edits) tB += num(edits[kb]) - row.days[d - 1].lgSach;
      });
    } else { tA = row.appDo; tB = row.appSach; }
    const noDK = src === 'lg' ? num(sideVal(row, 'nodk', row.lgNoDK)) : num(row.appNoDK);
    const fac = linenFactor(row.ten);
    const appGia = row.appS ? num(row.appS.DonGia) : 0;
    let sl; let gia;
    if (src === 'lg') {
      const slBase = row.lgSl !== null && row.lgSl !== undefined ? row.lgSl + (tB - row.lgSach) * fac : tB * fac;
      sl = num(sideVal(row, 'sl', slBase));
      gia = num(sideVal(row, 'gia', row.lgGia ?? appGia));
    } else { sl = row.appS ? num(row.appS.SlTinhTien) : 0; gia = appGia; }
    // tiền của App để so sánh
    const appTien = row.appS ? num(row.appS.ThanhTien) : 0;
    return { tA, tB, noDK, no: noDK + tA - tB, sl, gia, tien: sl * gia, appTien };
  };

  const handleSave = async () => {
    setSaving(true);
    setMsg(null);
    try {
      for (const kind of ['main', 'rw']) {
        const rows = kind === 'main' ? rowsMain : rowsRw;
        const recs = [];
        rows.forEach((row) => {
          const prefix = `${kind}|${row.ten}|`;
          const mine = Object.entries(edits).filter(([k]) => k.startsWith(prefix));
          if (!mine.length) return;
          const dayEdits = {};
          const side = {};
          mine.forEach(([k, v]) => {
            const parts = k.slice(prefix.length);
            if (parts === 'nodk' || parts === 'sl' || parts === 'gia') side[parts] = v;
            else { const [d, f] = parts.split('|'); (dayEdits[d] ||= {})[f] = v; }
          });
          const rec0 = (data[kind] || []).find((r) => normLinenName(r.TenHang) === row.key) || emptyRec(row.ten);
          let rec = applyLgEdits(rec0, row.ten, dayEdits, KINDS[kind].billing);
          if ('nodk' in side) rec.NoDK = num(side.nodk);
          if ('sl' in side) rec.SlTinh = side.sl === '' ? null : num(side.sl);
          if ('gia' in side) rec.DonGia = side.gia === '' ? null : num(side.gia);
          rec = { ...rec, ThanhTien: rec.SlTinh !== null && rec.SlTinh !== undefined && rec.DonGia !== null && rec.DonGia !== undefined ? rec.SlTinh * rec.DonGia : rec.ThanhTien };
          recs.push(rec);
        });
        if (recs.length) await onSaveRecords(kind, recs);
      }
      setEdits({});
      setMsg({ type: 'ok', text: 'Đã lưu số liệu nhà giặt.' });
    } catch (err) {
      setMsg({ type: 'err', text: 'Lỗi khi lưu: ' + err.message });
    } finally {
      setSaving(false);
    }
  };

  const tryClose = () => {
    if (dirty > 0 && !window.confirm(`Còn ${dirty} ô đã sửa nhưng CHƯA LƯU. Đóng và bỏ các thay đổi này?`)) return;
    onClose();
  };

  const base = 'border border-[#141414]/30 px-1.5 py-0.5 text-right text-[11px]';
  const stickyName = 'sticky left-0 z-10 min-w-[120px] border border-[#141414]/30 bg-white px-2 py-0.5 text-left text-[11px] font-semibold';
  const cell = (v) => (v ? fmtNumber(v) : '');
  const inCls = 'bg-transparent px-1 py-0.5 text-right text-[11px] focus:bg-yellow-200 focus:outline-none focus:ring-1 focus:ring-yellow-500';

  const renderBlock = (kind, rows) => {
    const K = KINDS[kind];
    const g = kind === 'main' ? 'rqm' : 'rqr';
    const showMoney = K.billing;
    const calcs = rows.map(calc);
    const sumTien = calcs.reduce((a, c) => a + c.tien, 0);
    const sumAppTien = calcs.reduce((a, c) => a + c.appTien, 0);
    const vat = Math.round(sumTien * VAT_RATE);
    const vatApp = Math.round(sumAppTien * VAT_RATE);
    return (
      <table className="border-collapse">
        <thead className="text-[10px] font-bold uppercase text-white">
          <tr>
            <th className="sticky left-0 z-20 border border-white/20 bg-slate-700 px-2 py-1 text-left" colSpan={2}>MẶT HÀNG</th>
            <th className="border border-white/20 bg-slate-700 px-1.5 py-1">NỢ ĐK</th>
            {days.map((d) => (
              <th key={d} className="min-w-[34px] border border-white/20 bg-slate-700 px-1 py-1"><div className="font-normal opacity-80">{weekday(d)}</div>{d}</th>
            ))}
            <th className="border border-white/20 bg-slate-700 px-1.5 py-1">TỔNG</th>
            <th className="border border-white/20 bg-yellow-200 px-1.5 py-1 text-[#141414]">NỢ</th>
            {showMoney && <>
              <th className="border border-white/20 bg-sky-700 px-1.5 py-1">TỔNG GIẶT</th>
              <th className="border border-white/20 bg-sky-700 px-1.5 py-1">ĐƠN GIÁ</th>
              <th className="border border-white/20 bg-sky-700 px-1.5 py-1">THÀNH TIỀN</th>
              <th className="border border-white/20 bg-slate-600 px-1.5 py-1">TIỀN APP</th>
              <th className="border border-white/20 bg-slate-600 px-1.5 py-1">LỆCH TIỀN</th>
            </>}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, ii) => {
            const c = calcs[ii];
            const diffRow = !row.ok || row.dayDiff > 0;
            const dayCell = (rr, f, tone, extra) => (d) => {
              const k = `${kind}|${row.ten}|${d}|${f}`;
              const val = dayVal(row, d, f);
              const x = row.days[d - 1];
              const differs = row.hasDays && (f === 'A' ? x.dDo : x.dSach) !== 0;
              const bg = k in edits && src === 'lg' ? 'bg-yellow-200' : differs ? 'bg-red-200' : tone;
              if (!editable || !row.hasDays) return <td key={d} className={`${base} ${bg} ${extra}`}>{cell(num(val))}</td>;
              return (
                <td key={d} className={`border border-[#141414]/30 p-0 ${bg}`}>
                  <DecimalInput data-g={g} data-r={rr} data-c={d} value={val} onChange={(e) => setDay(row, d, f, e.target.value)} className={`w-[34px] ${inCls} ${extra}`} />
                </td>
              );
            };
            return (
              <React.Fragment key={row.ten + ii}>
                <tr>
                  <td rowSpan={2} className={`${stickyName} ${diffRow ? 'text-red-700' : ''}`} title={row.note}>{row.ten}</td>
                  <td className="border border-[#141414]/30 bg-red-50 px-1 text-center text-[10px] font-bold text-red-700">DƠ</td>
                  <td rowSpan={2} className={`border border-[#141414]/30 p-0 ${`${kind}|${row.ten}|nodk` in edits ? 'bg-yellow-200' : 'bg-yellow-50'}`}>
                    {editable ? <DecimalInput allowNegative hideZero={false} data-g={g} data-r={ii * 2} data-c={0} value={sideVal(row, 'nodk', row.lgNoDK)} onChange={(e) => setSide(row, 'nodk', e.target.value)} className={`w-[44px] font-semibold ${inCls}`} />
                      : <span className="block px-1.5 text-right text-[11px] font-semibold">{fmtNumber(c.noDK)}</span>}
                  </td>
                  {days.map(dayCell(ii * 2, 'A', 'bg-red-50/40', 'font-medium text-red-600'))}
                  <td className={`${base} font-semibold text-red-600`}>{fmtNumber(c.tA)}</td>
                  <td rowSpan={2} className={`${base} bg-yellow-100 font-bold ${c.no < 0 ? 'text-red-600' : ''}`}>{fmtNumber(c.no)}</td>
                  {showMoney && <>
                    <td rowSpan={2} className={`border border-[#141414]/30 p-0 ${`${kind}|${row.ten}|sl` in edits ? 'bg-yellow-200' : ''}`}>
                      {editable ? <DecimalInput hideZero={false} value={c.sl} onChange={(e) => setSide(row, 'sl', e.target.value)} className={`w-[64px] ${inCls}`} /> : <span className="block px-1.5 text-right text-[11px]">{fmtNumber(c.sl)}</span>}
                    </td>
                    <td rowSpan={2} className={`border border-[#141414]/30 p-0 ${`${kind}|${row.ten}|gia` in edits ? 'bg-yellow-200' : ''}`}>
                      {editable ? <DecimalInput hideZero={false} value={c.gia} onChange={(e) => setSide(row, 'gia', e.target.value)} className={`w-[64px] ${inCls}`} /> : <span className="block px-1.5 text-right text-[11px]">{fmtNumber(c.gia)}</span>}
                    </td>
                    <td rowSpan={2} className={`${base} font-semibold`}>{fmtNumber(c.tien)}</td>
                    <td rowSpan={2} className={`${base} text-slate-500`}>{fmtNumber(c.appTien)}</td>
                    <td rowSpan={2} className={`${base} font-bold ${c.appTien - c.tien !== 0 ? 'text-red-600' : 'text-slate-400'}`}>{c.appTien - c.tien > 0 ? '+' : ''}{fmtNumber(c.appTien - c.tien)}</td>
                  </>}
                </tr>
                <tr>
                  <td className="border border-[#141414]/30 bg-emerald-50 px-1 text-center text-[10px] font-bold text-emerald-700">SẠCH</td>
                  {days.map(dayCell(ii * 2 + 1, 'B', 'bg-emerald-50/40', ''))}
                  <td className={`${base} font-semibold`}>{fmtNumber(c.tB)}</td>
                </tr>
              </React.Fragment>
            );
          })}
          {showMoney && (
            <>
              <tr className="font-bold">
                <td colSpan={3 + dim + 5} className="border border-[#141414]/30 bg-slate-100 px-2 py-1 text-right text-[11px]">TỔNG CỘNG (CHƯA VAT)</td>
                <td className={`${base} bg-slate-100`}>{fmtNumber(sumTien)}</td>
                <td className={`${base} bg-slate-100 text-slate-500`}>{fmtNumber(sumAppTien)}</td>
                <td className={`${base} bg-slate-100 ${sumAppTien - sumTien !== 0 ? 'text-red-600' : ''}`}>{sumAppTien - sumTien > 0 ? '+' : ''}{fmtNumber(sumAppTien - sumTien)}</td>
              </tr>
              <tr>
                <td colSpan={3 + dim + 5} className="border border-[#141414]/30 px-2 py-1 text-right text-[11px]">VAT {VAT_RATE * 100}%</td>
                <td className={base}>{fmtNumber(vat)}</td><td className={`${base} text-slate-500`}>{fmtNumber(vatApp)}</td><td className={base}>{fmtNumber(vatApp - vat)}</td>
              </tr>
              <tr className="font-bold">
                <td colSpan={3 + dim + 5} className="border border-[#141414]/30 bg-yellow-100 px-2 py-1 text-right text-[11px]">TỔNG THANH TOÁN</td>
                <td className={`${base} bg-yellow-100`}>{fmtNumber(sumTien + vat)}</td><td className={`${base} bg-yellow-100 text-slate-500`}>{fmtNumber(sumAppTien + vatApp)}</td><td className={`${base} bg-yellow-100`}>{fmtNumber(sumAppTien + vatApp - sumTien - vat)}</td>
              </tr>
            </>
          )}
        </tbody>
      </table>
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-2" onClick={tryClose}>
      <div className="max-h-[94vh] w-full max-w-[98vw] overflow-auto rounded border border-[#141414] bg-white p-3 shadow-2xl" onClick={(e) => e.stopPropagation()} onKeyDown={gridKeyNav}>
        <div className="sticky left-0 mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-bold">XEM NHANH ĐỐI SOÁT NHÀ GIẶT THÁNG {pad2(m)}/{y}</h2>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex overflow-hidden rounded-lg border border-slate-300 text-xs font-bold">
              <button onClick={() => setSrc('lg')} className={`px-3 py-1.5 ${src === 'lg' ? 'bg-purple-600 text-white' : 'bg-white hover:bg-slate-100'}`}>Số NHÀ GIẶT</button>
              <button onClick={() => setSrc('app')} className={`px-3 py-1.5 ${src === 'app' ? 'bg-yellow-400 text-[#141414]' : 'bg-white hover:bg-slate-100'}`}>Số APP</button>
            </div>
            {msg && <span className={`rounded-lg px-3 py-1 text-xs font-medium ${msg.type === 'ok' ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'}`}>{msg.text}</span>}
            {canEdit && (
              <button onClick={handleSave} disabled={saving || dirty === 0}
                className="flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-bold text-white shadow-md hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-40">
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />} Lưu thay đổi{dirty > 0 ? ` (${dirty} ô)` : ''}
              </button>
            )}
            <button onClick={tryClose} className="flex items-center gap-1 rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-bold hover:bg-[#E4E3E0]"><X className="h-3.5 w-3.5" /> Đóng</button>
          </div>
        </div>
        <p className="mb-2 text-[11px] text-slate-500">
          {src === 'lg' ? (canEdit ? 'Đang xem số NHÀ GIẶT — gõ trực tiếp vào ô để sửa (ô đã sửa nền vàng), rồi bấm "Lưu thay đổi". Dùng ↑ ↓ ← → hoặc Enter để chuyển ô. ' : 'Đang xem số NHÀ GIẶT. ') : 'Đang xem số APP (chỉ xem — muốn sửa số App hãy vào Nhập liệu hoặc bấm vào Trạng thái ở bảng đối soát). '}
          Ô nền đỏ nhạt = ngày App và Nhà giặt lệch nhau. Cột TIỀN APP / LỆCH TIỀN so tiền theo App với tiền theo {src === 'lg' ? 'số nhà giặt' : 'số App'}.
        </p>
        <div className="overflow-x-auto">{renderBlock('main', rowsMain)}</div>
        <h3 className="mb-1 mt-4 text-xs font-bold uppercase text-slate-600">Bảng Rewash (hàng giặt lại — không tính tiền)</h3>
        {rowsRw.length === 0 || !data.rw?.length
          ? <p className="text-xs text-slate-500">File nhà giặt không có bảng Rewash.</p>
          : <div className="overflow-x-auto">{renderBlock('rw', rowsRw)}</div>}
      </div>
    </div>
  );
}

function ReconTab({ thang, catalog, summary, dailyRows, flags, canEdit, onSaved }) {
  const [data, setData] = useState(null); // { fileName, main: [...], rw: [...] }
  const [loading, setLoading] = useState(true);
  const [experimental, setExperimental] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState(null);
  const [onlyDiff, setOnlyDiff] = useState(false);
  const [kind, setKind] = useState('main');
  const [detail, setDetail] = useState(null); // { kind, ten }
  const [quick, setQuick] = useState(false);
  const dim = daysInMonth(thang);

  const reloadUpload = useCallback(async () => {
    const d = await getLaundryUpload(thang);
    setData(d);
    return d;
  }, [thang]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setData(null);
    getLaundryUpload(thang).then((d) => { if (alive) { setData(d); setLoading(false); } }).catch(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [thang]);

  const rowsMain = useMemo(() => (data ? reconcile('main', summary, data.main, dailyRows, dim) : []), [summary, data, dailyRows, dim]);
  const rowsRw = useMemo(() => (data ? reconcile('rw', summary, data.rw, dailyRows, dim) : []), [summary, data, dailyRows, dim]);
  const rows = kind === 'main' ? rowsMain : rowsRw;
  const hasRw = !!data && data.rw.length > 0;
  const diffMain = rowsMain.filter((r) => !r.ok).length;
  const diffRw = hasRw ? rowsRw.filter((r) => !r.ok).length : 0;
  const diffCount = kind === 'main' ? diffMain : diffRw;
  const shown = onlyDiff ? rows.filter((r) => !r.ok) : rows;
  const detailRow = detail ? (detail.kind === 'main' ? rowsMain : rowsRw).find((r) => r.ten === detail.ten) : null;
  const fileName = data?.fileName || '';

  const handleUpload = async (file) => {
    if (!file) return;
    if (data && !window.confirm('Tháng này đã có số liệu nhà giặt được lưu (kể cả những chỗ bạn đã sửa). Upload file mới sẽ THAY THẾ toàn bộ. Tiếp tục?')) return;
    setUploading(true);
    setError(null);
    try {
      const res = await parseLaundryFile(file, catalog.map((c) => c.TenHang));
      if (res.records.length === 0) {
        setError('Không đọc được dữ liệu nào từ file này. Kiểm tra lại đúng file "Bảng kê chi tiết giặt ủi" của nhà giặt (Excel) hoặc báo mình để chỉnh theo mẫu file.');
      } else {
        await replaceLaundryUpload(thang, file.name, res.records, res.rwRecords || []);
        await reloadUpload();
        setExperimental(res.experimental);
        setKind('main');
      }
    } catch (err) {
      setError('Lỗi đọc/lưu file: ' + err.message + (/linen_laundry_upload|relation|does not exist/i.test(err.message) ? ' — Bạn cần chạy file SQL supabase_linen_laundry_upload.sql trước.' : ''));
    } finally {
      setUploading(false);
    }
  };

  const saveRecs = async (k, recs) => {
    await saveLaundryRecords(thang, k, fileName, recs);
    await reloadUpload();
  };

  // sửa tổng nhà giặt trực tiếp (chỉ cho dòng KHÔNG có số theo ngày, VD file PDF)
  const setLgTotal = (r, field, v) => setData((p) => {
    if (!p) return p;
    const list = [...p[r.kind]];
    let i = list.findIndex((x) => normLinenName(x.TenHang) === r.key);
    if (i < 0) { list.push({ ...emptyRec(r.ten), hasDays: false }); i = list.length - 1; }
    list[i] = { ...list[i], [field]: v === '' ? 0 : Number(v) || 0 };
    return { ...p, [r.kind]: list };
  });
  const saveLgTotal = async (r) => {
    const rec = data[r.kind].find((x) => normLinenName(x.TenHang) === r.key);
    if (!rec) return;
    try { await saveLaundryRecords(thang, r.kind, fileName, [rec]); } catch (err) { setError('Lỗi lưu: ' + err.message); }
  };

  const handleExport = () => {
    const [y, m] = thang.split('-').map(Number);
    const wb = XLSX.utils.book_new();
    [['main', rowsMain, 'DOI_SOAT_LINEN', 'NGAY_LECH', ''], ['rw', rowsRw, 'DOI_SOAT_REWASH', 'NGAY_LECH_REWASH', ' REWASH']].forEach(([k, list, sheetName, daySheet, tag]) => {
      if (!list.length || (k === 'rw' && !hasRw)) return;
      const f = onlyDiff ? list.filter((r) => !r.ok) : list;
      const body = f.map((r) => [r.stt, r.ten, r.appDo, r.lgDo, r.dDo, r.appSach, r.lgSach, r.dSach, r.ok ? 'Khớp số lượng' : `Lệch — ${r.text}`]);
      const { ws } = buildStandardSheet({
        title: `BÁO CÁO ĐỐI SOÁT LINEN${tag} VỚI NHÀ GIẶT THÁNG ${pad2(m)}/${y}`,
        subtitles: [`File nhà giặt: ${fileName}`],
        headers: ['STT', 'TÊN LOẠI LINEN', 'GIAO (DƠ) SL APP HK', 'GIAO (DƠ) SL NHÀ GIẶT', 'GIAO CHÊNH LỆCH', 'NHẬN (SẠCH) SL APP HK', 'NHẬN (SẠCH) SL NHÀ GIẶT', 'NHẬN CHÊNH LỆCH', 'TRẠNG THÁI'],
        colTypes: ['center', 'text', 'num', 'num', 'num', 'num', 'num', 'num', 'text'],
        rows: body,
      });
      XLSX.utils.book_append_sheet(wb, ws, sheetName);
      const dayRows = [];
      list.filter((r) => r.hasDays).forEach((r) => {
        r.days.filter((x) => x.dDo !== 0 || x.dSach !== 0).forEach((x) => {
          dayRows.push([r.ten, `${pad2(x.d)}/${pad2(m)}/${y}`, x.appDo, x.lgDo, x.dDo, x.appSach, x.lgSach, x.dSach,
            [x.dDo !== 0 && `Giao: App ${x.dDo > 0 ? 'thừa' : 'thiếu'} ${Math.abs(x.dDo)}`, x.dSach !== 0 && `Nhận: App ${x.dSach > 0 ? 'thừa' : 'thiếu'} ${Math.abs(x.dSach)}`].filter(Boolean).join(' · ')]);
        });
      });
      if (dayRows.length > 0) {
        const { ws: ws2 } = buildStandardSheet({
          title: `CHI TIẾT CÁC NGÀY LỆCH LINEN${tag} THÁNG ${pad2(m)}/${y}`,
          subtitles: [`File nhà giặt: ${fileName}`],
          headers: ['TÊN LOẠI LINEN', 'NGÀY', 'GIAO (DƠ) APP HK', 'GIAO (DƠ) NHÀ GIẶT', 'GIAO CHÊNH LỆCH', 'NHẬN (SẠCH) APP HK', 'NHẬN (SẠCH) NHÀ GIẶT', 'NHẬN CHÊNH LỆCH', 'GHI CHÚ'],
          colTypes: ['text', 'center', 'num', 'num', 'num', 'num', 'num', 'num', 'text'],
          rows: dayRows,
        });
        XLSX.utils.book_append_sheet(wb, ws2, daySheet);
      }
    });
    XLSX.writeFile(wb, `Doi_Soat_Linen_${thang}.xlsx`);
  };

  const td = 'border border-[#141414]/30 px-2 py-1 text-right';
  const lgCell = (r, field, val, base) => (canEdit && !r.hasDays ? (
    <DecimalInput hideZero={false} value={val} onChange={(e) => setLgTotal(r, field, e.target.value)} onBlur={() => saveLgTotal(r)}
      className="w-[70px] bg-yellow-50 px-1 text-right focus:bg-yellow-200 focus:outline-none focus:ring-1 focus:ring-yellow-500" />
  ) : fmtNumber(base));

  return (
    <div>
      <SubBar
        views={[
          { id: 'main', label: 'Bảng chính', active: kind === 'main', disabled: !data, onClick: () => setKind('main'), badge: data ? (diffMain > 0 ? { text: `lệch ${diffMain}`, tone: 'red' } : { text: 'khớp', tone: 'green' }) : null },
          { id: 'rw', label: 'Rewash', active: kind === 'rw', disabled: !data || !hasRw, onClick: () => setKind('rw'), title: data && !hasRw ? 'File nhà giặt không có bảng Rewash' : '', badge: data && hasRw ? (diffRw > 0 ? { text: `lệch ${diffRw}`, tone: 'red' } : { text: 'khớp', tone: 'green' }) : null },
          { id: 'quick', label: 'Xem nhanh (có giá tiền)', icon: <Eye className="h-3.5 w-3.5" />, active: quick, disabled: !data, onClick: () => setQuick(true) },
        ]}
        actions={<>
          {data && (
            <label className="flex cursor-pointer items-center gap-1 text-xs">
              <input type="checkbox" checked={onlyDiff} onChange={(e) => setOnlyDiff(e.target.checked)} /> Chỉ hiện dòng lệch
            </label>
          )}
          {data && (
            <button onClick={handleExport} className="flex items-center gap-1 rounded bg-[#141414] px-3 py-1.5 text-xs font-bold text-white hover:bg-slate-800">
              <Download className="h-3.5 w-3.5" /> Xuất Excel đối soát
            </button>
          )}
          <label className="flex cursor-pointer items-center gap-1 rounded border border-blue-400 bg-blue-50 px-3 py-1.5 text-xs font-bold text-blue-700 hover:bg-blue-100">
            {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FileUp className="h-3.5 w-3.5" />}
            {data ? 'Upload file nhà giặt khác' : 'Upload file nhà giặt (PDF/Excel)'}
            <input type="file" accept=".xlsx,.xls,.csv,application/pdf" className="hidden"
              onChange={(e) => { handleUpload(e.target.files?.[0]); e.target.value = ''; }} />
          </label>
        </>} />

      {error && (
        <div className="mb-3 flex items-center justify-between rounded border border-red-500 bg-red-50 px-3 py-2 text-sm text-red-700">
          <span>{error}</span><button onClick={() => setError(null)}><X className="h-4 w-4" /></button>
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-12 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" /> Đang tải số liệu nhà giặt đã lưu...</div>
      ) : !data ? (
        <div className="rounded border border-dashed border-slate-400 bg-white py-12 text-center text-sm text-slate-500">
          Upload file "Bảng kê chi tiết giặt ủi" của nhà giặt để so sánh với số liệu đã nhập trên App tháng {thang}. Số liệu sẽ được lưu lại, tải lại trang không mất.
        </div>
      ) : (
        <>
          <div className="mb-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className={`rounded-xl border p-3 shadow ${diffCount === 0 ? 'border-emerald-300 bg-emerald-50' : 'border-red-300 bg-red-50'}`}>
              <p className="text-xs font-mono uppercase text-slate-500">Kết quả đối soát — {KINDS[kind].label}</p>
              {diffCount === 0 ? (
                <p className="mt-1 flex items-center gap-2 text-xl font-bold text-emerald-600"><CheckCircle2 className="h-5 w-5" /> Khớp 100%</p>
              ) : (
                <p className="mt-1 flex items-center gap-2 text-xl font-bold text-red-600"><AlertTriangle className="h-5 w-5" /> Lệch {diffCount} / {rows.length} loại linen</p>
              )}
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-3 shadow">
              <p className="text-xs font-mono uppercase text-slate-500">File đang so sánh (đã lưu)</p>
              <p className="mt-1 truncate text-sm font-semibold">{fileName}</p>
              {experimental && <p className="text-[11px] text-amber-600">Đọc PDF ở mức thử nghiệm — vui lòng kiểm tra lại cột "SL Nhà Giặt".</p>}
            </div>
          </div>

          <h3 className="mb-1 text-xs font-bold uppercase tracking-wider text-slate-600">Bảng Đối Soát Chênh Lệch Linen — {KINDS[kind].label}</h3>
          <div className="max-h-[calc(100vh-380px)] overflow-auto rounded border border-[#141414] bg-white">
            <table className="w-full border-collapse text-xs">
              <thead className="text-xs font-bold uppercase text-white">
                <tr>
                  <th rowSpan={2} className="sticky top-0 border border-white/20 bg-slate-700 px-2 py-2">STT</th>
                  <th rowSpan={2} className="sticky top-0 border border-white/20 bg-slate-700 px-2 py-2 text-left">TÊN LOẠI LINEN</th>
                  <th colSpan={3} className="sticky top-0 border border-white/20 bg-red-700 px-2 py-1 text-center">GIAO GIẶT (DƠ)</th>
                  <th colSpan={3} className="sticky top-0 border border-white/20 bg-emerald-700 px-2 py-1 text-center">NHẬN VỀ (SẠCH)</th>
                  <th rowSpan={2} className="sticky top-0 border border-white/20 bg-slate-700 px-2 py-2 text-left">TRẠNG THÁI</th>
                </tr>
                <tr>
                  {['SL APP HK', 'SL NHÀ GIẶT', 'CHÊNH LỆCH', 'SL APP HK', 'SL NHÀ GIẶT', 'CHÊNH LỆCH'].map((h, i) => (
                    <th key={h + i} className={`sticky top-7 border border-white/20 px-2 py-1 text-right ${i < 3 ? 'bg-red-600' : 'bg-emerald-600'}`}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <tr key={r.ten + r.stt} className={r.ok ? 'bg-white' : 'bg-red-50'}>
                    <td className="border border-[#141414]/30 px-2 py-1 text-center">{r.stt}</td>
                    <td className="border border-[#141414]/30 px-2 py-1 font-medium">{r.ten}{r.note && <span className="ml-1 text-[10px] text-amber-600">({r.note})</span>}</td>
                    <td className={td}>{fmtNumber(r.appDo)}</td>
                    <td className={`${td} ${canEdit && !r.hasDays ? 'p-0' : ''}`}>{lgCell(r, 'Do', r.lgDo, r.lgDo)}</td>
                    <td className={`${td} font-bold ${r.dDo !== 0 ? 'text-red-600' : ''}`}>{r.dDo > 0 ? '+' : ''}{fmtNumber(r.dDo)}</td>
                    <td className={td}>{fmtNumber(r.appSach)}</td>
                    <td className={`${td} ${canEdit && !r.hasDays ? 'p-0' : ''}`}>{lgCell(r, 'Sach', r.lgSach, r.lgSach)}</td>
                    <td className={`${td} font-bold ${r.dSach !== 0 ? 'text-red-600' : ''}`}>{r.dSach > 0 ? '+' : ''}{fmtNumber(r.dSach)}</td>
                    <td className="cursor-pointer border border-[#141414]/30 px-2 py-1 hover:bg-amber-100" onClick={() => setDetail({ kind, ten: r.ten })} title="Bấm để xem ngày nào lệch, chọn App sai / Nhà giặt sai và chỉnh số">
                      {r.ok
                        ? (r.dayDiff > 0
                          ? <span className="font-semibold text-amber-700">🟡 Khớp tổng, lệch {r.dayDiff} ngày</span>
                          : <span className="font-semibold text-emerald-700">🟢 Khớp số lượng</span>)
                        : <span className="font-semibold text-red-600">🔴 {r.text}{r.dayDiff > 0 ? ` (${r.dayDiff} ngày lệch)` : ''}</span>}
                      <span className="ml-2 text-[10px] font-normal text-sky-600 underline">Xem ngày / chọn bên sai</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-[11px] text-slate-400">Chênh lệch = SL App HK − SL Nhà Giặt. Dương: App ghi nhiều hơn nhà giặt (thừa); Âm: App ghi ít hơn (thiếu). Bấm vào ô Trạng thái của từng loại để xem ngày nào lệch, chọn "App sai" / "Nhà giặt sai" và chỉnh số cả hai bên. Số nhà giặt đã upload và đã sửa được lưu lại.{canEdit ? ' Với file không có số theo ngày, gõ thẳng vào cột SL Nhà Giặt để sửa.' : ''}</p>
          {detailRow && <DayDetailModal key={detail.kind + detail.ten} row={detailRow} kind={detail.kind} fileName={fileName}
            lgRecord={(data[detail.kind] || []).find((x) => normLinenName(x.TenHang) === detailRow.key) || null}
            thang={thang} flags={flags} canEdit={canEdit}
            onSaved={async () => { await reloadUpload(); await onSaved(); }} onClose={() => setDetail(null)} />}
          {quick && <ReconQuickView thang={thang} data={data} rowsMain={rowsMain} rowsRw={rowsRw} canEdit={canEdit} onSaveRecords={saveRecs} onClose={() => setQuick(false)} />}
        </>
      )}
    </div>
  );
}

// ====================================================================
// MODULE CHÍNH
// ====================================================================
export default function LaundryModule() {
  const { selectedMonth, canEdit } = useStore();
  const thang = selectedMonth;

  const [tab, setTab] = useState('SUMMARY');
  const [catalog, setCatalog] = useState([]);
  const [monthly, setMonthly] = useState([]);
  const [daily, setDaily] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [savingKey, setSavingKey] = useState(null);
  const [flagRows, setFlagRows] = useState([]);
  const flags = useMemo(() => {
    const mp = {};
    flagRows.forEach((r) => { mp[flagKey(r.ten_hang, Number(String(r.ngay).slice(8, 10)), r.field)] = r.nguon; });
    return mp;
  }, [flagRows]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [c, m, d, fl] = await Promise.all([getLinenCatalog(), getLinenMonthly(thang), getLinenDaily(thang), getLinenFlags(thang)]);
      setCatalog(c);
      setFlagRows(fl);
      setMonthly(m);
      setDaily(d);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [thang]);

  useEffect(() => { load(); }, [load]);

  const summary = useMemo(() => computeLinenSummary(catalog, monthly, daily), [catalog, monthly, daily]);

  // ---- sửa số liệu tháng (Nợ ĐK, RW, Hư hỏng, SL tính tiền) ----
  const handleMonthlyChange = (tenHang, col, value) => {
    setMonthly((prev) => {
      const exists = prev.some((r) => r.ten_hang === tenHang);
      const next = exists ? prev : [...prev, { thang, ten_hang: tenHang }];
      return next.map((r) => (r.ten_hang === tenHang ? { ...r, [col]: value } : r));
    });
  };
  const handleMonthlySave = async (tenHang, fields) => {
    setSavingKey(tenHang);
    try {
      await saveLinenMonthly(thang, tenHang, fields);
    } catch (err) {
      setError('Lỗi khi lưu: ' + err.message);
    } finally {
      setSavingKey(null);
    }
  };

  // ---- sửa đơn giá (lưu ở danh mục, dùng chung các tháng) ----
  const handlePriceChange = (tenHang, value) => {
    setCatalog((prev) => prev.map((c) => (c.TenHang === tenHang ? { ...c, DonGia: value } : c)));
  };
  const handlePriceSave = async (tenHang) => {
    const item = catalog.find((c) => c.TenHang === tenHang);
    if (!item) return;
    setSavingKey(tenHang);
    try {
      await saveLinenCatalogItem(item);
    } catch (err) {
      setError('Lỗi khi lưu đơn giá: ' + err.message);
    } finally {
      setSavingKey(null);
    }
  };

  const reloadDaily = async () => setDaily(await getLinenDaily(thang));
  // tải lại nhẹ (không hiện vòng xoay) cả số liệu tháng + ngày — dùng sau khi lưu từ cửa sổ Xem nhanh
  const reloadAll = async () => {
    const [mo, d, fl] = await Promise.all([getLinenMonthly(thang), getLinenDaily(thang), getLinenFlags(thang)]);
    setMonthly(mo);
    setDaily(d);
    setFlagRows(fl);
  };

  return (
    <div>
      <style>{`@media print { @page { size: A4 landscape; margin: 10mm; } }`}</style>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded bg-[#141414] text-white"><Shirt className="h-5 w-5" /></div>
          <div>
            <h1 className="text-lg font-bold text-[#141414]">QUẢN LÝ HÀNG LINEN (LAUNDRY)</h1>
            <p className="text-xs text-slate-500">Theo dõi giao – nhận giặt ủi, nợ hàng bên nhà giặt, thành tiền và đối soát bảng kê</p>
          </div>
        </div>
        <button onClick={load} className="flex items-center gap-1 rounded border border-[#141414] bg-white px-3 py-1.5 text-xs font-bold hover:bg-[#E4E3E0]">
          <RefreshCw className="h-3.5 w-3.5" /> Tải lại
        </button>
      </div>

      <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-3 print:hidden">
        {TABS.map((t) => {
          const on = tab === t.id;
          return (
            <button key={t.id} onClick={() => setTab(t.id)}
              className={`relative flex items-center gap-3 rounded-xl border-2 px-4 py-3 text-left shadow-sm transition-all ${on ? 'border-[#141414] bg-[#141414] text-white shadow-md' : 'border-slate-300 bg-white text-[#141414] hover:border-[#141414] hover:shadow'}`}>
              <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${on ? 'bg-white/15' : 'bg-slate-100'}`}><t.Icon className="h-5 w-5" /></span>
              <span className="min-w-0">
                <span className="block text-sm font-bold">{t.label}</span>
                <span className={`block truncate text-[11px] ${on ? 'text-white/70' : 'text-slate-500'}`}>{t.desc}</span>
              </span>
              {on && <span className="absolute -bottom-[9px] left-1/2 h-4 w-4 -translate-x-1/2 rotate-45 border-b-2 border-r-2 border-[#141414] bg-[#141414]" />}
            </button>
          );
        })}
      </div>

      {error && (
        <div className="mb-3 flex items-center justify-between rounded border border-red-500 bg-red-50 px-3 py-2 text-sm text-red-700">
          <span>{error}</span><button onClick={() => setError(null)}><X className="h-4 w-4" /></button>
        </div>
      )}

      {loading ? (
        <div className="py-12 text-center text-slate-400"><Loader2 className="mx-auto h-6 w-6 animate-spin" /> Đang tải...</div>
      ) : tab === 'SUMMARY' ? (
        <SummaryTab thang={thang} summary={summary} dailyRows={daily} canEdit={canEdit} savingKey={savingKey}
          onMonthlyChange={handleMonthlyChange} onMonthlySave={handleMonthlySave}
          onPriceChange={handlePriceChange} onPriceSave={handlePriceSave} />
      ) : tab === 'DAILY' ? (
        <DailyTab thang={thang} catalog={catalog} dailyRows={daily} summary={summary} flags={flags} canEdit={canEdit} onSaved={reloadDaily} onSavedAll={reloadAll} />
      ) : (
        <ReconTab thang={thang} catalog={catalog} summary={summary} dailyRows={daily} flags={flags} canEdit={canEdit} onSaved={reloadAll} />
      )}
    </div>
  );
}
