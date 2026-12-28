const axios = require('axios');
const https = require('https');
const tls = require('tls');
const cheerio = require('cheerio');
const FormData = require('form-data');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0';
const UMS_HOST = 'ums.asu.edu.eg';
const UMS_PORT = 443;
const UMS_BASE_URL = `https://${UMS_HOST}`;
const UMS_PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$#!%*?&])[A-Za-z\d@$#!%*?&]{8,}$/;

const UMS_CONNECT_TIMEOUT_MS = 5000;
const UMS_READ_TIMEOUT_MS = 25000;
const UMS_PROBE_CONNECT_TIMEOUT_MS = 4500;
const UMS_PROBE_RESPONSE_TIMEOUT_MS = 5000;
const OFFLINE_CIRCUIT_TTL_MS = 15000;
const ONLINE_STATUS_TTL_MS = 12000;

const OFFLINE_HTTP_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524, 525, 526]);
const CONNECT_ERROR_CODES = new Set([
    'ECONNREFUSED',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ECONNRESET',
    'ETIMEDOUT',
    'EPIPE',
    'EHOSTDOWN',
    'ENETDOWN',
    'ERR_SOCKET_CONNECTION_TIMEOUT',
    'UMS_CONNECT_TIMEOUT'
]);

class PasswordResetRequiredError extends Error {
    constructor(resetInfo = {}, cookies = '') {
        super('Password reset required by UMS');
        this.name = 'PasswordResetRequiredError';
        this.code = 'PASSWORD_RESET_REQUIRED';
        this.resetInfo = resetInfo;
        this.cookies = cookies;
    }
}

class InvalidCredentialsError extends Error {
    constructor(message = 'تغيّرت كلمة مرور حسابك في نظام UMS أو أن بيانات الدخول غير صحيحة.') {
        super(message);
        this.name = 'InvalidCredentialsError';
        this.code = 'INVALID_CREDENTIALS';
    }
}

class UmsOfflineError extends Error {
    constructor(
        message = 'نظام UMS الرسمي متوقف حالياً ولا يستجيب. يرجى المحاولة لاحقاً عند عودة الموقع للعمل.',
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

const mapNetworkErrorToReason = (code) => {
    switch (code) {
        case 'ENOTFOUND':
        case 'EAI_AGAIN':
            return 'dns_error';
        case 'ECONNREFUSED':
            return 'connection_refused';
        case 'EHOSTUNREACH':
        case 'ENETUNREACH':
        case 'EHOSTDOWN':
        case 'ENETDOWN':
            return 'host_unreachable';
        case 'UMS_CONNECT_TIMEOUT':
        case 'ETIMEDOUT':
        case 'ERR_SOCKET_CONNECTION_TIMEOUT':
            return 'connect_timeout';
        case 'ECONNRESET':
        case 'EPIPE':
            return 'connection_reset';
        default:
            return 'unreachable';
    }
};

// Shared short-lived circuit breaker state for UMS reachability
let umsHealthState = {
    online: null, // null = unknown, true = online, false = offline
    slow: false,
    reason: null,
    statusCode: null,
    latencyMs: 0,
    checkedAt: 0
};
let inFlightHealthProbe = null;

const markUmsOnline = (latencyMs = 0, slow = false, statusCode = null) => {
    umsHealthState = {
        online: true,
        slow: Boolean(slow),
        reason: slow ? 'slow_response' : null,
        statusCode,
        latencyMs,
        checkedAt: Date.now()
    };
};

const markUmsOffline = (reason = 'unreachable', statusCode = null, latencyMs = 0) => {
    umsHealthState = {
        online: false,
        slow: false,
        reason,
        statusCode,
        latencyMs,
        checkedAt: Date.now()
    };
};

const getUmsHealthSnapshot = () => ({
    online: umsHealthState.online,
    slow: umsHealthState.slow,
    reason: umsHealthState.reason,
    statusCode: umsHealthState.statusCode,
    latencyMs: umsHealthState.latencyMs,
    checkedAt: umsHealthState.checkedAt ? new Date(umsHealthState.checkedAt).toISOString() : null
});

const isUmsKnownOffline = () => {
    if (umsHealthState.online !== false) return false;
    return (Date.now() - umsHealthState.checkedAt) < OFFLINE_CIRCUIT_TTL_MS;
};

/**
 * Custom HTTPS agent that enforces a strict TCP+TLS connect timeout (5s)
 * completely separate from the generous HTTP read timeout (25s).
 * This detects a dead/offline UMS server quickly without false-flagging slow pages.
 */
class ConnectTimeoutHttpsAgent extends https.Agent {
    constructor(options = {}) {
        super(options);
        this.connectTimeoutMs = options.connectTimeoutMs || UMS_CONNECT_TIMEOUT_MS;
    }

    createConnection(options, callback) {
        const socket = super.createConnection(options, callback);
        let settled = false;

        const connectTimer = setTimeout(() => {
            if (!settled && !socket.destroyed) {
                settled = true;
                const err = new Error(`UMS TCP/TLS connect timeout after ${this.connectTimeoutMs}ms`);
                err.code = 'UMS_CONNECT_TIMEOUT';
                socket.destroy(err);
            }
        }, this.connectTimeoutMs);
        if (connectTimer.unref) connectTimer.unref();

        const clearTimer = () => {
            if (!settled) {
                settled = true;
                clearTimeout(connectTimer);
            }
        };

        socket.once('secureConnect', clearTimer);
        socket.once('error', clearTimer);
        socket.once('close', clearTimer);
        return socket;
    }
}

const umsHttpsAgent = new ConnectTimeoutHttpsAgent({
    keepAlive: true,
    keepAliveMsecs: 15000,
    maxSockets: 12,
    connectTimeoutMs: UMS_CONNECT_TIMEOUT_MS
});

const umsAxios = axios.create({
    httpsAgent: umsHttpsAgent,
    beforeRedirect: options => {
        if (options.protocol !== 'https:' || options.hostname !== UMS_HOST ||
            (options.port && Number(options.port) !== 443) || options.auth) {
            throw new Error('Unexpected UMS redirect');
        }
    },
    timeout: UMS_READ_TIMEOUT_MS
});

umsAxios.interceptors.response.use(
    (response) => {
        if (OFFLINE_HTTP_STATUSES.has(response.status)) {
            const reason = `http_${response.status}`;
            markUmsOffline(reason, response.status, 0);
            throw new UmsOfflineError(
                `نظام UMS الرسمي متوقف حالياً (خطأ خادم ${response.status}). يرجى المحاولة لاحقاً.`,
                reason,
                response.status
            );
        }
        markUmsOnline(0, false, response.status);
        return response;
    },
    (error) => {
        if (error && error.code === 'UMS_OFFLINE') {
            return Promise.reject(error);
        }

        const status = error?.response?.status;
        if (status) {
            if (OFFLINE_HTTP_STATUSES.has(status)) {
                const reason = `http_${status}`;
                markUmsOffline(reason, status, 0);
                return Promise.reject(new UmsOfflineError(
                    `نظام UMS الرسمي متوقف حالياً (خطأ خادم ${status}). يرجى المحاولة لاحقاً.`,
                    reason,
                    status
                ));
            }
            // Any other HTTP response (3xx, 4xx, 500 on a specific page) means UMS IS online
            markUmsOnline(0, false, status);
            return Promise.reject(error);
        }

        const errCode = error?.code || error?.cause?.code || '';
        if (CONNECT_ERROR_CODES.has(errCode)) {
            const reason = mapNetworkErrorToReason(errCode);
            markUmsOffline(reason, null, 0);
            const msg = reason === 'dns_error'
                ? 'تعذر الوصول إلى موقع نظام UMS الرسمي (ums.asu.edu.eg). تحقق من اتصال الإنترنت أو حاول لاحقاً.'
                : 'نظام UMS الرسمي (ums.asu.edu.eg) متوقف حالياً ولا يستجيب. يرجى المحاولة لاحقاً.';
            return Promise.reject(new UmsOfflineError(msg, reason, null));
        }

        if (errCode === 'ECONNABORTED') {
            // Connected successfully, but page took >25s to answer.
            // Do NOT trip the global offline circuit breaker — UMS is just very slow.
            const slowErr = new Error('استغرق نظام UMS وقتاً طويلاً للرد. يرجى المحاولة مرة أخرى.');
            slowErr.code = 'UMS_SLOW_TIMEOUT';
            return Promise.reject(slowErr);
        }

        return Promise.reject(error);
    }
);

const isMaintenanceHtml = (html) => {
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
};

/**
 * Two-stage fast UMS reachability probe:
 *  - Stage 1 (TCP + TLS handshake, 4.5s max): immediately catches EHOSTUNREACH / ECONNREFUSED (~15-50ms)
 *    and silent packet drop (4.5s).
 *  - Stage 2 (HTTP HEAD status line on the same TLS socket, 5s max):
 *      * 2xx / 3xx (redirects!) / 4xx / 500 -> ONLINE (zero false flags on redirects!)
 *      * 502 / 503 / 504 / 520-526 -> OFFLINE
 *      * Timeout AFTER TLS already succeeded -> ONLINE & SLOW (zero false flags when UMS is slow!)
 */
const checkUmsReachability = async ({
    force = false,
    host = UMS_HOST,
    port = UMS_PORT,
    path = '/App/Login_Form',
    connectTimeoutMs = UMS_PROBE_CONNECT_TIMEOUT_MS,
    responseTimeoutMs = UMS_PROBE_RESPONSE_TIMEOUT_MS,
    rejectUnauthorized = true,
    updateCircuit = true
} = {}) => {
    const isDefaultTarget = host === UMS_HOST && port === UMS_PORT && updateCircuit;

    if (isDefaultTarget && !force && umsHealthState.online !== null) {
        const age = Date.now() - umsHealthState.checkedAt;
        const ttl = umsHealthState.online ? ONLINE_STATUS_TTL_MS : OFFLINE_CIRCUIT_TTL_MS;
        if (age < ttl) {
            return { ...getUmsHealthSnapshot(), fromCache: true };
        }
    }

    if (isDefaultTarget && !force && inFlightHealthProbe) {
        return inFlightHealthProbe;
    }

    const runProbe = () => new Promise((resolve) => {
        const startedAt = Date.now();
        let finished = false;
        let tlsConnected = false;
        let responseBuffer = '';
        let connectTimer = null;
        let responseTimer = null;

        const cleanup = () => {
            if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
            if (responseTimer) { clearTimeout(responseTimer); responseTimer = null; }
        };

        const finish = ({ online, slow = false, reason = null, statusCode = null }) => {
            if (finished) return;
            finished = true;
            cleanup();
            if (socket && !socket.destroyed) {
                socket.destroy();
            }
            const latencyMs = Date.now() - startedAt;
            if (isDefaultTarget) {
                if (online) {
                    markUmsOnline(latencyMs, slow, statusCode);
                } else {
                    markUmsOffline(reason || 'unreachable', statusCode, latencyMs);
                }
            }
            resolve({
                online,
                slow,
                reason,
                statusCode,
                latencyMs,
                checkedAt: new Date().toISOString(),
                fromCache: false
            });
        };

        const socket = tls.connect({
            host,
            port,
            servername: host,
            rejectUnauthorized
        });

        connectTimer = setTimeout(() => {
            if (!tlsConnected) {
                finish({ online: false, reason: 'connect_timeout' });
            }
        }, connectTimeoutMs);
        if (connectTimer.unref) connectTimer.unref();

        socket.once('secureConnect', () => {
            tlsConnected = true;
            if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }

            // Start response header wait timer: if this fires, TCP+TLS already succeeded -> slow, NOT offline!
            responseTimer = setTimeout(() => {
                finish({ online: true, slow: true, reason: 'slow_response', statusCode: null });
            }, responseTimeoutMs);
            if (responseTimer.unref) responseTimer.unref();

            socket.write(
                `HEAD ${path} HTTP/1.1\r\n` +
                `Host: ${host}\r\n` +
                `User-Agent: ${USER_AGENT}\r\n` +
                `Accept: */*\r\n` +
                `Connection: close\r\n\r\n`
            );
        });

        socket.on('data', (chunk) => {
            responseBuffer += chunk.toString('latin1');
            const match = responseBuffer.match(/^HTTP\/\d\.\d\s+(\d{3})/i);
            if (match) {
                const statusCode = parseInt(match[1], 10);
                if (OFFLINE_HTTP_STATUSES.has(statusCode)) {
                    finish({ online: false, reason: `http_${statusCode}`, statusCode });
                } else {
                    // 2xx, 3xx redirects, 4xx, or 500 on HEAD all prove the UMS web server is up!
                    const elapsed = Date.now() - startedAt;
                    finish({ online: true, slow: elapsed > 3000, reason: null, statusCode });
                }
            } else if (responseBuffer.length > 512) {
                // Received non-empty data over TLS -> server is alive
                finish({ online: true, slow: false, reason: null, statusCode: null });
            }
        });

        socket.once('error', (err) => {
            const code = err?.code || '';
            if (!tlsConnected) {
                finish({ online: false, reason: mapNetworkErrorToReason(code) });
            } else {
                // Connected via TLS, then server reset/dropped connection before replying
                finish({ online: false, reason: mapNetworkErrorToReason(code || 'ECONNRESET') });
            }
        });

        socket.once('close', () => {
            if (!finished) {
                if (tlsConnected) {
                    finish({ online: false, reason: 'connection_reset' });
                } else {
                    finish({ online: false, reason: 'unreachable' });
                }
            }
        });
    });

    const probePromise = runProbe();
    if (isDefaultTarget) {
        inFlightHealthProbe = probePromise;
        probePromise.finally(() => {
            if (inFlightHealthProbe === probePromise) {
                inFlightHealthProbe = null;
            }
        });
    }
    return probePromise;
};

const COOKIE_ATTRS = new Set([
    'path', 'domain', 'expires', 'max-age', 'secure', 'httponly', 'samesite', 'priority'
]);

const extractCookies = (setCookieHeader) => {
    if (!setCookieHeader) return '';
    const map = new Map();
    const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
    for (const raw of list) {
        if (!raw || typeof raw !== 'string') continue;
        const firstPart = raw.split(';')[0].trim();
        const eqIdx = firstPart.indexOf('=');
        if (eqIdx > 0) {
            const k = firstPart.slice(0, eqIdx).trim();
            const v = firstPart.slice(eqIdx + 1).trim();
            if (k && !COOKIE_ATTRS.has(k.toLowerCase())) {
                map.set(k, v);
            }
        }
    }
    return Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
};

const mergeCookies = (oldCookies, newCookiesOrSetCookie) => {
    const map = new Map();
    const addCookieString = (str) => {
        if (!str || typeof str !== 'string') return;
        for (const part of str.split(';')) {
            const trimmed = part.trim();
            const eqIdx = trimmed.indexOf('=');
            if (eqIdx > 0) {
                const k = trimmed.slice(0, eqIdx).trim();
                const v = trimmed.slice(eqIdx + 1).trim();
                if (k && !COOKIE_ATTRS.has(k.toLowerCase())) {
                    map.set(k, v);
                }
            }
        }
    };

    addCookieString(oldCookies);
    if (Array.isArray(newCookiesOrSetCookie)) {
        addCookieString(extractCookies(newCookiesOrSetCookie));
    } else if (typeof newCookiesOrSetCookie === 'string') {
        addCookieString(newCookiesOrSetCookie);
    }

    return Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
};

const withCulture = (cookies, lang = 'ar') => {
    const cleaned = (cookies || '')
        .split(/;\s*/)
        .filter((c) => c && !c.trim().toLowerCase().startsWith('culture='))
        .join('; ');
    return cleaned ? `${cleaned}; Culture=${lang}` : `Culture=${lang}`;
};

const decodeHtmlEntities = (str) => {
    if (!str || typeof str !== 'string') return '';
    return str
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
            const code = parseInt(hex, 16);
            return isNaN(code) ? _ : String.fromCodePoint(code);
        })
        .replace(/&#(\d+);/g, (_, dec) => {
            const code = parseInt(dec, 10);
            return isNaN(code) ? _ : String.fromCodePoint(code);
        })
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&');
};

const isPasswordResetUrl = (urlOrLocation) => {
    if (!urlOrLocation || typeof urlOrLocation !== 'string') return false;
    return /\/App\/SetPassword(\/|\?|$)/i.test(urlOrLocation.trim());
};

const resolveUmsUrl = (location) => {
    const url = new URL(location || '/', UMS_BASE_URL);
    if (url.origin !== UMS_BASE_URL || url.username || url.password) throw new Error('Unexpected UMS redirect');
    return url.href;
};

const isPasswordResetHtml = (html) => {
    if (!html || typeof html !== 'string') return false;
    const $ = cheerio.load(html);
    if ($('form#PasswordForm').length > 0) return true;
    let hasResetForm = false;
    $('form[action]').each((_, el) => {
        const action = ($(el).attr('action') || '').trim();
        if (/\/App\/SetPassword(\/|\?|$)/i.test(action)) {
            hasResetForm = true;
            return false;
        }
    });
    if (hasResetForm) return true;
    return $('input[name="NewPassword"]').length > 0 && $('input[name="ConfirmPassword"]').length > 0;
};

const extractTempDataMessages = (html) => {
    if (!html || typeof html !== 'string') return { error: '', success: '' };
    const extractVar = (varName) => {
        const regex = new RegExp(
            `var\\s+${varName}\\s*=\\s*(?:\`([\\s\\S]*?)\`|'((?:\\\\'|[^'])*)'|"((?:\\\\"|[^"])*)")`
        );
        const match = html.match(regex);
        if (!match) return '';
        const raw = match[1] ?? match[2] ?? match[3] ?? '';
        return decodeHtmlEntities(raw).replace(/\\n/g, '\n').trim();
    };
    return {
        error: extractVar('tempdataval'),
        success: extractVar('tempsuccess')
    };
};

const parsePasswordResetPage = (html) => {
    const $ = cheerio.load(html || '');
    const form = $('form#PasswordForm').length > 0
        ? $('form#PasswordForm').first()
        : $('form[action]').filter((_, el) => /\/App\/SetPassword/i.test($(el).attr('action') || '')).first();

    const isPasswordReset = form.length > 0 || ($('input[name="NewPassword"]').length > 0 && $('input[name="ConfirmPassword"]').length > 0);
    const requestVerificationToken = (form.length > 0 ? form.find('input[name="__RequestVerificationToken"]').first().val() : '')
        || $('input[name="__RequestVerificationToken"]').first().val()
        || '';
    const email = (
        (form.length > 0 ? form.find('input[name="Email"], input#Email').first().val() : '')
        || $('input[name="Email"], input#Email').first().val()
        || ''
    ).trim();

    let studentName = '';
    $('.sign_info_content ul li').each((_, li) => {
        const txt = $(li).text().replace(/\s+/g, ' ').trim();
        if (/اسم المستخدم|user\s*name/i.test(txt)) {
            const parts = txt.split(':');
            if (parts.length > 1) {
                studentName = parts.slice(1).join(':').trim();
            }
        }
    });

    const tempMessages = extractTempDataMessages(html);
    let error = tempMessages.error;

    if (!error) {
        const validationErrors = [];
        const scope = form.length > 0 ? form : $.root();
        scope.find('.field-validation-error, .validation-summary-errors li, span[data-valmsg-for]').each((_, el) => {
            const txt = $(el).text().replace(/\s+/g, ' ').trim();
            if (txt && !validationErrors.includes(txt)) {
                validationErrors.push(txt);
            }
        });
        if (validationErrors.length > 0) {
            error = validationErrors.join(' - ');
        }
    }

    const passwordPattern = $('input#NewPassword, input[name="NewPassword"]').first().attr('data-val-regex-pattern')
        || UMS_PASSWORD_REGEX.source;

    const formAction = (form.length > 0 ? form.attr('action') : '') || '/App/SetPassword';

    return {
        isPasswordReset,
        formAction,
        requestVerificationToken,
        email,
        studentName,
        error,
        successMessage: tempMessages.success,
        passwordPattern
    };
};

const validateNewPassword = (newPassword, confirmPassword, oldPassword = null) => {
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
};

const fetchPasswordResetPage = async (cookies, culture = 'ar', targetUrl = `${UMS_BASE_URL}/App/SetPassword`) => {
    const resolvedUrl = resolveUmsUrl(targetUrl || '/App/SetPassword');
    const response = await umsAxios.get(resolvedUrl, {
        headers: {
            'User-Agent': USER_AGENT,
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Cookie': withCulture(cookies, culture)
        }
    });
    const mergedCookies = mergeCookies(cookies, response.headers['set-cookie']);
    const resetInfo = parsePasswordResetPage(response.data);
    return {
        cookies: mergedCookies,
        resetInfo
    };
};

/**
 * Logs into UMS and returns the session cookies.
 * Throws PasswordResetRequiredError if UMS redirects to /App/SetPassword.
 * Throws UmsOfflineError if UMS is unreachable or returning gateway/maintenance errors.
 * @param {string} username
 * @param {string} password
 * @returns {Promise<string>} The session cookies
 */
const loginToUMS = async (username, password) => {
    const loginUrl = `${UMS_BASE_URL}/App/Login_Form`;

    // 1. Initial GET request to obtain CSRF token and initial cookies
    const getResponse = await umsAxios.get(loginUrl, {
        headers: {
            'User-Agent': USER_AGENT,
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        }
    });

    const initialCookies = extractCookies(getResponse.headers['set-cookie']);
    const getHtml = typeof getResponse.data === 'string' ? getResponse.data : '';
    const $get = cheerio.load(getHtml);
    const requestVerificationToken = $get('input[name="__RequestVerificationToken"]').val();

    if (!requestVerificationToken) {
        if (isMaintenanceHtml(getHtml)) {
            markUmsOffline('maintenance', getResponse.status, 0);
            throw new UmsOfflineError('نظام UMS الرسمي قيد الصيانة أو متوقف حالياً. يرجى المحاولة لاحقاً.', 'maintenance', getResponse.status);
        }
        throw new Error('Failed to extract __RequestVerificationToken');
    }

    // 2. POST request to login
    const formData = new FormData();
    formData.append('__RequestVerificationToken', requestVerificationToken);
    formData.append('DomainName', '@cis.asu.edu.eg');
    formData.append('DomainName', '');
    formData.append('LoginName', username);
    formData.append('password', password);
    formData.append('RememberMe', 'false');

    const postResponse = await umsAxios.post(loginUrl, formData, {
        headers: {
            ...formData.getHeaders(),
            'User-Agent': USER_AGENT,
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Origin': UMS_BASE_URL,
            'Referer': loginUrl,
            'Cookie': initialCookies
        },
        maxRedirects: 0,
        validateStatus: (status) => status >= 200 && status < 600
    });

    if (postResponse.status >= 500) {
        if (OFFLINE_HTTP_STATUSES.has(postResponse.status)) {
            markUmsOffline(`http_${postResponse.status}`, postResponse.status, 0);
            throw new UmsOfflineError(`نظام UMS الرسمي متوقف حالياً (خطأ ${postResponse.status}).`, `http_${postResponse.status}`, postResponse.status);
        }
        throw new Error(`UMS server error (${postResponse.status})`);
    }

    if (postResponse.status !== 302 && postResponse.status !== 301 && postResponse.status !== 303) {
        const html = typeof postResponse.data === 'string' ? postResponse.data : '';
        if (isMaintenanceHtml(html)) {
            markUmsOffline('maintenance', postResponse.status, 0);
            throw new UmsOfflineError('نظام UMS الرسمي قيد الصيانة أو متوقف حالياً. يرجى المحاولة لاحقاً.', 'maintenance', postResponse.status);
        }
        const msgs = extractTempDataMessages(html);
        throw new InvalidCredentialsError(msgs.error || 'تغيّرت كلمة مرور حسابك في نظام UMS أو أن بيانات الدخول غير صحيحة.');
    }

    let combinedCookies = mergeCookies(initialCookies, postResponse.headers['set-cookie']);
    const redirectLocation = postResponse.headers['location'] || '';
    if (!redirectLocation || /\/App\/Login_Form(?:[/?#]|$)/i.test(resolveUmsUrl(redirectLocation))) {
        throw new InvalidCredentialsError();
    }

    // Case 1: Login directly redirects to /App/SetPassword
    if (isPasswordResetUrl(redirectLocation)) {
        const { cookies: resetCookies, resetInfo } = await fetchPasswordResetPage(combinedCookies, 'ar', redirectLocation);
        throw new PasswordResetRequiredError(resetInfo, resetCookies);
    }

    // A redirect alone cannot unlock the desktop cache. Confirm its destination first.
    const probe = await umsAxios.get(resolveUmsUrl(redirectLocation), {
        headers: {
            'User-Agent': USER_AGENT,
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Referer': loginUrl,
            'Cookie': withCulture(combinedCookies, 'ar')
        },
        maxRedirects: 0,
        validateStatus: status => status >= 200 && status < 500
    });
    combinedCookies = mergeCookies(combinedCookies, probe.headers['set-cookie']);
    const probeLocation = probe.headers.location || '';
    if ([301, 302, 303].includes(probe.status) && isPasswordResetUrl(probeLocation)) {
        const { cookies, resetInfo } = await fetchPasswordResetPage(combinedCookies, 'ar', probeLocation);
        throw new PasswordResetRequiredError(resetInfo, cookies);
    }
    const html = typeof probe.data === 'string' ? probe.data : '';
    if (probe.status === 401 || probe.status === 403 || /\/App\/Login_Form(?:[/?#]|$)/i.test(probeLocation) ||
        /<input[^>]+name=["']LoginName["']/i.test(html)) {
        throw new InvalidCredentialsError();
    }
    if (probe.status !== 200 || !combinedCookies || !html.trim() || isMaintenanceHtml(html)) {
        throw new UmsOfflineError();
    }
    if (isPasswordResetHtml(html)) {
        throw new PasswordResetRequiredError(parsePasswordResetPage(html), combinedCookies);
    }

    return combinedCookies;
};

/**
 * Submits the UMS forced password reset form (/App/SetPassword) and verifies the new password.
 */
const submitPasswordReset = async ({
    cookies,
    username,
    currentPassword = null,
    email = '',
    requestVerificationToken = '',
    newPassword,
    confirmPassword
}) => {
    const validationError = validateNewPassword(newPassword, confirmPassword, currentPassword);
    if (validationError) {
        return {
            success: false,
            error: validationError,
            cookies,
            resetInfo: null
        };
    }

    let activeCookies = cookies || '';
    let activeToken = requestVerificationToken || '';
    let activeEmail = email || '';

    if (!activeToken || !activeEmail) {
        const fetched = await fetchPasswordResetPage(activeCookies, 'ar');
        activeCookies = fetched.cookies;
        activeToken = fetched.resetInfo.requestVerificationToken;
        activeEmail = fetched.resetInfo.email;
    }

    const doPost = async (postCookies, token, targetEmail) => {
        const params = new URLSearchParams();
        params.append('__RequestVerificationToken', token || '');
        params.append('Email', targetEmail || '');
        params.append('NewPassword', newPassword);
        params.append('ConfirmPassword', confirmPassword);

        return umsAxios.post(`${UMS_BASE_URL}/App/SetPassword`, params.toString(), {
            headers: {
                'User-Agent': USER_AGENT,
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Content-Type': 'application/x-www-form-urlencoded',
                'Origin': UMS_BASE_URL,
                'Referer': `${UMS_BASE_URL}/App/SetPassword`,
                'Cookie': withCulture(postCookies, 'ar')
            },
            maxRedirects: 0,
            validateStatus: (status) => status >= 200 && status < 600
        });
    };

    let postResponse = await doPost(activeCookies, activeToken, activeEmail);

    // Retry once with a fresh anti-forgery token if UMS rejected the token (400/500)
    if (postResponse.status === 400 || postResponse.status === 500) {
        const refreshed = await fetchPasswordResetPage(activeCookies, 'ar');
        activeCookies = refreshed.cookies;
        activeToken = refreshed.resetInfo.requestVerificationToken;
        activeEmail = refreshed.resetInfo.email || activeEmail;
        postResponse = await doPost(activeCookies, activeToken, activeEmail);
    }

    activeCookies = mergeCookies(activeCookies, postResponse.headers['set-cookie']);

    // Case 1: Redirect response
    if (postResponse.status === 301 || postResponse.status === 302 || postResponse.status === 303) {
        const location = postResponse.headers['location'] || '';

        if (isPasswordResetUrl(location)) {
            const followRes = await umsAxios.get(resolveUmsUrl(location), {
                headers: {
                    'User-Agent': USER_AGENT,
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    'Referer': `${UMS_BASE_URL}/App/SetPassword`,
                    'Cookie': withCulture(activeCookies, 'ar')
                }
            });
            activeCookies = mergeCookies(activeCookies, followRes.headers['set-cookie']);
            const parsed = parsePasswordResetPage(followRes.data);
            return {
                success: false,
                error: parsed.error || 'فشل تغيير كلمة المرور. تأكد أن كلمة المرور الجديدة مختلفة عن القديمة وتستوفي الشروط.',
                cookies: activeCookies,
                resetInfo: parsed
            };
        }

        // Redirected away from /App/SetPassword — verify by logging in with the new password
        return verifyNewPasswordLogin({
            username,
            newPassword,
            currentPassword,
            fallbackCookies: activeCookies,
            redirectLocation: location
        });
    }

    // Case 2: 200 OK response
    if (postResponse.status === 200) {
        const html = typeof postResponse.data === 'string' ? postResponse.data : '';
        if (isPasswordResetHtml(html)) {
            const parsed = parsePasswordResetPage(html);
            return {
                success: false,
                error: parsed.error || 'فشل تغيير كلمة المرور. تأكد أن كلمة المرور الجديدة مختلفة عن القديمة وتستوفي جميع الشروط.',
                cookies: activeCookies,
                resetInfo: parsed
            };
        }

        const tempMsgs = extractTempDataMessages(html);
        if (tempMsgs.error) {
            const refreshed = await fetchPasswordResetPage(activeCookies, 'ar').catch(() => null);
            return {
                success: false,
                error: tempMsgs.error,
                cookies: refreshed ? refreshed.cookies : activeCookies,
                resetInfo: refreshed ? refreshed.resetInfo : null
            };
        }

        return verifyNewPasswordLogin({
            username,
            newPassword,
            currentPassword,
            fallbackCookies: activeCookies
        });
    }

    const refreshed = await fetchPasswordResetPage(activeCookies, 'ar').catch(() => null);
    return {
        success: false,
        error: 'تعذر تغيير كلمة المرور حالياً. يرجى المحاولة مرة أخرى.',
        cookies: refreshed ? refreshed.cookies : activeCookies,
        resetInfo: refreshed ? refreshed.resetInfo : null
    };
};

const verifyNewPasswordLogin = async ({
    username,
    newPassword,
    currentPassword,
    fallbackCookies,
    redirectLocation = ''
}) => {
    try {
        const freshCookies = await loginToUMS(username, newPassword);
        return {
            success: true,
            cookies: freshCookies,
            resetInfo: null
        };
    } catch (err) {
        if (err.code === 'PASSWORD_RESET_REQUIRED') {
            return {
                success: false,
                error: err.resetInfo?.error || 'لم يكتمل تغيير كلمة المرور في نظام UMS. يرجى المحاولة بكلمة مرور جديدة مختلفة.',
                cookies: err.cookies,
                resetInfo: err.resetInfo
            };
        }

        // Check if redirect page carried a TempData error message
        let serverError = '';
        if (redirectLocation) {
            try {
                const followRes = await umsAxios.get(resolveUmsUrl(redirectLocation), {
                    headers: {
                        'User-Agent': USER_AGENT,
                        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                        'Cookie': withCulture(fallbackCookies, 'ar')
                    }
                });
                const msgs = extractTempDataMessages(followRes.data);
                if (msgs.error) serverError = msgs.error;
            } catch (e) {}
        }

        // Refresh the SetPassword session using the old password so the user can immediately retry
        let refreshedCookies = fallbackCookies;
        let refreshedInfo = null;
        if (currentPassword) {
            try {
                await loginToUMS(username, currentPassword);
            } catch (reloginErr) {
                if (reloginErr.code === 'PASSWORD_RESET_REQUIRED') {
                    refreshedCookies = reloginErr.cookies;
                    refreshedInfo = reloginErr.resetInfo;
                }
            }
        }

        return {
            success: false,
            error: serverError || 'لم يتم قبول كلمة المرور الجديدة من نظام UMS. تأكد أنها مختلفة عن كلمة المرور القديمة وتستوفي الشروط.',
            cookies: refreshedCookies,
            resetInfo: refreshedInfo
        };
    }
};

module.exports = {
    UMS_PASSWORD_REGEX,
    PasswordResetRequiredError,
    InvalidCredentialsError,
    UmsOfflineError,
    umsAxios,
    checkUmsReachability,
    isUmsKnownOffline,
    getUmsHealthSnapshot,
    markUmsOnline,
    markUmsOffline,
    isMaintenanceHtml,
    extractCookies,
    mergeCookies,
    withCulture,
    decodeHtmlEntities,
    isPasswordResetUrl,
    isPasswordResetHtml,
    extractTempDataMessages,
    parsePasswordResetPage,
    validateNewPassword,
    fetchPasswordResetPage,
    loginToUMS,
    submitPasswordReset
};
