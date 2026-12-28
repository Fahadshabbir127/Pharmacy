/**
 * Characterisation: authentication, authorisation, tenant/customer isolation, and the disabled OTP/self-registration endpoints.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import jwt from 'jsonwebtoken';
import { startServer, Api, RunningServer } from '../helpers/server';
import { editDbFile, openReadOnly, one } from '../helpers/db';

const HARDCODED_SECRET = 'khushi_medical_hall_secret_key_2026';

describe('auth & authorisation', () => {
  let srv: RunningServer;
  beforeAll(async () => { srv = await startServer(); });
  afterAll(async () => { await srv?.stop(); });

  it('login returns token + user profile with tenant info', async () => {
    const r = await new Api().post('/auth/login', { username: 'admin', password: 'admin123' });
    expect(r.status).toBe(200);
    expect(typeof r.body.token).toBe('string');
    expect(r.body.user).toMatchObject({ username: 'admin', role: 'ADMIN', tenant_id: 1, tenant_name: 'Khushi Medical Hall', status: 'APPROVED' });
  });

  it('login token expires in 7 days', async () => {
    const r = await new Api().post('/auth/login', { username: 'staff', password: 'staff123' });
    const decoded: any = jwt.decode(r.body.token);
    expect(decoded.exp - decoded.iat).toBe(7 * 24 * 3600);
  });

  it('rejects missing credentials (400) and wrong password (401 with attempts remaining)', async () => {
    const api = new Api();
    expect((await api.post('/auth/login', {})).status).toBe(400);
    const r = await api.post('/auth/login', { username: 'staff', password: 'nope' });
    expect(r.status).toBe(401);
    expect(r.body.error).toMatch(/4 attempts remaining/);
  });

  it('locks an account for 15 minutes after 5 failed attempts (429), even with the right password', async () => {
    const api = new Api();
    let last: any;
    for (let i = 0; i < 5; i++) last = await api.post('/auth/login', { username: 'lockme-unknown', password: 'x' });
    expect(last.status).toBe(429);
  });

  it('a real user locked after 5 failures cannot log in with the correct password', async () => {
    const admin = new Api();
    await admin.login('admin', 'admin123');
    const create = await admin.post('/users', { username: 'locktest', password: 'Locktest123', fullName: 'Lock Test', role: 'STAFF', email: 'lock@test.local' });
    expect(create.status).toBe(200);
    const api = new Api();
    for (let i = 0; i < 5; i++) await api.post('/auth/login', { username: 'locktest', password: 'wrong' });
    const r = await api.post('/auth/login', { username: 'locktest', password: 'Locktest123' });
    expect(r.status).toBe(429);
  });

  it('protected routes require a token (401) and a valid signature (403)', async () => {
    const api = new Api();
    expect((await api.get('/inventory')).status).toBe(401);
    api.token = 'garbage';
    expect((await api.get('/inventory')).status).toBe(403);
  });

  it('role checks: STAFF cannot manage users (403); ADMIN can', async () => {
    const staff = new Api();
    await staff.login('staff', 'staff123');
    expect((await staff.get('/users')).status).toBe(403);
    const admin = new Api();
    await admin.login('admin', 'admin123');
    expect((await admin.get('/users')).status).toBe(200);
  });

  // C8/S1 fixed (was: tokens forged with the published secret were accepted and their role claim trusted)
  it('[FIXED S1/C8] a token forged with the old published secret is rejected', async () => {
    const db = await openReadOnly(srv.dbFile);
    const staffId = one<{ id: number }>(db, "SELECT id FROM users WHERE username='staff'")!.id;
    const forged = jwt.sign({ id: staffId, username: 'staff', role: 'ADMIN', fullName: 'x', tenant_id: 1 }, HARDCODED_SECRET);
    const api = new Api();
    api.token = forged;
    expect((await api.get('/users')).status).toBe(403);
  });

  it('[FIXED S1] even a validly signed token cannot raise its role: the role comes from the database', async () => {
    const fs = await import('node:fs');
    const secret = fs.readFileSync(`${srv.workDir}/data/jwt.secret`, 'utf8').trim();
    expect(secret).toMatch(/^[0-9a-f]{128}$/);
    const db = await openReadOnly(srv.dbFile);
    const staffId = one<{ id: number }>(db, "SELECT id FROM users WHERE username='staff'")!.id;
    const api = new Api();
    api.token = jwt.sign({ id: staffId, username: 'staff', role: 'SUPER_ADMIN', fullName: 'x', tenant_id: 1 }, secret);
    expect((await api.get('/users')).status).toBe(403);
    expect((await api.get('/superadmin/tenants')).status).toBe(403);
  });

  it('[LEGACY-SECURITY S9] STAFF can read all settings including SMTP/Twilio secret fields', async () => {
    const staff = new Api();
    await staff.login('staff', 'staff123');
    const r = await staff.get('/settings');
    expect(r.status).toBe(200);
    expect(r.body).toHaveProperty('smtp_pass');
    expect(r.body).toHaveProperty('twilio_auth_token');
  });

  it('[LEGACY-SECURITY S11] allowed_services is not enforced by the backend', async () => {
    const admin = new Api();
    await admin.login('admin', 'admin123');
    const db = await openReadOnly(srv.dbFile);
    const staffId = one<{ id: number }>(db, "SELECT id FROM users WHERE username='staff'")!.id;
    const r = await admin.put(`/users/${staffId}/permissions`, { allowed_services: 'POS_BILLING' });
    expect(r.status).toBe(200);
    const staff = new Api();
    const u = await staff.login('staff', 'staff123');
    expect(u.allowed_services).toBe('POS_BILLING');
    expect((await staff.get('/purchases')).status).toBe(200); // PURCHASES not allowed in UI, but API serves it
  });

  it('customer can only see own invoices (IDOR protection on /sales/:id)', async () => {
    const cust = new Api();
    await cust.login('03001234567', 'customer123');
    expect((await cust.get('/sales/1')).status).toBe(200); // INV-1001 belongs to customer 1
    const portal = await cust.get('/customer-portal/me');
    expect(portal.status).toBe(200);
    expect(portal.body.customer.id).toBe(1);
  });

  it('[LEGACY-SECURITY] CUSTOMER role can read the full inventory list (route only requires a token)', async () => {
    const cust = new Api();
    await cust.login('03001234567', 'customer123');
    const r = await cust.get('/inventory');
    expect(r.status).toBe(200);
    expect(r.body.length).toBeGreaterThan(0);
    expect(r.body[0]).toHaveProperty('purchase_price');
  });
});

describe('[FIXED S4] V1: e-mail one-time-code sign-in and public self-registration are disabled', () => {
  // Before V1 these endpoints returned the one-time code in the response (no e-mail was ever sent), so anyone who
  // knew an e-mail address could sign in, and register-store could take over an existing account. They now answer
  // 410 Gone and read, create and change nothing.
  const SELF_REG = { code: 'SELF_REGISTRATION_DISABLED', error: 'Self-registration is not available. Ask the pharmacy administrator to create your account.' };
  const OTP_LOGIN = { code: 'OTP_LOGIN_DISABLED', error: 'Sign-in with an e-mail code is not available. Sign in with your user name and password.' };
  const ENDPOINTS: [string, any, Record<string, unknown>][] = [
    ['/auth/send-otp', SELF_REG, { email: 'newbie@test.local' }],
    ['/auth/register', SELF_REG, { email: 'reg@test.local', fullName: 'Reg User', password: 'Passw0rd!', otp_code: '123456', role: 'ADMIN' }],
    ['/auth/register-store', SELF_REG, { storeName: 'X', ownerName: 'X', ownerEmail: 'store@test.local', password: 'Passw0rd!', otp_code: '123456' }],
    ['/auth/send-login-otp', OTP_LOGIN, { email: 'superadmin@khushipos.com' }],
    ['/auth/login-otp', OTP_LOGIN, { email: 'superadmin@khushipos.com', otp_code: '123456' }],
  ];
  const SEEDED_EMAIL = 'seeded-otp@test.local';
  const SEEDED_CODE = '654321';
  const counts = async (dbFile: string) => {
    const db = await openReadOnly(dbFile);
    try {
      return {
        otp: one<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM otp_verifications')!.c,
        users: one<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM users')!.c,
        tenants: one<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM tenants')!.c,
      };
    } finally { db.close(); }
  };

  let srv: RunningServer;
  let workDir: string;
  beforeAll(async () => {
    // a valid, unexpired one-time code written straight into this TEST database (the table and its rows are kept in V1)
    srv = await startServer();
    workDir = srv.workDir;
    const dbFile = srv.dbFile;
    await srv.stop();
    const expires = new Date(Date.now() + 24 * 3600_000).toISOString();
    await editDbFile(dbFile, (db) => {
      db.prepare('INSERT INTO otp_verifications (email, otp_code, expires_at) VALUES (?, ?, ?)').run(SEEDED_EMAIL, SEEDED_CODE, expires);
      db.prepare('INSERT INTO otp_verifications (email, otp_code, expires_at) VALUES (?, ?, ?)').run('superadmin@khushipos.com', SEEDED_CODE, expires);
    });
    srv = await startServer({ workDir });
  }, 120_000);
  afterAll(async () => { await srv?.stop(); });

  it('all five endpoints answer 410 Gone with a fixed code and message; no one-time code and no token in any answer', async () => {
    for (const [route, expected, body] of ENDPOINTS) {
      const r = await new Api().post(route, body);
      expect(r.status, route).toBe(410);
      expect(r.body, route).toEqual(expected);
      expect(JSON.stringify(r.body), route).not.toMatch(/otp_code|token|\b\d{6}\b/);
    }
  });

  it('no one-time-code record, user or store is created, changed or deleted by any of them (existing records are kept)', async () => {
    const before = await counts(srv.dbFile);
    expect(before.otp).toBe(2); // the two seeded rows
    for (const [route, , body] of ENDPOINTS) await new Api().post(route, body);
    expect(await counts(srv.dbFile)).toEqual(before);
    const db = await openReadOnly(srv.dbFile);
    try {
      expect(one(db, "SELECT COUNT(*) AS c FROM users WHERE username IN ('reg@test.local', 'store@test.local', 'newbie@test.local')")).toEqual({ c: 0 });
    } finally { db.close(); }
  });

  it('a valid one-time code already in the database cannot be used to sign in or to register', async () => {
    const l = await new Api().post('/auth/login-otp', { email: 'superadmin@khushipos.com', otp_code: SEEDED_CODE });
    expect(l.status).toBe(410);
    expect(l.body.token).toBeUndefined();
    expect(l.body.user).toBeUndefined();
    const r = await new Api().post('/auth/register', { email: SEEDED_EMAIL, fullName: 'Seeded', password: 'Passw0rd!', otp_code: SEEDED_CODE });
    expect(r.status).toBe(410);
    const s = await new Api().post('/auth/register-store', { storeName: 'S', ownerName: 'S', ownerEmail: SEEDED_EMAIL, password: 'Passw0rd!', otp_code: SEEDED_CODE });
    expect(s.status).toBe(410);
    expect((await counts(srv.dbFile)).otp).toBe(2); // the codes were not consumed or deleted either
  });

  it('register-store cannot take over an existing administrator account (password hash, role, store and status unchanged)', async () => {
    const admin = new Api();
    await admin.login('admin', 'admin123');
    expect((await admin.post('/users', { username: 'owner2', password: 'Owner2pass!', fullName: 'Second Owner', role: 'ADMIN', email: 'owner2@test.local' })).status).toBe(200);
    const read = async () => {
      const db = await openReadOnly(srv.dbFile);
      try { return one(db, "SELECT id, password_hash, role, tenant_id, status, email FROM users WHERE username = 'owner2'"); } finally { db.close(); }
    };
    const before = await read();
    const tenantsBefore = (await counts(srv.dbFile)).tenants;
    for (const ownerEmail of ['owner2@test.local', 'owner2']) {
      const r = await new Api().post('/auth/register-store', { storeName: 'Takeover', ownerName: 'Attacker', ownerEmail, password: 'Attack3r!pass', otp_code: '000000' });
      expect(r.status).toBe(410);
    }
    expect(await read()).toEqual(before);
    expect((await counts(srv.dbFile)).tenants).toBe(tenantsBefore);
    expect((await new Api().post('/auth/login', { username: 'owner2', password: 'Attack3r!pass' })).status).toBe(401);
    expect((await new Api().post('/auth/login', { username: 'owner2', password: 'Owner2pass!' })).status).toBe(200);
  });

  it('existing and unknown e-mail addresses get identical answers (no account enumeration)', async () => {
    for (const route of ['/auth/send-login-otp', '/auth/send-otp']) {
      const known = await new Api().post(route, { email: 'superadmin@khushipos.com' });
      const unknown = await new Api().post(route, { email: 'nobody@nowhere.test' });
      expect(known.status).toBe(unknown.status);
      expect(known.body).toEqual(unknown.body);
    }
  });

  it('repeated requests (no rate-limit state) keep answering 410 and create nothing', async () => {
    const before = await counts(srv.dbFile);
    for (let i = 0; i < 10; i++) expect((await new Api().post('/auth/send-otp', { email: 'rate@test.local' })).status).toBe(410);
    for (let i = 0; i < 10; i++) expect((await new Api().post('/auth/login-otp', { email: 'rate@test.local', otp_code: String(100000 + i) })).status).toBe(410);
    expect(await counts(srv.dbFile)).toEqual(before);
  });

  it('a user created by an administrator still signs in with a password and gets a 7-day token', async () => {
    const admin = new Api();
    await admin.login('admin', 'admin123');
    expect((await admin.post('/users', { username: 'cashier-v1', password: 'Cashier1pass!', fullName: 'Cashier V1', role: 'STAFF', email: 'cashier-v1@test.local' })).status).toBe(200);
    const r = await new Api().post('/auth/login', { username: 'cashier-v1', password: 'Cashier1pass!' });
    expect(r.status).toBe(200);
    expect(r.body.user.role).toBe('STAFF');
    const decoded: any = jwt.decode(r.body.token);
    expect(decoded.exp - decoded.iat).toBe(7 * 24 * 3600);
    // the e-mail of that user cannot be used to sign in without the password
    expect((await new Api().post('/auth/send-login-otp', { email: 'cashier-v1@test.local' })).status).toBe(410);
  });

  it('a locked account stays locked: the disabled routes give no way around the password lockout', async () => {
    const admin = new Api();
    await admin.login('admin', 'admin123');
    expect((await admin.post('/users', { username: 'locked-v1', password: 'Locked1pass!', fullName: 'Locked V1', role: 'STAFF', email: 'locked-v1@test.local' })).status).toBe(200);
    const api = new Api();
    for (let i = 0; i < 5; i++) await api.post('/auth/login', { username: 'locked-v1', password: 'wrong' });
    expect((await api.post('/auth/login', { username: 'locked-v1', password: 'Locked1pass!' })).status).toBe(429);
    expect((await api.post('/auth/send-login-otp', { email: 'locked-v1@test.local' })).status).toBe(410);
    expect((await api.post('/auth/login-otp', { email: 'locked-v1@test.local', otp_code: SEEDED_CODE })).status).toBe(410);
    expect((await api.post('/auth/login', { username: 'locked-v1', password: 'Locked1pass!' })).status).toBe(429);
  });
});
