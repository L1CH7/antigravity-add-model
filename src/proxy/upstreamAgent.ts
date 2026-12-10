/**
 * Upstream HTTP/HTTPS proxy tunnel support for outbound Node.js requests.
 * Respects AG_LS_PROXY (AI Unlocker), standard HTTPS_PROXY / HTTP_PROXY / ALL_PROXY / NO_PROXY
 * environment variables, and Electron's OS/PAC proxy resolution when available.
 */
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as stream from 'node:stream';
import * as tls from 'node:tls';

export interface ProxyCandidate {
  url: URL;
  optional: boolean;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase());
}

export function matchesNoProxy(hostname: string, port: string, noProxyRaw?: string): boolean {
  if (!noProxyRaw) return false;
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const entries = noProxyRaw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

  for (const entry of entries) {
    if (entry === '*') return true;
    const [patternHost, patternPort] = entry.includes(']:')
      ? [entry.slice(1, entry.indexOf(']:')), entry.slice(entry.indexOf(']:') + 2)]
      : entry.split(':');
    if (patternPort && port && patternPort !== port) continue;
    const cleanPattern = patternHost.replace(/^\./, '');
    if (!cleanPattern) continue;
    if (host === cleanPattern || host.endsWith('.' + cleanPattern)) return true;
  }
  return false;
}

function parseProxyUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = trimmed.includes("://") ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function resolveEnvProxyCandidates(
  targetUrl: URL | string,
  env: Record<string, string | undefined> = process.env,
): ProxyCandidate[] {
  let target: URL;
  try {
    target = typeof targetUrl === 'string' ? new URL(targetUrl) : targetUrl;
  } catch {
    return [];
  }

  if (isLoopbackHostname(target.hostname)) return [];
  const targetPort = target.port || (target.protocol === 'https:' ? '443' : '80');
  if (matchesNoProxy(target.hostname, targetPort, env.NO_PROXY || env.no_proxy)) return [];

  const keys: Array<{ key: string; optional: boolean }> = [
    { key: 'AG_LS_PROXY', optional: true },
    { key: 'ag_ls_proxy', optional: true },
  ];
  if (target.protocol === 'https:') {
    keys.push(
      { key: 'HTTPS_PROXY', optional: false },
      { key: 'https_proxy', optional: false },
      { key: 'HTTP_PROXY', optional: false },
      { key: 'http_proxy', optional: false },
    );
  } else {
    keys.push(
      { key: 'HTTP_PROXY', optional: false },
      { key: 'http_proxy', optional: false },
    );
  }
  keys.push({ key: 'ALL_PROXY', optional: false }, { key: 'all_proxy', optional: false });

  const candidates: ProxyCandidate[] = [];
  const seen = new Set<string>();
  for (const { key, optional } of keys) {
    const raw = env[key];
    if (!raw) continue;
    const parsed = parseProxyUrl(raw);
    if (!parsed) continue;
    const href = parsed.toString();
    if (seen.has(href)) continue;
    seen.add(href);
    candidates.push({ url: parsed, optional });
  }
  return candidates;
}

export function parseElectronProxyString(proxyString: string): URL[] {
  const results: URL[] = [];
  for (const part of proxyString.split(';')) {
    const trimmed = part.trim();
    if (!trimmed || trimmed.toUpperCase() === 'DIRECT') continue;
    const match = /^(?:PROXY|HTTP|HTTPS)\s+(\S+)$/i.exec(trimmed);
    if (!match) continue;
    const parsed = parseProxyUrl(trimmed.toUpperCase().startsWith('HTTPS ') ? `https://${match[1]}` : match[1]);
    if (parsed) results.push(parsed);
  }
  return results;
}

async function resolveSystemProxyCandidates(targetUrl: string): Promise<ProxyCandidate[]> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electron = require('electron') as {
      app?: { isReady?: () => boolean };
      session?: { defaultSession?: { resolveProxy?: (url: string) => Promise<string> } };
    };
    const resolver = electron?.session?.defaultSession?.resolveProxy;
    if (typeof resolver !== 'function' || electron.app?.isReady?.() === false) return [];

    const resolved = await Promise.race([
      resolver(targetUrl),
      new Promise<string>((resolve) => setTimeout(() => resolve('DIRECT'), 400)),
    ]);
    return parseElectronProxyString(resolved).map((url) => ({ url, optional: false }));
  } catch {
    return [];
  }
}

function openConnectTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  isHttps: boolean,
  connOpts: tls.ConnectionOptions & net.NetConnectOpts,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const authority = `${targetHost}:${targetPort}`;
    const headers: Record<string, string> = { Host: authority };
    if (proxyUrl.username || proxyUrl.password) {
      const creds = Buffer.from(
        `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`,
      ).toString('base64');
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

    req.setTimeout(15_000, () => {
      req.destroy(new Error(`Proxy CONNECT timed out after 15s (${proxyUrl.host})`));
    });

    req.on('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
        return;
      }
      if (head && head.length > 0) socket.unshift(head);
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

async function establishTunnelOrDirect(
  targetUrl: string,
  isHttps: boolean,
  connOpts: tls.ConnectionOptions & net.NetConnectOpts,
  directCreateConnection: (opts: tls.ConnectionOptions & net.NetConnectOpts) => stream.Duplex,
): Promise<stream.Duplex> {
  const envCandidates = resolveEnvProxyCandidates(targetUrl);
  const candidates = envCandidates.length > 0 ? envCandidates : await resolveSystemProxyCandidates(targetUrl);

  const targetHost = String(connOpts.host || (connOpts as { hostname?: string }).hostname || '');
  const targetPort = Number(connOpts.port) || (isHttps ? 443 : 80);

  let lastError: Error | null = null;
  for (const candidate of candidates) {
    try {
      return await openConnectTunnel(candidate.url, targetHost, targetPort, isHttps, connOpts);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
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
  constructor(private readonly targetUrl: string, options?: https.AgentOptions) {
    super({ keepAlive: false, ...options });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  createConnection(options: any, callback?: (err: Error | null, socket?: stream.Duplex) => void): any {
    const cb = typeof callback === 'function' ? callback : () => {};
    void establishTunnelOrDirect(this.targetUrl, true, options, (opts) =>
      super.createConnection(opts),
    ).then(
      (socket) => cb(null, socket),
      (err) => cb(err as Error),
    );
    return undefined;
  }
}

class TunnelHttpAgent extends http.Agent {
  constructor(private readonly targetUrl: string, options?: http.AgentOptions) {
    super({ keepAlive: false, ...options });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  createConnection(options: any, callback?: (err: Error | null, socket?: stream.Duplex) => void): any {
    const cb = typeof callback === 'function' ? callback : () => {};
    void establishTunnelOrDirect(this.targetUrl, false, options, (opts) =>
      super.createConnection(opts),
    ).then(
      (socket) => cb(null, socket),
      (err) => cb(err as Error),
    );
    return undefined;
  }
}

export function getUpstreamRequestAgent(
  targetUrl: URL | string,
  options?: {
    rejectUnauthorized?: boolean;
    fallbackAgent?: http.Agent | https.Agent;
  },
): http.Agent | https.Agent | undefined {
  let parsed: URL;
  try {
    parsed = typeof targetUrl === 'string' ? new URL(targetUrl) : targetUrl;
  } catch {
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
