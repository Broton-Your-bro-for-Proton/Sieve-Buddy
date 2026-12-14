// Keeps password logins rare. Proton's abuse protection reacts to repeated logins from unknown clients,
// so: at most a few attempts per window and growing pauses after failures. Unusual activity reported by
// Proton causes no pause: the user is told to sign in at the Proton web login first and may then try
// again. Refreshing an existing session is not affected.

import { dateLocale, t } from './i18n.js';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const WINDOW = 15 * MINUTE;
const MAX_ATTEMPTS = 3;
const BACKOFF_BASE = 5 * MINUTE;
const BACKOFF_MAX = 6 * HOUR;

// Codes that are part of a normal login conversation and must not cause a pause
const NEUTRAL_CODES = new Set([
  8002, // wrong credentials / wrong 2FA code (still counted as an attempt)
  9001, // human verification required
]);

export class LoginBlockedError extends Error {
  constructor(until, reason) {
    const when = new Date(until).toLocaleString(dateLocale(), { dateStyle: 'short', timeStyle: 'short' });
    super(t('Login paused until {when}: {reason}', { when, reason }));
    this.name = 'LoginBlockedError';
    this.until = until;
    this.reason = reason;
  }
}

export function isAbuseError(error) {
  // Proton's captcha request links to its appeal-abuse page too, but it is a step of the login, not a block
  if (NEUTRAL_CODES.has(error?.code)) return false;
  return /unusual activity|appeal-abuse|ungewöhnliche aktivität|temporarily limited/i.test(`${error?.message ?? ''} ${JSON.stringify(error?.details ?? '')}`);
}

export class LoginGuard {
  /**
   * @param {{load: () => Promise<object|null>, save: (state: object) => Promise<void>}} store
   * @param {() => number} [now]
   */
  constructor(store, now = () => Date.now()) {
    this.store = store;
    this.now = now;
  }

  async #state() {
    const s = { attempts: [], failures: 0, blockedUntil: 0, reason: null, lastError: null, ...((await this.store.load()) ?? {}) };
    // the 24-hour pause after unusual activity (0.6.5 and earlier) no longer exists; a backoff is at most 6 hours
    if (s.lastError && s.blockedUntil === s.lastError.at + 24 * HOUR) s.blockedUntil = 0;
    return s;
  }

  async status() {
    const s = await this.#state();
    const now = this.now();
    return {
      blockedUntil: s.blockedUntil > now ? s.blockedUntil : null,
      reason: s.blockedUntil > now ? s.reason : null,
      recentAttempts: s.attempts.filter((t) => now - t < WINDOW).length,
      lastError: s.lastError,
    };
  }

  /** Call before every request that sends a password or 2FA code (also the captcha continuation). */
  async beforeAttempt() {
    const s = await this.#state();
    const now = this.now();
    if (s.blockedUntil > now) throw new LoginBlockedError(s.blockedUntil, s.reason);
    s.attempts = s.attempts.filter((t) => now - t < WINDOW);
    if (s.attempts.length >= MAX_ATTEMPTS) {
      const until = s.attempts[0] + WINDOW;
      throw new LoginBlockedError(until, t('at most {max} login attempts in {minutes} minutes', { max: MAX_ATTEMPTS, minutes: WINDOW / MINUTE }));
    }
    s.attempts.push(now);
    await this.store.save(s);
  }

  async onSuccess() {
    const s = await this.#state();
    await this.store.save({ ...s, failures: 0, blockedUntil: 0, reason: null });
  }

  /** Records a failed login (or a refresh/API error that looks like an abuse block). */
  async onError(error) {
    const s = await this.#state();
    const now = this.now();
    s.lastError = { at: now, status: error?.status ?? null, code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 300) };
    if (!isAbuseError(error) && !NEUTRAL_CODES.has(error?.code) && error?.name !== 'LoginBlockedError') {
      s.failures += 1;
      const pause = Math.min(BACKOFF_MAX, BACKOFF_BASE * 2 ** (s.failures - 1));
      s.blockedUntil = now + pause;
      s.reason = t('Paused after {count} failed logins ({code})', { count: s.failures, code: error?.code ?? error?.status ?? t('Error') });
    }
    await this.store.save(s);
  }

  /** Manual reset, e.g. after the user checked the account in Proton's own login. */
  async reset() {
    await this.store.save({ attempts: [], failures: 0, blockedUntil: 0, reason: null, lastError: null });
  }
}

/** A guard that never blocks – for tests or callers that do their own limiting. */
export const noopGuard = { beforeAttempt: async () => {}, onSuccess: async () => {}, onError: async () => {}, status: async () => ({}) };
