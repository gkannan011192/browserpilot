// BrowserPilot Content Script — DOM Indexer & Autonomous Action Executor
(() => {
  'use strict';

  if (window.__browserpilotLoaded) return;
  window.__browserpilotLoaded = true;

  const ext = globalThis.browser ?? globalThis.chrome;

  const OVERLAY_HOST_ID = 'browserpilot-overlay-host';
  const LEGACY_OVERLAY_IDS = [
    'browserpilot-operating-frame',
    'browserpilot-operating-hud',
    'browserpilot-virtual-cursor',
    'browserpilot-highlight-overlay',
  ];

  const INTERACTIVE_SELECTOR = [
    'a[href]',
    'button',
    'input',
    'select',
    'textarea',
    'summary',
    '[role="button"]',
    '[role="link"]',
    '[role="tab"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="switch"]',
    '[role="menuitem"]',
    '[role="combobox"]',
    '[role="textbox"]',
    '[role="option"]',
    '[contenteditable]:not([contenteditable="false"])',
  ].join(',');

  const CAPTCHA_IFRAME_SELECTORS = [
    'iframe[src*="recaptcha" i]',
    'iframe[src*="hcaptcha.com" i]',
    'iframe[src*="challenges.cloudflare.com" i]',
    'iframe[src*="turnstile" i]',
    'iframe[src*="arkoselabs" i]',
    'iframe[src*="funcaptcha" i]',
    'iframe[src*="geetest" i]',
    'iframe[src*="datadome" i]',
    'iframe[src*="captcha-delivery.com" i]',
    'iframe[title*="recaptcha" i]',
    'iframe[title*="hcaptcha" i]',
    'iframe[title*="cloudflare" i][title*="challenge" i]',
    'iframe[title*="captcha" i]',
  ].join(',');

  const CAPTCHA_CONTAINER_SELECTORS = [
    '.g-recaptcha',
    '.h-captcha',
    '.cf-turnstile',
    'altcha-widget',
    '.geetest_holder',
    '.geetest_widget',
    '[data-sitekey]',
  ].join(',');

  const CAPTCHA_WIDGET_SELECTORS = CAPTCHA_IFRAME_SELECTORS + ',' + CAPTCHA_CONTAINER_SELECTORS;

  const CAPTCHA_PATTERN = /(re|h)?captcha|turnstile|arkose|funcaptcha|altcha|geetest|datadome/i;
  const CAPTCHA_TEXT_PATTERN =
    /(re|h)?captcha|turnstile|arkose|funcaptcha|altcha|geetest|datadome|\b(i am not a robot|i'm not a robot|verify you are human|human verification)\b/i;

  const CHALLENGE_TITLE_PATTERN =
    /^(just a moment\.\.\.|attention required!?|security check|verify you are human|human verification|are you a robot\??|bot verification)/i;
  const CHALLENGE_HEADING_PATTERN =
    /^(verify you are human|please verify you are a human|are you a robot\??|security check|human verification|complete the captcha|checking your browser|one more step|press\s*(?:&|and)\s*hold)/i;
  const CHALLENGE_BODY_STRONG_PATTERN =
    /\b(checking your browser before accessing|please complete the security check|verify you are human before continuing|sorry, you have been blocked)\b/i;
  const CHALLENGE_BODY_SHORT_PATTERN =
    /\b(verify you are human|please verify you are a human|complete the captcha|i am not a robot|i'm not a robot)\b/i;

  const VALID_SCROLL_DIRECTIONS = new Set(['up', 'down', 'top', 'bottom']);
  const VALID_WAIT_STATES = new Set(['visible', 'attached', 'hidden', 'detached']);
  const KEY_INFO_MAP = {
    Enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
    Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
    Esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
    Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
    Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
    Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
    Home: { key: 'Home', code: 'Home', keyCode: 36 },
    End: { key: 'End', code: 'End', keyCode: 35 },
    PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
    PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
    Space: { key: ' ', code: 'Space', keyCode: 32 },
    ' ': { key: ' ', code: 'Space', keyCode: 32 },
  };
  const MODIFIER_ALIASES = {
    ctrl: 'ctrl',
    control: 'ctrl',
    meta: 'meta',
    cmd: 'meta',
    command: 'meta',
    shift: 'shift',
    alt: 'alt',
    option: 'alt',
  };
  const NON_TEXT_INPUT_TYPES = new Set([
    'checkbox',
    'radio',
    'button',
    'submit',
    'reset',
    'image',
    'hidden',
  ]);

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MAX_EXTRACT_HIGHLIGHTS = 25;
  const READING_TOOLS = new Set([
    'get_page_context',
    'extract_data',
    'get_page_diagnostics',
    'wait_for_selector',
  ]);

  let overlayHost = null;
  let overlayShadow = null;
  let overlayRefs = null;
  let highlightTimer = null;
  let clickDipTimer = null;
  let clickRippleTimer = null;
  let typingTimer = null;
  let scanSweepTimer = null;
  let extractTimer = null;
  let scrollCueTimer = null;
  let framePulseTimer = null;
  let operatingActive = false;
  let currentOverlayMode = 'acting';
  let abortGeneration = 0;
  const abortListeners = new Set();

  const MAX_DIAGNOSTIC_ENTRIES = 25;
  const MAX_FAILED_RESOURCES = 25;
  const MAX_DIAGNOSTIC_URL_LEN = 400;
  const SENSITIVE_KEY_PART_RE =
    /(?:^|[_-])(?:token|key|api_key|apikey|secret|password|passwd|pwd|auth|authorization|jwt|session|cookie)(?:$|[_-])/i;
  const BEARER_OR_BASIC_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
  const JWT_VALUE_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
  const INLINE_SECRET_KV_RE =
    /\b((?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization|auth|jwt|session(?:[_-]?id)?|cookie)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,&;]+)/gi;
  const INLINE_URL_RE = /https?:\/\/[^\s"'<>]+/gi;

  let diagnosticsCaptureActive = false;
  let diagnosticsBuffer = [];
  let diagnosticsDroppedCount = 0;
  let diagnosticsResourceCursor = 0;

  function isSensitiveParamName(name) {
    const raw = String(name || '').trim();
    if (!raw) return false;
    if (SENSITIVE_KEY_PART_RE.test(raw)) return true;
    const lower = raw.toLowerCase();
    return (
      lower === 'apikey' ||
      lower === 'accesstoken' ||
      lower === 'refreshtoken' ||
      lower === 'idtoken' ||
      lower === 'sessionid' ||
      lower === 'clientsecret' ||
      lower.endsWith('token') ||
      lower.endsWith('secret') ||
      lower.endsWith('password') ||
      lower.endsWith('apikey')
    );
  }

  function redactQueryFragment(fragment) {
    if (!fragment) return fragment;
    return fragment.replace(/([?&#]|^)([^=&#]+)=([^&#]*)/g, (match, sep, key) => {
      let decodedKey = key;
      try {
        decodedKey = decodeURIComponent(key);
      } catch {
        // Use raw key if malformed percent-encoding
      }
      if (isSensitiveParamName(decodedKey)) {
        return sep + key + '=[REDACTED]';
      }
      return match;
    });
  }

  function sanitizeDiagnosticsUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    const trimmed = rawUrl.trim();
    if (!trimmed) return '';

    let sanitized = trimmed;
    if (typeof URL === 'function') {
      try {
        const base = window.location?.href || 'http://localhost/';
        const parsed = new URL(trimmed, base);
        if (parsed.username || parsed.password) {
          parsed.username = '';
          parsed.password = '';
        }
        const pairs = [];
        for (const [k, v] of parsed.searchParams.entries()) {
          if (isSensitiveParamName(k)) {
            pairs.push(encodeURIComponent(k) + '=[REDACTED]');
          } else {
            pairs.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
          }
        }
        const query = pairs.length ? '?' + pairs.join('&') : '';
        const hash = parsed.hash ? redactQueryFragment(parsed.hash) : '';
        sanitized = parsed.origin + parsed.pathname + query + hash;
      } catch {
        sanitized = redactQueryFragment(trimmed.replace(/(\/\/)[^/@\s]+@/g, '$1'));
      }
    } else {
      sanitized = redactQueryFragment(trimmed.replace(/(\/\/)[^/@\s]+@/g, '$1'));
    }

    return sanitized.length > MAX_DIAGNOSTIC_URL_LEN
      ? sanitized.slice(0, MAX_DIAGNOSTIC_URL_LEN) + '...'
      : sanitized;
  }

  function sanitizeDiagnosticsText(rawText, maxLen = 300) {
    if (rawText === undefined || rawText === null) return '';
    let text = String(rawText).replace(/\s+/g, ' ').trim();
    if (!text) return '';
    text = text.replace(INLINE_URL_RE, (u) => sanitizeDiagnosticsUrl(u));
    text = text.replace(BEARER_OR_BASIC_RE, '$1 [REDACTED]');
    text = text.replace(JWT_VALUE_RE, '[REDACTED_JWT]');
    text = text.replace(INLINE_SECRET_KV_RE, '$1[REDACTED]');
    return text.length > maxLen ? text.slice(0, maxLen) + '...' : text;
  }

  function pushDiagnosticEntry(entry) {
    if (diagnosticsBuffer.length >= MAX_DIAGNOSTIC_ENTRIES) {
      diagnosticsBuffer.shift();
      diagnosticsDroppedCount += 1;
    }
    diagnosticsBuffer.push(entry);
  }

  function onDiagnosticsError(event) {
    if (!diagnosticsCaptureActive || !event) return;
    try {
      const target = event.target;
      if (target && target !== window && target.nodeType === 1) {
        if (isIgnoredNode(target)) return;
        const tag = (target.tagName || 'resource').toLowerCase();
        const rawUrl =
          target.currentSrc ||
          (typeof target.getAttribute === 'function'
            ? target.getAttribute('src') || target.getAttribute('href')
            : '') ||
          target.src ||
          target.href ||
          '';
        pushDiagnosticEntry({
          kind: 'resource_error',
          tag,
          url: sanitizeDiagnosticsUrl(rawUrl),
          message: 'Failed to load <' + tag + '> resource',
          timestamp: Date.now(),
        });
        return;
      }

      const rawMsg = event.message || event.error?.message || 'Uncaught runtime error';
      pushDiagnosticEntry({
        kind: 'runtime_error',
        message: sanitizeDiagnosticsText(rawMsg, 300),
        source: sanitizeDiagnosticsUrl(event.filename || ''),
        line: typeof event.lineno === 'number' && event.lineno > 0 ? event.lineno : null,
        column: typeof event.colno === 'number' && event.colno > 0 ? event.colno : null,
        timestamp: Date.now(),
      });
    } catch {
      // Never break host page error handling
    }
  }

  function onDiagnosticsUnhandledRejection(event) {
    if (!diagnosticsCaptureActive || !event) return;
    try {
      const reason = event.reason;
      let reasonText = '';
      if (reason && typeof reason === 'object' && typeof reason.message === 'string') {
        reasonText = (reason.name ? reason.name + ': ' : '') + reason.message;
      } else if (typeof reason === 'string') {
        reasonText = reason;
      } else if (reason !== undefined && reason !== null) {
        reasonText = String(reason);
      }
      pushDiagnosticEntry({
        kind: 'unhandled_rejection',
        message: sanitizeDiagnosticsText(reasonText || 'Unhandled promise rejection', 300),
        timestamp: Date.now(),
      });
    } catch {
      // Never break host page rejection handling
    }
  }

  function resetDiagnosticsBuffer() {
    diagnosticsBuffer = [];
    diagnosticsDroppedCount = 0;
    diagnosticsResourceCursor = 0;
  }

  function setDiagnosticsCapture(enabled, reset = false) {
    const nextEnabled = Boolean(enabled);
    if (reset) {
      resetDiagnosticsBuffer();
    }
    if (nextEnabled === diagnosticsCaptureActive) return;

    if (nextEnabled) {
      diagnosticsCaptureActive = true;
      if (typeof window.addEventListener === 'function') {
        window.addEventListener('error', onDiagnosticsError, true);
        window.addEventListener('unhandledrejection', onDiagnosticsUnhandledRejection);
      }
    } else {
      diagnosticsCaptureActive = false;
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('error', onDiagnosticsError, true);
        window.removeEventListener('unhandledrejection', onDiagnosticsUnhandledRejection);
      }
    }
  }

  function collectFailedResources() {
    if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') {
      return { supported: false, statusSupported: false, entries: [], totalEntries: 0 };
    }
    let allEntries;
    try {
      allEntries = performance.getEntriesByType('resource');
    } catch {
      return { supported: false, statusSupported: false, entries: [], totalEntries: 0 };
    }
    if (!Array.isArray(allEntries)) {
      return { supported: false, statusSupported: false, entries: [], totalEntries: 0 };
    }

    if (diagnosticsResourceCursor > allEntries.length) {
      diagnosticsResourceCursor = 0;
    }

    let statusSupported = false;
    const failed = [];
    for (let i = diagnosticsResourceCursor; i < allEntries.length; i++) {
      const entry = allEntries[i];
      if (!entry || typeof entry !== 'object') continue;
      if (typeof entry.responseStatus === 'number') {
        statusSupported = true;
        if (entry.responseStatus >= 400) {
          failed.push({
            url: sanitizeDiagnosticsUrl(entry.name || ''),
            initiatorType: String(entry.initiatorType || ''),
            status: entry.responseStatus,
            durationMs:
              typeof entry.duration === 'number' && Number.isFinite(entry.duration)
                ? Math.round(entry.duration)
                : null,
          });
        }
      }
    }

    const bounded =
      failed.length > MAX_FAILED_RESOURCES ? failed.slice(-MAX_FAILED_RESOURCES) : failed;
    return {
      supported: true,
      statusSupported,
      entries: bounded,
      totalEntries: allEntries.length,
    };
  }

  function sanitizeMainWorldEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const ts = typeof raw.timestamp === 'number' && Number.isFinite(raw.timestamp) ? raw.timestamp : Date.now();
    if (raw.kind === 'resource_error') {
      const tag = String(raw.tag || 'resource').toLowerCase();
      return {
        kind: 'resource_error',
        tag,
        url: sanitizeDiagnosticsUrl(raw.url || ''),
        message: sanitizeDiagnosticsText(raw.message || 'Failed to load <' + tag + '> resource', 300),
        timestamp: ts,
      };
    }
    if (raw.kind === 'unhandled_rejection') {
      return {
        kind: 'unhandled_rejection',
        message: sanitizeDiagnosticsText(raw.message || 'Unhandled promise rejection', 300),
        timestamp: ts,
      };
    }
    return {
      kind: 'runtime_error',
      message: sanitizeDiagnosticsText(raw.message || 'Uncaught runtime error', 300),
      source: sanitizeDiagnosticsUrl(raw.source || ''),
      line: typeof raw.line === 'number' && raw.line > 0 ? raw.line : null,
      column: typeof raw.column === 'number' && raw.column > 0 ? raw.column : null,
      timestamp: ts,
    };
  }

  function mergeDiagnosticEntries(isolatedEntries, mainEntries, isolatedDropped, mainDropped) {
    const combined = [];
    for (let i = 0; i < mainEntries.length; i++) {
      const clean = sanitizeMainWorldEntry(mainEntries[i]);
      if (clean) combined.push(clean);
    }
    for (let i = 0; i < isolatedEntries.length; i++) {
      const entry = isolatedEntries[i];
      if (!entry) continue;
      // Avoid duplicate resource_error entries observed in both MAIN and ISOLATED worlds
      const isDup = combined.some(
        (existing) =>
          existing.kind === entry.kind &&
          existing.message === entry.message &&
          (existing.url || existing.source || '') === (entry.url || entry.source || '') &&
          Math.abs((existing.timestamp || 0) - (entry.timestamp || 0)) <= 500
      );
      if (!isDup) combined.push(entry);
    }
    combined.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    const overflow = Math.max(0, combined.length - MAX_DIAGNOSTIC_ENTRIES);
    const bounded = overflow > 0 ? combined.slice(-MAX_DIAGNOSTIC_ENTRIES) : combined;
    return {
      entries: bounded,
      droppedCount: (isolatedDropped || 0) + (mainDropped || 0) + overflow,
    };
  }

  function capturePageDiagnostics(clear = false, mainWorldDiagnostics = null) {
    if (!diagnosticsCaptureActive) {
      setDiagnosticsCapture(true, false);
    }

    const isolatedErrors = diagnosticsBuffer.slice();
    const isolatedDropped = diagnosticsDroppedCount;
    const mainEntries = Array.isArray(mainWorldDiagnostics?.entries)
      ? mainWorldDiagnostics.entries
      : [];
    const mainDropped =
      typeof mainWorldDiagnostics?.droppedCount === 'number' ? mainWorldDiagnostics.droppedCount : 0;

    const merged = mergeDiagnosticEntries(
      isolatedErrors,
      mainEntries,
      isolatedDropped,
      mainDropped
    );
    const resources = collectFailedResources();

    if (clear) {
      diagnosticsBuffer = [];
      diagnosticsDroppedCount = 0;
      diagnosticsResourceCursor = resources.totalEntries;
    }

    return {
      ok: true,
      url: sanitizeDiagnosticsUrl(window.location?.href || ''),
      captureActive: diagnosticsCaptureActive || Boolean(mainWorldDiagnostics?.active),
      cleared: Boolean(clear),
      errorCount: merged.entries.length,
      droppedErrorCount: merged.droppedCount,
      errors: merged.entries,
      failedResourceCount: resources.entries.length,
      failedResources: resources.entries,
      resourceStatusSupported: resources.statusSupported,
    };
  }

  function triggerAbort() {
    abortGeneration += 1;
    for (const cb of Array.from(abortListeners)) {
      try {
        cb();
      } catch {
        // Ignore listener cleanup errors
      }
    }
    abortListeners.clear();
  }

  function sleepAbortable(ms, expectedGen) {
    if (abortGeneration !== expectedGen) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        abortListeners.delete(onAbort);
        resolve(false);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        abortListeners.delete(onAbort);
        resolve(abortGeneration === expectedGen);
      }, ms);
      abortListeners.add(onAbort);
    });
  }

  function cleanText(raw, maxLen = 120) {
    if (!raw) return '';
    const collapsed = String(raw).replace(/\s+/g, ' ').trim();
    return collapsed.length > maxLen ? collapsed.slice(0, maxLen) + '...' : collapsed;
  }

  function getParentAcrossShadow(node) {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
    if (root && typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot) {
      return root.host || null;
    }
    return null;
  }

  function isIgnoredNode(el) {
    let cur = el;
    while (cur) {
      if (cur.nodeType === 1) {
        if (cur.id === OVERLAY_HOST_ID) return true;
        if (cur.getAttribute('data-browserpilot-ignore') === 'true') return true;
      }
      cur = getParentAcrossShadow(cur);
    }
    return false;
  }

  function closestAcrossShadow(el, selector) {
    let cur = el;
    while (cur) {
      if (cur.nodeType === 1) {
        if (typeof cur.closest === 'function') {
          try {
            const match = cur.closest(selector);
            if (match) return match;
          } catch {
            return null;
          }
        }
        const root = typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
        if (root && typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot) {
          cur = root.host || null;
          continue;
        }
        return null;
      }
      cur = getParentAcrossShadow(cur);
    }
    return null;
  }

  function collectRoots(root, roots = [], visited = new Set()) {
    if (!root || visited.has(root)) return roots;
    visited.add(root);
    roots.push(root);

    if (
      root.shadowRoot &&
      root.id !== OVERLAY_HOST_ID &&
      root.getAttribute?.('data-browserpilot-ignore') !== 'true'
    ) {
      collectRoots(root.shadowRoot, roots, visited);
    }

    if (typeof root.querySelectorAll !== 'function') return roots;
    const all = root.querySelectorAll('*');
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      if (el.id === OVERLAY_HOST_ID || el.getAttribute('data-browserpilot-ignore') === 'true') {
        continue;
      }
      if (el.shadowRoot) {
        collectRoots(el.shadowRoot, roots, visited);
      }
    }
    return roots;
  }

  function queryAllDeep(selector, root = document) {
    const results = [];
    const seen = new Set();
    const roots = collectRoots(root);
    for (let rIdx = 0; rIdx < roots.length; rIdx++) {
      const r = roots[rIdx];
      let matches;
      try {
        matches = r.querySelectorAll(selector);
      } catch (err) {
        if (r === root) throw err;
        continue;
      }
      for (let i = 0; i < matches.length; i++) {
        const node = matches[i];
        if (!seen.has(node)) {
          seen.add(node);
          results.push(node);
        }
      }
    }
    return results;
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;

    const view = el.ownerDocument?.defaultView || window;
    if (typeof el.checkVisibility === 'function') {
      try {
        if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
          return false;
        }
      } catch {
        // Fall through to computed-style checks
      }
    }

    const style = view.getComputedStyle(el);
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.visibility === 'collapse' ||
      parseFloat(style.opacity) === 0
    ) {
      return false;
    }

    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;

    // Exclude visually hidden / screen-reader-only nodes (1px clip, inset(50%), etc.)
    const clip = style.clip || '';
    const clipPath = style.clipPath || '';
    if (clip === 'rect(0px, 0px, 0px, 0px)' || /inset\(\s*(50|100)%/i.test(clipPath)) {
      return false;
    }
    if (
      rect.width <= 1 &&
      rect.height <= 1 &&
      (style.overflow === 'hidden' ||
        style.overflowX === 'hidden' ||
        style.overflowY === 'hidden' ||
        clip === 'rect(1px, 1px, 1px, 1px)')
    ) {
      return false;
    }

    // Fallback ancestor visibility/opacity walk when checkVisibility is unavailable
    if (typeof el.checkVisibility !== 'function') {
      let cur = getParentAcrossShadow(el);
      while (cur && cur.nodeType === 1) {
        const cs = view.getComputedStyle(cur);
        if (cs.display === 'none' || parseFloat(cs.opacity) === 0) {
          return false;
        }
        cur = getParentAcrossShadow(cur);
      }
    }

    return true;
  }

  function purgeStaleOverlays() {
    for (const id of [OVERLAY_HOST_ID, ...LEGACY_OVERLAY_IDS]) {
      const stale = document.getElementById(id);
      if (stale) stale.remove();
    }
  }

  purgeStaleOverlays();

  function clearOverlayTimers() {
    if (highlightTimer) {
      clearTimeout(highlightTimer);
      highlightTimer = null;
    }
    if (clickDipTimer) {
      clearTimeout(clickDipTimer);
      clickDipTimer = null;
    }
    if (clickRippleTimer) {
      clearTimeout(clickRippleTimer);
      clickRippleTimer = null;
    }
    if (typingTimer) {
      clearTimeout(typingTimer);
      typingTimer = null;
    }
    if (scanSweepTimer) {
      clearTimeout(scanSweepTimer);
      scanSweepTimer = null;
    }
    if (extractTimer) {
      clearTimeout(extractTimer);
      extractTimer = null;
    }
    if (scrollCueTimer) {
      clearTimeout(scrollCueTimer);
      scrollCueTimer = null;
    }
    if (framePulseTimer) {
      clearTimeout(framePulseTimer);
      framePulseTimer = null;
    }
  }

  function normalizeOverlayMode(mode) {
    const raw = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
    if (raw === 'reading') return 'reading';
    if (raw === 'hitl' || raw === 'paused') return 'hitl';
    return 'acting';
  }

  function getOverlayModeForTool(toolName) {
    return READING_TOOLS.has(toolName) ? 'reading' : 'acting';
  }

  function createOverlayEl(tag, id) {
    const el = document.createElement(tag);
    if (id) el.id = id;
    el.setAttribute('data-browserpilot-ignore', 'true');
    return el;
  }

  function createOverlaySvgEl(tag, id) {
    const el =
      typeof document.createElementNS === 'function'
        ? document.createElementNS(SVG_NS, tag)
        : document.createElement(tag);
    if (id) el.id = id;
    el.setAttribute('data-browserpilot-ignore', 'true');
    return el;
  }

  function removeAttrSafe(el, name) {
    if (!el) return;
    if (typeof el.removeAttribute === 'function') {
      el.removeAttribute(name);
    } else if (typeof el.setAttribute === 'function') {
      el.setAttribute(name, '');
    }
  }

  function clearNodeChildren(node) {
    if (!node) return;
    if (typeof node.replaceChildren === 'function') {
      node.replaceChildren();
    } else {
      node.textContent = '';
      if (Array.isArray(node.children)) {
        node.children.length = 0;
      }
    }
  }

  function ensureOverlayHost() {
    if (overlayHost && overlayHost.isConnected && overlayShadow && overlayRefs) {
      return overlayRefs;
    }

    purgeStaleOverlays();

    const mountTarget = document.documentElement || document.body;
    if (!mountTarget) return null;

    overlayHost = document.createElement('div');
    overlayHost.id = OVERLAY_HOST_ID;
    overlayHost.setAttribute('data-browserpilot-ignore', 'true');
    overlayHost.style.cssText =
      'all:initial !important;position:fixed !important;inset:0 !important;' +
      'width:100vw !important;height:100vh !important;pointer-events:none !important;' +
      'z-index:2147483647 !important;display:block !important;';

    overlayShadow = overlayHost.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    styleEl.setAttribute('data-browserpilot-ignore', 'true');
    styleEl.textContent = `
      :host {
        all: initial !important;
        position: fixed !important;
        inset: 0 !important;
        pointer-events: none !important;
        z-index: 2147483647 !important;
      }
      * {
        box-sizing: border-box;
      }
      #overlay {
        position: fixed;
        inset: 0;
        pointer-events: none;
        z-index: 1;
        --bp-accent: #2563EB;
        --bp-accent-rgb: 37, 99, 235;
      }
      #overlay[data-mode="reading"] {
        --bp-accent: #0D9488;
        --bp-accent-rgb: 13, 148, 136;
      }
      #overlay[data-mode="hitl"],
      #overlay[data-mode="paused"] {
        --bp-accent: #D97706;
        --bp-accent-rgb: 217, 119, 6;
      }
      #frame {
        position: fixed;
        inset: 0;
        pointer-events: none;
        z-index: 1;
        box-shadow: inset 0 0 0 3px rgba(var(--bp-accent-rgb), 0.88), inset 0 0 24px rgba(var(--bp-accent-rgb), 0.18);
        transition: box-shadow 220ms ease;
      }
      #frame[data-activating="true"] {
        animation: bp-frame-activate 520ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      #frame[data-scanning="true"] {
        animation: bp-frame-scan 620ms ease;
      }
      #scan-sweep {
        position: fixed;
        left: 0;
        right: 0;
        top: 0;
        height: 96px;
        display: none;
        pointer-events: none;
        z-index: 2;
        background: linear-gradient(
          180deg,
          rgba(13, 148, 136, 0) 0%,
          rgba(13, 148, 136, 0.16) 55%,
          rgba(13, 148, 136, 0.45) 94%,
          rgba(13, 148, 136, 0) 100%
        );
        transform: translateY(-100%);
      }
      #scan-sweep[data-active="true"] {
        display: block;
        animation: bp-scan-sweep 600ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
      }
      #extract-layer {
        position: fixed;
        inset: 0;
        pointer-events: none;
        z-index: 2;
      }
      .extract-box {
        position: fixed;
        pointer-events: none;
        border-radius: 4px;
        border: 1.5px solid rgba(13, 148, 136, 0.78);
        background-color: rgba(13, 148, 136, 0.14);
        animation: bp-extract-fade 750ms ease forwards;
      }
      #extract-badge {
        position: fixed;
        display: none;
        pointer-events: none;
        z-index: 4;
        background-color: #0D9488;
        color: #FFFFFF;
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 11px;
        font-weight: 600;
        line-height: 1.2;
        padding: 4px 10px;
        border-radius: 9999px;
        border: 1.5px solid rgba(255, 255, 255, 0.9);
        box-shadow: 0 4px 14px rgba(15, 23, 42, 0.24);
        white-space: nowrap;
      }
      #extract-badge[data-active="true"] {
        display: inline-flex;
        align-items: center;
        animation: bp-badge-pop 750ms ease forwards;
      }
      #highlight {
        position: fixed;
        display: none;
        border: 2px solid var(--bp-accent);
        border-radius: 6px;
        background-color: rgba(var(--bp-accent-rgb), 0.08);
        pointer-events: none;
        z-index: 3;
        transition: opacity 150ms ease, border-color 180ms ease;
      }
      #highlight[data-typing="true"] {
        box-shadow: 0 0 0 3px rgba(var(--bp-accent-rgb), 0.26), 0 0 14px rgba(var(--bp-accent-rgb), 0.24);
        animation: bp-typing-glow 900ms ease-in-out infinite;
      }
      #highlight-tag {
        position: absolute;
        top: -22px;
        left: 0;
        background-color: var(--bp-accent);
        color: #FFFFFF;
        font-size: 11px;
        font-family: system-ui, -apple-system, sans-serif;
        font-weight: 600;
        line-height: 1.2;
        padding: 2px 6px;
        border-radius: 4px;
        white-space: nowrap;
        pointer-events: none;
      }
      #click-ripple {
        position: fixed;
        top: 0;
        left: 0;
        width: 36px;
        height: 36px;
        border-radius: 9999px;
        border: 2px solid var(--bp-accent);
        background-color: rgba(var(--bp-accent-rgb), 0.16);
        display: none;
        pointer-events: none;
        z-index: 3;
        transform: translate(-50%, -50%) scale(0.25);
        opacity: 0;
      }
      #click-ripple[data-active="true"] {
        display: block;
        animation: bp-click-ripple 480ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
      }
      #cursor {
        position: fixed;
        top: 0;
        left: 0;
        display: none;
        z-index: 4;
        pointer-events: none;
        will-change: transform;
        transition: transform 280ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      #cursor-arrow {
        display: block;
        width: 22px;
        height: 22px;
        margin-left: -2px;
        margin-top: -2px;
        transform-origin: 2px 2px;
        filter: drop-shadow(0 2px 6px rgba(15, 23, 42, 0.35));
        pointer-events: none;
      }
      #cursor-arrow-path {
        fill: var(--bp-accent);
      }
      #cursor[data-clicking="true"] #cursor-arrow {
        animation: bp-cursor-dip 240ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      #cursor-caption {
        position: absolute;
        top: 16px;
        left: 14px;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        background-color: var(--bp-accent);
        color: #FFFFFF;
        font-size: 11px;
        font-family: system-ui, -apple-system, sans-serif;
        font-weight: 600;
        line-height: 1.2;
        padding: 3px 9px;
        border-radius: 9999px;
        border: 1.5px solid rgba(255, 255, 255, 0.92);
        box-shadow: 0 4px 12px rgba(15, 23, 42, 0.25);
        white-space: nowrap;
        pointer-events: none;
      }
      #cursor-caption[data-align="left"] {
        left: auto;
        right: 10px;
      }
      #cursor-caption[data-valign="top"] {
        top: auto;
        bottom: 10px;
      }
      #cursor-typing-dots {
        display: none;
        letter-spacing: 1px;
        font-weight: 700;
        pointer-events: none;
      }
      #cursor[data-typing="true"] #cursor-typing-dots {
        display: inline-block;
        animation: bp-typing-dots 700ms ease-in-out infinite;
      }
      #scroll-cue {
        position: fixed;
        left: 50%;
        top: 50%;
        transform: translate(-50%, -50%);
        display: none;
        pointer-events: none;
        z-index: 4;
        background-color: rgba(15, 23, 42, 0.9);
        color: #F8FAFC;
        border: 1px solid rgba(var(--bp-accent-rgb), 0.72);
        border-radius: 9999px;
        padding: 7px 14px;
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 12px;
        font-weight: 600;
        line-height: 1.2;
        box-shadow: 0 8px 24px rgba(15, 23, 42, 0.28);
        white-space: nowrap;
      }
      #scroll-cue[data-active="true"] {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        animation: bp-scroll-down 680ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
      }
      #scroll-cue[data-active="true"][data-direction="up"],
      #scroll-cue[data-active="true"][data-direction="top"] {
        animation-name: bp-scroll-up;
      }
      #hud {
        position: fixed;
        bottom: 16px;
        left: 50%;
        transform: translateX(-50%);
        z-index: 5;
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 8px 14px;
        background-color: rgba(15, 23, 42, 0.95);
        color: #F8FAFC;
        border: 1px solid rgba(var(--bp-accent-rgb), 0.6);
        border-radius: 9999px;
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 12px;
        line-height: 1.3;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
        pointer-events: auto;
        transition: border-color 220ms ease;
      }
      #hud-dot {
        width: 8px;
        height: 8px;
        border-radius: 9999px;
        flex-shrink: 0;
        background-color: var(--bp-accent);
        box-shadow: 0 0 0 0 rgba(var(--bp-accent-rgb), 0.65);
        animation: bp-hud-pulse 1.6s ease-out infinite;
        pointer-events: none;
      }
      #hud-text {
        font-weight: 600;
        color: #F8FAFC;
      }
      #stop-btn {
        appearance: none;
        background-color: #DC2626;
        color: #FFFFFF;
        border: none;
        border-radius: 9999px;
        padding: 4px 11px;
        font-family: inherit;
        font-size: 11px;
        font-weight: 600;
        line-height: 1.2;
        cursor: pointer;
      }
      #stop-btn:hover {
        background-color: #B91C1C;
      }
      @keyframes bp-frame-activate {
        0% {
          box-shadow: inset 0 0 0 5px rgba(var(--bp-accent-rgb), 1), inset 0 0 42px rgba(var(--bp-accent-rgb), 0.36);
        }
        100% {
          box-shadow: inset 0 0 0 3px rgba(var(--bp-accent-rgb), 0.88), inset 0 0 24px rgba(var(--bp-accent-rgb), 0.18);
        }
      }
      @keyframes bp-frame-scan {
        0% {
          box-shadow: inset 0 0 0 3px rgba(13, 148, 136, 0.85), inset 0 0 24px rgba(13, 148, 136, 0.18);
        }
        50% {
          box-shadow: inset 0 0 0 4px rgba(13, 148, 136, 1), inset 0 0 36px rgba(13, 148, 136, 0.32);
        }
        100% {
          box-shadow: inset 0 0 0 3px rgba(13, 148, 136, 0.88), inset 0 0 24px rgba(13, 148, 136, 0.18);
        }
      }
      @keyframes bp-scan-sweep {
        0% {
          transform: translateY(-96px);
          opacity: 0.95;
        }
        85% {
          opacity: 0.85;
        }
        100% {
          transform: translateY(100vh);
          opacity: 0;
        }
      }
      @keyframes bp-extract-fade {
        0% {
          opacity: 0;
        }
        18% {
          opacity: 1;
        }
        75% {
          opacity: 1;
        }
        100% {
          opacity: 0;
        }
      }
      @keyframes bp-badge-pop {
        0% {
          opacity: 0;
          transform: translateY(4px) scale(0.94);
        }
        18% {
          opacity: 1;
          transform: translateY(0) scale(1);
        }
        80% {
          opacity: 1;
          transform: translateY(0) scale(1);
        }
        100% {
          opacity: 0;
          transform: translateY(-4px) scale(0.98);
        }
      }
      @keyframes bp-cursor-dip {
        0% {
          transform: scale(1);
        }
        40% {
          transform: scale(0.86);
        }
        100% {
          transform: scale(1);
        }
      }
      @keyframes bp-click-ripple {
        0% {
          transform: translate(-50%, -50%) scale(0.25);
          opacity: 0.88;
        }
        100% {
          transform: translate(-50%, -50%) scale(1.85);
          opacity: 0;
        }
      }
      @keyframes bp-typing-glow {
        0%, 100% {
          box-shadow: 0 0 0 2px rgba(var(--bp-accent-rgb), 0.2), 0 0 10px rgba(var(--bp-accent-rgb), 0.16);
        }
        50% {
          box-shadow: 0 0 0 4px rgba(var(--bp-accent-rgb), 0.34), 0 0 18px rgba(var(--bp-accent-rgb), 0.32);
        }
      }
      @keyframes bp-typing-dots {
        0%, 100% {
          opacity: 0.35;
        }
        50% {
          opacity: 1;
        }
      }
      @keyframes bp-scroll-down {
        0% {
          opacity: 0;
          transform: translate(-50%, -62%);
        }
        20% {
          opacity: 1;
          transform: translate(-50%, -50%);
        }
        80% {
          opacity: 1;
          transform: translate(-50%, -44%);
        }
        100% {
          opacity: 0;
          transform: translate(-50%, -36%);
        }
      }
      @keyframes bp-scroll-up {
        0% {
          opacity: 0;
          transform: translate(-50%, -38%);
        }
        20% {
          opacity: 1;
          transform: translate(-50%, -50%);
        }
        80% {
          opacity: 1;
          transform: translate(-50%, -56%);
        }
        100% {
          opacity: 0;
          transform: translate(-50%, -64%);
        }
      }
      @keyframes bp-hud-pulse {
        0% {
          box-shadow: 0 0 0 0 rgba(var(--bp-accent-rgb), 0.65);
        }
        70% {
          box-shadow: 0 0 0 6px rgba(var(--bp-accent-rgb), 0);
        }
        100% {
          box-shadow: 0 0 0 0 rgba(var(--bp-accent-rgb), 0);
        }
      }
      @media (prefers-reduced-motion: reduce) {
        #frame,
        #scan-sweep,
        .extract-box,
        #extract-badge,
        #highlight,
        #click-ripple,
        #cursor,
        #cursor-arrow,
        #cursor-typing-dots,
        #scroll-cue,
        #hud,
        #hud-dot {
          animation: none !important;
          transition: none !important;
        }
        #scan-sweep[data-active="true"] {
          transform: translateY(0);
          opacity: 0.3;
        }
        #click-ripple[data-active="true"] {
          transform: translate(-50%, -50%) scale(1);
          opacity: 0.7;
        }
      }
    `;

    const overlay = createOverlayEl('div', 'overlay');
    overlay.setAttribute('data-mode', currentOverlayMode);

    const frame = createOverlayEl('div', 'frame');
    frame.setAttribute('data-mode', currentOverlayMode);

    const scanSweep = createOverlayEl('div', 'scan-sweep');
    const extractLayer = createOverlayEl('div', 'extract-layer');
    const extractBadge = createOverlayEl('div', 'extract-badge');

    const highlight = createOverlayEl('div', 'highlight');
    const highlightTag = createOverlayEl('div', 'highlight-tag');
    highlightTag.setAttribute('data-placement', 'above');
    highlight.appendChild(highlightTag);

    const clickRipple = createOverlayEl('div', 'click-ripple');

    const cursor = createOverlayEl('div', 'cursor');
    const cursorArrow = createOverlaySvgEl('svg', 'cursor-arrow');
    cursorArrow.setAttribute('width', '22');
    cursorArrow.setAttribute('height', '22');
    cursorArrow.setAttribute('viewBox', '0 0 24 24');
    cursorArrow.setAttribute('aria-hidden', 'true');

    const cursorArrowPath = createOverlaySvgEl('path', 'cursor-arrow-path');
    cursorArrowPath.setAttribute('d', 'M2 2L19 10.5L11.8 12.6L8.8 20L2 2Z');
    cursorArrowPath.setAttribute('fill', '#2563EB');
    cursorArrowPath.setAttribute('stroke', '#FFFFFF');
    cursorArrowPath.setAttribute('stroke-width', '1.8');
    cursorArrowPath.setAttribute('stroke-linejoin', 'round');
    cursorArrow.appendChild(cursorArrowPath);

    const cursorCaption = createOverlayEl('div', 'cursor-caption');
    cursorCaption.setAttribute('data-align', 'right');
    cursorCaption.setAttribute('data-valign', 'bottom');

    const cursorCaptionText = createOverlayEl('span', 'cursor-caption-text');
    const cursorTypingDots = createOverlayEl('span', 'cursor-typing-dots');
    cursorTypingDots.setAttribute('aria-hidden', 'true');
    cursorTypingDots.textContent = '•••';

    cursorCaption.appendChild(cursorCaptionText);
    cursorCaption.appendChild(cursorTypingDots);

    cursor.appendChild(cursorArrow);
    cursor.appendChild(cursorCaption);

    const scrollCue = createOverlayEl('div', 'scroll-cue');

    const hud = createOverlayEl('div', 'hud');
    hud.setAttribute('data-mode', currentOverlayMode);

    const hudDot = createOverlayEl('span', 'hud-dot');
    hudDot.setAttribute('aria-hidden', 'true');

    const hudText = createOverlayEl('span', 'hud-text');

    const stopBtn = createOverlayEl('button', 'stop-btn');
    stopBtn.type = 'button';
    stopBtn.textContent = 'Stop';
    stopBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setOperatingOverlay(false, '');
      try {
        const res = ext.runtime.sendMessage({ type: 'BROWSERPILOT_USER_ABORT' });
        if (res && typeof res.catch === 'function') {
          res.catch(() => {});
        }
      } catch {
        // Extension context may have been invalidated after reload
      }
    });

    hud.appendChild(hudDot);
    hud.appendChild(hudText);
    hud.appendChild(stopBtn);

    overlay.appendChild(frame);
    overlay.appendChild(scanSweep);
    overlay.appendChild(extractLayer);
    overlay.appendChild(extractBadge);
    overlay.appendChild(highlight);
    overlay.appendChild(clickRipple);
    overlay.appendChild(cursor);
    overlay.appendChild(scrollCue);
    overlay.appendChild(hud);

    overlayShadow.appendChild(styleEl);
    overlayShadow.appendChild(overlay);

    mountTarget.appendChild(overlayHost);

    overlayRefs = {
      overlay,
      frame,
      scanSweep,
      extractLayer,
      extractBadge,
      hud,
      hudDot,
      hudText,
      cursor,
      cursorArrow,
      cursorArrowPath,
      cursorCaption,
      cursorCaptionText,
      cursorTypingDots,
      clickRipple,
      scrollCue,
      highlight,
      highlightTag,
    };
    return overlayRefs;
  }

  function setOverlayMode(mode) {
    currentOverlayMode = normalizeOverlayMode(mode);
    if (!overlayRefs) return;
    if (overlayRefs.overlay) overlayRefs.overlay.setAttribute('data-mode', currentOverlayMode);
    if (overlayRefs.frame) overlayRefs.frame.setAttribute('data-mode', currentOverlayMode);
    if (overlayRefs.hud) overlayRefs.hud.setAttribute('data-mode', currentOverlayMode);
  }

  function triggerFramePulse(attrName, durationMs) {
    if (!operatingActive || !overlayRefs || !overlayRefs.frame) return;
    const frame = overlayRefs.frame;
    if (framePulseTimer) {
      clearTimeout(framePulseTimer);
      framePulseTimer = null;
    }
    removeAttrSafe(frame, 'data-activating');
    removeAttrSafe(frame, 'data-scanning');
    void frame.offsetWidth;
    frame.setAttribute(attrName, 'true');
    framePulseTimer = setTimeout(() => {
      if (overlayRefs && overlayRefs.frame) {
        removeAttrSafe(overlayRefs.frame, attrName);
      }
      framePulseTimer = null;
    }, durationMs);
  }

  function setOperatingOverlay(active, actionText, mode) {
    if (!active) {
      operatingActive = false;
      currentOverlayMode = 'acting';
      clearOverlayTimers();
      triggerAbort();
      setDiagnosticsCapture(false, true);
      if (overlayHost) {
        overlayHost.remove();
        overlayHost = null;
      }
      overlayShadow = null;
      overlayRefs = null;
      purgeStaleOverlays();
      return;
    }

    const wasActive = operatingActive;
    operatingActive = true;
    if (typeof mode === 'string' && mode.trim()) {
      currentOverlayMode = normalizeOverlayMode(mode);
    }
    const refs = ensureOverlayHost();
    if (refs) {
      setOverlayMode(currentOverlayMode);
      if (refs.hudText) {
        refs.hudText.textContent =
          'BrowserPilot is operating on this tab' + (actionText ? ' · ' + actionText : '');
      }
      if (!wasActive) {
        triggerFramePulse('data-activating', 520);
      }
    }
  }

  function moveVirtualCursor(el, label, options = {}) {
    if (!operatingActive || !overlayRefs) return;
    const rect = el.getBoundingClientRect();
    const vw = typeof window.innerWidth === 'number' && window.innerWidth > 0 ? window.innerWidth : 1280;
    const vh = typeof window.innerHeight === 'number' && window.innerHeight > 0 ? window.innerHeight : 800;

    const rawX = Math.round(rect.left + rect.width * 0.5);
    const rawY = Math.round(rect.top + rect.height * 0.5);
    const x = Math.min(Math.max(rawX, 4), Math.max(4, vw - 4));
    const y = Math.min(Math.max(rawY, 4), Math.max(4, vh - 4));

    const { cursor, cursorCaption, cursorCaptionText, clickRipple } = overlayRefs;
    cursor.style.display = 'block';
    cursor.style.transform = 'translate3d(' + x + 'px, ' + y + 'px, 0)';
    cursorCaptionText.textContent = label;
    cursorCaption.setAttribute('data-align', x > vw - 160 ? 'left' : 'right');
    cursorCaption.setAttribute('data-valign', y > vh - 60 ? 'top' : 'bottom');

    if (typingTimer) {
      clearTimeout(typingTimer);
      typingTimer = null;
    }
    if (options.typing) {
      cursor.setAttribute('data-typing', 'true');
      typingTimer = setTimeout(() => {
        if (overlayRefs) {
          removeAttrSafe(overlayRefs.cursor, 'data-typing');
          removeAttrSafe(overlayRefs.highlight, 'data-typing');
        }
        typingTimer = null;
      }, 1100);
    } else {
      removeAttrSafe(cursor, 'data-typing');
    }

    if (options.clicking) {
      if (clickDipTimer) {
        clearTimeout(clickDipTimer);
        clickDipTimer = null;
      }
      removeAttrSafe(cursor, 'data-clicking');
      void cursor.offsetWidth;
      cursor.setAttribute('data-clicking', 'true');
      clickDipTimer = setTimeout(() => {
        if (overlayRefs && overlayRefs.cursor) {
          removeAttrSafe(overlayRefs.cursor, 'data-clicking');
        }
        clickDipTimer = null;
      }, 260);

      if (clickRipple) {
        if (clickRippleTimer) {
          clearTimeout(clickRippleTimer);
          clickRippleTimer = null;
        }
        clickRipple.style.left = x + 'px';
        clickRipple.style.top = y + 'px';
        removeAttrSafe(clickRipple, 'data-active');
        void clickRipple.offsetWidth;
        clickRipple.setAttribute('data-active', 'true');
        clickRippleTimer = setTimeout(() => {
          if (overlayRefs && overlayRefs.clickRipple) {
            removeAttrSafe(overlayRefs.clickRipple, 'data-active');
          }
          clickRippleTimer = null;
        }, 480);
      }
    }
  }

  function showHighlight(el, label, options = {}) {
    if (!operatingActive || !overlayRefs) return;
    if (highlightTimer) {
      clearTimeout(highlightTimer);
      highlightTimer = null;
    }

    moveVirtualCursor(el, label, options);

    const rect = el.getBoundingClientRect();
    const vh = typeof window.innerHeight === 'number' && window.innerHeight > 0 ? window.innerHeight : 800;
    const top = rect.top - 3;
    const left = rect.left - 3;
    const width = Math.max(rect.width + 6, 4);
    const height = Math.max(rect.height + 6, 4);

    const { highlight, highlightTag } = overlayRefs;
    highlight.style.top = top + 'px';
    highlight.style.left = left + 'px';
    highlight.style.width = width + 'px';
    highlight.style.height = height + 'px';
    highlight.style.display = 'block';

    if (options.typing) {
      highlight.setAttribute('data-typing', 'true');
    } else {
      removeAttrSafe(highlight, 'data-typing');
    }

    // Auto-flip highlight tag below the element when rect.top < 28 so it never clips off-screen
    let tagTop;
    let placement;
    if (rect.top >= 28) {
      tagTop = -22;
      placement = 'above';
    } else if (top + height + 24 <= vh && top + height + 2 >= 4) {
      tagTop = height + 2;
      placement = 'below';
    } else {
      tagTop = Math.max(4 - top, 2);
      placement = 'below';
    }
    const tagLeft = Math.max(0, 4 - left);

    highlightTag.style.top = Math.round(tagTop) + 'px';
    highlightTag.style.left = Math.round(tagLeft) + 'px';
    highlightTag.setAttribute('data-placement', placement);
    highlightTag.textContent = label;

    highlightTimer = setTimeout(() => {
      if (overlayRefs && overlayRefs.highlight) {
        overlayRefs.highlight.style.display = 'none';
        removeAttrSafe(overlayRefs.highlight, 'data-typing');
      }
      highlightTimer = null;
    }, 1400);
  }

  function showScanSweep() {
    if (!operatingActive || !overlayRefs) return;
    setOverlayMode('reading');
    triggerFramePulse('data-scanning', 620);

    const { scanSweep } = overlayRefs;
    if (!scanSweep) return;
    if (scanSweepTimer) {
      clearTimeout(scanSweepTimer);
      scanSweepTimer = null;
    }
    removeAttrSafe(scanSweep, 'data-active');
    void scanSweep.offsetWidth;
    scanSweep.setAttribute('data-active', 'true');
    scanSweepTimer = setTimeout(() => {
      if (overlayRefs && overlayRefs.scanSweep) {
        removeAttrSafe(overlayRefs.scanSweep, 'data-active');
      }
      scanSweepTimer = null;
    }, 600);
  }

  function showExtractionFeedback(matchedNodes, count) {
    if (!operatingActive || !overlayRefs) return;
    setOverlayMode('reading');

    const { extractLayer, extractBadge } = overlayRefs;
    if (!extractLayer || !extractBadge) return;

    if (extractTimer) {
      clearTimeout(extractTimer);
      extractTimer = null;
    }

    clearNodeChildren(extractLayer);

    const vw = typeof window.innerWidth === 'number' && window.innerWidth > 0 ? window.innerWidth : 1280;
    const vh = typeof window.innerHeight === 'number' && window.innerHeight > 0 ? window.innerHeight : 800;

    let rendered = 0;
    let firstRect = null;
    if (Array.isArray(matchedNodes)) {
      for (let i = 0; i < matchedNodes.length && rendered < MAX_EXTRACT_HIGHLIGHTS; i++) {
        const node = matchedNodes[i];
        if (!node || typeof node.getBoundingClientRect !== 'function') continue;
        if (!isVisible(node)) continue;
        const r = node.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;

        const box = createOverlayEl('div');
        box.setAttribute('class', 'extract-box');
        box.style.top = Math.round(r.top - 2) + 'px';
        box.style.left = Math.round(r.left - 2) + 'px';
        box.style.width = Math.max(Math.round(r.width + 4), 4) + 'px';
        box.style.height = Math.max(Math.round(r.height + 4), 4) + 'px';
        extractLayer.appendChild(box);
        if (!firstRect) firstRect = r;
        rendered += 1;
      }
    }

    const itemCount = typeof count === 'number' ? count : 0;
    extractBadge.textContent =
      'Extracted ' + itemCount + (itemCount === 1 ? ' item' : ' items');

    if (firstRect) {
      const badgeTop = Math.min(Math.max(Math.round(firstRect.top - 28), 10), Math.max(10, vh - 40));
      const badgeLeft = Math.min(Math.max(Math.round(firstRect.left), 10), Math.max(10, vw - 160));
      extractBadge.style.top = badgeTop + 'px';
      extractBadge.style.left = badgeLeft + 'px';
      extractBadge.style.transform = '';
    } else {
      extractBadge.style.top = '16px';
      extractBadge.style.left = '50%';
      extractBadge.style.transform = 'translateX(-50%)';
    }

    removeAttrSafe(extractBadge, 'data-active');
    void extractBadge.offsetWidth;
    extractBadge.setAttribute('data-active', 'true');

    extractTimer = setTimeout(() => {
      if (overlayRefs) {
        clearNodeChildren(overlayRefs.extractLayer);
        removeAttrSafe(overlayRefs.extractBadge, 'data-active');
      }
      extractTimer = null;
    }, 750);
  }

  function showScrollCue(direction, targetLabel) {
    if (!operatingActive || !overlayRefs || !overlayRefs.scrollCue) return;
    setOverlayMode('acting');

    const { scrollCue } = overlayRefs;
    if (scrollCueTimer) {
      clearTimeout(scrollCueTimer);
      scrollCueTimer = null;
    }

    const labels = {
      down: '↓ Scrolling down',
      up: '↑ Scrolling up',
      top: '⤒ Scrolling to top',
      bottom: '⤓ Scrolling to bottom',
      element: '↕ Scrolling to ' + (targetLabel || 'element'),
    };
    const dir = labels[direction] ? direction : 'down';
    scrollCue.textContent = labels[dir];
    scrollCue.setAttribute('data-direction', dir);
    removeAttrSafe(scrollCue, 'data-active');
    void scrollCue.offsetWidth;
    scrollCue.setAttribute('data-active', 'true');

    scrollCueTimer = setTimeout(() => {
      if (overlayRefs && overlayRefs.scrollCue) {
        removeAttrSafe(overlayRefs.scrollCue, 'data-active');
      }
      scrollCueTimer = null;
    }, 700);
  }

  function isActiveCaptchaWidget(node) {
    if (!node || node.nodeType !== 1) return false;
    if (isIgnoredNode(node)) return false;
    if (closestAcrossShadow(node, '.grecaptcha-badge')) return false;
    if (closestAcrossShadow(node, '[data-size="invisible" i]')) return false;

    const tag = node.tagName.toLowerCase();
    if (tag === 'iframe') {
      const src = node.getAttribute('src') || '';
      if (/size=invisible/i.test(src)) return false;
      if (!isVisible(node)) return false;
      const rect = node.getBoundingClientRect();
      return rect.width >= 24 && rect.height >= 24;
    }

    if (!isVisible(node)) return false;
    const rect = node.getBoundingClientRect();
    if (rect.width < 24 || rect.height < 24) return false;

    const activeInnerSelector =
      CAPTCHA_IFRAME_SELECTORS + ',altcha-widget,.geetest_holder,.geetest_widget';

    // Ignore invisible-style buttons/inputs/forms/links unless they host an active visible challenge widget
    if (tag === 'button' || tag === 'input' || tag === 'form' || tag === 'a') {
      const inner = queryAllDeep(activeInnerSelector, node);
      return inner.some((w) => isActiveCaptchaWidget(w));
    }

    // Dedicated visible CAPTCHA widget containers (including closed-shadow hosts like .cf-turnstile)
    if (
      typeof node.matches === 'function' &&
      node.matches('.g-recaptcha,.h-captcha,.cf-turnstile,altcha-widget,.geetest_holder,.geetest_widget')
    ) {
      return true;
    }

    // Bare [data-sitekey] nodes only trigger if they contain an active visible widget
    if (node.hasAttribute('data-sitekey')) {
      const inner = queryAllDeep(activeInnerSelector, node);
      return inner.some((w) => isActiveCaptchaWidget(w));
    }

    return false;
  }

  function findActiveWidgetInDocument(doc, visitedDocs = new Set()) {
    if (!doc || visitedDocs.has(doc)) return false;
    visitedDocs.add(doc);

    const widgetNodes = queryAllDeep(CAPTCHA_WIDGET_SELECTORS, doc);
    for (let i = 0; i < widgetNodes.length; i++) {
      if (isActiveCaptchaWidget(widgetNodes[i])) {
        return true;
      }
    }

    // Inspect accessible same-origin iframes
    const iframes = queryAllDeep('iframe', doc);
    for (let i = 0; i < iframes.length; i++) {
      const frame = iframes[i];
      if (isIgnoredNode(frame) || !isVisible(frame)) continue;
      let childDoc = null;
      try {
        childDoc = frame.contentDocument;
      } catch {
        childDoc = null;
      }
      if (childDoc && findActiveWidgetInDocument(childDoc, visitedDocs)) {
        return true;
      }
    }

    return false;
  }

  function detectHumanVerification() {
    if (findActiveWidgetInDocument(document)) {
      return {
        detected: true,
        type: 'widget',
        reason: 'A CAPTCHA or human-verification widget is visible on this page.',
      };
    }

    const title = cleanText(document.title, 160);
    if (CHALLENGE_TITLE_PATTERN.test(title)) {
      return {
        detected: true,
        type: 'challenge_text',
        reason: 'Browser verification challenge page detected ("' + title + '").',
      };
    }

    const headings = queryAllDeep('h1, h2, [role="heading"]');
    for (let i = 0; i < headings.length; i++) {
      const h = headings[i];
      if (isIgnoredNode(h) || !isVisible(h)) continue;
      const headingText = cleanText(h.innerText || h.textContent, 160);
      if (headingText && CHALLENGE_HEADING_PATTERN.test(headingText)) {
        return {
          detected: true,
          type: 'challenge_text',
          reason: 'Human verification heading detected ("' + headingText + '").',
        };
      }
    }

    const bodyText = cleanText(document.body?.innerText || '', 2600);
    if (bodyText.length < 2500 && CHALLENGE_BODY_STRONG_PATTERN.test(bodyText)) {
      return {
        detected: true,
        type: 'challenge_text',
        reason: 'Human verification prompt detected on this page.',
      };
    }

    if (
      bodyText.length < 1500 &&
      !document.querySelector('article, pre, code') &&
      document.querySelectorAll('a[href]').length < 15 &&
      CHALLENGE_BODY_SHORT_PATTERN.test(bodyText)
    ) {
      return {
        detected: true,
        type: 'challenge_text',
        reason: 'Human verification prompt detected on this page.',
      };
    }

    return { detected: false };
  }

  function collectNodeSignals(node) {
    const parts = [];
    if (node.id) parts.push(node.id);
    const attrNames = ['name', 'class', 'aria-label', 'placeholder', 'src', 'title', 'alt'];
    for (let i = 0; i < attrNames.length; i++) {
      const val = node.getAttribute(attrNames[i]);
      if (val) parts.push(val);
    }
    if (node.attributes) {
      for (let i = 0; i < node.attributes.length; i++) {
        const attr = node.attributes[i];
        if (attr.name && attr.name.toLowerCase().startsWith('data-')) {
          parts.push(attr.name);
          if (attr.value) parts.push(attr.value);
        }
      }
    }
    return parts.join(' ');
  }

  function getAssociatedLabelText(el) {
    const texts = [];
    if (el.labels && el.labels.length > 0) {
      for (let i = 0; i < el.labels.length; i++) {
        const t = cleanText(el.labels[i].innerText || el.labels[i].textContent, 160);
        if (t) texts.push(t);
      }
    }
    const wrappingLabel = closestAcrossShadow(el, 'label');
    if (wrappingLabel) {
      const t = cleanText(wrappingLabel.innerText || wrappingLabel.textContent, 160);
      if (t) texts.push(t);
    }
    const root = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
    for (const refAttr of ['aria-labelledby', 'aria-describedby']) {
      const ids = (el.getAttribute(refAttr) || '').trim().split(/\s+/).filter(Boolean);
      for (let i = 0; i < ids.length; i++) {
        const refEl =
          typeof root.getElementById === 'function'
            ? root.getElementById(ids[i])
            : document.getElementById(ids[i]);
        if (refEl) {
          const t = cleanText(refEl.innerText || refEl.textContent, 160);
          if (t) texts.push(t);
        }
      }
    }
    return texts.join(' ');
  }

  function isCaptchaElement(el, args) {
    if (args?.selector && CAPTCHA_PATTERN.test(String(args.selector))) return true;
    if (!el || el.nodeType !== 1) return false;

    if (closestAcrossShadow(el, CAPTCHA_WIDGET_SELECTORS)) return true;

    // Block elements containing any CAPTCHA widget descendants (light or open shadow DOM)
    try {
      if (queryAllDeep(CAPTCHA_WIDGET_SELECTORS, el).length > 0) return true;
    } catch {
      // Ignore query errors on exotic nodes
    }

    if (CAPTCHA_PATTERN.test(collectNodeSignals(el))) return true;

    const ownText = cleanText(el.innerText || el.textContent, 200);
    if (ownText && CAPTCHA_TEXT_PATTERN.test(ownText)) return true;

    const labelText = getAssociatedLabelText(el);
    if (labelText && CAPTCHA_TEXT_PATTERN.test(labelText)) return true;

    // Check immediate ancestors (up to 3 levels, excluding page-wide landmarks)
    let ancestor = getParentAcrossShadow(el);
    let depth = 0;
    while (ancestor && ancestor.nodeType === 1 && depth < 3) {
      const aTag = ancestor.tagName.toLowerCase();
      if (aTag === 'body' || aTag === 'html' || aTag === 'main') break;
      if (CAPTCHA_PATTERN.test(collectNodeSignals(ancestor))) return true;
      ancestor = getParentAcrossShadow(ancestor);
      depth += 1;
    }

    return false;
  }

  function capturePageContext(includeText = true) {
    // Strip all stale data-browserpilot-id attributes (including across open shadow roots)
    const staleNodes = queryAllDeep('[data-browserpilot-id]');
    for (let i = 0; i < staleNodes.length; i++) {
      staleNodes[i].removeAttribute('data-browserpilot-id');
    }

    const verification = detectHumanVerification();
    const nodes = queryAllDeep(INTERACTIVE_SELECTOR);
    const elements = [];
    let counter = 1;

    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (isIgnoredNode(node)) continue;
      if (!isVisible(node)) continue;
      if (isCaptchaElement(node)) continue;

      const id = 'e' + counter++;
      node.setAttribute('data-browserpilot-id', id);
      const tag = node.tagName.toLowerCase();
      const item = {
        id,
        tag,
        text: cleanText(node.innerText || node.textContent),
      };

      const role = node.getAttribute('role');
      if (role) item.role = role;
      const ariaLabel = node.getAttribute('aria-label');
      if (ariaLabel) item.ariaLabel = cleanText(ariaLabel);
      const name = node.getAttribute('name');
      if (name) item.name = name;

      if (tag === 'input' || tag === 'textarea') {
        const inputType = (node.type || 'text').toLowerCase();
        item.type = inputType;
        if (node.placeholder) item.placeholder = cleanText(node.placeholder);
        if (inputType === 'checkbox' || inputType === 'radio') {
          item.checked = Boolean(node.checked);
        } else if (inputType === 'password') {
          item.value = node.value ? '[REDACTED]' : '';
        } else {
          item.value = cleanText(node.value, 160);
        }
        item.disabled = Boolean(node.disabled);
        if (node.readOnly) item.readOnly = true;
      } else if (tag === 'select') {
        item.value = cleanText(node.value, 120);
        item.disabled = Boolean(node.disabled);
        const allOptions = Array.from(node.options);
        item.optionCount = allOptions.length;
        item.options = allOptions.slice(0, 50).map((o) => ({
          value: cleanText(o.value, 100),
          text: cleanText(o.text, 100),
          ...(o.disabled ? { disabled: true } : {}),
        }));
      } else if (tag === 'a') {
        item.href = node.getAttribute('href');
      } else if (node.isContentEditable) {
        item.contentEditable = true;
      }

      elements.push(item);
      if (elements.length >= 120) break;
    }

    const textPreview = includeText
      ? cleanText(document.body?.innerText || '', 4500)
      : '';

    return {
      ok: true,
      url: window.location.href,
      title: document.title,
      scroll: {
        y: Math.round(window.scrollY),
        height: Math.round(document.documentElement.scrollHeight),
        viewportHeight: Math.round(window.innerHeight),
      },
      elementCount: elements.length,
      elements,
      ...(verification.detected
        ? {
            humanVerificationRequired: true,
            humanVerificationReason: verification.reason,
            humanVerificationType: verification.type,
          }
        : {}),
      ...(includeText ? { textPreview } : {}),
    };
  }

  function findEl(agentId, selector) {
    if (agentId) {
      const cleanId = String(agentId).replace(/^\[|\]$/g, '').trim();
      if (cleanId) {
        const escaped =
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(cleanId)
            : cleanId.replace(/["\\]/g, '\\$&');
        const matches = queryAllDeep('[data-browserpilot-id="' + escaped + '"]');
        for (let i = 0; i < matches.length; i++) {
          if (!isIgnoredNode(matches[i])) return matches[i];
        }
      }
    }
    if (selector) {
      try {
        const matches = queryAllDeep(String(selector));
        for (let i = 0; i < matches.length; i++) {
          if (!isIgnoredNode(matches[i])) return matches[i];
        }
      } catch {
        return null;
      }
    }
    return null;
  }

  function setNativeValue(el, value) {
    let proto = null;
    if (el instanceof HTMLInputElement) {
      proto = HTMLInputElement.prototype;
    } else if (el instanceof HTMLTextAreaElement) {
      proto = HTMLTextAreaElement.prototype;
    } else if (el instanceof HTMLSelectElement) {
      proto = HTMLSelectElement.prototype;
    } else {
      return false;
    }

    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }
    return true;
  }

  async function scrollIntoViewAndSettle(el, expectedGen) {
    const r = el.getBoundingClientRect();
    const inView =
      r.top >= 24 &&
      r.bottom <= window.innerHeight - 24 &&
      r.left >= 0 &&
      r.right <= window.innerWidth;
    if (inView) return abortGeneration === expectedGen;

    try {
      el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
    } catch {
      try {
        el.scrollIntoView({ block: 'center' });
      } catch {
        // Ignore if element cannot be scrolled
      }
    }

    let prevTop = el.getBoundingClientRect().top;
    let prevLeft = el.getBoundingClientRect().left;
    let stableCount = 0;
    const deadline = Date.now() + 300;
    while (Date.now() < deadline) {
      const ok = await sleepAbortable(32, expectedGen);
      if (!ok) return false;
      const cur = el.getBoundingClientRect();
      if (Math.abs(cur.top - prevTop) < 1 && Math.abs(cur.left - prevLeft) < 1) {
        stableCount += 1;
        if (stableCount >= 2) break;
      } else {
        stableCount = 0;
        prevTop = cur.top;
        prevLeft = cur.left;
      }
    }
    return abortGeneration === expectedGen;
  }

  function isScrollableContainer(el) {
    if (!el || el.nodeType !== 1 || isIgnoredNode(el)) return false;
    if (!isVisible(el)) return false;
    const style = window.getComputedStyle(el);
    const oy = style.overflowY;
    if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') return false;
    return el.scrollHeight > el.clientHeight + 2;
  }

  function findScrollableContainer(startEl) {
    if (startEl) {
      let cur = startEl;
      while (cur && cur.nodeType === 1 && cur !== document.documentElement && cur !== document.body) {
        if (isScrollableContainer(cur)) return cur;
        cur = getParentAcrossShadow(cur);
      }
      return null;
    }

    const docEl = document.scrollingElement || document.documentElement;
    if (docEl && docEl.scrollHeight > window.innerHeight + 2) {
      return null; // Prefer standard window scroll when document itself is scrollable
    }

    let best = null;
    let bestArea = 0;
    const candidates = queryAllDeep('main, [role="main"], section, div');
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      if (!isScrollableContainer(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 150 || rect.height < 150) continue;
      const area = rect.width * rect.height;
      if (area > bestArea) {
        bestArea = area;
        best = el;
      }
    }
    return best;
  }

  function dispatchClickSequence(el) {
    const rect = el.getBoundingClientRect();
    const clientX = Math.round(rect.left + rect.width * 0.5);
    const clientY = Math.round(rect.top + rect.height * 0.5);
    const mouseInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      button: 0,
      buttons: 1,
      clientX,
      clientY,
    };

    if (typeof PointerEvent === 'function') {
      el.dispatchEvent(new PointerEvent('pointerdown', { ...mouseInit, pointerId: 1, isPrimary: true }));
    }
    el.dispatchEvent(new MouseEvent('mousedown', mouseInit));

    if (typeof el.focus === 'function') {
      try {
        el.focus();
      } catch {
        // Ignore non-focusable elements
      }
    }

    if (typeof PointerEvent === 'function') {
      el.dispatchEvent(
        new PointerEvent('pointerup', { ...mouseInit, buttons: 0, pointerId: 1, isPrimary: true })
      );
    }
    el.dispatchEvent(new MouseEvent('mouseup', { ...mouseInit, buttons: 0 }));

    if (typeof el.click === 'function') {
      el.click();
    } else {
      el.dispatchEvent(new MouseEvent('click', { ...mouseInit, buttons: 0 }));
    }
  }

  function normalizeModifiers(rawModifiers) {
    const flags = { ctrlKey: false, metaKey: false, shiftKey: false, altKey: false };
    const active = new Set();
    if (rawModifiers === undefined || rawModifiers === null) {
      return { ok: true, flags, list: [] };
    }
    if (Array.isArray(rawModifiers)) {
      for (let i = 0; i < rawModifiers.length; i++) {
        const token = String(rawModifiers[i] || '').trim().toLowerCase();
        if (!token) continue;
        const canonical = MODIFIER_ALIASES[token];
        if (!canonical) {
          return {
            ok: false,
            error: 'Invalid modifier "' + rawModifiers[i] + '". Use ctrl, meta, shift, or alt.',
          };
        }
        active.add(canonical);
      }
    } else if (typeof rawModifiers === 'object') {
      for (const [k, v] of Object.entries(rawModifiers)) {
        if (!v) continue;
        const canonical = MODIFIER_ALIASES[String(k || '').trim().toLowerCase()];
        if (!canonical) {
          return {
            ok: false,
            error: 'Invalid modifier "' + k + '". Use ctrl, meta, shift, or alt.',
          };
        }
        active.add(canonical);
      }
    } else {
      return {
        ok: false,
        error: 'modifiers must be an array of strings (ctrl, meta, shift, alt).',
      };
    }

    flags.ctrlKey = active.has('ctrl');
    flags.metaKey = active.has('meta');
    flags.shiftKey = active.has('shift');
    flags.altKey = active.has('alt');
    return { ok: true, flags, list: Array.from(active) };
  }

  function buildKeyboardEventInit(rawKey, modFlags) {
    const trimmed = rawKey === ' ' ? ' ' : String(rawKey).trim();
    const mapped = KEY_INFO_MAP[trimmed];
    let key = mapped ? mapped.key : trimmed;
    let code = mapped ? mapped.code : trimmed;
    let keyCode = mapped ? mapped.keyCode : 0;

    if (!mapped && trimmed.length === 1) {
      if (/^[a-zA-Z]$/.test(trimmed)) {
        code = 'Key' + trimmed.toUpperCase();
        keyCode = trimmed.toUpperCase().charCodeAt(0);
      } else if (/^[0-9]$/.test(trimmed)) {
        code = 'Digit' + trimmed;
        keyCode = trimmed.charCodeAt(0);
      } else {
        keyCode = trimmed.charCodeAt(0);
      }
    }

    return {
      key,
      code,
      keyCode,
      which: keyCode,
      bubbles: true,
      cancelable: true,
      composed: true,
      ctrlKey: Boolean(modFlags.ctrlKey),
      metaKey: Boolean(modFlags.metaKey),
      shiftKey: Boolean(modFlags.shiftKey),
      altKey: Boolean(modFlags.altKey),
    };
  }

  function dispatchHoverSequence(el) {
    const rect = el.getBoundingClientRect();
    const clientX = Math.round(rect.left + rect.width * 0.5);
    const clientY = Math.round(rect.top + rect.height * 0.5);
    const baseInit = {
      composed: true,
      view: window,
      clientX,
      clientY,
      buttons: 0,
    };
    const bubbleInit = { ...baseInit, bubbles: true, cancelable: true };
    const nonBubbleInit = { ...baseInit, bubbles: false, cancelable: false };

    if (typeof PointerEvent === 'function') {
      const ptrMeta = { pointerId: 1, isPrimary: true, pointerType: 'mouse' };
      el.dispatchEvent(new PointerEvent('pointerover', { ...bubbleInit, ...ptrMeta }));
      el.dispatchEvent(new PointerEvent('pointerenter', { ...nonBubbleInit, ...ptrMeta }));
    }
    if (typeof MouseEvent === 'function') {
      el.dispatchEvent(new MouseEvent('mouseover', bubbleInit));
      el.dispatchEvent(new MouseEvent('mouseenter', nonBubbleInit));
      el.dispatchEvent(new MouseEvent('mousemove', bubbleInit));
    }
  }

  function evaluateWaitCondition(selector, textLower, state) {
    if (selector) {
      const allMatches = queryAllDeep(selector);
      const matches = [];
      for (let i = 0; i < allMatches.length; i++) {
        const node = allMatches[i];
        if (isIgnoredNode(node) || isCaptchaElement(node)) continue;
        if (textLower) {
          const content = String(node.innerText || node.textContent || '').toLowerCase();
          if (!content.includes(textLower)) continue;
        }
        matches.push(node);
      }
      if (state === 'attached') return matches.length > 0;
      if (state === 'visible') return matches.some((n) => isVisible(n));
      if (state === 'detached') return matches.length === 0;
      if (state === 'hidden') return matches.length === 0 || matches.every((n) => !isVisible(n));
      return false;
    }

    const bodyText =
      state === 'attached' || state === 'detached'
        ? String(document.body?.textContent || '').toLowerCase()
        : String(document.body?.innerText || document.body?.textContent || '').toLowerCase();
    const hasText = bodyText.includes(textLower);
    if (state === 'visible' || state === 'attached') return hasText;
    return !hasText;
  }

  function waitForSelectorCondition(selector, text, state, timeoutMs, expectedGen) {
    if (abortGeneration !== expectedGen) {
      return Promise.resolve({ ok: false, aborted: true, error: 'Action aborted by user.' });
    }
    const textLower = text ? text.toLowerCase() : '';
    const startTime = Date.now();

    if (evaluateWaitCondition(selector, textLower, state)) {
      return Promise.resolve({
        ok: true,
        matched: true,
        state,
        elapsedMs: 0,
        ...(selector ? { selector } : {}),
        ...(text ? { text } : {}),
      });
    }

    return new Promise((resolve) => {
      let settled = false;
      let observer = null;
      let timerId = null;
      let pollId = null;

      const cleanup = () => {
        if (observer) {
          try {
            observer.disconnect();
          } catch {
            // Ignore disconnect errors
          }
          observer = null;
        }
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
        if (pollId !== null) {
          clearInterval(pollId);
          pollId = null;
        }
        abortListeners.delete(onAbort);
      };

      const finish = (payload) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(payload);
      };

      const checkNow = () => {
        if (settled) return;
        if (abortGeneration !== expectedGen) {
          finish({ ok: false, aborted: true, error: 'Action aborted by user.' });
          return;
        }
        try {
          if (evaluateWaitCondition(selector, textLower, state)) {
            finish({
              ok: true,
              matched: true,
              state,
              elapsedMs: Math.max(0, Date.now() - startTime),
              ...(selector ? { selector } : {}),
              ...(text ? { text } : {}),
            });
          }
        } catch (err) {
          finish({ ok: false, error: err?.message || 'Error evaluating wait condition.' });
        }
      };

      const onAbort = () => {
        finish({ ok: false, aborted: true, error: 'Action aborted by user.' });
      };

      abortListeners.add(onAbort);

      const observeTarget = document.documentElement || document.body;
      if (typeof MutationObserver === 'function' && observeTarget) {
        try {
          observer = new MutationObserver(checkNow);
          observer.observe(observeTarget, {
            childList: true,
            subtree: true,
            attributes: true,
            characterData: true,
          });
        } catch {
          observer = null;
        }
      }

      if (typeof setInterval === 'function') {
        pollId = setInterval(checkNow, 100);
      }

      timerId = setTimeout(() => {
        const targetDesc =
          (selector ? 'selector "' + selector + '"' : '') +
          (selector && text ? ' with ' : '') +
          (text ? 'text "' + text + '"' : '');
        finish({
          ok: false,
          timedOut: true,
          state,
          elapsedMs: Math.max(0, Date.now() - startTime),
          error:
            'Timed out after ' +
            timeoutMs +
            'ms waiting for ' +
            targetDesc +
            ' to become ' +
            state +
            '.',
        });
      }, timeoutMs);
    });
  }

  async function executeAction(toolName, args, actionGen) {
    const isAborted = () => abortGeneration !== actionGen;
    const abortResult = () => ({ ok: false, aborted: true, error: 'Action aborted by user.' });

    switch (toolName) {
      case 'get_page_context':
        showScanSweep();
        return capturePageContext(args.includeText !== false);

      case 'click_element': {
        if (isCaptchaElement(null, args)) {
          return {
            ok: false,
            humanRequired: true,
            reason: 'CAPTCHA or anti-bot target blocked. Complete verification manually.',
          };
        }
        const el = findEl(args.agentId, args.selector);
        if (!el) {
          return { ok: false, error: 'Element not found. Call get_page_context to refresh.' };
        }
        if (isCaptchaElement(el, args)) {
          return {
            ok: false,
            humanRequired: true,
            reason: 'CAPTCHA or anti-bot element detected. Complete verification manually.',
          };
        }
        const settled = await scrollIntoViewAndSettle(el, actionGen);
        if (!settled || isAborted()) return abortResult();
        setOverlayMode('acting');
        showHighlight(el, 'Click ' + (args.agentId || 'target'), { clicking: true });
        const text = cleanText(el.innerText || el.textContent, 80);
        dispatchClickSequence(el);
        return { ok: true, clicked: args.agentId || args.selector, text };
      }

      case 'type_text': {
        if (isCaptchaElement(null, args)) {
          return {
            ok: false,
            humanRequired: true,
            reason: 'CAPTCHA target blocked. Complete verification manually.',
          };
        }
        const el = findEl(args.agentId);
        if (!el) return { ok: false, error: 'Input element not found.' };
        if (isCaptchaElement(el, args)) {
          return {
            ok: false,
            humanRequired: true,
            reason: 'CAPTCHA input detected. Complete verification manually.',
          };
        }

        const isInput = el instanceof HTMLInputElement;
        const isTextArea = el instanceof HTMLTextAreaElement;
        const isEditableFormControl = isInput || isTextArea;
        const isEditableContent = Boolean(el.isContentEditable) && !isEditableFormControl;

        if (isInput) {
          const inputType = (el.type || 'text').toLowerCase();
          if (inputType === 'file') {
            return { ok: false, error: 'Cannot type into a file input programmatically.' };
          }
          if (NON_TEXT_INPUT_TYPES.has(inputType)) {
            return { ok: false, error: 'Input type "' + inputType + '" does not accept typed text.' };
          }
        }
        if (!isEditableFormControl && !isEditableContent) {
          return {
            ok: false,
            error: 'Target element is not an editable input, textarea, or contenteditable element.',
          };
        }
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
          return { ok: false, error: 'Target input is disabled.' };
        }
        if (el.readOnly || el.getAttribute('aria-readonly') === 'true') {
          return { ok: false, error: 'Target input is read-only.' };
        }

        const settled = await scrollIntoViewAndSettle(el, actionGen);
        if (!settled || isAborted()) return abortResult();

        setOverlayMode('acting');
        showHighlight(el, 'Type', { typing: true });
        if (typeof el.focus === 'function') {
          try {
            el.focus();
          } catch {
            // Ignore focus error
          }
        }

        const incoming = String(args.text ?? '');
        let val;
        if (isEditableContent) {
          val = args.append ? (el.textContent || '') + incoming : incoming;
          el.textContent = val;
          try {
            el.dispatchEvent(
              new InputEvent('input', {
                bubbles: true,
                cancelable: true,
                inputType: 'insertText',
                data: incoming,
              })
            );
          } catch {
            el.dispatchEvent(new Event('input', { bubbles: true }));
          }
        } else {
          val = args.append ? (el.value || '') + incoming : incoming;
          if (!setNativeValue(el, val)) {
            return { ok: false, error: 'Failed to set value on target element.' };
          }
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }

        if (args.pressEnter) {
          const keyInit = {
            key: 'Enter',
            code: 'Enter',
            keyCode: 13,
            which: 13,
            bubbles: true,
            cancelable: true,
            composed: true,
          };
          const keydownEvent = new KeyboardEvent('keydown', keyInit);
          const notPrevented = el.dispatchEvent(keydownEvent);
          el.dispatchEvent(new KeyboardEvent('keypress', keyInit));
          el.dispatchEvent(new KeyboardEvent('keyup', keyInit));

          if (notPrevented && !keydownEvent.defaultPrevented && !isTextArea && !isEditableContent) {
            const form = el.form || closestAcrossShadow(el, 'form');
            if (form instanceof HTMLFormElement) {
              try {
                if (typeof HTMLFormElement.prototype.requestSubmit === 'function') {
                  HTMLFormElement.prototype.requestSubmit.call(form);
                } else {
                  HTMLFormElement.prototype.submit.call(form);
                }
              } catch {
                // Ignore submit errors on disconnected/unsubmittable forms
              }
            }
          }
        }

        const isPassword = isInput && (el.type || '').toLowerCase() === 'password';
        return {
          ok: true,
          agentId: args.agentId,
          value: isPassword ? '[REDACTED]' : cleanText(val, 200),
        };
      }

      case 'select_option': {
        if (isCaptchaElement(null, args)) {
          return {
            ok: false,
            humanRequired: true,
            reason: 'CAPTCHA verification control blocked. Complete verification manually.',
          };
        }
        if (args.value === undefined || args.value === null) {
          return { ok: false, error: 'Missing required "value" for select_option.' };
        }
        const rawVal = String(args.value).trim();
        if (!rawVal) {
          return { ok: false, error: 'Option value cannot be empty.' };
        }

        const el = findEl(args.agentId);
        if (!el || !(el instanceof HTMLSelectElement)) {
          return { ok: false, error: 'Select element not found.' };
        }
        if (isCaptchaElement(el, args)) {
          return {
            ok: false,
            humanRequired: true,
            reason: 'CAPTCHA verification control detected. Complete verification manually.',
          };
        }
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
          return { ok: false, error: 'Select element is disabled.' };
        }

        const targetVal = rawVal.toLowerCase();
        const match = Array.from(el.options).find(
          (o) =>
            o.value.trim().toLowerCase() === targetVal ||
            o.text.trim().toLowerCase() === targetVal
        );
        if (!match) return { ok: false, error: 'Option not found in select.' };
        if (
          match.disabled ||
          (match.parentElement?.tagName === 'OPTGROUP' && match.parentElement.disabled)
        ) {
          return { ok: false, error: 'Matched option is disabled.' };
        }

        const settled = await scrollIntoViewAndSettle(el, actionGen);
        if (!settled || isAborted()) return abortResult();

        setOverlayMode('acting');
        showHighlight(el, 'Select');
        if (typeof el.focus === 'function') {
          try {
            el.focus();
          } catch {
            // Ignore focus error
          }
        }
        setNativeValue(el, match.value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, selected: match.text.trim(), value: match.value };
      }

      case 'scroll_page': {
        const hasDirection =
          args.direction !== undefined && args.direction !== null && String(args.direction).trim() !== '';
        let direction = null;
        if (hasDirection) {
          direction = String(args.direction).trim().toLowerCase();
          if (!VALID_SCROLL_DIRECTIONS.has(direction)) {
            return {
              ok: false,
              error: 'Invalid scroll direction "' + args.direction + '". Use up, down, top, or bottom.',
            };
          }
        }

        let targetEl = null;
        if (args.agentId) {
          targetEl = findEl(args.agentId);
          if (!targetEl) return { ok: false, error: 'Element not found.' };
          if (!hasDirection) {
            showScrollCue('element', args.agentId);
            const settled = await scrollIntoViewAndSettle(targetEl, actionGen);
            if (!settled || isAborted()) return abortResult();
            showHighlight(targetEl, 'Scroll ' + args.agentId);
            return { ok: true, scrolledTo: args.agentId };
          }
        }

        const effectiveDirection = direction || 'down';
        showScrollCue(effectiveDirection);
        const rawAmt = args.amount !== undefined && args.amount !== null ? Number(args.amount) : 420;
        const amt = Number.isFinite(rawAmt) && rawAmt > 0 ? Math.min(Math.round(rawAmt), 5000) : 420;

        const container = findScrollableContainer(targetEl);
        if (container) {
          if (effectiveDirection === 'top') container.scrollTo({ top: 0, behavior: 'smooth' });
          else if (effectiveDirection === 'bottom') {
            container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
          } else if (effectiveDirection === 'up') container.scrollBy({ top: -amt, behavior: 'smooth' });
          else container.scrollBy({ top: amt, behavior: 'smooth' });

          const ok = await sleepAbortable(220, actionGen);
          if (!ok || isAborted()) return abortResult();
          return {
            ok: true,
            scrollY: Math.round(container.scrollTop),
            container: container.tagName.toLowerCase(),
          };
        }

        if (effectiveDirection === 'top') window.scrollTo({ top: 0, behavior: 'smooth' });
        else if (effectiveDirection === 'bottom') {
          window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
        } else if (effectiveDirection === 'up') window.scrollBy({ top: -amt, behavior: 'smooth' });
        else window.scrollBy({ top: amt, behavior: 'smooth' });

        const ok = await sleepAbortable(220, actionGen);
        if (!ok || isAborted()) return abortResult();
        return { ok: true, scrollY: Math.round(window.scrollY), container: 'window' };
      }

      case 'extract_data': {
        const selector = String(args.selector || '').trim() || '*';
        if (CAPTCHA_PATTERN.test(selector)) {
          return {
            ok: false,
            humanRequired: true,
            reason: 'CAPTCHA data extraction blocked. Complete verification manually.',
          };
        }
        const rawLimit =
          args.limit === undefined || args.limit === null || args.limit === ''
            ? 25
            : Number(args.limit);
        const limit = Number.isFinite(rawLimit)
          ? Math.min(Math.max(Math.floor(rawLimit), 1), 100)
          : 25;

        let allMatches;
        try {
          allMatches = queryAllDeep(selector);
        } catch (err) {
          return { ok: false, error: 'Invalid CSS selector: ' + (err?.message || selector) };
        }

        const items = [];
        const matchedNodes = [];
        for (let i = 0; i < allMatches.length && items.length < limit; i++) {
          const m = allMatches[i];
          if (isIgnoredNode(m)) continue;
          if (isCaptchaElement(m)) continue;
          matchedNodes.push(m);
          items.push({
            tag: m.tagName.toLowerCase(),
            text: cleanText(m.innerText || m.textContent, 240),
          });
        }

        showExtractionFeedback(matchedNodes, items.length);

        return {
          ok: true,
          count: items.length,
          items,
        };
      }

      case 'wait_briefly': {
        const rawMs = args.ms === undefined || args.ms === null ? 500 : Number(args.ms);
        const ms = Number.isFinite(rawMs)
          ? Math.min(Math.max(Math.round(rawMs), 100), 2000)
          : 500;
        const ok = await sleepAbortable(ms, actionGen);
        if (!ok || isAborted()) return abortResult();
        return { ok: true, waitedMs: ms };
      }

      case 'press_key': {
        if (typeof args.key !== 'string' || (args.key !== ' ' && !args.key.trim())) {
          return { ok: false, error: 'press_key requires a non-empty "key" string.' };
        }
        const modRes = normalizeModifiers(args.modifiers);
        if (!modRes.ok) {
          return { ok: false, error: modRes.error };
        }
        if (isCaptchaElement(null, args)) {
          return {
            ok: false,
            humanRequired: true,
            reason: 'CAPTCHA or anti-bot target blocked. Complete verification manually.',
          };
        }

        let targetEl = null;
        if (args.agentId) {
          targetEl = findEl(args.agentId);
          if (!targetEl) {
            return { ok: false, error: 'Element not found. Call get_page_context to refresh.' };
          }
          if (isCaptchaElement(targetEl, args)) {
            return {
              ok: false,
              humanRequired: true,
              reason: 'CAPTCHA or anti-bot element detected. Complete verification manually.',
            };
          }
          const settled = await scrollIntoViewAndSettle(targetEl, actionGen);
          if (!settled || isAborted()) return abortResult();
          setOverlayMode('acting');
          const keyLabel =
            (modRes.list.length ? modRes.list.join('+') + '+' : '') +
            (args.key === ' ' ? 'Space' : args.key.trim());
          showHighlight(targetEl, 'Key ' + keyLabel);
          if (typeof targetEl.focus === 'function') {
            try {
              targetEl.focus();
            } catch {
              // Ignore non-focusable elements
            }
          }
        } else {
          const active = document.activeElement;
          if (
            active &&
            active.nodeType === 1 &&
            active !== document.body &&
            active !== document.documentElement &&
            !isIgnoredNode(active)
          ) {
            if (isCaptchaElement(active, args)) {
              return {
                ok: false,
                humanRequired: true,
                reason: 'CAPTCHA or anti-bot element is focused. Complete verification manually.',
              };
            }
            targetEl = active;
          } else {
            targetEl = document.body || document.documentElement || window;
          }
          setOverlayMode('acting');
        }

        const keyInit = buildKeyboardEventInit(args.key, modRes.flags);
        const keydownEvent = new KeyboardEvent('keydown', keyInit);
        const notPrevented = targetEl.dispatchEvent(keydownEvent);
        if (
          notPrevented &&
          !keydownEvent.defaultPrevented &&
          !modRes.flags.ctrlKey &&
          !modRes.flags.metaKey &&
          !modRes.flags.altKey &&
          (keyInit.key === 'Enter' || keyInit.key.length === 1)
        ) {
          targetEl.dispatchEvent(new KeyboardEvent('keypress', keyInit));
        }
        targetEl.dispatchEvent(new KeyboardEvent('keyup', keyInit));

        return {
          ok: true,
          key: keyInit.key,
          modifiers: modRes.list,
          ...(args.agentId ? { agentId: args.agentId } : {}),
          target: targetEl.tagName ? targetEl.tagName.toLowerCase() : 'window',
        };
      }

      case 'hover_element': {
        if (isCaptchaElement(null, args)) {
          return {
            ok: false,
            humanRequired: true,
            reason: 'CAPTCHA or anti-bot target blocked. Complete verification manually.',
          };
        }
        if (!args.agentId && !args.selector) {
          return {
            ok: false,
            error: 'hover_element requires at least one of "agentId" or "selector".',
          };
        }
        const el = findEl(args.agentId, args.selector);
        if (!el) {
          return { ok: false, error: 'Element not found. Call get_page_context to refresh.' };
        }
        if (isCaptchaElement(el, args)) {
          return {
            ok: false,
            humanRequired: true,
            reason: 'CAPTCHA or anti-bot element detected. Complete verification manually.',
          };
        }
        const settled = await scrollIntoViewAndSettle(el, actionGen);
        if (!settled || isAborted()) return abortResult();
        setOverlayMode('acting');
        showHighlight(el, 'Hover ' + (args.agentId || 'target'));
        dispatchHoverSequence(el);
        return {
          ok: true,
          hovered: args.agentId || args.selector,
          text: cleanText(el.innerText || el.textContent, 80),
        };
      }

      case 'wait_for_selector': {
        const selector = typeof args.selector === 'string' ? args.selector.trim() : '';
        const text = typeof args.text === 'string' ? args.text.trim() : '';
        if (!selector && !text) {
          return {
            ok: false,
            error: 'wait_for_selector requires at least one of "selector" or "text".',
          };
        }
        if (selector && CAPTCHA_PATTERN.test(selector)) {
          return {
            ok: false,
            humanRequired: true,
            reason: 'CAPTCHA selector blocked. Complete verification manually.',
          };
        }
        const rawState =
          args.state === undefined || args.state === null || String(args.state).trim() === ''
            ? 'visible'
            : String(args.state).trim().toLowerCase();
        if (!VALID_WAIT_STATES.has(rawState)) {
          return {
            ok: false,
            error:
              'Invalid state "' +
              args.state +
              '". Use visible, attached, hidden, or detached.',
          };
        }
        if (selector) {
          try {
            queryAllDeep(selector);
          } catch (err) {
            return { ok: false, error: 'Invalid CSS selector: ' + (err?.message || selector) };
          }
        }
        const rawTimeout =
          args.timeoutMs === undefined || args.timeoutMs === null || args.timeoutMs === ''
            ? 3000
            : Number(args.timeoutMs);
        const timeoutMs = Number.isFinite(rawTimeout)
          ? Math.min(Math.max(Math.round(rawTimeout), 100), 10000)
          : 3000;

        setOverlayMode('reading');
        return waitForSelectorCondition(selector, text, rawState, timeoutMs, actionGen);
      }

      case 'get_page_diagnostics':
        setOverlayMode('reading');
        return capturePageDiagnostics(Boolean(args.clear), args._mainWorldDiagnostics || null);

      default:
        return { ok: false, error: 'Unsupported tool: ' + toolName };
    }
  }

  ext.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'BROWSERPILOT_PING') {
      sendResponse({ ok: true });
      return;
    }
    if (msg?.type === 'BROWSERPILOT_OPERATING_UI') {
      const active = Boolean(msg.active);
      setOperatingOverlay(active, msg.actionText || '', msg.mode);
      if (active && typeof msg.diagnosticsEnabled === 'boolean') {
        setDiagnosticsCapture(msg.diagnosticsEnabled, Boolean(msg.resetDiagnostics));
      }
      sendResponse({ ok: true });
      return;
    }
    if (msg?.type === 'BROWSERPILOT_DOM_ACTION') {
      setOperatingOverlay(true, msg.toolName, getOverlayModeForTool(msg.toolName));
      const actionGen = abortGeneration;
      executeAction(msg.toolName, msg.args || {}, actionGen)
        .then(sendResponse)
        .catch((err) => sendResponse({ ok: false, error: err?.message || 'DOM action failed.' }));
      return true;
    }
  });
})();
