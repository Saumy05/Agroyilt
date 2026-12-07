import { useState, useEffect } from 'react';
import { FiMenu, FiBell, FiLogOut } from 'react-icons/fi';
import { useLocation, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import Button from '../Button';
import NotificationWindow from './NotificationWindow';
import AdminSearch from './AdminSearch';
import { adminAuthService } from '../../../../services/authService';
import authStorage from '../../../../utils/authStorage';
import LogoutModal from '../../../../components/common/LogoutModal';
import LanguageSelector from '../../../../components/common/LanguageSelector';
import { refreshAdminCounts } from '../../utils/adminCounts';

const AdminHeader = ({ onMenuClick }) => {
  const location = useLocation();
  const navigate = useNavigate();
  const [showNotifications, setShowNotifications] = useState(false);
  const [showLogoutModal, setShowLogoutModal] = useState(false);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [adminData, setAdminData] = useState(null);

  useEffect(() => {
    const data = authStorage.getUserData('admin');
    if (data) {
      setAdminData(data);
    }
  }, []);

  const handleLogout = async () => {
    setIsLoggingOut(true);
    try {
      await adminAuthService.logout();
      toast.success('Logged out successfully');
      navigate('/admin/login', { replace: true });
    } catch (error) {
      console.error('Logout error:', error);
      // Even if API call fails, clear session and redirect
      authStorage.clearAllAuthData();
      toast.success('Logged out successfully');
      navigate('/admin/login', { replace: true });
    } finally {
      setIsLoggingOut(false);
      setShowLogoutModal(false);
    }
  };

  const toggleNotifications = () => {
    setShowNotifications(!showNotifications);
  };

  // Get page info from pathname
  const getPageInfo = (pathname) => {
    const mappings = [
      { path: '/admin/dashboard', title: 'Dashboard', description: "Welcome back! Here's your business overview." },
      { path: '/admin/users/all', title: 'All Farmers', description: 'Manage registered farmers and their activity' },
      { path: '/admin/users/bookings', title: 'Farmer Bookings', description: 'Track farmer booking history' },
      { path: '/admin/users/analytics', title: 'Farmer Analytics', description: 'Analyze farmer behavior and growth' },
      { path: '/admin/users/registration-fees', title: 'Farmer Registration Fees', description: 'Monitor and track registration fee payments from farmers' },
      { path: '/admin/users/transactions', title: 'Farmer Transactions', description: 'Monitor farmer financial transactions' },
      { path: '/admin/users', title: 'Farmers', description: 'Manage registered farmers and their activity' },
      { path: '/admin/workers/all', title: 'All Workers', description: 'Manage farm workers and team leaders' },
      { path: '/admin/workers/bookings', title: 'Worker Bookings', description: 'Track worker booking assignments' },
      { path: '/admin/workers/analytics', title: 'Worker Analytics', description: 'Analyze farm worker metrics' },
      { path: '/admin/workers/registration-fees', title: 'Worker Registration Fees', description: 'Monitor registration fee payments from workers' },
      { path: '/admin/workers', title: 'Workers', description: 'Manage farm workers, team leaders, and registrations' },
      { path: '/admin/vendors/all', title: 'All Vendors', description: 'Manage vendors and their activity' },
      { path: '/admin/vendors/analytics', title: 'Vendor Analytics', description: 'Analyze vendor performance' },
      { path: '/admin/vendors/bookings', title: 'Vendor Bookings', description: 'Track vendor booking history' },
      { path: '/admin/vendors/payments', title: 'Vendor Payments', description: 'Manage vendor earnings and payouts' },
      { path: '/admin/vendors/registration-fees', title: 'Vendor Registration Fees', description: 'Monitor registration fee payments from vendors' },
      { path: '/admin/vendors', title: 'Vendors', description: 'Manage vendor registrations and performance' },
      { path: '/admin/bookings', title: 'Bookings', description: 'Track and manage agriculture equipment bookings' },
      { path: '/admin/bookings/notifications', title: 'Order Notifications', description: 'Track booking alerts and updates' },
      { path: '/admin/equipment-catalog', title: 'Catalog Setup', description: 'Set up machinery categories, types and brands' },
      { path: '/admin/payments/users', title: 'Farmer Transactions', description: 'Monitor farmer financial transactions' },
      { path: '/admin/payments/workers', title: 'Worker Payments', description: 'Monitor farm worker earnings, payouts, and settlements' },
      { path: '/admin/payments/vendors', title: 'Vendor Transactions', description: 'Monitor vendor earnings and payouts' },
      { path: '/admin/payments/revenue', title: 'Admin Revenue', description: 'Track platform commissions and income' },
      { path: '/admin/payments/reports', title: 'Payment Report', description: 'Analyze payment data and financial insights' },
      { path: '/admin/payments', title: 'Payments & Settlements', description: 'Monitor transactions and revenue' },
      { path: '/admin/reports', title: 'Reports', description: 'Analyze platform performance with data insights' },
      { path: '/admin/notifications', title: 'Notifications', description: 'Stay updated with platform activities' },
      { path: '/admin/settings', title: 'Settings', description: 'Configure platform preferences' },
      { path: '/admin/withdrawals', title: 'Withdrawals', description: 'Manage and process payout requests for Farmers, Vendors, and Workers' },
      { path: '/admin/settlements/pending', title: 'Pending Settlements', description: 'Review and approve owner cash settlements' },
      { path: '/admin/settlements/vendors', title: 'Vendor Balances', description: 'Monitor vendor dues and credit limits' },
      { path: '/admin/settlements/history', title: 'Settlement History', description: 'View past transaction records' },
      { path: '/admin/settlements', title: 'Settlements', description: 'Manage financial settlements' },
      { path: '/admin/reviews', title: 'Reviews', description: 'Manage platform reviews and ratings' },
      { path: '/admin/disputes', title: 'Disputes', description: 'Review and resolve complaints from Farmers and Vendors' },
      { path: '/admin/products', title: 'Machinery Listings', description: 'View and manage listed tractors, harvesters and other machinery' },
      { path: '/admin/land-leases', title: 'Land Leases', description: 'Monitor land lease listings, rent payments and commission' },
      { path: '/admin/agreements', title: 'Lease Agreements', description: 'Track signing status, audit trails and disputes, and manage the agreement wording' },
      { path: '/admin/soil-tests', title: 'Soil Testing', description: 'Manage and monitor soil testing requests' },
      { path: '/admin/roles', title: 'Roles', description: 'Save sets of permissions (Support Agent, Site Manager…) and reuse them when creating admins' },
      { path: '/admin/field-collections', title: 'Field Collections', description: 'Registration fees collected by Site Managers, and the cash they still hold' },
      { path: '/admin/admin-management', title: 'Admin Management', description: 'Configure admins, track lead attribution & record monthly salary' },
      { path: '/admin/equipment-approvals', title: 'Machinery Approvals', description: 'Review and approve machinery listings submitted by vendors' },
      { path: '/admin/vendor-offers', title: 'Vendor Offers', description: 'Approve, reject or stop the discounts vendors run on their own machines' },
    ];

    const match = mappings.find(m => pathname === m.path || pathname.startsWith(m.path + '/'));

    if (match) return match;

    const rawPath = pathname.split('/').filter(Boolean).pop() || 'dashboard';
    const formattedTitle = rawPath
      .split('-')
      .map(w => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
    return {
      title: formattedTitle,
      description: `Manage your ${formattedTitle.toLowerCase()} here.`
    };
  };

  const { title, description } = getPageInfo(location.pathname);

  // Notification Logic
  const [notifications, setNotifications] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);

  const fetchNotifications = async () => {
    try {
      // Import api dynamically if needed or just use fetch with auth headers
      // Since we don't have api imported, let's use adminAuthService's axios instance if available, or just fetch
      // Assuming api.js handles interceptors. Let's import api at top.
      const { default: api } = await import('../../../../services/api');
      const res = await api.get('/notifications/admin');
      if (res.data.success) {
        setNotifications(res.data.data);
        setUnreadCount(res.data.unreadCount);
      }
    } catch (error) {
      console.error('Failed to fetch notifications:', error);
    }
  };

  useEffect(() => {
    fetchNotifications();
    const handleUpdate = () => fetchNotifications();
    window.addEventListener('adminNotificationsUpdated', handleUpdate);
    // Poll every 30 seconds as fallback
    const interval = setInterval(fetchNotifications, 30000);
    return () => {
      window.removeEventListener('adminNotificationsUpdated', handleUpdate);
      clearInterval(interval);
    };
  }, []);

  const handleMarkAsRead = async (id) => {
    try {
      const { default: api } = await import('../../../../services/api');
      await api.put(`/notifications/${id}/read`);
      // Optimistic update
      setNotifications(prev => prev.map(n => n._id === id ? { ...n, isRead: true } : n));
      setUnreadCount(prev => Math.max(0, prev - 1));
      refreshAdminCounts();
    } catch (error) {
      console.error('Error marking as read:', error);
    }
  };

  const handleMarkAllAsRead = async () => {
    try {
      const { default: api } = await import('../../../../services/api');
      await api.put(`/notifications/read-all`);
      setNotifications(prev => prev.map(n => ({ ...n, isRead: true })));
      setUnreadCount(0);
      refreshAdminCounts();
    } catch (error) {
      console.error('Error marking all as read:', error);
    }
  };

  const handleDelete = async (id) => {
    try {
      const { default: api } = await import('../../../../services/api');
      await api.delete(`/notifications/${id}`);
      setNotifications(prev => prev.filter(n => n._id !== id));
      refreshAdminCounts();
      // If deleted was unread, decrease count? We don't know easily without checking.
      // Ideally re-fetch or check current state
      fetchNotifications();
    } catch (error) {
      console.error('Error deleting notification:', error);
    }
  };

  return (
    <header
      className="bg-white fixed top-0 left-0 right-0 z-30 transition-all duration-300 lg:left-[278px] border-b border-gray-100 shadow-sm"
      style={{
        paddingTop: 'env(safe-area-inset-top, 0px)',
      }}
    >
      <div className="flex items-center justify-between px-4 lg:px-6 py-6">
        {/* Left: Menu Button & Page Title */}
        <div className="flex items-center gap-2 sm:gap-4 min-w-0 md:flex-1">
          <Button
            onClick={onMenuClick}
            variant="icon"
            className="lg:hidden text-gray-700 shrink-0"
            icon={FiMenu}
          />
          <div className="min-w-0">
            <h1 className="text-lg sm:text-2xl font-bold text-gray-800 mb-0.5 sm:mb-1 truncate">{title}</h1>
            <p className="text-[10px] sm:text-xs text-gray-500 font-medium truncate hidden sm:block">{description}</p>
          </div>
        </div>

        {/* Center: Page search */}
        <div className="flex-1 flex justify-center px-4">
          <AdminSearch />
        </div>

        {/* Right: Notifications & Logout */}
        <div className="flex items-center gap-3 md:gap-4">
          <LanguageSelector variant="subtle" className="hidden sm:inline-block" />
          {/* Notifications */}
          <div className="relative">
            <button
              data-notification-button
              onClick={() => navigate('/admin/notifications')}
              aria-label="Notifications"
              className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-gray-50 hover:bg-gray-100 border border-gray-200/80 flex items-center justify-center text-gray-700 transition-all shadow-2xs group relative"
            >
              <FiBell className="text-lg text-gray-700 group-hover:scale-110 transition-transform" />
              {unreadCount > 0 && (
                <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] bg-red-500 rounded-full text-[10px] text-white flex items-center justify-center font-black border-2 border-white pointer-events-none px-1 shadow-2xs animate-pulse">
                  {unreadCount > 99 ? '99+' : unreadCount}
                </span>
              )}
            </button>
          </div>

          {/* Admin Profile Section */}
          <div
            onClick={() => navigate('/admin/settings')}
            className="flex items-center gap-2.5 px-2 py-1.5 rounded-xl hover:bg-gray-50 transition-all cursor-pointer group"
          >
            <div className="flex flex-col items-end hidden md:flex">
              <span className="text-[13px] font-extrabold text-gray-800 leading-tight">{adminData?.name || 'Admin'}</span>
              <span className="text-[9px] text-gray-500 font-medium">{adminData?.email || 'Administrator'}</span>
            </div>
            <div className="w-9 h-9 rounded-full bg-blue-600 flex items-center justify-center text-white text-sm font-bold shadow-lg shadow-blue-600/20 group-hover:scale-105 transition-transform border-2 border-white">
              {adminData?.name ? adminData.name.charAt(0).toUpperCase() : 'A'}
            </div>
          </div>

          {/* Logout Button */}
          <Button
            onClick={() => setShowLogoutModal(true)}
            variant="ghost"
            icon={FiLogOut}
            size="sm"
            className="text-gray-600 hover:bg-red-50 hover:text-red-600 hover:border-red-200 border border-gray-200 ml-1 px-2 sm:px-3"
          >
            <span className="hidden sm:inline">Logout</span>
          </Button>
        </div>
      </div>

      {/* Logout Confirmation Modal */}
      <LogoutModal
        isOpen={showLogoutModal}
        onClose={() => !isLoggingOut && setShowLogoutModal(false)}
        onConfirm={handleLogout}
        isLoading={isLoggingOut}
        userName={adminData?.name || adminData?.email}
        role="Admin"
      />
    </header>
  );
};

export default AdminHeader;

