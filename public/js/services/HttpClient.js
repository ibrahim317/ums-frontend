import { vault } from './CredentialService.js';

/**
 * HttpClient handles HTTP communications, dynamically switching between
 * Capacitor's native HTTP plugin (for CORS bypass and cookie persistence on mobile)
 * and the standard fetch API (for browser environments).
 */
export class HttpClient {
    constructor() {
        this.capacitorHttp = window.Capacitor?.Plugins?.CapacitorHttp;
    }

    /**
     * Executes an HTTP request.
     * @param {Object} options 
     * @returns {Promise<Object>} Standardized response object
     */
    async request(options) {
        if (this.capacitorHttp) {
            return this._executeNative(options);
        } else {
            return this._executeBrowser(options);
        }
    }

    async _executeNative(options) {
        const nativeOptions = {
            url: options.url,
            method: options.method || 'GET',
            headers: options.headers || {},
            data: options.data,
            params: options.params,
            disableRedirects: options.disableRedirects || false,
            connectTimeout: options.connectTimeout ?? 5000,
            readTimeout: options.readTimeout ?? 25000
        };

        const res = options.savedLogin
            ? await vault().login(options.savedLogin)
            : await this.capacitorHttp.request(nativeOptions);

        return {
            status: res.status,
            headers: res.headers,
            data: res.data,
            json: async () => typeof res.data === 'string' ? JSON.parse(res.data) : res.data,
            text: async () => typeof res.data === 'string' ? res.data : JSON.stringify(res.data)
        };
    }

    async _executeBrowser(options) {
        console.warn('CapacitorHttp not detected. Falling back to standard fetch.');
        
        const fetchOptions = {
            method: options.method || 'GET',
            headers: options.headers || {}
        };
        
        if (options.data) {
            fetchOptions.body = typeof options.data === 'string' 
                ? options.data 
                : new URLSearchParams(options.data).toString();
        }
        
        if (options.disableRedirects) {
            fetchOptions.redirect = 'manual';
        }

        const timeoutMs = options.readTimeout ?? 25000;
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        let timer = null;
        if (controller && timeoutMs > 0) {
            fetchOptions.signal = controller.signal;
            timer = setTimeout(() => controller.abort(), timeoutMs);
        }

        try {
            const res = await fetch(options.url, fetchOptions);
            
            const resHeaders = {};
            res.headers.forEach((value, key) => {
                resHeaders[key] = value;
            });
            
            return {
                status: res.status,
                headers: resHeaders,
                data: null,
                json: async () => res.json(),
                text: async () => res.text()
            };
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    // --- Static Cookie Utility Methods ---

    static getHeaderValue(headers, name) {
        if (!headers) return null;
        const lowerName = name.toLowerCase();
        for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === lowerName) {
                return headers[key];
            }
        }
        return null;
    }

    static extractCookies(setCookieHeader) {
        if (!setCookieHeader) return '';
        
        let cookieStrings = [];
        if (Array.isArray(setCookieHeader)) {
            cookieStrings = setCookieHeader;
        } else if (typeof setCookieHeader === 'string') {
            const lines = setCookieHeader.split('\n');
            for (const line of lines) {
                cookieStrings.push(...line.split(','));
            }
        }
        
        const cookieMap = new Map();
        for (let part of cookieStrings) {
            part = part.trim();
            if (!part) continue;
            const mainPart = part.split(';')[0].trim();
            const eqIdx = mainPart.indexOf('=');
            if (eqIdx > 0) {
                const key = mainPart.slice(0, eqIdx).trim();
                const val = mainPart.slice(eqIdx + 1).trim();
                if (!key || ['path', 'domain', 'expires', 'max-age', 'secure', 'httponly', 'samesite', 'priority'].includes(key.toLowerCase())) {
                    continue;
                }
                cookieMap.set(key, val);
            }
        }
        return Array.from(cookieMap.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
    }

    static mergeCookies(oldCookies, newCookies) {
        if (!oldCookies) return newCookies || '';
        if (!newCookies) return oldCookies || '';
        
        const cookieMap = new Map();
        const parseIntoMap = (cookieStr) => {
            const parts = cookieStr.split(';');
            for (let part of parts) {
                part = part.trim();
                if (!part) continue;
                const eqIndex = part.indexOf('=');
                if (eqIndex > 0) {
                    const key = part.slice(0, eqIndex).trim();
                    const val = part.slice(eqIndex + 1).trim();
                    cookieMap.set(key, val);
                }
            }
        };
        
        parseIntoMap(oldCookies);
        parseIntoMap(newCookies);
        
        const merged = [];
        for (const [key, val] of cookieMap.entries()) {
            merged.push(`${key}=${val}`);
        }
        return merged.join('; ');
    }
}
