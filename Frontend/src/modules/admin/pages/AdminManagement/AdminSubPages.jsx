import React, { useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { FiArrowLeft } from 'react-icons/fi';
import { AuditLogDrawer, AdminPeopleDetailModal } from './index';
import { getAllAdmins } from '../../services/adminManagementService';
import { toastManager } from '../../../../utils/toastManager';

const Shell = ({ children }) => {
  const navigate = useNavigate();
  return (
    <div className="p-4 md:p-6">
      <button onClick={() => navigate('/admin/admin-management')} className="mb-4 flex items-center gap-2 text-sm text-gray-500 hover:text-gray-800">
        <FiArrowLeft className="w-4 h-4" /> Back to Admin Management
      </button>
      {children}
    </div>
  );
};

// /admin/admin-management/audit-log  (optionally ?adminId=...&name=... for one admin's actions)
export const AuditLogPage = () => {
  const navigate = useNavigate();
  const [q] = useSearchParams();
  return (
    <Shell>
      <AuditLogDrawer page adminId={q.get('adminId') || ''} adminName={q.get('name') || ''} onClose={() => navigate('/admin/admin-management')} />
    </Shell>
  );
};

// /admin/admin-management/:id/people  (everyone this admin added)
export const AdminPeoplePage = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const [admin, setAdmin] = useState(null);

  useEffect(() => {
    let alive = true;
    getAllAdmins({ limit: 500 })
      .then((res) => {
        const found = (res?.data || []).find((a) => String(a._id) === String(id));
        if (!alive) return;
        if (!found) { toastManager.error('Admin not found'); navigate('/admin/admin-management', { replace: true }); return; }
        setAdmin(found);
      })
      .catch(() => { toastManager.error('Could not load admin'); navigate('/admin/admin-management', { replace: true }); });
    return () => { alive = false; };
  }, [id, navigate]);

  return (
    <Shell>
      {admin
        ? <AdminPeopleDetailModal page admin={admin} onClose={() => navigate('/admin/admin-management')} />
        : <div className="py-20 text-center text-gray-400 text-sm">Loading…</div>}
    </Shell>
  );
};
