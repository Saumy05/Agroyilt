import React, { memo } from 'react';
import { useNavigate } from 'react-router-dom';
import { FiClock, FiBriefcase, FiCheckCircle, FiArrowRight, FiAlertCircle } from 'react-icons/fi';
import { FaWallet } from 'react-icons/fa';

const StatsCards = memo(({ stats }) => {
  const navigate = useNavigate();
  const pendingCount = stats.pendingAlerts || 0;

  const operationalMetrics = [
    {
      title: 'Active',
      value: stats.activeJobs || 0,
      subtitle: 'On field',
      icon: FiBriefcase,
      color: '#2E7D32',
      bgLight: 'bg-emerald-50',
      cardClass: 'bg-white border-gray-100 hover:border-emerald-200',
      onClick: () => navigate('/vendor/jobs')
    },
    {
      title: 'Completed',
      value: stats.completedJobs || 0,
      subtitle: 'Fulfilled',
      icon: FiCheckCircle,
      color: '#0D9488',
      bgLight: 'bg-teal-50',
      cardClass: 'bg-white border-gray-100 hover:border-emerald-200',
      onClick: () => navigate('/vendor/jobs')
    },
    {
      title: 'Requests',
      value: pendingCount,
      subtitle: pendingCount > 0 ? 'Action needed' : 'All clear',
      icon: pendingCount > 0 ? FiAlertCircle : FiClock,
      color: pendingCount > 0 ? '#E11D48' : '#64748B',
      bgLight: pendingCount > 0 ? 'bg-rose-100/80' : 'bg-slate-100',
      cardClass: pendingCount > 0
        ? 'bg-rose-50/70 border-rose-200 hover:border-rose-300'
        : 'bg-white border-gray-100 hover:border-emerald-200',
      onClick: () => navigate('/vendor/booking-alerts')
    }
  ];

  return (
    <div className="px-4 py-1.5 space-y-2.5">
      {/* Primary Revenue & Wallet Overview Card */}
      <button
        type="button"
        onClick={() => navigate('/vendor/wallet')}
        className="w-full text-left rounded-2xl p-4 cursor-pointer active:scale-[0.99] transition-all duration-200 relative overflow-hidden text-white shadow-sm hover:shadow-md"
        style={{
          background: 'linear-gradient(135deg, #0f3822 0%, #1e5631 55%, #2e7d32 100%)',
          border: '1px solid rgba(255, 255, 255, 0.16)',
        }}
      >
        <div
          className="absolute -right-8 -top-8 w-32 h-32 rounded-full opacity-15 pointer-events-none"
          style={{ background: 'radial-gradient(circle, #ffffff 0%, transparent 70%)' }}
        />
        <div
          className="absolute right-12 -bottom-10 w-28 h-28 rounded-full opacity-15 pointer-events-none"
          style={{ background: 'radial-gradient(circle, #81c784 0%, transparent 70%)' }}
        />

        <div className="relative z-10 flex items-center justify-between gap-3">
          <div>
            <span className="text-[10px] font-bold text-emerald-100/85 tracking-wider uppercase">
              Today&apos;s Earnings
            </span>
            <div className="flex items-baseline gap-2 mt-0.5">
              <span className="text-2xl font-black tracking-tight text-white">
                ₹{(stats.todayEarnings || 0).toLocaleString()}
              </span>
              <span className="text-[11px] font-medium text-emerald-200/85">
                • Total ₹{(stats.totalEarnings || 0).toLocaleString()}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-white/15 backdrop-blur-md border border-white/25 text-xs font-bold text-white flex-shrink-0">
            <FaWallet className="w-3.5 h-3.5 text-emerald-100" />
            <span>Wallet</span>
            <FiArrowRight className="w-3.5 h-3.5 text-emerald-100" />
          </div>
        </div>
      </button>

      {/* Compact 3-Column Operations Strip */}
      <div className="grid grid-cols-3 gap-2">
        {operationalMetrics.map((item) => {
          const IconComp = item.icon;
          return (
            <button
              key={item.title}
              type="button"
              onClick={item.onClick}
              className={`${item.cardClass} text-left rounded-xl p-2.5 border shadow-xs active:scale-[0.98] transition-all cursor-pointer hover:shadow-sm`}
            >
              <div className="flex items-center justify-between gap-1">
                <span className="text-[11px] font-semibold text-gray-500 truncate">
                  {item.title}
                </span>
                <div className={`w-6 h-6 rounded-lg flex items-center justify-center ${item.bgLight} flex-shrink-0`}>
                  <IconComp className="w-3.5 h-3.5" style={{ color: item.color }} />
                </div>
              </div>
              <div className="text-xl font-black text-gray-900 tracking-tight leading-tight mt-1">
                {item.value}
              </div>
              <div className={`text-[10px] font-medium truncate mt-0.5 ${item.title === 'Requests' && pendingCount > 0 ? 'text-rose-600 font-semibold' : 'text-gray-400'}`}>
                {item.subtitle}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
});

StatsCards.displayName = 'VendorStatsCards';

export default StatsCards;
