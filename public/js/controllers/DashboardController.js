import { loginAPI, checkUmsStatus, fetchAcademicYears, fetchYearWorkGrades, fetchGPA, fetchCurrentCourses, fetchMyAccountInfo } from '../api.js';
import { SAVED_LOGIN } from '../services/CredentialService.js';
import {
    setToken,
    saveAccount,
    removeAccount,
    getSavedAccounts,
    hasSession,
    isPendingUmsVerification,
    getPendingUmsVerification,
    requireCredentialCorrection
} from '../auth.js';
import { appState } from '../services/AppState.js';
import { renderYearWorkGrades, renderSummerBreak } from '../components/YearWorkRenderer.js';
import { renderGPA } from '../components/GPARenderer.js';
import { renderPredictor } from '../components/PredictorRenderer.js';
import { renderQuestionnaireBlock, renderPaymentBlock, renderPasswordResetBlock, renderCredentialsChangedBlock, clearBlockBanner } from '../components/QuestionnaireRenderer.js';
import { TextNormalizer } from '../utils/TextNormalizer.js';

/**
 * DashboardController - Orchestrates academic year selections, tab views,
 * background data prefetching, cache timing sync, and main panels rendering.
 */
export class DashboardController {
    constructor(searchService, updaterService, logoutCallback, searchController, passwordResetController = null, updateCredentialsController = null) {
        this.searchService = searchService;
        this.updaterService = updaterService;
        this.logoutCallback = logoutCallback;
        this.searchController = searchController;
        this.passwordResetController = passwordResetController;
        this.updateCredentialsController = updateCredentialsController;

        this.loader = document.getElementById('loader');
        this.errorContainer = document.getElementById('error-container');
        this.errorMessage = document.getElementById('error-message');
        this.retryBtn = document.getElementById('retry-btn');

        this.umsOfflineBanner = document.getElementById('ums-offline-banner');
        this.umsOfflineBannerTitle = document.getElementById('ums-offline-banner-title');
        this.umsOfflineBannerDesc = document.getElementById('ums-offline-banner-desc');
        this.umsOfflineBannerTime = document.getElementById('ums-offline-banner-time');
        this.umsOfflineRecheckBtn = document.getElementById('ums-offline-recheck-btn');
        this.umsOfflineRecheckLabel = document.getElementById('ums-offline-recheck-label');
        this.navUmsOfflinePill = document.getElementById('nav-ums-offline-pill');
        this.navUmsOfflinePillText = document.getElementById('nav-ums-offline-pill-text');

        this.yearSelect = document.getElementById('year-select');

        this.yearWorkTab = document.getElementById('year-work-tab');
        this.gpaTab = document.getElementById('gpa-tab');
        this.predictorTab = document.getElementById('predictor-tab');
        this.analyticsTab = document.getElementById('analytics-tab');
        this.scheduleTab = document.getElementById('schedule-tab');
        this.settingsTab = document.getElementById('settings-tab');
        this.releaseNotesTab = document.getElementById('release-notes-tab');
        this.gradesSubtabs = document.getElementById('grades-subtabs');
        this.insightsSubtabs = document.getElementById('insights-subtabs');
        this.appWebVersionSpan = document.getElementById('app-web-version');
        this.pageTitle = document.getElementById('page-title');

        this.gradesHubBtn = document.getElementById('grades-hub-btn');
        this.insightsHubBtn = document.getElementById('insights-hub-btn');
        this.scheduleTabBtn = document.querySelector('[data-target="schedule-tab"]');
        this.settingsTabBtn = document.querySelector('.sidebar-link[data-target="settings-tab"]');

        this.activeTabId = 'year-work-tab';
        this.lastGradesSubtab = 'year-work-tab';
        this.lastInsightsSubtab = 'analytics-tab';
        this.scheduleController = null;

        this.fetchedVersion = null;
        this.yearWorkSummerBreak = false;
        this.yearWorkFetchPromises = new Map();
        this.pendingPasswordReset = null;
        this.passwordResetPrompted = false;
        this.pendingCredentialsChanged = null;
        this.credentialsChangedPrompted = false;
        this.toastTimer = null;

        this.umsOffline = false;
        this.umsOfflineReason = null;
        this.umsOfflineCheckedAt = null;
        this.isRecheckingUms = false;
        this.umsRecoveryTimer = null;
        this.lastSilentRecoveryCheckAt = 0;
        this.isAutoRecovering = false;
    }

    startUmsRecoveryWatcher() {
        if (this.umsRecoveryTimer || !hasSession()) return;
        // Gently probe every 30s while app is visible and UMS is offline
        this.umsRecoveryTimer = setInterval(() => {
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
            if (!this.umsOffline || !hasSession()) {
                this.stopUmsRecoveryWatcher();
                return;
            }
            this._checkUmsRecoverySilently();
        }, 30000);
    }

    stopUmsRecoveryWatcher() {
        if (this.umsRecoveryTimer) {
            clearInterval(this.umsRecoveryTimer);
            this.umsRecoveryTimer = null;
        }
    }

    async _checkUmsRecoverySilently() {
        if (!this.umsOffline || this.isRecheckingUms || this.isAutoRecovering || !hasSession()) return;
        if (this.pendingCredentialsChanged || this.pendingPasswordReset) return;
        const now = Date.now();
        if (now - this.lastSilentRecoveryCheckAt < 15000) return;
        this.lastSilentRecoveryCheckAt = now;

        try {
            const status = await checkUmsStatus(true);
            if (!hasSession()) return;
            if (status && status.online) {
                await this._handleUmsCameBackOnline(status, { silentTrigger: true });
            } else if (status) {
                this.umsOfflineReason = status.reason || this.umsOfflineReason || 'unreachable';
                this.umsOfflineCheckedAt = status.checkedAt || new Date().toISOString();
                this.syncUmsOfflineUI();
            }
        } catch (e) {
            // Silent background check; ignore transient errors
        }
    }

    /**
     * Triggered when UMS transitions from offline -> online (either via background watcher or manual recheck).
     * Automatically signs in with stored credentials and loads/updates data without disrupting Schedule/Settings.
     */
    async _handleUmsCameBackOnline(status, { silentTrigger = false } = {}) {
        if (this.isAutoRecovering || !hasSession()) return;
        this.isAutoRecovering = true;

        try {
            const wasPendingVerification = isPendingUmsVerification();
            if (wasPendingVerification) {
                // Reachability and academic cache hits are never proof of authentication.
                const pending = getPendingUmsVerification();
                if (!pending?.username) return;
                if (this.pendingPasswordReset) return this.openPasswordResetModal();
                if (pending.needsCorrection) return this.handleCredentialsChanged(pending, true);
                const result = await loginAPI(pending.username, SAVED_LOGIN, { allowOffline: false });
                if (!hasSession()) return;
                if (!result.success) {
                    if (result.passwordResetRequired) {
                        this.handlePasswordResetRequired(result);
                    } else if (result.credentialsChanged) {
                        requireCredentialCorrection();
                        this.handleCredentialsChanged(pending);
                    } else {
                        this.setUmsOfflineState(true, result.umsOfflineReason || 'unreachable');
                    }
                    return;
                }
                saveAccount(pending.username);
            }
            this.setUmsOfflineState(false);

            this.showToast(
                wasPendingVerification
                    ? 'تم التحقق من حساب UMS. جاري مزامنة البيانات...'
                    : (status?.slow
                        ? 'عاد نظام UMS للعمل (الاستجابة بطيئة) — جاري تحديث البيانات...'
                        : 'عاد نظام UMS للعمل! جاري تحديث البيانات...'),
                'success',
                3800
            );

            const isOnUmsTab = this._isUmsDependentTab(this.activeTabId);
            const hasAnyCachedData = Boolean(
                appState.cachedGPAData ||
                appState.currentYearWorkGrades ||
                appState.cachedYearWorkData.size > 0
            );

            // If user is on a UMS tab with no data yet, re-run full dashboard init cleanly
            if (!hasAnyCachedData && isOnUmsTab) {
                await this.initializeDashboard();
                return;
            }

            // Otherwise sync in background (or in-place for active UMS tab) without yanking user off Schedule/Settings!
            const selectedYear = this.yearSelect ? this.yearSelect.value : '';
            await this.loadAcademicYears(true).catch(() => {});

            await Promise.allSettled([
                this.loadYearWorkGrades(selectedYear, true),
                this.loadGPA(true),
                (async () => {
                    const res = await fetchCurrentCourses(true);
                    const data = await res.json();
                    if (data.success && !data.fallback && !data.umsOffline) {
                        appState.cachedCurrentCourses = data.data;
                        appState.currentCoursesCacheTime = data.updatedAt;
                    } else if (data.passwordResetRequired) {
                        this.handlePasswordResetRequired(data);
                    } else if (data.credentialsChanged) {
                        this.handleCredentialsChanged(data);
                    }
                })()
            ]);

            if (this.activeTabId === 'predictor-tab') {
                await this.loadPredictorData(true).catch(() => {});
            } else if (this.activeTabId === 'analytics-tab') {
                await this.loadAnalyticsData(true).catch(() => {});
            }

            const resolvedCurrentYear = this.resolveYearLabel('');
            if (resolvedCurrentYear) {
                appState.currentYearWorkLabel = resolvedCurrentYear;
                if (Array.isArray(appState.currentYearWorkGrades?.terms) && appState.currentYearWorkGrades.terms.length > 0) {
                    this.searchService.addYearWorkData(resolvedCurrentYear, appState.currentYearWorkGrades);
                    appState.attemptedYearWorkYears.add(resolvedCurrentYear);
                }
            }

            this.checkAndUnlockSearch();

            if (!this.umsOffline && !this.pendingCredentialsChanged && !this.pendingPasswordReset) {
                if (appState.cachedAcademicYears) {
                    this.backgroundPrefetchRemainingYears();
                }
            }
        } finally {
            this.isAutoRecovering = false;
            this.syncUmsOfflineUI();
        }
    }

    _isUmsDependentTab(tabId) {
        return ['year-work-tab', 'gpa-tab', 'predictor-tab', 'analytics-tab'].includes(tabId);
    }

    _getContainerIdForTab(tabId) {
        switch (tabId) {
            case 'year-work-tab': return 'grades-container';
            case 'gpa-tab': return 'gpa-container';
            case 'predictor-tab': return 'predictor-container';
            case 'analytics-tab': return 'analytics-container';
            default: return null;
        }
    }

    _tabHasRenderedEmptyOfflineCard(tabId) {
        const containerId = this._getContainerIdForTab(tabId);
        if (!containerId) return false;
        const container = document.getElementById(containerId);
        return Boolean(container && container.querySelector('.ums-offline-empty-card'));
    }

    _formatOfflineCheckTime(isoStr) {
        if (!isoStr) return '';
        const date = new Date(isoStr);
        if (isNaN(date.getTime())) return '';
        return `آخر فحص: ${date.toLocaleTimeString('ar-EG', { hour: 'numeric', minute: 'numeric', hour12: true })}`;
    }

    setUmsOfflineState(isOffline, reason = 'unreachable', checkedAt = null) {
        this.umsOffline = Boolean(isOffline);
        if (this.umsOffline) {
            this.umsOfflineReason = reason || this.umsOfflineReason || 'unreachable';
            this.umsOfflineCheckedAt = checkedAt || new Date().toISOString();
            this.startUmsRecoveryWatcher();
        } else {
            this.umsOfflineReason = null;
            this.umsOfflineCheckedAt = null;
            this.stopUmsRecoveryWatcher();
        }
        this.syncUmsOfflineUI();
    }

    syncUmsOfflineUI() {
        const isDeviceOffline = this.umsOfflineReason === 'device_offline';
        const pendingVerify = isPendingUmsVerification();
        const correction = pendingVerify && (this.pendingCredentialsChanged || this.pendingPasswordReset);
        document.getElementById('search-nav-btn')?.classList.toggle('hidden', pendingVerify);

        if (this.navUmsOfflinePill) {
            this.navUmsOfflinePill.classList.toggle('hidden', !this.umsOffline);
            if (this.navUmsOfflinePillText) {
                this.navUmsOfflinePillText.textContent = correction ? 'مراجعة الحساب' :
                    pendingVerify ? 'بانتظار التحقق' : isDeviceOffline ? 'لا يوجد إنترنت' : 'UMS متوقف';
            }
            this.navUmsOfflinePill.title = correction ? 'اضغط لمراجعة بيانات الدخول' : isDeviceOffline
                ? 'لا يوجد اتصال بالإنترنت — اضغط لإعادة الفحص'
                : 'نظام UMS الرسمي متوقف حالياً — اضغط لإعادة الفحص';
        }

        if (!this.umsOfflineBanner) return;

        const shouldShowBanner = Boolean(
            this.umsOffline &&
            !this.isInitialLoading &&
            this._isUmsDependentTab(this.activeTabId) &&
            !this._tabHasRenderedEmptyOfflineCard(this.activeTabId)
        );

        this.umsOfflineBanner.classList.toggle('hidden', !shouldShowBanner);

        if (shouldShowBanner) {
            if (this.umsOfflineBannerTitle) {
                this.umsOfflineBannerTitle.textContent = isDeviceOffline
                    ? 'لا يوجد اتصال بالإنترنت حالياً'
                    : (pendingVerify
                        ? 'وضع الدخول غير المتصل — نظام UMS متوقف حالياً'
                        : 'نظام UMS الرسمي متوقف حالياً (Offline)');
            }
            if (this.umsOfflineBannerDesc) {
                this.umsOfflineBannerDesc.textContent = isDeviceOffline
                    ? 'جهازك غير متصل بالإنترنت. يتم عرض آخر بيانات محفوظة على جهازك لحين عودة الاتصال.'
                    : (pendingVerify
                        ? 'تم حفظ بيانات دخولك بنجاح. يتم عرض البيانات المحفوظة حالياً، وسيتم تسجيل دخولك ومزامنة درجاتك تلقائياً فور عودة UMS للعمل.'
                        : 'تعذر الاتصال بخوادم جامعة عين شمس (ums.asu.edu.eg). يتم عرض آخر بيانات محفوظة على جهازك تلقائياً دون انتظار الموقع.');
            }
            if (this.umsOfflineBannerTime) {
                this.umsOfflineBannerTime.textContent = this._formatOfflineCheckTime(this.umsOfflineCheckedAt);
            }
        }
    }

    renderUmsOfflineEmptyState(containerId, reason = null) {
        const container = document.getElementById(containerId);
        if (!container) return;

        const effectiveReason = reason || this.umsOfflineReason || 'unreachable';
        const isDeviceOffline = effectiveReason === 'device_offline';
        const pendingVerify = isPendingUmsVerification();
        const hasCachedGPA = Boolean(appState.cachedGPAData && Array.isArray(appState.cachedGPAData.years) && appState.cachedGPAData.years.length > 0);
        const showGpaShortcut = containerId === 'grades-container' && hasCachedGPA;

        const badgeText = isDeviceOffline
            ? 'لا يوجد اتصال بالإنترنت'
            : (pendingVerify ? 'بانتظار عودة نظام UMS' : 'UMS غير متصل (Offline)');
        const titleText = isDeviceOffline
            ? 'لا يوجد اتصال بالإنترنت حالياً'
            : 'نظام UMS الرسمي متوقف حالياً';
        const bodyText = isDeviceOffline
            ? 'جهازك غير متصل بالإنترنت ولا توجد بيانات محفوظة مسبقاً لهذا القسم. تحقق من الشبكة ثم أعد المحاولة.'
            : (pendingVerify
                ? 'تم حفظ بيانات تسجيل دخولك بنجاح. موقع UMS الرسمي (ums.asu.edu.eg) متوقف حالياً، وسيتم تسجيل دخولك وعرض درجاتك تلقائياً فور عودته للعمل — يمكنك استخدام الجدول والمواعيد وباقي المميزات الآن.'
                : 'خوادم موقع UMS الرسمي (ums.asu.edu.eg) لا تستجيب حالياً ولا توجد بيانات محفوظة مسبقاً لهذا القسم. تم إيقاف الانتظار تلقائياً — يمكنك إعادة الفحص لاحقاً أو تصفح الأقسام المحفوظة والجدول.');

        container.innerHTML = `
            <div class="ums-offline-empty-card" role="status" aria-live="polite">
                <div class="ums-offline-empty-icon" aria-hidden="true">
                    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <line x1="1" y1="1" x2="23" y2="23"></line>
                        <path d="M16.72 11.06A10.94 10.94 0 0 1 19 12.55"></path>
                        <path d="M5 12.55a10.94 10.94 0 0 1 5.17-2.39"></path>
                        <path d="M10.71 5.05A16 16 0 0 1 22.58 9"></path>
                        <path d="M1.42 9a15.91 15.91 0 0 1 4.7-2.88"></path>
                        <path d="M8.53 16.11a6 6 0 0 1 6.95 0"></path>
                        <line x1="12" y1="20" x2="12.01" y2="20"></line>
                    </svg>
                </div>
                <div class="ums-offline-empty-badge">
                    <span class="ums-offline-dot"></span>
                    <span>${badgeText}</span>
                </div>
                <h3>${titleText}</h3>
                <p>${bodyText}</p>
                <div class="ums-offline-empty-actions">
                    <button type="button" class="primary-btn ums-offline-card-retry-btn">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <polyline points="23 4 23 10 17 10"></polyline>
                            <polyline points="1 20 1 14 7 14"></polyline>
                            <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>
                        </svg>
                        <span>إعادة فحص الاتصال</span>
                    </button>
                    ${showGpaShortcut ? `
                        <button type="button" class="secondary-btn ums-offline-card-gpa-btn">
                            عرض السجل الأكاديمي المحفوظ (GPA)
                        </button>
                    ` : ''}
                    <button type="button" class="secondary-btn ums-offline-card-schedule-btn">
                        فتح الجدول والمواعيد
                    </button>
                </div>
            </div>
        `;

        const retryBtn = container.querySelector('.ums-offline-card-retry-btn');
        if (retryBtn) {
            retryBtn.addEventListener('click', () => this.recheckUmsStatus());
        }
        const gpaBtn = container.querySelector('.ums-offline-card-gpa-btn');
        if (gpaBtn) {
            gpaBtn.addEventListener('click', () => this.switchTab('gpa-tab'));
        }
        const scheduleBtn = container.querySelector('.ums-offline-card-schedule-btn');
        if (scheduleBtn) {
            scheduleBtn.addEventListener('click', () => this.switchTab('schedule-tab'));
        }

        this.syncUmsOfflineUI();
    }

    async recheckUmsStatus() {
        if (isPendingUmsVerification() && this.pendingPasswordReset) return this.openPasswordResetModal();
        if (isPendingUmsVerification() && this.pendingCredentialsChanged) return this.openUpdateCredentialsModal();
        if (this.isRecheckingUms) return;
        this.isRecheckingUms = true;

        const cardRetryBtns = Array.from(document.querySelectorAll('.ums-offline-card-retry-btn'));
        if (this.umsOfflineRecheckBtn) {
            this.umsOfflineRecheckBtn.disabled = true;
            this.umsOfflineRecheckBtn.classList.add('spinning');
        }
        if (this.umsOfflineRecheckLabel) {
            this.umsOfflineRecheckLabel.textContent = 'جاري الفحص...';
        }
        if (this.navUmsOfflinePill) {
            this.navUmsOfflinePill.disabled = true;
        }
        cardRetryBtns.forEach((btn) => {
            btn.disabled = true;
            const span = btn.querySelector('span');
            if (span) span.textContent = 'جاري الفحص...';
        });

        try {
            const status = await checkUmsStatus(true);
            if (!status || !status.online) {
                const reason = status?.reason || 'unreachable';
                this.setUmsOfflineState(true, reason, status?.checkedAt);
                this.showToast(
                    reason === 'device_offline'
                        ? 'لا يزال جهازك غير متصل بالإنترنت'
                        : 'نظام UMS الرسمي لا يزال متوقفاً حالياً',
                    'warning',
                    3500
                );
                return;
            }

            // UMS is back online!
            await this._handleUmsCameBackOnline(status, { silentTrigger: false });
        } catch (err) {
            console.warn('Recheck UMS status failed:', err);
            this.showToast('تعذر التحقق من حالة نظام UMS حالياً', 'warning');
        } finally {
            this.isRecheckingUms = false;
            if (this.umsOfflineRecheckBtn) {
                this.umsOfflineRecheckBtn.disabled = false;
                this.umsOfflineRecheckBtn.classList.remove('spinning');
            }
            if (this.umsOfflineRecheckLabel) {
                this.umsOfflineRecheckLabel.textContent = 'إعادة الفحص';
            }
            if (this.navUmsOfflinePill) {
                this.navUmsOfflinePill.disabled = false;
            }
            cardRetryBtns.forEach((btn) => {
                btn.disabled = false;
                const span = btn.querySelector('span');
                if (span) span.textContent = 'إعادة فحص الاتصال';
            });
            this.syncUmsOfflineUI();
        }
    }

    /**
     * Strips transient block/status flags from a payload so content diffs compare pure academic data.
     */
    _stripTransientFlags(payload) {
        if (!payload || typeof payload !== 'object') return payload;
        if (Array.isArray(payload)) return payload;
        const {
            blockedByQuestionnaires,
            blockedByPayment,
            questionnaires,
            paymentUrl,
            passwordResetRequired,
            resetInfo,
            resetSessionId,
            credentialsChanged,
            username,
            fallback,
            cached,
            changed,
            ...core
        } = payload;
        return core;
    }

    _isSameContent(a, b) {
        if (!a || !b) return false;
        try {
            return JSON.stringify(this._stripTransientFlags(a)) === JSON.stringify(this._stripTransientFlags(b));
        } catch (e) {
            return false;
        }
    }

    showToast(message, variant = 'info', durationMs = 3000) {
        const toast = document.getElementById('dashboard-toast');
        if (!toast || !message) return;
        toast.textContent = message;
        toast.classList.remove('hidden', 'toast-warning', 'toast-success');
        if (variant === 'warning') toast.classList.add('toast-warning');
        if (variant === 'success') toast.classList.add('toast-success');
        if (this.toastTimer) clearTimeout(this.toastTimer);
        this.toastTimer = setTimeout(() => {
            toast.classList.add('hidden');
        }, durationMs);
    }

    _resolveCurrentUsername(fallbackUsername = '') {
        if (fallbackUsername) return fallbackUsername;
        try {
            const rawCreds = localStorage.getItem('ums_credentials');
            if (rawCreds) {
                const parsed = JSON.parse(rawCreds);
                if (parsed?.username) return parsed.username;
            }
        } catch (e) {}
        const saved = getSavedAccounts();
        if (saved.length > 0) return saved[saved.length - 1].username || '';
        return '';
    }

    handleCredentialsChanged(payload = {}, forceOpen = false) {
        const username = this._resolveCurrentUsername(payload.username || payload.data?.username || '');
        const wasPendingVerification = isPendingUmsVerification();
        this.pendingCredentialsChanged = { username, wasPendingVerification };

        if (!this.updateCredentialsController) return;
        if (!forceOpen && (this.credentialsChangedPrompted || this.updateCredentialsController.isOpen)) {
            return;
        }

        this.credentialsChangedPrompted = true;
        this.updateCredentialsController.open({
            username,
            allowUsernameEdit: wasPendingVerification,
            title: wasPendingVerification ? 'مراجعة بيانات الدخول في UMS' : null,
            subtitle: wasPendingVerification
                ? 'تعذر تسجيل الدخول في نظام <strong>UMS</strong> بالبيانات التي أدخلتها أثناء توقف الموقع. يرجى مراجعة اسم المستخدم وكلمة المرور لإكمال المزامنة وعرض درجاتك.'
                : null,
            onSuccess: async ({ token, username: resolvedUser, previousUsername }) => {
                if (token) setToken(token);
                if (!wasPendingVerification && previousUsername && resolvedUser && previousUsername !== resolvedUser) {
                    await removeAccount(previousUsername);
                    if (this.scheduleController?.scheduleService) {
                        this.scheduleController.scheduleService.migrateStudentIdAccount(previousUsername, resolvedUser);
                    }
                }
                if (resolvedUser) {
                    saveAccount(resolvedUser);
                }
                this.pendingCredentialsChanged = null;
                this.credentialsChangedPrompted = false;
                await this._handleAuthRecovered();
            },
            onPasswordResetRequired: (resetData) => {
                this.pendingCredentialsChanged = null;
                this.credentialsChangedPrompted = false;
                this.handlePasswordResetRequired(resetData, true);
            }
        });
    }

    openUpdateCredentialsModal() {
        this.handleCredentialsChanged(this.pendingCredentialsChanged || {}, true);
    }

    handlePasswordResetRequired(payload = {}, forceOpen = false) {
        const resetInfo = payload.resetInfo || payload.data?.resetInfo || {};
        const resetSessionId = payload.resetSessionId || payload.data?.resetSessionId || this.pendingPasswordReset?.resetSessionId || null;

        this.pendingPasswordReset = {
            resetSessionId,
            resetInfo: {
                ...(this.pendingPasswordReset?.resetInfo || {}),
                ...resetInfo
            }
        };

        if (!this.passwordResetController) return;
        if (!forceOpen && (this.passwordResetPrompted || this.passwordResetController.isOpen)) {
            return;
        }

        this.passwordResetPrompted = true;
        const username = this.pendingPasswordReset.resetInfo?.username || '';

        this.passwordResetController.open({
            resetSessionId: this.pendingPasswordReset.resetSessionId,
            resetInfo: this.pendingPasswordReset.resetInfo,
            username,
            mode: 'dashboard',
            onSuccess: async ({ token, username: resolvedUser }) => {
                if (token) setToken(token);
                const finalUser = resolvedUser || username;
                if (finalUser) {
                    saveAccount(finalUser);
                }
                this.pendingPasswordReset = null;
                this.passwordResetPrompted = false;
                await this._handlePasswordResetCompleted();
            }
        });
    }

    openPasswordResetModal() {
        this.handlePasswordResetRequired(this.pendingPasswordReset || {}, true);
    }

    async _handlePasswordResetCompleted() {
        await this._handleAuthRecovered();
    }

    /**
     * Refreshes dashboard data after password reset or external password update
     * WITHOUT clearing existing cached data first (diff-only updates).
     */
    async _handleAuthRecovered() {
        this.setUmsOfflineState(false);
        clearBlockBanner('grades-container');
        clearBlockBanner('gpa-container');
        clearBlockBanner('predictor-container');
        clearBlockBanner('analytics-container');

        await this.loadAcademicYears(true);
        const selectedYear = this.yearSelect ? this.yearSelect.value : '';
        await Promise.allSettled([
            this.loadYearWorkGrades(selectedYear, true),
            this.loadGPA(true)
        ]);

        const activeLink = document.querySelector('.sidebar-link.active');
        const activeTargetId = activeLink ? activeLink.getAttribute('data-target') : '';
        if (activeTargetId === 'predictor-tab') {
            await this.loadPredictorData(true);
        } else if (activeTargetId === 'analytics-tab') {
            await this.loadAnalyticsData(true);
        } else if (activeTargetId === 'year-work-tab' && this.yearWorkTab) {
            this.yearWorkTab.classList.remove('hidden');
        } else if (activeTargetId === 'gpa-tab' && this.gpaTab) {
            this.gpaTab.classList.remove('hidden');
        }
    }

    /**
     * Detects if the current date falls within the university summer break.
     * Summer break: ~June 17 to ~September 27.
     */
    _isSummerBreak() {
        const now = new Date();
        const month = now.getMonth(); // 0-indexed: 5=June, 6=July, 7=Aug, 8=Sep
        const day = now.getDate();
        if (month === 5 && day >= 17) return true;  // June 17+
        if (month === 6 || month === 7) return true; // July, August
        if (month === 8 && day <= 27) return true;   // September up to 27
        return false;
    }

    /**
     * Attaches DOM event listeners for navigation, selectors, and revalidation buttons.
     */
    setScheduleController(scheduleController) {
        this.scheduleController = scheduleController;
    }

    init() {
        if (this.gradesHubBtn) {
            this.gradesHubBtn.addEventListener('click', () => this.switchTab(this.lastGradesSubtab || 'year-work-tab'));
        }
        if (this.insightsHubBtn) {
            this.insightsHubBtn.addEventListener('click', () => this.switchTab(this.lastInsightsSubtab || 'predictor-tab'));
        }
        if (this.scheduleTabBtn) this.scheduleTabBtn.addEventListener('click', () => this.switchTab('schedule-tab'));
        if (this.settingsTabBtn) this.settingsTabBtn.addEventListener('click', () => this.switchTab('settings-tab'));

        [this.gradesSubtabs, this.insightsSubtabs].forEach((bar) => {
            if (!bar) return;
            bar.querySelectorAll('.grades-subtab-btn').forEach((btn) => {
                btn.addEventListener('click', () => {
                    const target = btn.getAttribute('data-subtab');
                    if (target) this.switchTab(target);
                });
            });
        });

        if (this.yearSelect) {
            this.yearSelect.addEventListener('change', async (e) => {
                try {
                    await this.loadYearWorkGrades(e.target.value);
                } catch (error) {
                    if (!error?.isUmsOffline) {
                        this.showError(error.message || 'حدث خطأ أثناء جلب الدرجات');
                    }
                }
            });
        }

        if (this.retryBtn) {
            this.retryBtn.addEventListener('click', () => {
                if (this.umsOffline) {
                    this.recheckUmsStatus();
                } else if (this.activeTabId === 'gpa-tab') {
                    this.switchTab('gpa-tab');
                } else {
                    this.initializeDashboard();
                }
            });
        }

        if (this.umsOfflineRecheckBtn) {
            this.umsOfflineRecheckBtn.addEventListener('click', () => this.recheckUmsStatus());
        }

        if (this.navUmsOfflinePill) {
            this.navUmsOfflinePill.addEventListener('click', () => this.recheckUmsStatus());
        }

        window.addEventListener('offline', () => {
            if (hasSession()) {
                this.setUmsOfflineState(true, 'device_offline');
            }
        });

        window.addEventListener('online', () => {
            if (this.umsOffline && hasSession()) {
                this.lastSilentRecoveryCheckAt = 0;
                this._checkUmsRecoverySilently();
            }
        });

        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && this.umsOffline && hasSession()) {
                this._checkUmsRecoverySilently();
            }
        });

        const checkUpdateBtn = document.getElementById('check-update-btn');
        if (checkUpdateBtn) {
            checkUpdateBtn.addEventListener('click', () => {
                this.updaterService.checkUpdates(true);
            });
        }

        const openReleaseNotesBtn = document.getElementById('open-release-notes-btn');
        if (openReleaseNotesBtn) {
            openReleaseNotesBtn.addEventListener('click', () => {
                this.switchTab('release-notes-tab');
            });
        }

        const backToSettingsBtn = document.getElementById('back-to-settings-btn');
        if (backToSettingsBtn) {
            backToSettingsBtn.addEventListener('click', () => {
                this.switchTab('settings-tab');
            });
        }

        const navRevalidateBtn = document.getElementById('nav-revalidate-btn');
        if (navRevalidateBtn) {
            navRevalidateBtn.addEventListener('click', async () => {
                if (appState.currentRevalidateCallback) {
                    await appState.currentRevalidateCallback();
                }
            });
        }

        if (this.searchController && typeof this.searchController.setOnNeedYearWork === 'function') {
            this.searchController.setOnNeedYearWork((yearLabels) => this.ensureYearWorkForYears(yearLabels));
        }
    }

    /**
     * Resolves a human-readable normalized academic year label (e.g. "2024-2025")
     * for a given dropdown yearId (including '' for the default current year).
     */
    resolveYearLabel(yearId) {
        if (Array.isArray(appState.cachedAcademicYears) && appState.cachedAcademicYears.length > 0) {
            if (yearId) {
                const exact = appState.cachedAcademicYears.find(y => String(y.Value) === String(yearId));
                if (exact?.Text) return TextNormalizer.normalizeYearLabel(exact.Text);
            } else {
                const defaultEmpty = appState.cachedAcademicYears.find(y => y.Value === '' && y.Text && /20\d{2}/.test(y.Text));
                if (defaultEmpty) return TextNormalizer.normalizeYearLabel(defaultEmpty.Text);

                const selected = appState.cachedAcademicYears.find(y => y.Selected && y.Text);
                if (selected) return TextNormalizer.normalizeYearLabel(selected.Text);

                const firstWithYear = appState.cachedAcademicYears.find(y => y.Text && /20\d{2}/.test(y.Text));
                if (firstWithYear) return TextNormalizer.normalizeYearLabel(firstWithYear.Text);
            }
        }

        if (this.yearSelect && this.yearSelect.selectedIndex >= 0) {
            const text = this.yearSelect.options[this.yearSelect.selectedIndex]?.text || '';
            if (text && !/جاري التحميل|غير متاح|لا توجد/.test(text)) {
                return TextNormalizer.normalizeYearLabel(text);
            }
        }

        return '';
    }

    /**
     * Resets dashboard HTML elements and clears navigation cache display.
     */
    resetUI() {
        this._selectTab('year-work-tab');
        this.lastSilentRecoveryCheckAt = 0;
        this.yearWorkFetchPromises.clear();
        this.pendingPasswordReset = null;
        this.passwordResetPrompted = false;
        this.pendingCredentialsChanged = null;
        this.credentialsChangedPrompted = false;
        this.setUmsOfflineState(false);
        if (appState.attemptedYearWorkYears) {
            appState.attemptedYearWorkYears.clear();
        }
        if (this.scheduleController) {
            this.scheduleController.reset();
        }
        const gradesContainer = document.getElementById('grades-container');
        const gpaContainer = document.getElementById('gpa-container');
        if (gradesContainer) gradesContainer.innerHTML = '';
        if (gpaContainer) gpaContainer.innerHTML = '';
        for (const id of ['predictor-container', 'analytics-container']) {
            const container = document.getElementById(id);
            if (container) container.replaceChildren();
        }
        this.searchController?.clearSearch();
        this.searchController?.closeSearch();
        document.getElementById('search-results')?.replaceChildren();
        document.getElementById('search-detail')?.replaceChildren();
        const studentId = document.getElementById('settings-student-id-input');
        if (studentId) studentId.value = '';
        if (this.yearSelect) {
            this.yearSelect.innerHTML = '<option value="">جاري التحميل...</option>';
            this.yearSelect.disabled = true;
        }
        this.hideNavCacheInfo();
    }

    /**
     * Displays main spinner loader.
     */
    /**
     * Displays main spinner loader.
     */
    showLoader() {
        if (this.isInitialLoading) return;
        if (!this._isUmsDependentTab(this.activeTabId)) return;
        if (this.loader) this.loader.classList.remove('hidden');
        if (this.errorContainer) this.errorContainer.classList.add('hidden');
        if (this.yearWorkTab) this.yearWorkTab.classList.add('hidden');
        if (this.gpaTab) this.gpaTab.classList.add('hidden');
        if (this.analyticsTab) this.analyticsTab.classList.add('hidden');
    }

    /**
     * Hides main spinner loader.
     */
    hideLoader() {
        if (this.isInitialLoading) return;
        if (this.loader) this.loader.classList.add('hidden');
    }

    /**
     * Shows error state banner.
     */
    showError(msg) {
        // Temporarily reset initial loading to allow hiding loader and showing error banner
        const wasInitial = this.isInitialLoading;
        this.isInitialLoading = false;
        this.hideLoader();
        this.isInitialLoading = wasInitial;

        const progressContainer = document.getElementById('loader-progress-container');
        if (progressContainer) progressContainer.classList.add('hidden');

        if (this.errorMessage) this.errorMessage.textContent = msg;
        if (this.errorContainer) this.errorContainer.classList.remove('hidden');
    }

    /**
     * Unlocks search input in header depending on whether GPA is available.
     */
    checkAndUnlockSearch() {
        const hasGPA = !!appState.cachedGPAData;
        if (this.searchController) {
            this.searchController.setSearchUnlocked(hasGPA);
        }
    }

    /**
     * Boots up dashboard with a fast UMS reachability pre-flight check so users
     * never get stuck at 25% waiting on a 100% offline UMS server.
     * Supports first-time offline sign-in: lets users jump straight into Schedule
     * and auto-signs into UMS once it comes back online.
     */
    async initializeDashboard(authMeta = {}) {
        const isOfflineLogin = Boolean(authMeta && authMeta.offlineLogin);
        if (isPendingUmsVerification()) {
            this.isInitialLoading = false;
            this.hideLoader();
            this.setUmsOfflineState(true, authMeta.umsOfflineReason || 'unreachable');
            const schedule = this.switchTab('schedule-tab');
            const pending = getPendingUmsVerification();
            if (pending?.needsCorrection) {
                this.handleCredentialsChanged(pending);
            } else if (!isOfflineLogin) {
                void this._checkUmsRecoverySilently();
            } else {
                this.showToast('تم حفظ بيانات الدخول مشفّرة. ستتاح الدرجات بعد التحقق تلقائياً من حساب UMS.', 'info', 5000);
            }
            return schedule;
        }
        this.isInitialLoading = true;
        this.yearWorkSummerBreak = false;

        const progressContainer = document.getElementById('loader-progress-container');
        const progressBar = document.getElementById('loader-progress-bar');
        const progressText = document.getElementById('loader-progress-text');
        const loaderTextElement = document.getElementById('loader-text');

        if (this.errorContainer) this.errorContainer.classList.add('hidden');
        if (this.umsOfflineBanner) this.umsOfflineBanner.classList.add('hidden');
        if (this.yearWorkTab) this.yearWorkTab.classList.add('hidden');
        if (this.gpaTab) this.gpaTab.classList.add('hidden');
        if (this.loader) this.loader.classList.remove('hidden');
        if (progressContainer) progressContainer.classList.add('hidden');
        if (progressBar) progressBar.style.width = '0%';
        if (progressText) progressText.textContent = '0%';
        if (loaderTextElement) {
            loaderTextElement.textContent = isOfflineLogin
                ? 'نظام UMS غير متصل — جاري تجهيز التطبيق...'
                : 'جاري التحقق من اتصال نظام UMS...';
        }

        // Step 0: Fast reachability check (skipped when we JUST confirmed offline during login)
        const umsStatus = isOfflineLogin
            ? {
                online: false,
                slow: false,
                reason: authMeta.umsOfflineReason || 'unreachable',
                checkedAt: new Date().toISOString()
            }
            : await checkUmsStatus(false);
        const preflightOffline = Boolean(umsStatus && umsStatus.online === false);

        if (preflightOffline) {
            this.umsOffline = true;
            this.umsOfflineReason = umsStatus.reason || 'unreachable';
            this.umsOfflineCheckedAt = umsStatus.checkedAt || new Date().toISOString();
            this.startUmsRecoveryWatcher();
            if (loaderTextElement) {
                loaderTextElement.textContent = this.umsOfflineReason === 'device_offline'
                    ? 'لا يوجد اتصال بالإنترنت — جاري عرض البيانات المحفوظة...'
                    : 'نظام UMS غير متصل — جاري تحميل البيانات المحفوظة...';
            }
        } else {
            this.setUmsOfflineState(false);
            if (progressContainer) progressContainer.classList.remove('hidden');
            if (loaderTextElement) {
                loaderTextElement.textContent = umsStatus?.slow
                    ? 'نظام UMS بطيء حالياً — جاري جلب البيانات...'
                    : 'جاري جلب البيانات من نظام UMS...';
            }
        }

        let completed = 0;
        const total = 4;
        let task1Failed = false;
        let task2Failed = false;
        let task3Failed = false;

        const updateProgress = () => {
            completed++;
            if (!preflightOffline) {
                const pct = Math.round((completed / total) * 100);
                if (progressBar) progressBar.style.width = `${pct}%`;
                if (progressText) progressText.textContent = `${pct}%`;
            }
        };

        // Task 1: Load Academic Years (needed for selector options)
        const task1 = (async () => {
            try {
                await this.loadAcademicYears();
            } catch (err) {
                console.warn('Academic years fetch failed:', err);
                task1Failed = true;
            }
            updateProgress();
        })();

        // Task 2: Load Year-Work Grades for default current year
        const task2 = (async () => {
            try {
                await this.loadYearWorkGrades('', false);
            } catch (err) {
                console.warn('Year work grades fetch failed:', err);
                task2Failed = true;
                // Only show summer break if UMS is NOT offline
                if (!this.umsOffline && !err?.isUmsOffline && this._isSummerBreak()) {
                    this.yearWorkSummerBreak = true;
                    renderSummerBreak('grades-container');
                }
            }
            updateProgress();
        })();

        // Task 3: Load Student Cumulative GPA (needed for tabs calculations)
        const task3 = (async () => {
            try {
                await this.loadGPA(false);
            } catch (err) {
                console.warn('GPA fetch failed:', err);
                task3Failed = true;
            }
            updateProgress();
        })();

        // Task 4: Load Current courses
        const task4 = (async () => {
            try {
                const response = await fetchCurrentCourses(false);
                const data = await response.json();
                if (data.umsOffline) {
                    this.setUmsOfflineState(true, data.umsOfflineReason || 'unreachable');
                }
                if (data.success) {
                    appState.cachedCurrentCourses = data.data;
                    appState.currentCoursesCacheTime = data.updatedAt;
                } else if (data.passwordResetRequired) {
                    this.handlePasswordResetRequired(data);
                } else if (data.credentialsChanged) {
                    this.handleCredentialsChanged(data);
                }
            } catch (err) {
                console.warn('Initial current courses fetch failed:', err);
            }
            updateProgress();
        })();

        // Fire all tasks concurrently — when preflightOffline is true, the circuit breaker
        // resolves all 4 from local cache or returns umsOffline immediately (< 20ms).
        await Promise.all([task1, task2, task3, task4]);

        this.isInitialLoading = false;
        this.hideLoader();
        if (progressContainer) progressContainer.classList.add('hidden');

        // Explicit UMS Offline handling: never leave user on a generic error or silent blank screen
        if (this.umsOffline && !this.pendingPasswordReset && !this.pendingCredentialsChanged) {
            if (task2Failed) {
                this.renderUmsOfflineEmptyState('grades-container', this.umsOfflineReason);
            }
            if (task3Failed) {
                this.renderUmsOfflineEmptyState('gpa-container', this.umsOfflineReason);
            }

            const resolvedCurrentYear = this.resolveYearLabel('');
            if (resolvedCurrentYear) {
                appState.currentYearWorkLabel = resolvedCurrentYear;
                if (Array.isArray(appState.currentYearWorkGrades?.terms) && appState.currentYearWorkGrades.terms.length > 0) {
                    this.searchService.addYearWorkData(resolvedCurrentYear, appState.currentYearWorkGrades);
                    appState.attemptedYearWorkYears.add(resolvedCurrentYear);
                }
            }

            this.checkAndUnlockSearch();

            // Restarts during long outages should also open Schedule if there are no grades.
            if (task2Failed && task3Failed) {
                await this.switchTab('schedule-tab');
                return;
            }

            if (this.yearWorkTab) this.yearWorkTab.classList.remove('hidden');
            this.syncUmsOfflineUI();
            return;
        }

        // If both critical tasks (year work + GPA) failed for non-offline reasons, show error
        if (task2Failed && task3Failed && !this.yearWorkSummerBreak && !this.pendingPasswordReset && !this.pendingCredentialsChanged) {
            this.showError('حدث خطأ أثناء جلب البيانات. تأكد من اتصالك بالإنترنت وأعد المحاولة.');
            return;
        }

        // Show the year-work tab (even if it has summer break banner)
        if (this.yearWorkTab) this.yearWorkTab.classList.remove('hidden');

        // Re-index default current year's year-work now that academic years list has finished loading
        const resolvedCurrentYear = this.resolveYearLabel('');
        if (resolvedCurrentYear) {
            appState.currentYearWorkLabel = resolvedCurrentYear;
            if (Array.isArray(appState.currentYearWorkGrades?.terms) && appState.currentYearWorkGrades.terms.length > 0) {
                this.searchService.addYearWorkData(resolvedCurrentYear, appState.currentYearWorkGrades);
                appState.attemptedYearWorkYears.add(resolvedCurrentYear);
            }
        }

        this.checkAndUnlockSearch();
        this.syncUmsOfflineUI();
        if (!task1Failed && !this.umsOffline) {
            this.backgroundPrefetchRemainingYears();
        }
    }

    /**
     * Fetches and indexes a single academic year's year-work grades, deduplicating in-flight requests.
     */
    async _fetchAndIndexAcademicYear(year) {
        if (!year || !year.Value) return;
        const normYear = TextNormalizer.normalizeYearLabel(year.Text);

        if (appState.cachedYearWorkData.has(year.Value)) {
            const cached = appState.cachedYearWorkData.get(year.Value);
            if (Array.isArray(cached?.data?.terms) && cached.data.terms.length > 0 && normYear) {
                this.searchService.addYearWorkData(normYear, cached.data);
            }
            if (normYear) appState.attemptedYearWorkYears.add(normYear);
            return;
        }

        if (this.yearWorkFetchPromises.has(year.Value)) {
            return this.yearWorkFetchPromises.get(year.Value);
        }

        const promise = (async () => {
            try {
                const response = await fetchYearWorkGrades(year.Value, false);
                const data = await response.json();
                if (data.success) {
                    const hasTerms = Array.isArray(data.data?.terms) && data.data.terms.length > 0;
                    if (hasTerms) {
                        appState.cachedYearWorkData.set(year.Value, { data: data.data, updatedAt: data.updatedAt });
                        if (normYear) {
                            this.searchService.addYearWorkData(normYear, data.data);
                        }
                    }
                    if (normYear) {
                        appState.attemptedYearWorkYears.add(normYear);
                    }
                    if (this.searchController) {
                        this.searchController.refreshActiveDetailIfOpen();
                    }
                }
            } catch (err) {
                console.warn(`Year work prefetch failed for ${year.Text}:`, err);
                if (normYear) {
                    appState.attemptedYearWorkYears.add(normYear);
                }
            } finally {
                this.yearWorkFetchPromises.delete(year.Value);
            }
        })();

        this.yearWorkFetchPromises.set(year.Value, promise);
        return promise;
    }

    /**
     * Prefetches remaining historical academic years concurrently in the background for search indexing.
     */
    async backgroundPrefetchRemainingYears() {
        if (this.umsOffline) return;
        if (appState.cachedAcademicYears && Array.isArray(appState.cachedAcademicYears)) {
            const yearsToFetch = appState.cachedAcademicYears.filter(
                (year) => year && year.Value !== '' && !appState.cachedYearWorkData.has(year.Value)
            );

            // Fetch in small parallel batches of 3 for fast indexing without overloading UMS
            const batchSize = 3;
            for (let i = 0; i < yearsToFetch.length; i += batchSize) {
                if (this.umsOffline) break;
                const batch = yearsToFetch.slice(i, i + batchSize);
                await Promise.allSettled(batch.map((year) => this._fetchAndIndexAcademicYear(year)));
            }
        }
        this.checkAndUnlockSearch();
    }

    /**
     * Ensures year-work grades are fetched and indexed for specific normalized year labels
     * (called on-demand when opening a subject from search before background prefetch completes).
     */
    async ensureYearWorkForYears(yearLabels = []) {
        if (!Array.isArray(yearLabels) || yearLabels.length === 0) return;

        if (!appState.cachedAcademicYears) {
            await this.loadAcademicYears();
        }

        const targets = new Set(yearLabels.map((l) => TextNormalizer.normalizeYearLabel(l)).filter(Boolean));
        if (targets.size === 0) return;

        const matchingYears = (appState.cachedAcademicYears || []).filter((year) => {
            const norm = TextNormalizer.normalizeYearLabel(year.Text);
            return norm && targets.has(norm) && year.Value !== '';
        });

        await Promise.allSettled(matchingYears.map((year) => this._fetchAndIndexAcademicYear(year)));

        // Mark any requested years that weren't present in the academic years list as attempted
        targets.forEach((norm) => appState.attemptedYearWorkYears.add(norm));
    }

    /**
     * Fetches year terms values for the select dropdown options.
     * Diff-aware: preserves existing dropdown when UMS fails or returns unchanged options.
     */
    async loadAcademicYears(force = false) {
        if (appState.cachedAcademicYears && !force) return;

        try {
            const data = await fetchAcademicYears(force);
            if (data.umsOffline) {
                this.setUmsOfflineState(true, data.umsOfflineReason || 'unreachable');
            } else if (data.success && !data.cached && !data.fallback && this.umsOffline) {
                this.setUmsOfflineState(false);
            }
            if (data.success) {
                if (data.passwordResetRequired) {
                    this.handlePasswordResetRequired(data);
                } else if (data.credentialsChanged) {
                    this.handleCredentialsChanged(data);
                }

                const hasFreshYears = Array.isArray(data.data) && data.data.length > 0;
                if (!hasFreshYears && Array.isArray(appState.cachedAcademicYears) && appState.cachedAcademicYears.length > 0) {
                    return;
                }

                const prevSelected = this.yearSelect ? this.yearSelect.value : '';
                const sameAsPrev = this._isSameContent(appState.cachedAcademicYears, data.data);
                appState.cachedAcademicYears = data.data;

                if (this.yearSelect && (!sameAsPrev || this.yearSelect.disabled || this.yearSelect.options.length <= 1)) {
                    this.yearSelect.innerHTML = '';

                    if (hasFreshYears) {
                        appState.cachedAcademicYears.forEach(year => {
                            const option = document.createElement('option');
                            option.value = year.Value;
                            option.textContent = year.Text;
                            if (prevSelected && String(year.Value) === String(prevSelected)) {
                                option.selected = true;
                            } else if (!prevSelected && year.Selected) {
                                option.selected = true;
                            }
                            this.yearSelect.appendChild(option);
                        });
                        this.yearSelect.disabled = false;
                    } else {
                        this.yearSelect.innerHTML = '<option value="">لا توجد أعوام أكاديمية متاحة</option>';
                    }
                }
            } else {
                if (data.passwordResetRequired) {
                    this.handlePasswordResetRequired(data);
                } else if (data.credentialsChanged) {
                    this.handleCredentialsChanged(data);
                }
                console.warn('Academic years fetch returned error:', data.error);
                if (this.yearSelect && (!appState.cachedAcademicYears || appState.cachedAcademicYears.length === 0)) {
                    this.yearSelect.innerHTML = '<option value="">غير متاح حالياً</option>';
                    this.yearSelect.disabled = true;
                }
            }
        } catch (error) {
            console.warn('Academic years fetch failed:', error);
            if (this.yearSelect && (!appState.cachedAcademicYears || appState.cachedAcademicYears.length === 0)) {
                this.yearSelect.innerHTML = '<option value="">غير متاح حالياً</option>';
                this.yearSelect.disabled = true;
            }
        }
    }

    /**
     * Refreshes cache updatedAt timestamp display in header navigation bar.
     */
    updateNavCacheInfo(updatedAt, onRevalidateCallback) {
        const navCacheInfo = document.getElementById('nav-cache-info');
        const navCacheTime = document.getElementById('nav-cache-time');

        if (!navCacheInfo || !navCacheTime) return;

        if (!updatedAt) {
            navCacheInfo.classList.add('hidden');
            appState.currentRevalidateCallback = null;
            return;
        }

        navCacheInfo.classList.remove('hidden');
        appState.currentRevalidateCallback = onRevalidateCallback;

        let dateStr = updatedAt;
        if (typeof dateStr === 'string') {
            if (dateStr.includes(' ') && !dateStr.includes('T')) {
                dateStr = dateStr.replace(' ', 'T');
            }
            if (!dateStr.endsWith('Z') && !dateStr.includes('+') && !dateStr.includes('-Z') && !dateStr.includes('Z')) {
                dateStr += 'Z';
            }
        }
        const date = new Date(dateStr);
        const timeStr = !isNaN(date.getTime())
            ? date.toLocaleTimeString('ar-EG', { hour: 'numeric', minute: 'numeric', hour12: true })
            : 'الآن';
        navCacheTime.textContent = timeStr;
    }

    /**
     * Hides cache timestamp text and removes refresh callback.
     */
    hideNavCacheInfo() {
        const navCacheInfo = document.getElementById('nav-cache-info');
        if (navCacheInfo) navCacheInfo.classList.add('hidden');
        appState.currentRevalidateCallback = null;
    }

    /**
     * Renders a questionnaire or payment block banner inside containerId when blocked.
     * When hasCachedData is true, the banner is prepended above the existing cached grades.
     */
    async _applyBlockBannerIfNeeded(containerId, payload, hasCachedData) {
        if (!payload) {
            clearBlockBanner(containerId);
            return;
        }
        if (payload.passwordResetRequired) {
            renderPasswordResetBlock(containerId, {
                hasCachedData,
                onOpenReset: () => this.openPasswordResetModal()
            });
            this.handlePasswordResetRequired(payload);
        } else if (payload.credentialsChanged) {
            renderCredentialsChangedBlock(containerId, {
                hasCachedData,
                onOpenUpdate: () => this.openUpdateCredentialsModal()
            });
            this.handleCredentialsChanged(payload);
        } else if (payload.blockedByQuestionnaires) {
            await renderQuestionnaireBlock(
                containerId,
                payload.questionnaires || null,
                {
                    hasCachedData,
                    onAllCompleted: () => this._handleQuestionnairesCompleted()
                }
            );
        } else if (payload.blockedByPayment) {
            renderPaymentBlock(
                containerId,
                payload.paymentUrl,
                {
                    hasCachedData,
                    onRetry: () => this._handleQuestionnairesCompleted()
                }
            );
        } else {
            clearBlockBanner(containerId);
        }
    }

    /**
     * Called when blocking questionnaires have been completed or user retries after payment.
     * Reloads grades and GPA from UMS, preserving existing cached data unless overwritten by new data.
     */
    async _handleQuestionnairesCompleted() {
        const selectedYear = this.yearSelect ? this.yearSelect.value : '';
        await Promise.allSettled([
            this.loadYearWorkGrades(selectedYear, true),
            this.loadGPA(true)
        ]);

        const activeLink = document.querySelector('.sidebar-link.active');
        const activeTargetId = activeLink ? activeLink.getAttribute('data-target') : '';
        if (activeTargetId === 'predictor-tab') {
            await this.loadPredictorData(true);
        } else if (activeTargetId === 'analytics-tab') {
            await this.loadAnalyticsData(true);
        }
    }

    /**
     * Loads predictive semester grades calculations.
     */
    async loadPredictorData(force = false) {
        const activeLink = document.querySelector('.sidebar-link.active');
        const activeTargetId = activeLink ? activeLink.getAttribute('data-target') : '';
        const predictorContainer = document.getElementById('predictor-container');

        if (appState.currentYearWorkGrades && appState.cachedCurrentCourses && !force) {
            const hasCachedTerms = Array.isArray(appState.currentYearWorkGrades?.terms) && appState.currentYearWorkGrades.terms.length > 0;
            renderPredictor('predictor-container', appState.currentYearWorkGrades, appState.cachedCurrentCourses);
            await this._applyBlockBannerIfNeeded('predictor-container', appState.currentYearWorkGrades, hasCachedTerms);
            this.updateNavCacheInfo(appState.currentYearWorkCacheTime, () => this.loadPredictorData(true));
            if (activeTargetId === 'predictor-tab') {
                if (this.predictorTab) this.predictorTab.classList.remove('hidden');
            }
            return;
        }

        const hasExistingUI = Boolean(
            force &&
            appState.currentYearWorkGrades &&
            appState.cachedCurrentCourses &&
            predictorContainer &&
            predictorContainer.children.length > 0
        );

        if (!hasExistingUI) {
            this.showLoader();
        }
        const navRevalidateBtn = document.getElementById('nav-revalidate-btn');
        if (force && navRevalidateBtn) {
            navRevalidateBtn.classList.add('spinning');
            navRevalidateBtn.disabled = true;
        }
        try {
            const prevYearWork = appState.currentYearWorkGrades;
            const prevCourses = appState.cachedCurrentCourses;

            // Fetch Year Work
            const response = await fetchYearWorkGrades('', force);
            const data = await response.json();

            // Fetch Current Courses
            const coursesRes = await fetchCurrentCourses(force);
            const coursesData = await coursesRes.json();

            if (data.umsOffline || coursesData.umsOffline) {
                this.setUmsOfflineState(true, data.umsOfflineReason || coursesData.umsOfflineReason || 'unreachable');
            } else if (data.success && coursesData.success && !data.fallback && !coursesData.fallback && (!data.cached || !coursesData.cached) && this.umsOffline) {
                this.setUmsOfflineState(false);
            }

            // Fetch GPA (needed for calculations)
            if (!appState.cachedGPAData) {
                await this.loadGPA(force);
            }

            if (data.success && coursesData.success) {
                const coursesChanged = !this._isSameContent(prevCourses, coursesData.data);
                if (coursesChanged || !prevCourses) {
                    appState.cachedCurrentCourses = coursesData.data;
                }
                appState.currentCoursesCacheTime = coursesData.updatedAt;

                if ((!Array.isArray(data.data?.terms) || data.data.terms.length === 0) && Array.isArray(prevYearWork?.terms) && prevYearWork.terms.length > 0) {
                    data.data.terms = prevYearWork.terms;
                }

                const hasCachedTerms = Array.isArray(data.data?.terms) && data.data.terms.length > 0;
                const isBlocked = Boolean(
                    data.data?.blockedByQuestionnaires ||
                    data.data?.blockedByPayment ||
                    data.data?.passwordResetRequired ||
                    data.data?.credentialsChanged
                );

                if (isBlocked && !hasCachedTerms) {
                    await this._applyBlockBannerIfNeeded('predictor-container', data.data, false);
                    this.hideLoader();
                    if (activeTargetId === 'predictor-tab') {
                        if (this.predictorTab) this.predictorTab.classList.remove('hidden');
                    }
                    return;
                }

                const ywChanged = !this._isSameContent(prevYearWork, data.data);
                const needsRender = !hasExistingUI || ywChanged || coursesChanged;

                appState.currentYearWorkGrades = ywChanged || !prevYearWork ? data.data : { ...prevYearWork, ...data.data };
                appState.currentYearWorkCacheTime = data.updatedAt;

                appState.cachedYearWorkData.set('', { data: appState.currentYearWorkGrades, updatedAt: data.updatedAt });

                if (needsRender) {
                    renderPredictor('predictor-container', appState.currentYearWorkGrades, appState.cachedCurrentCourses);
                }
                await this._applyBlockBannerIfNeeded('predictor-container', data.data, hasCachedTerms);

                if (this.yearSelect && !this.yearSelect.value) {
                    const gradesEl = document.getElementById('grades-container');
                    if (ywChanged || !gradesEl || gradesEl.children.length === 0) {
                        renderYearWorkGrades(
                            'grades-container',
                            appState.currentYearWorkGrades,
                            (name) => this.searchController.openSubjectByName(name)
                        );
                    }
                    await this._applyBlockBannerIfNeeded('grades-container', data.data, hasCachedTerms);
                    appState.yearWorkCacheTime = data.updatedAt;
                }

                const ywYearLabel = this.resolveYearLabel('');
                if (ywYearLabel && (ywChanged || !prevYearWork)) {
                    this.searchService.addYearWorkData(ywYearLabel, appState.currentYearWorkGrades);
                    appState.currentYearWorkLabel = ywYearLabel;
                    appState.attemptedYearWorkYears.add(ywYearLabel);
                }

                if (activeTargetId === 'predictor-tab') {
                    this.updateNavCacheInfo(appState.currentYearWorkCacheTime, () => this.loadPredictorData(true));
                    if (force) {
                        if (data.umsOffline || coursesData.umsOffline) {
                            this.showToast('نظام UMS الرسمي متوقف حالياً — يتم عرض البيانات المحفوظة', 'warning');
                        } else if (data.fallback || coursesData.fallback) {
                            this.showToast('تعذر التحديث من UMS حالياً — يتم عرض البيانات المحفوظة', 'warning');
                        } else if (!isBlocked) {
                            this.showToast(ywChanged || coursesChanged ? 'تم تحديث البيانات بنجاح' : 'البيانات محدثة بالفعل', ywChanged || coursesChanged ? 'success' : 'info');
                        }
                    }
                }

                this.hideLoader();
                if (activeTargetId === 'predictor-tab') {
                    if (this.predictorTab) this.predictorTab.classList.remove('hidden');
                }
                this.syncUmsOfflineUI();
            } else {
                if (data.umsOffline || coursesData.umsOffline) {
                    const reason = data.umsOfflineReason || coursesData.umsOfflineReason || 'unreachable';
                    this.setUmsOfflineState(true, reason);
                    if (hasExistingUI) {
                        this.showToast('نظام UMS الرسمي متوقف حالياً — يتم عرض البيانات المحفوظة', 'warning');
                    } else {
                        this.renderUmsOfflineEmptyState('predictor-container', reason);
                    }
                    this.hideLoader();
                    if (activeTargetId === 'predictor-tab' && this.predictorTab) {
                        this.predictorTab.classList.remove('hidden');
                    }
                    return;
                }
                if (data.passwordResetRequired || coursesData.passwordResetRequired) {
                    const resetPayload = data.passwordResetRequired ? data : coursesData;
                    await this._applyBlockBannerIfNeeded('predictor-container', resetPayload, hasExistingUI);
                    this.hideLoader();
                    if (activeTargetId === 'predictor-tab' && this.predictorTab) {
                        this.predictorTab.classList.remove('hidden');
                    }
                    return;
                }
                if (data.credentialsChanged || coursesData.credentialsChanged) {
                    const credsPayload = data.credentialsChanged ? data : coursesData;
                    await this._applyBlockBannerIfNeeded('predictor-container', credsPayload, hasExistingUI);
                    this.hideLoader();
                    if (activeTargetId === 'predictor-tab' && this.predictorTab) {
                        this.predictorTab.classList.remove('hidden');
                    }
                    return;
                }
                if (response.status === 401 || response.status === 403 || coursesRes.status === 401 || coursesRes.status === 403) {
                    if (this.logoutCallback) this.logoutCallback();
                } else {
                    throw new Error(data.error || coursesData.error);
                }
            }
        } catch (error) {
            console.error('Failed to load predictor data:', error);
            if (hasExistingUI) {
                this.showToast('تعذر التحديث من UMS حالياً — يتم عرض البيانات المحفوظة', 'warning');
            } else if (predictorContainer) {
                const isAr = (localStorage.getItem('ums_culture') || 'ar') === 'ar';
                const errorMsg = error.message || (isAr
                    ? 'نظام UMS الرسمي غير متاح حالياً لعرض درجات أعمال السنة. يرجى المحاولة لاحقاً.'
                    : 'The official UMS is currently down for this functionality. Please try again later.');

                predictorContainer.innerHTML = `
                    <div class="error-state-card" style="text-align: center; padding: 32px 24px; margin: 24px auto; max-width: 500px; background: var(--card-bg); border: 1px solid var(--border-color); border-radius: 8px; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);">
                        <div class="error-icon" style="font-size: 2.5rem; margin-bottom: 16px; color: #ef4444;">⚠️</div>
                        <p style="font-size: 0.95rem; color: #ef4444; line-height: 1.6; margin: 0 0 16px 0; font-weight: 500;">
                            ${errorMsg}
                        </p>
                    </div>
                `;
            }
            this.hideLoader();
            if (activeTargetId === 'predictor-tab') {
                if (this.predictorTab) this.predictorTab.classList.remove('hidden');
            }
        } finally {
            if (navRevalidateBtn) {
                navRevalidateBtn.classList.remove('spinning');
                navRevalidateBtn.disabled = false;
            }
        }
    }

    /**
     * Loads the Analytics data.
     */
    async loadAnalyticsData(force = false) {
        const activeLink = document.querySelector('.sidebar-link.active');
        const activeTargetId = activeLink ? activeLink.getAttribute('data-target') : '';
        const analyticsContainer = document.getElementById('analytics-container');

        if (appState.cachedGPAData && appState.cachedMyAccount && !force) {
            import('../components/AnalyticsRenderer.js').then(module => {
                module.renderAnalytics('analytics-container', appState.cachedGPAData, appState.cachedMyAccount);
            });
            this.updateNavCacheInfo(appState.myAccountCacheTime, () => this.loadAnalyticsData(true));
            if (activeTargetId === 'analytics-tab') {
                if (this.analyticsTab) this.analyticsTab.classList.remove('hidden');
            }
            return;
        }

        const hasExistingUI = Boolean(
            force &&
            appState.cachedGPAData &&
            appState.cachedMyAccount &&
            analyticsContainer &&
            analyticsContainer.children.length > 0
        );

        if (!hasExistingUI) {
            this.showLoader();
        }
        const navRevalidateBtn = document.getElementById('nav-revalidate-btn');
        if (force && navRevalidateBtn) {
            navRevalidateBtn.classList.add('spinning');
            navRevalidateBtn.disabled = true;
        }

        try {
            const prevGPA = appState.cachedGPAData;
            const prevAccount = appState.cachedMyAccount;

            // Ensure GPA is loaded since analytics heavily rely on it
            if (!appState.cachedGPAData || force) {
                try {
                    await this.loadGPA(force);
                } catch (gpaErr) {
                    if (!appState.cachedGPAData) throw gpaErr;
                }
            }

            // Fetch My Account Info
            const accountRes = await fetchMyAccountInfo(force);
            const accountData = await accountRes.json();

            if (accountData.umsOffline) {
                this.setUmsOfflineState(true, accountData.umsOfflineReason || 'unreachable');
            } else if (accountData.success && !accountData.cached && !accountData.fallback && this.umsOffline) {
                this.setUmsOfflineState(false);
            }

            if (accountData.success) {
                const accountChanged = !this._isSameContent(prevAccount, accountData.data);
                const gpaChanged = !this._isSameContent(prevGPA, appState.cachedGPAData);

                if (accountChanged || !prevAccount) {
                    appState.cachedMyAccount = accountData.data;
                }
                appState.myAccountCacheTime = accountData.updatedAt;

                if (!hasExistingUI || accountChanged || gpaChanged) {
                    const module = await import('../components/AnalyticsRenderer.js');
                    module.renderAnalytics('analytics-container', appState.cachedGPAData, appState.cachedMyAccount);
                }
                await this._applyBlockBannerIfNeeded('analytics-container', accountData.data, Boolean(appState.cachedGPAData));

                if (activeTargetId === 'analytics-tab') {
                    this.updateNavCacheInfo(appState.myAccountCacheTime, () => this.loadAnalyticsData(true));
                    if (force) {
                        if (accountData.umsOffline) {
                            this.showToast('نظام UMS الرسمي متوقف حالياً — يتم عرض البيانات المحفوظة', 'warning');
                        } else if (accountData.fallback) {
                            this.showToast('تعذر التحديث من UMS حالياً — يتم عرض البيانات المحفوظة', 'warning');
                        } else if (!accountData.credentialsChanged && !accountData.passwordResetRequired) {
                            this.showToast(accountChanged || gpaChanged ? 'تم تحديث البيانات بنجاح' : 'البيانات محدثة بالفعل', accountChanged || gpaChanged ? 'success' : 'info');
                        }
                    }
                }

                this.hideLoader();
                if (activeTargetId === 'analytics-tab') {
                    if (this.analyticsTab) this.analyticsTab.classList.remove('hidden');
                }
                this.syncUmsOfflineUI();
            } else {
                if (accountData.umsOffline) {
                    const reason = accountData.umsOfflineReason || 'unreachable';
                    this.setUmsOfflineState(true, reason);
                    if (hasExistingUI) {
                        this.showToast('نظام UMS الرسمي متوقف حالياً — يتم عرض البيانات المحفوظة', 'warning');
                    } else if (appState.cachedGPAData) {
                        // Even if MyAccount isn't cached, render analytics from cached GPA!
                        const module = await import('../components/AnalyticsRenderer.js');
                        module.renderAnalytics('analytics-container', appState.cachedGPAData, appState.cachedMyAccount || { levelText: null });
                        this.syncUmsOfflineUI();
                    } else {
                        this.renderUmsOfflineEmptyState('analytics-container', reason);
                    }
                    this.hideLoader();
                    if (activeTargetId === 'analytics-tab' && this.analyticsTab) {
                        this.analyticsTab.classList.remove('hidden');
                    }
                    return;
                }
                if (accountData.passwordResetRequired) {
                    await this._applyBlockBannerIfNeeded('analytics-container', accountData, hasExistingUI);
                    this.hideLoader();
                    if (activeTargetId === 'analytics-tab' && this.analyticsTab) {
                        this.analyticsTab.classList.remove('hidden');
                    }
                    return;
                }
                if (accountData.credentialsChanged) {
                    await this._applyBlockBannerIfNeeded('analytics-container', accountData, hasExistingUI);
                    this.hideLoader();
                    if (activeTargetId === 'analytics-tab' && this.analyticsTab) {
                        this.analyticsTab.classList.remove('hidden');
                    }
                    return;
                }
                if (accountRes.status === 401 || accountRes.status === 403) {
                    if (this.logoutCallback) this.logoutCallback();
                } else {
                    throw new Error(accountData.error);
                }
            }
        } catch (error) {
            console.error('Failed to load analytics data:', error);
            if (hasExistingUI) {
                this.showToast('تعذر التحديث من UMS حالياً — يتم عرض البيانات المحفوظة', 'warning');
            } else if (analyticsContainer) {
                analyticsContainer.innerHTML = `<div class="error-state">حدث خطأ أثناء تحميل البيانات: ${error.message}</div>`;
            }
            this.hideLoader();
        } finally {
            if (navRevalidateBtn) {
                navRevalidateBtn.classList.remove('spinning');
                navRevalidateBtn.disabled = false;
            }
        }
    }

    /**
     * Loads year-work grades structure for UI.
     */
    async loadYearWorkGrades(yearId, force = false) {
        const activeLink = document.querySelector('.sidebar-link.active');
        const activeTargetId = activeLink ? activeLink.getAttribute('data-target') : '';
        const gradesContainer = document.getElementById('grades-container');

        if (appState.cachedYearWorkData.has(yearId) && !force) {
            const cached = appState.cachedYearWorkData.get(yearId);
            const hasCachedTerms = Array.isArray(cached.data?.terms) && cached.data.terms.length > 0;
            renderYearWorkGrades(
                'grades-container',
                cached.data,
                (name) => this.searchController.openSubjectByName(name)
            );
            await this._applyBlockBannerIfNeeded('grades-container', cached.data, hasCachedTerms);
            appState.yearWorkCacheTime = cached.updatedAt;

            if (yearId === '') {
                appState.currentYearWorkGrades = cached.data;
                appState.currentYearWorkCacheTime = cached.updatedAt;
                if (appState.cachedCurrentCourses) {
                    renderPredictor('predictor-container', appState.currentYearWorkGrades, appState.cachedCurrentCourses);
                    await this._applyBlockBannerIfNeeded('predictor-container', appState.currentYearWorkGrades, hasCachedTerms);
                }

                const ywYearLabel = this.resolveYearLabel(yearId);
                if (ywYearLabel) {
                    appState.currentYearWorkLabel = ywYearLabel;
                }
            }

            if (activeTargetId === 'year-work-tab') {
                this.updateNavCacheInfo(appState.yearWorkCacheTime, () => this.loadYearWorkGrades(yearId, true));
                if (this.yearWorkTab) this.yearWorkTab.classList.remove('hidden');
            }
            this.syncUmsOfflineUI();
            return;
        }

        const prevCached = appState.cachedYearWorkData.get(yearId);
        const hasExistingUI = Boolean(
            force &&
            prevCached &&
            Array.isArray(prevCached.data?.terms) &&
            prevCached.data.terms.length > 0 &&
            gradesContainer &&
            gradesContainer.children.length > 0
        );

        if (!hasExistingUI) {
            this.showLoader();
        }
        const navRevalidateBtn = document.getElementById('nav-revalidate-btn');
        if (force && navRevalidateBtn) {
            navRevalidateBtn.classList.add('spinning');
            navRevalidateBtn.disabled = true;
        }
        try {
            const response = await fetchYearWorkGrades(yearId, force);
            const data = await response.json();

            if (data.umsOffline) {
                this.setUmsOfflineState(true, data.umsOfflineReason || 'unreachable');
            } else if (data.success && !data.cached && !data.fallback && this.umsOffline) {
                this.setUmsOfflineState(false);
            }

            if (data.success) {
                if ((!Array.isArray(data.data?.terms) || data.data.terms.length === 0) && Array.isArray(prevCached?.data?.terms) && prevCached.data.terms.length > 0) {
                    data.data.terms = prevCached.data.terms;
                }

                const hasCachedTerms = Array.isArray(data.data?.terms) && data.data.terms.length > 0;
                const isBlocked = Boolean(
                    data.data?.blockedByQuestionnaires ||
                    data.data?.blockedByPayment ||
                    data.data?.passwordResetRequired ||
                    data.data?.credentialsChanged
                );

                if (isBlocked && !hasCachedTerms) {
                    await this._applyBlockBannerIfNeeded('grades-container', data.data, false);
                    this.hideLoader();
                    if (activeTargetId === 'year-work-tab') {
                        if (this.yearWorkTab) this.yearWorkTab.classList.remove('hidden');
                    }
                    return;
                }

                const contentChanged = !this._isSameContent(prevCached?.data, data.data);
                const mergedData = contentChanged || !prevCached ? data.data : { ...prevCached.data, ...data.data };
                appState.cachedYearWorkData.set(yearId, { data: mergedData, updatedAt: data.updatedAt });

                if (!hasExistingUI || contentChanged) {
                    renderYearWorkGrades(
                        'grades-container',
                        mergedData,
                        (name) => this.searchController.openSubjectByName(name)
                    );
                }
                await this._applyBlockBannerIfNeeded('grades-container', data.data, hasCachedTerms);

                if (yearId === '') {
                    appState.currentYearWorkGrades = mergedData;
                    appState.currentYearWorkCacheTime = data.updatedAt;
                    if (appState.cachedCurrentCourses) {
                        const predEl = document.getElementById('predictor-container');
                        if (contentChanged || !predEl || predEl.children.length === 0) {
                            renderPredictor('predictor-container', appState.currentYearWorkGrades, appState.cachedCurrentCourses);
                        }
                        await this._applyBlockBannerIfNeeded('predictor-container', data.data, hasCachedTerms);
                    }
                }

                const ywYearLabel = this.resolveYearLabel(yearId);
                if (ywYearLabel && (contentChanged || !prevCached)) {
                    this.searchService.addYearWorkData(ywYearLabel, mergedData);
                    appState.attemptedYearWorkYears.add(ywYearLabel);
                }
                if (yearId === '' && ywYearLabel) {
                    appState.currentYearWorkLabel = ywYearLabel;
                }

                appState.yearWorkCacheTime = data.updatedAt;
                if (activeTargetId === 'year-work-tab') {
                    this.updateNavCacheInfo(appState.yearWorkCacheTime, () => this.loadYearWorkGrades(yearId, true));
                    if (force) {
                        if (data.umsOffline) {
                            this.showToast('نظام UMS الرسمي متوقف حالياً — يتم عرض البيانات المحفوظة', 'warning');
                        } else if (data.fallback) {
                            this.showToast('تعذر التحديث من UMS حالياً — يتم عرض البيانات المحفوظة', 'warning');
                        } else if (!isBlocked) {
                            this.showToast(contentChanged ? 'تم تحديث البيانات بنجاح' : 'البيانات محدثة بالفعل', contentChanged ? 'success' : 'info');
                        }
                    }
                }

                this.checkAndUnlockSearch();
                this.hideLoader();
                if (activeTargetId === 'year-work-tab') {
                    if (this.yearWorkTab) this.yearWorkTab.classList.remove('hidden');
                }
                this.syncUmsOfflineUI();
            } else {
                if (data.umsOffline) {
                    const reason = data.umsOfflineReason || 'unreachable';
                    this.setUmsOfflineState(true, reason);
                    if (hasExistingUI) {
                        this.showToast('نظام UMS الرسمي متوقف حالياً — يتم عرض البيانات المحفوظة', 'warning');
                        this.hideLoader();
                        if (activeTargetId === 'year-work-tab' && this.yearWorkTab) {
                            this.yearWorkTab.classList.remove('hidden');
                        }
                        return;
                    }
                    this.renderUmsOfflineEmptyState('grades-container', reason);
                    this.hideLoader();
                    if (activeTargetId === 'year-work-tab' && this.yearWorkTab) {
                        this.yearWorkTab.classList.remove('hidden');
                    }
                    const offlineErr = new Error(data.error || 'نظام UMS الرسمي متوقف حالياً.');
                    offlineErr.isUmsOffline = true;
                    throw offlineErr;
                }
                if (data.passwordResetRequired) {
                    await this._applyBlockBannerIfNeeded('grades-container', data, hasExistingUI);
                    this.hideLoader();
                    if (activeTargetId === 'year-work-tab' && this.yearWorkTab) {
                        this.yearWorkTab.classList.remove('hidden');
                    }
                    return;
                }
                if (data.credentialsChanged) {
                    await this._applyBlockBannerIfNeeded('grades-container', data, hasExistingUI);
                    this.hideLoader();
                    if (activeTargetId === 'year-work-tab' && this.yearWorkTab) {
                        this.yearWorkTab.classList.remove('hidden');
                    }
                    return;
                }
                if (response.status === 401 || response.status === 403) {
                    if (this.logoutCallback) this.logoutCallback();
                } else if (this._isSummerBreak() && !hasExistingUI) {
                    // During summer break, show friendly banner instead of error
                    this.yearWorkSummerBreak = true;
                    renderSummerBreak('grades-container');
                    this.hideLoader();
                    if (activeTargetId === 'year-work-tab') {
                        if (this.yearWorkTab) this.yearWorkTab.classList.remove('hidden');
                    }
                } else {
                    throw new Error(data.error);
                }
            }
        } catch (error) {
            console.error('Failed to load year work grades:', error);
            if (hasExistingUI) {
                this.showToast('تعذر التحديث من UMS حالياً — يتم عرض البيانات المحفوظة', 'warning');
                this.hideLoader();
                if (activeTargetId === 'year-work-tab' && this.yearWorkTab) {
                    this.yearWorkTab.classList.remove('hidden');
                }
                return;
            }
            if (error?.isUmsOffline) {
                throw error;
            }
            if (gradesContainer) {
                const isAr = (localStorage.getItem('ums_culture') || 'ar') === 'ar';
                const errorMsg = error.message || (isAr
                    ? 'نظام UMS الرسمي غير متاح حالياً لعرض درجات أعمال السنة. يرجى المحاولة لاحقاً.'
                    : 'The official UMS is currently down for this functionality. Please try again later.');

                gradesContainer.innerHTML = `
                    <div class="error-state-card" style="text-align: center; padding: 32px 24px; margin: 24px auto; max-width: 500px; background: var(--card-bg); border: 1px solid var(--border-color); border-radius: 8px; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);">
                        <div class="error-icon" style="font-size: 2.5rem; margin-bottom: 16px; color: #ef4444;">⚠️</div>
                        <p style="font-size: 0.95rem; color: #ef4444; line-height: 1.6; margin: 0 0 16px 0; font-weight: 500;">
                            ${errorMsg}
                        </p>
                    </div>
                `;
            }
            this.hideLoader();
            if (activeTargetId === 'year-work-tab') {
                if (this.yearWorkTab) this.yearWorkTab.classList.remove('hidden');
            }
            throw error;
        } finally {
            if (navRevalidateBtn) {
                navRevalidateBtn.classList.remove('spinning');
                navRevalidateBtn.disabled = false;
            }
        }
    }

    /**
     * Loads student total Cumulative GPA scores.
     */
    async loadGPA(force = false) {
        const activeLink = document.querySelector('.sidebar-link.active');
        const activeTargetId = activeLink ? activeLink.getAttribute('data-target') : '';
        const gpaContainer = document.getElementById('gpa-container');

        if (appState.cachedGPAData && !force) {
            const hasCachedYears = Array.isArray(appState.cachedGPAData?.years) && appState.cachedGPAData.years.length > 0;
            renderGPA(
                'gpa-container',
                appState.cachedGPAData,
                (name) => this.searchController.openSubjectByName(name)
            );
            await this._applyBlockBannerIfNeeded('gpa-container', appState.cachedGPAData, hasCachedYears);
            this.searchService.setGPAData(appState.cachedGPAData);
            this.updateNavCacheInfo(appState.gpaCacheTime, () => this.loadGPA(true));
            if (activeTargetId === 'gpa-tab') {
                if (this.gpaTab) this.gpaTab.classList.remove('hidden');
            }
            this.syncUmsOfflineUI();
            return;
        }

        const prevGPA = appState.cachedGPAData;
        const hasExistingUI = Boolean(
            force &&
            prevGPA &&
            Array.isArray(prevGPA.years) &&
            prevGPA.years.length > 0 &&
            gpaContainer &&
            gpaContainer.children.length > 0
        );

        if (!hasExistingUI) {
            this.showLoader();
        }
        const navRevalidateBtn = document.getElementById('nav-revalidate-btn');
        if (force && navRevalidateBtn) {
            navRevalidateBtn.classList.add('spinning');
            navRevalidateBtn.disabled = true;
        }
        try {
            const response = await fetchGPA(force);
            const data = await response.json();

            if (data.umsOffline) {
                this.setUmsOfflineState(true, data.umsOfflineReason || 'unreachable');
            } else if (data.success && !data.cached && !data.fallback && this.umsOffline) {
                this.setUmsOfflineState(false);
            }

            if (data.success) {
                if ((!Array.isArray(data.data?.years) || data.data.years.length === 0) && Array.isArray(prevGPA?.years) && prevGPA.years.length > 0) {
                    data.data.years = prevGPA.years;
                }

                const hasCachedYears = Array.isArray(data.data?.years) && data.data.years.length > 0;
                const isBlocked = Boolean(
                    data.data?.blockedByQuestionnaires ||
                    data.data?.blockedByPayment ||
                    data.data?.passwordResetRequired ||
                    data.data?.credentialsChanged
                );

                if (isBlocked && !hasCachedYears) {
                    await this._applyBlockBannerIfNeeded('gpa-container', data.data, false);
                    this.hideLoader();
                    if (activeTargetId === 'gpa-tab') {
                        if (this.gpaTab) this.gpaTab.classList.remove('hidden');
                    }
                    return;
                }

                const contentChanged = !this._isSameContent(prevGPA, data.data);
                const mergedGPA = contentChanged || !prevGPA ? data.data : { ...prevGPA, ...data.data };
                appState.cachedGPAData = mergedGPA;

                if (!hasExistingUI || contentChanged) {
                    renderGPA(
                        'gpa-container',
                        mergedGPA,
                        (name) => this.searchController.openSubjectByName(name)
                    );
                }
                await this._applyBlockBannerIfNeeded('gpa-container', data.data, hasCachedYears);

                if (contentChanged || !prevGPA) {
                    this.searchService.setGPAData(mergedGPA);
                }
                appState.gpaCacheTime = data.updatedAt;
                if (activeTargetId === 'gpa-tab') {
                    this.updateNavCacheInfo(appState.gpaCacheTime, () => this.loadGPA(true));
                    if (force) {
                        if (data.umsOffline) {
                            this.showToast('نظام UMS الرسمي متوقف حالياً — يتم عرض البيانات المحفوظة', 'warning');
                        } else if (data.fallback) {
                            this.showToast('تعذر التحديث من UMS حالياً — يتم عرض البيانات المحفوظة', 'warning');
                        } else if (!isBlocked) {
                            this.showToast(contentChanged ? 'تم تحديث السجل الأكاديمي بنجاح' : 'السجل الأكاديمي محدث بالفعل', contentChanged ? 'success' : 'info');
                        }
                    }
                }
                this.checkAndUnlockSearch();
                this.hideLoader();
                if (activeTargetId === 'gpa-tab') {
                    if (this.gpaTab) this.gpaTab.classList.remove('hidden');
                }
                this.syncUmsOfflineUI();
            } else {
                if (data.umsOffline) {
                    const reason = data.umsOfflineReason || 'unreachable';
                    this.setUmsOfflineState(true, reason);
                    if (hasExistingUI) {
                        this.showToast('نظام UMS الرسمي متوقف حالياً — يتم عرض البيانات المحفوظة', 'warning');
                        this.hideLoader();
                        if (activeTargetId === 'gpa-tab' && this.gpaTab) {
                            this.gpaTab.classList.remove('hidden');
                        }
                        return;
                    }
                    this.renderUmsOfflineEmptyState('gpa-container', reason);
                    this.hideLoader();
                    if (activeTargetId === 'gpa-tab' && this.gpaTab) {
                        this.gpaTab.classList.remove('hidden');
                    }
                    const offlineErr = new Error(data.error || 'نظام UMS الرسمي متوقف حالياً.');
                    offlineErr.isUmsOffline = true;
                    throw offlineErr;
                }
                if (data.passwordResetRequired) {
                    await this._applyBlockBannerIfNeeded('gpa-container', data, hasExistingUI);
                    this.hideLoader();
                    if (activeTargetId === 'gpa-tab' && this.gpaTab) {
                        this.gpaTab.classList.remove('hidden');
                    }
                    return;
                }
                if (data.credentialsChanged) {
                    await this._applyBlockBannerIfNeeded('gpa-container', data, hasExistingUI);
                    this.hideLoader();
                    if (activeTargetId === 'gpa-tab' && this.gpaTab) {
                        this.gpaTab.classList.remove('hidden');
                    }
                    return;
                }
                if (response.status === 401 || response.status === 403) {
                    if (this.logoutCallback) this.logoutCallback();
                } else {
                    throw new Error(data.error);
                }
            }
        } catch (error) {
            console.error('Failed to load GPA:', error);
            if (hasExistingUI) {
                this.showToast('تعذر التحديث من UMS حالياً — يتم عرض البيانات المحفوظة', 'warning');
                this.hideLoader();
                if (activeTargetId === 'gpa-tab' && this.gpaTab) {
                    this.gpaTab.classList.remove('hidden');
                }
                return;
            }
            throw error;
        } finally {
            if (navRevalidateBtn) {
                navRevalidateBtn.classList.remove('spinning');
                navRevalidateBtn.disabled = false;
            }
        }
    }

    /**
     * Initializes language preferences values and fetches web version.
     */
    async loadSettings() {
        if (this.scheduleController) {
            this.scheduleController.syncSettingsField();
        }
        const cultureSelect = document.getElementById('ums-culture-select');
        if (cultureSelect) {
            const saved = localStorage.getItem('ums_culture') || 'ar';
            cultureSelect.value = saved;

            if (!cultureSelect.dataset.listenerAdded) {
                cultureSelect.dataset.listenerAdded = 'true';
                cultureSelect.addEventListener('change', (e) => {
                    const newLang = e.target.value;
                    localStorage.setItem('ums_culture', newLang);
                    // Reset cache
                    appState.cachedGPAData = null;
                    appState.gpaCacheTime = null;
                    appState.cachedAcademicYears = null;
                    appState.cachedYearWorkData.clear();
                    this.yearWorkFetchPromises.clear();

                    if (this.searchController) {
                        this.searchController.clearSearch();
                        this.searchController.setSearchUnlocked(false);
                    }

                    const gradesContainer = document.getElementById('grades-container');
                    const gpaContainer = document.getElementById('gpa-container');
                    if (gradesContainer) gradesContainer.innerHTML = '';
                    if (gpaContainer) gpaContainer.innerHTML = '';
                });
            }
        }

        const themeSelect = document.getElementById('app-theme-select');
        if (themeSelect) {
            const savedTheme = localStorage.getItem('ums_theme') || (document.body.classList.contains('dark-mode') ? 'dark' : 'light');
            themeSelect.value = savedTheme;

            if (!themeSelect.dataset.listenerAdded) {
                themeSelect.dataset.listenerAdded = 'true';
                themeSelect.addEventListener('change', (e) => {
                    const newTheme = e.target.value;
                    localStorage.setItem('ums_theme', newTheme);
                    if (newTheme === 'dark') {
                        document.body.classList.add('dark-mode');
                    } else {
                        document.body.classList.remove('dark-mode');
                    }

                    // Re-render analytics dynamically if it is currently selected tab
                    const activeLink = document.querySelector('.sidebar-link.active');
                    const activeTargetId = activeLink ? activeLink.getAttribute('data-target') : '';
                    if (activeTargetId === 'analytics-tab' && appState.cachedGPAData && appState.cachedMyAccount) {
                        import('../components/AnalyticsRenderer.js').then(module => {
                            module.renderAnalytics('analytics-container', appState.cachedGPAData, appState.cachedMyAccount);
                        });
                    }
                });
            }
        }

        if (this.appWebVersionSpan) {
            this.appWebVersionSpan.textContent = appState.CURRENT_APP_VERSION;
        }

        if (this.updaterService.native) {
            const info = await this.updaterService.versionInfo().catch(() => null);
            if (info && this.appWebVersionSpan) {
                this.appWebVersionSpan.textContent = `${info.version} (${info.build})`;
                const details = document.getElementById('web-release-info');
                if (details) {
                    const name = info.bundle === 'builtin' ? 'المدمجة' : info.bundle;
                    details.textContent = `نسخة الواجهة: ${name} · الإعدادات: ${info.revision}`;
                    details.classList.remove('hidden');
                }
            }
            return;
        }
        if (this.fetchedVersion) return;
        try {
            const response = await fetch('/api/version');
            const data = await response.json();
            if (data.success) {
                this.fetchedVersion = data.version;
                if (this.appWebVersionSpan) {
                    this.appWebVersionSpan.textContent = this.fetchedVersion;
                }
            }
        } catch (e) {
            console.warn('Failed to fetch app version from API, using local:', e);
        }
    }

    /**
     * Toggles dashboard active visual tab layouts.
     */
    async switchTab(targetId) {
        if (isPendingUmsVerification() && this._isUmsDependentTab(targetId)) {
            if (this.pendingPasswordReset) return this.openPasswordResetModal();
            if (this.pendingCredentialsChanged) return this.openUpdateCredentialsModal();
            this.showToast('ستتاح الدرجات والتحليلات بعد التحقق من حساب UMS. يمكنك استخدام الجدول والإعدادات الآن.', 'info');
            return;
        }
        this._selectTab(targetId);
        return this._loadTab(targetId);
    }

    _selectTab(targetId) {
        this.activeTabId = targetId;
        const isGradesHub = targetId === 'year-work-tab' || targetId === 'gpa-tab';
        const isInsightsHub = targetId === 'predictor-tab' || targetId === 'analytics-tab';

        document.querySelectorAll('.sidebar-link').forEach(btn => btn.classList.remove('active'));
        if (this.gradesSubtabs) this.gradesSubtabs.classList.add('hidden');
        if (this.insightsSubtabs) this.insightsSubtabs.classList.add('hidden');

        if (isGradesHub) {
            this.lastGradesSubtab = targetId;
            if (this.gradesHubBtn) {
                this.gradesHubBtn.classList.add('active');
                this.gradesHubBtn.setAttribute('data-target', targetId);
            }
            if (this.gradesSubtabs) {
                this.gradesSubtabs.classList.remove('hidden');
                this.gradesSubtabs.querySelectorAll('.grades-subtab-btn').forEach((btn) => {
                    const isMatch = btn.getAttribute('data-subtab') === targetId;
                    btn.classList.toggle('active', isMatch);
                    if (isMatch && this.pageTitle) {
                        this.pageTitle.textContent = btn.getAttribute('data-title');
                    }
                });
            }
        } else if (isInsightsHub) {
            this.lastInsightsSubtab = targetId;
            if (this.insightsHubBtn) {
                this.insightsHubBtn.classList.add('active');
                this.insightsHubBtn.setAttribute('data-target', targetId);
            }
            if (this.insightsSubtabs) {
                this.insightsSubtabs.classList.remove('hidden');
                this.insightsSubtabs.querySelectorAll('.grades-subtab-btn').forEach((btn) => {
                    const isMatch = btn.getAttribute('data-subtab') === targetId;
                    btn.classList.toggle('active', isMatch);
                    if (isMatch && this.pageTitle) {
                        this.pageTitle.textContent = btn.getAttribute('data-title');
                    }
                });
            }
        } else {
            const activeLink = document.querySelector(`.sidebar-link[data-target="${targetId}"]`);
            if (activeLink) {
                activeLink.classList.add('active');
                if (this.pageTitle) {
                    this.pageTitle.textContent = activeLink.getAttribute('data-title');
                }
            }
            if (targetId === 'release-notes-tab' && this.settingsTabBtn) {
                this.settingsTabBtn.classList.add('active');
            }
        }

        if (this.errorContainer) this.errorContainer.classList.add('hidden');
        if (this.yearWorkTab) this.yearWorkTab.classList.add('hidden');
        if (this.gpaTab) this.gpaTab.classList.add('hidden');
        if (this.predictorTab) this.predictorTab.classList.add('hidden');
        if (this.analyticsTab) this.analyticsTab.classList.add('hidden');
        if (this.scheduleTab) this.scheduleTab.classList.add('hidden');
        if (this.settingsTab) this.settingsTab.classList.add('hidden');
        if (this.releaseNotesTab) this.releaseNotesTab.classList.add('hidden');
    }

    async _loadTab(targetId) {
        if (targetId === 'year-work-tab') {
            const container = document.getElementById('grades-container');
            if (container && container.children.length === 0) {
                try {
                    await this.loadYearWorkGrades(this.yearSelect ? this.yearSelect.value : '');
                } catch (err) {
                    if (!err?.isUmsOffline) {
                        this.showError(err.message || 'حدث خطأ أثناء جلب الدرجات');
                    }
                }
            } else {
                if (this.yearWorkTab) this.yearWorkTab.classList.remove('hidden');
                this.updateNavCacheInfo(appState.yearWorkCacheTime, () => this.loadYearWorkGrades(this.yearSelect ? this.yearSelect.value : '', true));
            }
        } else if (targetId === 'gpa-tab') {
            const container = document.getElementById('gpa-container');
            if (container && container.children.length === 0) {
                try {
                    await this.loadGPA();
                } catch (err) {
                    if (!err?.isUmsOffline) {
                        this.showError(err.message || 'حدث خطأ أثناء جلب السجل الأكاديمي');
                    }
                }
            } else {
                if (this.gpaTab) this.gpaTab.classList.remove('hidden');
                this.updateNavCacheInfo(appState.gpaCacheTime, () => this.loadGPA(true));
            }
        } else if (targetId === 'schedule-tab') {
            if (this.scheduleTab) this.scheduleTab.classList.remove('hidden');
            if (this.scheduleController) {
                await this.scheduleController.load(false);
            }
        } else if (targetId === 'predictor-tab') {
            await this.loadPredictorData();
        } else if (targetId === 'analytics-tab') {
            await this.loadAnalyticsData();
        } else if (targetId === 'settings-tab') {
            this.hideNavCacheInfo();
            await this.loadSettings();
            if (this.settingsTab) this.settingsTab.classList.remove('hidden');
        } else if (targetId === 'release-notes-tab') {
            this.hideNavCacheInfo();
            if (this.pageTitle) this.pageTitle.textContent = 'سجل التحديثات';
            if (this.releaseNotesTab) {
                this.releaseNotesTab.classList.remove('hidden');
                window.scrollTo({ top: 0, behavior: 'smooth' });
            }
        }

        this.syncUmsOfflineUI();
    }
}
