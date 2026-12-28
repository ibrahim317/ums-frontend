import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

registerHooks({
    load(url, context, next) {
        return next(url, url.includes('/public/js/') ? { ...context, format: 'module' } : context);
    }
});
const { StorageService } = await import('../public/js/services/StorageService.js');
const { HttpClient } = await import('../public/js/services/HttpClient.js');
const { UmsService } = await import('../public/js/services/UmsService.js');
const { ScheduleService } = await import('../public/js/services/ScheduleService.js');
const { migrateCredentials, SAVED_LOGIN } = await import('../public/js/services/CredentialService.js');

function fixture() {
    const values = new Map();
    const storage = new StorageService({
        getItem: key => values.get(key) ?? null,
        setItem: (key, value) => values.set(key, value),
        removeItem: key => values.delete(key),
        key: i => [...values.keys()][i],
        get length() { return values.size; }
    });
    const records = new Map();
    const vault = {
        save: async ({ username, password }) => records.set(username, password),
        forget: async ({ username }) => records.delete(username),
        available: async ({ username }) => ({ available: records.has(username) })
    };
    const http = {};
    globalThis.window = { Capacitor: { Plugins: { CapacitorHttp: http, CredentialVault: vault } } };
    const service = new UmsService(new HttpClient(), storage, {
        parseRequestVerificationToken: () => 'form',
        isPasswordResetHtml: () => false
    });
    return { storage, vault, records, http, service };
}

test('legacy active password wins; inactive accounts keep their own verification status', async () => {
    const { storage, records } = fixture();
    storage.setJson('ums_saved_accounts', [{ username: 'one', password: 'old' }, { username: 'two', password: 'second' }]);
    storage.setJson('ums_credentials', { username: 'one', password: 'latest' });
    storage.setItem('ums_token', 'local_session');
    await migrateCredentials(storage);
    await migrateCredentials(storage);
    assert.deepEqual([...records], [['one', 'latest'], ['two', 'second']]);
    assert.deepEqual(storage.getJson('ums_credentials'), { username: 'one' });
    assert.deepEqual(storage.getJson('ums_saved_accounts'), [{ username: 'one' }, { username: 'two', needsVerification: true }]);
});

test('Android logout preserves only the verified owner’s grades, in both languages and by academic year', async () => {
    const { service, storage, records } = fixture();
    for (const username of ['one','one:two']) records.set(username, 'fixture');
    storage.setJson('ums_saved_accounts', [...records.keys()].map(username => ({username})));
    storage.setJson('ums_credentials', { username: 'one' });
    storage.setItem('ums_token', 'local_session');
    const legacy = {
        cache_gpa: { years: ['Arabic'] },
        cache_gpa_en: { years: ['English'] },
        cache_yearwork_default_ar: { terms: ['first'] },
        cache_yearwork_7_ar: { terms: ['previous'] },
        cache_academic_years_ar: ['2025'],
        cache_current_courses_ar: { courses: ['Math'] },
        cache_my_account_ar: { levelText: 'Private' }
    };
    for (const [key, data] of Object.entries(legacy)) {
        storage.setJson(key, { data, updatedAt: '2024-01-01T00:00:00Z' });
    }
    await migrateCredentials(storage);
    await migrateCredentials(storage);
    for (const key of Object.keys(legacy)) assert.equal(storage.getItem(key), null);
    service._markUmsOffline('maintenance');
    assert.equal((await service.getMyAccountInfo()).data.levelText, 'Private');
    storage.clearUserSession();
    await assert.rejects(service.getGPA(), { code: 'VERIFICATION_REQUIRED' });
    await migrateCredentials(storage);
    await service.login('one:two', SAVED_LOGIN);
    await assert.rejects(service.getGPA(), { code: 'UMS_OFFLINE' });
    await assert.rejects(service.getYearWorkGrades('7'), { code: 'UMS_OFFLINE' });
    storage.setCache(service._cacheKey('cache_gpa'), { years: ['second'] });
    storage.clearUserSession();
    await service.login('one', SAVED_LOGIN);
    assert.deepEqual((await service.getAcademicYears()).data, ['2025']);
    assert.deepEqual((await service.getCurrentCourses()).data.courses, ['Math']);
    assert.deepEqual((await service.getYearWorkGrades('')).data.terms, ['first']);
    assert.deepEqual((await service.getYearWorkGrades('7')).data.terms, ['previous']);
    await assert.rejects(service.getMyAccountInfo(), { code: 'UMS_OFFLINE' });
    assert.deepEqual((await service.getGPA()).data.years, ['Arabic']);
    service.getCulture = () => 'en';
    assert.deepEqual((await service.getGPA()).data.years, ['English']);
    service.getCulture = () => 'ar';
    storage.clearUserSession();
    storage.removeAccountGrades('one');
    assert.equal(storage.getItem(storage.academicKey('one','cache_gpa_en')), null);
    assert.equal(storage.getItem(storage.academicKey('one','cache_yearwork_7_ar')), null);
    await service.login('one:two', SAVED_LOGIN);
    assert.deepEqual((await service.getGPA()).data.years, ['second']);
});

test('unowned grades are never promoted and provisional sessions cannot read retained grades', async () => {
    const { service, storage, records } = fixture();
    records.set('one', 'fixture');
    storage.setJson('ums_saved_accounts', [{ username: 'one', needsVerification: true }]);
    storage.setCache('cache_gpa_ar', { years: ['unowned'] });
    const retained = storage.academicKey('one', 'cache_gpa_ar');
    storage.setCache(retained, { years: ['private'] });
    await migrateCredentials(storage);
    assert.equal(storage.getItem('cache_gpa_ar'), null);
    service._markUmsOffline('maintenance');
    await service.login('one', SAVED_LOGIN);
    await migrateCredentials(storage);
    await assert.rejects(service.getGPA(), { code: 'VERIFICATION_REQUIRED' });
    assert.deepEqual(storage.getJson(retained).data.years, ['private']);
});

test('late UMS failure after switching accounts cannot return the previous owner’s cached GPA', async () => {
    const { storage, service, http } = fixture();
    storage.setJson('ums_credentials', { username: 'one' });
    storage.setItem('ums_token', 'local_session');
    storage.setCache(service._cacheKey('cache_gpa'), { years: ['private'] });
    service.activeCookies = 'fixture=1';
    service.activeCookiesTime = Date.now();
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    http.request = () => { started.resolve(); return response.promise; };
    const pending = service.getGPA(true);
    await started.promise;
    service.endSession();
    storage.clearUserSession();
    storage.setJson('ums_credentials', { username: 'two' });
    storage.setItem('ums_token', 'local_session');
    response.reject(new Error('offline'));
    await assert.rejects(pending, /Session ended/);
    assert.equal(storage.getJson(service._cacheKey('cache_gpa')), null);
});

test('a full WebView can read old grades and retry migration after space becomes available', async () => {
    const { storage, service } = fixture();
    storage.setJson('ums_credentials', { username: 'one' });
    storage.setItem('ums_token', 'local_session');
    storage.setCache('cache_gpa_ar', { years: ['old'] });
    const write = storage.storage.setItem;
    storage.storage.setItem = (key, value) => {
        if (key.startsWith('ums_academic:')) throw new DOMException('full', 'QuotaExceededError');
        write(key, value);
    };
    await migrateCredentials(new StorageService(storage.storage));
    assert.deepEqual((await service.getGPA()).data.years, ['old']);
    assert.ok(storage.getItem('cache_gpa_ar'));
    storage.storage.setItem = write;
    await migrateCredentials(storage);
    assert.equal(storage.getItem('cache_gpa_ar'), null);
    assert.deepEqual((await service.getGPA()).data.years, ['old']);
});

test('a failed vault import removes plaintext but preserves a verified session and its caches', async () => {
    const { storage, vault, service, http } = fixture();
    vault.save = async () => { throw Error('locked'); };
    const entry = { username: 'one', password: 'fixture' };
    storage.setJson('ums_credentials', entry);
    storage.setJson('ums_saved_accounts', [entry]);
    storage.setItem('ums_token', 'local_session');
    storage.setCache('cache_gpa_ar', { years: ['saved'] });
    storage.setCache('cache_schedule_2024170001', { events: ['schedule'] });
    await migrateCredentials(storage);
    await migrateCredentials(storage);
    assert.deepEqual(storage.getJson('ums_saved_accounts'), [{ username: 'one', needsPassword: true }]);
    assert.deepEqual(storage.getJson('ums_credentials'), { username: 'one' });
    assert.equal(storage.getItem('ums_token'), 'local_session');
    service._markUmsOffline('maintenance');
    assert.deepEqual((await service.getGPA()).data.years, ['saved']);
    assert.ok(storage.getItem('cache_schedule_2024170001'));
    http.request = async () => ({ status: 200, headers: {}, data: 'fixture' });
    vault.login = async () => { throw Object.assign(Error(), { code: 'VAULT_UNAVAILABLE' }); };
    await assert.rejects(service.getValidCookies(), { code: 'INVALID_CREDENTIALS' });
});

test('v2.1.1 offline sessions keep the timetable across upgrades without unlocking cached grades', async () => {
    const { service, storage, records } = fixture();
    const old = { username: 'one', password: 'fixture' };
    storage.setJson('ums_credentials', old);
    storage.setJson('ums_saved_accounts', [old]);
    storage.setItem('ums_token', 'local_session');
    storage.setJson('ums_pending_verification', { username: 'one', since: '2026-12-28' });
    storage.setJson('ums_schedule_student_ids', { one: '2024170001' });
    storage.setJson('cache_schedule_2024170001', { events: ['demo'] });
    storage.setCache('cache_gpa_ar', { years: ['old'] });
    await migrateCredentials(storage);
    await migrateCredentials(storage);
    assert.equal(storage.getItem('ums_token'), 'pending_session');
    assert.equal(storage.getItem('ums_credentials'), null);
    assert.equal(records.get('one'), 'fixture');
    assert.deepEqual(storage.getJson('ums_saved_accounts'), []);
    const schedule = new ScheduleService(storage.storage);
    assert.equal(schedule.getStudentIdForCurrentAccount(), '2024170001');
    assert.deepEqual(schedule.getCachedSchedule('2024170001').events, ['demo']);
    await assert.rejects(service.getGPA(), { code: 'VERIFICATION_REQUIRED' });
});

test('interrupted migration can restart before or after the replacement of the saved list', async () => {
    for (const key of ['ums_saved_accounts', 'ums_credentials', 'ums_pending_verification', 'ums_token']) {
        const { storage, records } = fixture();
        const account = { username: 'one', password: 'fixture' };
        storage.setJson('ums_credentials', account);
        storage.setJson('ums_saved_accounts', [account, { username: 'two', password: 'other' }]);
        storage.setItem('ums_token', 'local_session');
        storage.setJson('ums_pending_verification', { username: 'one' });
        const original = storage.storage.setItem;
        storage.storage.setItem = (k, v) => {
            if (k === key) throw Error('interrupted');
            original(k, v);
        };
        await assert.rejects(migrateCredentials(storage), /interrupted/);
        storage.storage.setItem = original;
        await migrateCredentials(storage);
        assert.equal(storage.getItem('ums_token'), 'pending_session');
        assert.equal(storage.getJson('ums_pending_verification').username, 'one');
        assert.deepEqual([...records], [['one', 'fixture'], ['two', 'other']]);
        assert.deepEqual(storage.getJson('ums_saved_accounts'), [{ username: 'two', needsVerification: true }]);
    }
});

test('inactive v2.1.1 accounts can reopen their own timetable offline without academic access', async () => {
    const { service, storage } = fixture();
    storage.setJson('ums_saved_accounts', [{ username: 'two', password: 'other' }]);
    storage.setJson('ums_schedule_student_ids', { one: '2024170001', two: '2024170002' });
    await migrateCredentials(storage);
    service._markUmsOffline('maintenance');
    const result = await service.login('two', SAVED_LOGIN);
    assert.equal(result.pendingVerification, true);
    await migrateCredentials(storage);
    assert.equal(storage.getJson('ums_pending_verification').saved, true);
    assert.equal(new ScheduleService(storage.storage).getStudentIdForCurrentAccount(), '2024170002');
    await assert.rejects(service.getMyAccountInfo(), { code: 'VERIFICATION_REQUIRED' });
});

test('offline input cannot overwrite a previously saved native credential', async () => {
    const { service, storage, records } = fixture();
    service.isUmsKnownOffline = () => true;
    await assert.rejects(service.login('one', SAVED_LOGIN), { code: 'UMS_OFFLINE' });
    records.set('one', 'saved');
    await assert.rejects(service.login('one', 'typed'), { code: 'ACCOUNT_SAVED' });
    await assert.rejects(service.login('one', SAVED_LOGIN));
    assert.equal(storage.getItem('ums_token'), null);
    storage.setJson('ums_saved_accounts', [{ username: 'one' }]);
    const result = await service.login('one', SAVED_LOGIN);
    assert.equal(result.offlineLogin, true);
    assert.equal(result.pendingVerification, false);
    assert.equal(records.get('one'), 'saved');
});

test('a legacy pending marker can recover a missing active entry without exposing grades', async () => {
    const { storage, service, records } = fixture();
    storage.setItem('ums_token', 'local_session');
    storage.setJson('ums_pending_verification', { username: 'one' });
    storage.setJson('ums_saved_accounts', [{ username: 'one', password: 'fixture' }]);
    storage.setJson('ums_schedule_student_ids', { one: '2024170001' });
    storage.setCache('cache_gpa_ar', { years: ['old'] });
    await migrateCredentials(storage);
    assert.equal(storage.getItem('ums_token'), 'pending_session');
    assert.equal(records.get('one'), 'fixture');
    assert.equal(new ScheduleService(storage.storage).getStudentIdForCurrentAccount(), '2024170001');
    await assert.rejects(service.getGPA(), { code: 'VERIFICATION_REQUIRED' });
});

test('unidentifiable legacy sessions keep timetables but cannot expose unowned academic data', async () => {
    const { storage, service } = fixture();
    storage.setItem('ums_token', 'local_session');
    storage.setCache('cache_gpa_ar', { years: ['old'] });
    storage.setJson('cache_schedule_2024170001', { events: ['demo'] });
    await migrateCredentials(storage);
    assert.equal(storage.getItem('ums_token'), null);
    assert.equal(storage.getItem('cache_gpa_ar'), null);
    assert.deepEqual(storage.getJson('cache_schedule_2024170001').events, ['demo']);
    await assert.rejects(service.getGPA(), { code: 'VERIFICATION_REQUIRED' });
});

test('first-time offline login survives restart, isolates schedule and blocks all academic cache paths', async () => {
    const { service, storage, records, http } = fixture();
    const schedule = new ScheduleService(storage.storage);
    storage.setJson('ums_schedule_student_ids', { one: '2024170000' });
    storage.setCache('cache_gpa_ar', { years: ['old'] });
    http.request = async () => ({ status: 503, headers: {} });
    const result = await service.login(' one ', 'private-fixture');
    assert.equal(result.pendingVerification, true);
    assert.equal(records.get('one'), 'private-fixture');
    assert.equal(storage.getItem('ums_credentials'), null);
    assert.equal(storage.getItem('cache_gpa_ar'), null);
    assert.equal(schedule.getStudentIdForCurrentAccount(), '');
    schedule.setStudentIdForCurrentAccount('2024170001');
    await migrateCredentials(storage);
    assert.equal(storage.getItem('ums_token'), 'pending_session');
    assert.equal(schedule.getStudentIdForCurrentAccount(), '2024170001');
    assert.equal(storage.getJson('ums_schedule_student_ids').one, '2024170000');
    assert.deepEqual(storage.getJson('ums_saved_accounts'), []);
    assert.equal(storage.getItem('ums_pending_verification').includes('private-fixture'), false);
    storage.setCache('cache_gpa_ar', { years: ['cached'] });
    for (const method of ['getAcademicYears', 'getGPA', 'getYearWorkGrades', 'getMyAccountInfo', 'getCurrentCourses', 'getQuestionnaires']) {
        await assert.rejects(service[method](), { code: 'VERIFICATION_REQUIRED' });
    }
});

test('a failed vault write or strict online login cannot create a temporary session', async () => {
    const { service, storage, vault, http } = fixture();
    http.request = async () => ({ status: 503, headers: {} });
    await assert.rejects(service.login('one', 'typed', { allowOffline: false }), { code: 'UMS_OFFLINE' });
    vault.save = async () => { throw Error('locked'); };
    await assert.rejects(service.login('one', 'typed'), /locked/);
    assert.equal(storage.getItem('ums_token'), null);
    assert.equal(storage.getItem('ums_pending_verification'), null);
});

test('the independent Schedule API receives only the student ID during a UMS outage', async () => {
    const { service, storage, http } = fixture();
    const schedule = new ScheduleService(storage.storage);
    service._markUmsOffline('maintenance');
    await service.login('first-visit', 'private-fixture');
    const id = schedule.setStudentIdForCurrentAccount('2024170001');
    http.request = async options => {
        assert.equal(options.url, `https://ums-schedule-api.iaboelsoud.com/v1/students/${id}/events`);
        assert.deepEqual(options.headers, {});
        assert.equal(options.data, undefined);
        return { status: 200, headers: {}, data: { events: [{ title: 'Demo' }] } };
    };
    assert.equal((await schedule.getSchedule(id)).events[0].title, 'Demo');
    assert.equal((await schedule.getSchedule(id)).fromCache, true);
    assert.equal(storage.getItem('ums_token'), 'pending_session');
});

test('an old timetable survives network errors and malformed refreshes during a prolonged outage', async () => {
    const { storage, http } = fixture();
    const schedule = new ScheduleService(storage.storage);
    const id = '2024170001';
    const events = [{ title: 'Quiz' }];
    storage.setJson(`cache_schedule_${id}`, { events, fetchedAt: '2026-01-01T00:00:00Z' });
    for (const request of [
        async () => { throw Error('unreachable'); },
        async () => ({ status: 200, data: { message: 'unavailable' } })
    ]) {
        http.request = request;
        assert.deepEqual((await schedule.getSchedule(id)).events, events);
        assert.deepEqual(schedule.getCachedSchedule(id).events, events);
    }
});

test('successful native verification promotes a temporary account without re-entering a password', async () => {
    const { service, storage, http, vault } = fixture();
    service._markUmsOffline('maintenance');
    await service.login('one', 'fixture');
    await migrateCredentials(storage);
    const schedule = new ScheduleService(storage.storage);
    schedule.setStudentIdForCurrentAccount('2024170001');
    http.request = async options => {
        assert.equal(options.method, 'GET');
        return { status: 200, headers: {}, data: 'fixture' };
    };
    vault.save = async () => assert.fail('Already stored in the vault');
    vault.login = async args => {
        assert.deepEqual(args, { username: 'one', verificationToken: 'form', cookies: '' });
        return { status: 302, headers: { Location: '/UserInformation/MyAccount', 'Set-Cookie': 'test=ok' } };
    };
    const result = await service.login('one', SAVED_LOGIN, { allowOffline: false });
    assert.equal(result.success, true);
    assert.equal(storage.getItem('ums_pending_verification'), null);
    assert.deepEqual(storage.getJson('ums_credentials'), { username: 'one' });
    assert.equal(storage.getItem('ums_token'), 'local_session');
    assert.equal(schedule.getStudentIdForCurrentAccount(), '2024170001');
});

test('UMS reachability, invalid credentials and failed redirect probes cannot unlock a pending session', async () => {
    const { service, storage, records, http, vault } = fixture();
    service._markUmsOffline('maintenance');
    await service.login('typo', 'fixture');
    const schedule = new ScheduleService(storage.storage);
    schedule.setStudentIdForCurrentAccount('2024170001');
    const accepted = { status: 302, headers: { Location: '/UserInformation/MyAccount', 'Set-Cookie': 'test=ok' } };
    let reachable = false;
    http.request = async options => {
        if (options.method === 'POST') return accepted;
        if (!reachable && options.url.endsWith('/MyAccount')) return { status: 503, headers: {} };
        return { status: 200, headers: {}, data: 'fixture' };
    };
    assert.equal((await service.checkUmsStatus(true)).online, true);
    vault.login = async () => ({ status: 302, headers: { Location: '/App/Login_Form' } });
    await assert.rejects(service.login('typo', SAVED_LOGIN, { allowOffline: false }), { code: 'INVALID_CREDENTIALS' });
    vault.login = async () => accepted;
    await assert.rejects(service.login('typo', SAVED_LOGIN, { allowOffline: false }), { code: 'UMS_OFFLINE' });
    assert.equal(storage.getItem('ums_token'), 'pending_session');
    reachable = true;
    assert.equal((await service.login('correct', 'replacement', { allowOffline: false })).success, true);
    assert.equal(records.has('typo'), false);
    assert.equal(storage.getItem('ums_pending_verification'), null);
    assert.equal(storage.getItem('ums_token'), 'local_session');
    assert.equal(schedule.getStudentIdForCurrentAccount(), '2024170001');
});

test('manual login saves only after verification; silent renewal uses the native login operation', async () => {
    const { service, storage, records, http, vault } = fixture();
    const accepted = { status: 302, headers: { Location: '/UserInformation/MyAccount', 'Set-Cookie': 'test=ok' } };
    let posted = 0, renewed = 0;
    http.request = async options => {
        assert.equal(options.disableRedirects, true);
        if (options.method === 'POST') {
            posted++;
            assert.equal(records.size, 0);
            assert.equal(new URLSearchParams(options.data).get('password'), 'demo & only');
            return accepted;
        }
        return { status: 200, headers: {}, data: 'fixture' };
    };
    vault.login = async args => {
        renewed++;
        assert.deepEqual(args, { username: 'one', verificationToken: 'form', cookies: '' });
        return accepted;
    };
    assert.equal((await service.login('one', 'demo & only')).success, true);
    assert.equal(records.get('one'), 'demo & only');
    assert.deepEqual(storage.getJson('ums_credentials'), { username: 'one' });
    service.activeCookiesTime = null;
    await Promise.all([service.getValidCookies(), service.getValidCookies()]);
    assert.equal(posted, 1);
    assert.equal(renewed, 1);
    service.endSession();
    assert.equal(service.activeCookies, null);
});

test('UMS requests reject cross-origin redirects before following them', async () => {
    const { service, http } = fixture();
    let calls = 0;
    http.request = async () => {
        calls++;
        return { status: 302, headers: { location: 'https://example.org/' } };
    };
    await assert.rejects(service.login('one', 'fixture'), /Unexpected UMS redirect/);
    assert.equal(calls, 1);
    for (const url of ['http://ums.asu.edu.eg/', '//example.org/', 'https://ums.asu.edu.eg:8080/']) {
        assert.throws(() => service._resolveUmsUrl(url), /Unexpected UMS redirect/);
    }
});

test('forced reset during automatic recovery keeps grades locked until the new password works', async () => {
    const { service, storage, records, http, vault } = fixture();
    service._markUmsOffline('maintenance');
    await service.login('one', 'before');
    service.parser.parsePasswordResetPage = () => ({
        requestVerificationToken: 'form', email: 'fixture@example.invalid'
    });
    vault.login = async () => ({ status: 302, headers: { Location: '/App/SetPassword' } });
    http.request = async options => options.method === 'GET'
        ? { status: 200, headers: {}, data: 'fixture' }
        : { status: 302, headers: { Location: '/UserInformation/MyAccount', 'Set-Cookie': 'test=ok' } };
    const result = await service.login('one', SAVED_LOGIN, { allowOffline: false });
    assert.equal(result.passwordResetRequired, true);
    assert.equal(storage.getItem('ums_token'), 'pending_session');
    assert.equal(records.get('one'), 'before');
    await assert.rejects(service.getGPA(), { code: 'VERIFICATION_REQUIRED' });
    const next = 'Fixture9!';
    const reset = await service.submitPasswordReset({ newPassword: next, confirmPassword: next });
    assert.equal(reset.success, true);
    assert.equal(storage.getItem('ums_token'), 'local_session');
    assert.equal(storage.getItem('ums_pending_verification'), null);
    assert.equal(records.get('one'), next);
});

test('password reset replaces the encrypted record only after successful online verification', async () => {
    const { service, storage, records, http } = fixture();
    records.set('one', 'before');
    service._storePendingReset('one', 'before', 'test=pending', {
        requestVerificationToken: 'form', email: 'fixture@example.invalid'
    });
    assert.equal(service.pendingPasswordReset.currentPassword, null);
    const next = 'Fixture9!';
    const params = { newPassword: next, confirmPassword: next };
    let accepted = false;
    http.request = async options => {
        if (options.method === 'GET') return { status: 200, headers: {}, data: 'fixture' };
        if (options.url.endsWith('/App/SetPassword')) {
            assert.equal(options.disableRedirects, true);
            return { status: 302, headers: { Location: '/UserInformation/MyAccount' } };
        }
        assert.equal(new URLSearchParams(options.data).get('password'), next);
        return accepted
            ? { status: 302, headers: { Location: '/UserInformation/MyAccount', 'Set-Cookie': 'test=ok' } }
            : { status: 503, headers: {} };
    };
    assert.equal((await service.submitPasswordReset(params)).success, false);
    assert.equal(records.get('one'), 'before');
    accepted = true;
    assert.equal((await service.submitPasswordReset(params)).success, true);
    assert.equal(records.get('one'), next);
    assert.deepEqual(storage.getJson('ums_credentials'), { username: 'one' });
    assert.equal(service.pendingPasswordReset, null);
});

test('desktop removes old passwords and bearer tokens without a native bridge', async () => {
    const { storage } = fixture();
    globalThis.window = {};
    storage.setJson('ums_saved_accounts', [{ username: 'one', password: 'fixture' }]);
    storage.setItem('ums_token', 'legacy');
    await migrateCredentials(storage);
    assert.deepEqual(storage.getJson('ums_saved_accounts'), [{ username: 'one' }]);
    assert.equal(storage.getItem('ums_token'), null);
});
