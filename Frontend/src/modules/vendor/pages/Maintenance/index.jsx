import React, { useState, useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { FiCalendar, FiPlus, FiTrash2, FiClock, FiAlertCircle, FiTool } from 'react-icons/fi';
import { differenceInCalendarDays, endOfDay, format, isWithinInterval, startOfDay } from 'date-fns';
import Header from '../../components/layout/Header';
import BottomNav from '../../components/layout/BottomNav';
import { vendorTheme as themeColors } from '../../../../theme';
import maintenanceService from '../../services/maintenanceService';
import { confirmAction } from '../../../../utils/confirmAction';
import { toastManager } from '../../../../utils/toastManager';

const getSchedulePhase = (startDate, endDate, now) => {
  const start = startOfDay(new Date(startDate));
  const end = endOfDay(new Date(endDate));
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    return { label: 'Scheduled', badgeClass: 'bg-gray-100 text-gray-700 border-gray-200', isActive: false, isUpcoming: false };
  }
  if (isWithinInterval(now, { start, end })) {
    return { label: 'In Care', badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-200', isActive: true, isUpcoming: false };
  }
  if (start > now) {
    return { label: 'Upcoming', badgeClass: 'bg-sky-50 text-sky-700 border-sky-200', isActive: false, isUpcoming: true };
  }
  return { label: 'Completed', badgeClass: 'bg-gray-100 text-gray-600 border-gray-200', isActive: false, isUpcoming: false };
};

const MaintenanceIndex = () => {
  const navigate = useNavigate();
  const [schedules, setSchedules] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [deletingId, setDeletingId] = useState(null);

  const fetchData = async () => {
    try {
      setLoading(true);
      setError(null);
      const schedRes = await maintenanceService.getSchedules();
      setSchedules(schedRes?.data || []);
    } catch (err) {
      console.error('Failed to load maintenance schedules:', err);
      setError('Failed to load maintenance schedules.');
      toastManager.error('Failed to load maintenance schedules');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
  }, []);

  const handleDelete = async (id) => {
    if (deletingId) return;
    if (!(await confirmAction('Cancel this scheduled maintenance and make the machine available again?', { type: 'danger' }))) {
      return;
    }
    try {
      setDeletingId(id);
      await maintenanceService.deleteSchedule(id);
      toastManager.success('Maintenance cancelled. Machine is available again.');
      window.dispatchEvent(new Event('vendorStatsUpdated'));
      await fetchData();
    } catch (err) {
      toastManager.error(err.response?.data?.message || 'Failed to cancel maintenance');
    } finally {
      setDeletingId(null);
    }
  };

  const summary = useMemo(() => {
    const now = new Date();
    let activeCount = 0;
    let upcomingCount = 0;
    schedules.forEach((item) => {
      const phase = getSchedulePhase(item.startDate, item.endDate, now);
      if (phase.isActive) activeCount += 1;
      if (phase.isUpcoming) upcomingCount += 1;
    });
    return { activeCount, upcomingCount };
  }, [schedules]);

  return (
    <div className="min-h-screen pb-24" style={{ background: themeColors.backgroundGradient }}>
      <Header title="Equipment Care" />

      <main className="px-4 py-4 max-w-lg mx-auto">
        {/* Header Row */}
        <div className="flex items-center justify-between gap-3 mb-4">
          <div className="min-w-0">
            <h2 className="text-base font-bold text-gray-900">Scheduled Downtime</h2>
            <p className="text-xs text-gray-500 mt-0.5">
              Block dates when machines are in service or repair
            </p>
          </div>
          {schedules.length > 0 && (
            <button
              type="button"
              onClick={() => navigate('/vendor/maintenance/add')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-emerald-700 hover:bg-emerald-800 text-white rounded-xl shadow-xs active:scale-95 transition-all text-xs font-bold whitespace-nowrap shrink-0 cursor-pointer"
            >
              <FiPlus className="w-4 h-4" />
              <span>Schedule</span>
            </button>
          )}
        </div>

        {/* Summary Strip when schedules exist */}
        {!loading && !error && schedules.length > 0 && (
          <div className="grid grid-cols-2 gap-2.5 mb-4">
            <div className="bg-white rounded-xl p-3 border border-gray-100 shadow-xs">
              <span className="text-[11px] font-semibold text-gray-500">In Care Now</span>
              <p className="text-xl font-black text-emerald-800 mt-0.5">{summary.activeCount}</p>
            </div>
            <div className="bg-white rounded-xl p-3 border border-gray-100 shadow-xs">
              <span className="text-[11px] font-semibold text-gray-500">Upcoming</span>
              <p className="text-xl font-black text-gray-900 mt-0.5">{summary.upcomingCount}</p>
            </div>
          </div>
        )}

        {loading ? (
          <div className="bg-white rounded-2xl p-10 text-center border border-gray-100 shadow-xs">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-emerald-700 mx-auto" />
            <p className="text-xs text-gray-500 font-medium mt-3">Loading maintenance schedules...</p>
          </div>
        ) : error ? (
          <div className="bg-white rounded-2xl p-6 text-center border border-rose-100 shadow-xs">
            <FiAlertCircle className="w-8 h-8 text-rose-500 mx-auto mb-2" />
            <p className="text-sm font-bold text-gray-900">Could not load schedules</p>
            <p className="text-xs text-gray-500 mt-1 mb-4">{error}</p>
            <button
              type="button"
              onClick={fetchData}
              className="px-4 py-2 rounded-xl bg-emerald-700 text-white text-xs font-bold active:scale-95 transition-transform cursor-pointer"
            >
              Try Again
            </button>
          </div>
        ) : schedules.length === 0 ? (
          <div className="bg-white rounded-2xl p-6 text-center shadow-xs border border-gray-100">
            <div className="w-12 h-12 rounded-2xl bg-emerald-50 text-emerald-700 flex items-center justify-center mx-auto mb-3">
              <FiTool className="w-6 h-6" />
            </div>
            <h3 className="text-sm font-bold text-gray-900">No maintenance scheduled</h3>
            <p className="text-xs text-gray-500 mt-1 max-w-xs mx-auto leading-relaxed">
              Block dates for servicing, checkups, or repairs so farmers can&apos;t book unavailable machines.
            </p>
            <button
              type="button"
              onClick={() => navigate('/vendor/maintenance/add')}
              className="mt-4 inline-flex items-center justify-center gap-1.5 px-5 py-2.5 bg-emerald-700 hover:bg-emerald-800 text-white rounded-xl shadow-xs active:scale-95 transition-all text-xs font-bold cursor-pointer"
            >
              <FiPlus className="w-4 h-4" />
              <span>Schedule Downtime</span>
            </button>
          </div>
        ) : (
          <div className="space-y-2.5">
            {schedules.map((item) => {
              const start = new Date(item.startDate);
              const end = new Date(item.endDate);
              const phase = getSchedulePhase(item.startDate, item.endDate, new Date());
              const dayCount =
                !Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())
                  ? Math.max(1, differenceInCalendarDays(end, start) + 1)
                  : null;
              const dateLabel =
                !Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())
                  ? `${format(start, 'dd MMM')} – ${format(end, 'dd MMM, yyyy')}`
                  : 'Date not set';

              return (
                <div
                  key={item._id}
                  className="bg-white rounded-2xl p-3.5 shadow-xs border border-gray-100 flex items-start justify-between gap-3"
                >
                  <div className="flex gap-3 items-start min-w-0 flex-1">
                    <div className="w-10 h-10 rounded-xl bg-emerald-50 flex items-center justify-center text-emerald-700 flex-shrink-0 mt-0.5">
                      <FiClock className="w-5 h-5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-sm font-bold text-gray-900 truncate">
                          {item.equipmentId?.name || 'Equipment removed'}
                        </h3>
                        <span className={`px-2 py-0.5 rounded-full border text-[10px] font-bold ${phase.badgeClass}`}>
                          {phase.label}
                        </span>
                      </div>

                      <div className="flex items-center gap-1.5 text-xs text-gray-500 font-medium mt-1">
                        <FiCalendar className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" />
                        <span>{dateLabel}</span>
                        {dayCount && (
                          <span className="text-[11px] text-gray-400">
                            • {dayCount} {dayCount === 1 ? 'day' : 'days'}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-2 flex-wrap mt-2">
                        <span className="inline-block px-2 py-0.5 bg-amber-50 text-amber-800 border border-amber-200/70 text-[10px] font-bold rounded-md">
                          {item.reason || 'Maintenance'}
                        </span>
                        {item.note && (
                          <p className="text-[11px] text-gray-500 truncate max-w-full">
                            {item.note}
                          </p>
                        )}
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    aria-label={`Cancel maintenance for ${item.equipmentId?.name || 'equipment'}`}
                    disabled={deletingId === item._id}
                    onClick={() => handleDelete(item._id)}
                    className="p-2.5 text-rose-500 hover:bg-rose-50 rounded-xl transition-colors disabled:opacity-50 flex-shrink-0 cursor-pointer"
                  >
                    <FiTrash2 className="w-4 h-4" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </main>

      <BottomNav />
    </div>
  );
};

export default MaintenanceIndex;
