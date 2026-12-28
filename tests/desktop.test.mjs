import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);

test('desktop sessions isolate provisional access, verified accounts and resets', async t => {
    // Never open the user's real database or call the university.
    const Database = require('better-sqlite3');
    const root = mkdtempSync(join(tmpdir(), 'sgp-desktop-'));
    const legacy = new Database(join(root, 'auth.db'));
    legacy.exec('CREATE TABLE users (username TEXT, password TEXT)');
    legacy.close();
    const db = require('../src/db/database')(root);
    require.cache[require.resolve('../src/db/database')].exports = () => db;
    const ums = require('../src/services/umsClient');
    let offline = true;
    let attempts = 0;
    t.mock.method(ums, 'loginToUMS', async (username, password) => {
        attempts++;
        if (offline) throw Object.assign(Error(), { code: 'UMS_OFFLINE' });
        if (password === 'incorrect') throw new ums.InvalidCredentialsError();
        if (password !== 'test') throw Error('Unexpected fixture password');
        if (username === 'reset') throw Object.assign(Error(), {
            code: 'PASSWORD_RESET_REQUIRED', cookies: 'test=reset', resetInfo: {}
        });
        return 'test=accepted';
    });
    t.mock.method(ums, 'submitPasswordReset', async () => ({ success: true, cookies: 'test=changed' }));
    const server = require('../server').listen(0, '127.0.0.1');
    t.after(() => { server.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}/api/`;
    const request = (path, cookie = '', body) => fetch(base + path, {
        method: body ? 'POST' : 'GET',
        headers: { cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='users'").get(), undefined);
    if (process.platform !== 'win32') assert.equal(statSync(join(root, 'auth.db')).mode & 0o777, 0o600);
    const unavailable = await request('login', '', { username: 'demo', password: 'test', allowOffline: false });
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.headers.get('set-cookie'), null);
    const begin = async (username, password = 'test') => {
        const res = await request('login', '', { username, password, allowOffline: true });
        const data = await res.json();
        assert.equal(data.token, 'pending_session');
        assert.equal(data.pendingVerification, true);
        assert.equal(data.password, undefined);
        const header = res.headers.get('set-cookie');
        assert.match(header, /HttpOnly/);
        assert.match(header, /SameSite=Strict/);
        return header.split(';')[0];
    };
    const temporary = await begin('demo');
    assert.deepEqual(await (await request('pending-login', temporary)).json(),
        { username: 'demo', needsCorrection: false });
    for (const endpoint of ['session', 'academic-years', 'grades/year-work', 'grades/gpa',
        'grades/my-account', 'grades/current-courses', 'questionnaires', 'questionnaires/form']) {
        assert.equal((await request(endpoint, temporary)).status, 401, endpoint);
    }
    assert.equal((await request('questionnaires/submit', temporary, {})).status, 401);
    assert.equal((await request('reset-password', temporary, {})).status, 401);
    assert.equal((await request('pending-login', temporary, { username: 'demo' })).status, 503);
    const before = attempts;
    ums.markUmsOffline('connect_timeout');
    const rejected = await begin('typo', 'incorrect');
    const logout = await begin('logout');
    const forceReset = await begin('reset');
    assert.equal(attempts, before, 'a known outage opens Schedule directly');
    assert.equal((await request('logout', logout, {})).status, 204);
    offline = false;
    ums.markUmsOnline();
    assert.equal((await request('pending-login', logout, { username: 'logout' })).status, 401);
    assert.equal((await request('pending-login', temporary, { username: 'typo' })).status, 401);
    assert.equal(attempts, before);
    const wrong = await request('pending-login', rejected, { username: 'typo' });
    assert.equal((await wrong.json()).credentialsChanged, true);
    assert.equal((await request('pending-login', rejected, { username: 'typo' })).status, 401);
    assert.equal(attempts, before + 1, 'discard rejected credentials');
    assert.equal((await request('session', rejected)).status, 401);
    const corrected = await request('login', rejected, { username: 'demo', password: 'test', allowOffline: false });
    assert.equal((await corrected.json()).token, 'local_session');
    const promoted = await request('pending-login', temporary, { username: 'demo' });
    assert.equal((await promoted.json()).token, 'local_session');
    const verified = promoted.headers.get('set-cookie').split(';')[0];
    assert.notEqual(verified, temporary);
    assert.equal((await request('session', verified)).status, 200);
    assert.equal((await request('pending-login', temporary)).status, 401);
    assert.equal((await request('session', temporary)).status, 401);
    const login = await request('login', '', { username: 'demo', password: 'test' });
    assert.deepEqual(await login.json(), { success: true, token: 'local_session', username: 'demo' });
    const header = login.headers.get('set-cookie');
    assert.match(header, /HttpOnly/);
    assert.match(header, /SameSite=Strict/);
    const cookie = header.split(';')[0];
    assert.equal((await request('session', cookie)).status, 200);
    assert.equal((await request('logout', cookie, {})).status, 204);
    assert.equal((await request('session', cookie)).status, 401);
    const pending = await request('pending-login', forceReset, { username: 'reset' });
    assert.equal((await pending.json()).passwordResetRequired, true);
    const resetCookie = pending.headers.get('set-cookie').split(';')[0];
    assert.equal((await request('session', resetCookie)).status, 401);
    assert.equal((await request('reset-password', resetCookie, {})).status, 200);
    assert.equal((await request('reset-password', resetCookie, {})).status, 401);
});

test('a login redirect followed by an outage or a login form cannot authenticate a desktop session', async t => {
    const ums = require('../src/services/umsClient');
    const login = ums.loginToUMS;
    let probe = { status: 503, headers: {}, data: 'unavailable' };
    t.mock.method(ums.umsAxios, 'get', async url => url.endsWith('Login_Form')
        ? { headers: {}, data: '<input name="__RequestVerificationToken" value="fixture">' }
        : probe);
    t.mock.method(ums.umsAxios, 'post', async () => ({
        status: 302, headers: { location: '/UserInformation/MyAccount', 'set-cookie': ['demo=ok'] }
    }));
    await assert.rejects(login('demo', 'test'), { code: 'UMS_OFFLINE' });
    probe = { status: 200, headers: {}, data: '<form><input name="LoginName"></form>' };
    await assert.rejects(login('demo', 'test'), { code: 'INVALID_CREDENTIALS' });
    probe = { status: 200, headers: {}, data: '<main>Account</main>' };
    assert.match(await login('demo', 'test'), /demo=ok/);
});
