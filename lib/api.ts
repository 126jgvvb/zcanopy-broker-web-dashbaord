import { decryptResponse } from './crypto';

const API_BASE = process.env.NEXT_PUBLIC_API_BASE || 'http://localhost:4000/api';

export interface LandlordVerificationStatus {
  status: 'unsubmitted' | 'pending' | 'approved' | 'rejected';
  instrumentNumber?: string | null;
  rejectionReason?: string | null;
  submittedAt?: string | null;
  verificationId?: string | null;
  needsLandlordAuthorization?: boolean;
  landlordPhoneMasked?: string | null;
  landlord?: {
    fullName?: string;
    nin?: string;
    mzoDistrict?: string;
    tenureType?: string;
  } | null;
}

export interface VerifiedLandlord {
  verificationId: string;
  fullName: string;
  ninMasked: string;
  mzoDistrict: string;
  tenureType: string;
  verifiedAt?: string;
}

export interface PresignResponse {
  uploadUrl: string;
  key: string;
  publicUrl: string;
}

function buildApiUrl(path: string): string {
  return `${API_BASE}${path}`;
}

async function parseJsonResponse(res: Response): Promise<any> {
  const text = await res.text();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed.encrypted ? decryptResponse(parsed) : parsed;
  } catch {
    return text;
  }
}

async function getUploadPresignedUrl(filename: string, contentType: string, folder = 'properties'): Promise<PresignResponse> {
  const res = await fetch(buildApiUrl('/upload/presign'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename, contentType, folder }),
    cache: 'no-store',
  });

  if (!res.ok) {
    throw new Error(`Failed to get upload URL: ${res.status}`);
  }

  return parseJsonResponse(res) as Promise<PresignResponse>;
}

const VIDEO_FILE_PATTERN =
  /\.(mp4|m4v|mov|webm|3gp|3g2|avi|mkv|mts|m2ts|wmv|flv|ogv|mpeg|mpg)$/i;
const TRANSCODE_POLL_INTERVAL_MS = 3000;
// The server may keep working after this, and because it replaces the object
// in place the original URL still ends up pointing at the optimised file.
const TRANSCODE_TIMEOUT_MS = 5 * 60 * 1000;

function isVideoUpload(file: File): boolean {
  return file.type?.startsWith('video/') || VIDEO_FILE_PATTERN.test(file.name);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function parseUploadJson<T>(res: Response): Promise<T | null> {
  const text = await res.text();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return (parsed?.encrypted ? await decryptResponse(parsed) : parsed) as T;
  } catch {
    return null;
  }
}

/**
 * Ask the gateway to re-encode an uploaded video in the background, then wait
 * for it to finish. Always resolves to a usable URL: if transcoding fails or
 * takes too long we keep the original upload rather than breaking the flow.
 */
async function waitForVideoTranscode(key: string, fallbackUrl: string): Promise<string> {
  if (!key) return fallbackUrl;

  try {
    const startRes = await fetch(buildApiUrl('/upload/transcode'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }),
      cache: 'no-store',
    });
    if (!startRes.ok) return fallbackUrl;

    const started = await parseUploadJson<{ jobId?: string; status?: string; publicUrl?: string | null }>(startRes);
    if (started?.status === 'done' && started.publicUrl) return started.publicUrl;
    if (!started?.jobId) return fallbackUrl;

    const deadline = Date.now() + TRANSCODE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await delay(TRANSCODE_POLL_INTERVAL_MS);

      const statusRes = await fetch(
        buildApiUrl(`/upload/transcode/${encodeURIComponent(started.jobId)}`),
        { cache: 'no-store' },
      );
      if (statusRes.status === 404) return fallbackUrl;
      if (!statusRes.ok) continue;

      const job = await parseUploadJson<{ status?: string; publicUrl?: string | null }>(statusRes);
      if (!job) continue;
      if (job.status === 'done') return job.publicUrl || fallbackUrl;
      if (job.status === 'failed') return fallbackUrl;
    }
  } catch {
    // Fall through to the original upload.
  }

  return fallbackUrl;
}

/**
 * PUT the file with upload progress callbacks. Uses XMLHttpRequest because
 * fetch does not surface upload progress in the browser. Network failures
 * reject with a TypeError carrying "fetch" so the caller's fallback
 * detection (proxy upload) keeps working.
 */
function putWithProgress(
  url: string,
  file: File,
  onProgress: (percent: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url, true);
    xhr.setRequestHeader('Content-Type', file.type);
    xhr.timeout = 10 * 60 * 1000; // 10 minutes for very large videos
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.min(100, Math.max(0, Math.round((event.loaded / event.total) * 100))));
      }
    };
    xhr.upload.onload = () => onProgress(100);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
      } else {
        reject(new Error(`Upload failed: ${xhr.status}`));
      }
    };
    xhr.onerror = () => reject(new TypeError('fetch failed'));
    xhr.ontimeout = () => reject(new TypeError('fetch failed'));
    xhr.send(file);
  });
}

export async function uploadToSpaces(
  file: File,
  folder = 'properties',
  onProgress?: (percent: number) => void,
): Promise<string> {
  // Compress/resize phone captures (and convert to WebP) before they leave the
  // device. Videos pass through unchanged; their poster frame is generated
  // separately for previews.
  const { optimizeImageFile } = await import('./mediaOptimization');
  const uploadFile = await optimizeImageFile(file);
  const isVideo = isVideoUpload(file);

  try {
    const { uploadUrl, publicUrl, key } = await getUploadPresignedUrl(
      uploadFile.name,
      uploadFile.type,
      folder,
    );

    if (!uploadUrl) {
      throw new Error('Missing upload URL from presign response');
    }

    if (onProgress) {
      await putWithProgress(uploadUrl, uploadFile, onProgress);
    } else {
      const res = await fetch(uploadUrl, {
        method: 'PUT',
        body: uploadFile,
        headers: {
          'Content-Type': uploadFile.type,
        },
      });

      if (!res.ok) {
        throw new Error(`Upload failed: ${res.status}`);
      }
    }

    // Phone videos are often 15-30 MB with an unbounded bitrate, which buffers
    // badly on mobile data. The gateway re-encodes them to a sane H.264/AAC MP4
    // and replaces the object in place.
    return isVideo ? waitForVideoTranscode(key, publicUrl) : publicUrl;
  } catch (error) {
    if (error instanceof TypeError && error.message.includes('fetch')) {
      const proxied = await uploadToSpacesViaProxy(uploadFile, folder);
      return isVideo
        ? waitForVideoTranscode(proxied.key, proxied.publicUrl)
        : proxied.publicUrl;
    }
    throw error;
  }
}

async function uploadToSpacesViaProxy(
  file: File,
  folder = 'properties',
): Promise<{ key: string; publicUrl: string }> {
  const formData = new FormData();
  formData.append('file', file);

  const res = await fetch(`${buildApiUrl('/upload/proxy')}?folder=${encodeURIComponent(folder)}`, {
    method: 'POST',
    body: formData,
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Proxy upload failed: ${res.status} - ${text}`);
  }

  const data = await res.json();
  return { key: data.key, publicUrl: data.publicUrl };
}

export async function uploadMultipleToSpaces(files: File[], folder = 'properties'): Promise<string[]> {
  const results: string[] = [];
  for (const file of files) {
    const publicUrl = await uploadToSpaces(file, folder);
    results.push(publicUrl);
  }
  return results;
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
  token?: string | null;
  sessionId?: string | null;
  query?: Record<string, string | number | boolean | undefined>;
  fallback?: unknown;
  skipSessionHeader?: boolean;
}

function buildUrl(path: string, query?: RequestOptions['query']): string {
  const url = new URL(`${API_BASE}${path}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }
  }
  return url.toString();
}

function shouldUseFallback(err: unknown): boolean {
  if (!(err instanceof ApiError)) return true;
  return err.status >= 500 || err.status === 0;
}

export type AuthErrorKind = 'credentials' | 'network' | 'server' | 'unknown';

const CREDENTIAL_HINTS = [
  'invalid',
  'incorrect',
  'wrong',
  'unauthorized',
  'not found',
  'does not exist',
  'deactivated',
  'not verified',
  'no such',
];

export function classifyAuthError(err: unknown): AuthErrorKind {
  if (err instanceof ApiError) {
    const msg = err.message.toLowerCase();
    const isCredentialHint = CREDENTIAL_HINTS.some((hint) => msg.includes(hint));
    if (isCredentialHint) return 'credentials';
    if (err.status >= 500) return 'server';
    if (err.status === 0) return 'network';
    if (err.status === 400 || err.status === 401 || err.status === 403) return 'credentials';
    return 'unknown';
  }
  if (err instanceof TypeError) return 'network';
  return 'unknown';
}

export function authErrorMessage(err: unknown, subject = 'email or password'): string {
  const kind = classifyAuthError(err);
  if (kind === 'network') {
    return 'Unable to reach our servers. Please check your internet connection and try again.';
  }
  if (kind === 'server') {
    return 'Our servers are unavailable right now. Please try again in a few moments.';
  }
  if (kind === 'credentials') {
    return `Invalid ${subject}. Please check your details and try again.`;
  }
  return err instanceof Error && err.message ? err.message : 'Something went wrong. Please try again.';
}

/**
 * Mock fallbacks are a development convenience only.
 *
 * In production a failed request must surface the error instead of being
 * replaced by fake data: a faked "Withdrawal initiated" with a made-up
 * balance once hid a failed payout from the broker, and a faked "Verified"
 * response can make a broker believe they were approved when the server
 * never approved them.
 */
function mockFallbackAllowed(): boolean {
  return process.env.NODE_ENV === 'development';
}

/**
 * The mock catalogue is a development convenience only, so it is loaded on
 * demand: it never reaches the production bundle.
 */
async function mockCatalogue() {
  const { mockData } = await import('./mockData');
  return mockData;
}

export async function apiFetch<T = unknown>(
  path: string,
  { method = 'GET', body, token, sessionId, query, fallback, skipSessionHeader }: RequestOptions = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (sessionId && !skipSessionHeader) {
    headers['x-session-id'] = sessionId;
  } else if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  try {
    const res = await fetch(buildUrl(path, query), {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });

    let data: Record<string, unknown> | string | null = null;
    const text = await res.text();
    if (text) {
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        data = parsed.encrypted ? await decryptResponse(parsed) : parsed;
      } catch {
        data = text;
      }
    }

    if (!res.ok) {
      const message =
        (data && typeof data === 'object' && ((data as Record<string, unknown>).message || (data as Record<string, unknown>).error)) ||
        `Request failed with status ${res.status}`;
      throw new ApiError(message as string, res.status);
    }

    return data as T;
  } catch (err) {
    if (fallback !== undefined && mockFallbackAllowed() && shouldUseFallback(err)) {
      if (typeof console !== 'undefined') {
        console.warn(
          `[api] Server request to "${path}" failed (${err instanceof ApiError ? err.status : 'network error'}). Falling back to mock data (development only).`,
        );
      }
      return fallback as T;
    }
    throw err;
  }
}

export const webApi = {
  // Auth calls intentionally have no mock fallback: shouldUseFallback treats a
  // network error or 5xx as mockable, which would hand back a fake session and
  // sign the user in with no error shown at all.
  login: (email: string, password: string, type: 'admin' | 'broker' | 'customer' = 'broker') =>
    apiFetch<{ id: string; username: string; email: string; role: string; token: string; brokerCode: string }>(
      '/web/auth/login',
      { method: 'POST', body: { email, password, type } },
    ),

  brokerLogin: (brokerCode: string, password: string, email?: string) =>
    apiFetch<{ id: string; username: string; email: string; role: string; brokerCode: string; token: string }>(
      '/web/auth/broker/login',
      { method: 'POST', body: { brokerCode, password, email, deviceId: 'web-dashboard' } },
    ),

  brokerGoogleLogin: (googleId: string) =>
    apiFetch<{ id: string; username: string; email: string; role: string; brokerCode: string; token: string }>(
      '/web/auth/broker/google',
      { method: 'POST', body: { googleId, deviceId: 'web-dashboard' } },
    ),

  brokerEmailLogin: (email: string, password: string) =>
    apiFetch<{ id: string; username: string; email: string; role: string; brokerCode: string; token: string }>(
      '/web/auth/broker/email-login',
      { method: 'POST', body: { email, password, deviceId: 'web-dashboard' } },
    ),

  /** Exchange the short-lived token from a customer upgrade for a broker session. */
  brokerHandoff: (handoffToken: string) =>
    apiFetch<{ id: string; username: string; email: string; role: string; brokerCode: string; customerId?: string; token: string }>(
      '/web/auth/broker/handoff',
      { method: 'POST', body: { handoffToken, deviceId: 'web-dashboard' } },
    ),

  sendForgotPasswordOtp: (email: string) =>
    apiFetch<{ success: boolean; message: string }>('/auth/forgot-password/otp/send', { method: 'POST', body: { email }, skipSessionHeader: true}),

  verifyForgotPasswordOtp: (email: string, otp: string) =>
    apiFetch<{ success: boolean; message: string; valid: boolean }>('/auth/forgot-password/otp/verify', { method: 'POST', body: { email, otp }, skipSessionHeader: true}),

  resetPassword: (email: string, password: string) =>
    apiFetch<{ success: boolean; message: string }>('/auth/forgot-password/reset', { method: 'POST', body: { email, password }, skipSessionHeader: true}),

  brokerSetup: (body: unknown) =>
    apiFetch('/web/auth/broker/setup', { method: 'POST', body}),

  publicProperties: async (query?: Record<string, string | number | boolean | undefined>) => {
    const mockData = await mockCatalogue();
    return apiFetch<{ properties: any[]; total: number }>('/web/public/properties', { query, fallback: mockData.properties() });
  },

  featuredProperties: async (limit = 6) => {
    const mockData = await mockCatalogue();
    return apiFetch<{ properties: any[]; total: number }>('/web/public/properties/featured', { query: { limit }, fallback: mockData.properties() });
  },

  propertyDetails: async (id: string) => {
    const mockData = await mockCatalogue();
    return apiFetch<{ property: any }>(`/web/public/properties/${id}`, { fallback: mockData.propertyDetails(id) });
  },

  searchProperties: async (q: string, options?: Record<string, string | number | boolean | undefined>) => {
    const mockData = await mockCatalogue();
    return apiFetch<{ properties: any[]; total: number }>('/web/public/search', { query: { q, ...options }, fallback: mockData.search(q) });
  },

  brokerProperties: async (token: string, query?: Record<string, string | number | boolean | undefined>) => {
    const mockData = await mockCatalogue();
    return apiFetch<{ properties: any[]; total: number }>('/web/broker/properties', { token, query, fallback: mockData.brokerProperties() });
  },

  brokerPropertyDetails: async (token: string, id: string) => {
    const mockData = await mockCatalogue();
    return apiFetch<{ property: any }>(`/web/broker/properties/${id}`, { token, fallback: mockData.propertyDetails(id) });
  },

  createProperty: (token: string, body: unknown) =>
    apiFetch('/web/broker/properties', { method: 'POST', token, body}),

  updateProperty: (token: string, id: string, body: unknown) =>
    apiFetch(`/web/broker/properties/${id}`, { method: 'PUT', token, body}),

  // No fallback: a swallowed 5xx previously reported success while the
  // property stayed unavailable.
  brokerUpdatePropertyAvailability: (token: string, id: string, isAvailable: boolean) =>
    apiFetch(`/web/broker/properties/${id}/availability`, { method: 'PUT', token, body: { isAvailable } }),

  // Toggle whether the listing is shown on the public landing page. The
  // property stays visible in the broker console either way.
  brokerUpdatePropertyVisibility: (token: string, id: string, showOnLandingPage: boolean) =>
    apiFetch(`/web/broker/properties/${id}`, { method: 'PUT', token, body: { showOnLandingPage } }),

  deleteProperty: (token: string, id: string) =>
    apiFetch(`/web/broker/properties/${id}`, { method: 'DELETE', token}),

  brokerDashboard: (token: string) =>
    apiFetch('/web/broker/dashboard', { token }),

  brokerBookings: (token: string) =>
    apiFetch<{ bookings: any[] }>('/web/broker/bookings', { token }),

  brokerUpdateBookingStatus: (token: string, bookingId: string, status: string) =>
    apiFetch(`/web/broker/bookings/${bookingId}/status`, { method: 'PUT', token, body: { status }}),

  brokerWallet: (token: string) =>
    apiFetch('/web/broker/wallet', { token }),

  brokerWalletTransactions: (token: string, query?: Record<string, string | number | boolean | undefined>) =>
    apiFetch<{ transactions: any[]; total: number }>('/web/broker/wallet/transactions', { token, query }),

  brokerWithdraw: (token: string, body: unknown) =>
    apiFetch('/web/broker/withdraw', { method: 'POST', token, body}),

  brokerSubscriptionDetails: (token: string) =>
    apiFetch('/web/broker/subscription', { token }),

  subscriptionPackages: async (token: string) => {
    const mockData = await mockCatalogue();
    return apiFetch('/web/broker/subscription/packages', { token, fallback: mockData.subscriptionPackages() });
  },

  brokerSubscribe: (token: string, body: unknown) =>
    apiFetch('/web/broker/subscribe', { method: 'POST', token, body}),

  brokerCancelSubscription: (token: string, body: unknown) =>
    apiFetch('/subscriptions/cancel', { method: 'POST', token, body}),

  brokerNotifications: (token: string, query?: Record<string, string | number | boolean | undefined>) =>
    apiFetch('/web/broker/notifications', { token, query}),

  brokerMarkNotificationsRead: (token: string, body: unknown) =>
    apiFetch('/web/broker/notifications/mark-read', { method: 'POST', token, body}),

  brokerProfile: (token: string) =>
    apiFetch('/web/broker/profile', { token}),

  brokerUpdateProfile: (token: string, body: unknown) =>
    apiFetch('/web/broker/profile', { method: 'POST', token, body}),

  brokerChangePassword: (token: string, body: unknown) =>
    apiFetch('/web/broker/change-password', { method: 'POST', token, body}),

  brokerRequestChangePasswordOtp: (token: string) =>
    apiFetch('/web/broker/change-password/request-otp', { method: 'POST', token, body: {}}),

  brokerRequestDeleteAccountOtp: (token: string) =>
    apiFetch('/web/broker/account/delete/request-otp', { method: 'POST', token, body: {}}),

  brokerHelp: (token: string, body: unknown) =>
    apiFetch('/web/broker/help', { method: 'POST', token, body}),

  brokerDeleteAccount: (token: string, body: unknown) =>
    apiFetch('/web/broker/account/delete', { method: 'POST', token, body}),

  customerProperties: (token: string, query?: Record<string, string | number | boolean | undefined>) =>
    apiFetch<{ properties: any[]; total: number }>('/web/customer/properties', { token, query }),

  customerBookings: (token: string) =>
    apiFetch<{ bookings: any[] }>('/web/customer/bookings', { token }),

  createBooking: (token: string, body: unknown) =>
    apiFetch('/web/customer/bookings', { method: 'POST', token, body}),

  brokerPropertiesByCode: async (brokerCode: string, query?: Record<string, string | number | boolean | undefined>) => {
    const mockData = await mockCatalogue();
    return apiFetch<{ properties: any[]; total: number }>(`/web/customer/broker/${brokerCode}/properties`, { query, fallback: mockData.brokerProperties() });
  },

  registerBroker: (body: unknown) =>
    apiFetch<{ success: boolean; message: string; expiresInSeconds?: number }>('/broker/register', { method: 'POST', body}),

  sendBrokerOtp: (body: unknown) =>
    apiFetch('/broker/otp/send', { method: 'POST', body}),

  verifyBrokerOtp: (body: unknown) =>
    apiFetch('/broker/otp/verify', { method: 'POST', body}),

  createCustomerSession: (body: unknown) =>
    apiFetch('/customer/session', { method: 'POST', body}),

  uploadFile: (file: File, folder = 'properties') => uploadToSpaces(file, folder),

  uploadMultipleFiles: (files: File[], folder = 'properties') => uploadMultipleToSpaces(files, folder),

  submitVerificationDocuments: (token: string, body: { idFrontUrl: string; idBackUrl: string }) =>
    apiFetch('/web/broker/verification/documents', { method: 'POST', token, body}),

  getVerificationStatus: (token: string) =>
    apiFetch<{ isVerified: boolean; idFrontUrl?: string; idBackUrl?: string; verificationStatus: string }>('/web/broker/verification/status', { token, fallback: { isVerified: false, verificationStatus: 'unsubmitted' } }),

  /* ---- Landlord & title (UgNLIS) verification ---- */

  submitLandlordDetails: (token: string, payload: unknown) =>
    apiFetch('/web/broker/landlord-details', { method: 'POST', token, body: payload}),

  sendLandlordBrokerOtps: (token: string, body: { fullName: string; nin: string; phoneNumber: string }) =>
    apiFetch('/web/broker/landlord-details/send-broker-otps', { method: 'POST', token, body}),

  // The landlord-authorisation calls deliberately have no mock fallback: a
  // faked "verified" response would let a broker believe they were approved
  // when the server never approved them.
  sendLandlordAuthorizationOtp: (token: string, body: { verificationId: string }) =>
    apiFetch('/web/broker/landlord-details/authorization-otp', {
      method: 'POST',
      token,
      body,
    }),

  verifyLandlordAuthorization: (token: string, body: { verificationId: string; otp: string; landlordNin: string }) =>
    apiFetch('/web/broker/landlord-details/verify-authorization', {
      method: 'POST',
      token,
      body,
    }),

  getLandlordDetailsStatus: (token: string) =>
    apiFetch<LandlordVerificationStatus>('/web/broker/landlord-details/status', { token, fallback: { status: 'unsubmitted' } }),

  brokerLandlords: (token: string) =>
    apiFetch<{ landlords: VerifiedLandlord[] }>('/web/broker/landlords', { token }),

  requestWithdrawalOtp: (token: string, verificationId?: string) =>
    apiFetch('/web/broker/withdraw/request-otp', {
      method: 'POST',
      token,
      body: verificationId ? { verificationId } : {},
    }),

  brokerLogout: (token: string) =>
    apiFetch('/web/broker/logout', { method: 'POST', token, body: {}}),
};
