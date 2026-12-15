import { fetchAcademicYears, fetchYearWorkGrades, fetchGPA, fetchCurrentCourses, fetchMyAccountInfo } from '../api.js';
import { setToken, saveAccount, getSavedAccounts } from '../auth.js';
import { appState } from '../services/AppState.js';
import { renderYearWorkGrades, renderSummerBreak } from '../components/YearWorkRenderer.js';
import { renderGPA } from '../components/GPARenderer.js';
import { renderPredictor } from '../components/PredictorRenderer.js';
import { renderQuestionnaireBlock, renderPaymentBlock, renderPasswordResetBlock } from '../components/QuestionnaireRenderer.js';
import { TextNormalizer } from '../utils/TextNormalizer.js';

/**
 * DashboardController - Orchestrates academic year selections, tab views,
 * background data prefetching, cache timing sync, and main panels rendering.
 */
export class DashboardController {
    constructor(searchService, updaterService, logoutCallback, searchController, passwordResetController = null) {
        this.searchService = searchService;
        this.updaterService = updaterService;
        this.logoutCallback = logoutCallback;
        this.searchController = searchController;
        this.passwordResetController = passwordResetController;

        this.loader = document.getElementById('loader');
        this.errorContainer = document.getElementById('error-container');
        this.errorMessage = document.getElementById('error-message');
        this.retryBtn = document.getElementById('retry-btn');

        this.yearSelect = document.getElementById('year-select');

        this.yearWorkTab = document.getElementById('year-work-tab');
        this.gpaTab = document.getElementById('gpa-tab');
        this.predictorTab = document.getElementById('predictor-tab');
        this.analyticsTab = document.getElementById('analytics-tab');
        this.settingsTab = document.getElementById('settings-tab');
        this.releaseNotesTab = document.getElementById('release-notes-tab');
        this.appWebVersionSpan = document.getElementById('app-web-version');
        this.pageTitle = document.getElementById('page-title');

        this.yearWorkTabBtn = document.querySelector('[data-target="year-work-tab"]');
        this.gpaTabBtn = document.querySelector('[data-target="gpa-tab"]');
        this.predictorTabBtn = document.querySelector('[data-target="predictor-tab"]');
        this.analyticsTabBtn = document.querySelector('[data-target="analytics-tab"]');
        this.settingsTabBtn = document.querySelector('[data-target="settings-tab"]');

        this.fetchedVersion = null;
        this.yearWorkSummerBreak = false;
        this.yearWorkFetchPromises = new Map();
        this.pendingPasswordReset = null;
        this.passwordResetPrompted = false;
    }

    _resolveCurrentPassword(username) {
        try {
            const rawCreds = localStorage.getItem('ums_credentials');
            if (rawCreds) {
                const parsed = JSON.parse(rawCreds);
                if (parsed?.password && (!username || !parsed.username || parsed.username === username)) {
                    return parsed.password;
                }
            }
        } catch (e) {}

        if (username) {
            const saved = getSavedAccounts().find((acc) => acc.username === username);
            if (saved?.password) return saved.password;
        }
        return null;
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
        const currentPassword = this._resolveCurrentPassword(username);

        this.passwordResetController.open({
            resetSessionId: this.pendingPasswordReset.resetSessionId,
            resetInfo: this.pendingPasswordReset.resetInfo,
            username,
            currentPassword,
            mode: 'dashboard',
            onSuccess: async ({ token, username: resolvedUser, newPassword }) => {
                if (token) setToken(token);
                const finalUser = resolvedUser || username;
                if (finalUser && newPassword) {
                    saveAccount(finalUser, newPassword);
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
        appState.cachedAcademicYears = null;
        appState.cachedYearWorkData.clear();
        appState.cachedGPAData = null;
        appState.cachedCurrentCourses = null;
        appState.cachedMyAccount = null;
        this.yearWorkFetchPromises.clear();

        await this.loadAcademicYears();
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
    init() {
        if (this.yearWorkTabBtn) this.yearWorkTabBtn.addEventListener('click', () => this.switchTab('year-work-tab'));
        if (this.gpaTabBtn) this.gpaTabBtn.addEventListener('click', () => this.switchTab('gpa-tab'));
        if (this.predictorTabBtn) this.predictorTabBtn.addEventListener('click', () => this.switchTab('predictor-tab'));
        if (this.analyticsTabBtn) this.analyticsTabBtn.addEventListener('click', () => this.switchTab('analytics-tab'));
        if (this.settingsTabBtn) this.settingsTabBtn.addEventListener('click', () => this.switchTab('settings-tab'));

        if (this.yearSelect) {
            this.yearSelect.addEventListener('change', async (e) => {
                try {
                    await this.loadYearWorkGrades(e.target.value);
                } catch (error) {
                    this.showError(error.message || 'حدث خطأ أثناء جلب الدرجات');
                }
            });
        }

        if (this.retryBtn) {
            this.retryBtn.addEventListener('click', () => {
                if (this.yearWorkTabBtn && this.yearWorkTabBtn.classList.contains('active')) {
                    this.initializeDashboard();
                } else {
                    this.switchTab('gpa-tab');
                }
            });
        }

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
        this.yearWorkFetchPromises.clear();
        this.pendingPasswordReset = null;
        this.passwordResetPrompted = false;
        if (appState.attemptedYearWorkYears) {
            appState.attemptedYearWorkYears.clear();
        }
        const gradesContainer = document.getElementById('grades-container');
        const gpaContainer = document.getElementById('gpa-container');
        if (gradesContainer) gradesContainer.innerHTML = '';
        if (gpaContainer) gpaContainer.innerHTML = '';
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
     * Boots up dashboard and kicks off parallel requests for fast initialization with percentage loading bar.
     * Each task is isolated so that one failure doesn't crash the entire dashboard.
     */
    async initializeDashboard() {
        this.isInitialLoading = true;
        this.yearWorkSummerBreak = false;
        
        const progressContainer = document.getElementById('loader-progress-container');
        const progressBar = document.getElementById('loader-progress-bar');
        const progressText = document.getElementById('loader-progress-text');
        const loaderTextElement = document.getElementById('loader-text');
        
        if (this.loader) this.loader.classList.remove('hidden');
        if (progressContainer) progressContainer.classList.remove('hidden');
        if (progressBar) progressBar.style.width = '0%';
        if (progressText) progressText.textContent = '0%';
        if (loaderTextElement) loaderTextElement.textContent = 'جاري تهيئة البيانات...';
        
        let completed = 0;
        const total = 4;
        let task1Failed = false;
        let task2Failed = false;
        let task3Failed = false;
        
        const updateProgress = () => {
            completed++;
            const pct = Math.round((completed / total) * 100);
            if (progressBar) progressBar.style.width = `${pct}%`;
            if (progressText) progressText.textContent = `${pct}%`;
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
                // If we are in summer break, show the summer banner instead of an error
                if (this._isSummerBreak()) {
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
                if (data.success) {
                    appState.cachedCurrentCourses = data.data;
                    appState.currentCoursesCacheTime = data.updatedAt;
                } else if (data.passwordResetRequired) {
                    this.handlePasswordResetRequired(data);
                }
            } catch (err) {
                console.warn('Initial current courses fetch failed:', err);
            }
            updateProgress();
        })();

        // Fire all tasks concurrently — none will throw
        await Promise.all([task1, task2, task3, task4]);

        this.isInitialLoading = false;
        this.hideLoader();
        if (progressContainer) progressContainer.classList.add('hidden');

        // If both critical tasks (year work + GPA) failed, show error (unless password reset or summer break handled it)
        if (task2Failed && task3Failed && !this.yearWorkSummerBreak && !this.pendingPasswordReset) {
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
        if (!task1Failed) {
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
        if (appState.cachedAcademicYears && Array.isArray(appState.cachedAcademicYears)) {
            const yearsToFetch = appState.cachedAcademicYears.filter(
                (year) => year && year.Value !== '' && !appState.cachedYearWorkData.has(year.Value)
            );

            // Fetch in small parallel batches of 3 for fast indexing without overloading UMS
            const batchSize = 3;
            for (let i = 0; i < yearsToFetch.length; i += batchSize) {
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
     */
    async loadAcademicYears() {
        if (appState.cachedAcademicYears) return;

        try {
            const data = await fetchAcademicYears();
            if (data.success) {
                appState.cachedAcademicYears = data.data;
                if (this.yearSelect) {
                    this.yearSelect.innerHTML = '';

                    if (Array.isArray(appState.cachedAcademicYears) && appState.cachedAcademicYears.length > 0) {
                        appState.cachedAcademicYears.forEach(year => {
                            const option = document.createElement('option');
                            option.value = year.Value;
                            option.textContent = year.Text;
                            if (year.Selected) option.selected = true;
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
                }
                console.warn('Academic years fetch returned error:', data.error);
                if (this.yearSelect) {
                    this.yearSelect.innerHTML = '<option value="">غير متاح حالياً</option>';
                    this.yearSelect.disabled = true;
                }
            }
        } catch (error) {
            console.warn('Academic years fetch failed:', error);
            if (this.yearSelect) {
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
        if (!payload) return;
        if (payload.passwordResetRequired) {
            renderPasswordResetBlock(containerId, {
                hasCachedData,
                onOpenReset: () => this.openPasswordResetModal()
            });
            this.handlePasswordResetRequired(payload);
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

        this.showLoader();
        const navRevalidateBtn = document.getElementById('nav-revalidate-btn');
        if (force && navRevalidateBtn) {
            navRevalidateBtn.classList.add('spinning');
            navRevalidateBtn.disabled = true;
        }
        try {
            // Fetch Year Work
            const response = await fetchYearWorkGrades('', force);
            const data = await response.json();

            // Fetch Current Courses
            const coursesRes = await fetchCurrentCourses(force);
            const coursesData = await coursesRes.json();

            // Fetch GPA (needed for calculations)
            if (!appState.cachedGPAData) {
                await this.loadGPA(force);
            }

            if (data.success && coursesData.success) {
                appState.cachedCurrentCourses = coursesData.data;
                appState.currentCoursesCacheTime = coursesData.updatedAt;

                if ((!Array.isArray(data.data?.terms) || data.data.terms.length === 0) && Array.isArray(appState.currentYearWorkGrades?.terms) && appState.currentYearWorkGrades.terms.length > 0) {
                    data.data.terms = appState.currentYearWorkGrades.terms;
                }

                const hasCachedTerms = Array.isArray(data.data?.terms) && data.data.terms.length > 0;
                const isBlocked = Boolean(data.data?.blockedByQuestionnaires || data.data?.blockedByPayment);

                if (isBlocked && !hasCachedTerms) {
                    await this._applyBlockBannerIfNeeded('predictor-container', data.data, false);
                    this.hideLoader();
                    if (activeTargetId === 'predictor-tab') {
                        if (this.predictorTab) this.predictorTab.classList.remove('hidden');
                    }
                    return;
                }

                appState.currentYearWorkGrades = data.data;
                appState.currentYearWorkCacheTime = data.updatedAt;

                appState.cachedYearWorkData.set('', { data: data.data, updatedAt: data.updatedAt });

                renderPredictor('predictor-container', appState.currentYearWorkGrades, appState.cachedCurrentCourses);
                await this._applyBlockBannerIfNeeded('predictor-container', appState.currentYearWorkGrades, hasCachedTerms);

                if (this.yearSelect && !this.yearSelect.value) {
                    renderYearWorkGrades(
                        'grades-container',
                        data.data,
                        (name) => this.searchController.openSubjectByName(name)
                    );
                    await this._applyBlockBannerIfNeeded('grades-container', data.data, hasCachedTerms);
                    appState.yearWorkCacheTime = data.updatedAt;
                }

                const ywYearLabel = this.resolveYearLabel('');
                if (ywYearLabel) {
                    this.searchService.addYearWorkData(ywYearLabel, data.data);
                    appState.currentYearWorkLabel = ywYearLabel;
                    appState.attemptedYearWorkYears.add(ywYearLabel);
                }

                if (activeTargetId === 'predictor-tab') {
                    this.updateNavCacheInfo(appState.currentYearWorkCacheTime, () => this.loadPredictorData(true));
                }

                this.hideLoader();
                if (activeTargetId === 'predictor-tab') {
                    if (this.predictorTab) this.predictorTab.classList.remove('hidden');
                }
            } else {
                if (data.passwordResetRequired || coursesData.passwordResetRequired) {
                    const resetPayload = data.passwordResetRequired ? data : coursesData;
                    await this._applyBlockBannerIfNeeded('predictor-container', resetPayload, false);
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
            const container = document.getElementById('predictor-container');
            if (container) {
                const isAr = (localStorage.getItem('ums_culture') || 'ar') === 'ar';
                const errorMsg = error.message || (isAr 
                    ? 'نظام UMS الرسمي غير متاح حالياً لعرض درجات أعمال السنة. يرجى المحاولة لاحقاً.' 
                    : 'The official UMS is currently down for this functionality. Please try again later.');
                
                container.innerHTML = `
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

        this.showLoader();
        const navRevalidateBtn = document.getElementById('nav-revalidate-btn');
        if (force && navRevalidateBtn) {
            navRevalidateBtn.classList.add('spinning');
            navRevalidateBtn.disabled = true;
        }

        try {
            // Ensure GPA is loaded since analytics heavily rely on it
            if (!appState.cachedGPAData || force) {
                await this.loadGPA(force);
            }

            // Fetch My Account Info
            const accountRes = await fetchMyAccountInfo(force);
            const accountData = await accountRes.json();

            if (accountData.success) {
                appState.cachedMyAccount = accountData.data;
                appState.myAccountCacheTime = accountData.updatedAt;

                import('../components/AnalyticsRenderer.js').then(module => {
                    module.renderAnalytics('analytics-container', appState.cachedGPAData, appState.cachedMyAccount);
                });

                if (activeTargetId === 'analytics-tab') {
                    this.updateNavCacheInfo(appState.myAccountCacheTime, () => this.loadAnalyticsData(true));
                }

                this.hideLoader();
                if (activeTargetId === 'analytics-tab') {
                    if (this.analyticsTab) this.analyticsTab.classList.remove('hidden');
                }
            } else {
                if (accountData.passwordResetRequired) {
                    await this._applyBlockBannerIfNeeded('analytics-container', accountData, false);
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
            const container = document.getElementById('analytics-container');
            if (container) {
                container.innerHTML = `<div class="error-state">حدث خطأ أثناء تحميل البيانات: ${error.message}</div>`;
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
            return;
        }

        this.showLoader();
        const navRevalidateBtn = document.getElementById('nav-revalidate-btn');
        if (force && navRevalidateBtn) {
            navRevalidateBtn.classList.add('spinning');
            navRevalidateBtn.disabled = true;
        }
        try {
            const response = await fetchYearWorkGrades(yearId, force);
            const data = await response.json();

            if (data.success) {
                const prevCached = appState.cachedYearWorkData.get(yearId);
                if ((!Array.isArray(data.data?.terms) || data.data.terms.length === 0) && Array.isArray(prevCached?.data?.terms) && prevCached.data.terms.length > 0) {
                    data.data.terms = prevCached.data.terms;
                }

                const hasCachedTerms = Array.isArray(data.data?.terms) && data.data.terms.length > 0;
                const isBlocked = Boolean(data.data?.blockedByQuestionnaires || data.data?.blockedByPayment);

                if (isBlocked && !hasCachedTerms) {
                    await this._applyBlockBannerIfNeeded('grades-container', data.data, false);
                    this.hideLoader();
                    if (activeTargetId === 'year-work-tab') {
                        if (this.yearWorkTab) this.yearWorkTab.classList.remove('hidden');
                    }
                    return;
                }

                appState.cachedYearWorkData.set(yearId, { data: data.data, updatedAt: data.updatedAt });

                renderYearWorkGrades(
                    'grades-container',
                    data.data,
                    (name) => this.searchController.openSubjectByName(name)
                );
                await this._applyBlockBannerIfNeeded('grades-container', data.data, hasCachedTerms);

                if (yearId === '') {
                    appState.currentYearWorkGrades = data.data;
                    appState.currentYearWorkCacheTime = data.updatedAt;
                    if (appState.cachedCurrentCourses) {
                        renderPredictor('predictor-container', appState.currentYearWorkGrades, appState.cachedCurrentCourses);
                        await this._applyBlockBannerIfNeeded('predictor-container', appState.currentYearWorkGrades, hasCachedTerms);
                    }
                }

                const ywYearLabel = this.resolveYearLabel(yearId);
                if (ywYearLabel) {
                    this.searchService.addYearWorkData(ywYearLabel, data.data);
                    appState.attemptedYearWorkYears.add(ywYearLabel);
                }
                if (yearId === '' && ywYearLabel) {
                    appState.currentYearWorkLabel = ywYearLabel;
                }

                appState.yearWorkCacheTime = data.updatedAt;
                if (activeTargetId === 'year-work-tab') {
                    this.updateNavCacheInfo(appState.yearWorkCacheTime, () => this.loadYearWorkGrades(yearId, true));
                }

                this.checkAndUnlockSearch();
                this.hideLoader();
                if (activeTargetId === 'year-work-tab') {
                    if (this.yearWorkTab) this.yearWorkTab.classList.remove('hidden');
                }
            } else {
                if (data.passwordResetRequired) {
                    await this._applyBlockBannerIfNeeded('grades-container', data, false);
                    this.hideLoader();
                    if (activeTargetId === 'year-work-tab' && this.yearWorkTab) {
                        this.yearWorkTab.classList.remove('hidden');
                    }
                    return;
                }
                if (response.status === 401 || response.status === 403) {
                    if (this.logoutCallback) this.logoutCallback();
                } else if (this._isSummerBreak()) {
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
            const container = document.getElementById('grades-container');
            if (container) {
                const isAr = (localStorage.getItem('ums_culture') || 'ar') === 'ar';
                const errorMsg = error.message || (isAr 
                    ? 'نظام UMS الرسمي غير متاح حالياً لعرض درجات أعمال السنة. يرجى المحاولة لاحقاً.' 
                    : 'The official UMS is currently down for this functionality. Please try again later.');
                
                container.innerHTML = `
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
            return;
        }

        this.showLoader();
        const navRevalidateBtn = document.getElementById('nav-revalidate-btn');
        if (force && navRevalidateBtn) {
            navRevalidateBtn.classList.add('spinning');
            navRevalidateBtn.disabled = true;
        }
        try {
            const response = await fetchGPA(force);
            const data = await response.json();

            if (data.success) {
                if ((!Array.isArray(data.data?.years) || data.data.years.length === 0) && Array.isArray(appState.cachedGPAData?.years) && appState.cachedGPAData.years.length > 0) {
                    data.data.years = appState.cachedGPAData.years;
                }

                const hasCachedYears = Array.isArray(data.data?.years) && data.data.years.length > 0;
                const isBlocked = Boolean(data.data?.blockedByQuestionnaires || data.data?.blockedByPayment);

                if (isBlocked && !hasCachedYears) {
                    await this._applyBlockBannerIfNeeded('gpa-container', data.data, false);
                    this.hideLoader();
                    if (activeTargetId === 'gpa-tab') {
                        if (this.gpaTab) this.gpaTab.classList.remove('hidden');
                    }
                    return;
                }

                appState.cachedGPAData = data.data;
                renderGPA(
                    'gpa-container',
                    data.data,
                    (name) => this.searchController.openSubjectByName(name)
                );
                await this._applyBlockBannerIfNeeded('gpa-container', data.data, hasCachedYears);
                this.searchService.setGPAData(data.data);
                appState.gpaCacheTime = data.updatedAt;
                if (activeTargetId === 'gpa-tab') {
                    this.updateNavCacheInfo(appState.gpaCacheTime, () => this.loadGPA(true));
                }
                this.checkAndUnlockSearch();
                this.hideLoader();
                if (activeTargetId === 'gpa-tab') {
                    if (this.gpaTab) this.gpaTab.classList.remove('hidden');
                }
            } else {
                if (data.passwordResetRequired) {
                    await this._applyBlockBannerIfNeeded('gpa-container', data, false);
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
        document.querySelectorAll('.sidebar-link').forEach(btn => btn.classList.remove('active'));
        const activeLink = document.querySelector(`[data-target="${targetId}"]`);
        if (activeLink) {
            activeLink.classList.add('active');
            if (this.pageTitle) {
                this.pageTitle.textContent = activeLink.getAttribute('data-title');
            }
        }

        if (this.errorContainer) this.errorContainer.classList.add('hidden');
        if (this.yearWorkTab) this.yearWorkTab.classList.add('hidden');
        if (this.gpaTab) this.gpaTab.classList.add('hidden');
        if (this.predictorTab) this.predictorTab.classList.add('hidden');
        if (this.analyticsTab) this.analyticsTab.classList.add('hidden');
        if (this.settingsTab) this.settingsTab.classList.add('hidden');
        if (this.releaseNotesTab) this.releaseNotesTab.classList.add('hidden');

        if (targetId === 'year-work-tab') {
            const container = document.getElementById('grades-container');
            if (container && container.children.length === 0) {
                await this.loadYearWorkGrades(this.yearSelect ? this.yearSelect.value : '');
            } else {
                if (this.yearWorkTab) this.yearWorkTab.classList.remove('hidden');
                this.updateNavCacheInfo(appState.yearWorkCacheTime, () => this.loadYearWorkGrades(this.yearSelect ? this.yearSelect.value : '', true));
            }
        } else if (targetId === 'gpa-tab') {
            const container = document.getElementById('gpa-container');
            if (container && container.children.length === 0) {
                await this.loadGPA();
            } else {
                if (this.gpaTab) this.gpaTab.classList.remove('hidden');
                this.updateNavCacheInfo(appState.gpaCacheTime, () => this.loadGPA(true));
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
            if (this.settingsTabBtn) this.settingsTabBtn.classList.add('active');
            if (this.pageTitle) this.pageTitle.textContent = 'سجل التحديثات';
            if (this.releaseNotesTab) {
                this.releaseNotesTab.classList.remove('hidden');
                window.scrollTo({ top: 0, behavior: 'smooth' });
            }
        }
    }
}
