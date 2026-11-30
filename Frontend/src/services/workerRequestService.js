import api from './api';

export const workerRequestService = {
  // ── Worker (Single Requests) ───────────────────────────────────────────
  getIncomingRequests: async (status = '') => {
    const response = await api.get(`/workers/booking-requests${status ? `?status=${status}` : ''}`);
    return response.data;
  },

  respondToRequest: async (id, action, rate, message = '') => {
    const response = await api.patch(`/workers/booking-request/${id}/respond`, { action, rate, message });
    return response.data;
  },

  // ── Team Leader (Group Requests) ─────────────────────────────────────────
  getGroupRequests: async (status = '') => {
    const response = await api.get(`/workers/group-requests${status ? `?status=${status}` : ''}`);
    return response.data;
  },

  leaderRespondToRequest: async (id, action, rate, message = '') => {
    const response = await api.patch(`/workers/group-request/${id}/respond`, { action, rate, message });
    return response.data;
  },

  dispatchToMembers: async (id, memberIds = null) => {
    const payload = memberIds && Array.isArray(memberIds) && memberIds.length > 0 ? { memberIds } : {};
    const response = await api.post(`/workers/group-request/${id}/dispatch-members`, payload);
    return response.data;
  },

  getMemberResponses: async (id) => {
    const response = await api.get(`/workers/group-request/${id}/members`);
    return response.data;
  },

  leaderSelectWorkers: async (id, workerIds) => {
    const response = await api.patch(`/workers/group-request/${id}/select-workers`, { workerIds });
    return response.data;
  },

  // ── Team Member (Group Request Responses & Invites) ──────────────────────
  // includes the crews the leader already put this member on (so they can opt out before the farmer pays)
  getMemberGroupInvites: async () => {
    try {
      const response = await api.get('/workers/farmer-requests/member-invites', { params: { includeCrew: 1 } });
      return response.data;
    } catch (e) {
      const response = await api.get('/workers/group-requests/member-invites');
      return response.data;
    }
  },

  getMemberInvites: async () => {
    try {
      const response = await api.get('/workers/farmer-requests/member-invites');
      return response.data;
    } catch (e) {
      const response = await api.get('/workers/group-requests/member-invites');
      return response.data;
    }
  },

  // Team Leader adds a replacement to a crew that is short (someone opted out)
  addCrewMember: async (id, memberId) => {
    const response = await api.patch(`/workers/farmer-request/${id}/crew-add`, { memberId });
    return response.data;
  },

  memberRespondToRequest: async (id, action) => {
    try {
      const response = await api.patch(`/workers/farmer-request/${id}/member-respond`, { action });
      return response.data;
    } catch (e) {
      const response = await api.patch(`/workers/group-request/${id}/member-respond`, { action });
      return response.data;
    }
  }
};

export default workerRequestService;
