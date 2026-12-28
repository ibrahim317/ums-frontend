import { loginAPI, checkUmsStatus, endSession } from '../api.js';
import { SAVED_LOGIN, isAndroid, vault } from '../services/CredentialService.js';
import {
    setToken,
    removeToken,
    hasSession,
    saveAccount,
    isPendingUmsVerification,
    getPendingUmsVerification
} from '../auth.js';
import { appState } from '../services/AppState.js';
import { Dialog } from '../utils/Dialog.js';

/**
 * AuthController - Handles authorization state transitions, views (login vs dashboard),
 * handles credentials validation, and manages session logouts.
 */
export class AuthController {
    constructor(savedAccountsController, onAuthSuccess, onLogout, passwordResetController = null) {
        this.savedAccountsController = savedAccountsController;
        if (savedAccountsController) {
            savedAccountsController.onSavedLogin = username => this.login(null, username);
        }
        this.onAuthSuccess = onAuthSuccess;
        this.onLogout = onLogout;
        this.passwordResetController = passwordResetController;

        this.loginView = document.getElementById('login-view');
        this.dashboardView = document.getElementById('dashboard-view');
        this.topNavbar = document.getElementById('top-navbar');

        this.loginForm = document.getElementById('login-form');
        this.loginBtn = document.getElementById('login-btn');
        this.btnText = this.loginBtn?.querySelector('.btn-text');
        this.btnLoader = this.loginBtn?.querySelector('.btn-loader');
        this.loginError = document.getElementById('login-error');
        this.loginOfflineNotice = document.getElementById('login-ums-offline-notice');
        this.loginOfflineNoticeTitle = document.getElementById('login-ums-offline-notice-title');
        this.loginOfflineNoticeDesc = document.getElementById('login-ums-offline-notice-desc');

        this.logoutBtn = document.getElementById('logout-btn');
        this.settingsLogoutBtn = document.getElementById('settings-logout-btn');
    }

    async _probeUmsForLoginNotice() {
        if (!this.loginOfflineNotice) return;
        try {
            const status = await checkUmsStatus(false);
            // Ignore result if user already navigated into dashboard
            if (!this.loginView || this.loginView.classList.contains('hidden')) return;
            if (status && status.online === false) {
                const isDeviceOffline = status.reason === 'device_offline';
                if (this.loginOfflineNoticeTitle) {
                    this.loginOfflineNoticeTitle.textContent = isDeviceOffline
                        ? 'لا يوجد اتصال بالإنترنت حالياً'
                        : 'نظام UMS الرسمي متوقف حالياً';
                }
                if (this.loginOfflineNoticeDesc) {
                    this.loginOfflineNoticeDesc.textContent = status.reason === 'local_server_error'
                        ? 'تعذّر الاتصال بالخادم المحلي. تأكد من تشغيل التطبيق ثم أعد المحاولة.'
                        : isAndroid()
                            ? 'يمكنك فتح الجدول والإعدادات الآن. سنحفظ بيانات الدخول مشفّرة على جهازك ونتحقق منها تلقائياً عند عودة الاتصال بنظام UMS. يتطلب تحميل جدول جديد اتصالاً بالإنترنت.'
                            : 'أدخل بياناتك لفتح الجدول والإعدادات الآن. سنحتفظ بكلمة المرور مشفّرة في الذاكرة لمدة تصل إلى ٣٠ دقيقة ونتحقق منها تلقائياً عند عودة UMS. يتطلب تحميل جدول جديد اتصالاً بالإنترنت.';
                }
                this.loginOfflineNotice.classList.remove('hidden');
            } else {
                this.loginOfflineNotice.classList.add('hidden');
            }
        } catch (e) {
            // Non-blocking UI hint; ignore probe errors
        }
    }

    /**
     * Registers submit and click listeners for auth controls.
     */
    init() {
        if (this.loginForm) {
            this.loginForm.addEventListener('submit', (e) => this.login(e));
        }
        if (this.logoutBtn) {
            this.logoutBtn.addEventListener('click', () => this.requestLogout());
        }
        if (this.settingsLogoutBtn) {
            this.settingsLogoutBtn.addEventListener('click', () => this.requestLogout());
        }

        // Toggle password visibility
        const togglePasswordBtn = document.getElementById('toggle-password-btn');
        const passwordInput = document.getElementById('password');
        if (togglePasswordBtn && passwordInput) {
            togglePasswordBtn.addEventListener('click', () => {
                const type = passwordInput.getAttribute('type') === 'password' ? 'text' : 'password';
                passwordInput.setAttribute('type', type);

                const eyeIcon = document.getElementById('eye-icon');
                const eyeOffIcon = document.getElementById('eye-off-icon');
                if (eyeIcon && eyeOffIcon) {
                    if (type === 'password') {
                        eyeIcon.classList.remove('hidden');
                        eyeOffIcon.classList.add('hidden');
                    } else {
                        eyeIcon.classList.add('hidden');
                        eyeOffIcon.classList.remove('hidden');
                    }
                }
            });
        }
    }

    /**
     * Checks initial page authorization credentials status.
     */
    checkAuthStatus() {
        if (hasSession()) {
            this.showDashboard();
            if (this.onAuthSuccess) this.onAuthSuccess();
        } else {
            this.showLogin();
        }
    }

    /**
     * Performs async authentication API validation.
     */
    async login(e, savedUsername = null) {
        e?.preventDefault();
        if (this.loginBtn?.disabled) return;

        const usernameInput = document.getElementById('username');
        const passwordInput = document.getElementById('password');
        if (!usernameInput || !passwordInput) return;

        const username = usernameInput.value.trim();
        const password = savedUsername === username ? SAVED_LOGIN : passwordInput.value;

        if (!username || !password) {
            this.showLoginError('يرجى إدخال اسم المستخدم وكلمة المرور.', false);
            return;
        }

        if (this.btnText) this.btnText.classList.add('hidden');
        if (this.btnLoader) this.btnLoader.classList.remove('hidden');
        if (this.loginBtn) this.loginBtn.disabled = true;
        if (this.loginError) this.loginError.classList.add('hidden');

        try {
            const data = await loginAPI(username, password, { allowOffline: true });

            if (data.success) {
                const resolvedUsername = data.username || username;
                setToken(data.token);
                passwordInput.value = '';
                if (!data.pendingVerification) saveAccount(resolvedUsername);
                this.showDashboard();
                if (this.onAuthSuccess) {
                    this.onAuthSuccess({
                        offlineLogin: Boolean(data.offlineLogin),
                        pendingVerification: Boolean(data.pendingVerification),
                        umsOfflineReason: data.umsOfflineReason || null
                    });
                }
            } else if (data.passwordResetRequired && this.passwordResetController) {
                this.passwordResetController.open({
                    resetSessionId: data.resetSessionId || null,
                    resetInfo: data.resetInfo || {},
                    username,
                    currentPassword: typeof password === 'string' ? password : null,
                    mode: 'login',
                    onSuccess: ({ token, username: resolvedUser }) => {
                        if (token) setToken(token);
                        const finalUser = resolvedUser || username;
                        if (finalUser) {
                            saveAccount(finalUser);
                            passwordInput.value = '';
                        }
                        if (this.savedAccountsController) this.savedAccountsController.render();
                        this.showDashboard();
                        if (this.onAuthSuccess) this.onAuthSuccess();
                    }
                });
            } else if (data.umsOffline) {
                const offlineMsg = data.umsOfflineReason === 'device_offline'
                    ? 'لا يوجد اتصال بالإنترنت حالياً. تحقق من الشبكة ثم أعد المحاولة.'
                    : 'نظام UMS الرسمي (ums.asu.edu.eg) متوقف حالياً ولا يستجيب — لم يتم رفض بياناتك، يرجى المحاولة لاحقاً عند عودة الموقع للعمل.';
                this.showLoginError(offlineMsg, true);
            } else {
                this.showLoginError(data.error, false);
            }
        } catch (err) {
            this.showLoginError('تعذر الاتصال بالخادم. الرجاء المحاولة لاحقاً.', false);
        } finally {
            passwordInput.value = '';
            if (this.btnText) this.btnText.classList.remove('hidden');
            if (this.btnLoader) this.btnLoader.classList.add('hidden');
            if (this.loginBtn) this.loginBtn.disabled = false;
        }
    }

    /**
     * Clears all session keys, local state maps, and returns to login card.
     */
    performLogout() {
        const provisional = isPendingUmsVerification() && getPendingUmsVerification();
        endSession();
        removeToken();
        if (isAndroid() && provisional?.username && !provisional.saved) {
            vault().forget({ username: provisional.username }).catch(() => {
                alert('تعذر حذف بيانات الدخول المؤقتة من الجهاز.');
            });
        }
        this.showLogin();

        // Clear application global cache memory
        appState.clearAll();
        if (this.onLogout) this.onLogout();
    }

    /**
     * Asks confirmation modal before executing clear session logout.
     */
    requestLogout() {
        Dialog.showConfirm(
            'تسجيل الخروج',
            isAndroid() && !isPendingUmsVerification()
                ? 'تبقى الدرجات على هذا الجهاز ويمكن فتحها من الحساب المحفوظ دون كلمة مرور. إذا كان الجهاز مشتركاً، احذف الحساب من شاشة الدخول بعد الخروج. هل تريد المتابعة؟'
                : 'هل أنت متأكد من رغبتك في تسجيل الخروج؟',
            'خروج',
            'إلغاء',
            () => this.performLogout()
        );
    }

    /**
     * Displays login view card.
     */
    showLogin() {
        if (this.loginView) this.loginView.classList.remove('hidden');
        if (this.dashboardView) this.dashboardView.classList.add('hidden');
        if (this.topNavbar) this.topNavbar.classList.add('hidden');
        if (this.loginOfflineNotice) this.loginOfflineNotice.classList.add('hidden');
        if (this.savedAccountsController) this.savedAccountsController.render();
        this._probeUmsForLoginNotice();
    }

    /**
     * Displays main dashboard content view.
     */
    showDashboard() {
        if (this.loginView) this.loginView.classList.add('hidden');
        if (this.loginOfflineNotice) this.loginOfflineNotice.classList.add('hidden');
        if (this.dashboardView) this.dashboardView.classList.remove('hidden');
        if (this.topNavbar) this.topNavbar.classList.remove('hidden');
    }

    /**
     * Displays validation/API auth error message.
     */
    showLoginError(msg, isUmsOffline = false) {
        if (this.loginError) {
            this.loginError.textContent = msg;
            this.loginError.classList.toggle('ums-offline-error', Boolean(isUmsOffline));
            this.loginError.classList.remove('hidden');
        }
    }
}
