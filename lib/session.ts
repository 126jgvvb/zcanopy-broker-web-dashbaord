export interface BrokerSessionData {
  id?: string;
  token?: string;
  email?: string;
  username?: string;
  brokerCode?: string;
  customerId?: string;
  role?: string;
  [key: string]: unknown;
}

/**
 * Every broker sign-in path (password, Google and the customer-upgrade
 * handoff) writes the same localStorage keys read by DashboardShell.
 */
export function saveBrokerSession(data: BrokerSessionData) {
  const token = data.token || (data as { accessToken?: string }).accessToken;
  if (!token) {
    throw new Error('Broker session token is missing');
  }

  localStorage.setItem('zcanopy_token', token);
  localStorage.setItem('zcanopy_role', 'broker');
  localStorage.setItem('zcanopy_user', JSON.stringify({ ...data, token }));
}
