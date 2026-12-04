import React, { useEffect, useState } from 'react';
import { FiSearch, FiStar, FiEye, FiEyeOff, FiAlertCircle, FiX } from 'react-icons/fi';
import reviewService from '../../services/reviewService';
import { toastManager } from '../../../../utils/toastManager';
import { TAG_LABELS } from '../../../../components/common/reviewCriteria';
import CardShell from '../UserCategories/components/CardShell';
import PaginationBar from './PaginationBar';

const renderMiniStars = (rating = 0) => {
  const value = Number(rating) || 0;
  return (
    <div className="flex items-center gap-0.5">
      {[1, 2, 3, 4, 5].map((star) => (
        <FiStar
          key={star}
          className={`w-3.5 h-3.5 ${star <= Math.round(value) ? 'text-amber-400 fill-amber-400' : 'text-gray-200'}`}
        />
      ))}
      <span className="ml-1.5 text-xs font-semibold text-gray-800">{value.toFixed(1)}</span>
    </div>
  );
};

/** What workers and vendors said about farmers, and which farmers average low. */
const FarmerReviews = ({
  data = { reviews: [], lowRatedFarmers: [], pagination: { total: 0, page: 1, limit: 10, pages: 1 } },
  loading = false,
  filters,
  onFiltersChange,
  onRefresh
}) => {
  const [searchInput, setSearchInput] = useState(filters?.search || '');
  const [busyId, setBusyId] = useState(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      if (onFiltersChange && filters.search !== searchInput) {
        onFiltersChange((prev) => ({ ...prev, search: searchInput, page: 1 }));
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput, filters.search, onFiltersChange]);

  const toggle = async (review) => {
    try {
      setBusyId(review._id);
      await reviewService.setFarmerReviewStatus(review._id, review.status === 'active' ? 'hidden' : 'active');
      toastManager.success(`Review ${review.status === 'active' ? 'hidden' : 'restored'}`);
      if (onRefresh) await onRefresh();
    } catch {
      toastManager.error('Failed to update the review');
    } finally {
      setBusyId(null);
    }
  };

  const resetFilters = () => {
    setSearchInput('');
    onFiltersChange({ page: 1, limit: filters.limit || 10, reviewerType: '', status: '', search: '' });
  };

  const hasActiveFilter = Boolean(filters.search || filters.reviewerType || filters.status);
  const lowRated = data.lowRatedFarmers || [];
  const reviews = data.reviews || [];
  const pagination = data.pagination || {
    total: reviews.length,
    page: filters.page || 1,
    limit: filters.limit || 10,
    pages: 1
  };

  return (
    <div className="space-y-4">
      {lowRated.length > 0 && (
        <div className="rounded-xl border border-red-200 bg-red-50/70 px-4 py-3 text-xs text-red-900">
          <div className="flex items-center gap-1.5 font-bold text-red-800 mb-1.5">
            <FiAlertCircle className="w-4 h-4 shrink-0" />
            <span>Low-rated farmers (avg below 3.0 across 3+ reviews)</span>
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-1 text-red-700">
            {lowRated.map((f) => (
              <span key={f._id}>
                <strong className="font-semibold text-red-900">{f.name || 'Farmer'}</strong>
                {f.phone ? ` (${f.phone})` : ''} — {f.average}/5 from {f.count} reviews
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Filter Bar */}
      <CardShell className="bg-white p-3.5 border-gray-200">
        <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-center">
          <div className="sm:col-span-6 relative">
            <FiSearch className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search farmer, worker, vendor or #booking..."
              className="w-full bg-gray-50 border border-gray-200 rounded-lg pl-9 pr-8 py-1.5 text-sm text-gray-700 focus:bg-white focus:border-primary-500 outline-none transition-colors"
            />
            {searchInput && (
              <button
                type="button"
                onClick={() => setSearchInput('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                aria-label="Clear search"
              >
                <FiX size={14} />
              </button>
            )}
          </div>
          <div className="sm:col-span-3">
            <select
              value={filters.reviewerType}
              onChange={(e) => onFiltersChange((prev) => ({ ...prev, reviewerType: e.target.value, page: 1 }))}
              className="w-full bg-gray-50 border border-gray-200 rounded-lg px-3 py-1.5 text-sm text-gray-700 outline-none"
            >
              <option value="">All Reviewers</option>
              <option value="worker">Workers Only</option>
              <option value="vendor">Vendors Only</option>
            </select>
          </div>
          <div className={hasActiveFilter ? 'sm:col-span-2' : 'sm:col-span-3'}>
            <select
              value={filters.status}
              onChange={(e) => onFiltersChange((prev) => ({ ...prev, status: e.target.value, page: 1 }))}
              className="w-full bg-gray-50 border border-gray-200 rounded-lg px-3 py-1.5 text-sm text-gray-700 outline-none"
            >
              <option value="">All Status</option>
              <option value="active">Active</option>
              <option value="hidden">Hidden</option>
            </select>
          </div>
          {hasActiveFilter && (
            <div className="sm:col-span-1 flex justify-end">
              <button
                type="button"
                onClick={resetFilters}
                className="text-xs font-medium text-gray-500 hover:text-gray-900 px-2 py-1.5"
              >
                Reset
              </button>
            </div>
          )}
        </div>
      </CardShell>

      {/* Table */}
      <CardShell className="bg-white overflow-hidden p-0 border-gray-200">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-gray-50/80 border-b border-gray-200">
                <th className="px-4 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">Farmer</th>
                <th className="px-4 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">Feedback</th>
                <th className="px-4 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">Reviewed By</th>
                <th className="px-4 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">Status</th>
                <th className="px-4 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {loading ? (
                <tr>
                  <td colSpan="5" className="px-4 py-10 text-center text-xs text-gray-500">
                    Loading farmer reviews...
                  </td>
                </tr>
              ) : reviews.length === 0 ? (
                <tr>
                  <td colSpan="5" className="px-4 py-10 text-center text-xs text-gray-500">
                    No farmer reviews match the current filters.
                  </td>
                </tr>
              ) : (
                reviews.map((r) => {
                  const isVendor = r.reviewerModel === 'Vendor';
                  const reviewerName = r.reviewerId?.businessName || r.reviewerId?.name || (isVendor ? 'Vendor' : 'Worker');
                  const workLabel = isVendor ? 'Site as described' : 'Work as described';
                  return (
                    <tr key={r._id} className={`hover:bg-gray-50/60 transition-colors ${r.status === 'hidden' ? 'opacity-60' : ''}`}>
                      <td className="px-4 py-3.5 align-top">
                        <div className="flex items-center gap-2.5">
                          <div className="w-8 h-8 rounded-full bg-gray-100 flex items-center justify-center text-gray-700 font-semibold text-xs shrink-0">
                            {r.farmerId?.name?.charAt(0)?.toUpperCase() || 'F'}
                          </div>
                          <div>
                            <p className="text-sm font-semibold text-gray-900">{r.farmerId?.name || 'Farmer'}</p>
                            {r.farmerId?.phone && <p className="text-xs text-gray-500">{r.farmerId.phone}</p>}
                          </div>
                        </div>
                      </td>

                      <td className="px-4 py-3.5 max-w-md align-top">
                        <div className="space-y-1">
                          {renderMiniStars(r.rating)}
                          {Array.isArray(r.tags) && r.tags.length > 0 && (
                            <div className="flex flex-wrap gap-1">
                              {r.tags.map((tag) => (
                                <span
                                  key={tag}
                                  className="px-2 py-0.5 rounded-full bg-gray-100 border border-gray-200 text-[11px] font-medium text-gray-700"
                                >
                                  {TAG_LABELS[tag] || tag}
                                </span>
                              ))}
                            </div>
                          )}
                          {(r.payment != null || r.behaviour != null || r.workAsDescribed != null) && (
                            <p className="text-[11px] text-gray-500">
                              Paid on time <span className="font-medium text-gray-700">{r.payment}/5</span>
                              {' · '}Behaviour <span className="font-medium text-gray-700">{r.behaviour}/5</span>
                              {' · '}{workLabel} <span className="font-medium text-gray-700">{r.workAsDescribed}/5</span>
                            </p>
                          )}
                          {r.comment ? (
                            <p className="text-xs text-gray-700 leading-snug">{r.comment}</p>
                          ) : (
                            <p className="text-xs text-gray-400 italic">No written comment</p>
                          )}
                          {r.createdAt && (
                            <p className="text-[11px] text-gray-400">
                              {new Date(r.createdAt).toLocaleDateString(undefined, {
                                year: 'numeric',
                                month: 'short',
                                day: 'numeric'
                              })}
                            </p>
                          )}
                        </div>
                      </td>

                      <td className="px-4 py-3.5 align-top">
                        <div className="space-y-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-xs font-semibold text-gray-800">{reviewerName}</span>
                            <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                              isVendor ? 'bg-blue-50 text-blue-700' : 'bg-gray-100 text-gray-600'
                            }`}>
                              {isVendor ? 'Vendor' : 'Worker'}
                            </span>
                            {r.forTeam && (
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-gray-100 text-gray-600">
                                Team
                              </span>
                            )}
                          </div>
                          {r.bookingId?.bookingNumber && (
                            <p className="text-[11px] text-gray-500">#{r.bookingId.bookingNumber}</p>
                          )}
                        </div>
                      </td>

                      <td className="px-4 py-3.5 align-top">
                        <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wide ${
                          r.status === 'active'
                            ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                            : 'bg-amber-50 text-amber-700 border border-amber-200'
                        }`}>
                          {r.status}
                        </span>
                      </td>

                      <td className="px-4 py-3.5 align-top text-right">
                        <button
                          type="button"
                          disabled={busyId === r._id}
                          onClick={() => toggle(r)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-gray-200 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                          title={r.status === 'active' ? 'Hide Review' : 'Show Review'}
                        >
                          {r.status === 'active' ? <FiEyeOff size={13} /> : <FiEye size={13} />}
                          <span>{r.status === 'active' ? 'Hide' : 'Show'}</span>
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {!loading && (
          <PaginationBar
            page={pagination.page}
            limit={pagination.limit}
            total={pagination.total}
            pages={pagination.pages}
            onPageChange={(nextPage) => onFiltersChange((prev) => ({ ...prev, page: nextPage }))}
            onLimitChange={(nextLimit) => onFiltersChange((prev) => ({ ...prev, limit: nextLimit, page: 1 }))}
            itemLabel="farmer reviews"
          />
        )}
      </CardShell>
    </div>
  );
};

export default FarmerReviews;
