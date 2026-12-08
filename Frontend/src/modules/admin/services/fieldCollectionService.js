import api from '../../../services/api';

// Registration fees collected by admins (Site Managers) when adding farmers, workers and vendors.
export const getCollectionSummary = async () => (await api.get('/admin/field-collections')).data;
// adminId can be "me" for the logged-in admin's own ledger
export const getCollectionLedger = async (adminId, params = {}) => (await api.get(`/admin/field-collections/${adminId}`, { params })).data;
export const markCashDeposited = async (adminId, body) => (await api.post(`/admin/field-collections/${adminId}/deposit`, body)).data;
// The logged-in admin pays the registration-fee cash they hold, online (Razorpay)
export const startCashPayment = async () => (await api.post('/admin/field-collections/me/pay/initiate')).data;
export const verifyCashPayment = async (body) => (await api.post('/admin/field-collections/me/pay/verify', body)).data;
