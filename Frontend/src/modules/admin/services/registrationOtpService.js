import api from '../../../services/api';

// Phone check while an admin adds a farmer (USER), worker (WORKER) or equipment owner (VENDOR).
export const sendRegistrationOtp = async (phone, role) => (await api.post('/admin/registration-otp/send', { phone, role })).data;
export const verifyRegistrationOtp = async (phone, role, otp) => (await api.post('/admin/registration-otp/verify', { phone, role, otp })).data;
