import api from './api';

// Admin review of vendor offers.
const adminVendorOfferService = {
  list: async (params) => (await api.get('/admin/vendor-offers', { params })).data,
  approve: async (id) => (await api.patch(`/admin/vendor-offers/${id}/approve`)).data,
  reject: async (id, reason) => (await api.patch(`/admin/vendor-offers/${id}/reject`, { reason })).data,
  end: async (id) => (await api.patch(`/admin/vendor-offers/${id}/end`)).data,
  bookings: async (id) => (await api.get(`/admin/vendor-offers/${id}/bookings`)).data
};

export default adminVendorOfferService;
