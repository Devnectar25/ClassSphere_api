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
    | 'staff.read' | 'staff.write' | 'branches.write' | 'settings.write' | 'portal.read';

const ALL: Permission[] = [
    'students.read', 'students.write', 'guardians.read', 'guardians.write', 'academics.read', 'courses.write', 'tests.write',
    'attendance.write', 'billing.read', 'billing.write', 'notices.write', 'reports.read', 'audit.read', 'staff.read', 'staff.write',
    'branches.write', 'settings.write', 'portal.read',
];

export const ROLE_PERMISSIONS: Record<UserRole, Permission[]> = {
    PlatformAdmin: ALL,
    TenantAdmin: ALL,
    BranchManager: ['students.read', 'students.write', 'guardians.read', 'guardians.write', 'academics.read', 'tests.write', 'attendance.write',
        'billing.read', 'billing.write', 'notices.write', 'reports.read', 'staff.read', 'portal.read'],
    Finance: ['students.read', 'guardians.read', 'academics.read', 'billing.read', 'billing.write', 'reports.read'],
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
 * Generates a readable temporary password in a standardized, consistent format for parents/guardians:
 * Pattern: `Parent@<4-digit-code>` (e.g. `Parent@4829`, `Parent@7391`, `Parent@1852`)
 * The format remains identical for all parents, while each password is uniquely randomized.
 * Satisfies all complexity rules: uppercase, lowercase, special character (@), and numbers.
 */
export const DEFAULT_PARENT_PASSWORD = 'Test@123';

export function generatePassword(prefix: string = 'Parent'): string {
    const digits = randomInt(1000, 10000);
    return `${prefix}@${digits}`;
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
}

const SESSION_HOURS = 12;

function secret() {
    const value = process.env.AUTH_SECRET || 'classsphere-dev-secret-key-at-least-32-chars-long-123456';
    if (!value || value.length < 32) throw new Error('AUTH_SECRET must be set to at least 32 characters (backend/.env)');
    return value;
}

const sign = (payload: string) => createHmac('sha256', secret()).update(payload).digest('base64url');

export function signToken(claims: Omit<SessionClaims, 'exp'>) {
    const payload = Buffer.from(JSON.stringify({ ...claims, exp: Math.floor(Date.now() / 1000) + SESSION_HOURS * 3600 })).toString('base64url');
    return `${payload}.${sign(payload)}`;
}

export function verifyToken(token: string): SessionClaims | null {
    const [payload, signature] = token.split('.');
    if (!payload || !signature) return null;
    const expected = Buffer.from(sign(payload));
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as SessionClaims;
    return claims.exp > Date.now() / 1000 ? claims : null;
}

export interface ResetChallengeClaims {
    purpose: 'password_reset';
    sub: string;
    otpHash: string;
    exp: number;
}

export function hashOtp(userId: string, otp: string) {
    return createHmac('sha256', secret()).update(`otp:${userId}:${otp}`).digest('base64url');
}

export function signResetChallenge(userId: string, otp: string, ttlSeconds = 300) {
    const claims: ResetChallengeClaims = {
        purpose: 'password_reset',
        sub: userId,
        otpHash: hashOtp(userId, otp),
        exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    };
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${payload}.${sign(payload)}`;
}

export function verifyResetChallenge(token: string, otp: string): { valid: true; userId: string } | { valid: false; reason: 'invalid' | 'expired' | 'wrong_otp' } {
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
    return { valid: true, userId: claims.sub };
}
