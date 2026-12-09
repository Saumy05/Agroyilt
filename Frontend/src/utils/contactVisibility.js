// Once a booking or job is over, the people on it no longer see each other's phone number or the exact address.
// Support and the dispute flow stay available. The server hides the same details, this only keeps the screens tidy.
const CLOSED = ['completed', 'cancelled', 'canceled', 'refunded', 'rejected'];

export const isContactHidden = (status) => CLOSED.includes(String(status || '').toLowerCase());

export const CONTACT_HIDDEN_NOTE = 'Phone number and exact address are hidden once the job is over. Need help? Contact support.';
