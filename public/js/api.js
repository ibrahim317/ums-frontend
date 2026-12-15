import { HttpClient } from './services/HttpClient.js';
import { StorageService } from './services/StorageService.js';
import { UmsParser } from './services/UmsParser.js';
import { UmsService } from './services/UmsService.js';
import { getToken } from './auth.js';

// --- Detect Environment ---
// True when running natively inside the Android web container (APK)
const isCapacitor = !!window.Capacitor?.Plugins?.CapacitorHttp;

// --- Instantiation & Dependency Injection (for Capacitor Mode) ---
const httpClient = new HttpClient();
const storageService = new StorageService();
const umsParser = new UmsParser();
const getCulture = () => localStorage.getItem('ums_culture') || 'ar';
const umsService = new UmsService(httpClient, storageService, umsParser, getCulture);

// --- Helpers for Browser Fallback ---
const getBrowserHeaders = () => ({
    'Authorization': `Bearer ${getToken()}`,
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

/**
 * Authenticates user credentials.
 */
export const loginAPI = async (username, password) => {
    if (isCapacitor) {
        try {
            return await umsService.login(username, password);
        } catch (error) {
            console.error('API Login Error:', error);
            return { success: false, error: 'اسم المستخدم أو كلمة المرور غير صحيحة، أو نظام UMS غير متاح.' };
        }
    } else {
        // Desktop binary (.exe/.elf) fallback
        const response = await fetch('/api/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password })
        });
        return response.json();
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
            console.error('API Reset Password Error:', error);
            return { success: false, error: error?.message || 'تعذر تغيير كلمة المرور. يرجى المحاولة مرة أخرى.' };
        }
    } else {
        const headers = { 'Content-Type': 'application/json' };
        const token = getToken();
        if (token) {
            headers['Authorization'] = `Bearer ${token}`;
        }
        const response = await fetch('/api/reset-password', {
            method: 'POST',
            headers,
            body: JSON.stringify({ resetSessionId, newPassword, confirmPassword })
        });
        return response.json();
    }
};

/**
 * Fetches student academic years.
 */
export const fetchAcademicYears = async () => {
    if (isCapacitor) {
        try {
            return await umsService.getAcademicYears();
        } catch (error) {
            if (error?.code === 'PASSWORD_RESET_REQUIRED') {
                return {
                    success: false,
                    passwordResetRequired: true,
                    resetInfo: error.resetInfo || {},
                    error: error.message
                };
            }
            console.error('API Fetch Academic Years Error:', error);
            return { success: false, error: error.message || 'فشل في جلب الأعوام الأكاديمية.' };
        }
    } else {
        // Desktop binary (.exe/.elf) fallback
        const response = await fetch('/api/academic-years', { headers: getBrowserHeaders() });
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
            return createFetchLikeResponse(
                200,
                true,
                result.data,
                null,
                result.updatedAt,
                result.passwordResetRequired
                    ? { passwordResetRequired: true, resetInfo: result.resetInfo || {} }
                    : {}
            );
        } catch (error) {
            if (error?.code === 'PASSWORD_RESET_REQUIRED') {
                return createPasswordResetResponse(error);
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
            return createFetchLikeResponse(
                200,
                true,
                result.data,
                null,
                result.updatedAt,
                result.passwordResetRequired
                    ? { passwordResetRequired: true, resetInfo: result.resetInfo || {} }
                    : {}
            );
        } catch (error) {
            if (error?.code === 'PASSWORD_RESET_REQUIRED') {
                return createPasswordResetResponse(error);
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
            return createFetchLikeResponse(200, true, result.data, null, result.updatedAt);
        } catch (error) {
            if (error?.code === 'PASSWORD_RESET_REQUIRED') {
                return createPasswordResetResponse(error);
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
            return createFetchLikeResponse(200, true, result.data, null, result.updatedAt);
        } catch (error) {
            if (error?.code === 'PASSWORD_RESET_REQUIRED') {
                return createPasswordResetResponse(error);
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
