import { User, Product, Category, Customer, LedgerEntry, SaleHeader, CartItem, SMSQueueItem, SystemSettings, Supplier, Tenant, ProductBatch, AdjustReasonCode } from '../types';

const API_BASE = '/api';

/** A new transaction id for one financial operation (sale, payment). */
export function newClientTxnId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export interface PaymentAllocationRow { id: number; target: 'SALE' | 'OPENING_BALANCE' | 'CARRIED_OVER_BALANCE'; sale_id: number | null; invoice_number: string | null; carried_over_id: number | null; kind: 'APPLY' | 'RELEASE'; amount: number; reason: string | null; source: string; created_at: string }
export interface PaymentRecord {
  id: number; customer_id: number | null; sale_id: number | null; invoice_number: string | null; direction: 'IN' | 'OUT'; kind: string; method: string; method_detail: string | null;
  amount: number; cash_tendered: number | null; change_given: number | null; reference: string | null; notes: string | null; reason: string | null; reverses_payment_id: number | null;
  received_at: string; received_by_name?: string | null; source: string; allocations?: PaymentAllocationRow[]; reversed_by?: { id: number; amount: number; reason: string; received_at: string } | null; applied_to_this_invoice?: number;
}
export interface CustomerOutstanding { customer_id: number; name: string; stored_balance: number; explained_balance: number; difference: number; owed: number; advance: number; items: { target: string; sale_id: number | null; invoice_number: string | null; carried_over_id: number | null; date: string; total: number; due: number }[] }
export interface CustomerPaymentResult { payment_id: number; amount: number; method: string; method_detail: string | null; newBalance: number; allocations: { target: string; sale_id: number | null; invoice_number: string | null; carried_over_id: number | null; amount: number }[]; advance_remaining: number; replayed?: boolean }
export interface InvoicePaymentResult { payment_id: number; sale_id: number; invoice_number: string; amount: number; method: string; balance_due: number; settlement_status: string; new_balance: number | null; replayed?: boolean }
export interface PaymentReconciliationReport {
  checked_at: string; customers_checked: number;
  mismatches: { customer_id: number; name: string; stored_balance: number; explained_balance: number; difference: number; confirmable: boolean; action: string }[];
  untracked_sales: number; walk_in_sales_with_due: any[]; migration_issues: any[]; carried_over_balances: any[];
}
export const PAYMENT_METHOD_OPTIONS = [
  { value: 'CASH', label: 'Cash (نقد)' }, { value: 'CARD', label: 'Card' }, { value: 'BANK_TRANSFER', label: 'Bank Transfer' }, { value: 'MOBILE_WALLET', label: 'Mobile Wallet' },
] as const;
export const methodLabel = (m: string, d?: string | null) => (m === 'MOBILE_WALLET' ? d || 'Mobile Wallet' : m === 'BANK_TRANSFER' ? 'Bank Transfer' : m === 'CARD' ? 'Card' : m === 'CASH' ? 'Cash' : d || 'Unspecified');

/** The host's price calculation for a cart (Phase 7, Batch 1). */
export interface SaleQuote {
  lines: { product_id: number; product_name: string; unit: string; quantity: number; unit_price: number; discount_percent: number; gross: number; discount_amount: number; gst_percent: number; gst_amount: number; subtotal: number }[];
  total_amount: number; item_discount_amount: number; bill_discount_percent: number; bill_discount_amount: number;
  discount_amount: number; net_amount: number; total_gst: number; grand_total: number;
  discount: { max_percent_used: number; staff_limit_percent: number; admin_limit_percent: number; authorization_required: boolean; reason_required: boolean };
}

/** Module 9 Group A: encrypted backup status (GET /api/backup/status). The password itself is never returned. */
export interface BackupPasswordStatus { state: 'NOT_SET' | 'SET' | 'UNREADABLE' | 'UNCERTAIN'; persistent: boolean; storageAvailable: boolean; changedAt: string | null }
/** the last whole-database restore started by the running server (DATA-002) */
/** the recorded outcome of one restore request (DATA-002; server/backup/restoreOutcomes.ts) */
export interface RestoreRecord {
  state: 'RECEIVED' | 'RUNNING' | 'SUCCEEDED' | 'RESTORED_HISTORY_PENDING' | 'REFUSED' | 'FAILED';
  receivedAt: string; finishedAt: string | null; code: string | null;
  /** what data is in use after the request (null while it is still running) */
  dataState: 'RESTORED' | 'UNCHANGED' | 'ROLLED_BACK' | 'UNKNOWN' | null;
}
/** the answer of a restore request that completed the swap */
export interface RestoreResponse { message: string; historyReconciled?: false; warning?: string }

/** A new unguessable id for one restore request (UUID v4, 122 random bits). */
export function newRestoreRequestId(): string {
  const c = typeof crypto !== 'undefined' ? crypto : undefined;
  if (!c) throw new Error('Secure random numbers are not available in this window.');
  // older engines lack randomUUID (the DOM types declare it always present, so check at run time without narrowing)
  if (typeof (c as { randomUUID?: unknown }).randomUUID === 'function') return c.randomUUID();
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
export interface BackupJobStatus {
  state: 'IDLE' | 'RUNNING' | 'SUCCEEDED' | 'FAILED';
  startedAt: string | null; finishedAt: string | null;
  stage: string | null; bytesDone: number; bytesTotal: number;
  fileName: string | null; fileBytes: number | null; historyRecorded: boolean | null;
  code: string | null; message: string | null;
}
export interface BackupHistoryRow {
  attemptId: string; kind: string; status: 'VERIFIED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED' | 'UNVERIFIED'; origin: string;
  startedAt: string | null; finishedAt: string; fileName: string | null; fileBytes: number | null;
  errorCode: string | null; errorStage: string | null; deletedAt: string | null; deletedReason: string | null;
}
export interface EncryptedBackupStatus {
  password: BackupPasswordStatus;
  job: BackupJobStatus;
  /** the most recent restore requests, newest first (no ids) */
  recentRestores: RestoreRecord[];
  busy: boolean;
  lastVerified: { finishedAt: string; kind: string } | null;
  stale: boolean;
  staleAfterHours: number;
  historyAvailable: boolean;
  history: BackupHistoryRow[];
  restoreMaxFileBytes: number;
}

function utf8ToBase64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Error from the API, with enough detail to tell "failed" from "outcome unknown". */
export class ApiError extends Error {
  /** the full JSON error body (e.g. product_id / requested / available for 409 INSUFFICIENT_STOCK) */
  details: Record<string, any> = {};
  constructor(message: string, readonly status: number, readonly code?: string, readonly outcome: 'FAILED' | 'UNKNOWN' = 'FAILED') {
    super(message);
    this.name = 'ApiError';
  }
}

export function getAuthToken(): string | null {
  return localStorage.getItem('khushi_token');
}

export function setAuthToken(token: string): void {
  localStorage.setItem('khushi_token', token);
}

export function removeAuthToken(): void {
  localStorage.removeItem('khushi_token');
  localStorage.removeItem('khushi_user');
}

export function getCurrentUser(): User | null {
  const data = localStorage.getItem('khushi_user');
  if (!data) return null;
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

export function setCurrentUser(user: User): void {
  localStorage.setItem('khushi_user', JSON.stringify(user));
}

export function setSuperAdminBackup(token: string, user: User): void {
  localStorage.setItem('khushi_superadmin_backup_token', token);
  localStorage.setItem('khushi_superadmin_backup_user', JSON.stringify(user));
}

export function getSuperAdminBackup(): { token: string; user: User } | null {
  const token = localStorage.getItem('khushi_superadmin_backup_token');
  const userData = localStorage.getItem('khushi_superadmin_backup_user');
  if (!token || !userData) return null;
  try {
    return { token, user: JSON.parse(userData) };
  } catch {
    return null;
  }
}

export function clearSuperAdminBackup(): void {
  localStorage.removeItem('khushi_superadmin_backup_token');
  localStorage.removeItem('khushi_superadmin_backup_user');
}

async function request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const token = getAuthToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string>),
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${endpoint}`, {
      ...options,
      headers,
    });
  } catch (networkError: any) {
    // The request may or may not have reached the server: the outcome is unknown.
    throw new ApiError('The pharmacy server could not be reached.', 0, 'NETWORK_ERROR', 'UNKNOWN');
  }

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({ error: 'An unexpected error occurred' }));
    // 5xx without a definite answer, 503 from the desktop connection layer, timeouts: outcome unknown.
    const outcome = errorData.outcome || (response.status === 502 || response.status === 503 || response.status === 504 ? 'UNKNOWN' : 'FAILED');
    const err = new ApiError(errorData.error || `HTTP ${response.status}`, response.status, errorData.code, outcome);
    err.details = errorData && typeof errorData === 'object' ? errorData : {};
    throw err;
  }

  return response.json() as Promise<T>;
}

export const api = {
  // Auth
  login: async (username: string, password: string) => {
    const data = await request<{ token: string; user: User }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
    setAuthToken(data.token);
    setCurrentUser(data.user);
    return data;
  },
  sendLoginOtp: (email: string) =>
    request<{ message: string; otp_code?: string }>('/auth/send-login-otp', {
      method: 'POST',
      body: JSON.stringify({ email }),
    }),
  loginWithOtp: async (email: string, otp_code: string) => {
    const data = await request<{ token: string; user: User }>('/auth/login-otp', {
      method: 'POST',
      body: JSON.stringify({ email, otp_code }),
    });
    setAuthToken(data.token);
    setCurrentUser(data.user);
    return data;
  },
  sendOtp: (email: string) =>
    request<{ message: string; otp_code?: string }>('/auth/send-otp', {
      method: 'POST',
      body: JSON.stringify({ email }),
    }),
  register: (regData: { email: string; phone?: string; fullName: string; password: string; role: string; otp_code: string }) =>
    request<{ message: string }>('/auth/register', {
      method: 'POST',
      body: JSON.stringify(regData),
    }),
  registerStore: (data: { storeName: string; ownerName: string; ownerEmail: string; phone?: string; password: string; address?: string; city?: string; otp_code: string }) =>
    request<{ message: string; tenant_id: number }>('/auth/register-store', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  getMe: () => request<{ user: User }>('/auth/me'),
  /** Phase 8b: tells the host to end this session's live-event streams (best effort; tokens are stateless). */
  logout: () => request<{ loggedOut: boolean; closedStreams: number }>('/auth/logout', { method: 'POST', body: '{}' }),

  // Super Admin Methods (Supervisor & Platform Management)
  getSuperAdminMetrics: () => request<{ totalTenants: number; activeTenants: number; totalSales: number; totalRevenue: number; totalUsers: number }>('/superadmin/metrics'),
  getSuperAdminTenants: () => request<Tenant[]>('/superadmin/tenants'),
  getSuperAdminTenantDetails: (id: number) =>
    request<{
      tenant: Tenant;
      users: User[];
      sales: SaleHeader[];
      products: Product[];
      customers: Customer[];
      auditLogs: import('../types').AuditLog[];
    }>(`/superadmin/tenants/${id}/details`),
  updateTenantServices: (id: number, allowed_services: string[]) =>
    request<{ message: string; allowed_services: string }>(`/superadmin/tenants/${id}/services`, {
      method: 'PUT',
      body: JSON.stringify({ allowed_services }),
    }),
  createTenant: (data: { name: string; owner_name: string; owner_email: string; phone?: string; address?: string; city?: string; plan?: string }) =>
    request<{ message: string; tenant: Tenant }>('/superadmin/tenants', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateTenantStatus: (id: number, status: 'ACTIVE' | 'SUSPENDED' | 'PENDING') =>
    request<{ message: string }>(`/superadmin/tenants/${id}/status`, {
      method: 'PUT',
      body: JSON.stringify({ status }),
    }),
  deleteTenant: (id: number) =>
    request<{ message: string }>(`/superadmin/tenants/${id}`, {
      method: 'DELETE',
    }),
  loginAsTenant: (id: number) =>
    request<{ message: string; token: string; user: User }>(`/superadmin/tenants/${id}/login-as`, {
      method: 'POST',
    }),
  sendSuperAdminMessage: (data: { targetTenantId?: number; recipientEmail?: string; subject: string; messageBody: string }) =>
    request<{ message: string }>('/superadmin/send-message', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  // User Management (Admin Only)
  getUsers: () => request<User[]>('/users'),
  createSystemUser: (userData: { username: string; password: string; fullName: string; role: 'ADMIN' | 'STAFF' | 'CUSTOMER'; email?: string; phone?: string; allowed_services?: string[] }) =>
    request<{ message: string; user?: User }>('/users', {
      method: 'POST',
      body: JSON.stringify(userData),
    }),
  updateUserPermissions: (id: number, allowed_services: string[]) =>
    request<{ message: string; allowed_services: string }>(`/users/${id}/permissions`, {
      method: 'PUT',
      body: JSON.stringify({ allowed_services }),
    }),
  updateUserProfile: (id: number, userData: { fullName?: string; email?: string; phone?: string; role?: 'ADMIN' | 'STAFF' | 'CUSTOMER' }) =>
    request<{ message: string }>(`/users/${id}`, {
      method: 'PUT',
      body: JSON.stringify(userData),
    }),
  updateUserStatus: (id: number, status: 'APPROVED' | 'REJECTED' | 'PENDING' | 'SUSPENDED') =>
    request<{ message: string }>(`/users/${id}/status`, {
      method: 'PUT',
      body: JSON.stringify({ status }),
    }),
  updateUserRole: (id: number, role: 'ADMIN' | 'STAFF' | 'CUSTOMER') =>
    request<{ message: string }>(`/users/${id}/role`, {
      method: 'PUT',
      body: JSON.stringify({ role }),
    }),
  resetUserPassword: (id: number, password: string) =>
    request<{ message: string }>(`/users/${id}/reset-password`, {
      method: 'PUT',
      body: JSON.stringify({ password }),
    }),
  deleteUser: (id: number) =>
    request<{ message: string }>(`/users/${id}`, {
      method: 'DELETE',
    }),

  // Audit Logs (Admin Only)
  getAuditLogs: (params?: { search?: string; action_type?: string; tenant_id?: string | number; user_id?: string | number }) => {
    const query = new URLSearchParams();
    if (params?.search) query.append('search', params.search);
    if (params?.action_type) query.append('action_type', params.action_type);
    if (params?.tenant_id && params.tenant_id !== 'ALL') query.append('tenant_id', String(params.tenant_id));
    if (params?.user_id && params.user_id !== 'ALL') query.append('user_id', String(params.user_id));
    return request<import('../types').AuditLog[]>(`/audit-logs?${query.toString()}`);
  },
  clearAuditLogs: () =>
    request<{ message: string }>('/audit-logs/clear', {
      method: 'DELETE',
    }),

  // Inventory
  getInventory: (params?: { search?: string; category_id?: number; low_stock?: boolean; expiring?: boolean; expiry_days?: number }) => {
    const query = new URLSearchParams();
    if (params?.search) query.append('search', params.search);
    if (params?.category_id) query.append('category_id', String(params.category_id));
    if (params?.low_stock) query.append('low_stock', 'true');
    if (params?.expiring) query.append('expiring', 'true');
    if (params?.expiry_days) query.append('expiry_days', String(params.expiry_days));
    return request<Product[]>(`/inventory?${query.toString()}`);
  },
  addProduct: (productData: Partial<Product>) =>
    request<{ message: string }>('/inventory', {
      method: 'POST',
      body: JSON.stringify(productData),
    }),
  updateProduct: (id: number, productData: Partial<Product>) =>
    request<{ message: string }>(`/inventory/${id}`, {
      method: 'PUT',
      body: JSON.stringify(productData),
    }),
  deleteProduct: (id: number) =>
    request<{ message: string }>(`/inventory/${id}`, {
      method: 'DELETE',
    }),
  /** Phase 6: REMOVE needs the batch; ADD goes to an existing batch or creates a new one from `newBatch`. */
  adjustStock: (productId: number, type: 'ADD' | 'REMOVE', quantity: number, reason: string,
    opts: { batchId?: number | null; reasonCode?: AdjustReasonCode; newBatch?: { batch_number?: string; expiry_date?: string; mfg_date?: string; purchase_price?: number; sale_price?: number } } = {}) =>
    request<{ message: string; stock: number; batch_id: number; batch_qty: number }>('/inventory/adjust', {
      method: 'POST',
      body: JSON.stringify({ product_id: productId, adjustment_type: type, quantity, reason, batch_id: opts.batchId || undefined, reason_code: opts.reasonCode || 'OTHER', ...(opts.newBatch || {}) }),
    }),
  getProductBatches: (productId: number, includeEmpty = false) =>
    request<{ product_id: number; product_name: string; stock: number; today: string; batches: ProductBatch[] }>(`/inventory/${productId}/batches${includeEmpty ? '?include_empty=true' : ''}`),
  correctBatch: (batchId: number, data: { batch_number?: string; expiry_date?: string | null; mfg_date?: string | null; sale_price?: number; reason: string }) =>
    request<ProductBatch>(`/batches/${batchId}`, { method: 'PUT', body: JSON.stringify(data) }),
  getBatchHistory: (batchId: number) =>
    request<{ batch: ProductBatch; product_name: string; events: { type: string; date: string; quantity: number; detail?: string; reference?: { sale_id?: number; purchase_id?: number; invoice_number?: string } }[] }>(`/batches/${batchId}/history`),
  getExpiryReport: (days = 90) =>
    request<{ today: string; days: number; expired: (ProductBatch & { product_name: string; unit: string })[]; expiring: (ProductBatch & { product_name: string; unit: string })[]; noExpiry: (ProductBatch & { product_name: string; unit: string })[]; totals: { expiredUnits: number; expiredValue: number } }>(`/inventory/expiry-report?days=${days}`),

  // Categories & Suppliers
  getCategories: () => request<Category[]>('/categories'),
  addCategory: (category: { name: string; description?: string }) =>
    request<Category>('/categories', {
      method: 'POST',
      body: JSON.stringify(category),
    }),
  getSuppliers: () => request<Supplier[]>('/suppliers'),
  addSupplier: (supplier: Partial<Supplier>) =>
    request<{ message: string; supplier?: Supplier }>('/suppliers', {
      method: 'POST',
      body: JSON.stringify(supplier),
    }),
  updateSupplier: (id: number, supplier: Partial<Supplier>) =>
    request<{ message: string }>(`/suppliers/${id}`, {
      method: 'PUT',
      body: JSON.stringify(supplier),
    }),
  deleteSupplier: (id: number) =>
    request<{ message: string }>(`/suppliers/${id}`, {
      method: 'DELETE',
    }),

  // Customers & Ledger
  getCustomers: (search?: string) => {
    const query = search ? `?search=${encodeURIComponent(search)}` : '';
    return request<Customer[]>(`/customers${query}`);
  },
  addCustomer: (customerData: { name: string; phone: string; address?: string; opening_balance?: number }) =>
    request<{ message: string }>('/customers', {
      method: 'POST',
      body: JSON.stringify(customerData),
    }),
  updateCustomer: (id: number, customerData: { name: string; phone: string; address?: string }) =>
    request<{ message: string }>(`/customers/${id}`, {
      method: 'PUT',
      body: JSON.stringify(customerData),
    }),
  deleteCustomer: (id: number) =>
    request<{ message: string }>(`/customers/${id}`, {
      method: 'DELETE',
    }),
  getCustomerLedger: (customerId: number) =>
    request<{ customer: Customer; ledger: LedgerEntry[] }>(`/customers/${customerId}/ledger`),
  // ---- Phase 7 Batch 2c: payments (the host calculates and validates everything) ----
  getCustomerOutstanding: (customerId: number) => request<CustomerOutstanding>(`/customers/${customerId}/outstanding`),
  getCustomerPayments: (customerId: number) => request<PaymentRecord[]>(`/customers/${customerId}/payments`),
  previewCustomerPayment: (customerId: number, amount: number) =>
    request<{ amount: number; stored_balance: number; owed: number; advance: number; allocations: { target: string; sale_id: number | null; invoice_number: string | null; carried_over_id: number | null; due: number; amount: number }[]; advance_after: number; balance_after: number }>(`/customers/${customerId}/payment-preview?amount=${encodeURIComponent(String(amount))}`),
  recordCustomerPaymentV2: (customerId: number, data: { amount: number; method: string; method_detail?: string; reference?: string; notes?: string }, clientTxnId: string) =>
    request<CustomerPaymentResult>(`/customers/${customerId}/payment`, { method: 'POST', body: JSON.stringify({ ...data, client_txn_id: clientTxnId }) }),
  recordInvoicePayment: (saleId: number, data: { amount: number; method: string; method_detail?: string; reference?: string; notes?: string }, clientTxnId: string) =>
    request<InvoicePaymentResult>(`/sales/${saleId}/payments`, { method: 'POST', body: JSON.stringify({ ...data, client_txn_id: clientTxnId }) }),
  reversePayment: (paymentId: number, reason: string, clientTxnId: string) =>
    request<{ payment_id: number; reversal_id: number; amount: number; released: any[]; advance_applied: any[]; new_balance: number | null; replayed?: boolean }>(`/payments/${paymentId}/reverse`, { method: 'POST', body: JSON.stringify({ reason, client_txn_id: clientTxnId }) }),
  getPaymentReconciliation: () => request<PaymentReconciliationReport>('/payments/reconciliation'),
  confirmCarriedOverBalance: (customerId: number, expectedDifference: number, reason: string, clientTxnId: string) =>
    request<{ carried_over_id: number; amount: number; stored_balance: number; explained_balance_before: number; difference_after: number; advance_applied: any[]; replayed?: boolean }>(`/customers/${customerId}/carried-over-balance`, { method: 'POST', body: JSON.stringify({ expected_difference: expectedDifference, reason, client_txn_id: clientTxnId }) }),

  /** Phase 7 Batch 2b: every payment carries a transaction id (pass the same one when retrying the same payment). */
  recordCustomerPayment: (customerId: number, amount: number, payment_mode: string, notes?: string, clientTxnId?: string) =>
    request<{ message: string; newBalance: number }>(`/customers/${customerId}/payment`, {
      method: 'POST',
      body: JSON.stringify({ amount, payment_mode, notes, client_txn_id: clientTxnId || newClientTxnId() }),
    }),
  sendUdharReminder: (customerId: number, message?: string) =>
    request<{ message: string }>(`/customers/${customerId}/remind`, {
      method: 'POST',
      body: JSON.stringify({ message }),
    }),

  // Sales & POS
  /** Phase 7: the host's price calculation for a cart (nothing is saved). */
  quoteSale: (data: { items: { product: { id: number }; quantity: number; discount_percent?: number }[]; discount_percent?: number; discount_authorization?: string }) =>
    request<SaleQuote>('/sales/quote', { method: 'POST', body: JSON.stringify(data) }),
  /** Phase 7 (E2): an administrator authorizes a discount above the staff limit at this counter. */
  authorizeDiscount: (data: { username: string; password: string; max_percent: number; reason: string }) =>
    request<{ token: string; expires_at: string; max_percent: number; authorized_by: string; reason: string }>('/sales/discount-authorization', { method: 'POST', body: JSON.stringify(data) }),
  createSale: (saleData: {
    customer_id?: number;
    items: CartItem[];
    total_amount: number;
    discount_percent: number;
    discount_amount: number;
    net_amount: number;
    total_gst: number;
    grand_total: number;
    payment_method: 'CASH' | 'PARTIAL' | 'UDHAR';
    amount_paid: number;
    client_txn_id?: string;
    discount_reason?: string;
    discount_authorization?: string;
  }) =>
    request<{
      message: string;
      invoice_number: string;
      sale_id: number;
      grand_total: number;
      amount_paid: number;
      amount_due: number;
      previous_balance: number;
      new_balance: number;
    }>('/sales', {
      method: 'POST',
      body: JSON.stringify(saleData),
    }),

  getFullSalesHistory: (start_date?: string, end_date?: string, customer_id?: number) => {
    const query = new URLSearchParams();
    if (start_date) query.append('start_date', start_date);
    if (end_date) query.append('end_date', end_date);
    if (customer_id) query.append('customer_id', String(customer_id));
    query.append('include_items', 'true');
    return request<SaleHeader[]>(`/sales/history?${query.toString()}`);
  },
  /** Was the sale with this transaction id saved? ('committed' with its invoice, or 404 'not_found') */
  getSaleByTxn: (txnId: string) =>
    request<{ status: 'committed'; invoice_number: string; sale_id: number; grand_total: number; amount_paid: number; amount_due: number }>(`/sales/by-txn/${encodeURIComponent(txnId)}`),
  getSalesHistory: (start_date?: string, end_date?: string, customer_id?: number) => {
    const query = new URLSearchParams();
    if (start_date) query.append('start_date', start_date);
    if (end_date) query.append('end_date', end_date);
    if (customer_id) query.append('customer_id', String(customer_id));
    return request<SaleHeader[]>(`/sales/history?${query.toString()}`);
  },

  getSaleDetail: (saleId: number) => request<SaleHeader & { items: any[] }>(`/sales/${saleId}`),
  deleteSale: (saleId: number) =>
    request<{ message: string }>(`/sales/${saleId}`, {
      method: 'DELETE',
    }),

  // Purchase & Stock In
  // Purchases & POs
  getPurchases: () => request<any[]>('/purchases'),
  getPurchaseDetails: (id: number) => request<any>(`/purchases/${id}`),
  recordPurchase: (purchaseData: { supplier_id: number; invoice_number?: string; items: any[]; notes?: string }) =>
    request<{ message: string; id?: number; invoice_number?: string }>('/purchases', {
      method: 'POST',
      body: JSON.stringify(purchaseData),
    }),
  emailPurchaseOrder: (poData: { supplier_id: number; supplier_email?: string; po_number: string; subject?: string; message?: string; items_summary?: string }) =>
    request<{ message: string }>('/purchases/email-po', {
      method: 'POST',
      body: JSON.stringify(poData),
    }),

  // Reports
  getDashboardStats: () =>
    request<import('../types').DashboardStats>('/reports/dashboard'),

  getSalesReport: (start_date?: string, end_date?: string, group_by?: 'daily' | 'monthly' | 'yearly') => {
    const query = new URLSearchParams();
    if (start_date) query.append('start_date', start_date);
    if (end_date) query.append('end_date', end_date);
    if (group_by) query.append('group_by', group_by);
    return request<any[]>(`/reports/sales?${query.toString()}`);
  },

  getTopProducts: () => request<any[]>('/reports/top-products'),

  // Email Notifications
  getEmailQueue: () => request<import('../types').EmailQueueItem[]>('/email/queue'),
  processEmailQueue: () =>
    request<{ message: string }>('/email/process', {
      method: 'POST',
    }),
  deleteEmailQueueItem: (id: number) =>
    request<{ message: string }>(`/email/queue/${id}`, {
      method: 'DELETE',
    }),
  clearEmailQueue: () =>
    request<{ message: string }>('/email/queue', {
      method: 'DELETE',
    }),
  updateEmailQueueItem: (id: number, data: { email: string; subject: string; message: string; status: string }) =>
    request<{ message: string }>(`/email/queue/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),

  // Legacy SMS Alias
  getSMSQueue: () => request<SMSQueueItem[]>('/sms/queue'),
  processSMSQueue: () =>
    request<{ message: string }>('/sms/process', {
      method: 'POST',
    }),
  deleteSMSQueueItem: (id: number) =>
    request<{ message: string }>(`/sms/queue/${id}`, {
      method: 'DELETE',
    }),
  clearSMSQueue: () =>
    request<{ message: string }>('/sms/queue', {
      method: 'DELETE',
    }),
  updateSMSQueueItem: (id: number, data: { phone: string; message: string; status: string }) =>
    request<{ message: string }>(`/sms/queue/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),

  // Settings & Encrypted Backup
  getSettings: () => request<Record<string, string>>('/settings'),
  saveSettings: (settings: Record<string, string>) =>
    request<{ message: string }>('/settings', {
      method: 'POST',
      body: JSON.stringify(settings),
    }),
  testSmtp: (testEmail?: string) =>
    request<{ message: string }>('/settings/test-smtp', {
      method: 'POST',
      body: JSON.stringify({ testEmail }),
    }),
  exportBackup: (password: string) =>
    request<any>('/backup/export', {
      method: 'POST',
      body: JSON.stringify({ password }),
    }),
  importBackup: (backupPayload: any, password: string) =>
    request<{ message: string }>('/backup/import', {
      method: 'POST',
      body: JSON.stringify({ backupPayload, password }),
    }),

  // Module 9 Group A: encrypted backups (.btbackup); host computer + ADMIN only (enforced by the server)
  getBackupStatus: () => request<EncryptedBackupStatus>('/backup/status'),
  setBackupPassword: (body: { newPassword: string; confirmPassword: string; currentPassword?: string; acknowledged: boolean }) =>
    request<{ message: string; password: BackupPasswordStatus }>('/backup/password', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  runManualBackup: () =>
    request<{ started: boolean; job: BackupJobStatus }>('/backup/run', { method: 'POST', body: '{}' }),
  // requestId: from newRestoreRequestId(); lets the window ask for this request's own outcome if no answer arrives
  restoreListedBackup: (fileName: string, password: string, requestId: string) =>
    request<RestoreResponse>('/backup/restore', {
      method: 'POST',
      headers: { 'X-Restore-Request-Id': requestId },
      body: JSON.stringify({ fileName, password }),
    }),
  restoreUploadedBackup: (file: ArrayBuffer, password: string, requestId: string) =>
    request<RestoreResponse>('/backup/restore-upload', {
      method: 'POST',
      // the password goes in a header (base64 of UTF-8), never in the URL; the body is the raw file
      headers: { 'Content-Type': 'application/octet-stream', 'X-Backup-Password': utf8ToBase64(password), 'X-Restore-Request-Id': requestId },
      body: file,
    }),
  getRestoreOutcome: (requestId: string) => request<RestoreRecord>(`/backup/restore-status/${encodeURIComponent(requestId)}`),

  // Customer Portal (Restricted view)
  getCustomerPortalData: () =>
    request<{ customer: Customer; recentInvoices: SaleHeader[]; ledger: LedgerEntry[] }>('/customer-portal/me'),
};

// Offline sales queue (legacy)
const OFFLINE_SALES_KEY = 'khushi_pending_offline_sales';

export interface OfflinePendingSale {
  id: string;
  saleData: any;
  timestamp: string;
}

export function getPendingOfflineSales(): OfflinePendingSale[] {
  try {
    const raw = localStorage.getItem(OFFLINE_SALES_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

/**
 * @deprecated C3: sales are never queued offline any more (a failed or unconfirmed sale stays on screen
 * with a safe retry). Kept only so sales queued by the previous version can be reviewed and submitted.
 */
export function savePendingOfflineSale(saleData: any): OfflinePendingSale {
  const pending = getPendingOfflineSales();
  const newItem: OfflinePendingSale = {
    id: `OFFLINE-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    saleData,
    timestamp: new Date().toISOString(),
  };
  pending.push(newItem);
  try {
    localStorage.setItem(OFFLINE_SALES_KEY, JSON.stringify(pending));
  } catch (e) {
    console.error('Error saving pending offline sale', e);
  }
  return newItem;
}

export function removePendingOfflineSale(id: string): void {
  const pending = getPendingOfflineSales().filter(item => item.id !== id);
  try {
    localStorage.setItem(OFFLINE_SALES_KEY, JSON.stringify(pending));
  } catch (e) {
    console.error('Error removing pending offline sale', e);
  }
}

export async function syncPendingOfflineSales(): Promise<{ synced: number; remaining: number }> {
  const pending = getPendingOfflineSales();
  if (pending.length === 0) return { synced: 0, remaining: 0 };

  let synced = 0;
  for (const item of pending) {
    try {
      // C3: a stable transaction id per queued sale, so submitting the queue twice can never record it twice
      const txn = item.id.replace(/[^A-Za-z0-9-]/g, '').slice(0, 64);
      await api.createSale({ ...item.saleData, client_txn_id: txn.length >= 8 ? txn : undefined });
      removePendingOfflineSale(item.id);
      synced++;
    } catch (err) {
      console.error(`Failed to sync offline sale ${item.id}`, err);
    }
  }

  const remaining = getPendingOfflineSales().length;
  return { synced, remaining };
}

// POS draft cart: see ./draftCart.ts (one draft per store and user; the old shared key is no longer used).
export { saveDraftCart, clearDraftCart, inspectDraft, restoreDraftCart, draftOwnerOf } from './draftCart';
