"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
// eslint-disable-next-line @typescript-eslint/no-var-requires
const childProcess = require('child_process');
const electron_1 = require("electron");
const proxy_1 = require("./proxy");
const customModelIpc_1 = require("./customModelIpc");
let proxyPort = 0;
// Start the local proxy server as early as possible
const startProxyPromise = (0, proxy_1.startProxy)()
    .then((port) => {
    proxyPort = port;
    console.log(`[Loader] Local proxy started on port ${port}`);
    return port;
})
    .catch((err) => {
    console.error('[Loader] Failed to start local proxy:', err);
    return 0;
});
// ─── Intercept child_process.spawn for language_server ───────────────────────
const originalSpawn = childProcess.spawn;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
childProcess.spawn = function (command, args, options) {
    const isLanguageServer = (typeof command === 'string' && command.includes('language_server')) ||
        (Array.isArray(args) &&
            args.some((a) => typeof a === 'string' &&
                (a === '--standalone' || a.includes('language_server') || a.includes('LanguageServer'))));
    if (isLanguageServer && Array.isArray(args)) {
        const port = proxyPort || (0, proxy_1.getProxyPort)() || 50999;
        const proxyUrl = `http://127.0.0.1:${port}`;
        const patchedArgs = [...args];
        // 1. Rewrite --api_server_url
        const apiIdx = patchedArgs.indexOf('--api_server_url');
        if (apiIdx !== -1 && apiIdx + 1 < patchedArgs.length) {
            patchedArgs[apiIdx + 1] = proxyUrl;
        }
        else {
            patchedArgs.push('--api_server_url', proxyUrl);
        }
        // 2. Rewrite --cloud_code_endpoint
        const ccIdx = patchedArgs.indexOf('--cloud_code_endpoint');
        if (ccIdx !== -1 && ccIdx + 1 < patchedArgs.length) {
            patchedArgs[ccIdx + 1] = proxyUrl;
        }
        else {
            patchedArgs.push('--cloud_code_endpoint', proxyUrl);
        }
        // 3. Ensure --inference_api_server_url
        const infIdx = patchedArgs.indexOf('--inference_api_server_url');
        if (infIdx !== -1 && infIdx + 1 < patchedArgs.length) {
            patchedArgs[infIdx + 1] = proxyUrl;
        }
        else {
            patchedArgs.push('--inference_api_server_url', proxyUrl);
        }
        // 4. Ensure --persistent_mode=true
        if (!patchedArgs.some((a) => a.startsWith('--persistent_mode'))) {
            patchedArgs.push('--persistent_mode=true');
        }
        // 5. Ensure --disable_telemetry=true
        if (!patchedArgs.some((a) => a.startsWith('--disable_telemetry'))) {
            patchedArgs.push('--disable_telemetry=true');
        }
        console.log('[Loader] Intercepted language_server spawn, redirected endpoints to:', proxyUrl);
        // Execute underlying spawn with patched arguments
        const proc = originalSpawn.call(this, command, patchedArgs, options);
        // В Antigravity 2.34.0+ токен передаётся в stdin с флагом --read_host_bridge_token_from_stdin
        // и обязательным EOF через proc.stdin.end(`${token}\n\n`). При наличии этого флага оставляем
        // штатный stdin.end нетронутым (--persistent_mode=true не даёт LS выйти по EOF).
        const readsTokenFromStdin = patchedArgs.some((a) => a === '--read_host_bridge_token_from_stdin' || a === '--read_host_bridge_token_from_stdin=true');
        if (!readsTokenFromStdin && proc.stdin) {
            const originalWrite = typeof proc.stdin.write === 'function' ? proc.stdin.write.bind(proc.stdin) : null;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            proc.stdin.end = function (chunk, encoding, cb) {
                if (originalWrite && chunk !== undefined && typeof chunk !== 'function') {
                    originalWrite(chunk, typeof encoding === 'string' ? encoding : undefined);
                }
                if (typeof chunk === 'function')
                    chunk();
                else if (typeof encoding === 'function')
                    encoding();
                else if (typeof cb === 'function')
                    cb();
                return proc.stdin;
            };
        }
        return proc;
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return originalSpawn.apply(this, [command, args, options]);
};
// ─── Intercept child_process.execFile to bypass WSL probing on Windows ───────
if (typeof process !== 'undefined' && process.platform === 'win32' && typeof childProcess.execFile === 'function') {
    const isWslDisabled = () => {
        if (typeof process === 'undefined')
            return false;
        const env = process.env || {};
        const argv = Array.isArray(process.argv) ? process.argv : [];
        const hasEmptyWslDistro = argv.some((arg, idx) => typeof arg === 'string' &&
            (arg === '--wsl-distro=' || (arg === '--wsl-distro' && argv[idx + 1] === '')));
        return (env.ANTIGRAVITY_DISABLE_WSL === '1' ||
            env.AG_DISABLE_WSL === '1' ||
            argv.includes('--no-wsl') ||
            hasEmptyWslDistro);
    };
    // Матч строго по имени файла wsl.exe, чтобы не задевать пути с такой подстрокой в имени каталога
    const isWslExecutable = (file) => typeof file === 'string' && /(?:^|[\\/])wsl\.exe$/i.test(file.trim());
    const originalExecFile = childProcess.execFile;
    const getEmptyOutput = (options) => options && options.encoding === 'buffer' ? Buffer.alloc(0) : '';
    const createNoopStream = () => Object.assign(new childProcess.ChildProcess(), {
        setEncoding() {
            return this;
        },
        resume() {
            return this;
        },
    });
    const createStubWslProcess = () => {
        const child = new childProcess.ChildProcess();
        child.stdout = createNoopStream();
        child.stderr = createNoopStream();
        return child;
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    childProcess.execFile = function (file, ...args) {
        if (isWslDisabled() && isWslExecutable(file)) {
            const callback = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null;
            const options = args.find((a) => a && typeof a === 'object' && !Array.isArray(a));
            const empty = getEmptyOutput(options);
            const stubChild = createStubWslProcess();
            process.nextTick(() => {
                stubChild.stdout.emit('end');
                stubChild.stderr.emit('end');
                if (callback) {
                    callback(null, empty, empty);
                }
                stubChild.emit('exit', 0, null);
                stubChild.emit('close', 0, null);
            });
            return stubChild;
        }
        return originalExecFile.apply(this, [file, ...args]);
    };
    const promisifyCustom = Symbol.for('nodejs.util.promisify.custom');
    if (originalExecFile[promisifyCustom]) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        childProcess.execFile[promisifyCustom] = function (file, ...args) {
            if (isWslDisabled() && isWslExecutable(file)) {
                const options = args.find((a) => a && typeof a === 'object' && !Array.isArray(a));
                const empty = getEmptyOutput(options);
                return Promise.resolve({ stdout: empty, stderr: empty });
            }
            return originalExecFile[promisifyCustom].apply(this, [file, ...args]);
        };
    }
}
// ─── Setup IPC & WebRequest Interception ──────────────────────────────────────
// Register custom model storage & connection test IPC handlers
(0, customModelIpc_1.setupCustomModelIpc)(electron_1.ipcMain);
// Intercept frontend requests once Electron session is ready
electron_1.app.whenReady().then(() => {
    try {
        electron_1.session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
            // Prevent frontend from resetting CloudCode URL away from our proxy
            if (details.url.includes('SetCloudCodeURL')) {
                console.log(`[Loader] Blocked SetCloudCodeURL: ${details.url}`);
                callback({ cancel: true });
                return;
            }
            // Route model listing through local proxy to inject custom models
            if (details.url.includes('LanguageServerService/GetAvailableModels')) {
                const redirectWithPort = (port) => {
                    const redirectTarget = `http://127.0.0.1:${port}/GetAvailableModels?ls=${encodeURIComponent(details.url)}`;
                    console.log(`[Loader] Redirecting GetAvailableModels to proxy: ${redirectTarget}`);
                    callback({
                        redirectURL: redirectTarget,
                    });
                };
                const readyPort = proxyPort || (0, proxy_1.getProxyPort)();
                if (readyPort > 0) {
                    redirectWithPort(readyPort);
                    return;
                }
                // Дожидаемся завершения старта прокси при холодном запуске Electron, чтобы не попасть в гонку порта.
                startProxyPromise.then((startedPort) => {
                    redirectWithPort(startedPort || (0, proxy_1.getProxyPort)() || 50999);
                });
                return;
            }
            callback({});
        });
    }
    catch (err) {
        console.error('[Loader] Failed to register webRequest onBeforeRequest interceptor:', err);
    }
});
// ─── Delegate to Official Main Process ───────────────────────────────────────
// Load the vendor's untouched main process
require('./main.js');
//# sourceMappingURL=loader.js.map