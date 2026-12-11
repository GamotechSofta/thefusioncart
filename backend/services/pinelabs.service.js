import crypto from 'crypto';

const UAT_BASE_URL = 'https://pluraluat.v2.pinepg.in';
const PROD_BASE_URL = 'https://api.pluralpay.in';

let tokenCache = {
  accessToken: null,
  expiresAtMs: 0,
  baseUrl: null,
  clientId: null,
};

export function getPineLabsConfig() {
  const env = (process.env.PINELABS_ENV || 'uat').toLowerCase();
  const baseUrl = (
    process.env.PINELABS_BASE_URL ||
    (env === 'production' || env === 'prod' ? PROD_BASE_URL : UAT_BASE_URL)
  ).replace(/\/+$/, '');

  const clientId = (process.env.PINELABS_CLIENT_ID || '').trim();
  const clientSecret = (process.env.PINELABS_CLIENT_SECRET || '').trim();
  const allowedMethodsRaw = process.env.PINELABS_ALLOWED_PAYMENT_METHODS || 'CARD,UPI,NETBANKING,WALLET';
  const allowedPaymentMethods = allowedMethodsRaw
    .split(',')
    .map((m) => m.trim().toUpperCase())
    .filter(Boolean);

  return {
    env,
    baseUrl,
    clientId,
    clientSecret,
    allowedPaymentMethods: allowedPaymentMethods.length
      ? allowedPaymentMethods
      : ['CARD', 'UPI', 'NETBANKING', 'WALLET'],
  };
}

function buildPineLabsHeaders(accessToken = null) {
  const headers = {
    'Request-Timestamp': new Date().toISOString(),
    'Request-ID': crypto.randomUUID(),
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }
  return headers;
}

async function parseJsonSafe(res) {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

/**
 * Generates (and caches) a Pine Labs OAuth 2.0 Bearer access token via:
 * POST /api/auth/v1/token
 */
export async function getPineLabsAccessToken({ forceRefresh = false } = {}) {
  const { baseUrl, clientId, clientSecret } = getPineLabsConfig();

  if (!clientId || !clientSecret) {
    throw new Error('Pine Labs credentials (PINELABS_CLIENT_ID / PINELABS_CLIENT_SECRET) are not configured on the server');
  }

  const now = Date.now();
  const bufferMs = 60 * 1000; // Refresh 60 seconds before expiry
  if (
    !forceRefresh &&
    tokenCache.accessToken &&
    tokenCache.baseUrl === baseUrl &&
    tokenCache.clientId === clientId &&
    tokenCache.expiresAtMs - bufferMs > now
  ) {
    return tokenCache.accessToken;
  }

  const url = `${baseUrl}/api/auth/v1/token`;
  const response = await fetch(url, {
    method: 'POST',
    headers: buildPineLabsHeaders(),
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'client_credentials',
    }),
  });

  const data = await parseJsonSafe(response);
  if (!response.ok || !data?.access_token) {
    const errMsg =
      data?.error_message ||
      data?.message ||
      data?.response_message ||
      `Pine Labs auth failed (${response.status})`;
    const err = new Error(errMsg);
    err.status = response.status;
    err.details = data;
    throw err;
  }

  const parsedExpiry = data.expires_at ? Date.parse(data.expires_at) : NaN;
  const expiresAtMs = Number.isFinite(parsedExpiry) ? parsedExpiry : now + 15 * 60 * 1000;

  tokenCache = {
    accessToken: data.access_token,
    expiresAtMs,
    baseUrl,
    clientId,
  };

  return data.access_token;
}

async function pineLabsAuthenticatedRequest(path, { method = 'GET', body = undefined } = {}) {
  const { baseUrl } = getPineLabsConfig();
  const url = `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;

  const execute = async (forceRefresh = false) => {
    const accessToken = await getPineLabsAccessToken({ forceRefresh });
    const response = await fetch(url, {
      method,
      headers: buildPineLabsHeaders(accessToken),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = await parseJsonSafe(response);
    return { response, data };
  };

  let { response, data } = await execute(false);

  // Retry once with a fresh token if Pine Labs rejects an expired/revoked cached token
  if (response.status === 401) {
    ({ response, data } = await execute(true));
  }

  if (!response.ok) {
    const errMsg =
      data?.error_message ||
      data?.message ||
      data?.response_message ||
      `Pine Labs API request failed (${response.status})`;
    const err = new Error(errMsg);
    err.status = response.status;
    err.details = data;
    throw err;
  }

  return data;
}

/**
 * Generates a Pine Labs Hosted Checkout Link via:
 * POST /api/checkout/v1/orders
 */
export async function createPineLabsCheckoutOrder(payload) {
  return pineLabsAuthenticatedRequest('/api/checkout/v1/orders', {
    method: 'POST',
    body: payload,
  });
}

/**
 * Fetches live order details & payment status via:
 * GET /api/pay/v1/orders/{order_id}
 */
export async function getPineLabsOrderById(pineLabsOrderId) {
  return pineLabsAuthenticatedRequest(`/api/pay/v1/orders/${encodeURIComponent(pineLabsOrderId)}`, {
    method: 'GET',
  });
}

/**
 * Fetches live order details by merchant_order_reference via:
 * GET /api/pay/v1/orders/reference/{merchant_order_reference}
 */
export async function getPineLabsOrderByReference(merchantOrderReference) {
  return pineLabsAuthenticatedRequest(
    `/api/pay/v1/orders/reference/${encodeURIComponent(merchantOrderReference)}`,
    { method: 'GET' }
  );
}

/**
 * Normalizes Pine Labs order response payload and determines payment state.
 */
export function extractPineLabsOrderSummary(apiResponse) {
  const orderData = apiResponse?.data || apiResponse || {};
  const status = String(orderData.status || '').toUpperCase();
  const payments = Array.isArray(orderData.payments) ? orderData.payments : [];
  const successfulPayment = payments.find((p) => {
    const pStatus = String(p?.status || '').toUpperCase();
    return ['PROCESSED', 'SUCCESS', 'CAPTURED', 'COMPLETED'].includes(pStatus);
  });

  const isPaid =
    ['PROCESSED', 'CAPTURED', 'SUCCESS', 'COMPLETED'].includes(status) ||
    Boolean(successfulPayment);

  const isFailed =
    !isPaid &&
    ['FAILED', 'CANCELLED', 'CANCELED', 'EXPIRED', 'REJECTED', 'VOIDED'].includes(status);

  const primaryPayment = successfulPayment || payments[0] || null;
  const paymentId =
    primaryPayment?.payment_id ||
    primaryPayment?.id ||
    orderData.payment_id ||
    '';

  const errorMessage =
    primaryPayment?.error_detail?.message ||
    primaryPayment?.error_message ||
    orderData?.error_detail?.message ||
    orderData?.error_message ||
    '';

  return {
    orderId: orderData.order_id || '',
    merchantOrderReference: orderData.merchant_order_reference || '',
    status: status || 'UNKNOWN',
    paymentId,
    paymentMethod: primaryPayment?.payment_method || '',
    isPaid,
    isFailed,
    errorMessage,
    raw: orderData,
  };
}
