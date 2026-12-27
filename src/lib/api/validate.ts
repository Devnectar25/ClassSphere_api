/**
 * Shared server-side input validation. Route handlers must not trust the UI's checks: every rule the UI applies is
 * repeated here so a direct API call gets the same friendly 400 instead of junk data or a raw PostgreSQL error.
 *
 * Helpers throw a ValidationError (SQLSTATE 22023), which `fail()` in respond.ts maps to 400 Validation Error.
 */
export const EMAIL = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*\.[a-zA-Z]{2,}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

export class ValidationError extends Error {
    code = '22023';
    constructor(message: string) {
        super(message);
        this.name = 'ValidationError';
    }
}

export function invalid(message: string): never {
    throw new ValidationError(message);
}

/** Indian numbers (optionally +91 / 91 / 0 prefixed): 10 digits starting 6–9. Other +country numbers: 7–15 digits. */
export function isValidMobile(phone: string) {
    if (!/^\+?[\d\s\-()]+$/.test(phone)) return false;
    const digits = phone.replace(/\D/g, '');
    const international = phone.startsWith('+');
    if (!international || digits.startsWith('91')) {
        let national = digits;
        if (international || (digits.length === 12 && digits.startsWith('91'))) national = digits.slice(2);
        else if (digits.length === 11 && digits.startsWith('0')) national = digits.slice(1);
        return /^[6-9]\d{9}$/.test(national) && !/^(\d)\1{9}$/.test(national);
    }
    return digits.length >= 7 && digits.length <= 15;
}

/** Same password policy as self-service sign-up. Returns the problem, or null when the password is acceptable. */
export function passwordProblem(password: string): string | null {
    if (password.length < 8 || password.length > 64) return 'Password must be 8 to 64 characters.';
    if (/\s/.test(password)) return 'Password cannot contain spaces.';
    if (!/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/[0-9]/.test(password) || !/[^a-zA-Z0-9\s]/.test(password)) {
        return 'Password must include an uppercase letter, a lowercase letter, a number and a special character.';
    }
    return null;
}

/** Trimmed text with collapsed spaces. Required unless `optional`; returns null for an empty optional value. */
export function text(value: unknown, label: string, opts: { min?: number; max: number; optional?: boolean }): string | null {
    if (value !== undefined && value !== null && typeof value !== 'string') invalid(`${label} must be text.`);
    const s = String(value ?? '').trim().replace(/\s+/g, ' ');
    if (!s) {
        if (opts.optional) return null;
        invalid(`${label} is required.`);
    }
    if (opts.min && s.length < opts.min) invalid(`${label} must be at least ${opts.min} characters.`);
    if (s.length > opts.max) invalid(`${label} must be ${opts.max} characters or fewer.`);
    return s;
}

export function requiredText(value: unknown, label: string, opts: { min?: number; max: number }): string {
    return text(value, label, opts) as string;
}

/** A finite number within bounds; `integer` refuses decimals. Returns null for an empty optional value. */
export function num(value: unknown, label: string, opts: { min?: number; max?: number; integer?: boolean; optional?: boolean } = {}): number | null {
    if (value === undefined || value === null || value === '') {
        if (opts.optional) return null;
        invalid(`${label} is required.`);
    }
    // Strings must be plain decimals: Number() would also take '1e3', '0x10' or whitespace (= 0)
    if (typeof value !== 'number' && typeof value !== 'string') invalid(`${label} must be a number.`); // not [5], true or {}
    const raw = typeof value === 'number' ? null : String(value).trim();
    if (raw !== null && !/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(raw)) invalid(`${label} must be a number.`);
    const n = raw === null ? value as number : Number(raw);
    if (!Number.isFinite(n)) invalid(`${label} must be a number.`);
    if (opts.integer && !Number.isInteger(n)) invalid(`${label} must be a whole number.`);
    if (opts.min !== undefined && n < opts.min) invalid(`${label} must be at least ${opts.min}.`);
    if (opts.max !== undefined && n > opts.max) invalid(`${label} must be at most ${opts.max}.`);
    return n;
}

export function email(value: unknown, label = 'Email', opts: { optional?: boolean } = {}): string | null {
    const s = String(value ?? '').trim().toLowerCase();
    if (!s) {
        if (opts.optional) return null;
        invalid(`${label} is required.`);
    }
    if (s.length > 254 || s.split('@')[0].length > 64 || /\.\./.test(s) || !EMAIL.test(s)) invalid(`Enter a valid ${label.toLowerCase()}.`);
    return s;
}

export function phone(value: unknown, label = 'Phone number', opts: { optional?: boolean } = {}): string | null {
    const s = String(value ?? '').trim();
    if (!s) {
        if (opts.optional) return null;
        invalid(`${label} is required.`);
    }
    if (!isValidMobile(s)) invalid(`Enter a valid ${label.toLowerCase()} (10 digits starting 6–9, or with a country code).`);
    return s;
}

export function uuid(value: unknown, label: string, opts: { optional?: boolean } = {}): string | null {
    const s = String(value ?? '').trim();
    if (!s) {
        if (opts.optional) return null;
        invalid(`${label} is required.`);
    }
    if (!UUID.test(s)) invalid(`${label} is not a valid id.`);
    return s;
}

/** A real calendar date in YYYY-MM-DD form (rejects 2026-13-45, 2026-02-30). */
export function date(value: unknown, label: string, opts: { optional?: boolean } = {}): string | null {
    const s = String(value ?? '').trim().slice(0, 10);
    if (!s) {
        if (opts.optional) return null;
        invalid(`${label} is required.`);
    }
    const d = new Date(`${s}T00:00:00Z`);
    if (!DATE.test(s) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) invalid(`${label} must be a valid date (YYYY-MM-DD).`);
    return s;
}

export function time(value: unknown, label: string): string {
    const s = String(value ?? '').trim();
    if (!TIME.test(s)) invalid(`${label} must be a valid time (HH:MM).`);
    return s;
}

/** Today's date (YYYY-MM-DD) in the given IANA timezone. */
export function todayIn(timezone = 'Asia/Kolkata') {
    try {
        return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    } catch {
        return new Date().toISOString().slice(0, 10);
    }
}

export function isValidTimezone(tz: string) {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return true;
    } catch {
        return false;
    }
}

/** Turns a unique-constraint violation into a friendly 409 message when the constraint is known. */
export function conflictMessage(err: unknown, messages: Record<string, string>): string | null {
    const e = err as { code?: string; constraint?: string; message?: string };
    if (e?.code !== '23505') return null;
    const key = e.constraint ?? Object.keys(messages).find(k => e.message?.includes(k));
    return key ? messages[key] ?? null : null;
}
