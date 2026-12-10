/**
 * Upstream HTTP/HTTPS proxy tunnel support for outbound Node.js requests.
 * Respects AG_LS_PROXY (AI Unlocker), standard HTTPS_PROXY / HTTP_PROXY / ALL_PROXY / NO_PROXY
 * environment variables, and Electron's OS/PAC proxy resolution when available.
 */
import * as http from 'node:http';
import * as https from 'node:https';
export interface ProxyCandidate {
    url: URL;
    optional: boolean;
}
export declare function isLoopbackHostname(hostname: string): boolean;
export declare function matchesNoProxy(hostname: string, port: string, noProxyRaw?: string): boolean;
export declare function resolveEnvProxyCandidates(targetUrl: URL | string, env?: Record<string, string | undefined>): ProxyCandidate[];
export declare function parseElectronProxyString(proxyString: string): URL[];
export declare function getUpstreamRequestAgent(targetUrl: URL | string, options?: {
    rejectUnauthorized?: boolean;
    fallbackAgent?: http.Agent | https.Agent;
}): http.Agent | https.Agent | undefined;
//# sourceMappingURL=upstreamAgent.d.ts.map