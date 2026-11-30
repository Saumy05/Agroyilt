import api from './api';

// A vendor's own offers (discounts the vendor pays for). New and edited offers wait for admin approval.
const vendorOfferService = {
  list: async () => (await api.get('/vendors/offers')).data,
  create: async (data) => (await api.post('/vendors/offers', data)).data,
  update: async (id, data) => (await api.put(`/vendors/offers/${id}`, data)).data,
  pause: async (id) => (await api.patch(`/vendors/offers/${id}/pause`)).data,
  resume: async (id) => (await api.patch(`/vendors/offers/${id}/resume`)).data,
  end: async (id) => (await api.patch(`/vendors/offers/${id}/end`)).data,
  remove: async (id) => (await api.delete(`/vendors/offers/${id}`)).data
};

export default vendorOfferService;
