import { PENDING_SESSION } from './CredentialService.js';

/**
 * ScheduleService - Integrates with ums-schedule-api (Go backend)
 * Handles per-account Student ID storage, normalization/validation,
 * aggressive localStorage caching, ETag conditional requests, and 429/offline fallback.
 */
export const SCHEDULE_API_BASE = 'https://ums-schedule-api.iaboelsoud.com';

const STUDENT_IDS_STORAGE_KEY = 'ums_schedule_student_ids';
const SCHEDULE_CACHE_PREFIX = 'cache_schedule_';
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MANUAL_REFRESH_COOLDOWN_MS = 60 * 1000; // 60 seconds
const STUDENT_ID_REGEX = /^20\d{2}\d{2}\d{1,10}$/;

export class ScheduleService {
    constructor(storage = localStorage) {
        this.storage = storage;
        this.lastManualFetchAt = 0;
    }

    /**
     * Normalizes Arabic-Indic (٠-٩) and Persian (۰-۹) digits to ASCII and trims whitespace.
     */
    normalizeStudentId(raw) {
        if (!raw || typeof raw !== 'string') return '';
        return raw
            .trim()
            .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
            .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
    }

    /**
     * Validates a Student ID (e.g. 2024170000).
     * Returns { valid: boolean, normalized: string, error?: string }.
     */
    validateStudentId(raw) {
        const normalized = this.normalizeStudentId(raw);
        if (!normalized) {
            return { valid: false, normalized: '', error: 'يرجى إدخال الرقم الأكاديمي (Student ID).' };
        }
        if (!STUDENT_ID_REGEX.test(normalized)) {
            return {
                valid: false,
                normalized,
                error: 'صيغة الرقم غير صحيحة — يجب أن يبدأ بسنة الالتحاق (مثل 2024170000) ويكون أرقاماً فقط.'
            };
        }
        return { valid: true, normalized };
    }

    /**
     * Resolves the account from local display metadata.
     */
    getCurrentAccountKey() {
        const credsRaw = this.storage.getItem('ums_credentials');
        if (credsRaw) {
            try {
                const creds = JSON.parse(credsRaw);
                if (creds && creds.username) {
                    return String(creds.username).trim();
                }
            } catch (e) {
                // ignore
            }
        }

        return '_default';
    }

    _readStudentIdMap() {
        const raw = this.storage.getItem(STUDENT_IDS_STORAGE_KEY);
        if (!raw) return {};
        try {
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch (e) {
            return {};
        }
    }

    getStudentIdForCurrentAccount() {
        if (this.storage.getItem('ums_token') === PENDING_SESSION) {
            const pending = JSON.parse(this.storage.getItem('ums_pending_verification') || 'null');
            return pending?.studentId || '';
        }
        const key = this.getCurrentAccountKey();
        const map = this._readStudentIdMap();
        return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : '';
    }

    setStudentIdForCurrentAccount(rawId) {
        const check = this.validateStudentId(rawId);
        if (!check.valid) {
            throw new Error(check.error);
        }
        if (this.storage.getItem('ums_token') === PENDING_SESSION) {
            const pending = JSON.parse(this.storage.getItem('ums_pending_verification') || 'null');
            if (!pending?.username) throw new Error('يرجى تسجيل الدخول من جديد.');
            this.storage.setItem('ums_pending_verification', JSON.stringify({ ...pending, studentId: check.normalized }));
            return check.normalized;
        }
        const key = this.getCurrentAccountKey();
        const map = this._readStudentIdMap();
        map[key] = check.normalized;
        this.storage.setItem(STUDENT_IDS_STORAGE_KEY, JSON.stringify(map));
        return check.normalized;
    }

    removeStudentIdForAccount(username) {
        if (!username) return;
        const map = this._readStudentIdMap();
        const oldStudentId = map[username];
        if (username in map) {
            delete map[username];
            this.storage.setItem(STUDENT_IDS_STORAGE_KEY, JSON.stringify(map));
        }
        if (oldStudentId) {
            const stillUsed = Object.values(map).includes(oldStudentId);
            if (!stillUsed) {
                this.storage.removeItem(SCHEDULE_CACHE_PREFIX + oldStudentId);
            }
        }
    }

    migrateStudentIdAccount(oldUsername, newUsername) {
        if (!oldUsername || !newUsername || oldUsername === newUsername) return;
        const map = this._readStudentIdMap();
        if (map[oldUsername] && !map[newUsername]) {
            map[newUsername] = map[oldUsername];
            delete map[oldUsername];
            this.storage.setItem(STUDENT_IDS_STORAGE_KEY, JSON.stringify(map));
        }
    }

    getCachedSchedule(studentId) {
        if (!studentId) return null;
        const raw = this.storage.getItem(SCHEDULE_CACHE_PREFIX + studentId);
        if (!raw) return null;
        try {
            return JSON.parse(raw);
        } catch (e) {
            return null;
        }
    }

    _saveCachedSchedule(studentId, { etag, events, fetchedAt, lastSeenAt }) {
        const existing = this.getCachedSchedule(studentId);
        const payload = {
            studentId,
            etag: etag ?? existing?.etag ?? '',
            events: Array.isArray(events) ? events : (existing?.events || []),
            fetchedAt: fetchedAt || new Date().toISOString(),
            lastSeenAt: lastSeenAt || existing?.lastSeenAt || new Date().toISOString()
        };
        this.storage.setItem(SCHEDULE_CACHE_PREFIX + studentId, JSON.stringify(payload));
        return payload;
    }

    markScheduleSeen(studentId) {
        const cached = this.getCachedSchedule(studentId);
        if (!cached) return;
        cached.lastSeenAt = new Date().toISOString();
        this.storage.setItem(SCHEDULE_CACHE_PREFIX + studentId, JSON.stringify(cached));
    }

    getManualRefreshCooldownRemainingMs() {
        const elapsed = Date.now() - this.lastManualFetchAt;
        return Math.max(0, MANUAL_REFRESH_COOLDOWN_MS - elapsed);
    }

    /**
     * Fetches schedule for studentId with 30-min cache, ETag, and graceful fallback.
     * Returns { studentId, events, fetchedAt, previousSeenAt, fromCache, rateLimited, retryAfterSec, offline }.
     */
    async getSchedule(studentId, forceRefresh = false) {
        const check = this.validateStudentId(studentId);
        if (!check.valid) {
            throw new Error(check.error);
        }
        const normalizedId = check.normalized;
        const cached = this.getCachedSchedule(normalizedId);
        const previousSeenAt = cached?.lastSeenAt || null;

        if (!forceRefresh && cached && cached.fetchedAt) {
            const age = Date.now() - new Date(cached.fetchedAt).getTime();
            if (age >= 0 && age < CACHE_TTL_MS) {
                return {
                    studentId: normalizedId,
                    events: cached.events || [],
                    fetchedAt: cached.fetchedAt,
                    previousSeenAt,
                    fromCache: true
                };
            }
        }

        if (forceRefresh) {
            const remaining = this.getManualRefreshCooldownRemainingMs();
            if (remaining > 0 && cached) {
                const sec = Math.ceil(remaining / 1000);
                return {
                    studentId: normalizedId,
                    events: cached.events || [],
                    fetchedAt: cached.fetchedAt,
                    previousSeenAt,
                    fromCache: true,
                    cooldownActive: true,
                    cooldownSec: sec
                };
            }
            this.lastManualFetchAt = Date.now();
        }

        const headers = {};
        if (cached?.etag) {
            headers['If-None-Match'] = cached.etag;
        }

        const getHeader = (resHeaders, name) => {
            if (!resHeaders) return '';
            if (typeof resHeaders.get === 'function') {
                return resHeaders.get(name) || '';
            }
            const lower = name.toLowerCase();
            for (const key of Object.keys(resHeaders)) {
                if (key.toLowerCase() === lower) {
                    const val = resHeaders[key];
                    return Array.isArray(val) ? String(val[0] || '') : String(val ?? '');
                }
            }
            return '';
        };

        try {
            const url = `${SCHEDULE_API_BASE}/v1/students/${encodeURIComponent(normalizedId)}/events`;
            const capacitorHttp = typeof window !== 'undefined' ? window.Capacitor?.Plugins?.CapacitorHttp : null;

            let status;
            let resHeaders;
            let parseJson;

            if (capacitorHttp) {
                // Use native CapacitorHttp directly so HTTP 304 Not Modified doesn't crash
                // Capacitor's patched window.fetch (which tries new Response("", { status: 304 })).
                const nativeRes = await capacitorHttp.request({
                    url,
                    method: 'GET',
                    headers,
                    connectTimeout: 5000,
                    readTimeout: 15000
                });
                status = nativeRes.status;
                resHeaders = nativeRes.headers || {};
                parseJson = async () => (typeof nativeRes.data === 'string' ? JSON.parse(nativeRes.data) : nativeRes.data);
            } else {
                const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
                let timer = null;
                const fetchOpts = { method: 'GET', headers };
                if (controller) {
                    fetchOpts.signal = controller.signal;
                    timer = setTimeout(() => controller.abort(), 15000);
                }
                try {
                    const response = await fetch(url, fetchOpts);
                    status = response.status;
                    resHeaders = response.headers;
                    parseJson = async () => response.json();
                } finally {
                    if (timer) clearTimeout(timer);
                }
            }

            if (status === 304 && cached) {
                const updated = this._saveCachedSchedule(normalizedId, {
                    etag: getHeader(resHeaders, 'ETag') || cached.etag,
                    events: cached.events,
                    fetchedAt: new Date().toISOString()
                });
                return {
                    studentId: normalizedId,
                    events: updated.events,
                    fetchedAt: updated.fetchedAt,
                    previousSeenAt,
                    fromCache: false,
                    notModified: true
                };
            }

            if (status === 429) {
                const retryHeader = parseInt(getHeader(resHeaders, 'Retry-After') || '60', 10);
                const retryAfterSec = isNaN(retryHeader) ? 60 : retryHeader;
                if (cached) {
                    return {
                        studentId: normalizedId,
                        events: cached.events || [],
                        fetchedAt: cached.fetchedAt,
                        previousSeenAt,
                        fromCache: true,
                        rateLimited: true,
                        retryAfterSec
                    };
                }
                throw new Error('تعذر تحميل الجدول حالياً. يرجى المحاولة بعد قليل.');
            }

            if (status < 200 || status >= 300) {
                let errMsg = `فشل جلب الجدول (${status})`;
                try {
                    const errBody = await parseJson();
                    if (errBody?.message) errMsg = errBody.message;
                } catch (e) { /* ignore */ }
                throw new Error(errMsg);
            }

            const data = await parseJson();
            const etag = getHeader(resHeaders, 'ETag') || '';
            if (!Array.isArray(data?.events)) throw new Error('تعذر قراءة الجدول حالياً.');
            const events = data.events;
            const prevSerialized = cached ? JSON.stringify(cached.events || []) : null;
            const changed = !cached || prevSerialized !== JSON.stringify(events);
            const saved = this._saveCachedSchedule(normalizedId, {
                etag,
                events,
                fetchedAt: new Date().toISOString()
            });

            return {
                studentId: normalizedId,
                events: saved.events,
                fetchedAt: saved.fetchedAt,
                previousSeenAt,
                fromCache: false,
                changed
            };
        } catch (err) {
            if (cached) {
                return {
                    studentId: normalizedId,
                    events: cached.events || [],
                    fetchedAt: cached.fetchedAt,
                    previousSeenAt,
                    fromCache: true,
                    offline: true,
                    errorMessage: err.message
                };
            }
            throw err;
        }
    }
}
