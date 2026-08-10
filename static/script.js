// Configuration
const BASE_PATH = (window.COLLECTOR_BASE_PATH || "").replace(/\/$/, "");
const CONFIG = {
    COLLECTION_DELAY: 3000,
    ENDPOINT: `${BASE_PATH}/collect`,
    EVENTS_ENDPOINT: `${BASE_PATH}/event`,
    EVENTS_ENABLED: Boolean(window.COLLECTOR_EVENTS_ENABLED),
};

// ------------------------------------------------------------------
// Identity helpers (Phase 2: journeys)
// ------------------------------------------------------------------

function randomId(prefix) {
    try {
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
        return `${prefix}_${hex}`;
    } catch {
        return `${prefix}_${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
    }
}

function getVisitorId() {
    const key = "collector.visitor_id";
    try {
        const existing = localStorage.getItem(key);
        if (existing) return existing;
        const created = randomId("v");
        localStorage.setItem(key, created);
        return created;
    } catch {
        return randomId("v");
    }
}

function getSessionId() {
    const key = "collector.session_id";
    try {
        const existing = sessionStorage.getItem(key);
        if (existing) return existing;
        const created = randomId("s");
        sessionStorage.setItem(key, created);
        return created;
    } catch {
        return randomId("s");
    }
}

function createPageviewId() {
    return randomId("p");
}

// ------------------------------------------------------------------
// Event stream (Phase 3, Option B)
// ------------------------------------------------------------------

// Ensure a stable pageview_id exists as early as possible (even before
// collectors.setupErrorTracking installs window.onerror).
window.__collectorPageviewId = window.__collectorPageviewId || createPageviewId();

const __eventState = {
    pageviewSeq: 0,
    lastWebVitalsEmitAt: 0,
};

function emitEvent(event_type, { payload = {}, path = null, referrer = null, client_timestamp = null } = {}) {
    try {
        if (!CONFIG.EVENTS_ENABLED) return;

        __eventState.pageviewSeq += 1;

        window.__collectorPageviewId = window.__collectorPageviewId || createPageviewId();

        const body = {
            visitor_id: getVisitorId(),
            session_id: getSessionId(),
            pageview_id: window.__collectorPageviewId,
            event_type,
            seq: __eventState.pageviewSeq,
            client_timestamp: client_timestamp || new Date().toISOString(),
            path: path ?? window.location.pathname,
            referrer: referrer ?? (document.referrer || null),
            payload: payload && typeof payload === "object" ? payload : {},
        };

        const json = JSON.stringify(body);

        if (navigator.sendBeacon) {
            const blob = new Blob([json], { type: "application/json" });
            navigator.sendBeacon(CONFIG.EVENTS_ENDPOINT, blob);
            return;
        }

        fetch(CONFIG.EVENTS_ENDPOINT, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: json,
            keepalive: true,
        }).catch(() => {});
    } catch {
        // fire-and-forget: swallow
    }
}

// ------------------------------------------------------------------
// Colour helpers (phase-1 theme refactor)
// ------------------------------------------------------------------

/**
 * Read a CSS custom property from :root.
 * @param {string} name  e.g. '--c-series-1'
 * @returns {string}
 */
function cssVar(name) {
    return getComputedStyle(document.documentElement)
        .getPropertyValue(name)
        .trim();
}

/**
 * Return colour as rgba() where `alpha` is applied.
 *  - If the variable is hex (#rrggbb or #rgb) we convert.
 *  - If it is already rgb/rgba() we inject/override alpha.
 *  - Otherwise returns the raw value (best-effort).
 */
function cssVarAlpha(name, alpha = 1) {
    let raw = cssVar(name);

    if (!raw) return "";

    // HEX → rgba
    if (raw.startsWith("#")) {
        let hex = raw.slice(1);
        if (hex.length === 3) {
            hex = hex.split(""
            ).map(c => c + c).join("");
        }
        const intVal = parseInt(hex, 16);
        const r = (intVal >> 16) & 255;
        const g = (intVal >> 8) & 255;
        const b = intVal & 255;
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }

    // rgb/rgba → rgba with new alpha
    const rgbMatch = raw.match(/rgba?\(([^)]+)\)/);
    if (rgbMatch) {
        const [r, g, b] = rgbMatch[1].split(',').map(s => s.trim()).slice(0, 3);
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }

    // Fallback – return raw (may be "red" etc.)
    return raw;
}

// WebGL compressed texture extensions we probe for – kept at module scope to avoid
// re-allocating the same array every call.
const TEXTURE_EXT_NAMES = [
    'EXT_texture_compression_bptc',
    'WEBGL_compressed_texture_astc',
    'WEBGL_compressed_texture_s3tc',
    'WEBGL_compressed_texture_etc',
    'WEBGL_compressed_texture_etc1',
    'WEBGL_compressed_texture_pvrtc',
];

// Data collectors
const collectors = {
    // Browser Information
    getBrowserInfo() {
        return {
            userAgent: navigator.userAgent,
            language: navigator.language,
            cookiesEnabled: navigator.cookieEnabled,
            onLine: navigator.onLine,
            platform: navigator.platform,
            doNotTrack: navigator.doNotTrack,
            deviceMemory: navigator.deviceMemory,
            hardwareConcurrency: navigator.hardwareConcurrency,
            screenResolution: `${window.screen.width}x${window.screen.height}`,
            colorDepth: window.screen.colorDepth,
            orientation: (screen.orientation && screen.orientation.type) || window.orientation || "unknown"
        };
    },

    // Performance Metrics
    getPerformanceData() {
        return {
            timing: window.performance.timing,
            memory: window.performance.memory || {},
            navigation: window.performance.navigation || {},
            resources: Array.from(window.performance.getEntriesByType("resource")).map(resource => ({
                name: resource.name,
                duration: resource.duration,
                size: resource.transferSize,
                type: resource.initiatorType
            })),
            webVitals: {} // will be filled asynchronously
        };
    },

    // ------------------------------------------------------------------
    // Network Information API
    // ------------------------------------------------------------------
    getNetworkInfo() {
        const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
        if (!connection) return {};

        return {
            effectiveType: connection.effectiveType,
            downlink: connection.downlink, // Mbps
            rtt: connection.rtt, // ms
            saveData: connection.saveData
        };
    },

    // ------------------------------------------------------------------
    // Active network performance test (latency + bandwidth)
    // ------------------------------------------------------------------
    async measureNetworkPerformance() {
        const samples = 5;
        const latencies = [];

        // --- Latency (RTT) ------------------------------------------------
        for (let i = 0; i < samples; i += 1) {
            const start = performance.now();
            try {
                // Cache-bust so we always hit the server
                await fetch(`/ping?cb=${Math.random()}`, { cache: 'no-store' });
                latencies.push(performance.now() - start);
            } catch {
                latencies.push(null);
            }
        }

        const validLatencies = latencies.filter(Number.isFinite);
        const latencyMs = validLatencies.length
            ? validLatencies.reduce((a, b) => a + b, 0) / validLatencies.length
            : null;

        // --- Bandwidth ----------------------------------------------------
        let bandwidthMbps = null;
        try {
            const size = 500_000; // 0.5 MB
            const t0 = performance.now();
            const resp = await fetch(`/bw?bytes=${size}&cb=${Math.random()}`, { cache: 'no-store' });
            // Read body fully to ensure complete download
            await resp.arrayBuffer();
            const deltaMs = performance.now() - t0;
            bandwidthMbps = (size * 8) / (deltaMs * 1_000); // bits / ms → Mbps
        } catch {
            // ignore
        }

        return { latencyMs, bandwidthMbps };
    },

    // ------------------------------------------------------------------
    // Battery Status API (async)
    // ------------------------------------------------------------------
    async getBatteryInfo() {
        if (!navigator.getBattery) {
            return {};
        }

        try {
            const battery = await navigator.getBattery();
            return {
                level: Math.round(battery.level * 100), // percentage
                charging: battery.charging
            };
        } catch {
            return {};
        }
    },

    // Error Tracking
    setupErrorTracking() {
        const errors = [];
        window.onerror = (message, source, lineno, colno, error) => {
            const errObj = {
                message,
                source,
                lineno,
                colno,
                stack: error?.stack,
                timestamp: new Date().toISOString()
            };
            errors.push(errObj);

            const stack = typeof errObj.stack === "string" ? errObj.stack.slice(0, 2000) : errObj.stack;
            const msg = typeof errObj.message === "string" ? errObj.message.slice(0, 500) : errObj.message;
            emitEvent("error", {
                client_timestamp: errObj.timestamp,
                payload: {
                    message: msg,
                    source: errObj.source,
                    lineno: errObj.lineno,
                    colno: errObj.colno,
                    stack,
                },
            });
        };
        return errors;
    },

    // Fingerprinting Methods
    getCanvasFingerprint() {
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d");
        canvas.width = 200;
        canvas.height = 50;

        // Draw text with different styles
        ctx.textBaseline = "top";
        ctx.font = "14px Arial";
        ctx.fillStyle = "#f60";
        ctx.fillRect(125,1,62,20);
        ctx.fillStyle = "#069";
        ctx.fillText("Hello, world!", 2, 15);
        
        return canvas.toDataURL();
    },

    getFontFingerprint() {
        const baseFonts = ["monospace", "sans-serif", "serif"];
        const testString = "mmmmmmmmmmlli";
        const testSize = "72px";
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d");

        const detectFont = (font) => {
            ctx.font = testSize + " " + baseFonts[0];
            const baseWidth = ctx.measureText(testString).width;
            ctx.font = testSize + " " + font + "," + baseFonts[0];
            return baseWidth !== ctx.measureText(testString).width;
        };

        const fonts = [
            "Arial", "Courier New", "Georgia", "Times New Roman",
            "Verdana", "Helvetica", "Comic Sans MS"
        ];

        return fonts.filter(font => detectFont(font));
    },

    getWebGLInfo() {
        const canvas = document.createElement("canvas");
        const gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
        if (!gl) return null;

        return {
            vendor: gl.getParameter(gl.VENDOR),
            renderer: gl.getParameter(gl.RENDERER),
            webglVersion: gl.getParameter(gl.VERSION),
            shadingLanguageVersion: gl.getParameter(gl.SHADING_LANGUAGE_VERSION),
            extensions: gl.getSupportedExtensions()
        };
    },

    // ------------------------------------------------------------------
    // Core Web Vitals helpers (LCP, FID, CLS)
    // ------------------------------------------------------------------
    /**
     * Return a promise that resolves with an object containing the Core Web
     * Vitals (LCP, FID, CLS).  These are captured with native
     * PerformanceObserver listeners directly; they resolve as soon as the
     * browser reports the entry and dashboard placeholders update in place.
     */
    getWebVitals() {
        const vitals = {};

        // Helper – when we receive a metric, persist it on the global data
        // object (if already initialised) and trigger an in-place UI update so
        // the card refreshes without a full re-render.
        const pushMetric = (name, value) => {
            const dbg = window.__currentDebugData;
            if (dbg?.performance?.webVitals) {
                dbg.performance.webVitals[name] = value;
                ui.displayWebVitals(dbg);
            }

            const now = Date.now();
            if (now - __eventState.lastWebVitalsEmitAt >= 1000) {
                __eventState.lastWebVitalsEmitAt = now;
                emitEvent("webvitals", {
                    payload: { [name]: value },
                });
            }
        };

        // Wire up native PerformanceObserver listeners directly. The external
        // web-vitals library is intentionally not used: its unpkg build never
        // loads on drose.io (ERR_BLOCKED_BY_ORB / a CORS failure on the ES5
        // bundle), so these observers are the only vitals source and the
        // dashboard no longer waits on a broken third-party fetch.
        //
        // LCP, FID and CLS each come from their native performance entry type
        // (same entries the library consumed), so the numbers are unchanged.

        try {
            // LCP ----------------------------------------------------------------
            const tryLcp = () => {
                const lcpEntries = performance.getEntriesByType('largest-contentful-paint');
                if (lcpEntries.length) {
                    const last = lcpEntries[lcpEntries.length - 1];
                    vitals.LCP = last.startTime;
                    pushMetric('LCP', vitals.LCP);
                }
            };

            // Check if LCP entries are available immediately
            tryLcp();

            // If no LCP entries found, use a fallback based on navigation timing
            if (!vitals.LCP && performance.timing) {
                const navStart = performance.timing.navigationStart;
                const loadComplete = performance.timing.loadEventEnd;
                if (loadComplete > navStart) {
                    vitals.LCP = loadComplete - navStart;
                    pushMetric('LCP', vitals.LCP);
                }
            }

            // `largest-contentful-paint` can still update after
            // load, so observe until load+5 s.
            const po = new PerformanceObserver((list) => {
                list.getEntries().forEach(() => tryLcp());
            });
            po.observe({ type: 'largest-contentful-paint', buffered: true });
            setTimeout(() => po.disconnect(), 5000);

            // FID ----------------------------------------------------------------
            // FID measures the delay from when a user first interacts with a page
            // to when the browser is actually able to begin processing event handlers
            let fidValue = null;
            const poFid = new PerformanceObserver((list) => {
                for (const entry of list.getEntries()) {
                    // Only record the first input delay
                    if (fidValue === null) {
                        fidValue = entry.processingStart - entry.startTime;
                        vitals.FID = fidValue;
                        pushMetric('FID', vitals.FID);
                        poFid.disconnect();
                        break;
                    }
                }
            });
            poFid.observe({ type: 'first-input', buffered: true });
            setTimeout(() => poFid.disconnect(), 5000);

            // CLS ----------------------------------------------------------------
            let clsValue = 0;
            const poCls = new PerformanceObserver((list) => {
                for (const e of list.getEntries()) {
                    if (!e.hadRecentInput) clsValue += e.value;
                }
                vitals.CLS = +clsValue.toFixed(3);
                pushMetric('CLS', vitals.CLS);
            });
            poCls.observe({ type: 'layout-shift', buffered: true });
            setTimeout(() => poCls.disconnect(), 5000);
        } catch {
            // browsers w/out PerfObserver – give up silently
        }

        // Return the (possibly empty) vitals object immediately – do not wait
        // for metrics so that the dashboard stays snappy.
        return Promise.resolve(vitals);
    },

    // ------------------------------------------------------------------
    // GPU micro-benchmarks (baseline FPS, GPU timer query, texture support)
    // ------------------------------------------------------------------

    async runBaselineFps(durationMs = 1200) {
        // Lightweight FPS probe that keeps only running stats (no growing arrays)
        return new Promise(resolve => {
            let start;
            let prev;
            let sum = 0;
            let count = 0;
            let min = Infinity;
            let max = 0;

            const step = (ts) => {
                if (start === undefined) {
                    start = prev = ts;
                    return requestAnimationFrame(step);
                }

                const fps = 1000 / (ts - prev);
                prev = ts;

                if (Number.isFinite(fps)) {
                    sum += fps;
                    count += 1;
                    if (fps < min) min = fps;
                    if (fps > max) max = fps;
                }

                if (ts - start < durationMs) {
                    return requestAnimationFrame(step);
                }

                if (!count) {
                    resolve({ available: false });
                    return;
                }

                const avg = sum / count;
                resolve({
                    available: true,
                    avgFps: +avg.toFixed(1),
                    minFps: +min.toFixed(1),
                    maxFps: +max.toFixed(1),
                });
            };

            requestAnimationFrame(step);
        });
    },

    async runGpuTimerQuery(timeoutMs = 250) {
        const canvas = document.createElement('canvas');
        const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
        if (!gl) return { available: false };

        const isWebGL2 = gl instanceof WebGL2RenderingContext;
        const ext = gl.getExtension(isWebGL2 ? 'EXT_disjoint_timer_query_webgl2' : 'EXT_disjoint_timer_query');
        if (!ext) return { available: false };

        // helpers to hide WebGL1/2 differences
        const createQuery = isWebGL2 ? gl.createQuery.bind(gl) : ext.createQueryEXT.bind(ext);
        const beginQuery = isWebGL2 ? gl.beginQuery.bind(gl) : ext.beginQueryEXT.bind(ext);
        const endQuery = isWebGL2 ? gl.endQuery.bind(gl) : ext.endQueryEXT.bind(ext);
        const resultAvailable = (q) =>
            isWebGL2 ? gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE) : ext.getQueryObjectEXT(q, ext.QUERY_RESULT_AVAILABLE_EXT);
        const resultValue = (q) =>
            isWebGL2 ? gl.getQueryParameter(q, gl.QUERY_RESULT) : ext.getQueryObjectEXT(q, ext.QUERY_RESULT_EXT);

        const query = createQuery();
        try {
            // submit a trivial clear command – colour does not matter
            beginQuery(ext.TIME_ELAPSED_EXT, query);
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            endQuery(ext.TIME_ELAPSED_EXT);

            const start = performance.now();
            return await new Promise((res) => {
                const poll = () => {
                    if (performance.now() - start > timeoutMs) {
                        res({ available: true, timeout: true });
                        return;
                    }

                    if (!resultAvailable(query)) {
                        return requestAnimationFrame(poll);
                    }

                    res({ available: true, gpuTimeNs: resultValue(query) });
                };
                poll();
            });
        } catch {
            return { available: false };
        } finally {
            const loseCtx = gl.getExtension('WEBGL_lose_context');
            if (loseCtx) loseCtx.loseContext();
        }
    },

    getTextureCompressionSupport() {
        const canvas = document.createElement('canvas');
        const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
        if (!gl) return {};

        return Object.fromEntries(TEXTURE_EXT_NAMES.map((n) => [n, !!gl.getExtension(n)]));
    },

    // ------------------------------------------------------------------
    // Live RTT statistics (mean / jitter) sourced from <ping-eq> element
    // ------------------------------------------------------------------

    getLiveRttStats() {
        // The custom element is rendered with id="pingBars" on the page.
        const el = document.getElementById('pingBars');
        if (el && typeof el.getStats === 'function') {
            const stats = el.getStats();
            if (stats && stats.samples) {
                return {
                    meanMs: Math.round(stats.mean),
                    jitterMs: Math.round(stats.stddev),
                    minMs: Math.round(stats.min),
                    maxMs: Math.round(stats.max),
                    samples: stats.samples,
                };
            }
        }
        return {};
    }
};

// Enhanced UI handling
const ui = {

    displaySystemStatus(data) {
        const statusDiv = document.getElementById('systemStatus');
        const mem = data.browser.deviceMemory;

        // If the maximum bucket (8) is returned, append a '+' and note.
        let memLabel = 'n/a';
        if (typeof mem === 'number') {
            const capped = mem >= 8; // spec-mandated upper bucket
            memLabel = `${mem}${capped ? '+' : ''} GB${capped ? ' (browser-capped)' : ''}`;
        }

        // Show explanatory foot-note when browser returns the maximum bucket.
        const memoryNoteEl = document.getElementById('memoryNote');
        if (memoryNoteEl) {
            if (typeof mem === 'number' && mem >= 8) {
                memoryNoteEl.textContent = 'Browsers cap navigator.deviceMemory at 8 GB for privacy. Actual RAM may be higher.';
                memoryNoteEl.style.display = 'block';
            } else {
                memoryNoteEl.style.display = 'none';
            }
        }

        const items = [
            { label: 'Online', value: data.browser.onLine ? 'Yes' : 'No',        good: data.browser.onLine },
            { label: 'Cookies', value: data.browser.cookiesEnabled ? 'Enabled' : 'Disabled', good: data.browser.cookiesEnabled },
            { label: 'DNT',     value: data.browser.doNotTrack === "1" ? "Enabled" : "Disabled", good: true },
            { label: 'Memory',  value: memLabel, good: typeof mem === 'number' ? mem > 4 : true }
        ];

        // Network chip – prefer actively measured numbers if present
        if (data.network) {
            const measured = data.network.measured || {};
            const rttStats = data.network.rttStats || {};
            let effType = data.network.effectiveType?.toUpperCase() || '';
            if (!effType || effType === '4G') {
                effType = 'NET';
            }

            let rttVal;
            if (typeof rttStats.meanMs === 'number') {
                // Display mean ± jitter when live stats available
                rttVal = `${rttStats.meanMs} ± ${rttStats.jitterMs} ms`;
            } else if (typeof measured.latencyMs === 'number') {
                rttVal = `${Math.round(measured.latencyMs)} ms`;
            } else if (typeof data.network.rtt === 'number') {
                rttVal = `${data.network.rtt} ms`;
            } else {
                rttVal = 'n/a';
            }

            const bwVal = (typeof measured.bandwidthMbps === 'number')
                ? `${measured.bandwidthMbps.toFixed(1)} Mbps`
                : (typeof data.network.downlink === 'number' ? `${data.network.downlink} Mbps` : '');

            const label = `${effType}${bwVal ? ` • ${bwVal}` : ''} • ${rttVal}`;

            const latencyForGood = typeof rttStats.meanMs === 'number' ? rttStats.meanMs : measured.latencyMs;
            const good = (typeof latencyForGood === 'number' && latencyForGood < 150)
                || (typeof data.network.rtt === 'number' && data.network.rtt < 150);

            items.unshift({ label: 'Network', value: label, good, id: 'networkChip' });
        }

        // Battery chip (if available)
        if (data.battery && Object.keys(data.battery).length) {
            const batteryLabel = `${data.battery.level}%${data.battery.charging ? ' ⚡︎' : ''}`;
            items.push({ label: 'Battery', value: batteryLabel, good: data.battery.level > 20 });
        }

        statusDiv.innerHTML = items.map(item => {
            const dot = item.showDot === false ? '' : `<span class="status-indicator ${item.good ? 'status-good' : 'status-warning'}"></span>`;
            return `
                <div${item.id ? ` id="${item.id}"` : ''}>
                    ${dot}
                    <strong>${item.label}:</strong> ${item.value}
                </div>`;
        }).join('');

        // Pulse animation removed for network indicator (requested).
    },

    displayBrowserInfo(data) {
        const browserDiv = document.getElementById('browserInfo');
        browserDiv.innerHTML = `
            <div><strong>Platform:</strong> ${data.browser.platform}</div>
            <div><strong>User Agent:</strong> ${data.browser.userAgent}</div>
            <div><strong>Language:</strong> ${data.browser.language}</div>
            <div><strong>Screen Resolution:</strong> ${data.browser.screenResolution}</div>
            <div><strong>Hardware Concurrency:</strong> ${data.browser.hardwareConcurrency}</div>
            <div><strong>Colour Depth:</strong> ${data.browser.colorDepth} bit</div>
            <div><strong>Orientation:</strong> ${data.browser.orientation}</div>
        `;
    },

    displayPerformanceChart(data) {
        const resources = data.performance.resources;
        const ctx = document.getElementById('performanceChart').getContext('2d');
        
        const resourceData = resources.slice(0, 10).reduce((acc, resource) => {
            acc.labels.push(resource.name.split('/').pop());
            acc.durations.push(resource.duration);
            acc.sizes.push(resource.size / 1024); // Convert to KB
            return acc;
        }, { labels: [], durations: [], sizes: [] });

        new Chart(ctx, {
            type: 'bar',
            data: {
                labels: resourceData.labels,
                datasets: [{
                    label: 'Load Time (ms)',
                    data: resourceData.durations,
                    backgroundColor: cssVarAlpha('--c-series-1', 0.7),
                    borderColor: cssVar('--c-series-1'),
                    borderWidth: 1
                }, {
                    label: 'Size (KB)',
                    data: resourceData.sizes,
                    backgroundColor: cssVarAlpha('--c-series-2', 0.7),
                    borderColor: cssVar('--c-series-2'),
                    borderWidth: 1
                }]
            },
            options: {
                responsive: true,
                scales: {
                    y: {
                        beginAtZero: true,
                        grid: {
                            color: cssVar('--c-grid')
                        },
                        ticks: {
                            color: cssVar('--win98-text')
                        }
                    },
                    x: {
                        grid: {
                            color: cssVar('--c-grid')
                        },
                        ticks: {
                            color: cssVar('--win98-text')
                        }
                    }
                },
                plugins: {
                    legend: {
                        labels: {
                            color: cssVar('--win98-text')
                        }
                    }
                }
            }
        });
    },

    // ------------------------------------------------------------------
    // HTTP Waterfall chart (horizontal stacked bar)
    // ------------------------------------------------------------------
    displayWaterfallChart(data) {
        const canvasEl = document.getElementById('waterfallChart');
        if (!canvasEl) return;

        const resources = data.performance.resources
            .filter(r => r.duration && r.name.startsWith('http'))
            .sort((a, b) => b.duration - a.duration)
            .slice(0, 15); // top 15 by duration

        if (!resources.length) {
            canvasEl.parentElement.innerHTML = '<p>No resource timing entries available.</p>';
            return;
        }

        const labels = resources.map(r => r.name.split('/').pop().split('?')[0]);

        // Offset is startTime, Transfer is duration.
        const offsets = resources.map(r => Math.round(r.startTime));
        const transfers = resources.map(r => Math.round(r.duration));

        const ctx = canvasEl.getContext('2d');

        new Chart(ctx, {
            type: 'bar',
            data: {
                labels,
                datasets: [
                    {
                        label: 'Start offset',
                        data: offsets,
                        backgroundColor: 'rgba(0,0,0,0)', // transparent
                        borderWidth: 0,
                        stack: 'combined',
                    },
                    {
                        label: 'Transfer',
                        data: transfers,
                        backgroundColor: cssVarAlpha('--c-series-1', 0.7),
                        borderColor: cssVar('--c-series-1'),
                        stack: 'combined',
                    },
                ],
            },
            options: {
                indexAxis: 'y',
                responsive: true,
                scales: {
                    x: {
                        stacked: true,
                        grid: { color: cssVar('--c-grid') },
                        ticks: { color: cssVar('--win98-text') },
                        title: { display: true, text: 'ms', color: cssVar('--win98-text') },
                    },
                    y: {
                        stacked: true,
                        grid: { color: cssVar('--c-grid') },
                        ticks: { color: cssVar('--win98-text') },
                    },
                },
                plugins: {
                    tooltip: {
                        callbacks: {
                            // Show nicer tooltip: offset + transfer
                            label(ctx) {
                                const label = ctx.dataset.label;
                                const value = ctx.parsed.x;
                                return `${label}: ${value} ms`;
                            },
                        },
                    },
                    legend: {
                        labels: { color: cssVar('--win98-text') },
                    },
                },
            },
        });
    },

    displayFingerprints(data) {
        // Canvas Fingerprint
        const canvasDiv = document.getElementById('canvasFingerprint');
        const canvas = document.createElement('canvas');
        canvas.width = 200;
        canvas.height = 50;
        canvasDiv.appendChild(canvas);
        const ctx = canvas.getContext('2d');
        const img = new Image();
        img.onload = () => ctx.drawImage(img, 0, 0);
        img.src = data.fingerprints.canvas;

        // Fonts
        const fontsDiv = document.getElementById('fontFingerprint');
        fontsDiv.innerHTML = `
            <div class="grid">
                ${data.fingerprints.fonts.map(font => `
                    <div class="metric-card" style="font-family: ${font}">${font}</div>
                `).join('')}
            </div>
        `;

        // WebGL
        const webglDiv = document.getElementById('webglInfo');
        const webgl = data.fingerprints.webgl;
        webglDiv.innerHTML = `
            <div><strong>Vendor:</strong> ${webgl.vendor}</div>
            <div><strong>Renderer:</strong> ${webgl.renderer}</div>
            <div><strong>WebGL Version:</strong> ${webgl.webglVersion}</div>
        `;
    },

    // ------------------------------------------------------------------
    // Core Web Vitals cards
    // ------------------------------------------------------------------
    displayWebVitals(data) {
        const container = document.getElementById("coreVitals");
        if (!container) return;

        const vitals = data.performance.webVitals || {};

        const thresholds = {
            LCP: 2500, // Good ≤ 2.5s
            FID: 100,  // Good ≤ 100ms
            CLS: 0.1   // Good ≤ 0.1
        };

        container.innerHTML = Object.keys(thresholds)
            .map(name => {
                const value = vitals[name] ?? "–";

                let cls = "status-warning"; // default when not good
                if (value === "–") {
                    cls = "status-warning";
                } else if (value <= thresholds[name]) {
                    cls = "status-good";
                } else if (value <= thresholds[name] * 1.5) {
                    cls = "status-warning";
                } else {
                    cls = "status-error";
                }

                return `
                    <div class="metric-card">
                        <span class="status-indicator ${cls}"></span>
                        <strong>${name}</strong>: ${typeof value === "number" ? value.toFixed(2) : value}
                    </div>
                `;
            })
            .join("");
    },

    displayDebugInfo(data) {
        const debugOutput = document.getElementById('debugOutput');
        if (debugOutput) {
            debugOutput.textContent = JSON.stringify(data, null, 2);
        }
    },

    // ------------------------------------------------------------------
    // GPU Benchmarks summary card
    // ------------------------------------------------------------------
    displayGpuBenchmarks(data) {
        const container = document.getElementById('gpuBenchResults');
        if (!container || !data?.benchmarks) return;

        const { baselineFps, gpuTimer, textureSupport } = data.benchmarks;

        const fpsText = baselineFps?.available
            ? `${baselineFps.avgFps} fps (min ${baselineFps.minFps}, max ${baselineFps.maxFps})`
            : 'n/a';

        let timerText = 'unsupported';
        if (gpuTimer?.available) {
            timerText = gpuTimer.timeout
                ? 'timed out'
                : `${(gpuTimer.gpuTimeNs / 1e6).toFixed(2)} ms`;
        }

        const supportedFormats = textureSupport
            ? Object.entries(textureSupport)
                  .filter(([, v]) => v)
                  .map(([k]) => k.replace(/^(EXT|WEBGL)_compressed_texture_/, ''))
            : [];
        const texText = supportedFormats.length ? supportedFormats.join(', ') : 'none';

        container.innerHTML = `
            <div><strong>Baseline FPS:</strong> ${fpsText}</div>
            <div><strong>GPU Timer:</strong> ${timerText}</div>
            <div><strong>Compressed texture formats:</strong> ${texText}</div>`;
    },

    // ------------------------------------------------------------------
    // Live WebGL demo (rotating cube + FPS counter)
    // ------------------------------------------------------------------
    startGpuDemo() {
        const container = document.getElementById('gpuDemoContainer');
        if (!container) return;

        // Raw WebGL cube – no three.js dependency. The ~670 KB three.global
        // bundle existed only for this single spinning-cube demo; a small
        // inline WebGL program reproduces it (blue, lit cube + FPS counter)
        // in a few KB, so the page no longer fetches the deprecated 0.160.0
        // global build.

        let gl;
        try {
            const canvas = document.createElement('canvas');
            gl = canvas.getContext('webgl', { antialias: true })
              || canvas.getContext('experimental-webgl');
            if (!gl) return; // WebGL unavailable – skip the demo

            const dpr = window.devicePixelRatio || 1;
            const width = Math.max(1, container.clientWidth);
            const height = Math.max(1, container.clientHeight);
            canvas.width = Math.round(width * dpr);
            canvas.height = Math.round(height * dpr);
            canvas.style.width = `${width}px`;
            canvas.style.height = `${height}px`;
            container.appendChild(canvas);
            gl.viewport(0, 0, canvas.width, canvas.height);

            // Cube geometry: 6 faces x 4 corner vertices (position + normal).
            const faceDefs = [
                { n: [0, 0, 1],   c: [[-0.5,-0.5,0.5],[0.5,-0.5,0.5],[0.5,0.5,0.5],[-0.5,0.5,0.5]] },
                { n: [0, 0, -1],  c: [[0.5,-0.5,-0.5],[-0.5,-0.5,-0.5],[-0.5,0.5,-0.5],[0.5,0.5,-0.5]] },
                { n: [1, 0, 0],   c: [[0.5,-0.5,0.5],[0.5,-0.5,-0.5],[0.5,0.5,-0.5],[0.5,0.5,0.5]] },
                { n: [-1, 0, 0],  c: [[-0.5,-0.5,-0.5],[-0.5,-0.5,0.5],[-0.5,0.5,0.5],[-0.5,0.5,-0.5]] },
                { n: [0, 1, 0],   c: [[-0.5,0.5,0.5],[0.5,0.5,0.5],[0.5,0.5,-0.5],[-0.5,0.5,-0.5]] },
                { n: [0, -1, 0],  c: [[-0.5,-0.5,-0.5],[0.5,-0.5,-0.5],[0.5,-0.5,0.5],[-0.5,-0.5,0.5]] },
            ];
            const positions = [];
            const normals = [];
            for (const f of faceDefs) {
                for (let i = 0; i < 4; i += 1) {
                    positions.push(f.c[i][0], f.c[i][1], f.c[i][2]);
                    normals.push(f.n[0], f.n[1], f.n[2]);
                }
            }
            const indices = [];
            for (let q = 0; q < faceDefs.length; q += 1) {
                const o = q * 4;
                indices.push(o, o + 1, o + 2, o, o + 2, o + 3);
            }

            const vsSrc = `
                attribute vec3 aPosition;
                attribute vec3 aNormal;
                uniform mat4 uProj;
                uniform mat4 uModel;
                varying vec3 vNormal;
                void main() {
                    vNormal = mat3(uModel) * aNormal;
                    gl_Position = uProj * uModel * vec4(aPosition, 1.0);
                }`;
            const fsSrc = `
                precision mediump float;
                varying vec3 vNormal;
                void main() {
                    vec3 n = normalize(vNormal);
                    vec3 light = normalize(vec3(0.47, 0.78, 0.31));
                    float diff = max(dot(n, light), 0.0);
                    vec3 base = vec3(0.267, 0.667, 1.0); // 0x44aaff
                    gl_FragColor = vec4(base * (0.4 + 0.9 * diff), 1.0);
                }`;

            const compile = (type, src) => {
                const sh = gl.createShader(type);
                gl.shaderSource(sh, src);
                gl.compileShader(sh);
                if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
                    throw new Error(gl.getShaderInfoLog(sh) || 'shader compile failed');
                }
                return sh;
            };

            const prog = gl.createProgram();
            gl.attachShader(prog, compile(gl.VERTEX_SHADER, vsSrc));
            gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fsSrc));
            gl.linkProgram(prog);
            if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
                throw new Error(gl.getProgramInfoLog(prog) || 'link failed');
            }
            gl.useProgram(prog);

            // Buffers.
            const posBuf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(positions), gl.STATIC_DRAW);
            const norBuf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, norBuf);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(normals), gl.STATIC_DRAW);
            const idxBuf = gl.createBuffer();
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
            gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);

            const aPos = gl.getAttribLocation(prog, 'aPosition');
            const aNor = gl.getAttribLocation(prog, 'aNormal');
            const uProj = gl.getUniformLocation(prog, 'uProj');
            const uModel = gl.getUniformLocation(prog, 'uModel');

            gl.enableVertexAttribArray(aPos);
            gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
            gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, 0, 0);
            gl.enableVertexAttribArray(aNor);
            gl.bindBuffer(gl.ARRAY_BUFFER, norBuf);
            gl.vertexAttribPointer(aNor, 3, gl.FLOAT, false, 0, 0);
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);

            gl.enable(gl.DEPTH_TEST);

            // Projection (column-major).
            const proj = (() => {
                const f = 1 / Math.tan((45 * Math.PI / 180) / 2);
                const nf = 1 / (0.1 - 100);
                const m = new Float32Array(16);
                m[0] = f / (width / height);
                m[5] = f;
                m[10] = (100 + 0.1) * nf;
                m[11] = -1;
                m[14] = 2 * 100 * 0.1 * nf;
                return m;
            })();

            let rotX = 0;
            let rotY = 0;
            const model = () => {
                const cx = Math.cos(rotX), sx = Math.sin(rotX);
                const cy = Math.cos(rotY), sy = Math.sin(rotY);
                const m = new Float32Array(16);
                m[0] = cy;  m[1] = 0;    m[2] = -sy;  m[3] = 0;
                m[4] = sy * sx; m[5] = cx; m[6] = cy * sx; m[7] = 0;
                m[8] = sy * cx; m[9] = -sx; m[10] = cy * cx; m[11] = 0;
                m[12] = 0;    m[13] = 0;   m[14] = 0;   m[15] = 1;
                return m;
            };

            gl.clearColor(0x20 / 255, 0x20 / 255, 0x20 / 255, 1);

            // FPS tracking (same counter as the old demo).
            const fpsEl = document.getElementById('fpsValue');
            let frames = 0;
            let lastFpsTime = performance.now();

            const animate = (time) => {
                rotX += 0.01;
                rotY += 0.013;

                gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
                gl.uniformMatrix4fv(uProj, false, proj);
                gl.uniformMatrix4fv(uModel, false, model());
                gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0);

                frames += 1;
                const delta = time - lastFpsTime;
                if (delta >= 1000) {
                    const fps = (frames * 1000) / delta;
                    if (fpsEl) fpsEl.textContent = fps.toFixed(0);
                    frames = 0;
                    lastFpsTime = time;
                }

                requestAnimationFrame(animate);
            };

            requestAnimationFrame(animate);
        } catch {
            // Any WebGL/setup failure → skip the demo, never break the page.
        }
    },

    // ------------------------------------------------------------------
    // Live timeline initialisation – returns Chart instance
    // ------------------------------------------------------------------
    initializeTimeline() {
        const ctx = document.getElementById('timelineChart');
        if (!ctx) return null;

        return new Chart(ctx, {
            type: 'line',
            data: {
                labels: [],
                datasets: [
                    {
                        label: 'LCP (ms)',
                        data: [],
                        borderColor: cssVarAlpha('--c-accent-good', 0.9),
                        backgroundColor: cssVarAlpha('--c-accent-good', 0.2),
                        tension: 0.3,
                        yAxisID: 'y',
                        fill: true,
                    },
                    {
                        label: 'FCP (ms)',
                        data: [],
                        borderColor: cssVarAlpha('--c-series-1', 0.9),
                        backgroundColor: cssVarAlpha('--c-series-1', 0.2),
                        tension: 0.3,
                        yAxisID: 'y',
                        fill: false,
                    },
                    {
                        label: 'TTFB (ms)',
                        data: [],
                        borderColor: cssVarAlpha('--c-accent-info', 0.9),
                        backgroundColor: cssVarAlpha('--c-accent-info', 0.2),
                        tension: 0.2,
                        yAxisID: 'y2',
                        borderDash: [5, 5],
                    },
                    {
                        label: 'DNS (ms)',
                        data: [],
                        borderColor: cssVarAlpha('--taskman-green', 0.8),
                        backgroundColor: cssVarAlpha('--taskman-green', 0.1),
                        tension: 0.1,
                        yAxisID: 'y2',
                        borderWidth: 1,
                    },
                    {
                        label: 'Connect (ms)',
                        data: [],
                        borderColor: '#FF6B35',
                        backgroundColor: '#FF6B3520',
                        tension: 0.2,
                        yAxisID: 'y2',
                        borderWidth: 1,
                    },
                    {
                        label: 'DOM Ready (ms)',
                        data: [],
                        borderColor: '#9B59B6',
                        backgroundColor: '#9B59B620',
                        tension: 0.3,
                        yAxisID: 'y',
                        borderDash: [3, 3],
                    },
                    {
                        label: 'Load Complete (ms)',
                        data: [],
                        borderColor: '#E67E22',
                        backgroundColor: '#E67E2220',
                        tension: 0.3,
                        yAxisID: 'y',
                        borderDash: [10, 2],
                    },
                    {
                        label: 'JS Errors',
                        data: [],
                        type: 'bar',
                        backgroundColor: cssVarAlpha('--c-series-2', 0.8),
                        yAxisID: 'y1',
                        barThickness: 'flex',
                    },
                ],
            },
            options: {
                responsive: true,
                interaction: {
                    mode: 'index',
                    intersect: false,
                },
                scales: {
                    y: {
                        position: 'left',
                        title: { display: true, text: 'Core Web Vitals (ms)', color: cssVar('--win98-text') },
                        grid: { color: cssVar('--c-grid') },
                        ticks: { color: cssVar('--win98-text') },
                    },
                    y1: {
                        position: 'right',
                        title: { display: true, text: 'Errors', color: cssVar('--win98-text') },
                        grid: { drawOnChartArea: false },
                        min: 0,
                        ticks: { color: cssVar('--win98-text'), stepSize: 1 },
                    },
                    y2: {
                        position: 'right',
                        title: { display: true, text: 'Network Timing (ms)', color: cssVar('--win98-text') },
                        grid: { drawOnChartArea: false },
                        ticks: { color: cssVar('--win98-text') },
                        offset: true,
                    },
                    x: {
                        ticks: { color: cssVar('--win98-text') },
                        grid: { color: cssVar('--c-grid') },
                    },
                },
                plugins: {
                    legend: {
                        labels: { color: cssVar('--win98-text'), usePointStyle: true },
                        position: 'top',
                    },
                    tooltip: {
                        backgroundColor: cssVar('--win98-face'),
                        titleColor: cssVar('--win98-text'),
                        bodyColor: cssVar('--win98-text'),
                        borderColor: cssVar('--win98-shadow'),
                        borderWidth: 1,
                    },
                },
            },
        });
    },

    // ------------------------------------------------------------------
    // (ui object continues below – GPU benchmark helpers belong to collectors)
};

// Data submission
async function submitData(data) {
    try {
        const response = await fetch(CONFIG.ENDPOINT, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(data)
        });
        const result = await response.json();
        console.log(result.message);
    } catch (error) {
        console.error("Error sending data:", error);
    }
}



// Main collection function
async function collectInitialData() {
    try {
        const errors = collectors.setupErrorTracking();

        const data = {
            visitor_id: getVisitorId(),
            session_id: getSessionId(),
            pageview_id: window.__collectorPageviewId,
            timestamp: new Date().toISOString(),
            browser: collectors.getBrowserInfo(),
            performance: collectors.getPerformanceData(),
            network: {
                ...collectors.getNetworkInfo(),
                rttStats: collectors.getLiveRttStats(),
            },
            errors
        };

        emitEvent("pageview", {
            client_timestamp: data.timestamp,
            payload: {
                userAgent: data.browser.userAgent,
                language: data.browser.language,
                platform: data.browser.platform,
                screenResolution: data.browser.screenResolution,
                hardwareConcurrency: data.browser.hardwareConcurrency,
                deviceMemory: data.browser.deviceMemory,
            },
        });

        // Capture Core Web Vitals before rendering UI; they resolve quickly
        data.performance.webVitals = await collectors.getWebVitals();

        // Render UI sections (each guarded so a failure in one does not block others)
        const safeCall = (fn) => {
            try {
                fn();
            } catch (err) {
                console.error('Render error:', err);
            }
        };

        [
            ui.displaySystemStatus,
            ui.displayBrowserInfo,
            ui.displayPerformanceChart,
            ui.displayWebVitals,
            ui.displayWaterfallChart,
            ui.displayDebugInfo,
        ].forEach((fn) => safeCall(() => fn(data)));


        // Expose globally for live update helpers
        window.__currentDebugData = data;

        // Collect deferred data after a short delay
        setTimeout(() => collectDeferredData(data), 100);

    } catch (err) {
        console.error('collectInitialData failed', err);
    }
}

async function collectDeferredData(data) {
    try {
        // Add fingerprinting data
        data.fingerprints = {
            canvas: collectors.getCanvasFingerprint(),
            fonts: collectors.getFontFingerprint(),
            webgl: collectors.getWebGLInfo()
        };

        emitEvent("fingerprint_ready", {
            payload: { fingerprints: data.fingerprints },
        });

        // Add battery data
        data.battery = await collectors.getBatteryInfo();

        // GPU micro-benchmarks (kick off async, update UI when done)
        data.benchmarks = { baselineFps: { available: false }, gpuTimer: { available: false } };
        ui.displayGpuBenchmarks(data); // show immediate placeholder

        // Kick benchmarks in parallel but don't block main UI
        Promise.all([
            collectors.runBaselineFps(),
            collectors.runGpuTimerQuery(),
        ]).then(([fpsRes, gpuTimerRes]) => {
            data.benchmarks.baselineFps = fpsRes;
            data.benchmarks.gpuTimer = gpuTimerRes;
            data.benchmarks.textureSupport = collectors.getTextureCompressionSupport();
            ui.displayGpuBenchmarks(data);
        });

        // Active network measurement (does 2 HTTP calls; non-blocking for UX)
        try {
            data.network.measured = await collectors.measureNetworkPerformance();
        } catch {
            // best-effort – ignore failures
        }

        emitEvent("performance_snapshot", {
            payload: {
                performance: data.performance,
                network: data.network,
                battery: data.battery,
                benchmarks: data.benchmarks,
            },
        });

        // Update UI with the new data
        const safeCall = (fn) => {
            try {
                fn();
            } catch (err) {
                console.error('Render error:', err);
            }
        };

        [
            ui.displayFingerprints,
            ui.displayDebugInfo,
        ].forEach((fn) => safeCall(() => fn(data)));

        // Submit the final data
        setTimeout(() => submitData(data), CONFIG.COLLECTION_DELAY);

    } catch (err) {
        console.error('collectDeferredData failed', err);
    }
}

// Initialize
window.onload = () => {
    collectInitialData();
    initializeLiveUpdates();
    const gpuDemoCard = document.getElementById('gpuDemoCard');
    const observer = new IntersectionObserver((entries) => {
        if (entries[0].isIntersecting) {
            ui.startGpuDemo?.();
            observer.disconnect();
        }
    });
    observer.observe(gpuDemoCard);

    // ------------------------------------------------------------------
    // Neon RTT sparkline ------------------------------------------------
    // ------------------------------------------------------------------

    const sparkCtx = document.getElementById('rttSpark')?.getContext('2d');
    let rttChart = null;

    // Helper to read CSS var and optionally add alpha for rgba.
    const css = (v, alpha=null) => {
        let c = getComputedStyle(document.documentElement).getPropertyValue(v).trim();
        if (!c) return c;
        if (alpha == null) return c;
        // Convert #rrggbb → rgba(r,g,b,alpha)
        if (c.startsWith('#')) {
            const hex = c.slice(1);
            const bigint = parseInt(hex.length === 3 ? hex.split('').map(s=>s+s).join('') : hex, 16);
            const r = (bigint >> 16) & 255;
            const g = (bigint >> 8) & 255;
            const b = bigint & 255;
            return `rgba(${r},${g},${b},${alpha})`;
        }
        // assume already css color; return with alpha not handled
        return c;
    };

    if (sparkCtx) {
        // Visible history buffer count – keep equal at all times so the line
        // scrolls smoothly without the initial "compression" effect where
        // points are re-laid out wider until the array reaches capacity.
        const CAP = 120; // 60 s @2 Hz

        rttChart = new Chart(sparkCtx, {
            type: 'line',
            data: {
                labels: [],
                datasets: [
                    {
                        label: 'Latency',
                        data: [],
                        borderColor: css('--taskman-green'),
                        backgroundColor: 'transparent',
                        borderWidth: 2,
                        pointRadius: 0,
                        tension: 0.3,
                        fill: false,
                    },
                    {
                        label: 'Upper',
                        data: [],
                        borderColor: 'rgba(0,0,0,0)',
                        pointRadius: 0,
                        fill: false,
                    },
                    {
                        label: 'Lower',
                        data: [],
                        borderColor: 'rgba(0,0,0,0)',
                        pointRadius: 0,
                        fill: { target: 1 }, // fill area to the upper dataset
                        backgroundColor: css('--taskman-grid', 0.15),
                    },
                ],
            },
            options: {
                responsive: true,
                // maintainAspectRatio left as default (true) to avoid the
                // canvas blowing up in height on some layouts.
                animation: false,
                plugins: { legend: { display: false } },
                elements: { line: { tension: 0.3 } },
                scales: {
                    x: { display: false },
                    y: {
                        display: false,
                        min: 0,
                        max: 100,
                    },
                },
            },
        });

        // Prefill labels & datasets with nulls so we start at full capacity.
        const { labels, datasets } = rttChart.data;
        for (let i = 0; i < CAP; i += 1) {
            labels.push('');
            datasets.forEach((d) => d.data.push(null));
        }
    }

    // ------------------------------------------------------------------
    // Adaptive sampling interval – start fast (5x speed) to fill chart quickly,
    // then slow down to normal speed for steady state
    // ------------------------------------------------------------------

    const NORMAL_INTERVAL_MS = 500;  // Normal speed: 2 samples/sec
    const FAST_INTERVAL_MS = 100;    // Fast speed: 10 samples/sec (5x faster)
    const CHART_CAPACITY = 120;      // Must match CAP above
    
    let currentInterval = FAST_INTERVAL_MS;
    let sampleCount = 0;
    let intervalId;

    function updateRTTChart() {
        if (!rttChart) return;
        const el = document.getElementById('pingBars');
        if (!el || typeof el.getLastSample !== 'function') return;
        const sample = el.getLastSample();
        if (!Number.isFinite(sample) || sample <= 0) return;

        // Jitter uses current stddev from ring stats; fallback 0.
        const stats = el.getStats ? el.getStats() : {};
        const jitter = Number.isFinite(stats.stddev) ? stats.stddev : 0;

        const upper = sample + jitter;
        const lower = Math.max(0, sample - jitter);

        // Skip first 5 samples entirely - don't add them to chart
        const SKIP_FIRST_SAMPLES = 5;
        if (sampleCount < SKIP_FIRST_SAMPLES) {
            sampleCount++;
            return; // Skip this sample completely
        }

        const tsLabel = new Date().toLocaleTimeString();
        const { labels, datasets } = rttChart.data;

        labels.push(tsLabel);
        datasets[0].data.push(sample);   // latency line
        datasets[1].data.push(upper);    // upper bound
        datasets[2].data.push(lower);    // lower bound

        // Maintain a constant CAP-sized buffer (prefilled on start) so the
        // X-spacing never changes – this avoids the visual "compression"
        // while the chart is still warming up.
        const maxPoints = 120; // must match CAP above
        if (labels.length > maxPoints) {
            labels.shift();
            datasets.forEach((d) => d.data.shift());
        }

        // Dynamic y-axis based on upper/lower values.
        // ------------------------------------------------------------------
        // Dynamic axis scaling – ignore the very first handful of samples so
        // an initial spike does not flatten subsequent values, *and* only
        // scale based on a sliding window of the most recent samples.  This
        // prevents a single early outlier from dominating the chart for a
        // full two-minute history.
        // ------------------------------------------------------------------

        const SAMPLES_PER_SEC = 1000 / currentInterval;

        const WARMUP_SAMPLES = Math.round(5 * SAMPLES_PER_SEC);   // ignore first 5 s
        const WINDOW_SIZE    = Math.round(30 * SAMPLES_PER_SEC);  // 30 s window

        // Build a view onto the actual latency data for scaling (first 5 samples already excluded from chart)
        const total = labels.length;
        const startIdx = Math.max(WARMUP_SAMPLES, total - WINDOW_SIZE);

        // Scale based on actual latency values (dataset[0]), not jitter bands
        const windowLatency = datasets[0].data.slice(startIdx);
        
        // Fallback to all available latency data if not enough for windowing
        const safeVals = windowLatency.length ? windowLatency : datasets[0].data;

        let maxVal = 100;
        let minVal = 0;

        // Use dynamic scaling based on available data
        if (safeVals.length) {
            maxVal = Math.max(...safeVals);
            minVal = Math.min(...safeVals);
        }

        const padding = 5; // ms top/bottom padding
        rttChart.options.scales.y.min = Math.max(0, Math.floor(minVal - padding));
        rttChart.options.scales.y.max = Math.ceil(maxVal + padding);

        rttChart.update('none');
        
        // Track sample count and switch to normal speed when chart is full
        sampleCount++;
        if (sampleCount >= CHART_CAPACITY && currentInterval === FAST_INTERVAL_MS) {
            clearInterval(intervalId);
            currentInterval = NORMAL_INTERVAL_MS;
            intervalId = setInterval(updateRTTChart, currentInterval);
            console.log('RTT chart filled - switching to normal speed');
        }
    }

    // Start with fast interval to fill chart quickly
    intervalId = setInterval(updateRTTChart, currentInterval);

    // ------------------------------------------------------------------
    // Periodically refresh the Network chip with live RTT / jitter stats.
    // ------------------------------------------------------------------

    setInterval(() => {
        const el = document.getElementById('pingBars');
        const base = window.__currentDebugData;
        if (!base || !el || typeof el.getStats !== 'function') return;

        const stats = el.getStats();
        if (!stats.samples) return;

        base.network = {
            ...collectors.getNetworkInfo(),
            rttStats: {
                meanMs: Math.round(stats.mean),
                jitterMs: Math.round(stats.stddev),
                minMs: Math.round(stats.min),
                maxMs: Math.round(stats.max),
                samples: stats.samples,
            },
            measured: base.network?.measured,
        };

        ui.displaySystemStatus(base);
    }, 2000); // every 2 seconds
};

// ------------------------------------------------------------------
// Socket.IO live updates
// ------------------------------------------------------------------

function initializeLiveUpdates() {
    // Ensure client library is present
    if (typeof io === 'undefined') return;

    // Reuse a single Socket.IO instance for the whole page so widgets can share it.
    const socket = window.sharedSocket || io(); // connects to same host/port automatically
    window.sharedSocket = socket;
    const timelineChart = ui.initializeTimeline();
    if (!timelineChart) return;

    socket.on('new_payload', payload => {
        if (!payload || !payload.timestamp) return;

        const baseTime = new Date(payload.timestamp);
        
        // Create waterfall by showing cumulative timing progression
        const waterfallData = [];
        let cumulative = 0;
        
        // Build waterfall sequence showing timing progression
        if (payload.dnsTime) {
            cumulative += payload.dnsTime;
            waterfallData.push({ time: 0.0, dns: cumulative, label: 'DNS' });
        }
        if (payload.connectTime) {
            cumulative += payload.connectTime;
            waterfallData.push({ time: 0.2, connect: cumulative, label: 'Connect' });
        }
        if (payload.ttfb) {
            waterfallData.push({ time: 0.4, ttfb: payload.ttfb, label: 'TTFB' });
        }
        if (payload.fcp) {
            waterfallData.push({ time: 0.6, fcp: payload.fcp, label: 'FCP' });
        }
        if (payload.lcp) {
            waterfallData.push({ time: 0.8, lcp: payload.lcp, label: 'LCP' });
        }
        if (payload.domReady) {
            waterfallData.push({ time: 1.0, domReady: payload.domReady, label: 'DOM Ready' });
        }
        if (payload.loadComplete) {
            waterfallData.push({ time: 1.2, loadComplete: payload.loadComplete, label: 'Load Complete' });
        }

        // Add each waterfall step to timeline
        waterfallData.forEach(step => {
            const offsetTime = new Date(baseTime.getTime() + (step.time * 1000));
            const label = offsetTime.toLocaleTimeString();
            
            timelineChart.data.labels.push(label);
            
            // Add data points for each metric
            timelineChart.data.datasets[0].data.push(step.lcp || null);           // LCP
            timelineChart.data.datasets[1].data.push(step.fcp || null);           // FCP  
            timelineChart.data.datasets[2].data.push(step.ttfb || null);          // TTFB
            timelineChart.data.datasets[3].data.push(step.dns || null);           // DNS
            timelineChart.data.datasets[4].data.push(step.connect || null);       // Connect
            timelineChart.data.datasets[5].data.push(step.domReady || null);      // DOM Ready
            timelineChart.data.datasets[6].data.push(step.loadComplete || null);  // Load Complete
            timelineChart.data.datasets[7].data.push(payload.errorCount ?? 0);    // JS Errors
        });

        // keep last 50 points to avoid memory bloat
        const maxPoints = 100;
        while (timelineChart.data.labels.length > maxPoints) {
            timelineChart.data.labels.shift();
            timelineChart.data.datasets.forEach(ds => ds.data.shift());
        }

        timelineChart.update('none');
    });
}
