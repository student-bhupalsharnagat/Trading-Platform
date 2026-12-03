import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { pgDb } from './postgres.ts';

export type UserRole = 'SUPER_ADMIN' | 'MASTER' | 'BROKER' | 'SUB_BROKER' | 'OPERATIONS' | 'CLIENT';

export type AccountStatus =
  | 'PENDING_EMAIL_VERIFICATION'
  | 'PENDING_PHONE_VERIFICATION'
  | 'ACTIVE'
  | 'SUSPENDED'
  | 'LOCKED'
  | 'DISABLED'
  | 'DELETED'
  | 'active'
  | 'suspended'
  | 'demo'
  | 'deactivated'
  | 'deleted';

export interface UserRecord {
  id: string; // UUID
  full_name: string;
  user_id: string; // Normalized lowercase unique
  country_code: string;
  mobile: string; // Normalized digits
  phone_e164?: string; // Normalized E.164 (+[countryCode][digits])
  phone_verified_at?: string;
  email?: string;
  email_verified_at?: string;
  password_hash: string;
  role?: UserRole;
  client_code?: string;
  master_id?: string | null;
  broker_id?: string | null;
  sub_broker_id?: string | null;
  parent_id?: string | null;
  hierarchy_path?: string;
  company?: string;
  address?: string;
  commission_rate?: number;
  is_verified: boolean;
  status: AccountStatus;
  account_type?: 'real' | 'demo';
  is_frozen?: boolean;
  tenant_id?: string;
  referral_code?: string;
  referred_by?: string;
  failed_login_attempts?: number;
  locked_until?: string;
  last_login_ip?: string;
  revoked_sessions?: string[];
  created_at: string;
  updated_at: string;
  last_login_at?: string;
  demo_balance?: number;
}

export interface OtpRecord {
  id: string;
  user_id: string; // normalized user_id
  phone_e164?: string; // normalized E.164
  otp_hash: string;
  purpose: 'registration' | 'login' | 'password_reset';
  expires_at: string;
  attempts: number;
  max_attempts: number;
  verified_at?: string;
  created_at: string;
  ip_address?: string;
  // Non-sensitive dev aid for immediate preview when SMTP not configured
  dev_otp_preview?: string;
}

export interface ReferralRecord {
  code: string;
  owner_user_id: string;
  bonus_amount: number;
  is_active: boolean;
  created_at: string;
}

interface DatabaseState {
  users: UserRecord[];
  otp_verifications: OtpRecord[];
  referral_codes: ReferralRecord[];
}

const DB_FILE = path.join(process.cwd(), '.vertex_db_store.json');

class DatabaseService {
  private state: DatabaseState = {
    users: [],
    otp_verifications: [],
    referral_codes: [
      {
        code: 'VERTEXPRO',
        owner_user_id: 'system',
        bonus_amount: 1000.0,
        is_active: true,
        created_at: new Date().toISOString(),
      },
      {
        code: 'ALPHA2026',
        owner_user_id: 'system',
        bonus_amount: 500.0,
        is_active: true,
        created_at: new Date().toISOString(),
      },
      {
        code: 'TRADER99',
        owner_user_id: 'system',
        bonus_amount: 250.0,
        is_active: true,
        created_at: new Date().toISOString(),
      },
    ],
  };

  constructor() {
    this.load();
  }

  private load() {
    try {
      if (fs.existsSync(DB_FILE)) {
        const raw = fs.readFileSync(DB_FILE, 'utf-8');
        const parsed = JSON.parse(raw);
        if (parsed.users && Array.isArray(parsed.users)) {
          this.state.users = parsed.users;
        }
        if (parsed.otp_verifications && Array.isArray(parsed.otp_verifications)) {
          this.state.otp_verifications = parsed.otp_verifications;
        }
        if (parsed.referral_codes && Array.isArray(parsed.referral_codes)) {
          this.state.referral_codes = parsed.referral_codes;
        }
      }
    } catch (err) {
      console.error('[DB] Failed to load database file, starting with fresh state:', err);
    }
  }

  private save() {
    // In production with DATABASE_URL, authoritative state lives in PostgreSQL
    try {
      fs.writeFileSync(DB_FILE, JSON.stringify(this.state, null, 2), 'utf-8');
    } catch (err) {
      // Non-fatal if OneDrive sync momentarily locks file
      try {
        const tempPath = `${DB_FILE}.tmp`;
        fs.writeFileSync(tempPath, JSON.stringify(this.state, null, 2), 'utf-8');
      } catch {}
    }
  }

  // --- Users Operations ---
  public purgeUsers(predicate: (u: UserRecord) => boolean): number {
    const beforeCount = this.state.users.length;
    this.state.users = this.state.users.filter((u) => !predicate(u));
    this.state.otp_verifications = this.state.otp_verifications.filter(
      (o) => !predicate({ user_id: o.user_id, id: o.id } as any)
    );
    const purged = beforeCount - this.state.users.length;
    if (purged > 0) {
      this.save();
    }
    return purged;
  }

  public addUser(user: UserRecord): void {
    if (!user || !user.id) return;
    const existing = this.state.users.find(
      (u) => u.id === user.id || (u.user_id && user.user_id && u.user_id.toLowerCase() === user.user_id.toLowerCase())
    );
    if (!existing) {
      this.state.users.push(user);
      this.save();
    }
  }

  public upsertUser(user: UserRecord): UserRecord {
    const cleanEmail = user.email ? user.email.trim().toLowerCase() : undefined;
    const cleanUserId = user.user_id ? user.user_id.trim().toLowerCase() : '';
    const idx = this.state.users.findIndex(
      (u) =>
        u.id === user.id ||
        (cleanUserId && u.user_id && u.user_id.trim().toLowerCase() === cleanUserId) ||
        (cleanEmail && u.email && u.email.trim().toLowerCase() === cleanEmail)
    );
    if (idx === -1) {
      const created: UserRecord = { ...user, email: cleanEmail || user.email };
      this.state.users.push(created);
      this.save();
      return created;
    }
    const existing = this.state.users[idx];
    const merged: UserRecord = {
      ...existing,
      ...user,
      id: existing.id || user.id,
      user_id: existing.user_id || user.user_id,
      email: cleanEmail || existing.email,
      password_hash: user.password_hash ? user.password_hash : existing.password_hash,
      mobile: user.mobile || existing.mobile,
      phone_e164: user.phone_e164 || existing.phone_e164,
      master_id: user.master_id !== undefined ? user.master_id : existing.master_id,
      broker_id: user.broker_id !== undefined ? user.broker_id : existing.broker_id,
      sub_broker_id: user.sub_broker_id !== undefined ? user.sub_broker_id : existing.sub_broker_id,
      updated_at: new Date().toISOString(),
    };
    this.state.users[idx] = merged;
    this.save();
    return merged;
  }

  public async syncUsersFromPostgres(): Promise<void> {
    try {
      const res = await pgDb.query(`SELECT * FROM users;`);
      if (res && res.rows && res.rows.length > 0) {
        for (const row of res.rows) {
          const existing = this.state.users.find(
            (u) => u.id === row.id || (u.user_id && row.user_id && u.user_id.toLowerCase() === row.user_id.toLowerCase())
          );
          if (!existing) {
            this.state.users.push({
              id: row.id,
              full_name: row.full_name,
              user_id: row.user_id,
              country_code: row.country_code || '+91',
              mobile: row.mobile || '',
              phone_e164: row.phone_e164,
              email: row.email,
              role: row.role || 'CLIENT',
              parent_id: row.parent_id,
              hierarchy_path: row.hierarchy_path || `root.${row.user_id}`,
              is_verified: Boolean(row.is_verified),
              status: row.status || 'active',
              tenant_id: row.tenant_id || 'vertex-default',
              created_at: new Date(row.created_at).toISOString(),
              updated_at: new Date(row.updated_at).toISOString(),
              account_type: row.account_type || 'real',
              demo_balance: Number(row.demo_balance || 0),
              password_hash: row.password_hash || '',
              client_code: row.client_code || row.user_id,
              master_id: row.master_id ?? null,
              broker_id: row.broker_id ?? null,
              sub_broker_id: row.sub_broker_id ?? null,
              referral_code: row.referral_code || undefined,
              referred_by: row.referred_by || undefined,
            });
          } else {
            if (row.password_hash && (!existing.password_hash || existing.password_hash === '')) {
              existing.password_hash = row.password_hash;
            }
            if (row.client_code && !(existing as any).client_code) {
              (existing as any).client_code = row.client_code;
            }
            if (row.email && !existing.email) {
              existing.email = row.email;
            }
            if (row.referral_code && !existing.referral_code) {
              existing.referral_code = row.referral_code;
            }
            if (row.master_id && !existing.master_id) {
              existing.master_id = row.master_id;
            }
            if (row.broker_id && !existing.broker_id) {
              existing.broker_id = row.broker_id;
            }
            if (row.sub_broker_id && !existing.sub_broker_id) {
              existing.sub_broker_id = row.sub_broker_id;
            }
            if (row.status) {
              existing.status = row.status;
            }
          }
        }
      }

      // Also sync from trading_platform_accounts
      try {
        const tpaRes = await pgDb.query(`SELECT * FROM trading_platform_accounts;`);
        if (tpaRes && tpaRes.rows && tpaRes.rows.length > 0) {
          for (const row of tpaRes.rows) {
            const existing = this.state.users.find(
              (u) => u.user_id && row.user_id && u.user_id.toLowerCase() === row.user_id.toLowerCase()
            );
            if (!existing) {
              this.state.users.push({
                id: row.id,
                full_name: row.name || row.user_id,
                user_id: row.user_id,
                country_code: '+91',
                mobile: row.phone || '',
                phone_e164: row.phone,
                email: row.email,
                role: row.role || 'CLIENT',
                parent_id: 'master-node-0001',
                hierarchy_path: `root.${row.user_id}`,
                is_verified: true,
                status: row.status || 'active',
                tenant_id: row.tenant_id || 'vertex-default',
                created_at: new Date(row.created_at).toISOString(),
                updated_at: new Date(row.updated_at).toISOString(),
                account_type: 'real',
                demo_balance: 1000000.0,
                password_hash: row.password_hash || '',
                client_code: row.client_code || row.user_id,
                broker_id: row.broker_id || 'BRK-001',
              });
            } else if (row.password_hash && (!existing.password_hash || existing.password_hash === '')) {
              existing.password_hash = row.password_hash;
            }
          }
        }
      } catch (tpaErr: any) {
        // Non-blocking: table might not exist yet before first migration
      }
    } catch (err: any) {
      console.warn('[PostgresSync] Notice: syncUsersFromPostgres non-blocking warning:', err.message);
    }
  }

  public findUserById(id: string): UserRecord | undefined {
    if (!id) return undefined;
    const normalized = id.trim().toLowerCase();
    return this.state.users.find((u) => u.id === id || (u.user_id && u.user_id.toLowerCase() === normalized));
  }

  public findUserByUserId(userId: string): UserRecord | undefined {
    const normalized = userId.trim().toLowerCase();
    return this.state.users.find((u) => u.user_id.toLowerCase() === normalized);
  }

  public findUserByMobile(mobile: string): UserRecord | undefined {
    const cleanMobile = mobile.replace(/\D/g, '');
    return this.state.users.find((u) => u.mobile.replace(/\D/g, '') === cleanMobile);
  }

  public findUserByPhoneE164(phoneE164: string): UserRecord | undefined {
    const clean = phoneE164.trim();
    return this.state.users.find(
      (u) => (u.phone_e164 && u.phone_e164 === clean) || (u.mobile && u.mobile.replace(/\D/g, '') === clean.replace(/\D/g, ''))
    );
  }

  public findUserByEmail(email: string): UserRecord | undefined {
    if (!email) return undefined;
    const cleanEmail = email.trim().toLowerCase();
    return this.state.users.find((u) => u.email && u.email.trim().toLowerCase() === cleanEmail);
  }

  public findUserByUserIdOrMobile(identifier: string): UserRecord | undefined {
    const trimmed = identifier.trim();
    const normalized = trimmed.toLowerCase();
    const cleanDigits = trimmed.replace(/\D/g, '');

    return this.state.users.find((u) => {
      if (u.user_id && u.user_id.toLowerCase() === normalized) return true;
      if (u.id && u.id.toLowerCase() === normalized) return true;
      if ((u as any).client_code && String((u as any).client_code).toLowerCase() === normalized) return true;
      if (u.email && u.email.trim().toLowerCase() === normalized) return true;
      if (u.phone_e164 && u.phone_e164.trim() === trimmed) return true;
      if (cleanDigits.length >= 7 && u.mobile && u.mobile.replace(/\D/g, '').endsWith(cleanDigits.slice(-10))) {
        return true;
      }
      if (cleanDigits.length >= 7 && u.phone_e164 && u.phone_e164.replace(/\D/g, '').endsWith(cleanDigits.slice(-10))) {
        return true;
      }
      return false;
    });
  }

  public createUser(userData: {
    fullName: string;
    userId: string;
    countryCode: string;
    mobile: string;
    phoneE164?: string;
    passwordHash: string;
    email?: string;
    role?: UserRole;
    parentId?: string | null;
    hierarchyPath?: string;
    masterId?: string | null;
    brokerId?: string | null;
    subBrokerId?: string | null;
    company?: string;
    address?: string;
    commissionRate?: number;
    demoBalance?: number;
    referralCode?: string;
    referredBy?: string;
    status?: AccountStatus;
    isVerified?: boolean;
    tenantId?: string;
  }): UserRecord {
    const normalizedUserId = userData.userId.trim().toLowerCase();
    const cleanMobile = userData.mobile ? userData.mobile.replace(/\D/g, '') : '';
    const cleanE164 = userData.phoneE164
      ? userData.phoneE164.trim()
      : cleanMobile
      ? `+${(userData.countryCode || '+91').replace(/\D/g, '')}${cleanMobile}`
      : undefined;

    // Check unique constraints (scoped per tenant if specified)
    const existingByUserId = this.state.users.find(
      (u) =>
        u.user_id.toLowerCase() === normalizedUserId &&
        (!userData.tenantId || (u.tenant_id || 'vertex-default') === userData.tenantId)
    );
    if (existingByUserId) {
      const err = new Error('User ID is already taken.');
      (err as any).statusCode = 409;
      (err as any).field = 'userId';
      throw err;
    }

    if (cleanMobile || cleanE164) {
      const existingByMobile = this.state.users.find(
        (u) =>
          ((cleanMobile && u.mobile && u.mobile.replace(/\D/g, '') === cleanMobile) ||
            (cleanE164 && u.phone_e164 && u.phone_e164 === cleanE164)) &&
          (!userData.tenantId || (u.tenant_id || 'vertex-default') === userData.tenantId)
      );
      if (existingByMobile) {
        const err = new Error('Phone number is already registered with another account.');
        (err as any).statusCode = 409;
        (err as any).field = 'mobile';
        throw err;
      }
    }

    const now = new Date().toISOString();
    const initialStatus = userData.status || (userData.isVerified ? 'ACTIVE' : 'PENDING_PHONE_VERIFICATION');

    const newUser: UserRecord = {
      id: crypto.randomUUID(),
      tenant_id: userData.tenantId || 'vertex-default',
      full_name: userData.fullName.trim(),
      user_id: normalizedUserId,
      email: userData.email,
      country_code: userData.countryCode || '+91',
      mobile: cleanMobile || undefined,
      phone_e164: cleanE164,
      password_hash: userData.passwordHash,
      role: userData.role || 'CLIENT',
      parent_id: userData.parentId !== undefined ? userData.parentId : null,
      hierarchy_path: userData.hierarchyPath || `root.${normalizedUserId}`,
      master_id: userData.masterId !== undefined ? userData.masterId : null,
      broker_id: userData.brokerId !== undefined ? userData.brokerId : null,
      sub_broker_id: userData.subBrokerId !== undefined ? userData.subBrokerId : null,
      company: userData.company,
      address: userData.address,
      commission_rate: userData.commissionRate,
      is_verified: userData.isVerified ?? false,
      email_verified_at: userData.isVerified ? now : undefined,
      phone_verified_at: userData.isVerified ? now : undefined,
      status: initialStatus,
      is_frozen: false,
      failed_login_attempts: 0,
      referral_code: userData.referralCode,
      referred_by: userData.referredBy,
      created_at: now,
      updated_at: now,
      demo_balance: userData.demoBalance !== undefined ? userData.demoBalance : 0.0,
    };

    this.state.users.push(newUser);
    this.save();
    return newUser;
  }

  public setUserFrozen(userId: string, isFrozen: boolean): UserRecord | null {
    const user = this.findUserById(userId) || this.findUserByUserId(userId);
    if (!user) return null;
    user.is_frozen = isFrozen;
    (user as any).isFrozen = isFrozen;
    user.status = isFrozen ? 'suspended' : 'active';
    user.updated_at = new Date().toISOString();
    this.save();
    return user;
  }

  public isUserOrHierarchyFrozen(user: UserRecord): { frozen: boolean; reason?: string } {
    // 1. Direct individual user freeze / suspension
    if (user.status === 'suspended' || user.status === 'SUSPENDED' || Boolean(user.is_frozen) || Boolean((user as any).isFrozen)) {
      return {
        frozen: true,
        reason: 'Your trading account is currently frozen. Please contact customer support.',
      };
    }

    // 2. Check Broker / Master hierarchy freeze
    if (user.hierarchy_path) {
      const pathParts = user.hierarchy_path.split('.');
      for (const ancestorUserId of pathParts) {
        if (ancestorUserId === 'root' || ancestorUserId.toLowerCase() === user.user_id.toLowerCase()) continue;
        const ancestor = this.findUserByUserId(ancestorUserId);
        if (ancestor) {
          if (ancestor.status === 'suspended' || ancestor.status === 'SUSPENDED' || ancestor.is_frozen === true) {
            const roleLabel = ancestor.role === 'MASTER' ? 'Master Broker' : 'Broker';
            return {
              frozen: true,
              reason: `Trading is temporarily suspended for accounts under ${roleLabel} (${ancestor.full_name}).`,
            };
          }
        }
      }
    }

    return { frozen: false };
  }

  public getAllUsers(): UserRecord[] {
    return this.state.users.map((u) => ({
      ...u,
      role: u.role || 'CLIENT',
      hierarchy_path: u.hierarchy_path || `root.${u.user_id}`,
    }));
  }

  public getUsersByTenant(tenantId: string): UserRecord[] {
    const normTenant = tenantId || 'vertex-default';
    return this.getAllUsers().filter((u) => (u.tenant_id || 'vertex-default') === normTenant);
  }

  public updateUser(id: string, updates: Partial<UserRecord>): UserRecord | undefined {
    if (!id) return undefined;
    const normId = id.trim().toLowerCase();
    const userIndex = this.state.users.findIndex((u) => u.id === id || (u.user_id && u.user_id.toLowerCase() === normId));
    if (userIndex === -1) return undefined;

    this.state.users[userIndex] = {
      ...this.state.users[userIndex],
      ...updates,
      updated_at: new Date().toISOString(),
    };
    this.save();
    return this.state.users[userIndex];
  }

  public deleteUser(id: string): boolean {
    if (!id) return false;
    const normId = id.trim().toLowerCase();
    const beforeCount = this.state.users.length;
    this.state.users = this.state.users.filter((u) => u.id !== id && (!u.user_id || u.user_id.toLowerCase() !== normId));
    if (this.state.users.length !== beforeCount) {
      this.save();
      return true;
    }
    return false;
  }

  public markUserVerified(userId: string): boolean {
    const normalized = userId.trim().toLowerCase();
    const user = this.state.users.find(
      (u) => u.user_id.toLowerCase() === normalized || (u.email && u.email.toLowerCase() === normalized)
    );
    if (user) {
      const now = new Date().toISOString();
      user.is_verified = true;
      user.phone_verified_at = user.phone_verified_at || now;
      user.email_verified_at = now;
      if (
        user.status === 'PENDING_EMAIL_VERIFICATION' ||
        user.status === 'PENDING_PHONE_VERIFICATION' ||
        user.status === 'active'
      ) {
        user.status = 'ACTIVE';
      }
      user.failed_login_attempts = 0;
      user.locked_until = undefined;
      user.updated_at = now;
      this.save();
      return true;
    }
    return false;
  }

  public recordLoginFailure(userId: string): { attempts: number; isLocked: boolean; lockedUntil?: string } {
    const user = this.findUserByUserId(userId);
    if (!user) return { attempts: 0, isLocked: false };

    user.failed_login_attempts = (user.failed_login_attempts || 0) + 1;
    let isLocked = false;
    let lockedUntil: string | undefined = undefined;

    // Lock account for 15 minutes after 5 failed attempts
    if (user.failed_login_attempts >= 5) {
      isLocked = true;
      user.status = 'LOCKED';
      const lockoutExpiry = new Date(Date.now() + 15 * 60 * 1000); // 15 mins
      user.locked_until = lockoutExpiry.toISOString();
      lockedUntil = user.locked_until;
    }

    user.updated_at = new Date().toISOString();
    this.save();

    return {
      attempts: user.failed_login_attempts,
      isLocked,
      lockedUntil,
    };
  }

  public recordLoginSuccess(userId: string, ip?: string): void {
    const user = this.findUserByUserId(userId);
    if (!user) return;

    user.failed_login_attempts = 0;
    user.locked_until = undefined;
    if (user.status === 'LOCKED') {
      user.status = 'ACTIVE';
    }
    user.last_login_at = new Date().toISOString();
    if (ip) user.last_login_ip = ip;
    user.updated_at = new Date().toISOString();
    this.save();
  }

  public updateLastLogin(id: string): void {
    const user = this.findUserById(id);
    if (user) {
      user.last_login_at = new Date().toISOString();
      this.save();
    }
  }

  public updateUserPassword(userId: string, newPasswordHash: string): boolean {
    const user = this.findUserByUserId(userId);
    if (user) {
      user.password_hash = newPasswordHash;
      user.failed_login_attempts = 0;
      user.locked_until = undefined;
      if (user.status === 'LOCKED') {
        user.status = 'ACTIVE';
      }
      user.updated_at = new Date().toISOString();
      this.save();
      return true;
    }
    return false;
  }

  public invalidateUserSessions(userId: string): void {
    const user = this.findUserByUserId(userId);
    if (user) {
      // Rotate session generation timestamp
      user.updated_at = new Date().toISOString();
      this.save();
    }
  }

  // --- OTP Verifications Operations ---
  public createOtp(params: {
    userId: string;
    phoneE164?: string;
    otpHash: string;
    purpose: 'registration' | 'login' | 'password_reset';
    expiresAt: Date;
    maxAttempts?: number;
    ipAddress?: string;
    devOtpPreview?: string;
  }): OtpRecord {
    const normalizedUserId = params.userId.trim().toLowerCase();

    // Invalidate existing active OTPs for the same purpose
    this.invalidateExistingOtps(normalizedUserId, params.purpose);

    const otpRecord: OtpRecord = {
      id: crypto.randomUUID(),
      user_id: normalizedUserId,
      phone_e164: params.phoneE164,
      otp_hash: params.otpHash,
      purpose: params.purpose,
      expires_at: params.expiresAt.toISOString(),
      attempts: 0,
      max_attempts: params.maxAttempts || 5,
      ip_address: params.ipAddress,
      created_at: new Date().toISOString(),
      dev_otp_preview: params.devOtpPreview,
    };

    this.state.otp_verifications.push(otpRecord);
    this.save();
    return otpRecord;
  }

  public getLatestActiveOtp(
    userId: string,
    purpose: 'registration' | 'login' | 'password_reset'
  ): OtpRecord | undefined {
    const normalizedUserId = userId.trim().toLowerCase();
    const validOtps = this.state.otp_verifications
      .filter((o) => o.user_id.toLowerCase() === normalizedUserId && o.purpose === purpose && !o.verified_at)
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

    return validOtps[0];
  }

  public incrementOtpAttempts(otpId: string): number {
    const otp = this.state.otp_verifications.find((o) => o.id === otpId);
    if (otp) {
      otp.attempts += 1;
      this.save();
      return otp.attempts;
    }
    return 0;
  }

  public markOtpVerified(otpId: string): void {
    const otp = this.state.otp_verifications.find((o) => o.id === otpId);
    if (otp) {
      otp.verified_at = new Date().toISOString();
      this.save();
    }
  }

  public invalidateExistingOtps(
    userId: string,
    purpose: 'registration' | 'login' | 'password_reset'
  ): void {
    const normalizedUserId = userId.trim().toLowerCase();
    const now = new Date().toISOString();
    this.state.otp_verifications.forEach((o) => {
      if (o.user_id.toLowerCase() === normalizedUserId && o.purpose === purpose && !o.verified_at) {
        o.verified_at = now; // invalidate
      }
    });
    this.save();
  }

  // --- Referral Validation ---
  public validateReferralCode(code: string): boolean {
    if (!code) return true;
    const cleanCode = code.trim().toUpperCase();
    const found = this.state.referral_codes.find((r) => r.code === cleanCode && r.is_active);
    if (found) return true;

    // Also check if any existing verified user has this user_id as their referral code
    const userReferrer = this.state.users.find(
      (u) => u.user_id.toUpperCase() === cleanCode && (u.is_verified || u.status === 'ACTIVE')
    );
    return !!userReferrer;
  }

  // --- Demo Account Helper ---
  public getOrCreateDemoUser(data?: {
    id?: string;
    fullName?: string;
    userId?: string;
    mobile?: string;
    tenantId?: string;
  }): UserRecord {
    const demoUserId = (data?.userId || 'vtx_demo').toLowerCase().trim();
    let demoUser = this.findUserByUserId(demoUserId);
    if (!demoUser) {
      demoUser = {
        id: data?.id || (demoUserId === 'vtx_demo' ? 'demo-user-uuid-0000-000000000001' : `demo-${crypto.randomUUID()}`),
        full_name: data?.fullName || 'Demo Trader',
        user_id: demoUserId,
        country_code: '+91',
        mobile: data?.mobile || '9876543210',
        phone_e164: `+91${(data?.mobile || '9876543210').slice(-10)}`,
        phone_verified_at: new Date().toISOString(),
        password_hash: '$2a$10$DEMO_ACCOUNT_NOT_PASSWORD_ACCESSIBLE_DIRECTLY',
        role: 'CLIENT',
        parent_id: 'master-node-0001',
        hierarchy_path: `root.master_alpha.${demoUserId}`,
        is_verified: true,
        status: 'active',
        account_type: 'demo',
        tenant_id: data?.tenantId || 'vertex-default',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        demo_balance: 1000000.0,
      };
      this.state.users.push(demoUser);
      this.save();
    } else {
      let changed = false;
      if (demoUser.id === 'demo-user-uuid-0000-000000000001' && demoUserId !== 'vtx_demo') {
        demoUser.id = data?.id || `demo-${crypto.randomUUID()}`;
        changed = true;
      }
      if (!demoUser.account_type) {
        demoUser.account_type = 'demo';
        changed = true;
      }
      if (!demoUser.parent_id) {
        demoUser.parent_id = 'master-node-0001';
        demoUser.hierarchy_path = `root.master_alpha.${demoUserId}`;
        changed = true;
      }
      if (changed) this.save();
    }
    return demoUser;
  }
}

export const db = new DatabaseService();
