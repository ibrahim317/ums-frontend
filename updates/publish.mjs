import { execFileSync } from 'node:child_process';
import { createHash, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkJobs, checkTarget, connectRukn, deploy, origin } from './rukn.mjs';

const frontend = fileURLToPath(new URL('../', import.meta.url));
const service = resolve(frontend, '../ums-updates');
const feed = 'feed/v1/pilot/23';
const manifest = `${feed}/latest.json`;
const pin = 'e8cac3690913cd983c411eaa1564e80e460bc3aff5c5e77c35fe5b450e4f77ae';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const git = (cwd, ...args) => execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
}).trim();
const run = (cwd, command, args, env = process.env) =>
    execFileSync(command, args, { cwd, env, stdio: 'inherit' });

function clean(dir) {
    return !git(dir, 'status', '--porcelain', '--untracked-files=all');
}

function checkRepo(dir, name, { localOnly = false } = {}) {
    const expected = `ibrahim317/${name}`;
    for (const flags of [[], ['--push']]) {
        const url = git(dir, 'remote', 'get-url', '--all', ...flags, 'origin').replace(/\.git$/, '');
        if (![ `https://github.com/${expected}`, `git@github.com:${expected}` ].includes(url)) {
            throw Error(`Unexpected GitHub remote for ${name}.`);
        }
    }
    if (!clean(dir) || git(dir, 'branch', '--show-current') !== 'main') {
        throw Error(`${name}: review and commit your work on main before publishing.`);
    }
    const head = git(dir, 'rev-parse', 'HEAD');
    if (!localOnly && git(dir, 'ls-remote', 'origin', 'refs/heads/main').split(/\s/)[0] !== head) {
        throw Error(`${name}: local main must match GitHub main. Review and synchronize it first.`);
    }
    return head;
}

export function parseRelease(raw, key) {
    const { payload, signature } = JSON.parse(raw);
    const data = Buffer.from(payload, 'base64');
    if (!verify('sha256', data, { key, format: 'der', type: 'spki' }, Buffer.from(signature, 'base64'))) {
        throw Error('Invalid pilot signature.');
    }
    const release = JSON.parse(data);
    if (release.channel !== 'pilot' || release.schema !== 1 || release.build !== 23 ||
        !Number.isSafeInteger(release.sequence) || release.sequence < 1 ||
        !Number.isSafeInteger(release.expires) || !/^[0-9a-f]{64}$/.test(release.bundle) ||
        release.rollout !== 100 || release.scheduleContactCard !== true) {
        throw Error('Unexpected build or release policy. Review the pilot manually.');
    }
    return release;
}

export function verifyBundle(release, bytes) {
    if (bytes.length > 8 * 1024 * 1024 || sha256(bytes) !== release.bundle) {
        throw Error('Pilot ZIP does not match the signed manifest.');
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

async function liveFeed(key) {
    await download('/healthz', 0, 204);
    const raw = await download('/v1/pilot/23/latest.json', 16384);
    const release = parseRelease(raw, key);
    verifyBundle(release, await download(`/v1/pilot/23/${release.bundle}.zip`, 8 * 1024 * 1024));
    return { raw, release };
}

function localFeed(key, directory = service) {
    const raw = readFileSync(join(directory, manifest));
    const release = parseRelease(raw, key);
    verifyBundle(release, readFileSync(join(directory, feed, `${release.bundle}.zip`)));
    return { raw, release };
}

// Exercise the real Go packager without touching the real signing key or feed.
function preview(sequence) {
    const dir = mkdtempSync(join(tmpdir(), 'sgp-preview-'));
    try {
        const key = join(dir, 'temporary.pem');
        run(service, 'go', ['test', './...']);
        run(service, 'go', ['run', '.', 'keygen', '-key', key]);
        run(service, 'go', ['run', '.', 'publish', '-key', key, '-dir', join(dir, 'feed'),
            '-web', join(frontend, 'public'), '-channel', 'pilot', '-build', '23', '-sequence', String(sequence)]);
        localFeed(readFileSync(`${key}.pub`), dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

function signAndCommit(sequence, revision, key) {
    run(service, 'bash', ['scripts/prepare-pilot.sh', String(sequence)], {
        ...process.env, SGP_FRONTEND: frontend
    });
    const signed = localFeed(key);
    if (signed.release.sequence !== sequence || checkRepo(frontend, 'ums-frontend') !== revision) {
        throw Error('Frontend revision or signed sequence changed during signing. Review the feed.');
    }
    const zip = `${feed}/${signed.release.bundle}.zip`;
    git(service, 'add', '--', manifest, zip);
    git(service, 'commit', '--only', '-m', `Publish pilot 23 sequence ${sequence}`,
        '-m', `Frontend: ${revision}`, '--', manifest, zip);
    return signed;
}

export async function publish(args) {
    if (args.length > 1 || (args.length && !['--dry-run', '--resume'].includes(args[0]))) {
        throw Error('Usage: npm run publish:web [-- --dry-run | --resume]');
    }
    const dry = args[0] === '--dry-run';
    const resume = args[0] === '--resume';
    const key = readFileSync(join(frontend, 'android/app/pilot-public.der'));
    if (sha256(key) !== pin || !/^\s*versionCode 23\s*$/m.test(readFileSync(join(frontend, 'android/app/build.gradle'), 'utf8'))) {
        throw Error('This publisher supports only the build 23 pilot APK and its pinned public key.');
    }
    if (dry && !clean(frontend)) console.log('Previewing working files. A real release requires a clean, pushed main.');
    const revision = !dry && checkRepo(frontend, 'ums-frontend');
    const base = checkRepo(service, 'ums-updates', { localOnly: resume });
    const previous = localFeed(key);
    const live = await liveFeed(key);
    const next = previous.release.sequence + 1;
    if (resume) {
        if (git(service, 'log', '-1', '--format=%(trailers:key=Frontend,valueonly)') !== revision ||
            !(live.raw.equals(previous.raw) || live.raw.equals(execFileSync('git', ['show', `HEAD^:${manifest}`], { cwd: service })))) {
            throw Error('Cannot resume: verify the source revision, release commit and deployed manifest.');
        }
    } else if (!live.raw.equals(previous.raw)) {
        throw Error('Git and the live feed differ. Check the last deployment or use --resume.');
    }
    console.log(`Verified live pilot 23 sequence ${live.release.sequence}.`);
    run(frontend, 'npm', ['test']);
    if (dry) {
        preview(next);
        console.log(`Dry run passed for sequence ${next}. No changes published.`);
        return;
    }
    const client = await connectRukn();
    try {
        await checkTarget(client.call);
        await checkJobs(client.call, resume ? base : undefined);
        if (checkRepo(frontend, 'ums-frontend') !== revision ||
            checkRepo(service, 'ums-updates', { localOnly: resume }) !== base) {
            throw Error('Checkout changed during preflight.');
        }
        const signed = resume ? previous : signAndCommit(next, revision, key);
        if (signed.release.expires <= Date.now() / 1000) throw Error('Release has expired.');
        const commit = checkRepo(service, 'ums-updates', { localOnly: true });
        if (!signed.raw.equals(execFileSync('git', ['show', `${commit}:${manifest}`], { cwd: service }))) {
            throw Error('The release commit does not contain the expected manifest.');
        }
        verifyBundle(signed.release, execFileSync('git', ['show', `${commit}:${feed}/${signed.release.bundle}.zip`],
            { cwd: service, maxBuffer: 8 * 1024 * 1024 }));
        console.log(`Release ${commit}. If interrupted, rerun npm run publish:web -- --resume`);
        const remote = git(service, 'ls-remote', 'origin', 'refs/heads/main').split(/\s/)[0];
        if (remote !== commit) {
            if (git(service, 'rev-parse', 'HEAD^') !== remote) throw Error('GitHub main changed. Review before publishing.');
            run(service, 'git', ['push', 'origin', `${commit}:refs/heads/main`]);
        }
        if (checkRepo(service, 'ums-updates') !== commit) throw Error('Could not confirm release on GitHub.');
        await deploy(client.call, commit, git(service, 'show', `${commit}:Dockerfile`), resume);
        const deployed = await liveFeed(key);
        if (!deployed.raw.equals(signed.raw)) throw Error('Live manifest does not match the release.');
        console.log(`Verified pilot 23 sequence ${deployed.release.sequence}, SHA-256 ${deployed.release.bundle}`);
    } finally {
        await client.close();
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    publish(process.argv.slice(2)).catch(error => {
        console.error(error.status != null ? `Publisher command failed (exit ${error.status}). Check Git and prerequisites.` : error.message);
        process.exitCode = 1;
    });
}
