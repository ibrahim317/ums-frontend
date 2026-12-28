import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const endpoint = new URL('https://core.rukn.cloud/mcp');
const callback = new URL('http://127.0.0.1:53687/callback');
const uuid = 'qztflxz1arhh4osd6i6ny0au';
const repo = 'ibrahim317/ums-updates';
export const origin = 'https://ums-updates.iaboelsoud.com';
const domain = new URL(origin).hostname;
const active = ['queued', 'analyzing', 'scheduled', 'provisioning', 'deploying'];

// The SDK handles discovery, registration, PKCE and refresh. Only the OS keyring
// persists this publisher's grant. Never import another client's OAuth session.
async function callbackCode(url, state) {
    if (url.origin !== endpoint.origin) throw Error('Unexpected OAuth issuer');
    const { promise, resolve, reject } = Promise.withResolvers();
    const server = createServer((req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        if (req.headers.host !== callback.host || req.method !== 'GET') return res.writeHead(403).end();
        if (req.url === '/login') return res.writeHead(302, { Location: url.href }).end();
        const { pathname, searchParams } = new URL(req.url, callback);
        if (pathname !== callback.pathname || searchParams.get('state') !== state) return res.writeHead(400).end();
        res.end('Return to the SGP publisher terminal. You can close this tab.');
        const code = searchParams.get('code');
        if (code) resolve(code);
        else reject(Error('Rukn authorization declined.'));
    });
    server.listen(Number(callback.port), callback.hostname);
    await once(server, 'listening');
    console.log(`Authorize SGP Web Publisher in your browser: ${callback.origin}/login`);
    const timer = setTimeout(() => reject(Error('Rukn sign-in timed out.')), 180_000);
    try {
        return await promise;
    } finally {
        clearTimeout(timer);
        server.close();
    }
}

async function authorize() {
    const { Entry } = await import('@napi-rs/keyring');
    const entry = new Entry('SGP Web Publisher', endpoint.href);
    const saved = JSON.parse(entry.getPassword() || '{}');
    const persist = () => entry.setPassword(JSON.stringify(saved));
    const state = randomBytes(32).toString('hex');
    let verifier, redirect;
    const provider = {
        redirectUrl: callback.href,
        clientMetadata: {
            client_name: 'SGP Web Publisher', redirect_uris: [callback.href],
            grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
            token_endpoint_auth_method: 'none', scope: 'mcp'
        },
        state: () => state,
        clientInformation: () => saved.client,
        saveClientInformation(client) { saved.client = client; persist(); },
        tokens: () => saved.tokens,
        saveTokens(tokens) {
            saved.tokens = tokens;
            saved.expires = Date.now() + (tokens.expires_in || 0) * 1000;
            persist();
        },
        invalidateCredentials(scope) {
            if (['all', 'client'].includes(scope)) delete saved.client;
            if (['all', 'client', 'tokens'].includes(scope)) delete saved.tokens;
            persist();
        },
        saveCodeVerifier(value) { verifier = value; },
        codeVerifier: () => verifier,
        redirectToAuthorization(url) { redirect = url; }
    };
    if (!saved.tokens || !(saved.expires > Date.now() + 900_000)) {
        const options = { serverUrl: endpoint, scope: 'mcp' };
        if (await auth(provider, options) === 'REDIRECT') {
            const authorizationCode = await callbackCode(redirect, state);
            if (await auth(provider, { ...options, authorizationCode }) !== 'AUTHORIZED') {
                throw Error('Rukn sign-in failed.');
            }
        }
    }
    return provider;
}

export async function connectRukn() {
    const client = new Client({ name: 'sgp-web-publisher', version: '1.0.0' });
    try {
        const authProvider = await authorize();
        await client.connect(new StreamableHTTPClientTransport(endpoint, { authProvider }));
        const { tools } = await client.listTools();
        for (const name of ['get_deployment_capabilities', 'validate_deployment_plan', 'submit_deployment_plan']) {
            if (!tools.some(tool => tool.name === name)) throw Error(`Rukn is missing ${name}.`);
        }
    } catch (error) {
        await client.close();
        if (error.message.startsWith('Rukn is missing')) throw error;
        throw Error('Could not connect to Rukn. Check your OS keyring, browser approval and network.');
    }
    return {
        close: () => client.close(),
        async call(name, args = {}) {
            try {
                const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
                if (result.isError) throw Error();
                return JSON.parse(result.content[0].text);
            } catch {
                throw Error(`Rukn ${name} failed. Check the Rukn dashboard before retrying.`);
            }
        }
    };
}

export async function checkTarget(call) {
    const capabilities = await call('get_deployment_capabilities');
    if (!capabilities.coolify_configured) throw Error('Rukn cannot deploy to Coolify.');
    const app = await call('get_application', { uuid, repository: `https://github.com/${repo}`, domain });
    if (app.uuid !== uuid || app.repository !== repo || new URL(app.fqdn).origin !== origin) {
        throw Error('Unexpected Rukn application.');
    }
}

export async function checkJobs(call, resumeCommit) {
    const jobs = await call('list_deployments', { uuid });
    const current = jobs.find(job => active.includes(job.status) || ['unknown', 'interrupted', 'review'].includes(job.status));
    if (current && (!resumeCommit || current.commit !== resumeCommit || !active.includes(current.status))) {
        throw Error(`Check existing Rukn deployment ${current.id} (${current.status}) before publishing.`);
    }
    return current || (resumeCommit && jobs.find(job => job.status === 'deployed' && job.commit === resumeCommit));
}

// Server maintenance only. Web releases use the signed upload API.
export async function deploy(call, commit, dockerfile, resume, wait = delay, { addVolume = false } = {}) {
    const input = {
        uuid, commit,
        plan: {
            version: 1, strategy: 'dockerfile', build: { dockerfile: 'Dockerfile' },
            runtime: { port: 8088, memory: '128Mi', env: ['GOMEMLIMIT=96MiB'] },
            database: { type: 'sqlite', ...(addVolume && { add_volume: true }) }, healthcheck: { path: '/healthz' }
        }
    };
    let job = await checkJobs(call, resume ? commit : undefined);
    if (!job) {
        const preview = await call('validate_deployment_plan', input);
        const p = preview.plan;
        if (!preview.valid || preview.uuid !== uuid || preview.commit !== commit ||
            preview.domain !== domain || preview.repo !== repo || p?.strategy !== 'dockerfile' ||
            p.dockerfile?.trim() !== dockerfile.trim() || p.memory_mib !== 128 || p.port !== 8088 ||
            p.database !== 'sqlite' || p.database_path || preview.add_volume !== (addVolume ? '/data' : undefined) ||
            p.health_path !== '/healthz' || p.env?.length !== 1 ||
            p.env[0] !== 'GOMEMLIMIT=96MiB') throw Error('Rukn preview differs from the expected deployment.');
        job = await call('submit_deployment_plan', input);
    }
    const id = job.id;
    for (let i = 0; ; i++) {
        if (!id || job.id !== id || job.application !== uuid || job.commit !== commit) {
            throw Error('Rukn returned an unexpected deployment.');
        }
        console.log(`Rukn ${id}: ${job.status}`);
        if (job.status === 'deployed') break;
        if (!active.includes(job.status) || i >= 60) throw Error(`Check Rukn deployment ${id} before retrying.`);
        await wait(10_000);
        job = await call('get_deployment', { id });
    }
    for (let i = 0; i < 12; i++) {
        const health = await call('get_application_health', { uuid });
        if (health.status === 'running:healthy' && new URL(health.url).origin === origin) {
            const usage = await call('get_resource_usage', { uuid });
            if (usage.memory_limit !== '128m') throw Error('Unexpected Coolify memory limit.');
            return;
        }
        await wait(10_000);
    }
    throw Error(`Rukn deployment ${id} did not become healthy.`);
}
