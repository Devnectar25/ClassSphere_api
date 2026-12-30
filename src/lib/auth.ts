/**
 * Sign-in, session tokens and role-based permissions
 * Traceability: TDD Section 12-13; DECISION-005, DECISION-007
 *
 * Passwords: scrypt with a per-user random salt ("scrypt$<salt>$<hash>").
 * Sessions: HMAC-SHA256 signed tokens carrying verified claims (user, academy, role, branch scope).
 */
import { createHmac, randomBytes, scryptSync, timingSafeEqual, randomInt } from 'node:crypto';

export type UserRole = 'PlatformAdmin' | 'TenantAdmin' | 'BranchManager' | 'Finance' | 'Instructor' | 'Staff' | 'Guardian';

export type Permission =
    | 'students.read' | 'students.write' | 'guardians.read' | 'guardians.write'
    | 'academics.read' | 'courses.write' | 'tests.write' | 'attendance.write' | 'billing.read' | 'billing.write'
    | 'notices.write' | 'reports.read' | 'audit.read'
    | 'staff.read' | 'staff.write' | 'branches.write' | 'settings.write' | 'portal.read'
    | 'expenses.read' | 'expenses.write' | 'payroll.read' | 'payroll.write';

const ALL: Permission[] = [
    'students.read', 'students.write', 'guardians.read', 'guardians.write', 'academics.read', 'courses.write', 'tests.write',
    'attendance.write', 'billing.read', 'billing.write', 'notices.write', 'reports.read', 'audit.read', 'staff.read', 'staff.write',
    'branches.write', 'settings.write', 'portal.read',
    'expenses.read', 'expenses.write', 'payroll.read', 'payroll.write',
];

export const ROLE_PERMISSIONS: Record<UserRole, Permission[]> = {
    PlatformAdmin: ALL,
    TenantAdmin: ALL,
    BranchManager: ['students.read', 'students.write', 'guardians.read', 'guardians.write', 'academics.read', 'tests.write', 'attendance.write',
        'billing.read', 'billing.write', 'notices.write', 'reports.read', 'staff.read', 'portal.read', 'expenses.read', 'expenses.write'],
    // Salaries are sensitive: only academy admins and Finance see or pay them
    Finance: ['students.read', 'guardians.read', 'academics.read', 'billing.read', 'billing.write', 'reports.read',
        'expenses.read', 'expenses.write', 'payroll.read', 'payroll.write'],
    Instructor: ['students.read', 'academics.read', 'tests.write', 'attendance.write', 'notices.write'],
    Staff: ['students.read', 'students.write', 'guardians.read', 'academics.read', 'attendance.write', 'billing.read',
        'notices.write', 'portal.read'],
    Guardian: [],
};

export function can(role: UserRole, permission: Permission) {
    return ROLE_PERMISSIONS[role]?.includes(permission) ?? false;
}

/** Academy types an academy can be created with (operator provisioning and self-service sign-up). */
export const ACADEMY_TYPES = ['Tuition', 'Music', 'Sports', 'Dance', 'Karate', 'Arts', 'Test Prep', 'Language', 'Other'];

export function hashPassword(password: string) {
    const salt = randomBytes(16);
    const hash = scryptSync(password, salt, 64);
    return `scrypt$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

/**
 * Generates a readable temporary password: `<Prefix>@<4 digits><4 letters>`, e.g. `Parent@4829kqtm`.
 * Satisfies the password policy (upper, lower, digit, special character). Shown once; the user should change it.
 */

export function generatePassword(prefix: string = 'Parent'): string {
    // Readable but not guessable: 4 digits + 4 lowercase letters (about 2.5 billion combinations per prefix)
    const digits = randomInt(1000, 10000);
    const letters = Array.from({ length: 4 }, () => 'abcdefghjkmnpqrstuvwxyz'[randomInt(0, 23)]).join('');
    return `${prefix}@${digits}${letters}`;
}

const ROLE_PASSWORD_PREFIX: Record<string, string> = {
    TenantAdmin: 'Admin',
    BranchManager: 'Manager',
    Finance: 'Finance',
    Instructor: 'Instructor',
    Staff: 'Staff',
    Guardian: 'Parent',
};

/** Generates a readable temporary sign-in password tailored to the assigned role (e.g. `Instructor@4829`). */
export function generateRolePassword(role: string): string {
    return generatePassword(ROLE_PASSWORD_PREFIX[role] ?? 'User');
}

export function verifyPassword(password: string, stored: string) {
    const [algorithm, salt, hash] = stored.split('$');
    if (algorithm !== 'scrypt' || !salt || !hash) return false;
    const expected = Buffer.from(hash, 'base64url');
    const actual = scryptSync(password, Buffer.from(salt, 'base64url'), expected.length);
    return timingSafeEqual(actual, expected);
}

export interface SessionClaims {
    sub: string;          // user id
    name: string;
    tid: string | null;   // academy (tenant) id; null for a platform operator outside any academy
    role: UserRole;
    bid: string | null;   // branch scope; null = all branches
    pa: boolean;          // platform administrator
    exp: number;          // expiry, epoch seconds
    iat?: number;         // issued at, epoch milliseconds (tokens since 2026-12-24; used to end sessions after a password reset)
}

const SESSION_HOURS = 12;

const DEV_SECRET = 'classsphere-dev-secret-key-at-least-32-chars-long-123456';
let warnedDevSecret = false;

/** Signing secret. Production must set AUTH_SECRET (≥ 32 chars); the built-in key is only for local development and tests. */
function secret() {
    const value = process.env.AUTH_SECRET;
    if (value) {
        if (value.length < 32) throw new Error('AUTH_SECRET must be at least 32 characters (ClassSphere_api/.env)');
        return value;
    }
    if (process.env.NODE_ENV === 'production') {
        throw new Error('AUTH_SECRET is not set. Refusing to sign or verify sessions with a built-in key in production.');
    }
    if (!warnedDevSecret) {
        warnedDevSecret = true;
        console.warn('[auth] AUTH_SECRET is not set: using the built-in development key. Never deploy like this.');
    }
    return DEV_SECRET;
}

const sign = (payload: string) => createHmac('sha256', secret()).update(payload).digest('base64url');

export function signToken(claims: Omit<SessionClaims, 'exp' | 'iat'>) {
    const now = Date.now();
    const payload = Buffer.from(JSON.stringify({ ...claims, iat: now, exp: Math.floor(now / 1000) + SESSION_HOURS * 3600 })).toString('base64url');
    return `${payload}.${sign(payload)}`;
}

export function verifyToken(token: string): SessionClaims | null {
    const [payload, signature] = token.split('.');
    if (!payload || !signature) return null;
    const expected = Buffer.from(sign(payload));
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
    let claims: SessionClaims & { purpose?: string };
    try {
        claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    } catch {
        return null;
    }
    // Purpose tokens (password-reset challenges, OAuth state) are signed with the same key but are never sessions
    if (claims.purpose || !claims.sub || !claims.role) return null;
    return claims.exp > Date.now() / 1000 ? claims : null;
}

/** Short-lived signed token for one purpose (e.g. OAuth state). It can never be used as a session token. */
export function signPurposeToken(purpose: string, data: Record<string, string>, ttlSeconds: number) {
    const payload = Buffer.from(JSON.stringify({ ...data, purpose, exp: Math.floor(Date.now() / 1000) + ttlSeconds })).toString('base64url');
    return `${payload}.${sign(payload)}`;
}

export function verifyPurposeToken(token: string, purpose: string): Record<string, string> | null {
    const [payload, signature] = String(token).split('.');
    if (!payload || !signature) return null;
    const expected = Buffer.from(sign(payload));
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
    try {
        const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
        return claims.purpose === purpose && claims.exp > Date.now() / 1000 ? claims : null;
    } catch {
        return null;
    }
}

export interface ResetChallengeClaims {
    purpose: 'password_reset';
    sub: string;
    otpHash: string;
    /** Fingerprint of the password hash at issue time: once the password changes, the challenge is spent (single use). */
    pv: string;
    /**
     * Every sign-in of the email the code was sent to (045_account_contexts: one per academy and portal), each with its
     * own fingerprint. The person picks which one to reset; resetting one never changes the others. Absent in older tokens.
     */
    accounts?: { sub: string; pv: string }[];
    exp: number;
}

/** Short fingerprint of a stored password hash (never the hash itself). */
export function passwordVersion(passwordHash: string) {
    return createHmac('sha256', secret()).update(`pv:${passwordHash}`).digest('base64url').slice(0, 22);
}

export function hashOtp(userId: string, otp: string) {
    return createHmac('sha256', secret()).update(`otp:${userId}:${otp}`).digest('base64url');
}

export function signResetChallenge(userId: string, otp: string, ttlSeconds = 300, passwordHash = '', others: { userId: string; passwordHash: string }[] = []) {
    const claims: ResetChallengeClaims = {
        purpose: 'password_reset',
        sub: userId,
        otpHash: hashOtp(userId, otp),
        pv: passwordVersion(passwordHash),
        ...(others.length > 0 ? { accounts: [{ sub: userId, pv: passwordVersion(passwordHash) }, ...others.map(o => ({ sub: o.userId, pv: passwordVersion(o.passwordHash) }))] } : {}),
        exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    };
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${payload}.${sign(payload)}`;
}

export function verifyResetChallenge(token: string, otp: string): { valid: true; userId: string; pv: string; accounts: { userId: string; pv: string }[] } | { valid: false; reason: 'invalid' | 'expired' | 'wrong_otp' } {
    const [payload, signature] = token.split('.');
    if (!payload || !signature) return { valid: false, reason: 'invalid' };
    const expected = Buffer.from(sign(payload));
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return { valid: false, reason: 'invalid' };
    let claims: ResetChallengeClaims;
    try {
        claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as ResetChallengeClaims;
    } catch {
        return { valid: false, reason: 'invalid' };
    }
    if (claims.purpose !== 'password_reset' || !claims.sub || !claims.otpHash) return { valid: false, reason: 'invalid' };
    if (claims.exp <= Date.now() / 1000) return { valid: false, reason: 'expired' };
    const expectedOtp = Buffer.from(claims.otpHash);
    const actualOtp = Buffer.from(hashOtp(claims.sub, otp));
    if (expectedOtp.length !== actualOtp.length || !timingSafeEqual(expectedOtp, actualOtp)) {
        return { valid: false, reason: 'wrong_otp' };
    }
    const accounts = Array.isArray(claims.accounts) && claims.accounts.length > 0
        ? claims.accounts.filter(a => a && typeof a.sub === 'string').map(a => ({ userId: a.sub, pv: String(a.pv ?? '') }))
        : [{ userId: claims.sub, pv: claims.pv ?? '' }];
    return { valid: true, userId: claims.sub, pv: claims.pv ?? '', accounts };
}
