import { afterEach, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import * as net from 'node:net';
import {
  getUpstreamRequestAgent,
  isLoopbackHostname,
  matchesNoProxy,
  parseElectronProxyString,
  resolveEnvProxyCandidates,
} from '../proxy/upstreamAgent';

const savedEnv = { ...process.env };
afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
});

describe('upstreamAgent proxy resolution', () => {
  it('identifies loopback hosts and NO_PROXY rules', () => {
    expect(isLoopbackHostname('127.0.0.1')).toBe(true);
    expect(isLoopbackHostname('localhost')).toBe(true);
    expect(isLoopbackHostname('::1')).toBe(true);
    expect(isLoopbackHostname('daily-cloudcode-pa.googleapis.com')).toBe(false);

    expect(matchesNoProxy('api.internal.local', '443', '.internal.local,example.com')).toBe(true);
    expect(matchesNoProxy('daily-cloudcode-pa.googleapis.com', '443', '.internal.local')).toBe(false);
    expect(matchesNoProxy('example.com', '8080', 'example.com:8080')).toBe(true);
    expect(matchesNoProxy('example.com', '443', 'example.com:8080')).toBe(false);
  });

  it('prefers AG_LS_PROXY as optional and respects HTTPS_PROXY / NO_PROXY', () => {
    const candidates = resolveEnvProxyCandidates('https://daily-cloudcode-pa.googleapis.com/v1internal', {
      AG_LS_PROXY: 'http://127.0.0.1:53129',
      HTTPS_PROXY: 'http://127.0.0.1:10808',
    });
    expect(candidates.map((c) => [c.url.toString(), c.optional])).toEqual([
      ['http://127.0.0.1:53129/', true],
      ['http://127.0.0.1:10808/', false],
    ]);

    expect(
      resolveEnvProxyCandidates('http://127.0.0.1:8045/v1beta/models', {
        AG_LS_PROXY: 'http://127.0.0.1:53129',
        HTTPS_PROXY: 'http://127.0.0.1:10808',
      }),
    ).toEqual([]);

    expect(
      resolveEnvProxyCandidates('https://daily-cloudcode-pa.googleapis.com', {
        AG_LS_PROXY: 'http://127.0.0.1:53129',
        NO_PROXY: 'googleapis.com',
      }),
    ).toEqual([]);
  });

  it('parses Electron resolveProxy strings', () => {
    expect(parseElectronProxyString('DIRECT')).toEqual([]);
    expect(parseElectronProxyString('PROXY 127.0.0.1:10808; DIRECT').map((u) => u.toString())).toEqual([
      'http://127.0.0.1:10808/',
    ]);
  });

  it('returns fallbackAgent for loopback targets and tunnels non-loopback HTTP via CONNECT', async () => {
    const fallback = new http.Agent();
    expect(getUpstreamRequestAgent('http://127.0.0.1:8045/v1beta', { fallbackAgent: fallback })).toBe(fallback);

    const upstreamServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstreamServer.address() as net.AddressInfo).port;

    const connectTargets: string[] = [];
    const proxyServer = http.createServer();
    proxyServer.on('connect', (req, clientSocket, head) => {
      connectTargets.push(req.url || '');
      const [host, portStr] = (req.url || '').split(':');
      const targetSocket = net.connect(Number(portStr), host === 'upstream.example' ? '127.0.0.1' : host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) targetSocket.write(head);
        targetSocket.pipe(clientSocket);
        clientSocket.pipe(targetSocket);
      });
      targetSocket.on('error', () => clientSocket.destroy());
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxyServer.address() as net.AddressInfo).port;

    try {
      // Simulate stale AG_LS_PROXY (closed port) falling back to HTTP_PROXY
      const closedServer = http.createServer();
      await new Promise<void>((resolve) => closedServer.listen(0, '127.0.0.1', resolve));
      const closedPort = (closedServer.address() as net.AddressInfo).port;
      await new Promise<void>((resolve) => closedServer.close(() => resolve()));

      process.env.AG_LS_PROXY = `http://127.0.0.1:${closedPort}`;
      process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;

      const targetUrl = `http://upstream.example:${upstreamPort}/test`;
      const agent = getUpstreamRequestAgent(targetUrl);
      const body = await new Promise<string>((resolve, reject) => {
        const req = http.request(targetUrl, { method: 'GET', agent }, (res) => {
          let data = '';
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () => resolve(data));
        });
        req.on('error', reject);
        req.end();
      });

      expect(JSON.parse(body)).toEqual({ ok: true });
      expect(connectTargets).toEqual([`upstream.example:${upstreamPort}`]);
    } finally {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    }
  });
});
