import { renderScheduleOnboarding, renderScheduleView } from '../components/ScheduleRenderer.js';

/**
 * ScheduleController - Orchestrates the Schedule tab lifecycle,
 * per-account Student ID onboarding/editing, filters, and cache/refresh sync.
 */
export class ScheduleController {
    constructor(scheduleService, dashboardController) {
        this.scheduleService = scheduleService;
        this.dashboard = dashboardController;
        this.container = document.getElementById('schedule-container');
        this.activeFilter = 'all';
        this.viewMode = 'list';
        const now = new Date();
        this.calendarYear = now.getFullYear();
        this.calendarMonth = now.getMonth();
        this.selectedDateKey = null;
        this.lastResult = null;
    }

    init() {
        window.addEventListener('online', () => {
            if (this.dashboard.activeTabId === 'schedule-tab' &&
                (this.lastResult?.offline || this.container?.querySelector('#schedule-retry-btn'))) {
                void this.load(false);
            }
        });
        const settingsSaveBtn = document.getElementById('settings-student-id-save');
        const settingsInput = document.getElementById('settings-student-id-input');
        if (settingsSaveBtn && settingsInput) {
            settingsSaveBtn.addEventListener('click', async () => {
                await this.saveStudentIdFromSettings(settingsInput.value);
            });
        }
    }

    syncSettingsField() {
        const settingsInput = document.getElementById('settings-student-id-input');
        if (settingsInput) {
            settingsInput.value = this.scheduleService.getStudentIdForCurrentAccount();
        }
    }

    async saveStudentIdFromSettings(rawId) {
        try {
            const normalized = this.scheduleService.setStudentIdForCurrentAccount(rawId);
            this.syncSettingsField();
            this.lastResult = null;
            this.dashboard.showToast(`تم حفظ الرقم الأكاديمي: ${normalized}`, 'success');
        } catch (err) {
            this.dashboard.showToast(err.message || 'رقم أكاديمي غير صالح', 'warning');
        }
    }

    async load(forceRefresh = false) {
        if (!this.container) {
            this.container = document.getElementById('schedule-container');
        }
        if (!this.container) return;

        const studentId = this.scheduleService.getStudentIdForCurrentAccount();
        if (this.lastResult && this.lastResult.studentId !== studentId) this.reset();
        if (!studentId) {
            this.dashboard.hideNavCacheInfo();
            renderScheduleOnboarding(this.container, async (enteredId) => {
                try {
                    this.scheduleService.setStudentIdForCurrentAccount(enteredId);
                    this.syncSettingsField();
                    await this.load(true);
                } catch (err) {
                    renderScheduleOnboarding(this.container, async (retryId) => {
                        try {
                            this.scheduleService.setStudentIdForCurrentAccount(retryId);
                            this.syncSettingsField();
                            await this.load(true);
                        } catch (e2) {
                            this.dashboard.showToast(e2.message, 'warning');
                        }
                    }, err.message);
                }
            });
            return;
        }

        const cached = this.scheduleService.getCachedSchedule(studentId);
        if (cached && !this.lastResult) {
            this.lastResult = {
                studentId,
                events: cached.events || [],
                fetchedAt: cached.fetchedAt,
                previousSeenAt: cached.lastSeenAt
            };
            this._renderCurrent();
        } else if (!cached && !this.lastResult) {
            this.container.innerHTML = `
                <div class="schedule-loading">
                    <div class="spinner"></div>
                    <p>جاري تحميل الجدول...</p>
                </div>`;
        }

        const navRevalidateBtn = document.getElementById('nav-revalidate-btn');
        if (forceRefresh && navRevalidateBtn) {
            navRevalidateBtn.classList.add('spinning');
            navRevalidateBtn.disabled = true;
        }

        try {
            const result = await this.scheduleService.getSchedule(studentId, forceRefresh);
            if (studentId !== this.scheduleService.getStudentIdForCurrentAccount()) return;
            this.lastResult = result;

            // Keep caching, ETag 304, cooldowns, and rate limits completely silent behind the UI.
            // Never alarm the user with cache/cooldown/rate-limit banners when their schedule is already displayed.
            if (forceRefresh && !result.fromCache && result.changed) {
                this.dashboard.showToast('تم تحديث الجدول', 'success');
            }

            this._renderCurrent('');
            this.dashboard.updateNavCacheInfo(result.fetchedAt, () => this.load(true));
            this.scheduleService.markScheduleSeen(studentId);
        } catch {
            if (studentId !== this.scheduleService.getStudentIdForCurrentAccount() || this.lastResult) return;
            this.dashboard.hideNavCacheInfo();
            this.container.innerHTML = `
                <div class="error-container">
                    <p>تم حفظ رقمك الأكاديمي. تعذّر تحميل الجدول الآن. تحقق من اتصالك بالإنترنت أو أعد المحاولة لاحقاً.</p>
                    <button type="button" id="schedule-retry-btn" class="secondary-btn">إعادة المحاولة</button>
                </div>`;
            const retryBtn = document.getElementById('schedule-retry-btn');
            if (retryBtn) {
                retryBtn.addEventListener('click', () => this.load(true));
            }
        } finally {
            if (navRevalidateBtn) {
                navRevalidateBtn.classList.remove('spinning');
                navRevalidateBtn.disabled = false;
            }
        }
    }

    _ensureCalendarCursor() {
        if (this.selectedDateKey) return;
        const events = this.lastResult?.events || [];
        const nowMs = Date.now();
        const nextEv = events.find((ev) => new Date(ev.starts_at).getTime() >= nowMs) || events[0];
        const refDate = nextEv ? new Date(nextEv.starts_at) : new Date();
        if (!isNaN(refDate.getTime())) {
            this.calendarYear = refDate.getFullYear();
            this.calendarMonth = refDate.getMonth();
            const y = refDate.getFullYear();
            const m = String(refDate.getMonth() + 1).padStart(2, '0');
            const d = String(refDate.getDate()).padStart(2, '0');
            this.selectedDateKey = `${y}-${m}-${d}`;
        }
    }

    _renderCurrent(bannerNotice = '') {
        if (!this.lastResult || !this.container) return;
        this._ensureCalendarCursor();
        renderScheduleView(this.container, {
            studentId: this.lastResult.studentId,
            events: this.lastResult.events,
            activeFilter: this.activeFilter,
            viewMode: this.viewMode,
            calendarYear: this.calendarYear,
            calendarMonth: this.calendarMonth,
            selectedDateKey: this.selectedDateKey,
            previousSeenAt: this.lastResult.previousSeenAt,
            bannerNotice,
            onFilterChange: (filterId) => {
                this.activeFilter = filterId;
                this._renderCurrent(bannerNotice);
            },
            onViewModeChange: (mode) => {
                this.viewMode = mode;
                this._renderCurrent(bannerNotice);
            },
            onMonthChange: (delta) => {
                const next = new Date(this.calendarYear, this.calendarMonth + delta, 1);
                this.calendarYear = next.getFullYear();
                this.calendarMonth = next.getMonth();
                this.selectedDateKey = `${this.calendarYear}-${String(this.calendarMonth + 1).padStart(2, '0')}-01`;
                this._renderCurrent(bannerNotice);
            },
            onSelectDate: (dateKey) => {
                this.selectedDateKey = dateKey;
                this._renderCurrent(bannerNotice);
            },
            onEditStudentId: () => {
                this.dashboard.switchTab('settings-tab');
                const input = document.getElementById('settings-student-id-input');
                if (input) setTimeout(() => input.focus(), 120);
            }
        });
    }

    reset() {
        this.lastResult = null;
        this.activeFilter = 'all';
        this.viewMode = 'list';
        this.selectedDateKey = null;
        if (this.container) {
            this.container.innerHTML = '';
        }
    }
}
