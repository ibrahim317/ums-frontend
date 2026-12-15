const axios = require('axios');
const cheerio = require('cheerio');
const FormData = require('form-data');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0';
const UMS_BASE_URL = 'https://ums.asu.edu.eg';
const UMS_PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$#!%*?&])[A-Za-z\d@$#!%*?&]{8,}$/;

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
    if (!location) return `${UMS_BASE_URL}/`;
    if (/^https?:\/\//i.test(location)) return location;
    return `${UMS_BASE_URL}${location.startsWith('/') ? location : `/${location}`}`;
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
    const response = await axios.get(resolvedUrl, {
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
 * @param {string} username
 * @param {string} password
 * @returns {Promise<string>} The session cookies
 */
const loginToUMS = async (username, password) => {
    const loginUrl = `${UMS_BASE_URL}/App/Login_Form`;

    // 1. Initial GET request to obtain CSRF token and initial cookies
    const getResponse = await axios.get(loginUrl, {
        headers: {
            'User-Agent': USER_AGENT,
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        }
    });

    const initialCookies = extractCookies(getResponse.headers['set-cookie']);
    const $get = cheerio.load(getResponse.data);
    const requestVerificationToken = $get('input[name="__RequestVerificationToken"]').val();

    if (!requestVerificationToken) {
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

    const postResponse = await axios.post(loginUrl, formData, {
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
        throw new Error(`UMS server error (${postResponse.status})`);
    }

    if (postResponse.status !== 302 && postResponse.status !== 301 && postResponse.status !== 303) {
        const html = typeof postResponse.data === 'string' ? postResponse.data : '';
        const msgs = extractTempDataMessages(html);
        throw new InvalidCredentialsError(msgs.error || 'تغيّرت كلمة مرور حسابك في نظام UMS أو أن بيانات الدخول غير صحيحة.');
    }

    let combinedCookies = mergeCookies(initialCookies, postResponse.headers['set-cookie']);
    const redirectLocation = postResponse.headers['location'] || '';

    // Case 1: Login directly redirects to /App/SetPassword
    if (isPasswordResetUrl(redirectLocation)) {
        const { cookies: resetCookies, resetInfo } = await fetchPasswordResetPage(combinedCookies, 'ar', redirectLocation);
        throw new PasswordResetRequiredError(resetInfo, resetCookies);
    }

    // Case 2: Login redirects to another page (e.g. /UserInformation/MyAccount) which then redirects to /App/SetPassword
    if (redirectLocation) {
        try {
            const probeResponse = await axios.get(resolveUmsUrl(redirectLocation), {
                headers: {
                    'User-Agent': USER_AGENT,
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    'Referer': loginUrl,
                    'Cookie': withCulture(combinedCookies, 'ar')
                },
                maxRedirects: 0,
                validateStatus: (status) => status >= 200 && status < 400
            });
            combinedCookies = mergeCookies(combinedCookies, probeResponse.headers['set-cookie']);
            const probeLocation = probeResponse.headers['location'] || '';

            if ((probeResponse.status === 301 || probeResponse.status === 302 || probeResponse.status === 303) && isPasswordResetUrl(probeLocation)) {
                const { cookies: resetCookies, resetInfo } = await fetchPasswordResetPage(combinedCookies, 'ar', probeLocation);
                throw new PasswordResetRequiredError(resetInfo, resetCookies);
            }

            if (probeResponse.status === 200 && isPasswordResetHtml(probeResponse.data)) {
                const resetInfo = parsePasswordResetPage(probeResponse.data);
                throw new PasswordResetRequiredError(resetInfo, combinedCookies);
            }
        } catch (err) {
            if (err.code === 'PASSWORD_RESET_REQUIRED') {
                throw err;
            }
            // Ignore transient probe errors so normal login isn't blocked if MyAccount is temporarily slow
        }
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

        return axios.post(`${UMS_BASE_URL}/App/SetPassword`, params.toString(), {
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
            const followRes = await axios.get(resolveUmsUrl(location), {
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
                const followRes = await axios.get(resolveUmsUrl(redirectLocation), {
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
