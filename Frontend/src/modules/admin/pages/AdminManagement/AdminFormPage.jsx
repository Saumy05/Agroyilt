import React, { useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { FiArrowLeft } from 'react-icons/fi';
import { AdminFormModal } from './index';
import { getAllAdmins } from '../../services/adminManagementService';
import { stateService } from '../../services/geoService';
import { toastManager } from '../../../../utils/toastManager';

// Full-page Create / Edit Administrator: /admin/admin-management/new and /admin/admin-management/:id/edit
const AdminFormPage = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const [query] = useSearchParams();
  const [states, setStates] = useState([]);
  const [admin, setAdmin] = useState(null);
  const [ready, setReady] = useState(!id);

  useEffect(() => {
    stateService.getAll().then((res) => setStates(res?.states || res?.data || [])).catch(() => {});
  }, []);

  useEffect(() => {
    if (!id) return;
    let alive = true;
    // The list carries each admin's stats too, which the salary tab previews
    getAllAdmins({ limit: 500 })
      .then((res) => {
        const list = res?.data || res?.admins || [];
        const found = list.find((a) => String(a._id) === String(id));
        if (!alive) return;
        if (!found) {
          toastManager.error('Admin not found');
          navigate('/admin/admin-management', { replace: true });
          return;
        }
        setAdmin({ ...found, id: found._id });
        setReady(true);
      })
      .catch(() => { toastManager.error('Could not load admin'); navigate('/admin/admin-management', { replace: true }); });
    return () => { alive = false; };
  }, [id, navigate]);

  const back = () => navigate('/admin/admin-management');

  return (
    <div className="p-4 md:p-6">
      <button onClick={back} className="mb-4 flex items-center gap-2 text-sm text-gray-500 hover:text-gray-800">
        <FiArrowLeft className="w-4 h-4" /> Back to Admin Management
      </button>
      {ready ? (
        <AdminFormModal page defaultTab={query.get('tab') === 'compensation' ? 'compensation' : 'basic'} admin={admin} states={states} onClose={back} onSave={() => {}} />
      ) : (
        <div className="py-20 text-center text-gray-400 text-sm">Loading…</div>
      )}
    </div>
  );
};

export default AdminFormPage;
