// Polyfill for File to prevent undici crashes on Node 18 pkg binaries
if (typeof global.File === 'undefined') {
    global.File = class File {};
}

const express = require('express');
const path = require('path');
const crypto = require('crypto');

const db = require('./src/db/database')();
const umsClient = require('./src/services/umsClient');
const gradesService = require('./src/services/gradesService');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use((req, res, next) => {
    const host = req.get('host');
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ||
        (req.get('origin') && req.get('origin') !== `http://${host}`) ||
        (req.method === 'POST' && !req.is('application/json'))) {
        return res.sendStatus(403);
    }
    res.set('X-Frame-Options', 'DENY');
    if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
    next();
});
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// Loopback only. A pending login has no UMS cookies or access to the academic cache.
const sessions = new Map();
const pendingKey = crypto.generateKeySync('aes', { length: 256 });
function encryptPending(username, password) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', pendingKey, iv);
    cipher.setAAD(Buffer.from(username));
    const ciphertext = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()]);
    return { iv, ciphertext, tag: cipher.getAuthTag() };
}
function decryptPending({ username, credential }) {
    const decipher = crypto.createDecipheriv('aes-256-gcm', pendingKey, credential.iv);
    decipher.setAAD(Buffer.from(username));
    decipher.setAuthTag(credential.tag);
    const bytes = decipher.update(credential.ciphertext);
    try {
        decipher.final();
        return bytes.toString('utf8');
    } finally {
        bytes.fill(0);
    }
}

const cookieOptions = { httpOnly: true, sameSite: 'strict', path: '/api' };
const sessionId = req => /(?:^|;\s*)sgp=([a-f0-9]{64})(?:;|$)/.exec(req.get('cookie') || '')?.[1];
const currentSession = req => {
    const session = sessions.get(sessionId(req));
    if (session?.expires > Date.now()) return session;
    sessions.delete(sessionId(req));
};
const replaceSession = (res, session) => {
    const id = crypto.randomBytes(32).toString('hex');
    const maxAge = (session.resetInfo ? 10 : 30) * 60_000;
    sessions.delete(sessionId(res.req));
    sessions.set(id, { ...session, expires: Date.now() + maxAge });
    res.cookie('sgp', id, { ...cookieOptions, maxAge });
};
const startSession = (res, username, cookies, resetInfo = null) => {
    if (!cookies) throw new Error('No UMS session');
    replaceSession(res, { username, cookies, resetInfo });
};
setInterval(() => {
    for (const [id, session] of sessions) if (session.expires <= Date.now()) sessions.delete(id);
}, 60_000).unref();

const authenticateToken = (req, res, next) => {
    const user = currentSession(req);
    if (!user?.cookies || user.resetInfo) return res.status(401).json({ success: false, error: 'Sign in again.' });
    req.user = user;
    next();
};
app.get('/api/session', authenticateToken, (req, res) => res.json({ username: req.user.username }));
app.get('/api/pending-login', (req, res) => {
    const session = currentSession(req);
    if (!session?.pending) return res.status(401).json({ success: false });
    res.json({ username: session.username, needsCorrection: !session.credential });
});
app.post('/api/logout', (req, res) => {
    sessions.delete(sessionId(req));
    res.clearCookie('sgp', cookieOptions).sendStatus(204);
});

const getUmsOfflineMessage = (lang = 'ar', reason = 'unreachable') => {
    const isAr = lang === 'ar';
    if (reason === 'dns_error') {
        return isAr
            ? 'تعذر الوصول إلى موقع نظام UMS الرسمي (ums.asu.edu.eg). تحقق من اتصالك بالإنترنت أو حاول لاحقاً.'
            : 'Unable to reach official UMS (ums.asu.edu.eg). Please check your internet connection or try again later.';
    }
    return isAr
        ? 'نظام UMS الرسمي (ums.asu.edu.eg) متوقف حالياً ولا يستجيب. يرجى المحاولة لاحقاً عند عودة الموقع للعمل.'
        : 'The official UMS (ums.asu.edu.eg) is currently offline and not responding. Please try again later.';
};

// --- UMS REACHABILITY / HEALTH ENDPOINT ---
app.get('/api/ums-status', async (req, res) => {
    const force = req.query.force === 'true';
    try {
        const status = await umsClient.checkUmsReachability({ force });
        res.json({ success: true, ...status });
    } catch (error) {
        res.json({
            success: true,
            online: false,
            slow: false,
            reason: error.reason || 'unreachable',
            statusCode: error.statusCode || null,
            latencyMs: 0,
            checkedAt: new Date().toISOString()
        });
    }
});

const getPasswordResetPayloadForUser = (res, { cookies, resetInfo }, username) => {
    startSession(res, username, cookies, resetInfo || {});
    return {
        passwordResetRequired: true,
        resetInfo: {
            username,
            email: resetInfo?.email || '',
            studentName: resetInfo?.studentName || '',
            error: resetInfo?.error || '',
            passwordPattern: resetInfo?.passwordPattern || umsClient.UMS_PASSWORD_REGEX.source
        }
    };
};

function beginPending(res, username, password, reason) {
    replaceSession(res, { username, pending: true, credential: encryptPending(username, password) });
    return res.json({
        success: true, token: 'pending_session', username, offlineLogin: true,
        pendingVerification: true, umsOffline: true, umsOfflineReason: reason || 'unreachable'
    });
}

app.post('/api/login', async (req, res) => {
    const { username, password, allowOffline } = req.body || {};
    const trimmedUsername = typeof username === 'string' ? username.trim() : '';

    if (!trimmedUsername || typeof password !== 'string' || !password) {
        return res.status(400).json({ success: false, error: 'Username and password are required.' });
    }

    if (allowOffline === true && umsClient.isUmsKnownOffline()) {
        return beginPending(res, trimmedUsername, password, umsClient.getUmsHealthSnapshot().reason);
    }
    return verifyLogin(req, res, trimmedUsername, password, allowOffline === true);
});

app.post('/api/pending-login', async (req, res) => {
    const session = currentSession(req);
    if (!session?.pending || !session.credential || session.username !== req.body?.username) {
        return res.status(401).json({ success: false, credentialsChanged: true });
    }
    if (session.verifying) return res.status(409).json({ success: false });
    session.verifying = true;
    try {
        return await verifyLogin(req, res, session.username, decryptPending(session), false);
    } finally {
        session.verifying = false;
    }
});

async function verifyLogin(req, res, username, password, allowOffline) {
    const previous = currentSession(req);
    // Logout, session expiry or another login during the request invalidates this attempt.
    const cancelled = () => previous && currentSession(req) !== previous;
    try {
        const initialCookies = await umsClient.loginToUMS(username, password);
        if (cancelled()) return res.status(401).json({ success: false });
        startSession(res, username, umsClient.mergeCookies(initialCookies, null));
        res.json({ success: true, token: 'local_session', username });
    } catch (error) {
        if (cancelled()) return res.status(401).json({ success: false });
        if (error.code === 'PASSWORD_RESET_REQUIRED') {
            const payload = getPasswordResetPayloadForUser(res, error, username);
            return res.status(200).json({
                success: false,
                ...payload,
                error: 'يتطلب نظام UMS إعادة تعيين كلمة المرور قبل المتابعة.'
            });
        }
        if (error.code === 'UMS_OFFLINE' || error.code === 'UMS_SLOW_TIMEOUT') {
            if (allowOffline) return beginPending(res, username, password, error.reason);
            return res.status(503).json({
                success: false,
                umsOffline: true,
                umsOfflineReason: error.reason || 'unreachable',
                error: error.message || getUmsOfflineMessage('ar', error.reason)
            });
        }
        if (error.code === 'INVALID_CREDENTIALS') {
            if (previous?.pending) delete previous.credential;
            return res.status(401).json({
                success: false,
                credentialsChanged: true,
                error: error.message || 'اسم المستخدم أو كلمة المرور غير صحيحة.'
            });
        }
        res.status(401).json({ success: false, error: 'اسم المستخدم أو كلمة المرور غير صحيحة، أو تعذر الاتصال بنظام UMS.' });
    }
}

// --- PASSWORD RESET ENDPOINT ---
app.post('/api/reset-password', async (req, res) => {
    const { newPassword, confirmPassword } = req.body || {};

    try {
        const session = currentSession(req);
        if (!session?.resetInfo) {
            return res.status(401).json({
                success: false,
                error: 'انتهت جلسة إعادة تعيين كلمة المرور. يرجى تسجيل الدخول مرة أخرى.'
            });
        }

        const result = await umsClient.submitPasswordReset({
            cookies: session.cookies,
            username: session.username,
            email: session.resetInfo?.email || '',
            requestVerificationToken: session.resetInfo?.requestVerificationToken || '',
            newPassword,
            confirmPassword
        });

        if (result.success) {
            for (const [id, other] of sessions) {
                if (other.username === session.username) sessions.delete(id);
            }
            startSession(res, session.username, umsClient.mergeCookies(result.cookies, null));
            return res.json({
                success: true,
                token: 'local_session',
                username: session.username
            });
        }

        // Update stored session with latest cookies and CSRF token for retry
        session.cookies = result.cookies || session.cookies;
        if (result.resetInfo) {
            session.resetInfo = {
                ...session.resetInfo,
                ...result.resetInfo,
                email: result.resetInfo.email || session.resetInfo?.email || '',
                studentName: result.resetInfo.studentName || session.resetInfo?.studentName || ''
            };
        }

        return res.status(400).json({
            success: false,
            error: result.error || 'فشل تغيير كلمة المرور.',
            resetInfo: {
                username: session.username,
                email: session.resetInfo?.email || '',
                studentName: session.resetInfo?.studentName || '',
                error: result.error || '',
                passwordPattern: session.resetInfo?.passwordPattern || umsClient.UMS_PASSWORD_REGEX.source
            }
        });
    } catch (error) {
        if (error.code === 'UMS_OFFLINE') {
            return res.status(503).json({
                success: false,
                umsOffline: true,
                umsOfflineReason: error.reason || 'unreachable',
                error: error.message || getUmsOfflineMessage('ar', error.reason)
            });
        }
        return res.status(500).json({
            success: false,
            error: 'تعذر إتمام تغيير كلمة المرور. يرجى المحاولة مرة أخرى.'
        });
    }
});

const mergeCookieStrings = (oldCookies, setCookieHeader) => {
    const cookieMap = new Map();
    const parseCookieStr = (str) => {
        if (!str) return;
        str.split(';').forEach(part => {
            const trimmed = part.trim();
            const eqIdx = trimmed.indexOf('=');
            if (eqIdx > 0) {
                const k = trimmed.slice(0, eqIdx).trim();
                const v = trimmed.slice(eqIdx + 1).trim();
                if (!['path', 'domain', 'expires', 'secure', 'httponly', 'samesite'].includes(k.toLowerCase())) {
                    cookieMap.set(k, v);
                }
            }
        });
    };
    parseCookieStr(oldCookies);
    if (Array.isArray(setCookieHeader)) {
        setCookieHeader.forEach(c => parseCookieStr(c.split(';')[0]));
    } else if (typeof setCookieHeader === 'string') {
        parseCookieStr(setCookieHeader.split(';')[0]);
    }
    return Array.from(cookieMap.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
};

const respondUmsOfflineWithCache = (res, cacheRecord, isMeaningfulFn, lang = 'ar', reason = 'unreachable') => {
    const parsed = safeParseJson(cacheRecord?.data);
    if (parsed && (!isMeaningfulFn || isMeaningfulFn(parsed))) {
        return res.json({
            success: true,
            data: parsed,
            cached: true,
            fallback: true,
            umsOffline: true,
            umsOfflineReason: reason,
            updatedAt: cacheRecord.updated_at
        });
    }
    return res.status(503).json({
        success: false,
        umsOffline: true,
        umsOfflineReason: reason,
        error: getUmsOfflineMessage(lang, reason)
    });
};

const getCulturedCookies = (cookies, lang) => {
    const cleaned = cookies.split(/;\s*/).filter(c => !c.trim().startsWith('Culture=')).join('; ');
    return `${cleaned}; Culture=${lang}`;
};

const safeParseJson = (str) => {
    if (!str) return null;
    try {
        return JSON.parse(str);
    } catch (e) {
        return null;
    }
};

const isMeaningfulAcademicYears = (d) => Array.isArray(d) && d.length > 0;
const isMeaningfulYearWork = (d) => Array.isArray(d?.terms) && d.terms.length > 0;
const isMeaningfulGPA = (d) => Array.isArray(d?.years) && d.years.length > 0;
const isMeaningfulCourses = (d) => Array.isArray(d?.courses) && d.courses.length > 0;
const isMeaningfulMyAccount = (d) => Boolean(d && d.levelText);

/**
 * Updates SQLite cache only when fresh data is meaningful (never replacing valid cached
 * data with empty results) and detects whether content actually changed (diff).
 */
const safeUpsertCache = (cacheKey, username, freshData, existingRecord, isMeaningfulFn) => {
    const existingData = safeParseJson(existingRecord?.data);
    const hasExisting = existingData !== null && isMeaningfulFn(existingData);
    const hasFresh = isMeaningfulFn(freshData);

    if (!hasFresh && hasExisting) {
        return {
            data: existingData,
            changed: false,
            updatedAt: existingRecord.updated_at,
            cached: true
        };
    }

    const freshSerialized = JSON.stringify(freshData);
    const existingSerialized = hasExisting ? JSON.stringify(existingData) : null;
    const changed = !existingRecord || freshSerialized !== existingSerialized;

    if (changed) {
        db.prepare(`
            INSERT INTO cache (cache_key, username, data, updated_at)
            VALUES (?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(cache_key) DO UPDATE SET data = excluded.data, updated_at = CURRENT_TIMESTAMP
        `).run(cacheKey, username, freshSerialized);
    } else {
        db.prepare('UPDATE cache SET updated_at = CURRENT_TIMESTAMP WHERE cache_key = ?').run(cacheKey);
    }

    const updatedRecord = db.prepare('SELECT updated_at FROM cache WHERE cache_key = ?').get(cacheKey);
    return {
        data: changed ? freshData : existingData,
        changed,
        updatedAt: updatedRecord?.updated_at || new Date().toISOString(),
        cached: false
    };
};

const safeUpsertAcademicYearsCache = (cacheKey, freshData, existingRecord) => {
    const existingData = safeParseJson(existingRecord?.data);
    const hasExisting = isMeaningfulAcademicYears(existingData);
    const hasFresh = isMeaningfulAcademicYears(freshData);

    if (!hasFresh && hasExisting) {
        return {
            data: existingData,
            changed: false,
            updatedAt: existingRecord.updated_at,
            cached: true
        };
    }

    const freshSerialized = JSON.stringify(freshData);
    const existingSerialized = hasExisting ? JSON.stringify(existingData) : null;
    const changed = !existingRecord || freshSerialized !== existingSerialized;

    if (changed) {
        db.prepare(`
            INSERT INTO academic_years_cache (username, data, updated_at)
            VALUES (?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(username) DO UPDATE SET data = excluded.data, updated_at = CURRENT_TIMESTAMP
        `).run(cacheKey, freshSerialized);
    } else {
        db.prepare('UPDATE academic_years_cache SET updated_at = CURRENT_TIMESTAMP WHERE username = ?').run(cacheKey);
    }

    return {
        data: changed ? freshData : existingData,
        changed,
        cached: false
    };
};

const buildCredentialsChangedResponse = (res, username, cacheRecord, isMeaningfulFn) => {
    sessions.delete(sessionId(res.req));
    const payload = {
        credentialsChanged: true,
        username
    };
    const parsedCache = safeParseJson(cacheRecord?.data);
    if (parsedCache && isMeaningfulFn && isMeaningfulFn(parsedCache)) {
        if (Array.isArray(parsedCache)) {
            return res.json({
                success: true,
                data: parsedCache,
                cached: true,
                updatedAt: cacheRecord.updated_at,
                ...payload
            });
        }
        return res.json({
            success: true,
            data: { ...parsedCache, ...payload },
            cached: true,
            updatedAt: cacheRecord.updated_at,
            ...payload
        });
    }
    return res.status(428).json({
        success: false,
        ...payload,
        error: 'يبدو أن كلمة مرور حسابك في نظام UMS قد تغيّرت. يرجى إدخال كلمة المرور الجديدة لتحديث بياناتك.'
    });
};

// --- ACADEMIC YEARS ENDPOINT ---
app.get('/api/academic-years', authenticateToken, async (req, res) => {
    const username = req.user.username;
    const lang = req.headers['x-culture'] || 'ar';
    const cacheKey = `${username}_${lang}`;
    const force = req.query.force === 'true';

    let cacheRecord = db.prepare('SELECT data, updated_at FROM academic_years_cache WHERE username = ?').get(cacheKey);

    // Backward compatibility for Arabic
    if (!cacheRecord && lang === 'ar') {
        cacheRecord = db.prepare('SELECT data, updated_at FROM academic_years_cache WHERE username = ?').get(username);
        if (cacheRecord) {
            db.prepare('INSERT OR IGNORE INTO academic_years_cache (username, data, updated_at) VALUES (?, ?, ?)').run(cacheKey, cacheRecord.data, cacheRecord.updated_at);
        }
    }

    try {
        if (!force && cacheRecord) {
            const updatedAt = new Date(cacheRecord.updated_at + 'Z');
            const diffSeconds = (new Date() - updatedAt) / 1000;

            if (diffSeconds < 86400) { // 24 hours
                console.log(`Serving cached academic years for user: ${cacheKey}`);
                return res.json({ success: true, data: JSON.parse(cacheRecord.data), cached: true });
            }
        }

        if (!force && umsClient.isUmsKnownOffline()) {
            const snap = umsClient.getUmsHealthSnapshot();
            return respondUmsOfflineWithCache(res, cacheRecord, isMeaningfulAcademicYears, lang, snap.reason || 'unreachable');
        }

        console.log(`Cache miss for academic years for ${cacheKey}. Fetching from UMS...`);
        const cookies = req.user.cookies;
        const culturedCookies = getCulturedCookies(cookies, lang);
        const yearsData = await gradesService.fetchAcademicYears(culturedCookies);

        const saved = safeUpsertAcademicYearsCache(cacheKey, yearsData, cacheRecord);
        res.json({ success: true, data: saved.data, cached: saved.cached, changed: saved.changed });
    } catch (error) {
        if (error.code === 'PASSWORD_RESET_REQUIRED') {
            const payload = getPasswordResetPayloadForUser(res, error, username);
            const parsed = safeParseJson(cacheRecord?.data);
            if (isMeaningfulAcademicYears(parsed)) {
                return res.json({ success: true, data: parsed, cached: true, ...payload });
            }
            return res.status(428).json({
                success: false,
                ...payload,
                error: 'يتطلب نظام UMS إعادة تعيين كلمة المرور قبل المتابعة.'
            });
        }
        if (error.code === 'INVALID_CREDENTIALS') {
            return buildCredentialsChangedResponse(res, username, cacheRecord, isMeaningfulAcademicYears);
        }
        if (error.code === 'UMS_OFFLINE') {
            console.warn(`UMS offline while fetching academic years for ${cacheKey}:`, error.reason);
            return respondUmsOfflineWithCache(res, cacheRecord, isMeaningfulAcademicYears, lang, error.reason);
        }
        console.error(`Error fetching academic years for ${cacheKey}:`, error.message);
        const parsed = safeParseJson(cacheRecord?.data);
        if (isMeaningfulAcademicYears(parsed)) {
            return res.json({ success: true, data: parsed, cached: true, fallback: true });
        }
        res.status(500).json({ success: false, error: error.message || 'Failed to retrieve academic years.' });
    }
});

// --- YEAR WORK GRADES ENDPOINT ---
app.get('/api/grades/year-work', authenticateToken, async (req, res) => {
    const username = req.user.username;
    const yearId = req.query.yearId || 'default';
    const lang = req.headers['x-culture'] || 'ar';
    const cacheKey = `${username}_yearwork_${yearId}_${lang}`;
    const oldCacheKey = `${username}_yearwork_${yearId}`;

    try {
        const force = req.query.force === 'true';

        let cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(cacheKey);
        
        // Backward compatibility for Arabic
        if (!cacheRecord && lang === 'ar') {
            cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(oldCacheKey);
            if (cacheRecord) {
                db.prepare('INSERT OR IGNORE INTO cache (cache_key, username, data, updated_at) VALUES (?, ?, ?, ?)').run(cacheKey, username, cacheRecord.data, cacheRecord.updated_at);
            }
        }

        if (!force && cacheRecord) {
            const parsedCache = JSON.parse(cacheRecord.data);
            const updatedAt = new Date(cacheRecord.updated_at + 'Z');
            const diffSeconds = (new Date() - updatedAt) / 1000;

            if (!parsedCache.blockedByQuestionnaires && !parsedCache.blockedByPayment && diffSeconds < 300) { // 5 minutes TTL
                console.log(`Serving cached year work grades for ${cacheKey}`);
                return res.json({ success: true, data: parsedCache, cached: true, updatedAt: cacheRecord.updated_at });
            }
        }

        if (!force && umsClient.isUmsKnownOffline()) {
            const snap = umsClient.getUmsHealthSnapshot();
            return respondUmsOfflineWithCache(res, cacheRecord, isMeaningfulYearWork, lang, snap.reason || 'unreachable');
        }

        console.log(`Cache miss for ${cacheKey}. Scraping from UMS...`);
        const cookies = req.user.cookies;
        const culturedCookies = getCulturedCookies(cookies, lang);
        const gradesData = await gradesService.fetchYearWorkGrades(culturedCookies, req.query.yearId);

        if (gradesData.blockedByQuestionnaires || gradesData.blockedByPayment) {
            if (cacheRecord) {
                try {
                    const parsedCache = JSON.parse(cacheRecord.data);
                    if (Array.isArray(parsedCache.terms) && parsedCache.terms.length > 0) {
                        gradesData.terms = parsedCache.terms;
                        return res.json({ success: true, data: gradesData, cached: true, updatedAt: cacheRecord.updated_at });
                    }
                } catch (e) {}
            }
            return res.json({ success: true, data: gradesData, cached: false, updatedAt: new Date().toISOString() });
        }

        const saved = safeUpsertCache(cacheKey, username, gradesData, cacheRecord, isMeaningfulYearWork);

        res.json({ success: true, data: saved.data, cached: saved.cached, changed: saved.changed, updatedAt: saved.updatedAt });
    } catch (error) {
        if (error.code === 'PASSWORD_RESET_REQUIRED') {
            const payload = getPasswordResetPayloadForUser(res, error, username);
            let cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(cacheKey);
            if (!cacheRecord && lang === 'ar') {
                cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(oldCacheKey);
            }
            if (cacheRecord) {
                try {
                    const parsedCache = JSON.parse(cacheRecord.data);
                    if (Array.isArray(parsedCache.terms) && parsedCache.terms.length > 0) {
                        return res.json({
                            success: true,
                            data: { ...parsedCache, ...payload },
                            cached: true,
                            updatedAt: cacheRecord.updated_at,
                            ...payload
                        });
                    }
                } catch (e) {}
            }
            return res.status(428).json({
                success: false,
                ...payload,
                error: 'يتطلب نظام UMS إعادة تعيين كلمة المرور قبل المتابعة.'
            });
        }
        if (error.code === 'INVALID_CREDENTIALS') {
            let cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(cacheKey);
            if (!cacheRecord && lang === 'ar') {
                cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(oldCacheKey);
            }
            return buildCredentialsChangedResponse(res, username, cacheRecord, isMeaningfulYearWork);
        }
        if (error.code === 'UMS_OFFLINE') {
            console.warn(`UMS offline while fetching year work grades for ${username}:`, error.reason);
            let cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(cacheKey);
            if (!cacheRecord && lang === 'ar') {
                cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(oldCacheKey);
            }
            return respondUmsOfflineWithCache(res, cacheRecord, isMeaningfulYearWork, lang, error.reason);
        }
        console.error(`Error fetching year work grades for ${username}:`, error.message);
        
        // Attempt to serve expired cache on UMS failure
        let cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(cacheKey);
        if (!cacheRecord && lang === 'ar') {
            cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(oldCacheKey);
        }

        if (cacheRecord) {
            console.log(`Serving stale cached year work grades for ${cacheKey} as fallback due to UMS error.`);
            return res.json({ 
                success: true, 
                data: JSON.parse(cacheRecord.data), 
                cached: true, 
                fallback: true,
                updatedAt: cacheRecord.updated_at 
            });
        }

        const isAr = lang === 'ar';
        const errorMsg = isAr 
            ? 'نظام UMS الرسمي غير متاح حالياً لعرض درجات أعمال السنة. يرجى المحاولة لاحقاً.' 
            : 'The official UMS is currently down for this functionality. Please try again later.';
        res.status(503).json({ success: false, error: errorMsg });
    }
});

// --- GPA ENDPOINT ---
app.get('/api/grades/gpa', authenticateToken, async (req, res) => {
    const username = req.user.username;
    const lang = req.headers['x-culture'] || 'ar';
    const cacheKey = `${username}_gpa_${lang}`;
    const oldCacheKey = `${username}_gpa`;

    try {
        const force = req.query.force === 'true';

        let cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(cacheKey);
        
        // Backward compatibility for Arabic
        if (!cacheRecord && lang === 'ar') {
            cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(oldCacheKey);
            if (cacheRecord) {
                db.prepare('INSERT OR IGNORE INTO cache (cache_key, username, data, updated_at) VALUES (?, ?, ?, ?)').run(cacheKey, username, cacheRecord.data, cacheRecord.updated_at);
            }
        }

        if (!force && cacheRecord) {
            const parsedCache = JSON.parse(cacheRecord.data);
            const updatedAt = new Date(cacheRecord.updated_at + 'Z');
            const diffSeconds = (new Date() - updatedAt) / 1000;

            if (!parsedCache.blockedByQuestionnaires && !parsedCache.blockedByPayment && diffSeconds < 60 * 60 * 24 * 30 * 6) { // 6 Months
                console.log(`Serving cached GPA for ${cacheKey}`);
                return res.json({ success: true, data: parsedCache, cached: true, updatedAt: cacheRecord.updated_at });
            }
        }

        if (!force && umsClient.isUmsKnownOffline()) {
            const snap = umsClient.getUmsHealthSnapshot();
            return respondUmsOfflineWithCache(res, cacheRecord, isMeaningfulGPA, lang, snap.reason || 'unreachable');
        }

        console.log(`Cache miss for ${cacheKey}. Scraping from UMS...`);
        const cookies = req.user.cookies;
        const culturedCookies = getCulturedCookies(cookies, lang);
        const gpaData = await gradesService.fetchGPA(culturedCookies);

        if (gpaData.blockedByQuestionnaires || gpaData.blockedByPayment) {
            if (cacheRecord) {
                try {
                    const parsedCache = JSON.parse(cacheRecord.data);
                    if (Array.isArray(parsedCache.years) && parsedCache.years.length > 0) {
                        gpaData.years = parsedCache.years;
                        return res.json({ success: true, data: gpaData, cached: true, updatedAt: cacheRecord.updated_at });
                    }
                } catch (e) {}
            }
            return res.json({ success: true, data: gpaData, cached: false, updatedAt: new Date().toISOString() });
        }

        const saved = safeUpsertCache(cacheKey, username, gpaData, cacheRecord, isMeaningfulGPA);

        res.json({ success: true, data: saved.data, cached: saved.cached, changed: saved.changed, updatedAt: saved.updatedAt });
    } catch (error) {
        if (error.code === 'PASSWORD_RESET_REQUIRED') {
            const payload = getPasswordResetPayloadForUser(res, error, username);
            let cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(cacheKey);
            if (!cacheRecord && lang === 'ar') {
                cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(oldCacheKey);
            }
            if (cacheRecord) {
                try {
                    const parsedCache = JSON.parse(cacheRecord.data);
                    if (Array.isArray(parsedCache.years) && parsedCache.years.length > 0) {
                        return res.json({
                            success: true,
                            data: { ...parsedCache, ...payload },
                            cached: true,
                            updatedAt: cacheRecord.updated_at,
                            ...payload
                        });
                    }
                } catch (e) {}
            }
            return res.status(428).json({
                success: false,
                ...payload,
                error: 'يتطلب نظام UMS إعادة تعيين كلمة المرور قبل المتابعة.'
            });
        }
        if (error.code === 'INVALID_CREDENTIALS') {
            let cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(cacheKey);
            if (!cacheRecord && lang === 'ar') {
                cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(oldCacheKey);
            }
            return buildCredentialsChangedResponse(res, username, cacheRecord, isMeaningfulGPA);
        }
        if (error.code === 'UMS_OFFLINE') {
            console.warn(`UMS offline while fetching GPA for ${username}:`, error.reason);
            let cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(cacheKey);
            if (!cacheRecord && lang === 'ar') {
                cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(oldCacheKey);
            }
            return respondUmsOfflineWithCache(res, cacheRecord, isMeaningfulGPA, lang, error.reason);
        }
        console.error(`Error fetching GPA for ${username}:`, error.message);

        let cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(cacheKey);
        if (!cacheRecord && lang === 'ar') {
            cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(oldCacheKey);
        }

        if (cacheRecord) {
            console.log(`Serving stale cached GPA for ${cacheKey} as fallback due to UMS error.`);
            return res.json({
                success: true,
                data: JSON.parse(cacheRecord.data),
                cached: true,
                fallback: true,
                updatedAt: cacheRecord.updated_at
            });
        }

        res.status(500).json({ success: false, error: error.message || 'Failed to retrieve GPA.' });
    }
});

// --- CURRENT COURSES ENDPOINT ---
app.get('/api/grades/current-courses', authenticateToken, async (req, res) => {
    const username = req.user.username;
    const lang = req.headers['x-culture'] || 'ar';
    const cacheKey = `${username}_currentcourses_${lang}`;
    const cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(cacheKey);

    try {
        const force = req.query.force === 'true';

        if (!force && cacheRecord) {
            const updatedAt = new Date(cacheRecord.updated_at + 'Z');
            const diffSeconds = (new Date() - updatedAt) / 1000;

            if (diffSeconds < 60 * 60) { // 1 hour
                console.log(`Serving cached current courses for ${cacheKey}`);
                return res.json({ success: true, data: JSON.parse(cacheRecord.data), cached: true, updatedAt: cacheRecord.updated_at });
            }
        }

        if (!force && umsClient.isUmsKnownOffline()) {
            const snap = umsClient.getUmsHealthSnapshot();
            return respondUmsOfflineWithCache(res, cacheRecord, isMeaningfulCourses, lang, snap.reason || 'unreachable');
        }

        console.log(`Cache miss for ${cacheKey}. Scraping from UMS...`);
        const cookies = req.user.cookies;
        const culturedCookies = getCulturedCookies(cookies, lang);
        const coursesData = await gradesService.fetchCurrentCourses(culturedCookies);

        const saved = safeUpsertCache(cacheKey, username, coursesData, cacheRecord, isMeaningfulCourses);
        res.json({ success: true, data: saved.data, cached: saved.cached, changed: saved.changed, updatedAt: saved.updatedAt });
    } catch (error) {
        if (error.code === 'PASSWORD_RESET_REQUIRED') {
            const payload = getPasswordResetPayloadForUser(res, error, username);
            const parsed = safeParseJson(cacheRecord?.data);
            if (isMeaningfulCourses(parsed)) {
                return res.json({ success: true, data: { ...parsed, ...payload }, cached: true, updatedAt: cacheRecord.updated_at, ...payload });
            }
            return res.status(428).json({
                success: false,
                ...payload,
                error: 'يتطلب نظام UMS إعادة تعيين كلمة المرور قبل المتابعة.'
            });
        }
        if (error.code === 'INVALID_CREDENTIALS') {
            return buildCredentialsChangedResponse(res, username, cacheRecord, isMeaningfulCourses);
        }
        if (error.code === 'UMS_OFFLINE') {
            console.warn(`UMS offline while fetching current courses for ${username}:`, error.reason);
            return respondUmsOfflineWithCache(res, cacheRecord, isMeaningfulCourses, lang, error.reason);
        }
        console.error(`Error fetching current courses for ${username}:`, error.message);
        const parsed = safeParseJson(cacheRecord?.data);
        if (isMeaningfulCourses(parsed)) {
            return res.json({ success: true, data: parsed, cached: true, fallback: true, updatedAt: cacheRecord.updated_at });
        }
        res.status(500).json({ success: false, error: error.message || 'Failed to retrieve current courses.' });
    }
});

// --- MY ACCOUNT ENDPOINT ---
app.get('/api/grades/my-account', authenticateToken, async (req, res) => {
    const username = req.user.username;
    const lang = req.headers['x-culture'] || 'ar';
    const cacheKey = `${username}_myaccount_${lang}`;
    const cacheRecord = db.prepare('SELECT data, updated_at FROM cache WHERE cache_key = ?').get(cacheKey);

    try {
        const force = req.query.force === 'true';

        if (!force && cacheRecord) {
            const updatedAt = new Date(cacheRecord.updated_at + 'Z');
            const diffSeconds = (new Date() - updatedAt) / 1000;

            if (diffSeconds < 24 * 60 * 60) { // 24 hours
                return res.json({ success: true, data: JSON.parse(cacheRecord.data), cached: true, updatedAt: cacheRecord.updated_at });
            }
        }

        if (!force && umsClient.isUmsKnownOffline()) {
            const snap = umsClient.getUmsHealthSnapshot();
            return respondUmsOfflineWithCache(res, cacheRecord, isMeaningfulMyAccount, lang, snap.reason || 'unreachable');
        }

        const cookies = req.user.cookies;
        const culturedCookies = getCulturedCookies(cookies, lang);
        const accountData = await gradesService.fetchMyAccountInfo(culturedCookies);

        const saved = safeUpsertCache(cacheKey, username, accountData, cacheRecord, isMeaningfulMyAccount);
        res.json({ success: true, data: saved.data, cached: saved.cached, changed: saved.changed, updatedAt: saved.updatedAt });
    } catch (error) {
        if (error.code === 'PASSWORD_RESET_REQUIRED') {
            const payload = getPasswordResetPayloadForUser(res, error, username);
            const parsed = safeParseJson(cacheRecord?.data);
            if (isMeaningfulMyAccount(parsed)) {
                return res.json({ success: true, data: { ...parsed, ...payload }, cached: true, updatedAt: cacheRecord.updated_at, ...payload });
            }
            return res.status(428).json({
                success: false,
                ...payload,
                error: 'يتطلب نظام UMS إعادة تعيين كلمة المرور قبل المتابعة.'
            });
        }
        if (error.code === 'INVALID_CREDENTIALS') {
            return buildCredentialsChangedResponse(res, username, cacheRecord, isMeaningfulMyAccount);
        }
        if (error.code === 'UMS_OFFLINE') {
            console.warn(`UMS offline while fetching my account for ${username}:`, error.reason);
            return respondUmsOfflineWithCache(res, cacheRecord, isMeaningfulMyAccount, lang, error.reason);
        }
        console.error(`Error fetching my account for ${username}:`, error.message);
        const parsed = safeParseJson(cacheRecord?.data);
        if (isMeaningfulMyAccount(parsed)) {
            return res.json({ success: true, data: parsed, cached: true, fallback: true, updatedAt: cacheRecord.updated_at });
        }
        res.status(500).json({ success: false, error: error.message || 'Failed to retrieve account info.' });
    }
});

// --- QUESTIONNAIRES ENDPOINTS ---
app.get('/api/questionnaires', authenticateToken, async (req, res) => {
    const username = req.user.username;
    const lang = req.headers['x-culture'] || 'ar';

    try {
        const cookies = req.user.cookies;
        const culturedCookies = getCulturedCookies(cookies, lang);
        const data = await gradesService.fetchQuestionnaires(culturedCookies);
        res.json({ success: true, data, updatedAt: new Date().toISOString() });
    } catch (error) {
        if (error.code === 'PASSWORD_RESET_REQUIRED') {
            const payload = getPasswordResetPayloadForUser(res, error, username);
            return res.status(428).json({
                success: false,
                ...payload,
                error: 'يتطلب نظام UMS إعادة تعيين كلمة المرور قبل المتابعة.'
            });
        }
        if (error.code === 'INVALID_CREDENTIALS') {
            return buildCredentialsChangedResponse(res, username, null, null);
        }
        if (error.code === 'UMS_OFFLINE') {
            return res.status(503).json({
                success: false,
                umsOffline: true,
                umsOfflineReason: error.reason || 'unreachable',
                error: error.message || getUmsOfflineMessage(lang, error.reason)
            });
        }
        console.error(`Error fetching questionnaires for ${username}:`, error.message);
        res.status(500).json({ success: false, error: error.message || 'Failed to retrieve questionnaires.' });
    }
});

app.get('/api/questionnaires/form', authenticateToken, async (req, res) => {
    const username = req.user.username;
    const lang = req.headers['x-culture'] || 'ar';
    const urlOrId = req.query.url || req.query.id;

    if (!urlOrId) {
        return res.status(400).json({ success: false, error: 'Questionnaire URL or ID is required.' });
    }

    try {
        const cookies = req.user.cookies;
        const culturedCookies = getCulturedCookies(cookies, lang);
        const { form, setCookieHeader } = await gradesService.fetchQuestionnaireForm(culturedCookies, urlOrId);
        if (setCookieHeader) {
            const merged = mergeCookieStrings(cookies, setCookieHeader);
            req.user.cookies = merged;
        }
        res.json({ success: true, data: form, updatedAt: new Date().toISOString() });
    } catch (error) {
        if (error.code === 'PASSWORD_RESET_REQUIRED') {
            const payload = getPasswordResetPayloadForUser(res, error, username);
            return res.status(428).json({
                success: false,
                ...payload,
                error: 'يتطلب نظام UMS إعادة تعيين كلمة المرور قبل المتابعة.'
            });
        }
        if (error.code === 'INVALID_CREDENTIALS') {
            return buildCredentialsChangedResponse(res, username, null, null);
        }
        if (error.code === 'UMS_OFFLINE') {
            return res.status(503).json({
                success: false,
                umsOffline: true,
                umsOfflineReason: error.reason || 'unreachable',
                error: error.message || getUmsOfflineMessage(lang, error.reason)
            });
        }
        console.error(`Error fetching questionnaire form for ${username}:`, error.message);
        res.status(500).json({ success: false, error: error.message || 'Failed to retrieve questionnaire form.' });
    }
});

app.post('/api/questionnaires/submit', authenticateToken, async (req, res) => {
    const username = req.user.username;
    const lang = req.headers['x-culture'] || 'ar';

    try {
        const cookies = req.user.cookies;
        const culturedCookies = getCulturedCookies(cookies, lang);
        const result = await gradesService.submitQuestionnaire(culturedCookies, req.body);

        const isSuccess = Boolean(result && result.success);
        // Do not wipe cached grades here; the subsequent forced refresh will update only what changed.

        res.json({
            success: isSuccess,
            data: result,
            error: isSuccess ? null : 'فشل في حفظ إجابات الاستبيان.'
        });
    } catch (error) {
        if (error.code === 'PASSWORD_RESET_REQUIRED') {
            const payload = getPasswordResetPayloadForUser(res, error, username);
            return res.status(428).json({
                success: false,
                ...payload,
                error: 'يتطلب نظام UMS إعادة تعيين كلمة المرور قبل المتابعة.'
            });
        }
        if (error.code === 'INVALID_CREDENTIALS') {
            return buildCredentialsChangedResponse(res, username, null, null);
        }
        if (error.code === 'UMS_OFFLINE') {
            return res.status(503).json({
                success: false,
                umsOffline: true,
                umsOfflineReason: error.reason || 'unreachable',
                error: error.message || getUmsOfflineMessage(lang, error.reason)
            });
        }
        console.error(`Error submitting questionnaire for ${username}:`, error.message);
        res.status(500).json({ success: false, error: error.message || 'Failed to submit questionnaire.' });
    }
});

// --- VERSION ENDPOINT ---
app.get('/api/version', (req, res) => {
    try {
        const pkg = require('./package.json');
        res.json({ success: true, version: pkg.version });
    } catch (e) {
        res.json({ success: true, version: '1.0.0' });
    }
});

module.exports = app;
if (require.main === module) app.listen(PORT, '127.0.0.1', () => {
    console.log(`Server is running on http://localhost:${PORT}`);
});
