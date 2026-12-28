// Never serialize this sentinel. Native saved login takes only the account name.
export const SAVED_LOGIN = Symbol('saved login');
export const PENDING_SESSION = 'pending_session';
export const isPending = storage => storage.getItem('ums_token') === PENDING_SESSION;
const plugins = () => globalThis.window?.Capacitor?.Plugins;
export const isAndroid = () => !!plugins()?.CapacitorHttp;

export function vault() {
    const native = plugins()?.CredentialVault;
    if (!native) throw new Error('تخزين بيانات الدخول الآمن غير متاح. حدّث تطبيق أندرويد.');
    return native;
}

export async function available(username) {
    try {
        return (await vault().available({ username })).available === true;
    } catch {
        return false;
    }
}

export async function saveActive(storage, username, password) {
    if (password !== SAVED_LOGIN) await vault().save({ username, password });
    if (isPending(storage)) {
        const pending = storage.getJson('ums_pending_verification');
        if (pending?.username && pending.username !== username && !pending.saved) {
            await vault().forget({ username: pending.username });
        }
    }
    activateVerified(storage, username);
}

export function activateVerified(storage, username) {
    if (isPending(storage)) {
        const pending = storage.getJson('ums_pending_verification');
        if (pending?.username !== username) storage.clearSessionAcademicCache();
        if (pending?.studentId) {
            const ids = storage.getJson('ums_schedule_student_ids') || {};
            if ((pending.migrated && pending.username === username) || !Object.prototype.hasOwnProperty.call(ids, username)) {
                storage.setJson('ums_schedule_student_ids', { ...ids, [username]: pending.studentId });
            }
        }
        storage.removeItem('ums_pending_verification');
    }
    storage.setJson('ums_credentials', { username });
    storage.setItem('ums_token', 'local_session');
}

export function markPending(storage, username) {
    storage.clearUserSession();
    storage.setJson('ums_pending_verification', { username, since: new Date().toISOString() });
    storage.setItem('ums_token', PENDING_SESSION);
}

// v2.1.1 stored no verification history for inactive saved accounts.
export function resumeUnverifiedAccount(storage, username) {
    const saved = storage.getJson('ums_saved_accounts');
    const account = Array.isArray(saved) && saved.find(a => a?.username === username);
    // A native entry by itself can also belong to a provisional sign-in.
    if (!account) throw new Error('اختر حساباً من قائمة الحسابات المحفوظة.');
    if (!account.needsVerification && !account.needsPassword) return false;
    storage.clearSessionAcademicCache();
    savePendingAccount(storage, username, { saved: true });
    return true;
}

function savePendingAccount(storage, username, previous) {
    const ids = storage.getJson('ums_schedule_student_ids');
    const pending = { username, since: previous?.since || new Date().toISOString(), migrated: true };
    if (previous?.saved) pending.saved = true;
    if (previous?.needsCorrection) pending.needsCorrection = true;
    const id = previous?.studentId || ids?.[username];
    if (typeof id === 'string' && /^20\d{5,14}$/.test(id)) pending.studentId = id;
    // Keep at least one copy of the pending marker through an interrupted upgrade.
    storage.setJson('ums_pending_verification', pending);
    storage.setItem('ums_token', PENDING_SESSION);
    storage.removeItem('ums_credentials');
}

// A provisional login has no verified account, saved-account shortcut or academic cache.
export async function startPending(storage, username, password) {
    if (!username || typeof password !== 'string' || !password) throw new Error('أدخل بيانات الدخول.');
    const saved = storage.getJson('ums_saved_accounts');
    if ((Array.isArray(saved) && saved.some(entry => entry?.username === username && !entry.needsPassword)) ||
        (await vault().available({ username })).available !== false) {
        throw Object.assign(new Error('هذا الحساب محفوظ بالفعل. اختره من قائمة الحسابات المحفوظة للدخول دون اتصال.'), {
            code: 'ACCOUNT_SAVED'
        });
    }
    await vault().save({ username, password });
    try {
        markPending(storage, username);
    } catch (error) {
        await vault().forget({ username });
        throw error;
    }
}

// v2.1.1 used local_session even for students who had never reached UMS.
// Import while the old records are still present so a process death is retryable.
async function migrateAndroid(storage, saved, active) {
    const token = storage.getItem('ums_token');
    const pending = storage.getJson('ums_pending_verification');
    const wasPending = token === PENDING_SESSION ||
        (token === 'local_session' && storage.getItem('ums_pending_verification') !== null);
    const current = token === PENDING_SESSION ? pending?.username :
        active?.username || (wasPending && pending?.username);
    const accounts = new Map();
    for (const entry of [...saved, active]) {
        if (typeof entry?.username !== 'string' || !entry.username.trim()) continue;
        if (!accounts.has(entry.username) || entry.password) accounts.set(entry.username, entry);
    }
    const names = [];
    for (const [username, entry] of accounts) {
        const legacy = typeof entry.password === 'string' && !!entry.password;
        const name = { username };
        if (entry.needsVerification || (legacy && (username !== current || token !== 'local_session' || wasPending))) {
            name.needsVerification = true;
        }
        if (legacy) {
            try {
                await vault().save({ username, password: entry.password });
                if (!await available(username)) name.needsPassword = true;
            } catch {
                // No plaintext fallback. Keep the session and its cache; request
                // the password on reconnection if the vault still cannot open it.
                name.needsPassword = true;
            }
        } else if (entry.needsPassword) {
            name.needsPassword = true;
        }
        if (username !== current || !wasPending || pending?.saved) names.push(name);
    }

    // Replace complete values instead of deleting both lists on every launch.
    if (JSON.stringify(names) !== storage.getItem('ums_saved_accounts')) {
        storage.setJson('ums_saved_accounts', names);
    }
    if (wasPending && typeof current === 'string' && current) {
        if (active?.password) storage.setJson('ums_credentials', { username: current });
        if (token === PENDING_SESSION) {
            // A new provisional login must never inherit an older student's ID.
            storage.removeItem('ums_credentials');
        } else {
            savePendingAccount(storage, current, pending?.username === current ? pending : null);
        }
        return;
    }
    if (token === 'local_session' && typeof current === 'string' && current) {
        storage.setJson('ums_credentials', { username: current });
        return;
    }
    storage.removeItem('ums_credentials');
    storage.removeItem('ums_pending_verification');
    if (token) storage.removeItem('ums_token');
}

export async function migrateCredentials(storage) {
    const saved = storage.getJson('ums_saved_accounts');
    const active = storage.getJson('ums_credentials');
    if (isAndroid()) {
        await migrateAndroid(storage, Array.isArray(saved) ? saved : [], active);
        if (storage.getItem('ums_token') === 'local_session') {
            storage.migrateGradeCache(storage.getJson('ums_credentials').username);
        } else {
            // Never assign unowned legacy grades to the next person who signs in.
            storage.clearSessionAcademicCache();
        }
        return;
    }
    // Remove legacy values before any async work or quota-sensitive writes.
    storage.removeItem('ums_credentials');
    storage.removeItem('ums_saved_accounts');
    if (storage.getItem('ums_token') && !isPending(storage) && storage.getItem('ums_token') !== 'local_session') {
        storage.clearUserSession();
    }
    const accounts = new Set();
    for (const entry of [...(Array.isArray(saved) ? saved : []), isPending(storage) ? null : active]) {
        if (typeof entry?.username !== 'string' || !entry.username.trim()) continue;
        accounts.add(entry.username);
    }
    storage.setJson('ums_saved_accounts', [...accounts].map(username => ({ username })));
    if (isPending(storage)) {
        const pending = storage.getJson('ums_pending_verification');
        if (typeof pending?.username === 'string' && pending.username) {
            try {
                const res = await fetch('/api/pending-login', { cache: 'no-store' });
                const state = res.ok && await res.json();
                if (state.username === pending.username) {
                    storage.setJson('ums_pending_verification', { ...pending, needsCorrection: state.needsCorrection });
                    return;
                }
            } catch { /* The temporary server session cannot be confirmed. */ }
        }
        storage.clearUserSession();
        return;
    }
    storage.removeItem('ums_pending_verification');
    // A desktop marker is only a UI hint. The localhost server authenticates the cookie.
    if (storage.getItem('ums_token')) {
        try {
            const res = await fetch('/api/session', { cache: 'no-store' });
            if (res.ok) {
                const { username } = await res.json();
                if (username === active?.username && typeof username === 'string') {
                    storage.setJson('ums_credentials', { username });
                    return;
                }
            }
        } catch { /* Require sign-in on restart or expiry. */ }
        storage.clearUserSession();
    }
}
