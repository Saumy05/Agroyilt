import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  FiBarChart2, FiTrendingUp, FiActivity,
  FiPieChart, FiAlertCircle, FiTruck, FiBriefcase
} from 'react-icons/fi';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, PieChart, Pie, Cell, Legend
} from 'recharts';
import { useNavigate } from 'react-router-dom';
import Header from '../../components/layout/Header';
import BottomNav from '../../components/layout/BottomNav';
import { vendorTheme as themeColors } from '../../../../theme';
import { vendorDashboardService } from '../../services/dashboardService';
import { toastManager } from '../../../../utils/toastManager';

const COLORS = ['#1B5E20', '#2E7D32', '#10B981', '#0284C7', '#F59E0B'];

const RENTAL_TYPE_LABELS = {
  hourly: 'Hourly',
  land_based: 'Per Acre',
  daily: 'Daily',
  distance_based: 'Per Km',
  monthly: 'Monthly',
  standard: 'Standard',
};

const formatRentalTypeLabel = (rawType) => {
  if (!rawType) return 'Standard';
  const key = String(rawType).toLowerCase();
  return RENTAL_TYPE_LABELS[key] || rawType;
};

const Analytics = () => {
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [data, setData] = useState(null);

  const fetchAnalytics = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const response = await vendorDashboardService.getEquipmentROIAnalytics();
      if (response?.success) {
        setData(response.data || { equipmentStats: [], rentalTypeStats: [] });
      } else {
        throw new Error(response?.message || 'Failed to load analytics');
      }
    } catch (err) {
      console.error('Failed to load equipment analytics:', err);
      setError('Could not load equipment analytics. Please try again.');
      toastManager.error('Failed to load analytics');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchAnalytics();
  }, [fetchAnalytics]);

  const equipmentChartData = useMemo(() => (
    (data?.equipmentStats || []).map((item) => ({
      name: item._id || 'Equipment',
      earnings: Number(item.totalEarnings) || 0,
      jobs: Number(item.count) || 0,
    }))
  ), [data]);

  const rentalTypeChartData = useMemo(() => (
    (data?.rentalTypeStats || [])
      .map((item) => ({
        name: formatRentalTypeLabel(item._id),
        value: Number(item.totalEarnings) || 0,
        count: Number(item.count) || 0,
      }))
      .sort((a, b) => b.value - a.value)
  ), [data]);

  const topEquipment = equipmentChartData[0] || null;
  const bestModel = rentalTypeChartData[0] || null;
  const totalCompletedJobs = useMemo(
    () => equipmentChartData.reduce((sum, item) => sum + item.jobs, 0),
    [equipmentChartData]
  );
  const totalTrackedEarnings = useMemo(
    () => equipmentChartData.reduce((sum, item) => sum + item.earnings, 0),
    [equipmentChartData]
  );

  if (loading) {
    return (
      <div className="min-h-screen pb-24" style={{ background: themeColors.backgroundGradient }}>
        <Header title="Equipment Analytics" />
        <div className="px-4 py-4 max-w-lg mx-auto space-y-3 animate-pulse">
          <div className="grid grid-cols-2 gap-2.5">
            <div className="h-24 bg-white/80 rounded-2xl border border-gray-100" />
            <div className="h-24 bg-white/80 rounded-2xl border border-gray-100" />
          </div>
          <div className="h-60 bg-white/80 rounded-2xl border border-gray-100" />
          <div className="h-60 bg-white/80 rounded-2xl border border-gray-100" />
        </div>
        <BottomNav />
      </div>
    );
  }

  if (error) {
    return (
      <div className="min-h-screen pb-24" style={{ background: themeColors.backgroundGradient }}>
        <Header title="Equipment Analytics" />
        <main className="px-4 py-6 max-w-lg mx-auto">
          <div className="bg-white rounded-2xl p-6 text-center border border-rose-100 shadow-xs">
            <FiAlertCircle className="w-9 h-9 text-rose-500 mx-auto mb-2.5" />
            <h2 className="text-sm font-bold text-gray-900">Unable to load analytics</h2>
            <p className="text-xs text-gray-500 mt-1 mb-4">{error}</p>
            <button
              type="button"
              onClick={fetchAnalytics}
              className="px-4 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold active:scale-95 transition-all cursor-pointer"
            >
              Try Again
            </button>
          </div>
        </main>
        <BottomNav />
      </div>
    );
  }

  if (equipmentChartData.length === 0 && rentalTypeChartData.length === 0) {
    return (
      <div className="min-h-screen pb-24" style={{ background: themeColors.backgroundGradient }}>
        <Header title="Equipment Analytics" />
        <main className="px-4 py-5 max-w-lg mx-auto">
          <div className="bg-white rounded-2xl p-6 text-center border border-gray-100 shadow-xs">
            <div className="w-12 h-12 rounded-2xl bg-emerald-50 text-emerald-700 flex items-center justify-center mx-auto mb-3">
              <FiBarChart2 className="w-6 h-6" />
            </div>
            <h2 className="text-sm font-bold text-gray-900">No equipment analytics yet</h2>
            <p className="text-xs text-gray-500 mt-1.5 max-w-xs mx-auto leading-relaxed">
              Complete your first booking to unlock top-earning machinery, pricing mode comparisons, and per-machine ROI.
            </p>
            <div className="flex items-center justify-center gap-2.5 mt-5">
              <button
                type="button"
                onClick={() => navigate('/vendor/jobs')}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold active:scale-95 transition-all cursor-pointer"
              >
                <FiBriefcase className="w-3.5 h-3.5" />
                <span>View Bookings</span>
              </button>
              <button
                type="button"
                onClick={() => navigate('/vendor/equipment')}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 text-xs font-bold active:scale-95 transition-all cursor-pointer"
              >
                <FiTruck className="w-3.5 h-3.5" />
                <span>Manage Fleet</span>
              </button>
            </div>
          </div>
        </main>
        <BottomNav />
      </div>
    );
  }

  return (
    <div className="min-h-screen pb-24" style={{ background: themeColors.backgroundGradient }}>
      <Header title="Equipment Analytics" />

      <main className="px-4 py-4 max-w-lg mx-auto space-y-3.5">
        {/* Total Tracked Earnings Banner */}
        <div
          className="rounded-2xl p-4 text-white shadow-sm"
          style={{
            background: 'linear-gradient(135deg, #0f3822 0%, #1e5631 55%, #2e7d32 100%)',
            border: '1px solid rgba(255, 255, 255, 0.16)',
          }}
        >
          <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-100/85">
            Completed Equipment Earnings
          </span>
          <div className="flex items-baseline justify-between gap-2 mt-1">
            <p className="text-2xl font-black tracking-tight">
              ₹{totalTrackedEarnings.toLocaleString()}
            </p>
            <span className="text-xs font-semibold text-emerald-100/90">
              {totalCompletedJobs} {totalCompletedJobs === 1 ? 'job' : 'jobs'} completed
            </span>
          </div>
        </div>

        {/* Summary Stats */}
        <div className="grid grid-cols-2 gap-2.5">
          <div className="bg-white p-3.5 rounded-2xl shadow-xs border border-gray-100">
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <span className="text-[11px] font-bold text-gray-500 uppercase tracking-wider">
                Top Machine
              </span>
              <div className="w-7 h-7 rounded-lg bg-emerald-50 flex items-center justify-center text-emerald-700">
                <FiTrendingUp className="w-4 h-4" />
              </div>
            </div>
            <p className="text-sm font-extrabold text-gray-900 truncate">
              {topEquipment?.name || '—'}
            </p>
            {topEquipment && (
              <p className="text-[11px] font-semibold text-emerald-700 mt-0.5">
                ₹{topEquipment.earnings.toLocaleString()}
              </p>
            )}
          </div>

          <div className="bg-white p-3.5 rounded-2xl shadow-xs border border-gray-100">
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <span className="text-[11px] font-bold text-gray-500 uppercase tracking-wider">
                Best Pricing
              </span>
              <div className="w-7 h-7 rounded-lg bg-amber-50 flex items-center justify-center text-amber-600">
                <FiPieChart className="w-4 h-4" />
              </div>
            </div>
            <p className="text-sm font-extrabold text-gray-900 truncate">
              {bestModel?.name || '—'}
            </p>
            {bestModel && (
              <p className="text-[11px] font-semibold text-gray-500 mt-0.5">
                ₹{bestModel.value.toLocaleString()}
              </p>
            )}
          </div>
        </div>

        {/* Equipment Earnings Bar Chart */}
        {equipmentChartData.length > 0 && (
          <div className="bg-white p-4 rounded-2xl shadow-xs border border-gray-100">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-sm font-bold text-gray-900">Earnings per Equipment</h3>
                <p className="text-[11px] text-gray-500 font-medium">
                  Completed booking earnings by machine
                </p>
              </div>
              <div className="w-8 h-8 rounded-lg bg-emerald-50 flex items-center justify-center text-emerald-700">
                <FiActivity className="w-4 h-4" />
              </div>
            </div>

            <div className="h-[210px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={equipmentChartData} margin={{ top: 6, right: 8, left: -12, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#E5E7EB" />
                  <XAxis
                    dataKey="name"
                    axisLine={false}
                    tickLine={false}
                    tick={{ fontSize: 10, fontWeight: 600, fill: '#6B7280' }}
                    tickFormatter={(v) => (v && v.length > 11 ? `${v.slice(0, 11)}…` : v)}
                  />
                  <YAxis
                    axisLine={false}
                    tickLine={false}
                    width={48}
                    tick={{ fontSize: 10, fontWeight: 600, fill: '#6B7280' }}
                    tickFormatter={(v) => (v >= 1000 ? `₹${(v / 1000).toFixed(1)}k` : `₹${v}`)}
                  />
                  <Tooltip
                    cursor={{ fill: 'rgba(16, 185, 129, 0.08)' }}
                    contentStyle={{
                      borderRadius: '12px',
                      border: '1px solid #E5E7EB',
                      boxShadow: '0 8px 20px rgba(0,0,0,0.08)',
                      fontSize: '12px',
                    }}
                    formatter={(value) => [`₹${Number(value).toLocaleString()}`, 'Earnings']}
                  />
                  <Bar
                    dataKey="earnings"
                    fill="#2E7D32"
                    radius={[8, 8, 0, 0]}
                    barSize={28}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        )}

        {/* Rental Type Pie Chart */}
        {rentalTypeChartData.length > 0 && (
          <div className="bg-white p-4 rounded-2xl shadow-xs border border-gray-100">
            <div className="flex items-center justify-between mb-3">
              <div>
                <h3 className="text-sm font-bold text-gray-900">Revenue Contribution</h3>
                <p className="text-[11px] text-gray-500 font-medium">
                  Share across pricing modes
                </p>
              </div>
              <div className="w-8 h-8 rounded-lg bg-sky-50 flex items-center justify-center text-sky-600">
                <FiPieChart className="w-4 h-4" />
              </div>
            </div>

            <div className="h-[210px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={rentalTypeChartData}
                    cx="50%"
                    cy="48%"
                    innerRadius={52}
                    outerRadius={74}
                    paddingAngle={4}
                    dataKey="value"
                  >
                    {rentalTypeChartData.map((entry, index) => (
                      <Cell key={`cell-${entry.name}-${index}`} fill={COLORS[index % COLORS.length]} stroke="none" />
                    ))}
                  </Pie>
                  <Tooltip
                    contentStyle={{
                      borderRadius: '12px',
                      border: '1px solid #E5E7EB',
                      boxShadow: '0 8px 20px rgba(0,0,0,0.08)',
                      fontSize: '12px',
                    }}
                    formatter={(value) => [`₹${Number(value).toLocaleString()}`, 'Earnings']}
                  />
                  <Legend iconType="circle" wrapperStyle={{ fontSize: '11px', fontWeight: 600, paddingTop: '6px' }} />
                </PieChart>
              </ResponsiveContainer>
            </div>
          </div>
        )}

        {/* Performance List */}
        <div className="space-y-2.5 pb-2">
          <h3 className="text-[11px] font-bold text-gray-400 uppercase tracking-wider">
            Equipment Breakdown
          </h3>
          {equipmentChartData.map((item, idx) => (
            <div
              key={`${item.name}-${idx}`}
              className="bg-white p-3.5 rounded-2xl flex items-center justify-between gap-3 shadow-xs border border-gray-100"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-9 h-9 rounded-xl bg-emerald-50 border border-emerald-100 flex items-center justify-center font-black text-xs text-emerald-800 flex-shrink-0">
                  {idx + 1}
                </div>
                <div className="min-w-0">
                  <h4 className="text-sm font-bold text-gray-900 truncate">{item.name}</h4>
                  <p className="text-[11px] text-gray-500">
                    {item.jobs} {item.jobs === 1 ? 'job' : 'jobs'} completed
                  </p>
                </div>
              </div>
              <div className="text-right flex-shrink-0">
                <p className="text-sm font-black text-emerald-800">
                  ₹{item.earnings.toLocaleString()}
                </p>
                <p className="text-[10px] text-gray-400 font-semibold uppercase">Total</p>
              </div>
            </div>
          ))}
        </div>
      </main>

      <BottomNav />
    </div>
  );
};

export default Analytics;
