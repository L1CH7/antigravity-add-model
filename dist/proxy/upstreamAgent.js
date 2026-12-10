"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.isLoopbackHostname = isLoopbackHostname;
exports.matchesNoProxy = matchesNoProxy;
exports.resolveEnvProxyCandidates = resolveEnvProxyCandidates;
exports.parseElectronProxyString = parseElectronProxyString;
exports.getUpstreamRequestAgent = getUpstreamRequestAgent;
/**
 * Upstream HTTP/HTTPS proxy tunnel support for outbound Node.js requests.
 * Respects AG_LS_PROXY (AI Unlocker), standard HTTPS_PROXY / HTTP_PROXY / ALL_PROXY / NO_PROXY
 * environment variables, and Electron's OS/PAC proxy resolution when available.
 */
const http = __importStar(require("node:http"));
const https = __importStar(require("node:https"));
const tls = __importStar(require("node:tls"));
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
function isLoopbackHostname(hostname) {
    return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase());
}
function matchesNoProxy(hostname, port, noProxyRaw) {
    if (!noProxyRaw)
        return false;
    const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
    const entries = noProxyRaw
        .split(',')
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean);
    for (const entry of entries) {
        if (entry === '*')
            return true;
        const [patternHost, patternPort] = entry.includes(']:')
            ? [entry.slice(1, entry.indexOf(']:')), entry.slice(entry.indexOf(']:') + 2)]
            : entry.split(':');
        if (patternPort && port && patternPort !== port)
            continue;
        const cleanPattern = patternHost.replace(/^\./, '');
        if (!cleanPattern)
            continue;
        if (host === cleanPattern || host.endsWith('.' + cleanPattern))
            return true;
    }
    return false;
}
function parseProxyUrl(raw) {
    const trimmed = raw.trim();
    if (!trimmed)
        return null;
    const withScheme = trimmed.includes("://") ? trimmed : `http://${trimmed}`;
    try {
        const parsed = new URL(withScheme);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
            return null;
        if (!parsed.hostname)
            return null;
        return parsed;
    }
    catch {
        return null;
    }
}
function resolveEnvProxyCandidates(targetUrl, env = process.env) {
    let target;
    try {
        target = typeof targetUrl === 'string' ? new URL(targetUrl) : targetUrl;
    }
    catch {
        return [];
    }
    if (isLoopbackHostname(target.hostname))
        return [];
    const targetPort = target.port || (target.protocol === 'https:' ? '443' : '80');
    if (matchesNoProxy(target.hostname, targetPort, env.NO_PROXY || env.no_proxy))
        return [];
    const keys = [
        { key: 'AG_LS_PROXY', optional: true },
        { key: 'ag_ls_proxy', optional: true },
    ];
    if (target.protocol === 'https:') {
        keys.push({ key: 'HTTPS_PROXY', optional: false }, { key: 'https_proxy', optional: false }, { key: 'HTTP_PROXY', optional: false }, { key: 'http_proxy', optional: false });
    }
    else {
        keys.push({ key: 'HTTP_PROXY', optional: false }, { key: 'http_proxy', optional: false });
    }
    keys.push({ key: 'ALL_PROXY', optional: false }, { key: 'all_proxy', optional: false });
    const candidates = [];
    const seen = new Set();
    for (const { key, optional } of keys) {
        const raw = env[key];
        if (!raw)
            continue;
        const parsed = parseProxyUrl(raw);
        if (!parsed)
            continue;
        const href = parsed.toString();
        if (seen.has(href))
            continue;
        seen.add(href);
        candidates.push({ url: parsed, optional });
    }
    return candidates;
}
function parseElectronProxyString(proxyString) {
    const results = [];
    for (const part of proxyString.split(';')) {
        const trimmed = part.trim();
        if (!trimmed || trimmed.toUpperCase() === 'DIRECT')
            continue;
        const match = /^(?:PROXY|HTTP|HTTPS)\s+(\S+)$/i.exec(trimmed);
        if (!match)
            continue;
        const parsed = parseProxyUrl(trimmed.toUpperCase().startsWith('HTTPS ') ? `https://${match[1]}` : match[1]);
        if (parsed)
            results.push(parsed);
    }
    return results;
}
async function resolveSystemProxyCandidates(targetUrl) {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const electron = require('electron');
        const resolver = electron?.session?.defaultSession?.resolveProxy;
        if (typeof resolver !== 'function' || electron.app?.isReady?.() === false)
            return [];
        const resolved = await Promise.race([
            resolver(targetUrl),
            new Promise((resolve) => setTimeout(() => resolve('DIRECT'), 400)),
        ]);
        return parseElectronProxyString(resolved).map((url) => ({ url, optional: false }));
    }
    catch {
        return [];
    }
}
function openConnectTunnel(proxyUrl, targetHost, targetPort, isHttps, connOpts) {
    return new Promise((resolve, reject) => {
        const authority = `${targetHost}:${targetPort}`;
        const headers = { Host: authority };
        if (proxyUrl.username || proxyUrl.password) {
            const creds = Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64');
            headers['Proxy-Authorization'] = `Basic ${creds}`;
        }
        const proxyClient = proxyUrl.protocol === 'https:' ? https : http;
        const req = proxyClient.request({
            host: proxyUrl.hostname,
            port: Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80),
            method: 'CONNECT',
            path: authority,
            headers,
        });
        req.setTimeout(15000, () => {
            req.destroy(new Error(`Proxy CONNECT timed out after 15s (${proxyUrl.host})`));
        });
        req.on('connect', (res, socket, head) => {
            if (res.statusCode !== 200) {
                socket.destroy();
                reject(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
                return;
            }
            if (head && head.length > 0)
                socket.unshift(head);
            if (!isHttps) {
                resolve(socket);
                return;
            }
            const tlsSocket = tls.connect({
                socket,
                servername: connOpts.servername || targetHost,
                rejectUnauthorized: connOpts.rejectUnauthorized !== false,
            });
            resolve(tlsSocket);
        });
        req.on('error', (err) => reject(err));
        req.end();
    });
}
async function establishTunnelOrDirect(targetUrl, isHttps, connOpts, directCreateConnection) {
    const envCandidates = resolveEnvProxyCandidates(targetUrl);
    const candidates = envCandidates.length > 0 ? envCandidates : await resolveSystemProxyCandidates(targetUrl);
    const targetHost = String(connOpts.host || connOpts.hostname || '');
    const targetPort = Number(connOpts.port) || (isHttps ? 443 : 80);
    let lastError = null;
    for (const candidate of candidates) {
        try {
            return await openConnectTunnel(candidate.url, targetHost, targetPort, isHttps, connOpts);
        }
        catch (error) {
            const err = error;
            lastError = err;
            if (candidate.optional && err.code === 'ECONNREFUSED') {
                continue;
            }
            throw err;
        }
    }
    // If only optional proxy candidates existed (e.g. stale AG_LS_PROXY) and refused, try OS proxy or direct.
    if (envCandidates.length > 0 && lastError) {
        const sysCandidates = await resolveSystemProxyCandidates(targetUrl);
        for (const candidate of sysCandidates) {
            return await openConnectTunnel(candidate.url, targetHost, targetPort, isHttps, connOpts);
        }
    }
    return directCreateConnection(connOpts);
}
class TunnelHttpsAgent extends https.Agent {
    constructor(targetUrl, options) {
        super({ keepAlive: false, ...options });
        this.targetUrl = targetUrl;
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    createConnection(options, callback) {
        const cb = typeof callback === 'function' ? callback : () => { };
        void establishTunnelOrDirect(this.targetUrl, true, options, (opts) => super.createConnection(opts)).then((socket) => cb(null, socket), (err) => cb(err));
        return undefined;
    }
}
class TunnelHttpAgent extends http.Agent {
    constructor(targetUrl, options) {
        super({ keepAlive: false, ...options });
        this.targetUrl = targetUrl;
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    createConnection(options, callback) {
        const cb = typeof callback === 'function' ? callback : () => { };
        void establishTunnelOrDirect(this.targetUrl, false, options, (opts) => super.createConnection(opts)).then((socket) => cb(null, socket), (err) => cb(err));
        return undefined;
    }
}
function getUpstreamRequestAgent(targetUrl, options) {
    let parsed;
    try {
        parsed = typeof targetUrl === 'string' ? new URL(targetUrl) : targetUrl;
    }
    catch {
        return options?.fallbackAgent;
    }
    if (isLoopbackHostname(parsed.hostname)) {
        return options?.fallbackAgent;
    }
    const targetPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    if (matchesNoProxy(parsed.hostname, targetPort, process.env.NO_PROXY || process.env.no_proxy)) {
        return options?.fallbackAgent;
    }
    if (parsed.protocol === 'https:') {
        return new TunnelHttpsAgent(parsed.toString(), {
            rejectUnauthorized: options?.rejectUnauthorized ?? true,
        });
    }
    if (parsed.protocol === 'http:') {
        return new TunnelHttpAgent(parsed.toString());
    }
    return options?.fallbackAgent;
}
//# sourceMappingURL=upstreamAgent.js.map