import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { parseRelease, verifyBundle } from '../updates/publish.mjs';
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
                database: 'none', health_path: '/healthz', env: ['GOMEMLIMIT=96MiB'] }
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
