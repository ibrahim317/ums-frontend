import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify, createHash } from 'node:crypto';
import { parseRelease, verifyBundle, options, upload } from '../updates/publish.mjs';
import { checkTarget, deploy, origin } from '../updates/rukn.mjs';

test('publisher checks signatures, build, rollout and ZIP contents before shipping', () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const key = publicKey.export({ format: 'der', type: 'spki' });
    const zip = Buffer.from('test bundle');
    function manifest(overrides) {
        const data = Buffer.from(JSON.stringify({
            channel: 'pilot', build: 23, sequence: 3, schema: 1, rollout: 100, scheduleContactCard: true,
            expires: 1900000000, bundle: createHash('sha256').update(zip).digest('hex'), ...overrides
        }));
        return { payload: data.toString('base64'), signature: sign('sha256', data, privateKey).toString('base64') };
    }
    const raw = manifest();
    const release = parseRelease(JSON.stringify(raw), key);
    verifyBundle(release, zip);
    assert.throws(() => verifyBundle(release, Buffer.from('other')), /ZIP/);
    assert.throws(() => parseRelease(JSON.stringify({ ...raw, payload: manifest({ sequence: 4 }).payload }), key), /signature/);
    for (const change of [{ build: 22 }, { channel: 'production' }, { rollout: 0 }, { sequence: 0 }]) {
        assert.throws(() => parseRelease(JSON.stringify(manifest(change)), key), /policy/);
    }
});

const commit = 'a'.repeat(40);
const uuid = 'qztflxz1arhh4osd6i6ny0au';
const repo = 'ibrahim317/ums-updates';
const job = { application: uuid, commit, id: 'release', status: 'deploying' };
const dockerfile = 'FROM scratch';
const noWait = async () => {};
function fixture(overrides = {}) {
    const calls = [];
    const responses = {
        get_deployment_capabilities: { coolify_configured: true },
        get_application: { uuid, repository: repo, fqdn: origin },
        list_deployments: [],
        validate_deployment_plan: {
            valid: true, uuid, commit, repo, domain: new URL(origin).hostname,
            plan: { strategy: 'dockerfile', dockerfile, memory_mib: 128, port: 8088,
                database: 'sqlite', health_path: '/healthz', env: ['GOMEMLIMIT=96MiB'] }
        },
        submit_deployment_plan: job,
        get_deployment: { ...job, status: 'deployed' },
        get_application_health: { status: 'running:healthy', url: origin },
        get_resource_usage: { memory_limit: '128m' },
        ...overrides
    };
    const call = async (name, args) => {
        calls.push({ name, args });
        assert.ok(Object.hasOwn(responses, name));
        return responses[name];
    };
    return { call, calls };
}

test('deployment submits the validated commit exactly once and checks the running app', async t => {
    t.mock.method(console, 'log', () => {});
    const { call, calls } = fixture();
    await checkTarget(call);
    await deploy(call, commit, dockerfile, false, noWait);
    const submits = calls.filter(c => c.name === 'submit_deployment_plan');
    assert.equal(submits.length, 1);
    assert.equal(submits[0].args.commit, commit);
    assert.equal(submits[0].args.uuid, uuid);
    assert.deepEqual(submits[0].args, calls.find(c => c.name === 'validate_deployment_plan').args);
    assert.equal(calls.at(-1).name, 'get_resource_usage');
});

test('resuming a deployment follows the existing job without another submission', async t => {
    t.mock.method(console, 'log', () => {});
    const { call, calls } = fixture({ list_deployments: [job] });
    await deploy(call, commit, dockerfile, true, noWait);
    assert.deepEqual(calls.map(c => c.name), [
        'list_deployments', 'get_deployment', 'get_application_health', 'get_resource_usage'
    ]);
});

test('a conflicting deployment or unexpected plan stops before submission', async () => {
    for (const overrides of [{ list_deployments: [job] }, { validate_deployment_plan: { valid: false } }]) {
        const { call, calls } = fixture(overrides);
        await assert.rejects(deploy(call, commit, dockerfile, false, noWait), /Rukn/);
        assert.ok(!calls.some(c => c.name === 'submit_deployment_plan'));
    }
});

test('server migration requires an explicit one-time mount and a matching preview', async t => {
    t.mock.method(console, 'log', () => {});
    const { call, calls } = fixture();
    const migrate = (...args) => deploy(...args, commit, dockerfile, false, noWait, { addVolume: true });
    await assert.rejects(migrate(call), /preview/);
    assert.ok(!calls.some(c => c.name === 'submit_deployment_plan'));
    await migrate(async (name, args) => {
        const result = await call(name, args);
        if (name === 'validate_deployment_plan') result.add_volume = '/data';
        return result;
    });
    const submitted = calls.find(c => c.name === 'submit_deployment_plan');
    assert.deepEqual(submitted.args.plan.database, { type: 'sqlite', add_volume: true });
});

test('direct publication is pilot by default and production and rollback are explicit', () => {
    assert.equal(options([]).channel, 'pilot');
    assert.equal(options(['--production']).channel, 'production');
    assert.equal(options(['--rollback', 'builtin']).rollback, 'builtin');
    assert.equal(options(['--production', '--rollback', 'a'.repeat(64)]).channel, 'production');
    for (const args of [['--rollback', 'x'], ['--validate', '--resume'], ['--rollback', 'builtin', '--resume'], ['--dry-run', '--validate'], ['--prod']]) {
        assert.throws(() => options(args));
    }
    verifyBundle({ bundle: 'builtin' }, Buffer.alloc(0));
    assert.throws(() => verifyBundle({ bundle: 'builtin' }, Buffer.from('zip')));
});

test('upload proof binds the manifest to its channel and operation; conflicts stop publication', async t => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const raw = Buffer.from('manifest');
    const zip = Buffer.from('zip');
    const fake = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
    for (const validate of [true, false]) {
        await upload('production', privateKey, { raw, zip }, validate);
        const [url, req] = fake.mock.calls.at(-1).arguments;
        const path = `/v1/production/23/${validate ? 'validate' : 'publish'}`;
        assert.equal(url, origin + path);
        assert.equal(req.redirect, 'error');
        assert.equal(req.method, 'POST');
        assert.equal(req.body.toString(), 'manifest\nzip');
        const proof = Buffer.from(req.headers.Authorization.slice(4), 'base64');
        assert.ok(verify('sha256', Buffer.from(`SGP POST ${path}\nmanifest`), publicKey, proof));
        assert.ok(!verify('sha256', Buffer.from(`SGP POST ${path}\nother`), publicKey, proof));
    }
    fake.mock.mockImplementation(async () => new Response(null, { status: 409 }));
    await assert.rejects(upload('production', privateKey, { raw, zip }), /409/);
});
