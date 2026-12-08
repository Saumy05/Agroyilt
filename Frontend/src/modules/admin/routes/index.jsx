import React, { lazy, Suspense } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import AdminLayout from '../components/layout/AdminLayout';
import ProtectedRoute from '../../../components/auth/ProtectedRoute';
import PublicRoute from '../../../components/auth/PublicRoute';
import ErrorBoundary from '../components/common/ErrorBoundary';
import PermissionRoute from '../components/common/PermissionRoute';
import useAppNotifications from '../../../hooks/useAppNotifications.jsx';
import { importOrReload } from '../../../utils/importOrReload';

// Login page (not lazy loaded for faster initial access)
import Login from '../pages/login';

const lazyPage = (importFunc) => lazy(() => importOrReload(importFunc));

// Lazy load admin pages for code splitting
const Dashboard = lazyPage(() => import('../pages/Dashboard'));
const Settings = lazyPage(() => import('../pages/Settings'));
const UserCategories = lazyPage(() => import('../pages/UserCategories'));
const Users = lazyPage(() => import('../pages/Users'));
const Workers = lazyPage(() => import('../pages/Workers'));
const Vendors = lazyPage(() => import('../pages/Vendors'));
const Bookings = lazyPage(() => import('../pages/Bookings'));
const BookingTracking = lazyPage(() => import('../pages/Bookings/Tracking'));
const BookingNotifications = lazyPage(() => import('../pages/Bookings/BookingNotifications'));
const BookingKmPhotos = lazyPage(() => import('../pages/Bookings/BookingKmPhotos'));
const BookingDetailsPage = lazyPage(() => import('../pages/Bookings/BookingDetailsPage'));
const KycVerification = lazyPage(() => import('../pages/Users/KycVerification'));
const Payments = lazyPage(() => import('../pages/Payments'));
const Reports = lazyPage(() => import('../pages/Reports'));
const Notifications = lazyPage(() => import('../pages/Notifications'));

const Withdrawals = lazyPage(() => import('../pages/Withdrawals'));
const Settlements = lazyPage(() => import('../pages/Settlements'));
const WorkerDues = lazyPage(() => import('../pages/Settlements/WorkerDues'));
const VendorWallets = lazyPage(() => import('../pages/Vendors/VendorWallets'));
const VendorIncentives = lazyPage(() => import('../pages/Vendors/VendorIncentives'));
const Reviews = lazyPage(() => import('../pages/Reviews'));
const Products = lazyPage(() => import('../pages/Products'));
import { SOIL_TESTING_ENABLED } from '../../../utils/featureFlags';
const SoilTesting = lazyPage(() => import('../pages/SoilTesting'));
const LandLeases = lazyPage(() => import('../pages/LandLeases'));
const Agreements = lazyPage(() => import('../pages/Agreements'));
const AgreementDetail = lazyPage(() => import('../pages/Agreements/AgreementDetail'));
const Disputes = lazyPage(() => import('../pages/Disputes'));
const WebsiteSettings = lazyPage(() => import('../pages/WebsiteSettings'));
const EquipmentApproval = lazyPage(() => import('../pages/EquipmentApproval'));
const Support = lazyPage(() => import('../pages/Support'));
const Referrals = lazyPage(() => import('../pages/Referrals'));
const Coupons = lazyPage(() => import('../pages/Settings/Coupons'));
const VendorOffers = lazyPage(() => import('../pages/VendorOffers'));
const KisanSuvidha = lazyPage(() => import('../pages/KisanSuvidha'));


const AdminManagement = lazyPage(() => import('../pages/AdminManagement'));
const AuditLogPage = lazyPage(() => import('../pages/AdminManagement/AdminSubPages').then((m) => ({ default: m.AuditLogPage })));
const AdminPeoplePage = lazyPage(() => import('../pages/AdminManagement/AdminSubPages').then((m) => ({ default: m.AdminPeoplePage })));
const AdminFormPage = lazyPage(() => import('../pages/AdminManagement/AdminFormPage'));
const Roles = lazyPage(() => import('../pages/Roles'));
const FieldCollections = lazyPage(() => import('../pages/FieldCollections'));
const MySalary = lazyPage(() => import('../pages/MySalary'));
const GeographicManagement = lazyPage(() => import('../pages/Geographic'));

// Loading fallback component
import LogoLoader from '../../../components/common/LogoLoader';

const LoadingFallback = () => (
  <LogoLoader />
);

const AdminRoutes = () => {
  // Enable global notifications for admin
  // Global notifications are now handled by SocketProvider at App level
  // useAppNotifications('admin');

  return (
    <ErrorBoundary>
      <Suspense fallback={<LoadingFallback />}>
        <Routes>
          {/* Login route - outside of layout (public) */}
          <Route path="/login" element={<PublicRoute userType="admin"><Login /></PublicRoute>} />

          {/* Protected routes - inside layout */}
          <Route path="/" element={
            <ProtectedRoute userType="admin">
              <AdminLayout />
            </ProtectedRoute>
          }>
            <Route index element={<Navigate to="dashboard" replace />} />
            <Route path="dashboard" element={<Dashboard />} />
            {/* Farmers, Workers, Vendors and Bookings need the matching role permission (same keys the server checks) */}
            <Route path="users/*" element={<PermissionRoute anyOf={['users.view']}><Users /></PermissionRoute>} />
            <Route path="workers/*" element={<PermissionRoute anyOf={['workers.view']}><Workers /></PermissionRoute>} />
            <Route path="vendors/*" element={<PermissionRoute anyOf={['vendors.view', 'payments.view']}><Vendors /></PermissionRoute>} />
            <Route path="vendor-wallets" element={<PermissionRoute anyOf={['vendors.view', 'settlements.view', 'payments.view']}><VendorWallets initialRole="vendor" /></PermissionRoute>} />
            <Route path="worker-wallets" element={<PermissionRoute anyOf={['workers.view', 'settlements.view', 'payments.view']}><VendorWallets initialRole="worker" /></PermissionRoute>} />
            <Route path="user-wallets" element={<PermissionRoute anyOf={['users.view', 'settlements.view', 'payments.view']}><VendorWallets initialRole="user" /></PermissionRoute>} />
            <Route path="bookings" element={<PermissionRoute anyOf={['bookings.view']}><Bookings /></PermissionRoute>} />
            <Route path="bookings/:id" element={<PermissionRoute anyOf={['bookings.view', 'disputes.view']}><BookingDetailsPage /></PermissionRoute>} />
            <Route path="bookings/tracking" element={<PermissionRoute anyOf={['bookings.view']}><BookingTracking /></PermissionRoute>} />
            <Route path="bookings/notifications" element={<PermissionRoute anyOf={['bookings.view']}><BookingNotifications /></PermissionRoute>} />
            <Route path="bookings/km-photos" element={<PermissionRoute anyOf={['bookings.view']}><BookingKmPhotos /></PermissionRoute>} />
            <Route path="users/kyc" element={<PermissionRoute anyOf={['users.view']}><KycVerification /></PermissionRoute>} />
            <Route path="equipment-catalog/*" element={<UserCategories />} />
            <Route path="equipment-approvals/*" element={<EquipmentApproval />} />
            <Route path="payments/*" element={<Payments />} />
            <Route path="reports/*" element={<Reports />} />
            <Route path="notifications/*" element={<Notifications />} />

            <Route path="plans" element={<Navigate to="/admin/dashboard" replace />} />
            <Route path="reviews" element={<Reviews />} />
            <Route path="products" element={<Products />} />
            <Route path="soil-tests" element={SOIL_TESTING_ENABLED ? <SoilTesting /> : <Navigate to="/admin/dashboard" replace />} />
            <Route path="land-leases" element={<LandLeases />} />
            <Route path="agreements" element={<Agreements />} />
            <Route path="agreements/:id" element={<AgreementDetail />} />
            <Route path="disputes" element={<Disputes />} />
            <Route path="withdrawals" element={<Withdrawals />} />
            <Route path="withdrawals/*" element={<Withdrawals />} />
            <Route path="settlements/worker-dues" element={<WorkerDues />} />
            <Route path="settlements/*" element={<Settlements />} />
            <Route path="manage-website/*" element={<WebsiteSettings />} />
            <Route path="kisan-suvidha" element={<KisanSuvidha />} />
            <Route path="support" element={<Support />} />
            <Route path="referrals" element={<Referrals />} />
            <Route path="coupons" element={<Coupons />} />
            <Route path="vendor-offers" element={<VendorOffers />} />
            <Route path="settings/*" element={<Settings />} />
            <Route path="admin-management" element={<AdminManagement />} />
            <Route path="admin-management/audit-log" element={<AuditLogPage />} />
            <Route path="admin-management/:id/people" element={<AdminPeoplePage />} />
            <Route path="admin-management/new" element={<AdminFormPage />} />
            <Route path="admin-management/:id/edit" element={<AdminFormPage />} />
            <Route path="roles" element={<Roles />} />
            <Route path="field-collections" element={<FieldCollections />} />
            <Route path="admin-salaries" element={<Navigate to="/admin/admin-management" replace />} />
            <Route path="admin-payroll" element={<Navigate to="/admin/admin-management" replace />} />
            <Route path="my-salary" element={<MySalary />} />
            <Route path="geographic-management" element={<GeographicManagement />} />
          </Route>
        </Routes>
      </Suspense>
    </ErrorBoundary>
  );
};

export default AdminRoutes;

