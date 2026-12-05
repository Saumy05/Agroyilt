import React from 'react';
import { FiChevronDown } from 'react-icons/fi';

// Closed until tapped, so details don't crowd the screen
const FoldSection = ({ title, summary, children }) => (
  <details className="group">
    <summary className="list-none [&::-webkit-details-marker]:hidden cursor-pointer min-h-[52px] bg-white rounded-xl px-3.5 shadow-sm border border-gray-100 flex items-center justify-between gap-3">
      <span className="text-sm font-bold text-gray-900">{title}</span>
      <span className="flex items-center gap-2 text-sm font-black text-emerald-800">
        {summary}
        <FiChevronDown className="w-4 h-4 text-gray-500 transition-transform group-open:rotate-180" />
      </span>
    </summary>
    <div className="pt-2 space-y-2">{children}</div>
  </details>
);

export default FoldSection;
