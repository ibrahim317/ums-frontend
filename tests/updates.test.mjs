import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// public/ is loaded as browser modules, while the Express project uses CommonJS.
registerHooks({
    load(url, context, next) {
        return next(url, url.includes('/public/js/') ? { ...context, format: 'module' } : context);
    }
});
const { UpdaterService } = await import('../public/js/services/UpdaterService.js');
const { appState } = await import('../public/js/services/AppState.js');

function setup() {
    const calls = [];
    const storage = new Map();
    globalThis.localStorage = {
        getItem: key => storage.get(key),
        setItem: (key, value) => storage.set(key, value)
    };
    const elements = new Map(['update-modal', 'update-modal-message', 'update-download-btn', 'update-close-btn']
        .map(key => [key, { classList: { add() {}, contains: () => true, remove: () => calls.push(key) } }]));
    globalThis.document = { addEventListener() {}, getElementById: id => elements.get(id) };
    const native = {
        addListener() {},
        webReady: async () => calls.push('ready'),
        getVersionInfo: async () => ({ version: '2.2.0', build: 22, bundle: 'abcd', revision: 17, scheduleContactCard: false })
    };
    globalThis.window = { Capacitor: { Plugins: { AppUpdater: native } } };
    globalThis.fetch = async () => {
        calls.push('github');
        return { ok: true, json: async () => ({
            tag_name: 'v2.3.0', assets: [{ name: 'SGP-v2.3.0.apk', browser_download_url: 'https://example.com/app.apk' }]
        }) };
    };
    return { calls, elements, native, storage };
}

test('web readiness and settings never use GitHub or the installation modal', async () => {
    const { calls } = setup();
    const updater = new UpdaterService();
    await updater.webReady();
    assert.deepEqual(calls, ['ready']);
    assert.equal(appState.scheduleContactCard, false);
});

test('the installed native version controls APK comparisons', async () => {
    const { calls, native } = setup();
    native.getVersionInfo = async () => ({ version: '2.3.0' });
    await new UpdaterService().checkUpdates();
    assert.deepEqual(calls, ['github']);
});

test('APK dismissal survives relaunch and manual checks bypass throttling', async () => {
    const { calls, elements, storage } = setup();
    await new UpdaterService().checkUpdates();
    elements.get('update-close-btn').onclick();
    assert.equal(storage.get('dismissed_update_version'), 'v2.3.0');
    calls.length = 0;
    await new UpdaterService().checkUpdates();
    assert.deepEqual(calls, []);
    storage.delete('last_apk_check');
    const updater = new UpdaterService();
    await updater.checkUpdates();
    assert.deepEqual(calls, ['github']);
    await updater.checkUpdates(true);
    assert.equal(calls.at(-1), 'update-modal');
});

test('browser startup works without the Android plugin', async () => {
    const { calls } = setup();
    globalThis.window = {};
    await new UpdaterService().webReady();
    assert.deepEqual(calls, []);
});
