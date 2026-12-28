import { appState } from '../services/AppState.js';

/**
 * ScheduleRenderer - Renders the Student ID onboarding card, filter chips,
 * upcoming schedule timeline with countdowns/badges, and 7-day past events.
 */

const TYPE_META = {
    final:      { label: 'فاينال',     cls: 'type-final' },
    midterm:    { label: 'ميدتيرم',    cls: 'type-midterm' },
    quiz:       { label: 'كويز',       cls: 'type-quiz' },
    practical:  { label: 'عملي',       cls: 'type-practical' },
    discussion: { label: 'مناقشة',     cls: 'type-discussion' },
    deadline:   { label: 'تسليم',      cls: 'type-deadline' },
    other:      { label: 'أخرى',       cls: 'type-other' }
};

const FILTER_GROUPS = {
    all:         () => true,
    exams:       (ev) => ev.type === 'midterm' || ev.type === 'final',
    quizzes:     (ev) => ev.type === 'quiz',
    practicals:  (ev) => ev.type === 'practical' || ev.type === 'discussion' || ev.type === 'deadline'
};

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function formatArabicDate(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleDateString('ar-EG', {
        weekday: 'long',
        month: 'short',
        day: 'numeric'
    });
}

function formatArabicTime(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('ar-EG', {
        hour: 'numeric',
        minute: '2-digit',
        hour12: true
    });
}

function getCountdownInfo(startsAtIso, endsAtIso, nowMs) {
    const startMs = new Date(startsAtIso).getTime();
    const endMs = endsAtIso ? new Date(endsAtIso).getTime() : startMs;
    if (isNaN(startMs)) return { label: '', isPast: false, isLive: false };

    if (nowMs > endMs) {
        return { label: 'منتهي', isPast: true, isLive: false };
    }
    if (nowMs >= startMs && nowMs <= endMs) {
        return { label: 'الآن', isPast: false, isLive: true };
    }

    const diffMs = startMs - nowMs;
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMs / 3600000);
    const diffDays = Math.floor(diffMs / 86400000);

    const startDay = new Date(startMs);
    const today = new Date(nowMs);
    const sameDay =
        startDay.getFullYear() === today.getFullYear() &&
        startDay.getMonth() === today.getMonth() &&
        startDay.getDate() === today.getDate();

    const tomorrow = new Date(today);
    tomorrow.setDate(today.getDate() + 1);
    const isTomorrow =
        startDay.getFullYear() === tomorrow.getFullYear() &&
        startDay.getMonth() === tomorrow.getMonth() &&
        startDay.getDate() === tomorrow.getDate();

    if (diffMins < 60) return { label: `بعد ${Math.max(1, diffMins)} دقيقة`, isPast: false, isLive: false };
    if (sameDay) return { label: `اليوم · بعد ${diffHours} ساعة`, isPast: false, isLive: false };
    if (isTomorrow) return { label: 'غداً', isPast: false, isLive: false };
    if (diffDays <= 7) return { label: `بعد ${diffDays} أيام`, isPast: false, isLive: false };
    return { label: `بعد ${diffDays} يوم`, isPast: false, isLive: false };
}

export function renderScheduleOnboarding(container, onSubmit, errorMsg = '') {
    if (!container) return;
    container.innerHTML = `
        <div class="schedule-onboarding-card">
            <div class="schedule-onboarding-icon">
                <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
                    <line x1="16" y1="2" x2="16" y2="6"></line>
                    <line x1="8" y1="2" x2="8" y2="6"></line>
                    <line x1="3" y1="10" x2="21" y2="10"></line>
                </svg>
            </div>
            <h2>الجدول والمواعيد</h2>
            <p class="schedule-onboarding-desc">
                أدخل <strong>الرقم الأكاديمي (Student ID)</strong> الخاص بك لعرض مواعيد الكويزات، الميدتيرم، الفاينال، العملي والمناقشات.
                يمكنك تعديله لاحقاً من الإعدادات.
            </p>
            <form id="schedule-onboarding-form" class="schedule-onboarding-form">
                <input
                    type="text"
                    id="schedule-onboarding-id-input"
                    inputmode="numeric"
                    dir="ltr"
                    placeholder="مثال: 2024170000"
                    required
                />
                <div id="schedule-onboarding-error" class="login-error ${errorMsg ? '' : 'hidden'}">${escapeHtml(errorMsg)}</div>
                <button type="submit" class="primary-btn">حفظ وعرض الجدول</button>
            </form>
        </div>
    `;

    const form = document.getElementById('schedule-onboarding-form');
    const input = document.getElementById('schedule-onboarding-id-input');
    if (form && input && typeof onSubmit === 'function') {
        form.addEventListener('submit', (e) => {
            e.preventDefault();
            onSubmit(input.value);
        });
    }
}

function renderEventCard(ev, nowMs, previousSeenMs) {
    const typeInfo = TYPE_META[ev.type] || TYPE_META.other;
    const isCancelled = ev.status === 'cancelled';
    const countdown = getCountdownInfo(ev.starts_at, ev.ends_at, nowMs);

    const updatedMs = ev.updated_at ? new Date(ev.updated_at).getTime() : 0;
    const isNewOrUpdated = previousSeenMs && updatedMs > previousSeenMs;

    const startTimeStr = formatArabicTime(ev.starts_at);
    const endTimeStr = ev.ends_at ? formatArabicTime(ev.ends_at) : '';
    const timeRange = endTimeStr ? `${startTimeStr} - ${endTimeStr}` : startTimeStr;

    const chips = [];
    if (ev.location) chips.push({ label: 'المكان', value: ev.location });
    if (ev.committee) chips.push({ label: 'اللجنة', value: ev.committee });
    if (ev.seat) chips.push({ label: 'رقم الجلوس', value: ev.seat });
    if (ev.section) chips.push({ label: 'السكشن', value: ev.section });

    const chipsHtml = chips.map((c) => `
        <div class="schedule-meta-chip">
            <span class="meta-chip-label">${escapeHtml(c.label)}:</span>
            <strong class="meta-chip-value">${escapeHtml(c.value)}</strong>
        </div>
    `).join('');

    return `
        <article class="schedule-event-card ${isCancelled ? 'is-cancelled' : ''} ${countdown.isLive && !isCancelled ? 'is-live' : ''}">
            <div class="schedule-card-top">
                <div class="schedule-card-badges">
                    <span class="schedule-type-badge ${typeInfo.cls}">${typeInfo.label}</span>
                    ${isCancelled ? '<span class="schedule-status-badge cancelled">ملغي</span>' : ''}
                    ${!isCancelled && countdown.label ? `<span class="schedule-countdown-badge ${countdown.isLive ? 'live' : ''}">${escapeHtml(countdown.label)}</span>` : ''}
                    ${isNewOrUpdated ? '<span class="schedule-new-badge">محدّث</span>' : ''}
                </div>
                <div class="schedule-card-date">${escapeHtml(formatArabicDate(ev.starts_at))}</div>
            </div>

            <h3 class="schedule-card-title">${escapeHtml(ev.title)}</h3>
            ${ev.course ? `<div class="schedule-card-course">${escapeHtml(ev.course)}</div>` : ''}

            <div class="schedule-card-time">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <circle cx="12" cy="12" r="10"></circle>
                    <polyline points="12 6 12 12 16 14"></polyline>
                </svg>
                <span>${escapeHtml(timeRange)}</span>
            </div>

            ${chipsHtml ? `<div class="schedule-meta-chips">${chipsHtml}</div>` : ''}
            ${ev.notes ? `<div class="schedule-card-notes">${escapeHtml(ev.notes)}</div>` : ''}
        </article>
    `;
}

function toLocalDateKey(dateObj) {
    const y = dateObj.getFullYear();
    const m = String(dateObj.getMonth() + 1).padStart(2, '0');
    const d = String(dateObj.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function renderCalendarView(filteredEvents, {
    calendarYear,
    calendarMonth,
    selectedDateKey,
    nowMs,
    previousSeenMs
}) {
    const monthDate = new Date(calendarYear, calendarMonth, 1);
    const monthLabel = monthDate.toLocaleDateString('ar-EG', { month: 'long', year: 'numeric' });
    const todayKey = toLocalDateKey(new Date(nowMs));

    // Group filtered events by local YYYY-MM-DD
    const eventsByDay = new Map();
    for (const ev of filteredEvents) {
        const d = new Date(ev.starts_at);
        if (isNaN(d.getTime())) continue;
        const key = toLocalDateKey(d);
        if (!eventsByDay.has(key)) eventsByDay.set(key, []);
        eventsByDay.get(key).push(ev);
    }

    // Saturday-first weekday index: Sat=0, Sun=1, Mon=2, Tue=3, Wed=4, Thu=5, Fri=6
    const firstWeekday = (monthDate.getDay() + 1) % 7;
    const daysInMonth = new Date(calendarYear, calendarMonth + 1, 0).getDate();

    const weekdays = ['سبت', 'أحد', 'إثنين', 'ثلاثاء', 'أربعاء', 'خميس', 'جمعة'];
    const weekdaysHtml = weekdays.map((w) => `<div class="cal-weekday">${w}</div>`).join('');

    let cellsHtml = '';
    for (let i = 0; i < firstWeekday; i++) {
        cellsHtml += `<div class="cal-day cal-day-empty"></div>`;
    }

    for (let day = 1; day <= daysInMonth; day++) {
        const cellDate = new Date(calendarYear, calendarMonth, day);
        const key = toLocalDateKey(cellDate);
        const dayEvents = eventsByDay.get(key) || [];
        const isToday = key === todayKey;
        const isSelected = key === selectedDateKey;

        const dotsHtml = dayEvents.slice(0, 3).map((ev) => {
            const typeInfo = TYPE_META[ev.type] || TYPE_META.other;
            const dotCls = ev.status === 'cancelled' ? 'dot-cancelled' : typeInfo.cls;
            return `<span class="cal-dot ${dotCls}"></span>`;
        }).join('');

        cellsHtml += `
            <button type="button"
                class="cal-day ${isToday ? 'is-today' : ''} ${isSelected ? 'is-selected' : ''} ${dayEvents.length ? 'has-events' : ''}"
                data-date-key="${key}">
                <span class="cal-day-num">${day}</span>
                <span class="cal-dots">${dotsHtml}</span>
            </button>
        `;
    }

    const selectedEvents = eventsByDay.get(selectedDateKey) || [];
    const selectedLabel = selectedDateKey
        ? new Date(selectedDateKey + 'T12:00:00').toLocaleDateString('ar-EG', {
            weekday: 'long', month: 'long', day: 'numeric'
        })
        : '';

    const selectedCardsHtml = selectedEvents.length
        ? `<div class="schedule-cards-grid">${selectedEvents.map((ev) => renderEventCard(ev, nowMs, previousSeenMs)).join('')}</div>`
        : `<div class="schedule-empty-box"><p>لا توجد مواعيد مسجلة في هذا اليوم.</p></div>`;

    return `
        <div class="schedule-calendar-card">
            <div class="cal-header">
                <button type="button" id="cal-prev-month" class="cal-nav-btn" title="الشهر السابق">&#8249;</button>
                <div class="cal-month-title">${escapeHtml(monthLabel)}</div>
                <button type="button" id="cal-next-month" class="cal-nav-btn" title="الشهر التالي">&#8250;</button>
            </div>
            <div class="cal-weekdays">${weekdaysHtml}</div>
            <div class="cal-grid" id="schedule-cal-grid">${cellsHtml}</div>
        </div>

        <div class="schedule-section-heading" style="margin-top: 16px;">
            مواعيد ${escapeHtml(selectedLabel)} (${selectedEvents.length})
        </div>
        ${selectedCardsHtml}
    `;
}

export function renderScheduleView(container, state) {
    if (!container) return;
    const {
        studentId,
        events = [],
        activeFilter = 'all',
        viewMode = 'list',
        calendarYear,
        calendarMonth,
        selectedDateKey,
        previousSeenAt = null,
        bannerNotice = '',
        onFilterChange,
        onViewModeChange,
        onMonthChange,
        onSelectDate,
        onEditStudentId
    } = state;

    const nowMs = Date.now();
    const previousSeenMs = previousSeenAt ? new Date(previousSeenAt).getTime() : 0;
    const filterFn = FILTER_GROUPS[activeFilter] || FILTER_GROUPS.all;
    const filtered = events.filter(filterFn);

    const filterBtns = [
        { id: 'all', label: `الكل (${events.length})` },
        { id: 'exams', label: 'الامتحانات' },
        { id: 'quizzes', label: 'الكويزات' },
        { id: 'practicals', label: 'العملي والمناقشات' }
    ].map((f) => `
        <button type="button" class="schedule-filter-chip ${activeFilter === f.id ? 'active' : ''}" data-filter="${f.id}">
            ${f.label}
        </button>
    `).join('');

    let bodyHtml = '';
    if (viewMode === 'calendar') {
        bodyHtml = renderCalendarView(filtered, {
            calendarYear,
            calendarMonth,
            selectedDateKey,
            nowMs,
            previousSeenMs
        });
    } else {
        const upcoming = [];
        const past = [];
        for (const ev of filtered) {
            const endMs = ev.ends_at ? new Date(ev.ends_at).getTime() : new Date(ev.starts_at).getTime();
            if (!isNaN(endMs) && nowMs > endMs) {
                past.push(ev);
            } else {
                upcoming.push(ev);
            }
        }
        past.sort((a, b) => new Date(b.starts_at).getTime() - new Date(a.starts_at).getTime());

        const upcomingHtml = upcoming.length
            ? `<div class="schedule-cards-grid">${upcoming.map((ev) => renderEventCard(ev, nowMs, previousSeenMs)).join('')}</div>`
            : `<div class="schedule-empty-box">
                    <p>${events.length === 0 ? 'لا توجد مواعيد مسجلة حالياً لهذا الرقم الأكاديمي.' : 'لا توجد مواعيد قادمة ضمن هذا التصنيف.'}</p>
               </div>`;

        const pastHtml = past.length
            ? `
                <details class="schedule-past-section">
                    <summary class="schedule-past-summary">الأحداث السابقة خلال آخر 7 أيام (${past.length})</summary>
                    <div class="schedule-cards-grid" style="margin-top: 12px;">
                        ${past.map((ev) => renderEventCard(ev, nowMs, previousSeenMs)).join('')}
                    </div>
                </details>
            `
            : '';

        bodyHtml = `
            <div class="schedule-section-heading">المواعيد القادمة (${upcoming.length})</div>
            ${upcomingHtml}
            ${pastHtml}
        `;
    }

    container.innerHTML = `
        <div class="schedule-header-bar">
            <div class="schedule-student-pill">
                <span class="pill-label">الرقم الأكاديمي:</span>
                <strong dir="ltr">${escapeHtml(studentId)}</strong>
                <button type="button" id="schedule-change-id-btn" class="schedule-inline-edit-btn" title="تغيير الرقم">تغيير</button>
            </div>
            <div class="schedule-view-toggle" id="schedule-view-toggle">
                <button type="button" class="schedule-view-btn ${viewMode === 'list' ? 'active' : ''}" data-mode="list">قائمة</button>
                <button type="button" class="schedule-view-btn ${viewMode === 'calendar' ? 'active' : ''}" data-mode="calendar">تقويم</button>
            </div>
        </div>

        ${bannerNotice ? `<div class="schedule-notice-banner">${escapeHtml(bannerNotice)}</div>` : ''}

        <div class="schedule-filters-row" id="schedule-filters-row">
            ${filterBtns}
        </div>

        ${bodyHtml}

        ${appState.scheduleContactCard ? `<div class="schedule-whatsapp-card">
            <div class="schedule-whatsapp-text">
                <strong>عايز تضيف مادة أو جدول مش ظاهر؟</strong>
                <span>ابعت كشف أو ملف المادة على واتساب وهيتم إضافتها للجدول.</span>
            </div>
            <a href="https://wa.me/201061960317" target="_blank" rel="noopener noreferrer" class="schedule-whatsapp-btn">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"></path>
                </svg>
                تواصل عبر واتساب
            </a>
        </div>` : ''}
    `;

    const filtersRow = document.getElementById('schedule-filters-row');
    if (filtersRow && typeof onFilterChange === 'function') {
        filtersRow.querySelectorAll('.schedule-filter-chip').forEach((btn) => {
            btn.addEventListener('click', () => onFilterChange(btn.dataset.filter));
        });
    }

    const viewToggle = document.getElementById('schedule-view-toggle');
    if (viewToggle && typeof onViewModeChange === 'function') {
        viewToggle.querySelectorAll('.schedule-view-btn').forEach((btn) => {
            btn.addEventListener('click', () => onViewModeChange(btn.dataset.mode));
        });
    }

    const prevBtn = document.getElementById('cal-prev-month');
    const nextBtn = document.getElementById('cal-next-month');
    if (prevBtn && typeof onMonthChange === 'function') {
        prevBtn.addEventListener('click', () => onMonthChange(-1));
    }
    if (nextBtn && typeof onMonthChange === 'function') {
        nextBtn.addEventListener('click', () => onMonthChange(1));
    }

    const calGrid = document.getElementById('schedule-cal-grid');
    if (calGrid && typeof onSelectDate === 'function') {
        calGrid.querySelectorAll('.cal-day[data-date-key]').forEach((btn) => {
            btn.addEventListener('click', () => onSelectDate(btn.dataset.dateKey));
        });
    }

    const changeBtn = document.getElementById('schedule-change-id-btn');
    if (changeBtn && typeof onEditStudentId === 'function') {
        changeBtn.addEventListener('click', onEditStudentId);
    }
}
