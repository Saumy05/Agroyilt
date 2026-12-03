import React from 'react';
import { FiChevronLeft, FiChevronRight } from 'react-icons/fi';

const getPageNumbers = (current, totalPages) => {
  if (totalPages <= 5) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const pages = new Set([1, totalPages, current, current - 1, current + 1]);
  const sorted = Array.from(pages).filter((p) => p >= 1 && p <= totalPages).sort((a, b) => a - b);

  const items = [];
  for (let i = 0; i < sorted.length; i += 1) {
    if (i > 0 && sorted[i] - sorted[i - 1] > 1) items.push(`gap-${i}`);
    items.push(sorted[i]);
  }
  return items;
};

/** Shared clean pagination footer for admin review tables. */
const PaginationBar = ({
  page = 1,
  limit = 10,
  total = 0,
  pages = 1,
  onPageChange,
  onLimitChange,
  itemLabel = 'reviews'
}) => {
  if (!total) return null;

  const safePages = Math.max(1, pages || Math.ceil(total / limit) || 1);
  const safePage = Math.min(Math.max(1, page), safePages);
  const start = (safePage - 1) * limit + 1;
  const end = Math.min(safePage * limit, total);
  const pageItems = getPageNumbers(safePage, safePages);

  return (
    <div className="px-4 py-3 bg-gray-50/70 border-t border-gray-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
      <div className="flex items-center gap-3 text-xs text-gray-500">
        <span>
          Showing <strong className="font-semibold text-gray-800">{start}–{end}</strong> of{' '}
          <strong className="font-semibold text-gray-800">{total}</strong> {itemLabel}
        </span>
        {onLimitChange && (
          <label className="inline-flex items-center gap-1.5">
            <span className="text-gray-400">·</span>
            <select
              value={limit}
              onChange={(e) => onLimitChange(Number(e.target.value))}
              aria-label="Rows per page"
              className="bg-white border border-gray-200 rounded-md px-2 py-1 text-xs text-gray-700 outline-none"
            >
              {[10, 20, 50].map((size) => (
                <option key={size} value={size}>
                  {size} / page
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {safePages > 1 && (
        <div className="flex items-center gap-1 self-start sm:self-auto">
          <button
            type="button"
            disabled={safePage <= 1}
            onClick={() => onPageChange(safePage - 1)}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-gray-200 bg-white text-gray-700 disabled:opacity-40 hover:bg-gray-50 transition-colors"
          >
            <FiChevronLeft size={14} />
            <span>Prev</span>
          </button>

          {pageItems.map((item) =>
            typeof item === 'string' ? (
              <span key={item} className="px-1.5 text-xs text-gray-400 select-none">
                ...
              </span>
            ) : (
              <button
                key={item}
                type="button"
                onClick={() => onPageChange(item)}
                className={`min-w-[30px] px-2 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                  item === safePage
                    ? 'bg-primary-600 text-white border-primary-600'
                    : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
                }`}
              >
                {item}
              </button>
            )
          )}

          <button
            type="button"
            disabled={safePage >= safePages}
            onClick={() => onPageChange(safePage + 1)}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-gray-200 bg-white text-gray-700 disabled:opacity-40 hover:bg-gray-50 transition-colors"
          >
            <span>Next</span>
            <FiChevronRight size={14} />
          </button>
        </div>
      )}
    </div>
  );
};

export default PaginationBar;
