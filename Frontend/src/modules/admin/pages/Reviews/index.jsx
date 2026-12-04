import React, { useState, useEffect, useCallback } from 'react';
import {
  FiStar,
  FiEye,
  FiEyeOff,
  FiTrash2,
  FiSearch,
  FiX
} from 'react-icons/fi';
import { toastManager } from '../../../../utils/toastManager';
import { SCORE_LABELS, TAG_LABELS } from '../../../../components/common/reviewCriteria';
import reviewService from '../../services/reviewService';
import CardShell from '../UserCategories/components/CardShell';
import FarmerReviews from './FarmerReviews';
import PaginationBar from './PaginationBar';

const ReviewsPage = () => {
  const [activeTab, setActiveTab] = useState('providers');
  const [reviews, setReviews] = useState([]);
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(true);
  const [searchInput, setSearchInput] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [filters, setFilters] = useState({
    page: 1,
    limit: 10,
    status: '',
    rating: '',
    entityType: '',
    search: ''
  });
  const [pagination, setPagination] = useState({
    total: 0,
    page: 1,
    pages: 1
  });

  const [farmerData, setFarmerData] = useState({
    reviews: [],
    lowRatedFarmers: [],
    pagination: { total: 0, page: 1, limit: 10, pages: 1 }
  });
  const [farmerFilters, setFarmerFilters] = useState({
    page: 1,
    limit: 10,
    status: '',
    reviewerType: '',
    search: ''
  });
  const [farmerLoading, setFarmerLoading] = useState(true);

  const fetchReviews = useCallback(async () => {
    try {
      setLoading(true);
      const response = await reviewService.getAllReviews(filters);
      if (response.success) {
        if (response.data.length === 0 && response.pagination?.total > 0 && filters.page > response.pagination.pages) {
          setFilters((prev) => ({ ...prev, page: response.pagination.pages }));
          return;
        }
        setReviews(response.data);
        setPagination(response.pagination);
      }
    } catch (error) {
      console.error('Fetch reviews error:', error);
      toastManager.error('Failed to load reviews');
    } finally {
      setLoading(false);
    }
  }, [filters]);

  const fetchStats = useCallback(async () => {
    try {
      const response = await reviewService.getReviewStats();
      if (response.success) {
        setStats(response.stats);
      }
    } catch (error) {
      console.error('Fetch stats error:', error);
    }
  }, []);

  const fetchFarmerReviews = useCallback(async () => {
    try {
      setFarmerLoading(true);
      const res = await reviewService.getFarmerReviews(farmerFilters);
      const payload = res?.data || { reviews: [], lowRatedFarmers: [], pagination: { total: 0, page: 1, limit: 10, pages: 1 } };
      if ((payload.reviews || []).length === 0 && payload.pagination?.total > 0 && farmerFilters.page > payload.pagination.pages) {
        setFarmerFilters((prev) => ({ ...prev, page: payload.pagination.pages }));
        return;
      }
      setFarmerData(payload);
    } catch {
      toastManager.error('Failed to load farmer reviews');
    } finally {
      setFarmerLoading(false);
    }
  }, [farmerFilters]);

  // Debounce search input into filters
  useEffect(() => {
    const timer = setTimeout(() => {
      setFilters((prev) => (prev.search === searchInput ? prev : { ...prev, search: searchInput, page: 1 }));
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    fetchReviews();
  }, [fetchReviews]);

  useEffect(() => {
    fetchFarmerReviews();
  }, [fetchFarmerReviews]);

  useEffect(() => {
    fetchStats();
  }, [fetchStats]);

  const handleStatusUpdate = async (id, newStatus) => {
    try {
      const response = await reviewService.updateReviewStatus(id, newStatus);
      if (response.success) {
        toastManager.success(
          newStatus === 'deleted' ? 'Review deleted' : `Review marked ${newStatus}`
        );
        setConfirmDeleteId(null);
        fetchReviews();
        fetchStats();
      }
    } catch (error) {
      console.error('Update status error:', error);
      toastManager.error('Failed to update status');
    }
  };

  const resetProviderFilters = () => {
    setSearchInput('');
    setFilters({ page: 1, limit: 10, status: '', rating: '', entityType: '', search: '' });
  };

  const hasActiveFilter = Boolean(filters.search || filters.entityType || filters.rating || filters.status);

  const renderStars = (rating) => {
    const val = Number(rating) || 0;
    return (
      <div className="flex items-center gap-0.5">
        {[1, 2, 3, 4, 5].map((star) => (
          <FiStar
            key={star}
            className={`w-3.5 h-3.5 ${star <= Math.round(val) ? 'text-amber-400 fill-amber-400' : 'text-gray-200'}`}
          />
        ))}
        <span className="ml-1.5 text-xs font-semibold text-gray-800">{val.toFixed(1)}</span>
      </div>
    );
  };

  const flaggedCount = farmerData.lowRatedFarmers?.length || 0;
  const providerTotal = stats?.totalReviews ?? pagination.total ?? 0;
  const farmerTotal = farmerData.pagination?.total ?? farmerData.reviews?.length ?? 0;

  return (
    <div className="space-y-4">
      {/* Top Bar: Tabs + Summary Stats */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="inline-flex bg-gray-100 p-1 rounded-xl border border-gray-200 self-start">
          <button
            type="button"
            onClick={() => setActiveTab('providers')}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
              activeTab === 'providers'
                ? 'bg-white text-gray-900 shadow-sm'
                : 'text-gray-600 hover:text-gray-900'
            }`}
          >
            Provider Reviews ({providerTotal})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('farmers')}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors inline-flex items-center gap-1.5 ${
              activeTab === 'farmers'
                ? 'bg-white text-gray-900 shadow-sm'
                : 'text-gray-600 hover:text-gray-900'
            }`}
          >
            <span>Farmer Reviews ({farmerTotal})</span>
            {flaggedCount > 0 && (
              <span className="px-1.5 py-0.5 rounded bg-red-100 text-red-700 text-[10px] font-bold">
                {flaggedCount} flagged
              </span>
            )}
          </button>
        </div>

        {stats && (
          <div className="flex items-center gap-3 self-start sm:self-auto">
            <div className="bg-white px-3.5 py-2 rounded-xl border border-gray-200 flex items-center gap-3">
              <div>
                <p className="text-[10px] text-gray-500 font-semibold uppercase tracking-wider">Avg Rating</p>
                <div className="flex items-center gap-1.5">
                  <span className="text-lg font-bold text-gray-900">{(stats.averageRating || 0).toFixed(1)}</span>
                  <FiStar className="text-amber-400 fill-amber-400 w-3.5 h-3.5" />
                </div>
              </div>
              <div className="h-7 w-px bg-gray-200" />
              <div>
                <p className="text-[10px] text-gray-500 font-semibold uppercase tracking-wider">Total Reviews</p>
                <p className="text-lg font-bold text-gray-900">{stats.totalReviews || 0}</p>
              </div>
            </div>
          </div>
        )}
      </div>

      {activeTab === 'farmers' ? (
        <FarmerReviews
          data={farmerData}
          loading={farmerLoading}
          filters={farmerFilters}
          onFiltersChange={setFarmerFilters}
          onRefresh={fetchFarmerReviews}
        />
      ) : (
        <>
          {/* Filters */}
          <CardShell className="bg-white p-3.5 border-gray-200">
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-center">
              <div className="sm:col-span-5 relative">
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

              <div className="sm:col-span-2">
                <select
                  value={filters.entityType}
                  onChange={(e) => setFilters({ ...filters, entityType: e.target.value, page: 1 })}
                  className="w-full bg-gray-50 border border-gray-200 rounded-lg px-3 py-1.5 text-sm text-gray-700 outline-none"
                >
                  <option value="">All Providers</option>
                  <option value="worker">Workers</option>
                  <option value="vendor">Vendors</option>
                </select>
              </div>

              <div className="sm:col-span-2">
                <select
                  value={filters.rating}
                  onChange={(e) => setFilters({ ...filters, rating: e.target.value, page: 1 })}
                  className="w-full bg-gray-50 border border-gray-200 rounded-lg px-3 py-1.5 text-sm text-gray-700 outline-none"
                >
                  <option value="">All Ratings</option>
                  <option value="5">5 Stars</option>
                  <option value="4">4 Stars</option>
                  <option value="3">3 Stars</option>
                  <option value="2">2 Stars</option>
                  <option value="1">1 Star</option>
                </select>
              </div>

              <div className={hasActiveFilter ? 'sm:col-span-2' : 'sm:col-span-3'}>
                <select
                  value={filters.status}
                  onChange={(e) => setFilters({ ...filters, status: e.target.value, page: 1 })}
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
                    onClick={resetProviderFilters}
                    className="text-xs font-medium text-gray-500 hover:text-gray-900 px-2 py-1.5"
                  >
                    Reset
                  </button>
                </div>
              )}
            </div>
          </CardShell>

          {/* Reviews Table */}
          <CardShell className="bg-white overflow-hidden p-0 border-gray-200">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-gray-50/80 border-b border-gray-200">
                    <th className="px-4 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">Farmer</th>
                    <th className="px-4 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">Feedback</th>
                    <th className="px-4 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">Provider</th>
                    <th className="px-4 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">Status</th>
                    <th className="px-4 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {loading ? (
                    <tr>
                      <td colSpan="5" className="px-4 py-10 text-center">
                        <div className="animate-spin rounded-full h-7 w-7 border-b-2 border-primary-600 mx-auto" />
                        <p className="text-gray-500 mt-2 text-xs">Loading reviews...</p>
                      </td>
                    </tr>
                  ) : reviews.length === 0 ? (
                    <tr>
                      <td colSpan="5" className="px-4 py-10 text-center text-xs text-gray-500">
                        No reviews found matching your filters.
                      </td>
                    </tr>
                  ) : (
                    reviews.map((review) => {
                      const isWorker = Boolean(review.workerId && !review.vendorId);
                      const providerName = review.vendorId?.businessName || review.vendorId?.name || review.workerId?.name || 'Unknown';
                      const secondaryInfo = [
                        review.bookingId?.bookingNumber ? `#${review.bookingId.bookingNumber}` : null,
                        review.serviceId?.title || null
                      ].filter(Boolean).join(' · ');
                      const scoreEntries = review.scores && typeof review.scores === 'object'
                        ? Object.entries(review.scores)
                        : [];

                      return (
                        <tr
                          key={review._id}
                          className={`hover:bg-gray-50/60 transition-colors ${review.status === 'hidden' ? 'opacity-65' : ''}`}
                        >
                          <td className="px-4 py-3.5 align-top">
                            <div className="flex items-center gap-2.5">
                              <div className="w-8 h-8 rounded-full bg-gray-100 flex items-center justify-center text-gray-700 font-semibold text-xs shrink-0">
                                {review.userId?.name?.charAt(0)?.toUpperCase() || 'F'}
                              </div>
                              <div>
                                <p className="font-semibold text-gray-900 text-sm">{review.userId?.name || 'Anonymous'}</p>
                                {review.userId?.phone && (
                                  <p className="text-xs text-gray-500">{review.userId.phone}</p>
                                )}
                              </div>
                            </div>
                          </td>

                          <td className="px-4 py-3.5 max-w-md align-top">
                            <div className="space-y-1">
                              {renderStars(review.rating)}
                              {Array.isArray(review.tags) && review.tags.length > 0 && (
                                <div className="flex flex-wrap gap-1">
                                  {review.tags.map((tag) => (
                                    <span
                                      key={tag}
                                      className="px-2 py-0.5 rounded-full bg-gray-100 border border-gray-200 text-[11px] font-medium text-gray-700"
                                    >
                                      {TAG_LABELS[tag] || tag}
                                    </span>
                                  ))}
                                </div>
                              )}
                              {scoreEntries.length > 0 && (
                                <p className="text-[11px] text-gray-500">
                                  {scoreEntries.map(([key, value], idx) => (
                                    <React.Fragment key={key}>
                                      {idx > 0 && ' · '}
                                      {SCORE_LABELS[key] || key}{' '}
                                      <span className="font-medium text-gray-700">{value}/5</span>
                                    </React.Fragment>
                                  ))}
                                </p>
                              )}
                              {review.review?.trim() ? (
                                <p className="text-gray-700 text-xs leading-snug line-clamp-2">{review.review}</p>
                              ) : (
                                <p className="text-gray-400 text-xs italic">No written comment</p>
                              )}
                              <p className="text-[11px] text-gray-400">
                                {new Date(review.createdAt).toLocaleDateString(undefined, {
                                  year: 'numeric',
                                  month: 'short',
                                  day: 'numeric'
                                })}
                              </p>
                            </div>
                          </td>

                          <td className="px-4 py-3.5 align-top">
                            <div className="space-y-1">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="text-xs font-semibold text-gray-800">{providerName}</span>
                                <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                                  isWorker ? 'bg-gray-100 text-gray-600' : 'bg-blue-50 text-blue-700'
                                }`}>
                                  {isWorker ? 'Worker' : 'Vendor'}
                                </span>
                              </div>
                              {secondaryInfo && (
                                <p className="text-[11px] text-gray-500">{secondaryInfo}</p>
                              )}
                            </div>
                          </td>

                          <td className="px-4 py-3.5 align-top">
                            <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wide ${
                              review.status === 'active'
                                ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                : 'bg-amber-50 text-amber-700 border border-amber-200'
                            }`}>
                              {review.status}
                            </span>
                          </td>

                          <td className="px-4 py-3.5 align-top text-right">
                            {confirmDeleteId === review._id ? (
                              <div className="inline-flex items-center gap-2 text-xs">
                                <button
                                  type="button"
                                  onClick={() => handleStatusUpdate(review._id, 'deleted')}
                                  className="px-2 py-1 rounded bg-red-600 text-white font-medium hover:bg-red-700"
                                >
                                  Delete
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteId(null)}
                                  className="px-2 py-1 rounded border border-gray-200 text-gray-600 hover:bg-gray-50"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <div className="inline-flex items-center gap-1">
                                {review.status === 'active' ? (
                                  <button
                                    type="button"
                                    onClick={() => handleStatusUpdate(review._id, 'hidden')}
                                    className="p-1.5 text-amber-600 hover:bg-amber-50 rounded-lg transition-colors"
                                    title="Hide Review"
                                  >
                                    <FiEyeOff size={15} />
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => handleStatusUpdate(review._id, 'active')}
                                    className="p-1.5 text-emerald-600 hover:bg-emerald-50 rounded-lg transition-colors"
                                    title="Show Review"
                                  >
                                    <FiEye size={15} />
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteId(review._id)}
                                  className="p-1.5 text-red-600 hover:bg-red-50 rounded-lg transition-colors"
                                  title="Delete Review"
                                >
                                  <FiTrash2 size={15} />
                                </button>
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {/* Pagination */}
            {!loading && (
              <PaginationBar
                page={pagination.page}
                limit={filters.limit}
                total={pagination.total}
                pages={pagination.pages}
                onPageChange={(nextPage) => setFilters((prev) => ({ ...prev, page: nextPage }))}
                onLimitChange={(nextLimit) => setFilters((prev) => ({ ...prev, limit: nextLimit, page: 1 }))}
                itemLabel="reviews"
              />
            )}
          </CardShell>
        </>
      )}
    </div>
  );
};

export default ReviewsPage;
