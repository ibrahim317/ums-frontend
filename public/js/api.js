import { HttpClient } from './services/HttpClient.js';
import { StorageService } from './services/StorageService.js';
import { UmsParser } from './services/UmsParser.js';
import { UmsService } from './services/UmsService.js';
import { getToken } from './auth.js';
import { SAVED_LOGIN, activateVerified, isPending, markPending } from './services/CredentialService.js';

// --- Detect Environment ---
// True when running natively inside the Android web container (APK)
const isCapacitor = !!window.Capacitor?.Plugins?.CapacitorHttp;

// --- Instantiation & Dependency Injection (for Capacitor Mode) ---
const httpClient = new HttpClient();
const storageService = new StorageService();
const umsParser = new UmsParser();
const getCulture = () => localStorage.getItem('ums_culture') || 'ar';
const umsService = new UmsService(httpClient, storageService, umsParser, getCulture);

export const endSession = () => {
    if (isCapacitor) {
        umsService.endSession();
        window.Capacitor.Plugins.CapacitorCookies?.clearAllCookies().catch(() => {});
    } else if (getToken()) {
        void fetch('/api/logout', { method: 'POST', headers: getBrowserHeaders() }).catch(() => {});
    }
};

// --- Helpers for Browser Fallback ---
const getBrowserHeaders = () => ({
    'Content-Type': 'application/json',
    'X-Culture': getCulture()
});

const createFetchLikeResponse = (status, success, data, error = null, updatedAt = null, extra = {}) => {
    return {
        status,
        json: async () => ({
            success,
            data,
            error,
            updatedAt: updatedAt || new Date().toISOString(),
            ...extra
        })
    };
};

const createPasswordResetResponse = (error) => {
    return createFetchLikeResponse(
        428,
        false,
        null,
        error?.message || 'يتطلب نظام UMS إعادة تعيين كلمة المرور قبل المتابعة.',
        null,
        {
            passwordResetRequired: true,
            resetInfo: error?.resetInfo || {}
        }
    );
};

const createCredentialsChangedResponse = (error) => {
    return createFetchLikeResponse(
        428,
        false,
        null,
        error?.message || 'يبدو أن كلمة مرور حسابك في نظام UMS قد تغيّرت. يرجى إدخال كلمة المرور الجديدة لتحديث بياناتك.',
        null,
        {
            credentialsChanged: true,
            username: error?.username || ''
        }
    );
};

const createUmsOfflineResponse = (error) => {
    return createFetchLikeResponse(
        503,
        false,
        null,
        error?.message || 'نظام UMS الرسمي (ums.asu.edu.eg) متوقف حالياً ولا يستجيب. يرجى المحاولة لاحقاً.',
        null,
        {
            umsOffline: true,
            umsOfflineReason: error?.reason || 'unreachable'
        }
    );
};

const extractResultMeta = (result) => {
    const meta = {};
    if (result?.cached !== undefined) meta.cached = result.cached;
    if (result?.changed !== undefined) meta.changed = result.changed;
    if (result?.fallback) meta.fallback = true;
    if (result?.umsOffline) {
        meta.umsOffline = true;
        meta.umsOfflineReason = result.umsOfflineReason || 'unreachable';
    }
    if (result?.passwordResetRequired) {
        meta.passwordResetRequired = true;
        meta.resetInfo = result.resetInfo || {};
    }
    if (result?.credentialsChanged) {
        meta.credentialsChanged = true;
        meta.username = result.username || '';
    }
    return meta;
};

/**
 * Fast reachability check for official UMS servers (does not false-flag slow responses or redirects).
 */
export const checkUmsStatus = async (force = false) => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return {
            success: true,
            online: false,
            slow: false,
            reason: 'device_offline',
            statusCode: null,
            latencyMs: 0,
            checkedAt: new Date().toISOString()
        };
    }

    if (isCapacitor) {
        try {
            return await umsService.checkUmsStatus(force);
        } catch (error) {
            return {
                success: true,
                online: false,
                slow: false,
                reason: error?.reason || 'unreachable',
                statusCode: error?.statusCode || null,
                latencyMs: 0,
                checkedAt: new Date().toISOString()
            };
        }
    } else {
        try {
            const url = `/api/ums-status${force ? '?force=true' : ''}`;
            const response = await fetch(url);
            return await response.json();
        } catch (error) {
            return {
                success: false,
                online: false,
                slow: false,
                reason: 'local_server_error',
                statusCode: null,
                latencyMs: 0,
                checkedAt: new Date().toISOString()
            };
        }
    }
};

async function desktopLogin(path, body) {
    const pending = isPending(storageService) && storageService.getJson('ums_pending_verification');
    const response = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    const result = await response.json();
    if (pending && (!isPending(storageService) ||
        pending.since !== storageService.getJson('ums_pending_verification')?.since)) {
        return { success: false };
    }
    if (result.success) {
        if (result.pendingVerification) markPending(storageService, result.username);
        else activateVerified(storageService, result.username);
    }
    return result;
}

// Only an initial login may opt into provisional schedule access.
export const loginAPI = async (username, password, options = {}) => {
    const { allowOffline = true } = options || {};
    if (isCapacitor) {
        try {
            return await umsService.login(username, password, { allowOffline });
        } catch (error) {
            if (error?.code === 'UMS_OFFLINE') {
                return {
                    success: false,
                    umsOffline: true,
                    umsOfflineReason: error.reason || 'unreachable',
                    error: error.message
                };
            }
            if (error?.code === 'INVALID_CREDENTIALS') {
                return {
                    success: false,
                    credentialsChanged: true,
                    error: error.message || 'اسم المستخدم أو كلمة المرور غير صحيحة.'
                };
            }
            if (error?.code === 'VAULT_UNAVAILABLE') {
                return { success: false, error: 'تعذّر الوصول إلى التخزين الآمن. افتح قفل الجهاز وحاول مرة أخرى.' };
            }
            return { success: false, error: error?.message || 'اسم المستخدم أو كلمة المرور غير صحيحة، أو نظام UMS غير متاح.' };
        }
    } else {
        if (password === SAVED_LOGIN) return desktopLogin('/api/pending-login', { username });
        return desktopLogin('/api/login', { username, password, allowOffline });
    }
};

/**
 * Submits the UMS forced password reset form (/App/SetPassword).
 */
export const resetPasswordAPI = async ({ resetSessionId = null, newPassword, confirmPassword }) => {
    if (isCapacitor) {
        try {
            return await umsService.submitPasswordReset({ newPassword, confirmPassword });
        } catch (error) {
            if (error?.code === 'UMS_OFFLINE') {
                return {
                    success: false,
                    umsOffline: true,
                    umsOfflineReason: error.reason || 'unreachable',
                    error: error.message
                };
            }
            console.error('API Reset Password Error:', error);
            return { success: false, error: error?.message || 'تعذر تغيير كلمة المرور. يرجى المحاولة مرة أخرى.' };
        }
    } else {
        return desktopLogin('/api/reset-password', { newPassword, confirmPassword });
    }
};

/**
 * Fetches student academic years.
 */
export const fetchAcademicYears = async (force = false) => {
    if (isCapacitor) {
        try {
            return await umsService.getAcademicYears(force);
        } catch (error) {
            if (error?.code === 'PASSWORD_RESET_REQUIRED') {
                return {
                    success: false,
                    passwordResetRequired: true,
                    resetInfo: error.resetInfo || {},
                    error: error.message
                };
            }
            if (error?.code === 'INVALID_CREDENTIALS') {
                return {
                    success: false,
                    credentialsChanged: true,
                    username: error.username || '',
                    error: error.message
                };
            }
            if (error?.code === 'UMS_OFFLINE') {
                return {
                    success: false,
                    umsOffline: true,
                    umsOfflineReason: error.reason || 'unreachable',
                    error: error.message
                };
            }
            console.error('API Fetch Academic Years Error:', error);
            return { success: false, error: error.message || 'فشل في جلب الأعوام الأكاديمية.' };
        }
    } else {
        // Desktop binary (.exe/.elf) fallback
        const url = `/api/academic-years${force ? '?force=true' : ''}`;
        const response = await fetch(url, { headers: getBrowserHeaders() });
        return response.json();
    }
};

/**
 * Fetches year-work grades.
 */
export const fetchYearWorkGrades = async (yearId, force = false) => {
    if (isCapacitor) {
        try {
            const result = await umsService.getYearWorkGrades(yearId, force);
            return createFetchLikeResponse(200, true, result.data, null, result.updatedAt, extractResultMeta(result));
        } catch (error) {
            if (error?.code === 'PASSWORD_RESET_REQUIRED') {
                return createPasswordResetResponse(error);
            }
            if (error?.code === 'INVALID_CREDENTIALS') {
                return createCredentialsChangedResponse(error);
            }
            if (error?.code === 'UMS_OFFLINE') {
                return createUmsOfflineResponse(error);
            }
            console.error('API Fetch Year Work Grades Error:', error);
            const errMsg = error?.message || (typeof error === 'string' ? error : '') || 'فشل في جلب درجات أعمال السنة.';
            const isAuthError = errMsg.includes('credentials not found') || errMsg.includes('again');
            return createFetchLikeResponse(
                isAuthError ? 401 : 500,
                false,
                null,
                errMsg
            );
        }
    } else {
        // Desktop binary (.exe/.elf) fallback
        let url = `/api/grades/year-work${yearId ? `?yearId=${yearId}` : ''}`;
        if (force) {
            url += yearId ? '&force=true' : '?force=true';
        }
        return await fetch(url, { headers: getBrowserHeaders() });
    }
};

/**
 * Fetches GPA history.
 */
export const fetchGPA = async (force = false) => {
    if (isCapacitor) {
        try {
            const result = await umsService.getGPA(force);
            return createFetchLikeResponse(200, true, result.data, null, result.updatedAt, extractResultMeta(result));
        } catch (error) {
            if (error?.code === 'PASSWORD_RESET_REQUIRED') {
                return createPasswordResetResponse(error);
            }
            if (error?.code === 'INVALID_CREDENTIALS') {
                return createCredentialsChangedResponse(error);
            }
            if (error?.code === 'UMS_OFFLINE') {
                return createUmsOfflineResponse(error);
            }
            console.error('API Fetch GPA Error:', error);
            const errMsg = error?.message || (typeof error === 'string' ? error : '') || 'فشل في جلب السجل الأكاديمي.';
            const isAuthError = errMsg.includes('credentials not found') || errMsg.includes('again');
            return createFetchLikeResponse(
                isAuthError ? 401 : 500,
                false,
                null,
                errMsg
            );
        }
    } else {
        // Desktop binary (.exe/.elf) fallback
        const url = `/api/grades/gpa${force ? '?force=true' : ''}`;
        return await fetch(url, { headers: getBrowserHeaders() });
    }
};

/**
 * Fetches current semester courses.
 */
export const fetchCurrentCourses = async (force = false) => {
    if (isCapacitor) {
        try {
            const result = await umsService.getCurrentCourses(force);
            return createFetchLikeResponse(200, true, result.data, null, result.updatedAt, extractResultMeta(result));
        } catch (error) {
            if (error?.code === 'PASSWORD_RESET_REQUIRED') {
                return createPasswordResetResponse(error);
            }
            if (error?.code === 'INVALID_CREDENTIALS') {
                return createCredentialsChangedResponse(error);
            }
            if (error?.code === 'UMS_OFFLINE') {
                return createUmsOfflineResponse(error);
            }
            console.error('API Fetch Current Courses Error:', error);
            const errMsg = error?.message || (typeof error === 'string' ? error : '') || 'فشل في جلب المقررات الحالية.';
            const isAuthError = errMsg.includes('credentials not found') || errMsg.includes('again');
            return createFetchLikeResponse(
                isAuthError ? 401 : 500,
                false,
                null,
                errMsg
            );
        }
    } else {
        // Desktop binary (.exe/.elf) fallback
        const url = `/api/grades/current-courses${force ? '?force=true' : ''}`;
        return await fetch(url, { headers: getBrowserHeaders() });
    }
};

/**
 * Fetches my account info.
 */
export const fetchMyAccountInfo = async (force = false) => {
    if (isCapacitor) {
        try {
            const result = await umsService.getMyAccountInfo(force);
            return createFetchLikeResponse(200, true, result.data, null, result.updatedAt, extractResultMeta(result));
        } catch (error) {
            if (error?.code === 'PASSWORD_RESET_REQUIRED') {
                return createPasswordResetResponse(error);
            }
            if (error?.code === 'INVALID_CREDENTIALS') {
                return createCredentialsChangedResponse(error);
            }
            if (error?.code === 'UMS_OFFLINE') {
                return createUmsOfflineResponse(error);
            }
            console.error('API Fetch My Account Error:', error);
            const errMsg = error?.message || (typeof error === 'string' ? error : '') || 'فشل في جلب بيانات الحساب.';
            const isAuthError = errMsg.includes('credentials not found') || errMsg.includes('again');
            return createFetchLikeResponse(
                isAuthError ? 401 : 500,
                false,
                null,
                errMsg
            );
        }
    } else {
        const url = `/api/grades/my-account${force ? '?force=true' : ''}`;
        return await fetch(url, { headers: getBrowserHeaders() });
    }
};

/**
 * Fetches pending questionnaires list from /Questionnaires.
 */
export const fetchQuestionnaires = async () => {
    if (isCapacitor) {
        try {
            const result = await umsService.getQuestionnaires();
            return createFetchLikeResponse(200, true, result.data, null, result.updatedAt);
        } catch (error) {
            if (error?.code === 'PASSWORD_RESET_REQUIRED') {
                return createPasswordResetResponse(error);
            }
            if (error?.code === 'INVALID_CREDENTIALS') {
                return createCredentialsChangedResponse(error);
            }
            if (error?.code === 'UMS_OFFLINE') {
                return createUmsOfflineResponse(error);
            }
            console.error('API Fetch Questionnaires Error:', error);
            const errMsg = error?.message || 'فشل في جلب الاستبيانات.';
            const isAuthError = errMsg.includes('credentials not found') || errMsg.includes('again');
            return createFetchLikeResponse(isAuthError ? 401 : 500, false, null, errMsg);
        }
    } else {
        return await fetch('/api/questionnaires', { headers: getBrowserHeaders() });
    }
};

/**
 * Fetches a specific questionnaire form structure.
 */
export const fetchQuestionnaireForm = async (urlOrId) => {
    if (isCapacitor) {
        try {
            const result = await umsService.getQuestionnaireForm(urlOrId);
            return createFetchLikeResponse(200, true, result.data, null, result.updatedAt);
        } catch (error) {
            if (error?.code === 'PASSWORD_RESET_REQUIRED') {
                return createPasswordResetResponse(error);
            }
            if (error?.code === 'INVALID_CREDENTIALS') {
                return createCredentialsChangedResponse(error);
            }
            if (error?.code === 'UMS_OFFLINE') {
                return createUmsOfflineResponse(error);
            }
            console.error('API Fetch Questionnaire Form Error:', error);
            const errMsg = error?.message || 'فشل في جلب تفاصيل الاستبيان.';
            const isAuthError = errMsg.includes('credentials not found') || errMsg.includes('again');
            return createFetchLikeResponse(isAuthError ? 401 : 500, false, null, errMsg);
        }
    } else {
        const url = `/api/questionnaires/form?url=${encodeURIComponent(urlOrId)}`;
        return await fetch(url, { headers: getBrowserHeaders() });
    }
};

/**
 * Submits questionnaire answers.
 */
export const submitQuestionnaireAPI = async (payload) => {
    if (isCapacitor) {
        try {
            const result = await umsService.submitQuestionnaire(payload);
            return createFetchLikeResponse(200, result.success, result.data, result.error);
        } catch (error) {
            if (error?.code === 'PASSWORD_RESET_REQUIRED') {
                return createPasswordResetResponse(error);
            }
            if (error?.code === 'INVALID_CREDENTIALS') {
                return createCredentialsChangedResponse(error);
            }
            if (error?.code === 'UMS_OFFLINE') {
                return createUmsOfflineResponse(error);
            }
            console.error('API Submit Questionnaire Error:', error);
            const errMsg = error?.message || 'فشل في إرسال الاستبيان.';
            const isAuthError = errMsg.includes('credentials not found') || errMsg.includes('again');
            return createFetchLikeResponse(isAuthError ? 401 : 500, false, null, errMsg);
        }
    } else {
        return await fetch('/api/questionnaires/submit', {
            method: 'POST',
            headers: getBrowserHeaders(),
            body: JSON.stringify(payload)
        });
    }
};
