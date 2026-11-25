"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
/** Custom-model network interceptor, appended to the vendor preload. Sandboxed preloads require Electron only. */
const electron_1 = require("electron");
const storageAPI = {
    getCustomModels: () => electron_1.ipcRenderer.invoke('storage:get-custom-models'),
};
window.addEventListener('DOMContentLoaded', () => {
    // --- Network Interceptor for Model Injection --------------------------
    function isSafeToIntercept(url) {
        // Never touch the internal Connect-RPC LanguageServerService channel —
        // those responses are protocol-framed, not plain JSON, and rewriting
        // them corrupts the renderer's RPC client / store hydration.
        if (url.includes('exa.language_server_pb.'))
            return false;
        if (url.includes('/LanguageServerService/'))
            return false;
        return true;
    }
    function isJsonResponse(contentType) {
        return contentType?.split(';', 1)[0].trim().toLowerCase() === 'application/json';
    }
    const customModelsCache = { models: [], ts: 0 };
    async function getCustomModelsForInjection() {
        if (Date.now() - customModelsCache.ts < 30000)
            return customModelsCache.models;
        try {
            customModelsCache.models = (await storageAPI.getCustomModels()).filter((model) => model.enabled !== false);
            customModelsCache.ts = Date.now();
        }
        catch {
            /* ignore */
        }
        return customModelsCache.models;
    }
    function injectCustomModelsIntoJsonText(text, customModels) {
        if (!text || text.length <= 10 || !customModels || customModels.length === 0)
            return null;
        try {
            const parsed = JSON.parse(text);
            const modelsObj = (parsed.models || parsed.availableModels || parsed.available_models || {});
            const occupied = new Set();
            for (const existingKey of Object.keys(modelsObj)) {
                if (existingKey.startsWith('MODEL_'))
                    occupied.add(existingKey);
            }
            for (const cm of customModels) {
                const slug = String(cm.externalModelName || cm.name || 'custom').replace(/[^a-zA-Z0-9_-]/g, '-');
                const customKey = `custom-${slug}`;
                const modelEnum = `MODEL_CUSTOM_${Math.abs(hashCodeStr(slug)) % 99999}`;
                if (occupied.has(modelEnum))
                    continue;
                occupied.add(modelEnum);
                modelsObj[customKey] = {
                    displayName: cm.displayName || cm.name || slug,
                    model: modelEnum,
                    modelOrAlias: { model: modelEnum },
                    supportsImages: Boolean(cm.supportsVision),
                    supportsThinking: Boolean(cm.supportsThinking),
                    maxTokens: Number(cm.contextWindow || 128000),
                    maxOutputTokens: Number(cm.maxOutputTokens || 16384),
                    isRecommended: true,
                };
            }
            if (parsed.models)
                parsed.models = modelsObj;
            else if (parsed.availableModels)
                parsed.availableModels = modelsObj;
            else if (parsed.available_models)
                parsed.available_models = modelsObj;
            if (Array.isArray(parsed.agentModelSorts)) {
                const customSlugs = customModels.map((cm) => `custom-${String(cm.externalModelName || cm.name || 'custom').replace(/[^a-zA-Z0-9_-]/g, '-')}`);
                const existing = parsed.agentModelSorts.filter((s) => s.displayName !== 'Custom Models');
                parsed.agentModelSorts = [
                    ...existing,
                    { displayName: 'Custom Models', groups: [{ modelIds: customSlugs }] },
                ];
            }
            return JSON.stringify(parsed);
        }
        catch {
            return null;
        }
    }
    // Intercept XHR to inject custom models into GetAvailableModels responses
    const origXHROpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url, async, username, password) {
        this._agy_url = typeof url === 'string' ? url : url.toString();
        this._agy_method = method;
        this._agy_async = async !== false;
        return origXHROpen.call(this, method, url, async !== false, username, password);
    };
    const origXHRSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (body) {
        const url = this._agy_url || '';
        if ((url.includes('GetAvailableModels') || url.includes('fetchAvailableModels')) && isSafeToIntercept(url)) {
            if (this._agy_async)
                void getCustomModelsForInjection();
            const origOnReady = this.onreadystatechange;
            this.onreadystatechange = (ev) => {
                if (this.readyState === 4 &&
                    this.status === 200 &&
                    (this.responseType === '' || this.responseType === 'text') &&
                    isJsonResponse(this.getResponseHeader('content-type'))) {
                    const customModels = customModelsCache.models;
                    const updated = customModels ? injectCustomModelsIntoJsonText(this.responseText, customModels) : null;
                    if (updated !== null) {
                        Object.defineProperty(this, 'responseText', { value: updated, writable: true });
                        Object.defineProperty(this, 'response', { value: updated, writable: true });
                    }
                }
                if (origOnReady)
                    origOnReady.call(this, ev);
            };
        }
        return origXHRSend.call(this, body);
    };
    // Intercept fetch responses for model endpoints
    const origFetch = window.fetch;
    window.fetch = async function (input, init) {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const response = await origFetch.call(window, input, init);
        if ((url.includes('GetAvailableModels') || url.includes('fetchAvailableModels')) &&
            isSafeToIntercept(url) &&
            response.ok) {
            if (!isJsonResponse(response.headers.get('content-type'))) {
                return response;
            }
            const customModels = await getCustomModelsForInjection();
            if (customModels && customModels.length > 0) {
                try {
                    const cloned = response.clone();
                    const text = await cloned.text();
                    const updated = injectCustomModelsIntoJsonText(text, customModels);
                    if (updated !== null) {
                        return new Response(updated, {
                            status: response.status,
                            statusText: response.statusText,
                            headers: response.headers,
                        });
                    }
                }
                catch {
                    /* ignore parse errors */
                }
            }
        }
        return response;
    };
    function hashCodeStr(s) {
        let h = 5381;
        for (let i = 0; i < s.length; i++) {
            h = (h << 5) + h + s.charCodeAt(i);
            h = h & h;
        }
        return Math.abs(h);
    }
});
//# sourceMappingURL=customPreload.js.map