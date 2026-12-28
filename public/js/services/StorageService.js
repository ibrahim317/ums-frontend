// The bundled v2.2.0 UI clears all cache_* keys at logout. Use a distinct
// namespace for retained grades. JSON quoting keeps username boundaries exact.
const academicPrefix = username => `ums_academic:${JSON.stringify(username)}:`;
const profilePrefix = username => `cache_profile:${JSON.stringify(username)}:`;
const legacyAcademic = /^cache_(?:academic_years|gpa|current_courses|my_account|yearwork_.+)(?:_ar|_en)?$/;
// WebView may have too little space to temporarily hold a second copy.
// In that case the existing session can still read its originals until logout.
const deferredCopies = new WeakMap();

/**
 * StorageService handles persistence for user credentials, tokens, and caches.
 */
export class StorageService {
    constructor(storage = localStorage) {
        this.storage = storage;
    }

    getItem(key) {
        const source = deferredCopies.get(this.storage)?.get(key);
        return this.storage.getItem(source || key);
    }

    setItem(key, value) {
        this.storage.setItem(key, value);
        const copies = deferredCopies.get(this.storage);
        if (copies?.has(key)) {
            this.removeItem(copies.get(key));
            copies.delete(key);
        }
    }

    removeItem(key) {
        this.storage.removeItem(key);
    }

    setJson(key, obj) {
        this.setItem(key, JSON.stringify(obj));
    }

    getJson(key) {
        const item = this.getItem(key);
        if (!item) return null;
        try {
            return JSON.parse(item);
        } catch (e) {
            console.error(`Failed to parse json key: ${key}`, e);
            return null;
        }
    }

    getCache(key, ttlMs) {
        const cached = this.getJson(key);
        if (!cached) return null;
        
        const diff = Date.now() - new Date(cached.updatedAt).getTime();
        if (diff < ttlMs) {
            return {
                data: cached.data,
                updatedAt: cached.updatedAt
            };
        }
        return null;
    }

    setCache(key, data) {
        this.setJson(key, {
            data,
            updatedAt: new Date().toISOString()
        });
    }

    academicKey(username, key) {
        const prefix = key.startsWith('cache_my_account_') ? profilePrefix : academicPrefix;
        return prefix(username) + key;
    }

    ownsAcademicKey(username, key) {
        return key.startsWith(academicPrefix(username)) || key.startsWith(profilePrefix(username));
    }

    removeAccountGrades(username) {
        for (let i = this.storage.length - 1; i >= 0; i--) {
            const key = this.storage.key(i);
            if (key && this.ownsAcademicKey(username, key)) this.removeItem(key);
        }
    }

    // Only the verified session present at upgrade can own the old global
    // records. Never import them on a later login or a pending verification.
    migrateGradeCache(username) {
        deferredCopies.delete(this.storage);
        const keys = [];
        for (let i = 0; i < this.storage.length; i++) {
            const key = this.storage.key(i);
            if (legacyAcademic.test(key)) keys.push(key);
        }
        for (const key of keys) {
            const destination = this.academicKey(username, /_(ar|en)$/.test(key) ? key : `${key}_ar`);
            const old = this.getJson(key);
            const existing = this.getJson(destination);
            if (old?.data != null && (!existing || Date.parse(old.updatedAt) > Date.parse(existing.updatedAt))) {
                // Copy first so an interrupted migration can be retried.
                try {
                    this.setItem(destination, this.getItem(key));
                } catch (error) {
                    if (error.name !== 'QuotaExceededError') throw error;
                    const copies = deferredCopies.get(this.storage) || new Map();
                    copies.set(destination, key);
                    deferredCopies.set(this.storage, copies);
                    continue;
                }
            }
            this.removeItem(key);
        }
    }

    clearSessionAcademicCache() {
        deferredCopies.delete(this.storage);
        for (let i = this.storage.length - 1; i >= 0; i--) {
            const key = this.storage.key(i);
            if (key?.startsWith('cache_') && !key.startsWith('cache_schedule_')) this.removeItem(key);
        }
    }

    clearUserSession() {
        deferredCopies.delete(this.storage);
        this.removeItem('ums_token');
        this.removeItem('ums_credentials');
        this.removeItem('ums_pending_verification');
        
        // Session-only records (including personal details and timetables).
        // Account-specific grades survive until the saved account is removed.
        for (let i = this.storage.length - 1; i >= 0; i--) {
            const key = this.storage.key(i);
            if (key && key.startsWith('cache_')) {
                this.removeItem(key);
            }
        }
    }
}
