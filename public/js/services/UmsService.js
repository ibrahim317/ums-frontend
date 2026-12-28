import { HttpClient } from './HttpClient.js';
import { SAVED_LOGIN, PENDING_SESSION, available, saveActive, startPending, isPending, resumeUnverifiedAccount } from './CredentialService.js';

const UMS_BASE_URL = 'https://ums.asu.edu.eg';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0';
export const UMS_PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$#!%*?&])[A-Za-z\d@$#!%*?&]{8,}$/;

const UMS_CONNECT_TIMEOUT_MS = 5000;
const UMS_READ_TIMEOUT_MS = 25000;
const UMS_PROBE_CONNECT_TIMEOUT_MS = 4500;
const UMS_PROBE_READ_TIMEOUT_MS = 6500;
const OFFLINE_CIRCUIT_TTL_MS = 15000;
const ONLINE_STATUS_TTL_MS = 12000;
const OFFLINE_HTTP_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524, 525, 526]);

export class PasswordResetRequiredError extends Error {
    constructor(resetInfo = {}, cookies = '') {
        super('يتطلب نظام UMS إعادة تعيين كلمة المرور قبل المتابعة.');
        this.name = 'PasswordResetRequiredError';
        this.code = 'PASSWORD_RESET_REQUIRED';
        this.resetInfo = resetInfo;
        this.cookies = cookies;
    }
}

export class InvalidCredentialsError extends Error {
    constructor(message = 'تغيّرت كلمة مرور حسابك في نظام UMS أو أن بيانات الدخول غير صحيحة.', username = '') {
        super(message);
        this.name = 'InvalidCredentialsError';
        this.code = 'INVALID_CREDENTIALS';
        this.username = username;
    }
}

export class UmsOfflineError extends Error {
    constructor(
        message = 'نظام UMS الرسمي (ums.asu.edu.eg) متوقف حالياً ولا يستجيب. يرجى المحاولة لاحقاً عند عودة الموقع للعمل.',
        reason = 'unreachable',
        statusCode = null
    ) {
        super(message);
        this.name = 'UmsOfflineError';
        this.code = 'UMS_OFFLINE';
        this.reason = reason;
        this.statusCode = statusCode;
        this.isUmsOffline = true;
    }
}

/**
 * UmsService acts as the core application service, coordinating data flow
 * between the HTTP layer, the Storage/Cache layer, and the HTML Parser layer.
 */
export class UmsService {
    /**
     * @param {HttpClient} httpClient 
     * @param {StorageService} storageService 
     * @param {UmsParser} umsParser 
     * @param {Function} getCulture - returns 'ar' or 'en'
     */
    constructor(httpClient, storageService, umsParser, getCulture = () => 'ar') {
        this.http = httpClient;
        this.storage = storageService;
        this.parser = umsParser;
        this.getCulture = getCulture;
        this.activeCookies = null;
        this.activeCookiesTime = null;
        this.pendingPasswordReset = null;
        this._healthState = {
            online: null,
            slow: false,
            reason: null,
            statusCode: null,
            latencyMs: 0,
            checkedAt: 0
        };
        this._inFlightHealthProbe = null;
        this.sessionGeneration = 0;
    }

    endSession() {
        this.sessionGeneration++;
        this.activeCookies = null;
        this.activeCookiesTime = null;
        this.pendingPasswordReset = null;
        this._loginPromise = null;
    }

    _markUmsOnline(latencyMs = 0, slow = false, statusCode = null) {
        this._healthState = {
            online: true,
            slow: Boolean(slow),
            reason: slow ? 'slow_response' : null,
            statusCode,
            latencyMs,
            checkedAt: Date.now()
        };
    }

    _markUmsOffline(reason = 'unreachable', statusCode = null, latencyMs = 0) {
        this._healthState = {
            online: false,
            slow: false,
            reason,
            statusCode,
            latencyMs,
            checkedAt: Date.now()
        };
    }

    isUmsKnownOffline() {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            return true;
        }
        if (this._healthState.online !== false) return false;
        return (Date.now() - this._healthState.checkedAt) < OFFLINE_CIRCUIT_TTL_MS;
    }

    getUmsHealthSnapshot() {
        return {
            online: this._healthState.online,
            slow: this._healthState.slow,
            reason: this._healthState.reason,
            statusCode: this._healthState.statusCode,
            latencyMs: this._healthState.latencyMs,
            checkedAt: this._healthState.checkedAt ? new Date(this._healthState.checkedAt).toISOString() : null
        };
    }

    _isMaintenanceHtml(html) {
        if (!html || typeof html !== 'string') return false;
        const lower = html.toLowerCase();
        return (
            lower.includes('service unavailable') ||
            lower.includes('http error 503') ||
            lower.includes('app_offline') ||
            lower.includes('under maintenance') ||
            lower.includes('temporarily unavailable') ||
            html.includes('تحت الصيانة') ||
            html.includes('جاري الصيانة') ||
            html.includes('الموقع غير متاح')
        );
    }

    _getOfflineMessage(reason = 'unreachable') {
        const isAr = this.getCulture() === 'ar';
        if (reason === 'device_offline') {
            return isAr
                ? 'لا يوجد اتصال بالإنترنت حالياً. تحقق من الشبكة وحاول مرة أخرى.'
                : 'No internet connection. Please check your network and try again.';
        }
        if (reason === 'dns_error') {
            return isAr
                ? 'تعذر الوصول إلى موقع نظام UMS الرسمي (ums.asu.edu.eg). تحقق من اتصال الإنترنت أو حاول لاحقاً.'
                : 'Unable to reach official UMS (ums.asu.edu.eg). Please check your internet connection or try again later.';
        }
        return isAr
            ? 'نظام UMS الرسمي (ums.asu.edu.eg) متوقف حالياً ولا يستجيب. يرجى المحاولة لاحقاً عند عودة الموقع للعمل.'
            : 'The official UMS (ums.asu.edu.eg) is currently offline and not responding. Please try again later.';
    }

    _classifyNativeError(error, elapsedMs, connectTimeoutMs) {
        const raw = `${error?.code || ''} ${error?.message || ''} ${typeof error === 'string' ? error : ''}`;
        const lower = raw.toLowerCase();

        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            return { type: 'offline', reason: 'device_offline' };
        }

        // Explicitly detect read timeout AFTER TCP+TLS connect succeeded -> slow, NOT offline!
        if (lower.includes('read timed out') || lower.includes('read timeout')) {
            return { type: 'slow', reason: 'slow_response' };
        }

        if (lower.includes('unknownhost') || lower.includes('unable to resolve host') || lower.includes('enotfound') || lower.includes('eai_again')) {
            return { type: 'offline', reason: 'dns_error' };
        }

        if (lower.includes('econnrefused') || lower.includes('connection refused')) {
            return { type: 'offline', reason: 'connection_refused' };
        }

        if (lower.includes('ehostunreach') || lower.includes('enetunreach') || lower.includes('noroutetohost') || lower.includes('no route to host') || lower.includes('network is unreachable') || lower.includes('host is unreachable')) {
            return { type: 'offline', reason: 'host_unreachable' };
        }

        if (lower.includes('connect timed out') || lower.includes('connecttimeout') || lower.includes('failed to connect')) {
            return { type: 'offline', reason: 'connect_timeout' };
        }

        // Generic timeout / abort: distinguish connect timeout vs slow read timeout via elapsed duration
        if (lower.includes('timed out') || lower.includes('timeout') || error?.name === 'AbortError') {
            if (elapsedMs >= connectTimeoutMs + 1500) {
                return { type: 'slow', reason: 'slow_response' };
            }
            return { type: 'offline', reason: 'connect_timeout' };
        }

        if (lower.includes('econnreset') || lower.includes('connection reset') || lower.includes('failed to fetch') || lower.includes('networkerror') || lower.includes('socket') || lower.includes('sslhandshake')) {
            return { type: 'offline', reason: 'connection_reset' };
        }

        return { type: 'other', reason: null };
    }

    /**
     * Wraps UMS HTTP calls with separate connectTimeout (5s) and readTimeout (25s),
     * fast offline classification, and automatic circuit breaker updates.
     */
    async _requestUms(options, redirects = 0) {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            this._markUmsOffline('device_offline', null, 0);
            throw new UmsOfflineError(this._getOfflineMessage('device_offline'), 'device_offline', null);
        }

        const connectTimeout = options.connectTimeout ?? UMS_CONNECT_TIMEOUT_MS;
        const readTimeout = options.readTimeout ?? UMS_READ_TIMEOUT_MS;
        const startedAt = Date.now();

        const generation = this.sessionGeneration;
        try {
            const response = await this.http.request({
                ...options,
                url: this._resolveUmsUrl(options.url),
                disableRedirects: true,
                connectTimeout,
                readTimeout
            });
            if (generation !== this.sessionGeneration) throw new Error('Session ended');
            // Only follow GETs, validating every destination before sending session cookies.
            if (!options.disableRedirects && options.method === 'GET' &&
                [301, 302, 303, 307, 308].includes(response.status)) {
                const location = this._getHeaderString(response.headers, 'location');
                if (!location || redirects >= 4) throw new Error('Invalid UMS redirect');
                const url = this._resolveUmsUrl(new URL(location, options.url).href);
                const headers = { ...options.headers };
                const received = HttpClient.extractCookies(HttpClient.getHeaderValue(response.headers, 'set-cookie'));
                if (received) headers.Cookie = HttpClient.mergeCookies(headers.Cookie || '', received);
                return this._requestUms({ ...options, headers, url }, redirects + 1);
            }
            const elapsedMs = Date.now() - startedAt;

            if (OFFLINE_HTTP_STATUSES.has(response.status)) {
                const reason = `http_${response.status}`;
                this._markUmsOffline(reason, response.status, elapsedMs);
                throw new UmsOfflineError(
                    `نظام UMS الرسمي متوقف حالياً (خطأ خادم ${response.status}). يرجى المحاولة لاحقاً.`,
                    reason,
                    response.status
                );
            }

            this._markUmsOnline(elapsedMs, elapsedMs > 5000, response.status);
            return response;
        } catch (error) {
            if (error?.code === 'UMS_OFFLINE' || error?.code === 'VAULT_UNAVAILABLE' || generation !== this.sessionGeneration) throw error;
            if (error?.code === 'UMS_CONNECTION_FAILED') {
                throw new UmsOfflineError(this._getOfflineMessage('unreachable'));
            }
            const elapsedMs = Date.now() - startedAt;
            const classified = this._classifyNativeError(error, elapsedMs, connectTimeout);

            if (classified.type === 'offline') {
                this._markUmsOffline(classified.reason, null, elapsedMs);
                throw new UmsOfflineError(this._getOfflineMessage(classified.reason), classified.reason, null);
            }
            if (classified.type === 'slow') {
                const slowErr = new Error('استغرق نظام UMS وقتاً طويلاً للرد. يرجى المحاولة مرة أخرى.');
                slowErr.code = 'UMS_SLOW_TIMEOUT';
                throw slowErr;
            }
            throw error;
        }
    }

    /**
     * Fast two-tier UMS reachability check for Capacitor/browser mode:
     *  - connectTimeout: 4.5s (catches refused/unreachable in ~20-100ms, blackhole in 4.5s)
     *  - readTimeout: 6.5s (if connect succeeds and only read times out -> online: true, slow: true; zero false flags!)
     *  - 2xx / 3xx redirects / 4xx / 500 on HEAD -> online: true (zero false flags on redirects!)
     *  - 502 / 503 / 504 / 520-526 -> online: false
     */
    async checkUmsStatus(force = false) {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            this._markUmsOffline('device_offline', null, 0);
            return {
                success: true,
                online: false,
                slow: false,
                reason: 'device_offline',
                statusCode: null,
                latencyMs: 0,
                checkedAt: new Date().toISOString(),
                fromCache: false
            };
        }

        if (!force && this._healthState.online !== null) {
            const age = Date.now() - this._healthState.checkedAt;
            const ttl = this._healthState.online ? ONLINE_STATUS_TTL_MS : OFFLINE_CIRCUIT_TTL_MS;
            if (age < ttl) {
                return { success: true, ...this.getUmsHealthSnapshot(), fromCache: true };
            }
        }

        if (!force && this._inFlightHealthProbe) {
            return this._inFlightHealthProbe;
        }

        const runProbe = async () => {
            const startedAt = Date.now();
            try {
                const res = await this.http.request({
                    url: `${UMS_BASE_URL}/App/Login_Form`,
                    method: 'HEAD',
                    headers: {
                        'User-Agent': USER_AGENT,
                        'Accept': '*/*'
                    },
                    disableRedirects: true,
                    connectTimeout: UMS_PROBE_CONNECT_TIMEOUT_MS,
                    readTimeout: UMS_PROBE_READ_TIMEOUT_MS
                });
                const latencyMs = Date.now() - startedAt;

                if (OFFLINE_HTTP_STATUSES.has(res.status)) {
                    const reason = `http_${res.status}`;
                    this._markUmsOffline(reason, res.status, latencyMs);
                    return {
                        success: true,
                        online: false,
                        slow: false,
                        reason,
                        statusCode: res.status,
                        latencyMs,
                        checkedAt: new Date().toISOString(),
                        fromCache: false
                    };
                }

                // 2xx, 3xx redirects, 4xx, or 500 on HEAD all confirm UMS is reachable and online
                const slow = latencyMs > 3000;
                this._markUmsOnline(latencyMs, slow, res.status);
                return {
                    success: true,
                    online: true,
                    slow,
                    reason: null,
                    statusCode: res.status,
                    latencyMs,
                    checkedAt: new Date().toISOString(),
                    fromCache: false
                };
            } catch (err) {
                const latencyMs = Date.now() - startedAt;
                const classified = this._classifyNativeError(err, latencyMs, UMS_PROBE_CONNECT_TIMEOUT_MS);

                if (classified.type === 'slow') {
                    // Connect succeeded, only read timed out -> server is alive & slow, NEVER false-flag offline!
                    this._markUmsOnline(latencyMs, true, null);
                    return {
                        success: true,
                        online: true,
                        slow: true,
                        reason: 'slow_response',
                        statusCode: null,
                        latencyMs,
                        checkedAt: new Date().toISOString(),
                        fromCache: false
                    };
                }

                const reason = classified.reason || 'unreachable';
                this._markUmsOffline(reason, null, latencyMs);
                return {
                    success: true,
                    online: false,
                    slow: false,
                    reason,
                    statusCode: null,
                    latencyMs,
                    checkedAt: new Date().toISOString(),
                    fromCache: false
                };
            }
        };

        const promise = runProbe();
        this._inFlightHealthProbe = promise;
        promise.finally(() => {
            if (this._inFlightHealthProbe === promise) {
                this._inFlightHealthProbe = null;
            }
        });
        return promise;
    }

    /** Appends Culture cookie to an existing cookie string */
    _withCulture(cookies, forcedCulture = null) {
        const culture = forcedCulture || this.getCulture();
        // Remove any existing Culture cookie to avoid duplicates
        const cleaned = (cookies || '').split(/;\s*/).filter(c => c && !c.trim().toLowerCase().startsWith('culture=')).join('; ');
        return cleaned ? `${cleaned}; Culture=${culture}` : `Culture=${culture}`;
    }

    _isPasswordResetUrl(location) {
        if (!location || typeof location !== 'string') return false;
        return /\/App\/SetPassword(\/|\?|$)/i.test(location.trim());
    }

    _resolveUmsUrl(location) {
        const url = new URL(location || '/', UMS_BASE_URL);
        if (url.origin !== UMS_BASE_URL || url.username || url.password) throw new Error('Unexpected UMS redirect');
        return url.href;
    }

    _toPublicResetInfo(username, resetInfo = {}) {
        return {
            username: username || '',
            email: resetInfo.email || '',
            studentName: resetInfo.studentName || '',
            error: resetInfo.error || '',
            passwordPattern: resetInfo.passwordPattern || UMS_PASSWORD_REGEX.source
        };
    }

    _storePendingReset(username, currentPassword, cookies, resetInfo) {
        this.pendingPasswordReset = {
            username,
            currentPassword: currentPassword === SAVED_LOGIN ? SAVED_LOGIN : null,
            cookies: cookies || '',
            resetInfo: resetInfo || {}
        };
        return this._toPublicResetInfo(username, resetInfo);
    }

    _validateNewPassword(newPassword, confirmPassword, oldPassword = null) {
        if (!newPassword || typeof newPassword !== 'string') {
            return 'يجب إدخال كلمة المرور الجديدة.';
        }
        if (!confirmPassword || typeof confirmPassword !== 'string') {
            return 'يجب تأكيد كلمة المرور الجديدة.';
        }
        if (newPassword !== confirmPassword) {
            return 'تأكيد كلمة المرور غير مطابق لكلمة المرور الجديدة.';
        }
        if (oldPassword && newPassword === oldPassword) {
            return 'لا يمكن استخدام كلمة المرور القديمة، يرجى إدخال كلمة مرور جديدة مختلفة.';
        }
        if (newPassword.length < 8) {
            return 'يجب أن تكون كلمة المرور 8 أحرف على الأقل.';
        }
        if (!/^[A-Za-z\d@$#!%*?&]+$/.test(newPassword)) {
            return 'يجب أن تحتوي كلمة المرور على أحرف إنجليزية وأرقام والرموز المسموحة فقط (@ $ # ! % * ? &).';
        }
        if (!UMS_PASSWORD_REGEX.test(newPassword)) {
            return 'يجب أن تحتوي كلمة المرور على 8 أحرف على الأقل تشمل حرفاً صغيراً، وحرفاً كبيراً، ورقماً، ورمزاً مميزاً مثل @ $ # ! % * ? &.';
        }
        return null;
    }

    _getHeaderString(headers, name) {
        const val = HttpClient.getHeaderValue(headers, name);
        if (Array.isArray(val)) return String(val[0] || '');
        return val != null ? String(val) : '';
    }

    async _fetchPasswordResetPage(cookies, targetUrl = `${UMS_BASE_URL}/App/SetPassword`) {
        const resolvedUrl = this._resolveUmsUrl(targetUrl || '/App/SetPassword');
        const response = await this._requestUms({
            url: resolvedUrl,
            method: 'GET',
            headers: {
                'User-Agent': USER_AGENT,
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Cookie': this._withCulture(cookies, 'ar')
            }
        });
        const setCookie = HttpClient.extractCookies(HttpClient.getHeaderValue(response.headers, 'set-cookie'));
        const mergedCookies = HttpClient.mergeCookies(cookies, setCookie);
        const htmlText = await response.text();
        const resetInfo = this.parser.parsePasswordResetPage(htmlText);
        return { cookies: mergedCookies, resetInfo };
    }

    _assertNotPasswordResetHtml(htmlText, responseHeaders, baseCookies) {
        if (htmlText && this.parser.isPasswordResetHtml(htmlText)) {
            const setCookie = HttpClient.extractCookies(HttpClient.getHeaderValue(responseHeaders, 'set-cookie'));
            const mergedCookies = HttpClient.mergeCookies(baseCookies, setCookie);
            const resetInfo = this.parser.parsePasswordResetPage(htmlText);
            const creds = this.storage.getJson('ums_credentials') || {};
            const publicInfo = this._storePendingReset(creds.username || '', SAVED_LOGIN, mergedCookies, resetInfo);
            throw new PasswordResetRequiredError(publicInfo, mergedCookies);
        }
    }

    /** Scope every academic read and write to the verified account and language. */
    _cacheKey(base) {
        const username = this._requireVerifiedSession();
        return this.storage.academicKey(username, `${base}_${this.getCulture()}`);
    }

    _checkCacheOwner(key) {
        const username = this._requireVerifiedSession();
        if (!this.storage.ownsAcademicKey(username, key)) {
            throw new Error('Session ended');
        }
    }

    async _completeOfflineLogin(username, password, reason = 'unreachable') {
        const trimmedUsername = typeof username === 'string' ? username.trim() : '';
        let pendingVerification = true;
        if (password !== SAVED_LOGIN) {
            await startPending(this.storage, trimmedUsername, password);
        } else {
            if (!await available(trimmedUsername)) throw new UmsOfflineError(undefined, reason);
            pendingVerification = resumeUnverifiedAccount(this.storage, trimmedUsername);
            if (!pendingVerification) await saveActive(this.storage, trimmedUsername, password);
        }
        this.pendingPasswordReset = null;
        this.activeCookies = null;
        this.activeCookiesTime = null;
        return {
            success: true,
            token: pendingVerification ? PENDING_SESSION : 'local_session',
            username: trimmedUsername,
            offlineLogin: true,
            pendingVerification,
            umsOffline: true,
            umsOfflineReason: reason || 'unreachable'
        };
    }

    /**
     * Authenticates with UMS, obtaining and caching cookies.
     * First-time offline users get a provisional schedule-only session.
     * @param {string} username 
     * @param {string} password 
     * @param {Object} options
     * @returns {Promise<Object>} Success flag and token
     */
    async login(username, password, options = {}) {
        const generation = this.sessionGeneration;
        const { allowOffline = true } = options || {};
        const trimmedUsername = typeof username === 'string' ? username.trim() : '';
        const loginUrl = 'https://ums.asu.edu.eg/App/Login_Form';

        if (allowOffline !== false && this.isUmsKnownOffline()) {
            const reason = (typeof navigator !== 'undefined' && navigator.onLine === false)
                ? 'device_offline'
                : (this._healthState.reason || 'unreachable');
            return this._completeOfflineLogin(trimmedUsername, password, reason);
        }

        try {
        // 1. Initial GET to fetch CSRF Verification Token
        const getResponse = await this._requestUms({
            url: loginUrl,
            method: 'GET',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            }
        });

        const getResponseText = await getResponse.text();
        const initialCookies = HttpClient.extractCookies(HttpClient.getHeaderValue(getResponse.headers, 'set-cookie'));
        
        const requestVerificationToken = this.parser.parseRequestVerificationToken(getResponseText);
        if (!requestVerificationToken) {
            if (this._isMaintenanceHtml(getResponseText)) {
                this._markUmsOffline('maintenance', getResponse.status, 0);
                throw new UmsOfflineError('نظام UMS الرسمي قيد الصيانة أو متوقف حالياً. يرجى المحاولة لاحقاً.', 'maintenance', getResponse.status);
            }
            throw new Error('Failed to extract verification token from UMS login page.');
        }

        // 2. POST request to complete login (disableRedirects to read the redirect response cookies)
        const postResponse = await this._postLogin(trimmedUsername, password, requestVerificationToken, initialCookies);

        if (postResponse.status >= 500) {
            if (OFFLINE_HTTP_STATUSES.has(postResponse.status)) {
                this._markUmsOffline(`http_${postResponse.status}`, postResponse.status, 0);
                throw new UmsOfflineError(`نظام UMS الرسمي متوقف حالياً (خطأ خادم ${postResponse.status}).`, `http_${postResponse.status}`, postResponse.status);
            }
            throw new Error(`UMS server error (${postResponse.status})`);
        }

        if (postResponse.status !== 302 && postResponse.status !== 301 && postResponse.status !== 303) {
            const html = await postResponse.text().catch(() => '');
            if (this._isMaintenanceHtml(html)) {
                this._markUmsOffline('maintenance', postResponse.status, 0);
                throw new UmsOfflineError('نظام UMS الرسمي قيد الصيانة أو متوقف حالياً. يرجى المحاولة لاحقاً.', 'maintenance', postResponse.status);
            }
            const msgs = this.parser.extractTempDataMessages(html);
            throw new InvalidCredentialsError(msgs.error || 'اسم المستخدم أو كلمة المرور غير صحيحة.', trimmedUsername);
        }

        const postCookies = HttpClient.extractCookies(HttpClient.getHeaderValue(postResponse.headers, 'set-cookie'));
        let combinedCookies = HttpClient.mergeCookies(initialCookies, postCookies);
        const redirectLocation = this._getHeaderString(postResponse.headers, 'location');
        if (!redirectLocation || /\/App\/Login_Form(?:[/?#]|$)/i.test(this._resolveUmsUrl(redirectLocation))) {
            throw new InvalidCredentialsError(undefined, trimmedUsername);
        }

        // Detect forced password reset directly from redirect Location
        if (this._isPasswordResetUrl(redirectLocation)) {
            const { cookies: resetCookies, resetInfo } = await this._fetchPasswordResetPage(combinedCookies, redirectLocation);
            const publicInfo = this._storePendingReset(trimmedUsername, password, resetCookies, resetInfo);
            return {
                success: false,
                passwordResetRequired: true,
                resetInfo: publicInfo,
                error: 'يتطلب نظام UMS إعادة تعيين كلمة المرور قبل المتابعة.'
            };
        }

        // Probe redirect target once (without following further redirects) in case MyAccount redirects to /App/SetPassword
        if (redirectLocation) {
            try {
                const probeRes = await this._requestUms({
                    url: this._resolveUmsUrl(redirectLocation),
                    method: 'GET',
                    headers: {
                        'User-Agent': USER_AGENT,
                        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                        'Referer': loginUrl,
                        'Cookie': this._withCulture(combinedCookies, 'ar')
                    },
                    disableRedirects: true
                });
                const probeSetCookie = HttpClient.extractCookies(HttpClient.getHeaderValue(probeRes.headers, 'set-cookie'));
                combinedCookies = HttpClient.mergeCookies(combinedCookies, probeSetCookie);
                const probeLocation = this._getHeaderString(probeRes.headers, 'location');
                if (isPending(this.storage)) {
                    if (probeRes.status === 401 || probeRes.status === 403 ||
                        /\/App\/Login_Form(?:[/?#]|$)/i.test(probeLocation)) {
                        throw new InvalidCredentialsError(undefined, trimmedUsername);
                    }
                    if (probeRes.status !== 200 && !this._isPasswordResetUrl(probeLocation)) {
                        throw new UmsOfflineError();
                    }
                }

                if ((probeRes.status === 301 || probeRes.status === 302 || probeRes.status === 303) && this._isPasswordResetUrl(probeLocation)) {
                    const { cookies: resetCookies, resetInfo } = await this._fetchPasswordResetPage(combinedCookies, probeLocation);
                    const publicInfo = this._storePendingReset(trimmedUsername, password, resetCookies, resetInfo);
                    return {
                        success: false,
                        passwordResetRequired: true,
                        resetInfo: publicInfo,
                        error: 'يتطلب نظام UMS إعادة تعيين كلمة المرور قبل المتابعة.'
                    };
                }

                if (probeRes.status === 200) {
                    const probeHtml = await probeRes.text();
                    if (isPending(this.storage) && this._isMaintenanceHtml(probeHtml)) throw new UmsOfflineError();
                    if (isPending(this.storage) && (!combinedCookies || !probeHtml.trim() ||
                        /<input[^>]+name=["']LoginName["']/i.test(probeHtml))) {
                        throw new InvalidCredentialsError(undefined, trimmedUsername);
                    }
                    if (this.parser.isPasswordResetHtml(probeHtml)) {
                        const resetInfo = this.parser.parsePasswordResetPage(probeHtml);
                        const publicInfo = this._storePendingReset(trimmedUsername, password, combinedCookies, resetInfo);
                        return {
                            success: false,
                            passwordResetRequired: true,
                            resetInfo: publicInfo,
                            error: 'يتطلب نظام UMS إعادة تعيين كلمة المرور قبل المتابعة.'
                        };
                    }
                }
            } catch (probeErr) {
                if (isPending(this.storage) || generation !== this.sessionGeneration) throw probeErr;
            }
        }

        // Store credentials & token locally
        if (generation !== this.sessionGeneration) throw new Error('Session ended');
        this.pendingPasswordReset = null;
        await saveActive(this.storage, trimmedUsername, password);
        
        // Cache session cookies in memory
        this.activeCookies = combinedCookies;
        this.activeCookiesTime = Date.now();

        return { success: true, token: 'local_session', username: trimmedUsername };
        } catch (error) {
            if (generation === this.sessionGeneration && error?.code === 'UMS_OFFLINE' && allowOffline !== false) {
                return this._completeOfflineLogin(trimmedUsername, password, error.reason);
            }
            throw error;
        }
    }

    _requireVerifiedSession() {
        const username = this.storage.getJson('ums_credentials')?.username;
        if (this.storage.getItem('ums_token') !== 'local_session' || typeof username !== 'string' || !username) {
            throw Object.assign(new Error('يلزم التحقق من حساب UMS أولاً.'), { code: 'VERIFICATION_REQUIRED' });
        }
        return username;
    }

    /**
     * Resolves valid cached cookies or performs a re-login to fetch fresh cookies.
     * @returns {Promise<string>} Valid cookies string
     */
    async getValidCookies() {
        this._requireVerifiedSession();
        if (this.activeCookies && this.activeCookiesTime && (Date.now() - this.activeCookiesTime < 15 * 60 * 1000)) {
            return this.activeCookies;
        }

        if (this._loginPromise) {
            return this._loginPromise;
        }

        const creds = this.storage.getJson('ums_credentials');
        if (!creds) {
            throw new Error('User credentials not found. Please log in again.');
        }

        // Use promise coalescing for concurrent requests
        const generation = this.sessionGeneration;
        this._loginPromise = (async () => {
            try {
                const cookies = await this._loginForCookies(creds.username, SAVED_LOGIN);
                if (generation !== this.sessionGeneration) throw new Error('Session ended');
                this.activeCookies = cookies;
                this.activeCookiesTime = Date.now();
                return cookies;
            } finally {
                if (generation === this.sessionGeneration) this._loginPromise = null;
            }
        })();

        return this._loginPromise;
    }

    async _postLogin(username, password, verificationToken, cookies) {
        const url = `${UMS_BASE_URL}/App/Login_Form`;
        if (password === SAVED_LOGIN) {
            try {
                return await this._requestUms({ url, method: 'POST', savedLogin: { username, verificationToken, cookies } });
            } catch (error) {
                if (error.code === 'VAULT_UNAVAILABLE') {
                    throw new InvalidCredentialsError('يرجى إعادة إدخال كلمة المرور لمزامنة حسابك.', username);
                }
                throw error;
            }
        }
        const data = new URLSearchParams([
            ['__RequestVerificationToken', verificationToken],
            ['DomainName', '@cis.asu.edu.eg'], ['DomainName', ''],
            ['LoginName', username], ['password', password], ['RememberMe', 'false']
        ]);
        return this._requestUms({
            url, method: 'POST', data: data.toString(), disableRedirects: true,
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'User-Agent': USER_AGENT,
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Origin': UMS_BASE_URL, 'Referer': url, 'Cookie': cookies
            }
        });
    }

    /** Retrieve fresh cookies without mutating the active account. */
    async _loginForCookies(username, password) {
        const loginUrl = 'https://ums.asu.edu.eg/App/Login_Form';
        
        const getResponse = await this._requestUms({
            url: loginUrl,
            method: 'GET',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            }
        });

        const getResponseText = await getResponse.text();
        const initialCookies = HttpClient.extractCookies(HttpClient.getHeaderValue(getResponse.headers, 'set-cookie'));
        const token = this.parser.parseRequestVerificationToken(getResponseText);

        if (!token) {
            if (this._isMaintenanceHtml(getResponseText)) {
                this._markUmsOffline('maintenance', getResponse.status, 0);
                throw new UmsOfflineError('نظام UMS الرسمي قيد الصيانة أو متوقف حالياً. يرجى المحاولة لاحقاً.', 'maintenance', getResponse.status);
            }
            throw new Error('Verification token missing during silent login.');
        }

        const postResponse = await this._postLogin(username, password, token, initialCookies);

        if (postResponse.status >= 500) {
            throw new Error(`UMS server error (${postResponse.status})`);
        }

        if (postResponse.status !== 302 && postResponse.status !== 301 && postResponse.status !== 303) {
            const html = await postResponse.text().catch(() => '');
            const msgs = this.parser.extractTempDataMessages(html);
            throw new InvalidCredentialsError(
                msgs.error || 'تغيّرت كلمة مرور حسابك في نظام UMS أو أن بيانات الدخول غير صحيحة.',
                username
            );
        }

        const postCookies = HttpClient.extractCookies(HttpClient.getHeaderValue(postResponse.headers, 'set-cookie'));
        let combinedCookies = HttpClient.mergeCookies(initialCookies, postCookies);
        const redirectLocation = this._getHeaderString(postResponse.headers, 'location');
        if (!redirectLocation || /\/App\/Login_Form(?:[/?#]|$)/i.test(this._resolveUmsUrl(redirectLocation))) {
            throw new InvalidCredentialsError(undefined, username);
        }

        if (this._isPasswordResetUrl(redirectLocation)) {
            const { cookies: resetCookies, resetInfo } = await this._fetchPasswordResetPage(combinedCookies, redirectLocation);
            const publicInfo = this._storePendingReset(username, password, resetCookies, resetInfo);
            throw new PasswordResetRequiredError(publicInfo, resetCookies);
        }

        if (redirectLocation) {
            try {
                const probeRes = await this._requestUms({
                    url: this._resolveUmsUrl(redirectLocation),
                    method: 'GET',
                    headers: {
                        'User-Agent': USER_AGENT,
                        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                        'Referer': loginUrl,
                        'Cookie': this._withCulture(combinedCookies, 'ar')
                    },
                    disableRedirects: true
                });
                const probeSetCookie = HttpClient.extractCookies(HttpClient.getHeaderValue(probeRes.headers, 'set-cookie'));
                combinedCookies = HttpClient.mergeCookies(combinedCookies, probeSetCookie);
                const probeLocation = this._getHeaderString(probeRes.headers, 'location');

                if ((probeRes.status === 301 || probeRes.status === 302 || probeRes.status === 303) && this._isPasswordResetUrl(probeLocation)) {
                    const { cookies: resetCookies, resetInfo } = await this._fetchPasswordResetPage(combinedCookies, probeLocation);
                    const publicInfo = this._storePendingReset(username, password, resetCookies, resetInfo);
                    throw new PasswordResetRequiredError(publicInfo, resetCookies);
                }

                if (probeRes.status === 200) {
                    const probeHtml = await probeRes.text();
                    if (this.parser.isPasswordResetHtml(probeHtml)) {
                        const resetInfo = this.parser.parsePasswordResetPage(probeHtml);
                        const publicInfo = this._storePendingReset(username, password, combinedCookies, resetInfo);
                        throw new PasswordResetRequiredError(publicInfo, combinedCookies);
                    }
                }
            } catch (probeErr) {
                if (probeErr.code === 'PASSWORD_RESET_REQUIRED') throw probeErr;
            }
        }

        return combinedCookies;
    }

    /**
     * Submits the UMS forced password reset form (/App/SetPassword) and updates local credentials.
     */
    async submitPasswordReset({ newPassword, confirmPassword }) {
        let session = this.pendingPasswordReset;

        if (!session) {
            const creds = this.storage.getJson('ums_credentials');
            if (!creds?.username || !await available(creds.username)) {
                return {
                    success: false,
                    error: 'انتهت جلسة إعادة تعيين كلمة المرور. يرجى تسجيل الدخول مرة أخرى.'
                };
            }
            const loginRes = await this.login(creds.username, SAVED_LOGIN, { allowOffline: false });
            if (loginRes.success) {
                return {
                    success: false,
                    error: 'لا يطلب نظام UMS إعادة تعيين كلمة المرور حالياً لهذا الحساب.'
                };
            }
            session = this.pendingPasswordReset;
        }

        if (!session) {
            return {
                success: false,
                error: 'انتهت جلسة إعادة تعيين كلمة المرور. يرجى تسجيل الدخول مرة أخرى.'
            };
        }

        const validationError = this._validateNewPassword(newPassword, confirmPassword, session.currentPassword);
        if (validationError) {
            return {
                success: false,
                error: validationError,
                resetInfo: this._toPublicResetInfo(session.username, session.resetInfo)
            };
        }

        let activeCookies = session.cookies || '';
        let activeToken = session.resetInfo?.requestVerificationToken || '';
        let activeEmail = session.resetInfo?.email || '';

        if (!activeToken || !activeEmail) {
            const fetched = await this._fetchPasswordResetPage(activeCookies);
            activeCookies = fetched.cookies;
            activeToken = fetched.resetInfo.requestVerificationToken;
            activeEmail = fetched.resetInfo.email;
            session.cookies = activeCookies;
            session.resetInfo = { ...session.resetInfo, ...fetched.resetInfo };
        }

        const doPost = async (postCookies, token, targetEmail) => {
            const params = new URLSearchParams();
            params.append('__RequestVerificationToken', token || '');
            params.append('Email', targetEmail || '');
            params.append('NewPassword', newPassword);
            params.append('ConfirmPassword', confirmPassword);

            return this._requestUms({
                url: `${UMS_BASE_URL}/App/SetPassword`,
                method: 'POST',
                headers: {
                    'User-Agent': USER_AGENT,
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'Origin': UMS_BASE_URL,
                    'Referer': `${UMS_BASE_URL}/App/SetPassword`,
                    'Cookie': this._withCulture(postCookies, 'ar')
                },
                data: params.toString(),
                disableRedirects: true
            });
        };

        let postResponse = await doPost(activeCookies, activeToken, activeEmail);

        // Retry once with fresh anti-forgery token on 400/500
        if (postResponse.status === 400 || postResponse.status === 500) {
            const refreshed = await this._fetchPasswordResetPage(activeCookies);
            activeCookies = refreshed.cookies;
            activeToken = refreshed.resetInfo.requestVerificationToken;
            activeEmail = refreshed.resetInfo.email || activeEmail;
            postResponse = await doPost(activeCookies, activeToken, activeEmail);
        }

        const postSetCookie = HttpClient.extractCookies(HttpClient.getHeaderValue(postResponse.headers, 'set-cookie'));
        activeCookies = HttpClient.mergeCookies(activeCookies, postSetCookie);

        const verifyNewLogin = async (redirectLocation = '') => {
            try {
                const verifyRes = await this.login(session.username, newPassword, { allowOffline: false });
                if (verifyRes.success) {
                    return {
                        success: true,
                        token: verifyRes.token,
                        username: session.username
                    };
                }
                if (verifyRes.passwordResetRequired) {
                    return {
                        success: false,
                        error: verifyRes.resetInfo?.error || 'لم يكتمل تغيير كلمة المرور في نظام UMS. يرجى المحاولة بكلمة مرور جديدة مختلفة.',
                        resetInfo: verifyRes.resetInfo
                    };
                }
            } catch (e) {
                // New password was not accepted — check redirect location for TempData error and refresh SetPassword session
            }

            let serverError = '';
            if (redirectLocation) {
                try {
                    const followRes = await this._requestUms({
                        url: this._resolveUmsUrl(redirectLocation),
                        method: 'GET',
                        headers: {
                            'User-Agent': USER_AGENT,
                            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                            'Cookie': this._withCulture(activeCookies, 'ar')
                        }
                    });
                    const followHtml = await followRes.text();
                    const msgs = this.parser.extractTempDataMessages(followHtml);
                    if (msgs.error) serverError = msgs.error;
                } catch (e) {}
            }

            if (session.currentPassword) {
                try {
                    await this.login(session.username, session.currentPassword, { allowOffline: false });
                } catch (e) {}
            }

            return {
                success: false,
                error: serverError || 'لم يتم قبول كلمة المرور الجديدة من نظام UMS. تأكد أنها مختلفة عن كلمة المرور القديمة وتستوفي الشروط.',
                resetInfo: this._toPublicResetInfo(session.username, this.pendingPasswordReset?.resetInfo || session.resetInfo)
            };
        };

        // Case 1: Redirect response
        if (postResponse.status === 301 || postResponse.status === 302 || postResponse.status === 303) {
            const location = this._getHeaderString(postResponse.headers, 'location');
            if (this._isPasswordResetUrl(location)) {
                const followRes = await this._requestUms({
                    url: this._resolveUmsUrl(location),
                    method: 'GET',
                    headers: {
                        'User-Agent': USER_AGENT,
                        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                        'Referer': `${UMS_BASE_URL}/App/SetPassword`,
                        'Cookie': this._withCulture(activeCookies, 'ar')
                    }
                });
                const followSetCookie = HttpClient.extractCookies(HttpClient.getHeaderValue(followRes.headers, 'set-cookie'));
                activeCookies = HttpClient.mergeCookies(activeCookies, followSetCookie);
                const followHtml = await followRes.text();
                const parsed = this.parser.parsePasswordResetPage(followHtml);
                const publicInfo = this._storePendingReset(session.username, session.currentPassword, activeCookies, {
                    ...session.resetInfo,
                    ...parsed,
                    email: parsed.email || session.resetInfo?.email || '',
                    studentName: parsed.studentName || session.resetInfo?.studentName || ''
                });
                return {
                    success: false,
                    error: parsed.error || 'فشل تغيير كلمة المرور. تأكد أن كلمة المرور الجديدة مختلفة عن القديمة وتستوفي الشروط.',
                    resetInfo: publicInfo
                };
            }

            return verifyNewLogin(location);
        }

        // Case 2: 200 OK response
        if (postResponse.status === 200) {
            const html = await postResponse.text();
            if (this.parser.isPasswordResetHtml(html)) {
                const parsed = this.parser.parsePasswordResetPage(html);
                const publicInfo = this._storePendingReset(session.username, session.currentPassword, activeCookies, {
                    ...session.resetInfo,
                    ...parsed,
                    email: parsed.email || session.resetInfo?.email || '',
                    studentName: parsed.studentName || session.resetInfo?.studentName || ''
                });
                return {
                    success: false,
                    error: parsed.error || 'فشل تغيير كلمة المرور. تأكد أن كلمة المرور الجديدة مختلفة عن القديمة وتستوفي جميع الشروط.',
                    resetInfo: publicInfo
                };
            }

            const tempMsgs = this.parser.extractTempDataMessages(html);
            if (tempMsgs.error) {
                const refreshed = await this._fetchPasswordResetPage(activeCookies).catch(() => null);
                if (refreshed) {
                    this._storePendingReset(session.username, session.currentPassword, refreshed.cookies, {
                        ...session.resetInfo,
                        ...refreshed.resetInfo
                    });
                }
                return {
                    success: false,
                    error: tempMsgs.error,
                    resetInfo: this._toPublicResetInfo(session.username, this.pendingPasswordReset?.resetInfo || session.resetInfo)
                };
            }

            return verifyNewLogin();
        }

        const refreshed = await this._fetchPasswordResetPage(activeCookies).catch(() => null);
        if (refreshed) {
            this._storePendingReset(session.username, session.currentPassword, refreshed.cookies, {
                ...session.resetInfo,
                ...refreshed.resetInfo
            });
        }
        return {
            success: false,
            error: 'تعذر تغيير كلمة المرور حالياً. يرجى المحاولة مرة أخرى.',
            resetInfo: this._toPublicResetInfo(session.username, this.pendingPasswordReset?.resetInfo || session.resetInfo)
        };
    }

    _isMeaningfulAcademicYears(d) {
        return Array.isArray(d) && d.length > 0;
    }

    _isMeaningfulYearWork(d) {
        return Array.isArray(d?.terms) && d.terms.length > 0;
    }

    _isMeaningfulGPA(d) {
        return Array.isArray(d?.years) && d.years.length > 0;
    }

    _isMeaningfulCourses(d) {
        return Array.isArray(d?.courses) && d.courses.length > 0;
    }

    _isMeaningfulMyAccount(d) {
        return Boolean(d && d.levelText);
    }

    /**
     * Diff-aware cache write: never replaces meaningful cached data with empty results,
     * and reports whether the payload actually changed.
     */
    _updateCacheIfChanged(cacheKey, freshData, isMeaningfulFn) {
        this._checkCacheOwner(cacheKey);
        const existing = this.storage.getJson(cacheKey);
        const hasExisting = Boolean(existing && isMeaningfulFn(existing.data));
        const hasFresh = isMeaningfulFn(freshData);

        if (!hasFresh && hasExisting) {
            return {
                data: existing.data,
                changed: false,
                updatedAt: existing.updatedAt,
                cached: true
            };
        }

        const nowIso = new Date().toISOString();
        const freshSerialized = JSON.stringify(freshData);
        const existingSerialized = hasExisting ? JSON.stringify(existing.data) : null;
        const changed = !existing || freshSerialized !== existingSerialized;

        try {
            this.storage.setJson(cacheKey, {
                data: changed ? freshData : existing.data,
                updatedAt: nowIso
            });
        } catch (error) {
            // A full WebView must still display fresh results, without deleting another account's grades.
            if (error.name !== 'QuotaExceededError') throw error;
        }

        return {
            data: changed ? freshData : existing.data,
            changed,
            updatedAt: nowIso,
            cached: false
        };
    }

    /**
     * Unified fallback handler for PASSWORD_RESET_REQUIRED, INVALID_CREDENTIALS, and UMS downtime.
     */
    _handleFetchErrorWithCache(error, cacheKey, isMeaningfulFn) {
        this._checkCacheOwner(cacheKey);
        const cached = this.storage.getJson(cacheKey);
        const hasCached = Boolean(cached && isMeaningfulFn(cached.data));

        if (error?.code === 'PASSWORD_RESET_REQUIRED') {
            if (hasCached) {
                const dataPayload = Array.isArray(cached.data)
                    ? cached.data
                    : { ...cached.data, passwordResetRequired: true, resetInfo: error.resetInfo };
                return {
                    success: true,
                    data: dataPayload,
                    cached: true,
                    updatedAt: cached.updatedAt,
                    passwordResetRequired: true,
                    resetInfo: error.resetInfo
                };
            }
            throw error;
        }

        if (error?.code === 'INVALID_CREDENTIALS') {
            this.activeCookies = null;
            this.activeCookiesTime = null;
            const username = error.username || this.storage.getJson('ums_credentials')?.username || '';
            if (hasCached) {
                const dataPayload = Array.isArray(cached.data)
                    ? cached.data
                    : { ...cached.data, credentialsChanged: true, username };
                return {
                    success: true,
                    data: dataPayload,
                    cached: true,
                    updatedAt: cached.updatedAt,
                    credentialsChanged: true,
                    username
                };
            }
            error.username = username;
            throw error;
        }

        if (error?.code === 'UMS_OFFLINE') {
            if (hasCached) {
                return {
                    success: true,
                    data: cached.data,
                    cached: true,
                    fallback: true,
                    umsOffline: true,
                    umsOfflineReason: error.reason || 'unreachable',
                    updatedAt: cached.updatedAt
                };
            }
            throw error;
        }

        if (hasCached) {
            return {
                success: true,
                data: cached.data,
                cached: true,
                fallback: true,
                updatedAt: cached.updatedAt
            };
        }

        return null;
    }

    _shortCircuitIfOffline(cacheKey, isMeaningfulFn) {
        if (!this.isUmsKnownOffline()) return null;
        const reason = (typeof navigator !== 'undefined' && navigator.onLine === false)
            ? 'device_offline'
            : (this._healthState.reason || 'unreachable');
        const offlineErr = new UmsOfflineError(this._getOfflineMessage(reason), reason, this._healthState.statusCode);
        return this._handleFetchErrorWithCache(offlineErr, cacheKey, isMeaningfulFn);
    }

    /**
     * Fetches academic years.
     * Cache TTL: 24 hours.
     */
    async getAcademicYears(force = false) {
        const cacheKey = this._cacheKey('cache_academic_years');
        if (!force) {
            const cached = this.storage.getCache(cacheKey, 24 * 60 * 60 * 1000);
            if (cached && this._isMeaningfulAcademicYears(cached.data)) {
                return { success: true, data: cached.data, cached: true };
            }
        }

        if (!force) {
            const offlineRes = this._shortCircuitIfOffline(cacheKey, (d) => this._isMeaningfulAcademicYears(d));
            if (offlineRes) return offlineRes;
        }

        try {
            const cookies = await this.getValidCookies();
            const response = await this._requestUms({
                url: 'https://ums.asu.edu.eg/StudentGrades/GetAllStudentAcademicYears',
                method: 'GET',
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0',
                    'Accept': 'application/json, text/javascript, */*; q=0.01',
                    'Referer': 'https://ums.asu.edu.eg/YearWorkGradesForStudent',
                    'Cookie': this._withCulture(cookies),
                    'X-Requested-With': 'XMLHttpRequest'
                }
            });

            const rawText = await response.text();
            this._assertNotPasswordResetHtml(rawText, response.headers, cookies);
            const data = typeof response.data === 'object' && response.data !== null ? response.data : JSON.parse(rawText);
            const saved = this._updateCacheIfChanged(cacheKey, data, (d) => this._isMeaningfulAcademicYears(d));
            return { success: true, data: saved.data, cached: saved.cached, changed: saved.changed };
        } catch (error) {
            const fallback = this._handleFetchErrorWithCache(error, cacheKey, (d) => this._isMeaningfulAcademicYears(d));
            if (fallback) return fallback;
            throw error;
        }
    }

    /**
     * Fetches year-work grades.
     * Cache TTL: 5 minutes.
     */
    async getYearWorkGrades(yearId, force = false) {
        const cacheKey = this._cacheKey(`cache_yearwork_${yearId || 'default'}`);
        if (!force) {
            const cached = this.storage.getCache(cacheKey, 5 * 60 * 1000);
            if (cached && !cached.data?.blockedByQuestionnaires && !cached.data?.blockedByPayment) {
                return { success: true, data: cached.data, cached: true, updatedAt: cached.updatedAt };
            }
        }

        if (!force) {
            const offlineRes = this._shortCircuitIfOffline(cacheKey, (d) => this._isMeaningfulYearWork(d));
            if (offlineRes) return offlineRes;
        }

        try {
            const cookies = await this.getValidCookies();
            const culturedCookies = this._withCulture(cookies);
            let url = 'https://ums.asu.edu.eg/YearWorkGradesForStudent/StudentYearWorkGrades';
            let response;

            if (yearId) {
                response = await this._requestUms({
                    url,
                    method: 'POST',
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0',
                        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                        'Content-Type': 'application/x-www-form-urlencoded',
                        'Referer': 'https://ums.asu.edu.eg/YearWorkGradesForStudent',
                        'Cookie': culturedCookies
                    },
                    data: `AcademicYearId=${yearId}`
                });
            } else {
                url = 'https://ums.asu.edu.eg/YearWorkGradesForStudent';
                response = await this._requestUms({
                    url,
                    method: 'GET',
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0',
                        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                        'Referer': 'https://ums.asu.edu.eg/UserInformation/MyAccount',
                        'Cookie': culturedCookies
                    }
                });
            }

            const htmlText = await response.text();
            this._assertNotPasswordResetHtml(htmlText, response.headers, cookies);
            const parsed = this.parser.parseYearWorkGrades(htmlText);

            if (parsed.blockedByQuestionnaires || parsed.blockedByPayment) {
                if (parsed.blockedByQuestionnaires) {
                    try {
                        const qRes = await this.getQuestionnaires();
                        parsed.questionnaires = qRes.data?.questionnaires || [];
                    } catch (e) {
                        console.warn('Failed to auto-fetch questionnaires on blocked year work:', e);
                        parsed.questionnaires = [];
                    }
                }
                this._checkCacheOwner(cacheKey);
                const stale = this.storage.getJson(cacheKey);
                if (stale && Array.isArray(stale.data?.terms) && stale.data.terms.length > 0) {
                    parsed.terms = stale.data.terms;
                    return { success: true, data: parsed, cached: true, updatedAt: stale.updatedAt };
                }
                return { success: true, data: parsed, cached: false, updatedAt: new Date().toISOString() };
            }

            const saved = this._updateCacheIfChanged(cacheKey, parsed, (d) => this._isMeaningfulYearWork(d));
            return { success: true, data: saved.data, cached: saved.cached, changed: saved.changed, updatedAt: saved.updatedAt };
        } catch (error) {
            const fallback = this._handleFetchErrorWithCache(error, cacheKey, (d) => this._isMeaningfulYearWork(d));
            if (fallback) return fallback;

            console.error('Error in UmsService.getYearWorkGrades:', error);
            const isAr = this.getCulture() === 'ar';
            const errorMsg = isAr
                ? 'نظام UMS الرسمي غير متاح حالياً لعرض درجات أعمال السنة. يرجى المحاولة لاحقاً.'
                : 'The official UMS is currently down for this functionality. Please try again later.';
            throw new Error(errorMsg);
        }
    }

    /**
     * Fetches GPA history.
     * Cache TTL: 6 months.
     */
    async getGPA(force = false) {
        const cacheKey = this._cacheKey('cache_gpa');
        if (!force) {
            const cached = this.storage.getCache(cacheKey, 6 * 30 * 24 * 60 * 60 * 1000);
            if (cached && !cached.data?.blockedByQuestionnaires && !cached.data?.blockedByPayment) {
                return { success: true, data: cached.data, cached: true, updatedAt: cached.updatedAt };
            }
        }

        if (!force) {
            const offlineRes = this._shortCircuitIfOffline(cacheKey, (d) => this._isMeaningfulGPA(d));
            if (offlineRes) return offlineRes;
        }

        try {
            const cookies = await this.getValidCookies();
            const response = await this._requestUms({
                url: 'https://ums.asu.edu.eg/StudentGrades',
                method: 'GET',
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0',
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    'Referer': 'https://ums.asu.edu.eg/YearWorkGradesForStudent/StudentYearWorkGrades',
                    'Cookie': this._withCulture(cookies)
                }
            });

            const htmlText = await response.text();
            this._assertNotPasswordResetHtml(htmlText, response.headers, cookies);
            const parsed = this.parser.parseGPA(htmlText);

            if (parsed.blockedByQuestionnaires || parsed.blockedByPayment) {
                if (parsed.blockedByQuestionnaires) {
                    try {
                        const qRes = await this.getQuestionnaires();
                        parsed.questionnaires = qRes.data?.questionnaires || [];
                    } catch (e) {
                        console.warn('Failed to auto-fetch questionnaires on blocked GPA:', e);
                        parsed.questionnaires = [];
                    }
                }
                this._checkCacheOwner(cacheKey);
                const stale = this.storage.getJson(cacheKey);
                if (stale && Array.isArray(stale.data?.years) && stale.data.years.length > 0) {
                    parsed.years = stale.data.years;
                    return { success: true, data: parsed, cached: true, updatedAt: stale.updatedAt };
                }
                return { success: true, data: parsed, cached: false, updatedAt: new Date().toISOString() };
            }

            const saved = this._updateCacheIfChanged(cacheKey, parsed, (d) => this._isMeaningfulGPA(d));
            return { success: true, data: saved.data, cached: saved.cached, changed: saved.changed, updatedAt: saved.updatedAt };
        } catch (error) {
            const fallback = this._handleFetchErrorWithCache(error, cacheKey, (d) => this._isMeaningfulGPA(d));
            if (fallback) return fallback;
            console.error('Error in UmsService.getGPA:', error);
            throw error;
        }
    }

    /**
     * Fetches current semester courses.
     * Cache TTL: 1 hour.
     */
    async getCurrentCourses(force = false) {
        const cacheKey = this._cacheKey('cache_current_courses');
        if (!force) {
            const cached = this.storage.getCache(cacheKey, 1 * 60 * 60 * 1000);
            if (cached) {
                return { success: true, data: cached.data, cached: true, updatedAt: cached.updatedAt };
            }
        }

        if (!force) {
            const offlineRes = this._shortCircuitIfOffline(cacheKey, (d) => this._isMeaningfulCourses(d));
            if (offlineRes) return offlineRes;
        }

        try {
            const cookies = await this.getValidCookies();
            const response = await this._requestUms({
                url: 'https://ums.asu.edu.eg/UserInformation/CurrentCourse',
                method: 'GET',
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0',
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    'Referer': 'https://ums.asu.edu.eg/UserInformation/MyAccount',
                    'Cookie': this._withCulture(cookies)
                }
            });

            const htmlText = await response.text();
            this._assertNotPasswordResetHtml(htmlText, response.headers, cookies);
            const parsed = this.parser.parseCurrentCourses(htmlText);
            const saved = this._updateCacheIfChanged(cacheKey, parsed, (d) => this._isMeaningfulCourses(d));
            return { success: true, data: saved.data, cached: saved.cached, changed: saved.changed, updatedAt: saved.updatedAt };
        } catch (error) {
            const fallback = this._handleFetchErrorWithCache(error, cacheKey, (d) => this._isMeaningfulCourses(d));
            if (fallback) return fallback;
            throw error;
        }
    }

    /**
     * Fetches My Account info.
     * Cache TTL: 24 hours.
     */
    async getMyAccountInfo(force = false) {
        const cacheKey = this._cacheKey('cache_my_account');
        if (!force) {
            const cached = this.storage.getCache(cacheKey, 24 * 60 * 60 * 1000);
            if (cached) {
                return { success: true, data: cached.data, cached: true, updatedAt: cached.updatedAt };
            }
        }

        if (!force) {
            const offlineRes = this._shortCircuitIfOffline(cacheKey, (d) => this._isMeaningfulMyAccount(d));
            if (offlineRes) return offlineRes;
        }

        try {
            const cookies = await this.getValidCookies();
            const response = await this._requestUms({
                url: 'https://ums.asu.edu.eg/UserInformation/MyAccount',
                method: 'GET',
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0',
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    'Cookie': this._withCulture(cookies)
                }
            });

            const htmlText = await response.text();
            this._assertNotPasswordResetHtml(htmlText, response.headers, cookies);
            const parsed = this.parser.parseMyAccountInfo(htmlText);
            const saved = this._updateCacheIfChanged(cacheKey, parsed, (d) => this._isMeaningfulMyAccount(d));
            return { success: true, data: saved.data, cached: saved.cached, changed: saved.changed, updatedAt: saved.updatedAt };
        } catch (error) {
            const fallback = this._handleFetchErrorWithCache(error, cacheKey, (d) => this._isMeaningfulMyAccount(d));
            if (fallback) return fallback;
            throw error;
        }
    }

    /**
     * Fetches pending questionnaires from /Questionnaires.
     */
    async getQuestionnaires() {
        const cookies = await this.getValidCookies();
        const response = await this._requestUms({
            url: 'https://ums.asu.edu.eg/Questionnaires',
            method: 'GET',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Referer': 'https://ums.asu.edu.eg/StudentGrades',
                'Cookie': this._withCulture(cookies)
            }
        });

        const htmlText = await response.text();
        this._assertNotPasswordResetHtml(htmlText, response.headers, cookies);
        const parsed = this.parser.parseQuestionnaires(htmlText);
        return { success: true, data: parsed, updatedAt: new Date().toISOString() };
    }

    /**
     * Fetches a specific questionnaire form (/Questionnaires/solveQuestionnaire/:id).
     */
    async getQuestionnaireForm(urlOrId) {
        let pathUrl = String(urlOrId || '').trim();
        if (/^\d+$/.test(pathUrl)) {
            pathUrl = `/Questionnaires/solveQuestionnaire/${pathUrl}`;
        } else if (!pathUrl.startsWith('/')) {
            pathUrl = `/${pathUrl}`;
        }
        const idMatch = pathUrl.match(/solveQuestionnaire\/(\d+)/i);
        const fallbackId = idMatch ? idMatch[1] : null;

        const cookies = await this.getValidCookies();
        const response = await this._requestUms({
            url: `https://ums.asu.edu.eg${pathUrl}`,
            method: 'GET',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Referer': 'https://ums.asu.edu.eg/Questionnaires',
                'Cookie': this._withCulture(cookies)
            }
        });

        const newSetCookie = HttpClient.extractCookies(HttpClient.getHeaderValue(response.headers, 'set-cookie'));
        if (newSetCookie && this.activeCookies) {
            this.activeCookies = HttpClient.mergeCookies(this.activeCookies, newSetCookie);
        }

        const htmlText = await response.text();
        this._assertNotPasswordResetHtml(htmlText, response.headers, cookies);
        const parsed = this.parser.parseQuestionnaireForm(htmlText, fallbackId);

        if (Array.isArray(parsed.taAssignIds) && parsed.taAssignIds.length > 0) {
            try {
                const assignJson = JSON.stringify(parsed.taAssignIds);
                const taUrl = `https://ums.asu.edu.eg/Questionnaires/GetInstructorCourseTAs?AssignIds=${encodeURIComponent(assignJson)}`;
                const taRes = await this._requestUms({
                    url: taUrl,
                    method: 'GET',
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0',
                        'Accept': 'application/json, text/javascript, */*; q=0.01',
                        'Referer': `https://ums.asu.edu.eg${pathUrl}`,
                        'X-Requested-With': 'XMLHttpRequest',
                        'Cookie': this._withCulture(this.activeCookies || cookies)
                    }
                });
                const taData = await taRes.json();
                const rawList = Array.isArray(taData)
                    ? taData
                    : (Array.isArray(taData?.Data) ? taData.Data : (Array.isArray(taData?.data) ? taData.data : []));
                const seen = new Set();
                const fetchedTaOptions = [];
                for (const item of rawList) {
                    if (!item) continue;
                    const value = String(item.Id ?? item.id ?? item.Value ?? '').trim();
                    const label = String(item.Name ?? item.name ?? item.Text ?? '').replace(/\s+/g, ' ').trim();
                    if (!value || !label || seen.has(value)) continue;
                    seen.add(value);
                    fetchedTaOptions.push({ value, label });
                }
                if (fetchedTaOptions.length > 0) {
                    parsed.taOptions = fetchedTaOptions;
                    parsed.sections.forEach((sec) => {
                        if (sec.hasTaSelector) {
                            sec.taOptions = fetchedTaOptions;
                        }
                    });
                }
            } catch (e) {
                console.warn('Failed to fetch course TAs for questionnaire in UmsService:', e);
            }
        }

        return { success: true, data: parsed, updatedAt: new Date().toISOString() };
    }

    /**
     * Submits a completed questionnaire via /Questionnaires/SaveAnswer.
     */
    async submitQuestionnaire(payload) {
        const {
            answersList,
            questionnaireId,
            courseId = 0,
            academicAdvisorId = null,
            requestVerificationToken
        } = payload;

        const cookies = await this.getValidCookies();
        const params = new URLSearchParams();
        params.append('AnswersList', typeof answersList === 'string' ? answersList : JSON.stringify(answersList || []));
        params.append('QuestionnaireId', String(questionnaireId));
        params.append('CourseId', String(courseId ?? 0));
        params.append('AcademicAdvisorId', academicAdvisorId != null ? String(academicAdvisorId) : '');
        params.append('__RequestVerificationToken', requestVerificationToken || '');

        const refererUrl = Number(courseId) > 0
            ? `https://ums.asu.edu.eg/Questionnaires/solveQuestionnaire/${questionnaireId}?courseId=${courseId}`
            : `https://ums.asu.edu.eg/Questionnaires/solveQuestionnaire/${questionnaireId}`;

        const response = await this._requestUms({
            url: 'https://ums.asu.edu.eg/Questionnaires/SaveAnswer',
            method: 'POST',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0',
                'Accept': 'application/json, text/javascript, */*; q=0.01',
                'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                'Origin': 'https://ums.asu.edu.eg',
                'Referer': refererUrl,
                'X-Requested-With': 'XMLHttpRequest',
                'Cookie': this._withCulture(cookies)
            },
            data: params.toString()
        });

        const result = await response.json();
        const isSuccess = Boolean(result && result.success);
        return {
            success: isSuccess,
            data: result,
            error: isSuccess ? null : 'فشل في حفظ إجابات الاستبيان.'
        };
    }
}
