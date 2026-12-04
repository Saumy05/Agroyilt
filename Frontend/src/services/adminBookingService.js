import api from './api';

export const adminBookingService = {
  // Get all bookings with filters and search
  getAllBookings: async (params) => {
    try {
      const response = await api.get('/admin/bookings', { params });
      return response.data;
    } catch (error) {
      throw error.response?.data || { message: 'Failed to fetch bookings' };
    }
  },

  // Get booking details by ID (supports Booking._id, WorkerBookingRequest._id, or bookingNumber)
  getBookingById: async (id) => {
    try {
      const response = await api.get(`/admin/bookings/${encodeURIComponent(id)}`);
      return response.data;
    } catch (error) {
      throw error.response?.data || { message: 'Failed to fetch booking details' };
    }
  },

  // Get booking analytics
  getAnalytics: async (filters = {}) => {
    try {
      const response = await api.get('/admin/bookings/analytics', { params: filters });
      return response.data;
    } catch (error) {
      throw error.response?.data || { message: 'Failed to fetch analytics' };
    }
  },

  // Cancel booking
  cancelBooking: async (id, reason) => {
    try {
      const response = await api.post(`/admin/bookings/${id}/cancel`, { cancellationReason: reason });
      return response.data;
    } catch (error) {
      throw error.response?.data || { message: 'Failed to cancel booking' };
    }
  },

  // Log a support/phone call note on the booking audit trail
  addSupportNote: async (id, note) => {
    try {
      const response = await api.post(`/admin/bookings/${id}/notes`, { note });
      return response.data;
    } catch (error) {
      throw error.response?.data || { message: 'Failed to save support note' };
    }
  },

  // Open a Dispute directly from Booking Details on behalf of Farmer, Worker, or Vendor
  openDispute: async (id, payload) => {
    try {
      const response = await api.post(`/admin/bookings/${id}/disputes`, payload);
      return response.data;
    } catch (error) {
      throw error.response?.data || { message: 'Failed to open dispute' };
    }
  },

  // Supervisor-only: resolve an existing dispute or run an audited booking intervention
  resolveBookingIssue: async (id, payload) => {
    try {
      const response = await api.post(`/admin/bookings/${id}/resolve`, payload);
      return response.data;
    } catch (error) {
      throw error.response?.data || { message: 'Failed to resolve booking issue' };
    }
  },

  // Get bookings with KM photos for monitoring (fraud detection)
  getBookingsWithKmPhotos: async (params) => {
    try {
      const response = await api.get('/admin/bookings', {
        params: { ...params, hasKmPhotos: true }
      });
      return response.data;
    } catch (error) {
      throw error.response?.data || { message: 'Failed to fetch KM photo bookings' };
    }
  }
};
