'use strict';

// BrowserPilot Cross-Browser Background Script (Manifest V3)

const ext = globalThis.browser ?? globalThis.chrome;

const EXTENSION_URL_RE = /^(chrome|moz|safari-web)-extension:\/\//i;
const RESTRICTED_URL_RE =
  /^(chrome|chrome-untrusted|chrome-search|edge|brave|opera|vivaldi|about|view-source|devtools|chrome-extension|moz-extension|safari-web-extension):/i;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const BARE_HOST_PORT_RE =
  /^(?:localhost|(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3}):\d+(?:[/?#].*)?$/i;
const BARE_HOST_RE =
  /^(?:localhost|(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3})(?:[/?#].*)?$/i;
const LOCALHOST_PREFIX_RE = /^(?:localhost|127\.0\.0\.1)(?::\d+)?(?:[/?#]|$)/i;

const MAX_LISTED_TABS = 30;
const MAX_TAB_TITLE_LEN = 120;
const MAX_TAB_URL_LEN = 300;
const MAX_AGENT_OWNED_TABS = 8;

let lastFocusedNormalWindowId = null;
let companionOpenPromise = null;
const mainWorldDiagTabs = new Set();

function mainWorldInstallDiagnostics(reset) {
  const MAX = 25;
  const KEY = '__browserpilotDiag';
  let state = window[KEY];
  if (!state) {
    state = {
      active: false,
      entries: [],
      droppedCount: 0,
      onError: null,
      onRejection: null,
    };
    window[KEY] = state;
  }

  if (reset) {
    state.entries = [];
    state.droppedCount = 0;
  }

  if (state.active) return { ok: true, alreadyActive: true };

  const pushEntry = (entry) => {
    if (state.entries.length >= MAX) {
      state.entries.shift();
      state.droppedCount += 1;
    }
    state.entries.push(entry);
  };

  const isIgnored = (node) => {
    let cur = node;
    while (cur) {
      if (cur.nodeType === 1) {
        if (cur.id === 'browserpilot-overlay-host') return true;
        if (
          typeof cur.getAttribute === 'function' &&
          cur.getAttribute('data-browserpilot-ignore') === 'true'
        ) {
          return true;
        }
      }
      cur =
        cur.parentElement ||
        (typeof cur.getRootNode === 'function' ? cur.getRootNode()?.host : null);
    }
    return false;
  };

  state.onError = (event) => {
    if (!state.active || !event) return;
    try {
      const target = event.target;
      if (target && target !== window && target.nodeType === 1) {
        if (isIgnored(target)) return;
        const tag = (target.tagName || 'resource').toLowerCase();
        const rawUrl =
          target.currentSrc ||
          (typeof target.getAttribute === 'function'
            ? target.getAttribute('src') || target.getAttribute('href')
            : '') ||
          target.src ||
          target.href ||
          '';
        pushEntry({
          kind: 'resource_error',
          tag,
          url: String(rawUrl || ''),
          message: 'Failed to load <' + tag + '> resource',
          timestamp: Date.now(),
        });
        return;
      }

      const rawMsg = event.message || event.error?.message || 'Uncaught runtime error';
      pushEntry({
        kind: 'runtime_error',
        message: String(rawMsg),
        source: String(event.filename || ''),
        line: typeof event.lineno === 'number' && event.lineno > 0 ? event.lineno : null,
        column: typeof event.colno === 'number' && event.colno > 0 ? event.colno : null,
        timestamp: Date.now(),
      });
    } catch {
      // Never break host page error handling
    }
  };

  state.onRejection = (event) => {
    if (!state.active || !event) return;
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
      pushEntry({
        kind: 'unhandled_rejection',
        message: String(reasonText || 'Unhandled promise rejection'),
        timestamp: Date.now(),
      });
    } catch {
      // Never break host page rejection handling
    }
  };

  state.active = true;
  window.addEventListener('error', state.onError, true);
  window.addEventListener('unhandledrejection', state.onRejection);
  return { ok: true, alreadyActive: false };
}

function mainWorldReadDiagnostics(clear) {
  const KEY = '__browserpilotDiag';
  const state = window[KEY];
  if (!state) return null;
  const entries = Array.isArray(state.entries) ? state.entries.slice() : [];
  const droppedCount = typeof state.droppedCount === 'number' ? state.droppedCount : 0;
  if (clear) {
    state.entries = [];
    state.droppedCount = 0;
  }
  return {
    active: Boolean(state.active),
    entries,
    droppedCount,
  };
}

function mainWorldTeardownDiagnostics() {
  const KEY = '__browserpilotDiag';
  const state = window[KEY];
  if (!state) return { ok: true };
  state.active = false;
  if (state.onError) {
    window.removeEventListener('error', state.onError, true);
  }
  if (state.onRejection) {
    window.removeEventListener('unhandledrejection', state.onRejection);
  }
  state.entries = [];
  state.droppedCount = 0;
  try {
    delete window[KEY];
  } catch {
    window[KEY] = undefined;
  }
  return { ok: true };
}

async function installMainWorldDiagnostics(tabId, reset = false) {
  if (!ext.scripting?.executeScript || !isValidTabId(tabId)) return false;
  try {
    await ext.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: mainWorldInstallDiagnostics,
      args: [Boolean(reset)],
    });
    mainWorldDiagTabs.add(tabId);
    return true;
  } catch {
    return false;
  }
}

async function readMainWorldDiagnostics(tabId, clear = false) {
  if (!ext.scripting?.executeScript || !isValidTabId(tabId)) return null;
  try {
    const results = await ext.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: mainWorldReadDiagnostics,
      args: [Boolean(clear)],
    });
    const first = Array.isArray(results) ? results[0]?.result : null;
    return first && typeof first === 'object' ? first : null;
  } catch {
    return null;
  }
}

function teardownMainWorldDiagnosticsQuietly(tabId) {
  if (!isValidTabId(tabId) || !mainWorldDiagTabs.has(tabId)) return;
  mainWorldDiagTabs.delete(tabId);
  if (!ext.scripting?.executeScript) return;
  try {
    Promise.resolve(
      ext.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: mainWorldTeardownDiagnostics,
      })
    ).catch(() => {});
  } catch {
    // Ignore teardown errors if tab is already closed
  }
}

function isValidTabId(tabId) {
  return typeof tabId === 'number' && Number.isInteger(tabId) && tabId >= 0;
}

function isExtensionPage(url) {
  return EXTENSION_URL_RE.test(url || '');
}

function isRestrictedBrowserPage(url) {
  if (!url) return true;
  return RESTRICTED_URL_RE.test(url);
}

function isNormalWebUrl(url) {
  if (!url || isRestrictedBrowserPage(url)) return false;
  return /^https?:\/\//i.test(url);
}

function isLocalhostHostname(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const IPV6_HOST_RE = /^[0-9a-f:]+$/i;

function normalizeDomainPattern(rawEntry) {
  if (typeof rawEntry !== 'string') return '';
  let entry = rawEntry.trim().toLowerCase();
  if (!entry || entry.startsWith('#')) return '';

  entry = entry.replace(/^https?:\/\//i, '');
  entry = entry.split(/[/?#]/)[0];

  const isWildcard = entry.startsWith('*.');
  if (isWildcard) {
    entry = entry.slice(2);
  }

  if (entry.startsWith('[')) {
    const closeIdx = entry.indexOf(']');
    if (closeIdx === -1) return '';
    entry = entry.slice(1, closeIdx);
  } else {
    entry = entry.replace(/:\d+$/, '');
  }

  entry = entry.replace(/\.+$/, '');
  if (!entry || entry.includes('*') || /\s/.test(entry)) return '';

  if (entry.includes(':')) {
    if (isWildcard || !IPV6_HOST_RE.test(entry)) return '';
    return entry;
  }

  const labels = entry.split('.');
  if (labels.some((label) => !label || !DOMAIN_LABEL_RE.test(label))) {
    return '';
  }

  return isWildcard ? '*.' + entry : entry;
}

function parseBlockedDomains(input) {
  const rawList = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/\r?\n/)
      : [];
  const seen = new Set();
  const patterns = [];
  for (const item of rawList) {
    const normalized = normalizeDomainPattern(item);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      patterns.push(normalized);
    }
  }
  return patterns;
}

function findMatchingBlockedDomain(url, blockedDomains) {
  if (!url || typeof url !== 'string') return null;
  const patterns = parseBlockedDomains(blockedDomains);
  if (!patterns.length) return null;

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!hostname) return null;

  for (const pattern of patterns) {
    if (pattern.startsWith('*.')) {
      const base = pattern.slice(2);
      if (hostname === base || hostname.endsWith('.' + base)) {
        return { hostname, pattern };
      }
    } else if (hostname === pattern) {
      return { hostname, pattern };
    }
  }
  return null;
}

function isUrlBlocked(url, blockedDomains) {
  return Boolean(findMatchingBlockedDomain(url, blockedDomains));
}

function formatBlockedDomainError(url, blockedDomains) {
  const match = findMatchingBlockedDomain(url, blockedDomains);
  if (match) {
    return (
      'Blocked by Privacy Fence: "' +
      match.hostname +
      '" matches blocked domain "' +
      match.pattern +
      '". Remove it from Blocked Domains in Settings to allow BrowserPilot on this site.'
    );
  }
  return 'Blocked by Privacy Fence: this domain is in your Blocked Domains list in Settings.';
}

async function loadStoredBlockedDomains() {
  if (!ext.storage?.local?.get) return [];
  try {
    const res = await ext.storage.local.get(['browserpilotConfig']);
    return parseBlockedDomains(res?.browserpilotConfig?.blockedDomains);
  } catch {
    return [];
  }
}

async function getEffectiveBlockedDomains(extraBlockedDomains) {
  const stored = await loadStoredBlockedDomains();
  const extra = parseBlockedDomains(extraBlockedDomains);
  if (!extra.length) return stored;
  if (!stored.length) return extra;
  return parseBlockedDomains([...stored, ...extra]);
}

function checkDiagnosticsAllowed(tabUrl, diagnosticsConfig) {
  if (!diagnosticsConfig || diagnosticsConfig.enabled !== true) {
    return {
      allowed: false,
      error: 'Developer Diagnostics is disabled. Enable it in BrowserPilot Settings.',
    };
  }
  if (!isNormalWebUrl(tabUrl)) {
    return {
      allowed: false,
      error: 'Developer Diagnostics is only available on http:// and https:// pages.',
    };
  }
  let parsed;
  try {
    parsed = new URL(tabUrl);
  } catch {
    return {
      allowed: false,
      error: 'Unable to parse target tab URL for Developer Diagnostics.',
    };
  }
  if (diagnosticsConfig.localhostOnly !== false && !isLocalhostHostname(parsed.hostname)) {
    return {
      allowed: false,
      error:
        'Developer Diagnostics is restricted to localhost origins (localhost, 127.0.0.1, [::1]). Current host "' +
        parsed.hostname +
        '" is not allowed.',
    };
  }
  return { allowed: true, error: null };
}

function truncateText(value, maxLen) {
  const str = String(value || '');
  return str.length > maxLen ? str.slice(0, maxLen) : str;
}

function normalizeRunContext(runContext, fallbackTabId) {
  const ctx = runContext && typeof runContext === 'object' ? runContext : {};
  const fallback = isValidTabId(fallbackTabId) ? fallbackTabId : null;
  const rootTabId = isValidTabId(ctx.rootTabId) ? ctx.rootTabId : fallback;
  const targetTabId = isValidTabId(ctx.targetTabId) ? ctx.targetTabId : fallback ?? rootTabId;

  const ownedTabIds = new Set();
  if (Array.isArray(ctx.ownedTabIds)) {
    for (const id of ctx.ownedTabIds) {
      if (isValidTabId(id)) ownedTabIds.add(id);
    }
  }

  const allowedTabIds = new Set();
  if (Array.isArray(ctx.allowedTabIds)) {
    for (const id of ctx.allowedTabIds) {
      if (isValidTabId(id)) allowedTabIds.add(id);
    }
  }

  const rawDiag = ctx.diagnostics && typeof ctx.diagnostics === 'object' ? ctx.diagnostics : null;
  const diagnostics = rawDiag
    ? {
        enabled: rawDiag.enabled === true,
        localhostOnly: rawDiag.localhostOnly !== false,
      }
    : { enabled: false, localhostOnly: true };

  const blockedDomains = parseBlockedDomains(ctx.blockedDomains);

  return { rootTabId, targetTabId, ownedTabIds, allowedTabIds, diagnostics, blockedDomains };
}

function isTabClosedError(err) {
  const msg = String(err?.message || err || '');
  return /no tab with id|invalid tab id|tab was closed/i.test(msg);
}

function stripUrlParams(url) {
  return String(url || '').split('#')[0].split('?')[0];
}

function isPanelSender(sender) {
  if (!sender || sender.id !== ext.runtime.id) return false;
  if (!sender.tab) return true;
  // Safari / fallback companion popup windows load sidepanel.html inside a popup tab
  const panelUrl = stripUrlParams(ext.runtime.getURL('sidepanel.html'));
  const senderUrl = stripUrlParams(sender.url);
  const tabUrl = stripUrlParams(sender.tab.url);
  return senderUrl === panelUrl && (!tabUrl || tabUrl === panelUrl);
}

function isNavigationPortClosedError(err) {
  const msg = String(err?.message || err || '');
  return /message (?:port|channel) closed before a response was received|back\/forward cache|bfcache|Message manager disconnected|Actor 'Conduits' destroyed/i.test(
    msg
  );
}

ext.runtime.onInstalled.addListener(() => {
  if (ext.sidePanel?.setPanelBehavior) {
    ext.sidePanel
      .setPanelBehavior({ openPanelOnActionClick: true })
      .catch((err) => console.error('SidePanel behavior error:', err));
  }
});

// Track the most recently focused normal browser window for reliable multi-window tab targeting
if (ext.windows?.onFocusChanged) {
  ext.windows.onFocusChanged.addListener((windowId) => {
    const noneId = ext.windows.WINDOW_ID_NONE ?? -1;
    if (typeof windowId !== 'number' || windowId === noneId || windowId < 0) return;
    if (!ext.windows.get) return;
    Promise.resolve(ext.windows.get(windowId))
      .then((win) => {
        if (win && win.type === 'normal') {
          lastFocusedNormalWindowId = windowId;
        }
      })
      .catch(() => {});
  });
}

if (ext.windows?.onRemoved) {
  ext.windows.onRemoved.addListener((windowId) => {
    if (windowId === lastFocusedNormalWindowId) {
      lastFocusedNormalWindowId = null;
    }
  });
}

async function openOrFocusCompanionWindow() {
  const panelUrl = ext.runtime.getURL('sidepanel.html');
  const existingTabs = await ext.tabs.query({ url: panelUrl });
  const existing = existingTabs?.[0];

  if (existing) {
    if (existing.windowId != null && ext.windows?.update) {
      await ext.windows.update(existing.windowId, { focused: true });
    }
    if (existing.id != null && ext.tabs?.update) {
      await ext.tabs.update(existing.id, { active: true });
    }
    return;
  }

  if (ext.windows?.create) {
    await ext.windows.create({
      url: panelUrl,
      type: 'popup',
      width: 420,
      height: 760,
    });
  } else {
    await ext.tabs.create({ url: panelUrl });
  }
}

// Fallback toolbar click handler for Firefox (sidebarAction) and browsers without a sidebar API
if (!ext.sidePanel && ext.action?.onClicked) {
  ext.action.onClicked.addListener(() => {
    if (ext.sidebarAction?.open) {
      // Called synchronously inside the user gesture handler for Firefox
      Promise.resolve(ext.sidebarAction.open()).catch(() => {});
      return;
    }

    if (companionOpenPromise) return;
    companionOpenPromise = (async () => {
      try {
        await openOrFocusCompanionWindow();
      } catch (err) {
        console.error('Failed to open BrowserPilot companion window:', err);
      } finally {
        companionOpenPromise = null;
      }
    })();
  });
}

function pickWebTab(tabs) {
  if (!Array.isArray(tabs)) return null;
  return (
    tabs.find((t) => {
      if (!t || t.id == null) return false;
      const url = t.url || t.pendingUrl || '';
      return !isRestrictedBrowserPage(url);
    }) || null
  );
}

async function getActiveTab() {
  if (lastFocusedNormalWindowId !== null) {
    try {
      const tracked = await ext.tabs.query({
        active: true,
        windowId: lastFocusedNormalWindowId,
      });
      const candidate = pickWebTab(tracked);
      if (candidate) return candidate;
    } catch {
      lastFocusedNormalWindowId = null;
    }
  }

  const focused = await ext.tabs.query({ active: true, lastFocusedWindow: true });
  const direct = pickWebTab(focused);
  if (direct) {
    if (lastFocusedNormalWindowId === null && direct.windowId != null && ext.windows?.get) {
      try {
        const win = await ext.windows.get(direct.windowId);
        if (win?.type === 'normal') lastFocusedNormalWindowId = direct.windowId;
      } catch {
        // Ignore window lookup errors
      }
    }
    return direct;
  }

  const normal = await ext.tabs.query({ active: true, windowType: 'normal' });
  return pickWebTab(normal);
}

async function resolveTargetTab(tabId) {
  if (tabId != null) {
    if (!isValidTabId(tabId)) {
      return { tab: null, error: 'Invalid target tab ID.' };
    }
    let tab = null;
    try {
      tab = await ext.tabs.get(tabId);
    } catch {
      return { tab: null, tabClosed: true, error: 'Target tab was closed.' };
    }
    if (!tab || tab.id == null) {
      return { tab: null, tabClosed: true, error: 'Target tab was closed.' };
    }
    const url = tab.url || tab.pendingUrl || '';
    if (isExtensionPage(url)) {
      return { tab: null, error: 'Cannot target a browser extension page.' };
    }
    return { tab, error: null };
  }

  const tab = await getActiveTab();
  if (!tab || tab.id == null) {
    return { tab: null, error: 'No active web tab found.' };
  }
  return { tab, error: null };
}

async function ensureContentScript(tabId, tabUrl = '', blockedDomains = null) {
  if (tabUrl && isRestrictedBrowserPage(tabUrl)) {
    throw new Error(
      'Unable to access restricted browser pages (such as chrome://, edge://, about:, or extension pages).'
    );
  }

  let effectiveUrl = tabUrl;
  if (!effectiveUrl && isValidTabId(tabId) && ext.tabs?.get) {
    try {
      const t = await ext.tabs.get(tabId);
      effectiveUrl = t?.url || t?.pendingUrl || '';
    } catch {
      // Ignore lookup errors
    }
  }
  const effectiveBlocked = Array.isArray(blockedDomains)
    ? parseBlockedDomains(blockedDomains)
    : await loadStoredBlockedDomains();
  if (effectiveUrl && isUrlBlocked(effectiveUrl, effectiveBlocked)) {
    throw new Error(formatBlockedDomainError(effectiveUrl, effectiveBlocked));
  }

  try {
    const res = await ext.tabs.sendMessage(tabId, { type: 'BROWSERPILOT_PING' });
    if (res?.ok === true) return;
  } catch {
    // Content script not yet injected; proceed below
  }

  try {
    await ext.scripting.executeScript({
      target: { tabId },
      files: ['content.js'],
    });
  } catch (injectErr) {
    if (ext.permissions?.contains && tabUrl && /^https?:\/\//i.test(tabUrl)) {
      let hasPerm = true;
      try {
        const originPattern = new URL(tabUrl).origin + '/*';
        hasPerm = await ext.permissions.contains({ origins: [originPattern] });
      } catch {
        // Ignore permission probe errors
      }
      if (!hasPerm) {
        throw new Error(
          'Site access permission has not been granted. On Firefox, open Add-ons Manager (about:addons) → BrowserPilot → Permissions and enable "Access your data for all websites", then retry.'
        );
      }
    }
    throw injectErr;
  }
}

function resolveNavigationUrl(rawInput, currentTabUrl) {
  if (typeof rawInput !== 'string') {
    return { ok: false, error: 'Navigation URL must be a non-empty string.' };
  }
  const raw = rawInput.trim();
  if (!raw) {
    return { ok: false, error: 'Navigation URL cannot be empty.' };
  }
  if (/\s/.test(raw)) {
    return { ok: false, error: `Invalid navigation URL: "${raw}".` };
  }

  let parsed;
  try {
    if (
      raw.startsWith('/') ||
      raw.startsWith('./') ||
      raw.startsWith('../') ||
      raw.startsWith('?') ||
      raw.startsWith('#')
    ) {
      if (!currentTabUrl || !/^https?:\/\//i.test(currentTabUrl)) {
        return {
          ok: false,
          error: 'Cannot resolve a relative URL without an active http(s) page.',
        };
      }
      parsed = new URL(raw, currentTabUrl);
    } else if (BARE_HOST_PORT_RE.test(raw)) {
      const scheme = LOCALHOST_PREFIX_RE.test(raw) ? 'http://' : 'https://';
      parsed = new URL(scheme + raw);
    } else if (SCHEME_RE.test(raw)) {
      parsed = new URL(raw);
    } else if (BARE_HOST_RE.test(raw)) {
      const scheme = LOCALHOST_PREFIX_RE.test(raw) ? 'http://' : 'https://';
      parsed = new URL(scheme + raw);
    } else if (currentTabUrl && /^https?:\/\//i.test(currentTabUrl)) {
      parsed = new URL(raw, currentTabUrl);
    } else {
      return { ok: false, error: `Invalid navigation URL: "${raw}".` };
    }
  } catch {
    return { ok: false, error: `Invalid navigation URL: "${raw}".` };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: `Disallowed URL protocol "${parsed.protocol}". Only http:// and https:// URLs are allowed.`,
    };
  }
  if (!parsed.hostname) {
    return { ok: false, error: `Invalid navigation URL (missing hostname): "${raw}".` };
  }

  return { ok: true, url: parsed.href };
}

async function waitForTabLoad(tabId, timeoutMs = 10000, triggerNavigation = null) {
  let timerId = null;
  let onUpdated = null;
  let onRemoved = null;

  try {
    const loadPromise = new Promise((resolve) => {
      let settled = false;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };

      onUpdated = (updatedTabId, changeInfo) => {
        if (updatedTabId !== tabId) return;
        if (changeInfo.status === 'complete') {
          finish({ completed: true, removed: false, timedOut: false });
        }
      };

      onRemoved = (removedTabId) => {
        if (removedTabId !== tabId) return;
        finish({ completed: false, removed: true, timedOut: false });
      };

      ext.tabs?.onUpdated?.addListener(onUpdated);
      ext.tabs?.onRemoved?.addListener(onRemoved);

      timerId = setTimeout(() => {
        finish({ completed: false, removed: false, timedOut: true });
      }, timeoutMs);

      if (typeof triggerNavigation !== 'function' && ext.tabs?.get) {
        Promise.resolve(ext.tabs.get(tabId))
          .then((current) => {
            if (!current || current.id == null) {
              finish({ completed: false, removed: true, timedOut: false });
              return;
            }
            const currentUrl = current.url || '';
            const hasPending = Boolean(current.pendingUrl && current.pendingUrl !== currentUrl);
            if (
              current.status === 'complete' &&
              !hasPending &&
              currentUrl &&
              currentUrl !== 'about:blank'
            ) {
              finish({ completed: true, removed: false, timedOut: false });
            }
          })
          .catch(() => {
            finish({ completed: false, removed: true, timedOut: false });
          });
      }
    });

    if (typeof triggerNavigation === 'function') {
      await triggerNavigation();
    }

    return await loadPromise;
  } finally {
    if (timerId !== null) clearTimeout(timerId);
    if (onUpdated) ext.tabs?.onUpdated?.removeListener(onUpdated);
    if (onRemoved) ext.tabs?.onRemoved?.removeListener(onRemoved);
  }
}

async function navigateAndWait(tabId, targetUrl, currentUrl, timeoutMs = 10000) {
  let isSameDocumentHash = false;
  try {
    if (currentUrl && /^https?:\/\//i.test(currentUrl)) {
      const prev = new URL(currentUrl);
      const next = new URL(targetUrl);
      isSameDocumentHash =
        prev.origin === next.origin &&
        prev.pathname === next.pathname &&
        prev.search === next.search &&
        prev.hash !== next.hash;
    }
  } catch {
    // Ignore URL comparison errors
  }

  if (isSameDocumentHash) {
    await ext.tabs.update(tabId, { url: targetUrl });
    return { completed: true, removed: false, timedOut: false };
  }

  return waitForTabLoad(tabId, timeoutMs, () => ext.tabs.update(tabId, { url: targetUrl }));
}

function clearOperatingOverlayQuietly(tabId) {
  if (!isValidTabId(tabId)) return;
  teardownMainWorldDiagnosticsQuietly(tabId);
  try {
    Promise.resolve(
      ext.tabs.sendMessage(tabId, {
        type: 'BROWSERPILOT_OPERATING_UI',
        active: false,
        actionText: '',
      })
    ).catch(() => {});
  } catch {
    // Ignore errors when tab or content script is already gone
  }
}

async function resolveScopeRootTab(runCtx) {
  const { tab, tabClosed, error } = await resolveTargetTab(runCtx.rootTabId);
  if (!tab) {
    return {
      tab: null,
      ...(tabClosed ? { tabClosed: true } : {}),
      error: error || 'Target tab was closed.',
    };
  }
  return { tab, error: null };
}

async function handleListTabs(runCtx) {
  const rootResult = await resolveScopeRootTab(runCtx);
  if (!rootResult.tab) {
    return {
      ok: false,
      ...(rootResult.tabClosed ? { tabClosed: true } : {}),
      error: rootResult.error,
    };
  }

  const rootTab = rootResult.tab;
  const blockedDomains = await getEffectiveBlockedDomains(runCtx.blockedDomains);
  const queryFilter =
    rootTab.windowId != null ? { windowId: rootTab.windowId } : { currentWindow: true };
  const rawTabs = await ext.tabs.query(queryFilter);
  const currentTargetTabId = runCtx.targetTabId ?? rootTab.id;

  const tabs = [];
  if (Array.isArray(rawTabs)) {
    for (const t of rawTabs) {
      if (!t || !isValidTabId(t.id)) continue;
      const url = t.url || t.pendingUrl || '';
      if (!isNormalWebUrl(url)) continue;
      if (isUrlBlocked(url, blockedDomains)) continue;
      tabs.push({
        tabId: t.id,
        title: truncateText(t.title || '', MAX_TAB_TITLE_LEN),
        url: truncateText(url, MAX_TAB_URL_LEN),
        active: Boolean(t.active),
        isTarget: t.id === currentTargetTabId,
        agentOwned: runCtx.ownedTabIds.has(t.id),
        allowed:
          t.id === rootTab.id || runCtx.ownedTabIds.has(t.id) || runCtx.allowedTabIds.has(t.id),
      });
      if (tabs.length >= MAX_LISTED_TABS) break;
    }
  }

  return {
    ok: true,
    targetTabId: currentTargetTabId,
    tabs,
  };
}

async function handleOpenTab(args, runCtx) {
  if (runCtx.ownedTabIds.size >= MAX_AGENT_OWNED_TABS) {
    return {
      ok: false,
      error: `Maximum of ${MAX_AGENT_OWNED_TABS} agent-owned open tabs per run reached. Close an existing tab before opening a new one.`,
    };
  }

  const rootResult = await resolveScopeRootTab(runCtx);
  if (!rootResult.tab) {
    return {
      ok: false,
      ...(rootResult.tabClosed ? { tabClosed: true } : {}),
      error: rootResult.error,
    };
  }
  const rootTab = rootResult.tab;

  let targetTab = rootTab;
  if (isValidTabId(runCtx.targetTabId) && runCtx.targetTabId !== rootTab.id) {
    try {
      const candidate = await ext.tabs.get(runCtx.targetTabId);
      if (candidate && isValidTabId(candidate.id)) {
        targetTab = candidate;
      }
    } catch {
      // Fall back to rootTab if previous target tab was closed
    }
  }

  const baseUrl = targetTab.url || targetTab.pendingUrl || rootTab.url || rootTab.pendingUrl || '';
  const resolved = resolveNavigationUrl(args?.url, baseUrl);
  if (!resolved.ok) {
    return { ok: false, error: resolved.error };
  }

  const blockedDomains = await getEffectiveBlockedDomains(runCtx.blockedDomains);
  if (isUrlBlocked(resolved.url, blockedDomains)) {
    return {
      ok: false,
      blocked: true,
      error: formatBlockedDomainError(resolved.url, blockedDomains),
    };
  }

  const createProps = {
    url: resolved.url,
    active: args?.focus === true,
  };
  if (rootTab.windowId != null) {
    createProps.windowId = rootTab.windowId;
  }
  const anchorTab = targetTab.windowId === rootTab.windowId ? targetTab : rootTab;
  if (typeof anchorTab.index === 'number' && Number.isInteger(anchorTab.index) && anchorTab.index >= 0) {
    createProps.index = anchorTab.index + 1;
  }

  const created = await ext.tabs.create(createProps);
  if (!created || !isValidTabId(created.id)) {
    return { ok: false, error: 'Failed to create new browser tab.' };
  }

  const loadOutcome = await waitForTabLoad(created.id, 10000);
  if (loadOutcome.removed) {
    return {
      ok: false,
      error: 'Opened tab was closed before it finished loading.',
    };
  }

  let finalTab = created;
  try {
    const refreshed = await ext.tabs.get(created.id);
    if (refreshed && isValidTabId(refreshed.id)) {
      finalTab = refreshed;
    }
  } catch {
    return {
      ok: false,
      error: 'Opened tab was closed before it finished loading.',
    };
  }

  const finalUrl = finalTab.url || finalTab.pendingUrl || resolved.url;
  if (isUrlBlocked(finalUrl, blockedDomains)) {
    return {
      ok: false,
      blocked: true,
      error: formatBlockedDomainError(finalUrl, blockedDomains),
    };
  }

  return {
    ok: true,
    tabId: finalTab.id,
    url: finalUrl,
    title: finalTab.title || '',
    ...(loadOutcome.timedOut ? { loadTimedOut: true } : {}),
  };
}

async function handleSwitchTab(args, runCtx) {
  const requestedTabId = args?.tabId;
  if (!isValidTabId(requestedTabId)) {
    return { ok: false, error: 'switch_tab requires a valid numeric tabId.' };
  }

  const rootResult = await resolveScopeRootTab(runCtx);
  if (!rootResult.tab) {
    return {
      ok: false,
      ...(rootResult.tabClosed ? { tabClosed: true } : {}),
      error: rootResult.error,
    };
  }
  const rootTab = rootResult.tab;

  let targetTab = null;
  try {
    targetTab = await ext.tabs.get(requestedTabId);
  } catch {
    return {
      ok: false,
      ...(requestedTabId === runCtx.targetTabId ? { tabClosed: true } : {}),
      error: `Tab ${requestedTabId} does not exist or was closed.`,
    };
  }
  if (!targetTab || !isValidTabId(targetTab.id)) {
    return {
      ok: false,
      ...(requestedTabId === runCtx.targetTabId ? { tabClosed: true } : {}),
      error: `Tab ${requestedTabId} does not exist or was closed.`,
    };
  }

  if (rootTab.windowId != null && targetTab.windowId !== rootTab.windowId) {
    return { ok: false, error: 'Cannot switch to a tab in a different browser window.' };
  }

  const targetUrl = targetTab.url || targetTab.pendingUrl || '';
  if (!isNormalWebUrl(targetUrl)) {
    return { ok: false, error: 'Cannot switch to a restricted or non-web browser page.' };
  }

  const blockedDomains = await getEffectiveBlockedDomains(runCtx.blockedDomains);
  if (isUrlBlocked(targetUrl, blockedDomains)) {
    return {
      ok: false,
      blocked: true,
      error: formatBlockedDomainError(targetUrl, blockedDomains),
    };
  }

  if (args?.focus === true) {
    await ext.tabs.update(targetTab.id, { active: true });
  }

  return {
    ok: true,
    tabId: targetTab.id,
    url: targetUrl,
    title: targetTab.title || '',
  };
}

async function handleCloseTab(args, runCtx) {
  const requestedTabId = args?.tabId;
  if (!isValidTabId(requestedTabId)) {
    return { ok: false, error: 'close_tab requires a valid numeric tabId.' };
  }

  if (requestedTabId === runCtx.rootTabId || !runCtx.ownedTabIds.has(requestedTabId)) {
    return {
      ok: false,
      error: 'Only tabs opened by the agent during this run can be closed.',
    };
  }

  clearOperatingOverlayQuietly(requestedTabId);

  try {
    await ext.tabs.remove(requestedTabId);
  } catch (err) {
    return {
      ok: false,
      ...(requestedTabId === runCtx.targetTabId && isTabClosedError(err)
        ? { tabClosed: true }
        : {}),
      error: err?.message || `Unable to close tab ${requestedTabId}.`,
    };
  }

  const nextTargetTabId =
    requestedTabId === runCtx.targetTabId ? runCtx.rootTabId : runCtx.targetTabId;

  return {
    ok: true,
    closedTabId: requestedTabId,
    targetTabId: nextTargetTabId,
  };
}

// Panel port lifecycle: clear operating overlays automatically if the panel closes mid-run
if (ext.runtime?.onConnect) {
  ext.runtime.onConnect.addListener((port) => {
    if (port.name !== 'browserpilot-panel') return;
    if (port.sender && !isPanelSender(port.sender)) {
      try {
        port.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      return;
    }

    let pinnedTabIds = new Set();

    port.onMessage.addListener((msg) => {
      if (msg?.type === 'BROWSERPILOT_PIN_TABS') {
        pinnedTabIds = new Set();
        if (Array.isArray(msg.tabIds)) {
          for (const id of msg.tabIds) {
            if (isValidTabId(id)) {
              pinnedTabIds.add(id);
            }
          }
        }
        return;
      }

      if (msg?.type === 'BROWSERPILOT_PIN_TAB') {
        pinnedTabIds = new Set();
        if (isValidTabId(msg.tabId)) {
          pinnedTabIds.add(msg.tabId);
        }
      }
    });

    port.onDisconnect.addListener(() => {
      if (pinnedTabIds.size > 0) {
        const tabsToClear = Array.from(pinnedTabIds);
        pinnedTabIds.clear();
        for (const tabId of tabsToClear) {
          clearOperatingOverlayQuietly(tabId);
        }
      }
    });
  });
}

ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const type = message?.type;
  if (
    type !== 'BROWSERPILOT_GET_ACTIVE_TAB' &&
    type !== 'BROWSERPILOT_SET_OPERATING' &&
    type !== 'BROWSERPILOT_EXEC_TOOL'
  ) {
    return;
  }

  if (!isPanelSender(sender)) {
    sendResponse({ ok: false, error: 'Unauthorized message sender.' });
    return false;
  }

  if (type === 'BROWSERPILOT_GET_ACTIVE_TAB') {
    (async () => {
      try {
        const tab = await getActiveTab();
        if (!tab || tab.id == null) {
          sendResponse({ ok: false, error: 'No active web tab found.' });
          return;
        }
        sendResponse({
          ok: true,
          tab: {
            id: tab.id,
            title: tab.title || '',
            url: tab.url || tab.pendingUrl || '',
          },
        });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err?.message || 'Unable to query active browser tab.',
        });
      }
    })();
    return true;
  }

  if (type === 'BROWSERPILOT_SET_OPERATING') {
    (async () => {
      try {
        const { tab, tabClosed, error } = await resolveTargetTab(message.tabId);
        if (!tab) {
          sendResponse({
            ok: false,
            ...(tabClosed ? { tabClosed: true } : {}),
            error: error || 'No active web tab found.',
          });
          return;
        }
        const active = Boolean(message.active);
        const tabUrl = tab.url || tab.pendingUrl || '';
        if (active) {
          const blockedDomains = await getEffectiveBlockedDomains(message.blockedDomains);
          if (isUrlBlocked(tabUrl, blockedDomains)) {
            sendResponse({
              ok: false,
              blocked: true,
              error: formatBlockedDomainError(tabUrl, blockedDomains),
            });
            return;
          }
          await ensureContentScript(tab.id, tabUrl, blockedDomains);
        } else {
          teardownMainWorldDiagnosticsQuietly(tab.id);
        }
        const uiMsg = {
          type: 'BROWSERPILOT_OPERATING_UI',
          active,
          actionText: message.actionText || '',
        };
        if (active && typeof message.mode === 'string' && message.mode) {
          uiMsg.mode = message.mode;
        }
        if (active && message.diagnostics && typeof message.diagnostics === 'object') {
          const diagCheck = checkDiagnosticsAllowed(tabUrl, message.diagnostics);
          uiMsg.diagnosticsEnabled = diagCheck.allowed;
          if (message.resetDiagnostics === true) {
            uiMsg.resetDiagnostics = true;
          }
          if (diagCheck.allowed) {
            await installMainWorldDiagnostics(tab.id, message.resetDiagnostics === true);
          } else {
            teardownMainWorldDiagnosticsQuietly(tab.id);
          }
        }
        await ext.tabs.sendMessage(tab.id, uiMsg);
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({
          ok: false,
          ...(isTabClosedError(err) ? { tabClosed: true } : {}),
          error: isTabClosedError(err)
            ? 'Target tab was closed.'
            : err?.message || 'Unable to update operating overlay.',
        });
      }
    })();
    return true;
  }

  if (type === 'BROWSERPILOT_EXEC_TOOL') {
    (async () => {
      try {
        const toolName = message.toolName;
        const args = message.args || {};

        if (
          toolName === 'list_tabs' ||
          toolName === 'open_tab' ||
          toolName === 'switch_tab' ||
          toolName === 'close_tab'
        ) {
          const runCtx = normalizeRunContext(message.runContext, message.tabId);
          if (toolName === 'list_tabs') {
            sendResponse(await handleListTabs(runCtx));
            return;
          }
          if (toolName === 'open_tab') {
            sendResponse(await handleOpenTab(args, runCtx));
            return;
          }
          if (toolName === 'switch_tab') {
            sendResponse(await handleSwitchTab(args, runCtx));
            return;
          }
          if (toolName === 'close_tab') {
            sendResponse(await handleCloseTab(args, runCtx));
            return;
          }
        }

        const { tab, tabClosed, error } = await resolveTargetTab(message.tabId);
        if (!tab) {
          sendResponse({
            ok: false,
            ...(tabClosed ? { tabClosed: true } : {}),
            error: error || 'No active web tab found.',
          });
          return;
        }

        const tabUrl = tab.url || tab.pendingUrl || '';
        const runCtx = normalizeRunContext(message.runContext, message.tabId);
        const blockedDomains = await getEffectiveBlockedDomains(runCtx.blockedDomains);

        if (toolName === 'navigate_tab') {
          const resolved = resolveNavigationUrl(args?.url, tabUrl);
          if (!resolved.ok) {
            sendResponse({ ok: false, error: resolved.error });
            return;
          }

          if (isUrlBlocked(resolved.url, blockedDomains)) {
            sendResponse({
              ok: false,
              blocked: true,
              error: formatBlockedDomainError(resolved.url, blockedDomains),
            });
            return;
          }

          const loadOutcome = await navigateAndWait(tab.id, resolved.url, tabUrl, 10000);
          if (loadOutcome.removed) {
            sendResponse({
              ok: false,
              tabClosed: true,
              error: 'Target tab was closed.',
            });
            return;
          }

          sendResponse({
            ok: true,
            navigatedTo: resolved.url,
            ...(loadOutcome.timedOut ? { loadTimedOut: true } : {}),
          });
          return;
        }

        if (isUrlBlocked(tabUrl, blockedDomains)) {
          sendResponse({
            ok: false,
            blocked: true,
            error: formatBlockedDomainError(tabUrl, blockedDomains),
          });
          return;
        }

        let toolArgs = args;
        if (toolName === 'get_page_diagnostics') {
          const diagCheck = checkDiagnosticsAllowed(tabUrl, runCtx.diagnostics);
          if (!diagCheck.allowed) {
            sendResponse({ ok: false, error: diagCheck.error });
            return;
          }
          const mainWorldDiagnostics = await readMainWorldDiagnostics(
            tab.id,
            Boolean(args?.clear)
          );
          if (!mainWorldDiagnostics) {
            await installMainWorldDiagnostics(tab.id, false);
          }
          toolArgs = { ...args, _mainWorldDiagnostics: mainWorldDiagnostics };
        }

        await ensureContentScript(tab.id, tabUrl, blockedDomains);

        const mayTriggerNavigation =
          toolName === 'click_element' ||
          (toolName === 'type_text' && Boolean(args?.pressEnter));

        let result;
        try {
          result = await ext.tabs.sendMessage(tab.id, {
            type: 'BROWSERPILOT_DOM_ACTION',
            toolName,
            args: toolArgs,
          });
        } catch (sendErr) {
          if (mayTriggerNavigation && isNavigationPortClosedError(sendErr)) {
            sendResponse({
              ok: true,
              navigated: true,
              message:
                'Action triggered page navigation; call get_page_context to inspect the new page.',
            });
            return;
          }
          throw sendErr;
        }

        sendResponse(result ?? { ok: false, error: 'No response from content script.' });
      } catch (err) {
        if (isTabClosedError(err)) {
          sendResponse({
            ok: false,
            tabClosed: true,
            error: 'Target tab was closed.',
          });
          return;
        }
        sendResponse({
          ok: false,
          error:
            err && err.message
              ? err.message
              : 'Unable to access active tab (internal browser pages like chrome:// or about: are restricted).',
        });
      }
    })();
    return true;
  }
});
