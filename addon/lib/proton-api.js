// Minimal client for the (undocumented) Proton web API: SRP login, 2FA, token refresh and mail filters.
// Endpoints follow ProtonMail/WebClients (packages/shared/lib/api/{auth,filters}.ts).

import { isAbuseError, noopGuard } from './login-guard.js';
import { secureUrl } from './secure-url.js';
import { getSrpProofs } from './srp.js';
import { t } from './i18n.js';

export const DEFAULT_SETTINGS = {
  apiBase: 'https://mail.proton.me/api',
  appVersion: 'Other',
};

export const FILTER_VERSION = 2;
const SUCCESS_CODES = new Set([1000, 1001]);
const HUMAN_VERIFICATION_CODE = 9001;
const TWO_FACTOR_TOTP = 1;
const MAX_TOTP_TRIES = 3;
const TOO_MANY_ACTIVE_FILTERS = 50016;
const WRONG_CREDENTIALS = 8002;

export const LABEL_TYPE = { LABEL: 1, FOLDER: 3 };

export class ProtonApiError extends Error {
  constructor(message, { status, code, details } = {}) {
    super(message);
    this.name = 'ProtonApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  get needsHumanVerification() {
    return this.code === HUMAN_VERIFICATION_CODE;
  }
}

export class ProtonClient {
  /**
   * @param {object} options
   * @param {object} options.bcrypt  bcryptjs instance
   * @param {{load: () => Promise<object|null>, save: (session: object|null) => Promise<void>}} options.store
   */
  /**
   * @param {import('./login-guard.js').LoginGuard} [options.guard] limits password logins (see login-guard.js)
   * @param {(info: {method: string, path: string, status: number, code?: number, message?: string}) => void} [options.onApiError]
   *        called for every failed Proton response (never with tokens or passwords)
   */
  constructor({ bcrypt, store, settings = {}, guard = noopGuard, onApiError = () => {} }) {
    this.bcrypt = bcrypt;
    this.store = store;
    this.settings = { ...DEFAULT_SETTINGS, ...settings };
    this.guard = guard;
    this.onApiError = onApiError;
    this.session = null;
    this.refreshing = null;
  }

  get isLoggedIn() {
    return Boolean(this.session?.UID && this.session?.RefreshToken && !this.session.pending2FA);
  }

  async restore() {
    this.session = await this.store.load();
    this.storedUid = this.session?.UID ?? null;
    return this.isLoggedIn;
  }

  /** Whether the session in memory is the stored one, which other add-on pages share. */
  get #shared() {
    return Boolean(this.session) && this.storedUid === this.session.UID;
  }

  async #save(session) {
    await this.store.save(session);
    this.storedUid = session?.UID ?? null;
  }

  async request(method, path, { body, query, auth = true, headers = {}, retry = true } = {}) {
    const url = new URL(`${secureUrl(this.settings.apiBase).href.replace(/\/$/, '')}/${path}`);
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);

    const allHeaders = {
      Accept: 'application/vnd.protonmail.v1+json',
      'x-pm-appversion': this.settings.appVersion,
      ...headers,
    };
    if (body !== undefined) allHeaders['Content-Type'] = 'application/json';
    if (auth && this.session?.UID) {
      allHeaders['x-pm-uid'] = this.session.UID;
      if (this.session.AccessToken) allHeaders.Authorization = `Bearer ${this.session.AccessToken}`;
    }

    const response = await fetch(url, {
      method,
      headers: allHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'omit',
    });

    if (response.status === 401 && auth && retry && this.session?.RefreshToken && !this.session.pending2FA) {
      // a session another page refreshed earlier may itself have an expired access token: then refresh once more
      const adopted = await this.refresh();
      return this.request(method, path, { body, query, auth, headers, retry: adopted === 'adopted' });
    }

    let data = null;
    try {
      data = await response.json();
    } catch {
      // empty or non-JSON body
    }

    if (!response.ok || (data && 'Code' in data && !SUCCESS_CODES.has(data.Code))) {
      try {
        this.onApiError({ method, path, status: response.status, code: data?.Code, message: data?.Error });
      } catch {
        // logging must never break a request
      }
      throw new ProtonApiError(data?.Error || `HTTP ${response.status}`, {
        status: response.status,
        code: data?.Code,
        details: data?.Details,
      });
    }
    return data;
  }

  // ---------- Authentication ----------

  /**
   * Starts an SRP login. Resolves to {twoFactor: true} when a TOTP code is still needed.
   * Throws ProtonApiError with needsHumanVerification when Proton asks for a captcha.
   */
  async login(username, password, humanVerification) {
    // a captcha continuation sends the password to Proton again, so it counts like a new attempt
    await this.guard.beforeAttempt();
    try {
      const result = await this.#login(username, password, humanVerification);
      await this.guard.onSuccess();
      return result;
    } catch (error) {
      await this.guard.onError(error);
      if (!isAbuseError(error)) throw error;
      throw new ProtonApiError(
        t('Proton reports unusual activity and has limited access to the account. Sign in once at the Proton web login, then try again here.'),
        { status: error.status, code: error.code, details: error.details },
      );
    }
  }

  async #login(username, password, humanVerification) {
    const hvHeaders = humanVerification
      ? {
          'x-pm-human-verification-token': humanVerification.token,
          'x-pm-human-verification-token-type': humanVerification.type,
        }
      : {};

    this.session = null;
    const info = await this.request('POST', 'core/v4/auth/info', {
      body: { Username: username },
      auth: false,
      headers: hvHeaders,
    });

    const proofs = await getSrpProofs({
      version: info.Version,
      password,
      salt: info.Salt,
      signedModulus: info.Modulus,
      serverEphemeral: info.ServerEphemeral,
      bcrypt: this.bcrypt,
    });

    const auth = await this.request('POST', 'core/v4/auth', {
      body: {
        Username: username,
        ClientEphemeral: proofs.clientEphemeral,
        ClientProof: proofs.clientProof,
        SRPSession: info.SRPSession,
        PersistentCookies: 0,
      },
      auth: false,
      headers: hvHeaders,
    });

    if (auth.ServerProof !== proofs.expectedServerProof) {
      throw new ProtonApiError(t('Invalid server proof – login canceled'));
    }

    const twoFactor = auth['2FA']?.Enabled ?? auth.TwoFactor ?? 0;
    this.session = {
      UID: auth.UID,
      AccessToken: auth.AccessToken,
      RefreshToken: auth.RefreshToken,
      username,
      pending2FA: Boolean(twoFactor),
      totpFailures: 0,
    };

    if (twoFactor && !(twoFactor & TWO_FACTOR_TOTP)) {
      this.session = null;
      throw new ProtonApiError(t('Only security keys (FIDO2) are enabled as 2FA – the add-on does not support that yet'));
    }
    if (twoFactor) return { twoFactor: true };

    await this.#save(this.session);
    return { twoFactor: false };
  }

  async submitTotp(code) {
    if (!this.session?.pending2FA) throw new ProtonApiError(t('No login is waiting for a 2FA code'));
    try {
      await this.request('POST', 'core/v4/auth/2fa', { body: { TwoFactorCode: code.trim() }, retry: false });
    } catch (error) {
      await this.guard.onError(error);
      // three wrong codes end the pending login: more tries need a new password login, which the guard limits
      if (error.code === WRONG_CREDENTIALS && ++this.session.totpFailures >= MAX_TOTP_TRIES) {
        await this.logout();
        throw new ProtonApiError(t('Three wrong 2FA codes: please sign in again'), { status: error.status, code: error.code });
      }
      throw error;
    }
    this.session.pending2FA = false;
    await this.#save(this.session);
  }

  async refresh() {
    if (!this.refreshing) {
      this.refreshing = (async () => {
        try {
          // Every add-on page has its own client. Another one may have refreshed meanwhile, which rotates the
          // refresh token, or handed the session over or signed out: the stored session is the current one.
          // A session set in memory only (the service checking an imported one) has nothing to compare with.
          const used = this.session.RefreshToken;
          const shared = this.#shared;
          const stored = shared ? await this.store.load() : this.session;
          if (stored?.UID !== this.session.UID) {
            this.session = null;
            throw new ProtonApiError(t('Signed out in another window'), { status: 401 });
          }
          if (stored.RefreshToken !== used) {
            this.session = stored;
            return 'adopted';
          }
          try {
            const res = await this.request('POST', 'auth/v4/refresh', {
              body: {
                UID: this.session.UID,
                RefreshToken: this.session.RefreshToken,
                ResponseType: 'token',
                GrantType: 'refresh_token',
                RedirectURI: 'https://protonmail.ch',
              },
              headers: { 'x-pm-uid': this.session.UID },
              auth: false,
            });
            this.session = {
              ...this.session,
              AccessToken: res.AccessToken,
              RefreshToken: res.RefreshToken,
            };
            await this.#save(this.session);
          } catch (error) {
            if (isAbuseError(error)) await this.guard.onError(error);
            if (error.status === 400 || error.status === 401 || error.status === 422) {
              // a page that refreshed at the same moment keeps its newer session
              const latest = shared ? await this.store.load() : null;
              if (latest?.UID === this.session?.UID && latest.RefreshToken && latest.RefreshToken !== used) {
                this.session = latest;
                return 'adopted';
              }
              this.session = null;
              await this.#save(null);
            }
            throw error;
          }
        } finally {
          this.refreshing = null;
        }
      })();
    }
    return this.refreshing;
  }

  async logout() {
    try {
      if (this.session) await this.request('DELETE', 'core/v4/auth', { retry: false });
    } catch {
      // the session may already be gone on Proton's side
    }
    this.session = null;
    await this.#save(null);
  }


  // ---------- Filters ----------

  async listFilters() {
    const { Filters = [] } = await this.request('GET', 'mail/v4/filters');
    return Filters;
  }

  async getFilter(id) {
    const { Filter } = await this.request('GET', `mail/v4/filters/${encodeURIComponent(id)}`);
    return Filter;
  }

  async createFilter({ Name, Sieve, Status = 1 }) {
    const before = new Set((await this.listFilters()).map((f) => f.ID));
    try {
      const { Filter } = await this.request('POST', 'mail/v4/filters', {
        body: { Name, Sieve, Status, Version: FILTER_VERSION },
      });
      return Filter;
    } catch (error) {
      // Proton answers 50016 ("too many active filters", free plan) but still creates the filter, disabled.
      // Report it as created, so callers do not retry and pile up duplicates.
      if (error.code !== TOO_MANY_ACTIVE_FILTERS) throw error;
      const added = (await this.listFilters()).find((f) => !before.has(f.ID) && f.Name === Name);
      if (!added) throw error;
      return { ...added, Status: 0, warning: t('Created, but disabled: {message}', { message: error.message }) };
    }
  }

  async updateFilter(id, { Name, Sieve, Status }) {
    const { Filter } = await this.request('PUT', `mail/v4/filters/${encodeURIComponent(id)}`, {
      body: { Name, Sieve, Status, Version: FILTER_VERSION },
    });
    return Filter;
  }

  async deleteFilter(id) {
    await this.request('DELETE', `mail/v4/filters/${encodeURIComponent(id)}`);
  }

  async setFilterEnabled(id, enabled) {
    await this.request('PUT', `mail/v4/filters/${encodeURIComponent(id)}/${enabled ? 'enable' : 'disable'}`);
  }

  async reorderFilters(filterIds) {
    await this.request('PUT', 'mail/v4/filters/order', { body: { FilterIDs: filterIds } });
  }

  /** Returns CodeMirror-style annotations ({from, to, message, severity}); empty when the script is valid. */
  async checkSieve(sieve) {
    const { Issues = [] } = await this.request('PUT', 'mail/v4/filters/check', {
      body: { Sieve: sieve, Version: FILTER_VERSION },
    });
    return Issues;
  }

  async listLabels(type) {
    const { Labels = [] } = await this.request('GET', 'core/v4/labels', { query: { Type: type } });
    return Labels;
  }
}
