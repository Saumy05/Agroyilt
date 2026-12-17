import React, { useState, useEffect } from 'react';
import { FiX, FiDownload } from 'react-icons/fi';
import toast from 'react-hot-toast';
import { adminTransactionService } from '../../../../services/adminTransactionService';
import { exportToCSV, formatDateIndian } from '../../../../utils/csvExport';

const money = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const PAGE = 200;

const Sheet = ({ card, params, onClose }) => {
  const [data, setData] = useState(null);
  const [shown, setShown] = useState(PAGE);

  useEffect(() => {
    let active = true;
    adminTransactionService.getCardSheet(card, params)
      .then(res => { if (active) setData(res.data); })
      .catch(() => { if (active) { toast.error('Could not load the sheet'); onClose(); } });
    return () => { active = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const download = () => exportToCSV(
    [...data.rows, { detail: 'TOTAL', amount: data.total }],
    data.title.replace(/[^a-z0-9]+/gi, '_'),
    [
      { key: 'date', label: 'Date', type: 'date' },
      { key: 'name', label: 'Name' },
      { key: 'phone', label: 'Phone' },
      { key: 'party', label: 'Role' },
      { key: 'kind', label: 'Type' },
      { key: 'detail', label: 'Details' },
      { key: 'booking', label: 'Booking No' },
      { key: 'method', label: 'Method' },
      { key: 'amount', label: 'Amount' }
    ]
  );

  return (
    <div className="fixed inset-0 z-[100000] bg-slate-900/60 flex items-center justify-center p-3" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={data?.title || 'Calculation sheet'} className="bg-white rounded-2xl w-full max-w-5xl max-h-[90vh] flex flex-col shadow-2xl" onClick={e => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3 p-4 border-b border-gray-100">
          <div>
            <h3 className="font-black text-gray-900">{data ? `${data.title}: ${money(data.total)}` : 'Loading…'}</h3>
            {data && <p className="text-xs text-gray-500 mt-0.5">{data.formula} · {data.count} rows</p>}
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {data?.rows.length > 0 && (
              <button type="button" onClick={download} className="flex items-center gap-1.5 text-xs font-bold text-blue-600 hover:text-blue-800">
                <FiDownload size={14} /> Download CSV
              </button>
            )}
            <button type="button" aria-label="Close" onClick={onClose} className="p-1.5 rounded-full text-gray-400 hover:bg-gray-100"><FiX size={18} /></button>
          </div>
        </div>

        <div className="overflow-auto">
          {data && data.rows.length === 0 && <p className="p-8 text-center text-sm text-gray-400">Nothing in this period.</p>}
          {data && data.rows.length > 0 && (
            <table className="w-full text-xs">
              <thead className="bg-gray-50 text-gray-500 text-left sticky top-0">
                <tr>{['Date', 'Name', 'Type', 'Details', 'Booking', 'Method'].map(h => <th key={h} className="px-3 py-2 font-bold">{h}</th>)}<th className="px-3 py-2 font-bold text-right">Amount</th></tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {data.rows.slice(0, shown).map(r => (
                  <tr key={`${r.kind}_${r.id}`} className="align-top text-gray-700">
                    <td className="px-3 py-2 whitespace-nowrap">{r.date ? formatDateIndian(r.date) : 'Today'}</td>
                    <td className="px-3 py-2"><b>{r.name || '—'}</b>{r.phone && <><br />{r.phone}</>}</td>
                    <td className="px-3 py-2">{r.kind}</td>
                    <td className="px-3 py-2">{r.detail}</td>
                    <td className="px-3 py-2">{r.booking || '—'}</td>
                    <td className="px-3 py-2">{String(r.method || '—').replace(/_/g, ' ')}</td>
                    <td className={`px-3 py-2 text-right font-bold whitespace-nowrap ${r.amount < 0 ? 'text-red-600' : ''}`}>{money(r.amount)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="bg-gray-50 sticky bottom-0">
                <tr><td colSpan="6" className="px-3 py-2 font-black">Total of {data.count} rows</td><td className="px-3 py-2 text-right font-black">{money(data.total)}</td></tr>
              </tfoot>
            </table>
          )}
          {data && data.rows.length > shown && (
            <button type="button" onClick={() => setShown(n => n + PAGE)} className="w-full py-3 text-xs font-bold text-blue-600">Show more</button>
          )}
        </div>
      </div>
    </div>
  );
};

/**
 * Makes a money card open its calculation sheet.
 * const [sheetProps, sheet] = useCardSheet();  <div {...sheetProps('totalRevenue', filters)}>  …  {sheet}
 */
export const useCardSheet = () => {
  const [open, setOpen] = useState(null);
  const close = React.useCallback(() => setOpen(null), []);
  const sheetProps = (card, params = {}) => ({
    role: 'button',
    tabIndex: 0,
    title: 'Click to see the calculation',
    style: { cursor: 'pointer' },
    onClick: () => setOpen({ card, params }),
    onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen({ card, params }); } }
  });
  return [sheetProps, open && <Sheet card={open.card} params={open.params} onClose={close} />];
};
