import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const frontend = fileURLToPath(new URL('../', import.meta.url));
const service = resolve(frontend, '../ums-updates');
const origin = 'https://ums-updates.iaboelsoud.com';
const pins = {
    pilot: 'e8cac3690913cd983c411eaa1564e80e460bc3aff5c5e77c35fe5b450e4f77ae',
    production: 'b1cb8fef9d679c9e9f680933ba91d54dcb88fc77b43ac2acb94a99edefc498c5'
};
const digest = /^[0-9a-f]{64}$/;
const maxZip = 8 * 1024 * 1024;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const git = (cwd, ...args) => execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
}).trim();
const run = (cwd, command, args) => execFileSync(command, args, { cwd, stdio: 'inherit' });

function checkRepo(dir, name) {
    const expected = `ibrahim317/${name}`;
    const url = git(dir, 'remote', 'get-url', '--all', 'origin').replace(/\.git$/, '');
    if (![ `https://github.com/${expected}`, `git@github.com:${expected}` ].includes(url)) {
        throw Error(`Unexpected GitHub remote for ${name}.`);
    }
    if (git(dir, 'status', '--porcelain', '--untracked-files=all') || git(dir, 'branch', '--show-current') !== 'main') {
        throw Error(`${name}: review and commit your work on main before publishing.`);
    }
    const head = git(dir, 'rev-parse', 'HEAD');
    if (git(dir, 'ls-remote', 'origin', 'refs/heads/main').split(/\s/)[0] !== head) {
        throw Error(`${name}: local main must match GitHub main.`);
    }
    return head;
}

export function parseRelease(raw, key, channel = 'pilot') {
    const { payload, signature } = JSON.parse(raw);
    const data = Buffer.from(payload, 'base64');
    if (!verify('sha256', data, { key, format: 'der', type: 'spki' }, Buffer.from(signature, 'base64'))) {
        throw Error('Invalid release signature.');
    }
    const release = JSON.parse(data);
    if (release.channel !== channel || release.schema !== 1 || release.build !== 23 ||
        !Number.isSafeInteger(release.sequence) || release.sequence < 1 ||
        !Number.isSafeInteger(release.expires) || !(release.bundle === 'builtin' || digest.test(release.bundle)) ||
        release.rollout !== 100 || release.scheduleContactCard !== true) {
        throw Error('Unexpected build or release policy. Review the feed manually.');
    }
    return release;
}

export function verifyBundle(release, bytes) {
    if (bytes.length > maxZip || (release.bundle === 'builtin' ? bytes.length !== 0 : sha256(bytes) !== release.bundle)) {
        throw Error('ZIP does not match the signed manifest.');
    }
}

async function download(path, limit, status = 200) {
    const response = await fetch(origin + path, {
        redirect: 'error', signal: AbortSignal.timeout(30_000), cache: 'no-store'
    });
    if (response.status !== status) throw Error(`HTTP ${response.status} for ${path}`);
    const chunks = [];
    for await (const chunk of response.body ?? []) {
        limit -= chunk.length;
        if (limit < 0) throw Error(`Oversized response for ${path}`);
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

async function archive(channel, bundle) {
    if (bundle === 'builtin') return Buffer.alloc(0);
    const zip = await download(`/v1/${channel}/23/${bundle}.zip`, maxZip);
    verifyBundle({ bundle }, zip);
    return zip;
}

async function liveFeed(channel, key) {
    await download('/healthz', 0, 204);
    const raw = await download(`/v1/${channel}/23/latest.json`, 16384);
    const release = parseRelease(raw, key, channel);
    const zip = await archive(channel, release.bundle);
    return { raw, release, zip };
}

function signingKey(channel, path) {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.uid !== process.getuid() || ![0o400, 0o600].includes(stat.mode & 0o777) ||
        [frontend, service].some(dir => realpathSync(path).startsWith(realpathSync(dir) + sep))) {
        throw Error('Use an owner-only signing key outside both repositories.');
    }
    const privateKey = createPrivateKey(readFileSync(path));
    const key = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
    if (sha256(key) !== pins[channel]) throw Error('Wrong signing identity.');
    return privateKey;
}

// The upload proof is separate from the public APK signature and bound to the
// exact endpoint. A validation request can never be used to publish.
export async function upload(channel, privateKey, { raw, zip }, validate = false) {
    const path = `/v1/${channel}/23/${validate ? 'validate' : 'publish'}`;
    const proof = sign('sha256', Buffer.concat([Buffer.from(`SGP POST ${path}\n`), raw]), privateKey);
    const response = await fetch(origin + path, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
        headers: { Authorization: `SGP ${proof.toString('base64')}`, 'Content-Type': 'application/octet-stream' },
        body: Buffer.concat([raw, Buffer.from('\n'), zip])
    });
    if (response.status !== 204) throw Error(`Upload HTTP ${response.status}. Check the live sequence before retrying.`);
}

export function options(args) {
    const { values } = parseArgs({ args, options: {
        production: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, resume: { type: 'boolean' },
        validate: { type: 'boolean' }, rollback: { type: 'string' }
    } });
    const { production, 'dry-run': dry, resume, validate, rollback } = values;
    if ((rollback !== undefined && rollback !== 'builtin' && !digest.test(rollback)) ||
        (resume && (dry || rollback || validate)) || (validate && (dry || rollback))) {
        throw Error('Use [--production] [--dry-run] [--rollback SHA256|builtin] or --resume or --validate.');
    }
    return { channel: production ? 'production' : 'pilot', dry, resume, validate, rollback };
}

async function prepare(dir, { channel, rollback, dry }, revision, path, sequence) {
    const flags = ['-key', path, '-dir', dir, '-channel', channel, '-build', '23',
        '-rollout', '100', '-sequence', String(sequence)];
    if (rollback === 'builtin') {
        flags.push('-builtin');
    } else if (rollback) {
        const file = join(dir, 'previous.zip');
        writeFileSync(file, await archive(channel, rollback));
        flags.push('-archive', file);
    } else if (dry) {
        flags.push('-web', join(frontend, 'public'));
    } else {
        const tar = join(dir, 'source.tar');
        run(frontend, 'git', ['archive', '-o', tar, revision, 'public']);
        run(dir, 'tar', ['-xf', tar]);
        flags.push('-web', join(dir, 'public'));
    }
    run(service, 'go', ['run', '.', 'publish', ...flags]);
}

export async function publish(args) {
    const opts = options(args);
    const { channel, dry, resume, validate, rollback } = opts;
    const key = readFileSync(join(frontend, `android/app/${channel}-public.der`));
    if (sha256(key) !== pins[channel] || !/^\s*versionCode 23\s*$/m.test(readFileSync(join(frontend, 'android/app/build.gradle'), 'utf8'))) {
        throw Error('This publisher supports the pinned build 23 APK only.');
    }
    const revision = !dry && checkRepo(frontend, 'ums-frontend');
    const signer = !dry && checkRepo(service, 'ums-updates');
    const live = await liveFeed(channel, key);
    const next = live.release.sequence + 1;
    console.log(`Verified live ${channel} 23 sequence ${live.release.sequence}.`);
    const state = join(homedir(), '.local/state/sgp', `${channel}-23`);
    const pending = join(state, 'pending');
    if (!dry && !validate && !resume && existsSync(pending)) throw Error('Unfinished upload. Check --resume first.');
    run(frontend, 'npm', ['test']);
    run(service, 'go', ['test', './...']);
    const dir = mkdtempSync(join(tmpdir(), 'sgp-publish-'));
    try {
        const path = dry ? join(dir, 'test.pem') :
            process.env[`SGP_${channel.toUpperCase()}_KEY`] || join(homedir(), `.config/sgp/ums-updates-${channel}.pem`);
        if (dry) run(service, 'go', ['run', '.', 'keygen', '-key', path]);
        const privateKey = !dry && signingKey(channel, path);
        if (validate) {
            await upload(channel, privateKey, live, true);
            console.log('Server accepted the current signed release for validation. No changes published.');
            return;
        }
        if (!resume) await prepare(dir, opts, revision, path, next);
        const folder = resume ? pending : join(dir, 'v1', channel, '23');
        const raw = readFileSync(join(folder, 'latest.json'));
        const release = parseRelease(raw, dry ? readFileSync(path + '.pub') : key, channel);
        const zip = release.bundle === 'builtin' ? Buffer.alloc(0) : readFileSync(join(folder, `${release.bundle}.zip`));
        verifyBundle(release, zip);
        if (rollback && release.bundle !== rollback) throw Error('Rollback digest mismatch.');
        if (resume && readFileSync(join(pending, 'revision'), 'utf8') !== revision) throw Error('Resume requires the original commit.');
        if (release.expires <= Date.now() / 1000 || (release.sequence !== next && !(resume && live.raw.equals(raw)))) {
            throw Error('Stale or conflicting release. Review the live and pending manifests.');
        }
        if (dry) {
            console.log(`Dry run passed for ${channel} sequence ${next}. No changes published.`);
            return;
        }
        if (checkRepo(frontend, 'ums-frontend') !== revision || checkRepo(service, 'ums-updates') !== signer) {
            throw Error('Checkout changed during preflight.');
        }
        if (!resume) {
            mkdirSync(state, { recursive: true, mode: 0o700 });
            const stage = mkdtempSync(join(state, 'stage-'));
            writeFileSync(join(stage, 'revision'), revision);
            writeFileSync(join(stage, 'latest.json'), raw);
            if (zip.length) writeFileSync(join(stage, `${release.bundle}.zip`), zip);
            renameSync(stage, pending);
        }
        console.log(`If interrupted: npm run publish:web -- ${channel === 'production' ? '--production ' : ''}--resume`);
        if (!live.raw.equals(raw)) await upload(channel, privateKey, { raw, zip });
        const deployed = await liveFeed(channel, key);
        if (!deployed.raw.equals(raw)) throw Error('Live manifest does not match the release.');
        renameSync(pending, join(state, String(release.sequence)));
        console.log(`Verified ${channel} 23 sequence ${release.sequence}, bundle ${release.bundle}`);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    publish(process.argv.slice(2)).catch(error => {
        console.error(error.status != null ? `Publisher command failed (exit ${error.status}). Check Git and prerequisites.` : error.message);
        process.exitCode = 1;
    });
}
