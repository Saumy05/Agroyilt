import React, { useState, useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { FiCalendar, FiTool, FiAlertCircle, FiCheckCircle, FiTruck } from 'react-icons/fi';
import { differenceInCalendarDays, format, parseISO } from 'date-fns';
import Header from '../../components/layout/Header';
import { vendorTheme as themeColors } from '../../../../theme';
import maintenanceService from '../../services/maintenanceService';
import { vendorEquipmentService } from '../../../../services/vendorEquipmentService';
import { toastManager } from '../../../../utils/toastManager';

const MAINTENANCE_REASONS = [
  'Routine Checkup',
  'Servicing',
  'Repair',
  'Breakdown',
  'Other',
];

const ScheduleMaintenance = () => {
  const navigate = useNavigate();
  const todayStr = useMemo(() => format(new Date(), 'yyyy-MM-dd'), []);

  const [equipments, setEquipments] = useState([]);
  const [loadingEquipments, setLoadingEquipments] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  const [formData, setFormData] = useState({
    equipmentId: '',
    startDate: todayStr,
    endDate: todayStr,
    reason: 'Routine Checkup',
    note: '',
  });

  const loadEquipment = async () => {
    try {
      setLoadingEquipments(true);
      setLoadError(null);
      const res = await vendorEquipmentService.getMyEquipment();
      const list = res?.data || [];
      setEquipments(list);
      if (list.length === 1) {
        setFormData((prev) => ({ ...prev, equipmentId: prev.equipmentId || list[0]._id }));
      }
    } catch (err) {
      console.error('Failed to fetch equipment list:', err);
      setLoadError('Could not load your machinery list. Please try again.');
    } finally {
      setLoadingEquipments(false);
    }
  };

  useEffect(() => {
    loadEquipment();
  }, []);

  const durationSummary = useMemo(() => {
    if (!formData.startDate || !formData.endDate) return null;
    const start = parseISO(formData.startDate);
    const end = parseISO(formData.endDate);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
      return null;
    }
    const days = differenceInCalendarDays(end, start) + 1;
    const rangeLabel =
      formData.startDate === formData.endDate
        ? format(start, 'dd MMM yyyy')
        : `${format(start, 'dd MMM')} – ${format(end, 'dd MMM yyyy')}`;
    return {
      days,
      rangeLabel,
    };
  }, [formData.startDate, formData.endDate]);

  const handleStartDateChange = (nextStart) => {
    setFormData((prev) => ({
      ...prev,
      startDate: nextStart,
      endDate: prev.endDate && prev.endDate < nextStart ? nextStart : prev.endDate,
    }));
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submitting) return;

    if (!formData.equipmentId) {
      toastManager.warning('Please select a machine');
      return;
    }
    if (!formData.startDate || !formData.endDate || formData.endDate < formData.startDate) {
      toastManager.warning('Please select a valid date range');
      return;
    }

    try {
      setSubmitting(true);
      await maintenanceService.addSchedule({
        equipmentId: formData.equipmentId,
        startDate: formData.startDate,
        endDate: formData.endDate,
        reason: formData.reason,
        note: formData.note.trim(),
      });
      toastManager.success('Maintenance scheduled! Machine dates are now blocked.');
      window.dispatchEvent(new Event('vendorStatsUpdated'));
      navigate('/vendor/maintenance', { replace: true });
    } catch (err) {
      toastManager.error(err.response?.data?.message || 'Failed to schedule maintenance');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen pb-28" style={{ background: themeColors.backgroundGradient }}>
      <Header title="Schedule Maintenance" showNotifications={false} />

      <main className="px-4 py-4 max-w-lg mx-auto">
        {loadingEquipments ? (
          <div className="bg-white rounded-2xl p-8 text-center border border-gray-100 shadow-xs">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-emerald-700 mx-auto" />
            <p className="text-xs text-gray-500 font-medium mt-3">Loading your machinery...</p>
          </div>
        ) : loadError ? (
          <div className="bg-white rounded-2xl p-6 text-center border border-rose-100 shadow-xs">
            <FiAlertCircle className="w-8 h-8 text-rose-500 mx-auto mb-2" />
            <p className="text-sm font-bold text-gray-900">Unable to load machines</p>
            <p className="text-xs text-gray-500 mt-1 mb-4">{loadError}</p>
            <button
              type="button"
              onClick={loadEquipment}
              className="px-4 py-2 rounded-xl bg-emerald-700 text-white text-xs font-bold active:scale-95 transition-transform"
            >
              Try Again
            </button>
          </div>
        ) : equipments.length === 0 ? (
          <div className="bg-white rounded-2xl p-6 text-center border border-gray-100 shadow-xs">
            <div className="w-12 h-12 rounded-2xl bg-emerald-50 text-emerald-700 flex items-center justify-center mx-auto mb-3">
              <FiTruck className="w-6 h-6" />
            </div>
            <h2 className="text-sm font-bold text-gray-900">No Machinery Found</h2>
            <p className="text-xs text-gray-500 mt-1 mb-4">
              Add a machine to your fleet first before scheduling downtime or servicing.
            </p>
            <button
              type="button"
              onClick={() => navigate('/vendor/equipment/add')}
              className="px-5 py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold active:scale-95 transition-all"
            >
              Add Equipment
            </button>
          </div>
        ) : (
          <form id="schedule-maintenance-form" onSubmit={handleSubmit} className="space-y-3.5">
            {/* Machine Selection */}
            <div className="bg-white rounded-2xl p-4 border border-gray-100 shadow-xs">
              <label
                htmlFor="maintenance-equipment"
                className="flex items-center gap-1.5 text-xs font-bold text-gray-700 uppercase tracking-wider mb-2"
              >
                <FiTool className="w-3.5 h-3.5 text-emerald-700" />
                <span>Select Machine</span>
              </label>
              <select
                id="maintenance-equipment"
                required
                className="w-full px-3.5 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-emerald-600 focus:border-emerald-600 outline-none text-sm font-medium text-gray-900"
                value={formData.equipmentId}
                onChange={(e) => setFormData((prev) => ({ ...prev, equipmentId: e.target.value }))}
              >
                <option value="">Choose equipment from fleet...</option>
                {equipments.map((eq) => (
                  <option key={eq._id} value={eq._id}>
                    {eq.name}
                  </option>
                ))}
              </select>
            </div>

            {/* Date Range (Stacked on small viewports to prevent mm/dd/yyyy clipping) */}
            <div className="bg-white rounded-2xl p-4 border border-gray-100 shadow-xs space-y-3">
              <div className="flex items-center gap-1.5 text-xs font-bold text-gray-700 uppercase tracking-wider">
                <FiCalendar className="w-3.5 h-3.5 text-emerald-700" />
                <span>Downtime Dates</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="maintenance-start-date"
                    className="block text-[11px] font-semibold text-gray-500 mb-1"
                  >
                    Start Date
                  </label>
                  <input
                    id="maintenance-start-date"
                    type="date"
                    required
                    min={todayStr}
                    className="w-full px-3.5 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-emerald-600 focus:border-emerald-600 outline-none text-sm font-medium text-gray-900"
                    value={formData.startDate}
                    onChange={(e) => handleStartDateChange(e.target.value)}
                  />
                </div>

                <div>
                  <label
                    htmlFor="maintenance-end-date"
                    className="block text-[11px] font-semibold text-gray-500 mb-1"
                  >
                    End Date
                  </label>
                  <input
                    id="maintenance-end-date"
                    type="date"
                    required
                    min={formData.startDate || todayStr}
                    className="w-full px-3.5 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-emerald-600 focus:border-emerald-600 outline-none text-sm font-medium text-gray-900"
                    value={formData.endDate}
                    onChange={(e) => setFormData((prev) => ({ ...prev, endDate: e.target.value }))}
                  />
                </div>
              </div>

              {durationSummary && (
                <div className="flex items-start gap-2 rounded-xl bg-emerald-50/80 border border-emerald-200/70 px-3 py-2.5">
                  <FiCheckCircle className="w-4 h-4 text-emerald-700 flex-shrink-0 mt-0.5" />
                  <p className="text-[11px] text-emerald-900 font-medium leading-relaxed">
                    <span className="font-bold">
                      {durationSummary.days} {durationSummary.days === 1 ? 'day' : 'days'} blocked
                    </span>{' '}
                    ({durationSummary.rangeLabel}). Farmers won&apos;t be able to book this machine on these dates.
                  </p>
                </div>
              )}
            </div>

            {/* Reason Chips */}
            <div className="bg-white rounded-2xl p-4 border border-gray-100 shadow-xs">
              <span className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-2.5">
                Reason
              </span>
              <div className="flex flex-wrap gap-2">
                {MAINTENANCE_REASONS.map((reason) => {
                  const isSelected = formData.reason === reason;
                  return (
                    <button
                      key={reason}
                      type="button"
                      onClick={() => setFormData((prev) => ({ ...prev, reason }))}
                      className={`px-3 py-1.5 rounded-full text-xs font-semibold border transition-all cursor-pointer active:scale-95 ${
                        isSelected
                          ? 'bg-emerald-700 text-white border-emerald-700 shadow-xs'
                          : 'bg-gray-50 text-gray-700 border-gray-200 hover:border-emerald-300'
                      }`}
                    >
                      {reason}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Optional Note */}
            <div className="bg-white rounded-2xl p-4 border border-gray-100 shadow-xs">
              <label
                htmlFor="maintenance-note"
                className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-2"
              >
                Notes <span className="text-gray-400 font-medium normal-case">(Optional)</span>
              </label>
              <textarea
                id="maintenance-note"
                rows={3}
                maxLength={250}
                placeholder="e.g. Engine oil change, blade sharpening, hydraulic check..."
                className="w-full px-3.5 py-2.5 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-emerald-600 focus:border-emerald-600 outline-none text-sm text-gray-900 resize-none"
                value={formData.note}
                onChange={(e) => setFormData((prev) => ({ ...prev, note: e.target.value }))}
              />
            </div>

            {/* Sticky Submit Bar */}
            <div className="fixed bottom-0 left-0 right-0 z-30 bg-white/95 backdrop-blur-md border-t border-gray-200/80 px-4 py-3">
              <div className="max-w-lg mx-auto">
                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full py-3.5 rounded-2xl bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white text-sm font-bold shadow-sm active:scale-[0.99] transition-all cursor-pointer"
                >
                  {submitting ? 'Scheduling...' : 'Confirm & Block Machine'}
                </button>
              </div>
            </div>
          </form>
        )}
      </main>
    </div>
  );
};

export default ScheduleMaintenance;
