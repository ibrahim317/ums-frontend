import { HttpClient } from './HttpClient.js';

const UMS_BASE_URL = 'https://ums.asu.edu.eg';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0';
export const UMS_PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$#!%*?&])[A-Za-z\d@$#!%*?&]{8,}$/;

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
        if (!location) return `${UMS_BASE_URL}/`;
        if (/^https?:\/\//i.test(location)) return location;
        return `${UMS_BASE_URL}${location.startsWith('/') ? location : `/${location}`}`;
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
            currentPassword: currentPassword || null,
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
        const response = await this.http.request({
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
            const publicInfo = this._storePendingReset(creds.username || '', creds.password || null, mergedCookies, resetInfo);
            throw new PasswordResetRequiredError(publicInfo, mergedCookies);
        }
    }

    /** Returns a lang-suffixed cache key; migrates old (no-suffix) keys as Arabic */
    _cacheKey(base) {
        const lang = this.getCulture();
        const suffixedKey = `${base}_${lang}`;
        // Backward compat: if suffixed key doesn't exist but old unsuffixed key does, treat it as _ar
        if (lang === 'ar' && !this.storage.getItem(suffixedKey) && this.storage.getItem(base)) {
            const old = this.storage.getItem(base);
            this.storage.setItem(suffixedKey, old);
            // keep old key intact for safety
        }
        return suffixedKey;
    }

    /**
     * Authenticates with UMS, obtaining and caching cookies.
     * @param {string} username 
     * @param {string} password 
     * @returns {Promise<Object>} Success flag and token
     */
    async login(username, password) {
        const loginUrl = 'https://ums.asu.edu.eg/App/Login_Form';
        
        // 1. Initial GET to fetch CSRF Verification Token
        const getResponse = await this.http.request({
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
            throw new Error('Failed to extract verification token from UMS login page.');
        }

        // 2. POST request to complete login (disableRedirects to read the redirect response cookies)
        const params = new URLSearchParams();
        params.append('__RequestVerificationToken', requestVerificationToken);
        params.append('DomainName', '@cis.asu.edu.eg');
        params.append('DomainName', '');
        params.append('LoginName', username);
        params.append('password', password);
        params.append('RememberMe', 'false');

        const postResponse = await this.http.request({
            url: loginUrl,
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Origin': 'https://ums.asu.edu.eg',
                'Referer': loginUrl,
                'Cookie': initialCookies
            },
            data: params.toString(),
            disableRedirects: true
        });

        if (postResponse.status !== 302 && postResponse.status !== 301 && postResponse.status !== 303) {
            throw new Error('Invalid credentials or UMS system is down.');
        }

        const postCookies = HttpClient.extractCookies(HttpClient.getHeaderValue(postResponse.headers, 'set-cookie'));
        let combinedCookies = HttpClient.mergeCookies(initialCookies, postCookies);
        const redirectLocation = this._getHeaderString(postResponse.headers, 'location');

        // Detect forced password reset directly from redirect Location
        if (this._isPasswordResetUrl(redirectLocation)) {
            const { cookies: resetCookies, resetInfo } = await this._fetchPasswordResetPage(combinedCookies, redirectLocation);
            const publicInfo = this._storePendingReset(username, password, resetCookies, resetInfo);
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
                const probeRes = await this.http.request({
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
                    return {
                        success: false,
                        passwordResetRequired: true,
                        resetInfo: publicInfo,
                        error: 'يتطلب نظام UMS إعادة تعيين كلمة المرور قبل المتابعة.'
                    };
                }

                if (probeRes.status === 200) {
                    const probeHtml = await probeRes.text();
                    if (this.parser.isPasswordResetHtml(probeHtml)) {
                        const resetInfo = this.parser.parsePasswordResetPage(probeHtml);
                        const publicInfo = this._storePendingReset(username, password, combinedCookies, resetInfo);
                        return {
                            success: false,
                            passwordResetRequired: true,
                            resetInfo: publicInfo,
                            error: 'يتطلب نظام UMS إعادة تعيين كلمة المرور قبل المتابعة.'
                        };
                    }
                }
            } catch (probeErr) {
                // Ignore transient probe errors
            }
        }

        // Store credentials & token locally
        this.pendingPasswordReset = null;
        this.storage.setJson('ums_credentials', { username, password });
        this.storage.setItem('ums_token', 'local_session');
        
        // Cache session cookies in memory
        this.activeCookies = combinedCookies;
        this.activeCookiesTime = Date.now();

        return { success: true, token: 'local_session' };
    }

    /**
     * Resolves valid cached cookies or performs a re-login to fetch fresh cookies.
     * @returns {Promise<string>} Valid cookies string
     */
    async getValidCookies() {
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
        this._loginPromise = (async () => {
            try {
                const cookies = await this._loginForCookies(creds.username, creds.password);
                this.activeCookies = cookies;
                this.activeCookiesTime = Date.now();
                return cookies;
            } finally {
                this._loginPromise = null;
            }
        })();

        return this._loginPromise;
    }

    /**
     * Helper to retrieve cookies without mutating general auth storage state.
     */
    async _loginForCookies(username, password) {
        const loginUrl = 'https://ums.asu.edu.eg/App/Login_Form';
        
        const getResponse = await this.http.request({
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

        if (!token) throw new Error('Verification token missing during silent login.');

        const params = new URLSearchParams();
        params.append('__RequestVerificationToken', token);
        params.append('DomainName', '@cis.asu.edu.eg');
        params.append('DomainName', '');
        params.append('LoginName', username);
        params.append('password', password);
        params.append('RememberMe', 'false');

        const postResponse = await this.http.request({
            url: loginUrl,
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Origin': 'https://ums.asu.edu.eg',
                'Referer': loginUrl,
                'Cookie': initialCookies
            },
            data: params.toString(),
            disableRedirects: true
        });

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

        if (this._isPasswordResetUrl(redirectLocation)) {
            const { cookies: resetCookies, resetInfo } = await this._fetchPasswordResetPage(combinedCookies, redirectLocation);
            const publicInfo = this._storePendingReset(username, password, resetCookies, resetInfo);
            throw new PasswordResetRequiredError(publicInfo, resetCookies);
        }

        if (redirectLocation) {
            try {
                const probeRes = await this.http.request({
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
            if (!creds || !creds.username || !creds.password) {
                return {
                    success: false,
                    error: 'انتهت جلسة إعادة تعيين كلمة المرور. يرجى تسجيل الدخول مرة أخرى.'
                };
            }
            const loginRes = await this.login(creds.username, creds.password);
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

            return this.http.request({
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
                const verifyRes = await this.login(session.username, newPassword);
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
                    const followRes = await this.http.request({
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
                    await this.login(session.username, session.currentPassword);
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
                const followRes = await this.http.request({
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

        this.storage.setJson(cacheKey, {
            data: changed ? freshData : existing.data,
            updatedAt: nowIso
        });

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

        try {
            const cookies = await this.getValidCookies();
            const response = await this.http.request({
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

        try {
            const cookies = await this.getValidCookies();
            const culturedCookies = this._withCulture(cookies);
            let url = 'https://ums.asu.edu.eg/YearWorkGradesForStudent/StudentYearWorkGrades';
            let response;

            if (yearId) {
                response = await this.http.request({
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
                response = await this.http.request({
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

        try {
            const cookies = await this.getValidCookies();
            const response = await this.http.request({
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

        try {
            const cookies = await this.getValidCookies();
            const response = await this.http.request({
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

        try {
            const cookies = await this.getValidCookies();
            const response = await this.http.request({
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
        const response = await this.http.request({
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
        const response = await this.http.request({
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
                const taRes = await this.http.request({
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

        const response = await this.http.request({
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
