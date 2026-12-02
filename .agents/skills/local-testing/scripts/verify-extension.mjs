#!/usr/bin/env node
// Zero-dependency local verification suite for BrowserPilot.
// Runs syntax checks, cross-browser build & path-traversal safety checks,
// dist/ manifest & icon integrity checks, cross-file contract checks, and
// Node VM behavioral smoke tests for background.js and content.js.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../../../..');

const results = [];

async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err });
    console.error(`FAIL  ${name}\n      ${err?.stack || err}`);
  }
}

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function readPngDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buf.length >= 24 && buf.subarray(0, 8).equals(sig), `Invalid PNG signature: ${filePath}`);
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR', `Missing IHDR chunk: ${filePath}`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

// 1. Syntax checks
await check('JS syntax checks (node --check)', () => {
  for (const file of ['background.js', 'content.js', 'sidepanel.js', 'scripts/build.mjs']) {
    execFileSync(process.execPath, ['--check', path.join(ROOT, file)], { stdio: 'pipe' });
  }
});

// 2. Cross-browser build & target safety
await check('Cross-browser build (node scripts/build.mjs)', () => {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts/build.mjs')], { cwd: ROOT, stdio: 'pipe' });
});

await check('Build script rejects traversal/unknown targets with no side effects', () => {
  const sentinel = path.join(ROOT, 'dist', '..', '.verify-sentinel');
  let failed = false;
  try {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts/build.mjs'), '../.verify-sentinel'], {
      cwd: ROOT,
      stdio: 'pipe',
    });
  } catch (err) {
    failed = err.status !== 0;
  }
  assert.ok(failed, 'Expected invalid build target to exit with non-zero code');
  assert.ok(!fs.existsSync(sentinel), 'Invalid target created filesystem side effects');
});

// 3. Dist bundle & manifest/icon integrity
await check('dist/{chrome,firefox,safari} manifests, icons, and file sync', () => {
  const syncedFiles = ['background.js', 'content.js', 'sidepanel.html', 'sidepanel.css', 'sidepanel.js'];
  for (const target of ['chrome', 'firefox', 'safari']) {
    const dir = path.join(ROOT, 'dist', target);
    const manifestPath = path.join(dir, 'manifest.json');
    assert.ok(fs.existsSync(manifestPath), `Missing ${manifestPath}`);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.manifest_version, 3, `${target}: expected MV3`);
    assert.equal(manifest.content_scripts, undefined, `${target}: static content_scripts should not be declared`);

    if (target === 'chrome') {
      assert.ok(manifest.side_panel?.default_path === 'sidepanel.html', 'chrome: missing side_panel');
      assert.equal(manifest.background?.service_worker, 'background.js', 'chrome: missing service_worker');
    } else if (target === 'firefox') {
      assert.equal(manifest.side_panel, undefined, 'firefox: should strip side_panel');
      assert.ok(!manifest.permissions?.includes('sidePanel'), 'firefox: should strip sidePanel permission');
      assert.equal(manifest.sidebar_action?.default_panel, 'sidepanel.html', 'firefox: missing sidebar_action');
      assert.deepEqual(manifest.background?.scripts, ['background.js'], 'firefox: missing background.scripts');
      assert.ok(manifest.browser_specific_settings?.gecko?.id, 'firefox: missing gecko id');
    } else if (target === 'safari') {
      assert.equal(manifest.side_panel, undefined, 'safari: should strip side_panel');
      assert.deepEqual(manifest.background?.scripts, ['background.js'], 'safari: missing background.scripts');
      assert.equal(manifest.background?.persistent, false, 'safari: background.persistent must be false');
    }

    // Verify icons exist and match declared sizes
    assert.ok(manifest.icons && Object.keys(manifest.icons).length > 0, `${target}: missing icons`);
    for (const [sizeStr, relIcon] of Object.entries(manifest.icons)) {
      const iconPath = path.join(dir, relIcon);
      assert.ok(fs.existsSync(iconPath), `${target}: missing icon ${relIcon}`);
      const { width, height } = readPngDimensions(iconPath);
      const expected = Number(sizeStr);
      assert.equal(width, expected, `${target}: ${relIcon} width mismatch`);
      assert.equal(height, expected, `${target}: ${relIcon} height mismatch`);
    }

    // Byte-for-byte sync with repo root
    for (const file of syncedFiles) {
      const src = fs.readFileSync(path.join(ROOT, file));
      const dst = fs.readFileSync(path.join(dir, file));
      assert.ok(src.equals(dst), `${target}: ${file} is out of sync with repo root`);
    }
  }
});

// 4. Static contract & CSP checks
await check('Cross-file tool, message, shim, and MV3 CSP contracts', () => {
  const bg = readRepoFile('background.js');
  const content = readRepoFile('content.js');
  const sidepanelJs = readRepoFile('sidepanel.js');
  const sidepanelHtml = readRepoFile('sidepanel.html');
  const readme = readRepoFile('README.md');

  // Cross-browser shim in all scripts
  for (const [label, src] of [
    ['background.js', bg],
    ['content.js', content],
    ['sidepanel.js', sidepanelJs],
  ]) {
    assert.ok(
      src.includes('globalThis.browser ?? globalThis.chrome'),
      `${label}: missing cross-browser ext shim`,
    );
  }

  // MV3 CSP: no inline scripts or inline on*= event handlers
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(sidepanelHtml), 'sidepanel.html contains an inline <script>');
  assert.ok(!/\son[a-z]+\s*=/i.test(sidepanelHtml), 'sidepanel.html contains an inline on*= event handler');

  // Every declared tool in TOOLS must be handled in background.js or content.js and documented in README.md
  const toolsBlockMatch = sidepanelJs.match(/const TOOLS = \[([\s\S]*?)\n\];/);
  assert.ok(toolsBlockMatch, 'Could not locate const TOOLS = [...] in sidepanel.js');
  const declaredTools = [...toolsBlockMatch[1].matchAll(/^\s{4}name:\s*'([^']+)'/gm)].map((m) => m[1]);
  assert.ok(declaredTools.length >= 12, `Expected >= 12 tools (including multi-tab tools), found ${declaredTools.length}`);

  for (const requiredTool of ['list_tabs', 'open_tab', 'switch_tab', 'close_tab']) {
    assert.ok(declaredTools.includes(requiredTool), `Multi-tab tool '${requiredTool}' missing from TOOLS in sidepanel.js`);
  }

  for (const tool of declaredTools) {
    const handled =
      content.includes(`case '${tool}':`) ||
      bg.includes(`toolName === '${tool}'`) ||
      bg.includes(`case '${tool}':`);
    assert.ok(handled, `Tool '${tool}' declared in sidepanel.js is not handled in background.js or content.js`);
    assert.ok(readme.includes(tool), `Tool '${tool}' is not documented in README.md`);
  }

  // Every BROWSERPILOT_* message type must appear in at least 2 files (sender + receiver)
  const msgTypes = new Set([
    ...[...bg.matchAll(/BROWSERPILOT_[A-Z_]+/g)].map((m) => m[0]),
    ...[...content.matchAll(/BROWSERPILOT_[A-Z_]+/g)].map((m) => m[0]),
    ...[...sidepanelJs.matchAll(/BROWSERPILOT_[A-Z_]+/g)].map((m) => m[0]),
  ]);
  for (const msgType of msgTypes) {
    // Legacy single-tab port message is intentionally kept in background.js for backward compatibility
    if (msgType === 'BROWSERPILOT_PIN_TAB') continue;
    const filesUsing = [bg, content, sidepanelJs].filter((s) => s.includes(msgType)).length;
    assert.ok(filesUsing >= 2, `Message type ${msgType} only appears in 1 file (possible broken contract)`);
  }
});

// 5. Behavioral VM smoke test: background.js
await check('background.js VM smoke tests (sender guard, URL validation, multi-tab tools, disconnect cleanup)', async () => {
  const bgSource = readRepoFile('background.js');
  const sentMessages = [];
  let onMessageListener = null;
  let onConnectListener = null;
  let updatedTabUrl = null;
  let tabUpdatedListener = null;
  let nextTabId = 100;

  const tabsMap = new Map([
    [42, { id: 42, url: 'https://example.com/start', title: 'Example', windowId: 1, index: 0, active: true }],
    [43, { id: 43, url: 'https://example.com/user-tab', title: 'User Tab', windowId: 1, index: 1, active: false }],
    [44, { id: 44, url: 'chrome://extensions', title: 'Extensions', windowId: 1, index: 2, active: false }],
    [45, { id: 45, url: 'https://other-window.example/', title: 'Other Window', windowId: 2, index: 0, active: true }],
  ]);

  const mockExt = {
    runtime: {
      id: 'ext-test-id',
      getURL: (p) => `chrome-extension://ext-test-id/${p}`,
      onInstalled: { addListener: () => {} },
      onMessage: {
        addListener: (fn) => {
          onMessageListener = fn;
        },
      },
      onConnect: {
        addListener: (fn) => {
          onConnectListener = fn;
        },
      },
    },
    action: { onClicked: { addListener: () => {} } },
    windows: {
      WINDOW_ID_NONE: -1,
      onFocusChanged: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
      get: async (id) => ({ id: id ?? 1, type: 'normal' }),
    },
    tabs: {
      onUpdated: {
        addListener: (fn) => {
          tabUpdatedListener = fn;
        },
        removeListener: () => {
          tabUpdatedListener = null;
        },
      },
      onRemoved: { addListener: () => {}, removeListener: () => {} },
      get: async (id) => {
        const tab = tabsMap.get(id);
        if (!tab) throw new Error(`No tab with id: ${id}.`);
        return { ...tab };
      },
      query: async (q = {}) => {
        let list = [...tabsMap.values()];
        if (typeof q.windowId === 'number') list = list.filter((t) => t.windowId === q.windowId);
        if (typeof q.active === 'boolean') list = list.filter((t) => t.active === q.active);
        return list.map((t) => ({ ...t }));
      },
      create: async (props = {}) => {
        const id = nextTabId++;
        const tab = {
          id,
          url: props.url || 'about:blank',
          title: 'Opened Tab',
          status: 'complete',
          windowId: props.windowId ?? 1,
          index: props.index ?? tabsMap.size,
          active: Boolean(props.active),
        };
        tabsMap.set(id, tab);
        queueMicrotask(() => tabUpdatedListener?.(id, { status: 'complete' }));
        return { ...tab };
      },
      update: async (id, props = {}) => {
        const tab = tabsMap.get(id);
        if (!tab) throw new Error(`No tab with id: ${id}.`);
        if (props.url) {
          tab.url = props.url;
          updatedTabUrl = props.url;
          queueMicrotask(() => tabUpdatedListener?.(id, { status: 'complete' }));
        }
        if (typeof props.active === 'boolean') tab.active = props.active;
        return { ...tab };
      },
      remove: async (id) => {
        if (!tabsMap.has(id)) throw new Error(`No tab with id: ${id}.`);
        tabsMap.delete(id);
      },
      sendMessage: async (tabId, msg) => {
        sentMessages.push({ tabId, msg });
        if (msg.type === 'BROWSERPILOT_PING') return { ok: true };
        if (msg.type === 'BROWSERPILOT_DOM_ACTION' && msg.toolName === 'click_element') {
          throw new Error('The message port closed before a response was received.');
        }
        return { ok: true };
      },
    },
    scripting: { executeScript: async () => {} },
    permissions: { contains: async () => true },
  };

  const sandbox = {
    globalThis: {},
    chrome: mockExt,
    URL,
    Promise,
    Set,
    Map,
    Array,
    Number,
    Error,
    setTimeout,
    clearTimeout,
    console: { log() {}, warn() {}, error() {} },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(bgSource, sandbox, { filename: 'background.js' });
  assert.ok(onMessageListener && onConnectListener, 'Listeners did not register');

  const callMsg = (msg, sender = { id: 'ext-test-id' }) =>
    new Promise((resolve) => {
      const ret = onMessageListener(msg, sender, resolve);
      if (ret === false || ret === undefined) resolve(undefined);
    });

  // Sender guard rejects content scripts
  const denied = await callMsg(
    { type: 'BROWSERPILOT_EXEC_TOOL', tabId: 42, toolName: 'navigate_tab', args: { url: 'https://example.com' } },
    { id: 'ext-test-id', tab: { id: 99, url: 'https://untrusted.example/' } },
  );
  assert.equal(denied?.ok, false, 'Content-script sender should be rejected');

  // Disallowed scheme rejected
  const badUrl = await callMsg({
    type: 'BROWSERPILOT_EXEC_TOOL',
    tabId: 42,
    toolName: 'navigate_tab',
    args: { url: 'javascript:alert(1)' },
  });
  assert.equal(badUrl?.ok, false, 'javascript: URL must be rejected');

  // Relative URL resolved against current tab origin (not https://checkout/)
  const relNav = await callMsg({
    type: 'BROWSERPILOT_EXEC_TOOL',
    tabId: 42,
    toolName: 'navigate_tab',
    args: { url: '/checkout' },
  });
  assert.equal(relNav?.ok, true, 'Relative navigation should succeed');
  assert.equal(updatedTabUrl, 'https://example.com/checkout', 'Relative path must stay on current host');

  // Click triggering navigation port-close recovers cleanly
  const clickNav = await callMsg({
    type: 'BROWSERPILOT_EXEC_TOOL',
    tabId: 42,
    toolName: 'click_element',
    args: { agentId: 'e1' },
  });
  assert.equal(clickNav?.ok, true, 'Navigation port-close after click_element should return ok: true');
  assert.equal(clickNav?.navigated, true, 'Expected navigated: true flag');

  // Multi-tab: list_tabs filters restricted URLs and other windows
  const baseRunContext = { rootTabId: 42, targetTabId: 42, ownedTabIds: [], allowedTabIds: [42] };
  const listed = await callMsg({
    type: 'BROWSERPILOT_EXEC_TOOL',
    tabId: 42,
    runContext: baseRunContext,
    toolName: 'list_tabs',
    args: {},
  });
  assert.equal(listed?.ok, true, 'list_tabs should succeed');
  const listedIds = (listed.tabs || []).map((t) => t.tabId);
  assert.ok(listedIds.includes(42) && listedIds.includes(43), 'list_tabs should include normal web tabs in root window');
  assert.ok(!listedIds.includes(44), 'list_tabs must exclude chrome:// restricted tabs');
  assert.ok(!listedIds.includes(45), 'list_tabs must exclude tabs in other windows');

  // Multi-tab: open_tab validates URL, resolves relative path, and enforces 8-tab cap
  const badOpen = await callMsg({
    type: 'BROWSERPILOT_EXEC_TOOL',
    tabId: 42,
    runContext: baseRunContext,
    toolName: 'open_tab',
    args: { url: 'javascript:alert(1)' },
  });
  assert.equal(badOpen?.ok, false, 'open_tab must reject javascript: URL');

  const opened = await callMsg({
    type: 'BROWSERPILOT_EXEC_TOOL',
    tabId: 42,
    runContext: baseRunContext,
    toolName: 'open_tab',
    args: { url: '/second' },
  });
  assert.equal(opened?.ok, true, 'open_tab with relative URL should succeed');
  assert.equal(opened?.url, 'https://example.com/second', 'open_tab relative URL should resolve against target tab');

  const capOpen = await callMsg({
    type: 'BROWSERPILOT_EXEC_TOOL',
    tabId: 42,
    runContext: { ...baseRunContext, ownedTabIds: [1, 2, 3, 4, 5, 6, 7, 8] },
    toolName: 'open_tab',
    args: { url: '/ninth' },
  });
  assert.equal(capOpen?.ok, false, 'open_tab must reject once 8 agent-owned tabs are already open');

  // Multi-tab: switch_tab rejects restricted tabs and other-window tabs
  const badSwitchRestricted = await callMsg({
    type: 'BROWSERPILOT_EXEC_TOOL',
    tabId: 42,
    runContext: baseRunContext,
    toolName: 'switch_tab',
    args: { tabId: 44 },
  });
  assert.equal(badSwitchRestricted?.ok, false, 'switch_tab must reject restricted chrome:// tab');

  const badSwitchWindow = await callMsg({
    type: 'BROWSERPILOT_EXEC_TOOL',
    tabId: 42,
    runContext: baseRunContext,
    toolName: 'switch_tab',
    args: { tabId: 45 },
  });
  assert.equal(badSwitchWindow?.ok, false, 'switch_tab must reject tab in another window');

  // Multi-tab: close_tab rejects root/user tab and allows owned tab
  const closeRoot = await callMsg({
    type: 'BROWSERPILOT_EXEC_TOOL',
    tabId: 42,
    runContext: { rootTabId: 42, targetTabId: opened.tabId, ownedTabIds: [opened.tabId], allowedTabIds: [42, opened.tabId] },
    toolName: 'close_tab',
    args: { tabId: 42 },
  });
  assert.equal(closeRoot?.ok, false, 'close_tab must reject root tab');

  const closeOwned = await callMsg({
    type: 'BROWSERPILOT_EXEC_TOOL',
    tabId: opened.tabId,
    runContext: { rootTabId: 42, targetTabId: opened.tabId, ownedTabIds: [opened.tabId], allowedTabIds: [42, opened.tabId] },
    toolName: 'close_tab',
    args: { tabId: opened.tabId },
  });
  assert.equal(closeOwned?.ok, true, 'close_tab on agent-owned tab should succeed');
  assert.equal(closeOwned?.targetTabId, 42, 'close_tab on active target should suggest rootTabId');

  // Missing target tab returns tabClosed: true
  const missingTab = await callMsg({
    type: 'BROWSERPILOT_EXEC_TOOL',
    tabId: 9999,
    runContext: baseRunContext,
    toolName: 'get_page_context',
    args: {},
  });
  assert.equal(missingTab?.ok, false, 'Tool on missing tab must return ok: false');
  assert.equal(missingTab?.tabClosed, true, 'Tool on missing tab must return tabClosed: true');

  // Port disconnect clears operating overlay on ALL pinned tabs (BROWSERPILOT_PIN_TABS)
  let portMsgFn = null;
  let portDiscFn = null;
  onConnectListener({
    name: 'browserpilot-panel',
    sender: { id: 'ext-test-id' },
    onMessage: { addListener: (fn) => (portMsgFn = fn) },
    onDisconnect: { addListener: (fn) => (portDiscFn = fn) },
  });
  portMsgFn({ type: 'BROWSERPILOT_PIN_TABS', tabIds: [42, 43] });
  sentMessages.length = 0;
  portDiscFn();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(
    sentMessages.some((m) => m.tabId === 42 && m.msg.type === 'BROWSERPILOT_OPERATING_UI' && m.msg.active === false),
    'Port disconnect did not clear operating overlay on pinned tab 42',
  );
  assert.ok(
    sentMessages.some((m) => m.tabId === 43 && m.msg.type === 'BROWSERPILOT_OPERATING_UI' && m.msg.active === false),
    'Port disconnect did not clear operating overlay on pinned tab 43',
  );
});

// 6. Behavioral VM smoke test: content.js
await check('content.js VM smoke tests (PING, CAPTCHA block, password redaction)', async () => {
  const contentSource = readRepoFile('content.js');
  let onMessageListener = null;

  class FakeElement {
    constructor(tag, attrs = {}) {
      this.nodeType = 1;
      this.isConnected = true;
      this.tagName = tag.toUpperCase();
      this.attrs = { ...attrs };
      this.type = attrs.type || '';
      this.value = attrs.value || '';
      this.name = attrs.name || '';
      this.id = attrs.id || '';
      this.innerText = attrs.text || '';
      this.textContent = attrs.text || '';
      this.style = {};
      this.dataset = {};
      this.children = [];
      this.parentElement = null;
    }
    get attributes() {
      return Object.entries(this.attrs).map(([name, value]) => ({ name, value: String(value) }));
    }
    getRootNode() {
      return doc;
    }
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    }
    removeAttribute(k) {
      delete this.attrs[k];
    }
    matches(sel) {
      if (sel.includes('data-browserpilot-ignore')) return this.attrs['data-browserpilot-ignore'] === 'true';
      if (sel.includes('input')) return this.tagName === 'INPUT';
      return false;
    }
    closest(sel) {
      return this.matches(sel) ? this : null;
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
    getBoundingClientRect() {
      return { width: 120, height: 32, top: 10, left: 10, right: 130, bottom: 42 };
    }
    checkVisibility() {
      return true;
    }
    remove() {}
    appendChild(child) {
      this.children.push(child);
      child.parentElement = this;
      return child;
    }
    attachShadow() {
      const root = new FakeElement('shadow-root');
      root.appendChild = (c) => {
        root.children.push(c);
        return c;
      };
      return root;
    }
    addEventListener() {}
  }

  class FakeHTMLInputElement extends FakeElement {}

  const pwInput = new FakeHTMLInputElement('input', {
    type: 'password',
    name: 'user_pass',
    value: 'super-secret-123',
  });

  const body = new FakeElement('body', { text: 'Sign in form' });
  body.appendChild(pwInput);

  const doc = {
    title: 'Login',
    body,
    documentElement: new FakeElement('html'),
    createElement: (tag) => new FakeElement(tag),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: (sel) => {
      if (sel.includes('input')) return [pwInput];
      return [];
    },
  };

  const sandbox = {
    globalThis: {},
    window: null,
    document: doc,
    location: { href: 'https://example.com/login' },
    innerHeight: 800,
    innerWidth: 1200,
    scrollX: 0,
    scrollY: 0,
    CSS: { escape: (s) => String(s) },
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeHTMLInputElement,
    HTMLTextAreaElement: class extends FakeElement {},
    HTMLSelectElement: class extends FakeElement {},
    HTMLFormElement: class extends FakeElement {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', overflow: 'visible' }),
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    setTimeout,
    clearTimeout,
    Promise,
    Set,
    Map,
    Array,
    Object,
    RegExp,
    Number,
    String,
    Math,
    chrome: {
      runtime: {
        onMessage: {
          addListener: (fn) => {
            onMessageListener = fn;
          },
        },
        sendMessage: () => Promise.resolve(),
      },
    },
    console: { log() {}, warn() {}, error() {} },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(contentSource, sandbox, { filename: 'content.js' });
  assert.ok(onMessageListener, 'content.js did not register onMessage listener');

  const send = (msg) =>
    new Promise((resolve) => {
      const ret = onMessageListener(msg, {}, resolve);
      if (ret === false || ret === undefined) resolve(undefined);
    });

  // PING
  const ping = await send({ type: 'BROWSERPILOT_PING' });
  assert.equal(ping?.ok, true, 'PING must return { ok: true }');

  // CAPTCHA selector click blocked even if element is not found in light DOM
  const captchaBlock = await send({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'click_element',
    args: { selector: '#recaptcha_checkbox' },
  });
  assert.equal(captchaBlock?.ok, false, 'CAPTCHA click must fail');
  assert.equal(captchaBlock?.humanRequired, true, 'CAPTCHA click must set humanRequired: true');

  // Password value redacted in get_page_context
  const ctx = await send({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'get_page_context',
    args: { includeText: true },
  });
  assert.equal(ctx?.ok, true, 'get_page_context must succeed');
  const serialized = JSON.stringify(ctx);
  assert.ok(!serialized.includes('super-secret-123'), 'Plaintext password leaked in get_page_context!');
  assert.equal(ctx.elements?.[0]?.value, '[REDACTED]', 'Non-empty password field must be redacted');
});

// 7. Behavioral VM tests: sidepanel.js (smart DOM context pruning & token usage meter)
await check('sidepanel.js VM tests (smart DOM pruning across providers & token usage parsing/meter)', async () => {
  const sidepanelSource = readRepoFile('sidepanel.js');

  class FakeClassList {
    constructor(initial = []) {
      this._set = new Set(initial);
    }
    add(...cls) {
      for (const c of cls) this._set.add(c);
    }
    remove(...cls) {
      for (const c of cls) this._set.delete(c);
    }
    contains(c) {
      return this._set.has(c);
    }
    toggle(c, force) {
      if (force === undefined) {
        if (this._set.has(c)) this._set.delete(c);
        else this._set.add(c);
      } else if (force) {
        this._set.add(c);
      } else {
        this._set.delete(c);
      }
    }
  }

  class FakeDomEl {
    constructor(id = '') {
      this.id = id;
      this.value = '';
      this.textContent = '';
      this.innerHTML = '';
      this.title = '';
      this.disabled = false;
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.style = {};
      this.attrs = {};
      this.children = [];
      this.classList = new FakeClassList(id === 'token-usage' || id === 'hitl-banner' ? ['hidden'] : []);
    }
    addEventListener() {}
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    }
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    }
    removeAttribute(k) {
      delete this.attrs[k];
    }
    appendChild(child) {
      this.children.push(child);
      return child;
    }
    focus() {}
  }

  const domById = new Map();
  const getEl = (id) => {
    if (!domById.has(id)) domById.set(id, new FakeDomEl(id));
    return domById.get(id);
  };

  const sandbox = {
    globalThis: {},
    window: null,
    document: {
      getElementById: (id) => getEl(id),
      createElement: (tag) => new FakeDomEl(tag),
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    chrome: {
      storage: {
        local: {
          get: async () => ({}),
          set: async () => {},
        },
      },
      runtime: {
        connect: () => ({
          postMessage: () => {},
          onDisconnect: { addListener: () => {} },
        }),
        onMessage: { addListener: () => {} },
        sendMessage: async () => ({ ok: true, tab: { id: 1, title: 'Test', url: 'https://example.com' } }),
      },
      tabs: {
        onActivated: { addListener: () => {} },
        onUpdated: { addListener: () => {} },
      },
    },
    URL,
    Promise,
    Set,
    Map,
    Array,
    Object,
    RegExp,
    Number,
    String,
    Math,
    JSON,
    Date,
    AbortController,
    setTimeout,
    clearTimeout,
    console: { log() {}, warn() {}, error() {} },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window.addEventListener = () => {};

  // Expose top-level helper functions for direct testing inside the VM
  const instrumented = `${sidepanelSource}\n;globalThis.__bpTestExports = {
    summarizePageContextResult,
    pruneGeminiContents,
    pruneAnthropicMessages,
    pruneOpenAIMessages,
    pruneProviderMessages,
    extractTokenUsage,
    createTokenUsageState,
    accumulateTokenUsage,
    formatTokenCount,
    formatTokenUsageSummary,
    renderTokenUsage,
  };`;
  vm.runInNewContext(instrumented, sandbox, { filename: 'sidepanel.js' });
  const api = sandbox.__bpTestExports;
  assert.ok(api && typeof api.pruneProviderMessages === 'function', 'Expected pruning helpers in sidepanel.js');
  assert.ok(typeof api.extractTokenUsage === 'function', 'Expected token usage helpers in sidepanel.js');

  const makePageCtx = (n, extra = {}) => ({
    ok: true,
    url: `https://example.com/page-${n}`,
    title: `Page ${n}`,
    elements: [
      { id: `e${n}1`, tag: 'button', text: `Btn ${n}` },
      { id: `e${n}2`, tag: 'input', name: `field_${n}` },
    ],
    textPreview: `Body text for page ${n}`.repeat(10),
    ...extra,
  });

  // Seed visible chat log to verify pruning never mutates it
  const chatLogEl = getEl('chat-log');
  chatLogEl.innerHTML = '<div class="msg">Existing chat transcript</div>';

  // --- (a) Gemini pruning ---
  const geminiContents = [
    { role: 'user', parts: [{ text: 'Inspect pages' }] },
    { role: 'model', parts: [{ functionCall: { id: 'g1', name: 'get_page_context', args: {} } }] },
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'g1',
            name: 'get_page_context',
            response: {
              result: makePageCtx(1, {
                humanVerificationRequired: true,
                humanVerificationReason: 'CAPTCHA visible',
                humanVerificationType: 'recaptcha',
              }),
            },
          },
        },
      ],
    },
    { role: 'model', parts: [{ functionCall: { id: 'g_err', name: 'get_page_context', args: {} } }] },
    {
      role: 'user',
      parts: [{ functionResponse: { id: 'g_err', name: 'get_page_context', response: { result: { ok: false, error: 'Restricted tab' } } } }],
    },
    { role: 'model', parts: [{ functionCall: { id: 'g2', name: 'get_page_context', args: {} } }] },
    { role: 'user', parts: [{ functionResponse: { id: 'g2', name: 'get_page_context', response: { result: makePageCtx(2) } } }] },
    { role: 'model', parts: [{ functionCall: { id: 'g_click', name: 'click_element', args: { agentId: 'e21' } } }] },
    { role: 'user', parts: [{ functionResponse: { id: 'g_click', name: 'click_element', response: { result: { ok: true, clicked: 'e21' } } } }] },
    { role: 'model', parts: [{ functionCall: { id: 'g3', name: 'get_page_context', args: {} } }] },
    { role: 'user', parts: [{ functionResponse: { id: 'g3', name: 'get_page_context', response: { result: makePageCtx(3) } } }] },
    { role: 'model', parts: [{ functionCall: { id: 'g4', name: 'get_page_context', args: {} } }] },
    { role: 'user', parts: [{ functionResponse: { id: 'g4', name: 'get_page_context', response: { result: makePageCtx(4) } } }] },
  ];
  const geminiSnapshotBefore = JSON.stringify(geminiContents);
  const prunedGemini = api.pruneProviderMessages('gemini', geminiContents);

  // Original array & chat log untouched
  assert.equal(JSON.stringify(geminiContents), geminiSnapshotBefore, 'Gemini pruning must not mutate original contents');
  assert.equal(chatLogEl.innerHTML, '<div class="msg">Existing chat transcript</div>', 'Pruning must not mutate visible chat log');

  // Entry 1 (oldest) compacted with humanVerification metadata preserved & id/name intact
  const g1Resp = prunedGemini[2].parts[0].functionResponse;
  assert.equal(g1Resp.id, 'g1');
  assert.equal(g1Resp.name, 'get_page_context');
  assert.equal(g1Resp.response.result.pruned, true);
  assert.equal(g1Resp.response.result.elementCount, 2);
  assert.equal(g1Resp.response.result.url, 'https://example.com/page-1');
  assert.equal(g1Resp.response.result.elements, undefined);
  assert.equal(g1Resp.response.result.textPreview, undefined);
  assert.equal(g1Resp.response.result.humanVerificationRequired, true);
  assert.equal(g1Resp.response.result.humanVerificationReason, 'CAPTCHA visible');
  assert.equal(g1Resp.response.result.humanVerificationType, 'recaptcha');

  // Error get_page_context untouched
  assert.deepEqual(prunedGemini[4].parts[0].functionResponse.response.result, { ok: false, error: 'Restricted tab' });

  // Entry 2 compacted
  const g2Resp = prunedGemini[6].parts[0].functionResponse.response.result;
  assert.equal(g2Resp.pruned, true);
  assert.equal(g2Resp.elementCount, 2);

  // Non-get_page_context tool untouched
  assert.deepEqual(prunedGemini[8].parts[0].functionResponse.response.result, { ok: true, clicked: 'e21' });

  // Latest 2 (entries 3 and 4) kept verbatim
  assert.equal(prunedGemini[10].parts[0].functionResponse.response.result.pruned, undefined);
  assert.equal(prunedGemini[10].parts[0].functionResponse.response.result.elements.length, 2);
  assert.equal(prunedGemini[12].parts[0].functionResponse.response.result.pruned, undefined);
  assert.equal(prunedGemini[12].parts[0].functionResponse.response.result.elements.length, 2);

  // --- (b) Anthropic pruning ---
  const anthropicMessages = [
    { role: 'user', content: 'Inspect pages' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'get_page_context', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: JSON.stringify(makePageCtx(1)) }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_err', name: 'get_page_context', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_err', is_error: true, content: JSON.stringify({ ok: false, error: 'boom' }) }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_ext', name: 'extract_data', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_ext', content: JSON.stringify({ ok: true, items: ['a'] }) }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_2', name: 'get_page_context', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_2', content: JSON.stringify(makePageCtx(2)) }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_3', name: 'get_page_context', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_3', content: JSON.stringify(makePageCtx(3)) }] },
  ];
  const anthropicSnapshotBefore = JSON.stringify(anthropicMessages);
  const prunedAnthropic = api.pruneProviderMessages('anthropic', anthropicMessages);
  assert.equal(JSON.stringify(anthropicMessages), anthropicSnapshotBefore, 'Anthropic pruning must not mutate original messages');

  const a1Block = prunedAnthropic[2].content[0];
  assert.equal(a1Block.type, 'tool_result');
  assert.equal(a1Block.tool_use_id, 'tu_1');
  const a1Parsed = JSON.parse(a1Block.content);
  assert.equal(a1Parsed.pruned, true);
  assert.equal(a1Parsed.elementCount, 2);
  assert.equal(a1Parsed.elements, undefined);

  // is_error and extract_data untouched
  assert.equal(prunedAnthropic[4].content[0].is_error, true);
  assert.deepEqual(JSON.parse(prunedAnthropic[6].content[0].content), { ok: true, items: ['a'] });

  // Latest 2 (tu_2, tu_3) kept verbatim
  assert.equal(JSON.parse(prunedAnthropic[8].content[0].content).elements.length, 2);
  assert.equal(JSON.parse(prunedAnthropic[10].content[0].content).elements.length, 2);

  // --- (c) OpenAI-compatible pruning ---
  const openaiMessages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'Inspect pages' },
    { role: 'assistant', tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'get_page_context', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'tc_1', content: JSON.stringify(makePageCtx(1)) },
    { role: 'assistant', tool_calls: [{ id: 'tc_2', type: 'function', function: { name: 'get_page_context', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'tc_2', content: JSON.stringify(makePageCtx(2)) },
    { role: 'assistant', tool_calls: [{ id: 'tc_3', type: 'function', function: { name: 'get_page_context', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'tc_3', content: JSON.stringify(makePageCtx(3)) },
  ];
  const openaiSnapshotBefore = JSON.stringify(openaiMessages);
  const prunedOpenAI = api.pruneProviderMessages('openai', openaiMessages);
  assert.equal(JSON.stringify(openaiMessages), openaiSnapshotBefore, 'OpenAI pruning must not mutate original messages');

  assert.equal(prunedOpenAI[3].tool_call_id, 'tc_1');
  const o1Parsed = JSON.parse(prunedOpenAI[3].content);
  assert.equal(o1Parsed.pruned, true);
  assert.equal(o1Parsed.elementCount, 2);
  assert.equal(o1Parsed.elements, undefined);
  assert.equal(JSON.parse(prunedOpenAI[5].content).elements.length, 2);
  assert.equal(JSON.parse(prunedOpenAI[7].content).elements.length, 2);

  // keepRecent = 1 keeps only the latest 1 verbatim
  const prunedOpenAIKeep1 = api.pruneProviderMessages('openai', openaiMessages, 1);
  assert.equal(JSON.parse(prunedOpenAIKeep1[3].content).pruned, true);
  assert.equal(JSON.parse(prunedOpenAIKeep1[5].content).pruned, true);
  assert.equal(JSON.parse(prunedOpenAIKeep1[7].content).elements.length, 2);

  // Repeated fallback tool_call_id ('call_0') across mixed OpenAI turns must not corrupt other tools or skip pruning
  const repeatedIdOpenAI = [
    { role: 'user', content: 'Mixed tools with fallback call_0' },
    { role: 'assistant', tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'extract_data', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call_0', content: JSON.stringify({ ok: true, items: [{ text: 'keep-me' }] }) },
    { role: 'assistant', tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'get_page_context', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call_0', content: JSON.stringify(makePageCtx(1)) },
    { role: 'assistant', tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'get_page_context', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call_0', content: JSON.stringify(makePageCtx(2)) },
    { role: 'assistant', tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'get_page_context', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call_0', content: JSON.stringify(makePageCtx(3)) },
    { role: 'assistant', tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'click_element', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call_0', content: JSON.stringify({ ok: true, clicked: 'e31' }) },
  ];
  const prunedRepeatedOpenAI = api.pruneProviderMessages('openai', repeatedIdOpenAI);
  assert.deepEqual(
    JSON.parse(prunedRepeatedOpenAI[2].content),
    { ok: true, items: [{ text: 'keep-me' }] },
    'Repeated call_0 must not corrupt earlier extract_data result',
  );
  assert.equal(
    JSON.parse(prunedRepeatedOpenAI[4].content).pruned,
    true,
    'Older get_page_context with repeated call_0 must still be pruned even when later click_element reuses call_0',
  );
  assert.equal(JSON.parse(prunedRepeatedOpenAI[6].content).elements.length, 2);
  assert.equal(JSON.parse(prunedRepeatedOpenAI[8].content).elements.length, 2);
  assert.deepEqual(JSON.parse(prunedRepeatedOpenAI[10].content), { ok: true, clicked: 'e31' });

  // Repeated tool_use_id ('tu_0') across mixed Anthropic turns must not corrupt other tools or skip pruning
  const repeatedIdAnthropic = [
    { role: 'user', content: 'Mixed tools with repeated tu_0' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_0', name: 'extract_data', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_0', content: JSON.stringify({ ok: true, items: ['a'] }) }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_0', name: 'get_page_context', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_0', content: JSON.stringify(makePageCtx(1)) }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_0', name: 'get_page_context', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_0', content: JSON.stringify(makePageCtx(2)) }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_0', name: 'get_page_context', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_0', content: JSON.stringify(makePageCtx(3)) }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_0', name: 'click_element', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_0', content: JSON.stringify({ ok: true, clicked: 'e31' }) }] },
  ];
  const prunedRepeatedAnthropic = api.pruneProviderMessages('anthropic', repeatedIdAnthropic);
  assert.deepEqual(JSON.parse(prunedRepeatedAnthropic[2].content[0].content), { ok: true, items: ['a'] });
  assert.equal(JSON.parse(prunedRepeatedAnthropic[4].content[0].content).pruned, true);
  assert.equal(JSON.parse(prunedRepeatedAnthropic[6].content[0].content).elements.length, 2);
  assert.equal(JSON.parse(prunedRepeatedAnthropic[8].content[0].content).elements.length, 2);
  assert.deepEqual(JSON.parse(prunedRepeatedAnthropic[10].content[0].content), { ok: true, clicked: 'e31' });

  // --- (d) Token usage parsing, accumulation & DOM rendering ---
  const geminiUsage = api.extractTokenUsage('gemini', {
    usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 300, totalTokenCount: 1500 },
  });
  assert.deepEqual({ ...geminiUsage }, { promptTokens: 1200, completionTokens: 300, totalTokens: 1500 });

  const anthropicUsage = api.extractTokenUsage('anthropic', {
    usage: { input_tokens: 800, output_tokens: 250 },
  });
  assert.deepEqual({ ...anthropicUsage }, { promptTokens: 800, completionTokens: 250, totalTokens: 1050 });

  const openaiUsage = api.extractTokenUsage('openai', {
    usage: { prompt_tokens: 500, completion_tokens: 100, total_tokens: 600 },
  });
  assert.deepEqual({ ...openaiUsage }, { promptTokens: 500, completionTokens: 100, totalTokens: 600 });

  // Graceful null when usage is absent or malformed
  assert.equal(api.extractTokenUsage('custom', { choices: [] }), null);
  assert.equal(api.extractTokenUsage('gemini', {}), null);
  assert.equal(api.extractTokenUsage('anthropic', { usage: {} }), null);

  // Accumulation + UI rendering + reset
  const usageState = api.createTokenUsageState();
  const tokenEl = getEl('token-usage');
  api.renderTokenUsage(usageState);
  assert.equal(tokenEl.classList.contains('hidden'), true, 'Token meter should stay hidden when no usage reported');

  api.accumulateTokenUsage(usageState, geminiUsage);
  api.accumulateTokenUsage(usageState, anthropicUsage);
  api.accumulateTokenUsage(usageState, null);
  assert.equal(usageState.promptTokens, 2000);
  assert.equal(usageState.completionTokens, 550);
  assert.equal(usageState.totalTokens, 2550);
  assert.equal(usageState.requestsWithUsage, 2);

  api.renderTokenUsage(usageState);
  assert.equal(tokenEl.classList.contains('hidden'), false, 'Token meter should be visible after usage accumulation');
  assert.equal(tokenEl.getAttribute('data-prompt-tokens'), '2000');
  assert.equal(tokenEl.getAttribute('data-completion-tokens'), '550');
  assert.equal(tokenEl.getAttribute('data-total-tokens'), '2550');
  assert.ok(tokenEl.textContent.includes('2.6k') || tokenEl.textContent.includes('2.5k'), `Unexpected token summary: ${tokenEl.textContent}`);
  assert.ok(tokenEl.title.includes('2,000') && tokenEl.title.includes('550') && tokenEl.title.includes('2,550'));

  // Reset hides meter again
  api.renderTokenUsage(api.createTokenUsageState());
  assert.equal(tokenEl.classList.contains('hidden'), true, 'Token meter must hide on reset');
  assert.equal(tokenEl.textContent, '');
  assert.equal(tokenEl.getAttribute('data-total-tokens'), null);
});

// 8. Behavioral VM tests: Developer Diagnostics (Issue #16)
await check('Issue #16 VM tests (defaults, localhost scoping, content.js ring buffer/redaction, tool gating & provider schemas)', async () => {
  const sidepanelSource = readRepoFile('sidepanel.js');
  const bgSource = readRepoFile('background.js');
  const contentSource = readRepoFile('content.js');

  // --- (a) sidepanel.js defaults, localhost hostname check, gating & provider tool schema sync ---
  class FakeClassList {
    constructor(initial = []) {
      this._set = new Set(initial);
    }
    add(...cls) {
      for (const c of cls) this._set.add(c);
    }
    remove(...cls) {
      for (const c of cls) this._set.delete(c);
    }
    contains(c) {
      return this._set.has(c);
    }
    toggle(c, force) {
      if (force === undefined) {
        if (this._set.has(c)) this._set.delete(c);
        else this._set.add(c);
      } else if (force) {
        this._set.add(c);
      } else {
        this._set.delete(c);
      }
    }
  }
  class FakeDomEl {
    constructor(id = '') {
      this.id = id;
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.textContent = '';
      this.innerHTML = '';
      this.title = '';
      this.style = {};
      this.attrs = {};
      this.children = [];
      this.classList = new FakeClassList();
    }
    addEventListener() {}
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    }
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    }
    removeAttribute(k) {
      delete this.attrs[k];
    }
    appendChild(child) {
      this.children.push(child);
      return child;
    }
    focus() {}
  }

  const spDomById = new Map();
  const getSpEl = (id) => {
    if (!spDomById.has(id)) spDomById.set(id, new FakeDomEl(id));
    return spDomById.get(id);
  };
  const spSandbox = {
    globalThis: {},
    window: null,
    document: {
      getElementById: (id) => getSpEl(id),
      createElement: (tag) => new FakeDomEl(tag),
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    chrome: {
      storage: { local: { get: async () => ({}), set: async () => {} } },
      runtime: {
        connect: () => ({ postMessage: () => {}, onDisconnect: { addListener: () => {} } }),
        onMessage: { addListener: () => {} },
        sendMessage: async () => ({ ok: true, tab: { id: 1, title: 'Dev', url: 'http://localhost:3000/' } }),
      },
      tabs: { onActivated: { addListener: () => {} }, onUpdated: { addListener: () => {} } },
    },
    URL,
    Promise,
    Set,
    Map,
    Array,
    Object,
    RegExp,
    Number,
    String,
    Math,
    JSON,
    Date,
    AbortController,
    setTimeout,
    clearTimeout,
    console: { log() {}, warn() {}, error() {} },
  };
  spSandbox.window = spSandbox;
  spSandbox.globalThis = spSandbox;
  spSandbox.window.addEventListener = () => {};

  const instrumentedSp = `${sidepanelSource}\n;globalThis.__diagExports = {
    TOOLS,
    createDefaultConfig,
    normalizeAndMigrateConfig,
    isLocalhostHostname,
    isDiagnosticsAllowedForUrl,
    getActiveTools,
    buildSystemPrompt,
  };`;
  vm.runInNewContext(instrumentedSp, spSandbox, { filename: 'sidepanel.js' });
  const sp = spSandbox.__diagExports;

  // Defaults: disabled by default, localhostOnly enabled by default
  const defaultCfg = sp.createDefaultConfig();
  assert.equal(defaultCfg.developerDiagnostics?.enabled, false, 'Developer Diagnostics must default to disabled (false)');
  assert.equal(defaultCfg.developerDiagnostics?.localhostOnly, true, 'localhostOnly must default to true');

  const normalizedEmpty = sp.normalizeAndMigrateConfig({}).config;
  assert.equal(normalizedEmpty.developerDiagnostics?.enabled, false, 'normalizeAndMigrateConfig({}) must default enabled to false');
  assert.equal(normalizedEmpty.developerDiagnostics?.localhostOnly, true, 'normalizeAndMigrateConfig({}) must default localhostOnly to true');

  const normalizedAllOrigins = sp.normalizeAndMigrateConfig({
    developerDiagnostics: { enabled: true, localhostOnly: false },
  }).config;
  assert.equal(normalizedAllOrigins.developerDiagnostics?.enabled, true);
  assert.equal(normalizedAllOrigins.developerDiagnostics?.localhostOnly, false);

  // Localhost hostname check
  for (const host of ['localhost', 'LOCALHOST', '127.0.0.1', '[::1]', '::1', 'app.localhost']) {
    assert.equal(sp.isLocalhostHostname(host), true, `Expected '${host}' to be recognized as localhost`);
  }
  for (const host of ['example.com', '127.0.0.2', 'evil-localhost.com', 'localhost.evil.com', '']) {
    assert.equal(sp.isLocalhostHostname(host), false, `Expected '${host}' NOT to be recognized as localhost`);
  }

  // URL scoping & gating in sidepanel.js
  assert.equal(
    sp.isDiagnosticsAllowedForUrl('http://localhost:3000/', { enabled: false, localhostOnly: true }).allowed,
    false,
    'Disabled diagnostics must reject even on localhost',
  );
  for (const url of ['http://localhost:3000/app', 'http://127.0.0.1:8080/', 'http://[::1]:5173/']) {
    assert.equal(
      sp.isDiagnosticsAllowedForUrl(url, { enabled: true, localhostOnly: true }).allowed,
      true,
      `Expected ${url} allowed when localhostOnly=true`,
    );
  }
  assert.equal(
    sp.isDiagnosticsAllowedForUrl('https://example.com/app', { enabled: true, localhostOnly: true }).allowed,
    false,
    'Non-local hostname must be blocked when localhostOnly=true',
  );
  assert.equal(
    sp.isDiagnosticsAllowedForUrl('https://example.com/app', { enabled: true, localhostOnly: false }).allowed,
    true,
    'Non-local hostname must be allowed when localhostOnly=false',
  );
  assert.equal(
    sp.isDiagnosticsAllowedForUrl('chrome://extensions', { enabled: true, localhostOnly: false }).allowed,
    false,
    'Restricted chrome:// URL must always be rejected',
  );

  // Tool gating & provider schema sync (Gemini, Anthropic, OpenAI-compatible)
  const diagTool = sp.TOOLS.find((t) => t.name === 'get_page_diagnostics');
  assert.ok(diagTool, 'get_page_diagnostics must be declared in TOOLS');
  assert.equal(diagTool.parameters?.type, 'object');
  assert.equal(diagTool.parameters?.properties?.clear?.type, 'boolean');

  const disabledTools = sp.getActiveTools({ developerDiagnostics: { enabled: false, localhostOnly: true } });
  const enabledTools = sp.getActiveTools({ developerDiagnostics: { enabled: true, localhostOnly: true } });
  assert.ok(!disabledTools.some((t) => t.name === 'get_page_diagnostics'), 'get_page_diagnostics must be omitted when disabled');
  assert.ok(enabledTools.some((t) => t.name === 'get_page_diagnostics'), 'get_page_diagnostics must be included when enabled');

  assert.ok(
    !sp.buildSystemPrompt({ developerDiagnostics: { enabled: false } }).includes('get_page_diagnostics'),
    'System prompt should not advertise get_page_diagnostics when disabled',
  );
  assert.ok(
    sp.buildSystemPrompt({ developerDiagnostics: { enabled: true } }).includes('get_page_diagnostics'),
    'System prompt should mention get_page_diagnostics when enabled',
  );

  // Verify all 3 provider adapters map activeTools (and not hardcoded TOOLS)
  assert.ok(sidepanelSource.includes('const geminiFunctionDeclarations = activeTools.map('), 'Gemini adapter must use activeTools');
  assert.ok(sidepanelSource.includes('tools: activeTools.map((t) => ({\n              name: t.name,\n              description: t.description,\n              input_schema: t.parameters,'), 'Anthropic adapter must map activeTools with input_schema');
  assert.ok(sidepanelSource.includes("tools: activeTools.map((t) => ({ type: 'function', function: t })),"), 'OpenAI-compatible adapter must map activeTools');

  // --- (b) background.js gating for get_page_diagnostics & BROWSERPILOT_SET_OPERATING ---
  let bgOnMessage = null;
  const bgSentToTabs = [];
  const bgTabs = new Map([
    [10, { id: 10, url: 'http://127.0.0.1:3000/dev', title: 'Local Dev', windowId: 1, active: true }],
    [11, { id: 11, url: 'https://example.com/prod', title: 'Prod Site', windowId: 1, active: false }],
    [12, { id: 12, url: 'http://[::1]:5173/', title: 'IPv6 Local', windowId: 1, active: false }],
  ]);
  const bgSandbox = {
    globalThis: {},
    chrome: {
      runtime: {
        id: 'ext-diag-id',
        getURL: (p) => `chrome-extension://ext-diag-id/${p}`,
        onInstalled: { addListener: () => {} },
        onMessage: { addListener: (fn) => (bgOnMessage = fn) },
        onConnect: { addListener: () => {} },
      },
      action: { onClicked: { addListener: () => {} } },
      windows: {
        WINDOW_ID_NONE: -1,
        onFocusChanged: { addListener: () => {} },
        onRemoved: { addListener: () => {} },
        get: async (id) => ({ id: id ?? 1, type: 'normal' }),
      },
      tabs: {
        onUpdated: { addListener: () => {}, removeListener: () => {} },
        onRemoved: { addListener: () => {}, removeListener: () => {} },
        get: async (id) => {
          const tab = bgTabs.get(id);
          if (!tab) throw new Error(`No tab ${id}`);
          return { ...tab };
        },
        query: async () => [...bgTabs.values()],
        sendMessage: async (tabId, msg) => {
          bgSentToTabs.push({ tabId, msg });
          if (msg.type === 'BROWSERPILOT_PING') return { ok: true };
          if (msg.type === 'BROWSERPILOT_DOM_ACTION' && msg.toolName === 'get_page_diagnostics') {
            return { ok: true, errors: [], failedResources: [] };
          }
          return { ok: true };
        },
      },
      scripting: { executeScript: async () => {} },
      permissions: { contains: async () => true },
    },
    URL,
    Promise,
    Set,
    Map,
    Array,
    Number,
    Error,
    setTimeout,
    clearTimeout,
    console: { log() {}, warn() {}, error() {} },
  };
  bgSandbox.globalThis = bgSandbox;
  vm.runInNewContext(bgSource, bgSandbox, { filename: 'background.js' });

  const callBg = (msg) =>
    new Promise((resolve) => {
      const ret = bgOnMessage(msg, { id: 'ext-diag-id' }, resolve);
      if (ret === false || ret === undefined) resolve(undefined);
    });

  // Disabled diagnostics rejected in background.js
  const bgDisabled = await callBg({
    type: 'BROWSERPILOT_EXEC_TOOL',
    tabId: 10,
    runContext: { rootTabId: 10, targetTabId: 10, ownedTabIds: [], allowedTabIds: [10], diagnostics: { enabled: false, localhostOnly: true } },
    toolName: 'get_page_diagnostics',
    args: {},
  });
  assert.equal(bgDisabled?.ok, false, 'background.js must block get_page_diagnostics when disabled');

  // Non-local hostname rejected when localhostOnly=true
  const bgNonLocalBlocked = await callBg({
    type: 'BROWSERPILOT_EXEC_TOOL',
    tabId: 11,
    runContext: { rootTabId: 11, targetTabId: 11, ownedTabIds: [], allowedTabIds: [11], diagnostics: { enabled: true, localhostOnly: true } },
    toolName: 'get_page_diagnostics',
    args: {},
  });
  assert.equal(bgNonLocalBlocked?.ok, false, 'background.js must block non-local host when localhostOnly=true');

  // Non-local hostname allowed when localhostOnly=false
  const bgNonLocalAllowed = await callBg({
    type: 'BROWSERPILOT_EXEC_TOOL',
    tabId: 11,
    runContext: { rootTabId: 11, targetTabId: 11, ownedTabIds: [], allowedTabIds: [11], diagnostics: { enabled: true, localhostOnly: false } },
    toolName: 'get_page_diagnostics',
    args: {},
  });
  assert.equal(bgNonLocalAllowed?.ok, true, 'background.js must allow non-local host when localhostOnly=false');

  // IPv6 [::1] allowed when localhostOnly=true
  const bgIpv6Allowed = await callBg({
    type: 'BROWSERPILOT_EXEC_TOOL',
    tabId: 12,
    runContext: { rootTabId: 12, targetTabId: 12, ownedTabIds: [], allowedTabIds: [12], diagnostics: { enabled: true, localhostOnly: true } },
    toolName: 'get_page_diagnostics',
    args: {},
  });
  assert.equal(bgIpv6Allowed?.ok, true, 'background.js must allow [::1] when localhostOnly=true');

  // BROWSERPILOT_SET_OPERATING computes diagnosticsEnabled per tab URL
  bgSentToTabs.length = 0;
  await callBg({
    type: 'BROWSERPILOT_SET_OPERATING',
    tabId: 10,
    active: true,
    actionText: 'Inspecting',
    diagnostics: { enabled: true, localhostOnly: true },
    resetDiagnostics: true,
  });
  const localUiMsg = bgSentToTabs.find((m) => m.tabId === 10 && m.msg.type === 'BROWSERPILOT_OPERATING_UI')?.msg;
  assert.equal(localUiMsg?.diagnosticsEnabled, true, 'Localhost tab should receive diagnosticsEnabled: true');
  assert.equal(localUiMsg?.resetDiagnostics, true, 'resetDiagnostics should be forwarded');

  bgSentToTabs.length = 0;
  await callBg({
    type: 'BROWSERPILOT_SET_OPERATING',
    tabId: 11,
    active: true,
    actionText: 'Inspecting',
    diagnostics: { enabled: true, localhostOnly: true },
  });
  const prodUiMsg = bgSentToTabs.find((m) => m.tabId === 11 && m.msg.type === 'BROWSERPILOT_OPERATING_UI')?.msg;
  assert.equal(prodUiMsg?.diagnosticsEnabled, false, 'Non-local tab with localhostOnly=true must receive diagnosticsEnabled: false');

  // --- (c) content.js capture, ring buffer (<=25), redaction, resource timing, clear & detach ---
  let contentOnMessage = null;
  const winListeners = { error: [], unhandledrejection: [] };
  let fakePerfEntries = [
    { name: 'http://localhost:3000/api/ok', initiatorType: 'fetch', responseStatus: 200, duration: 12.4 },
    {
      name: 'http://user:pass@localhost:3000/api/data?api_key=sk_secret_123&page=2#access_token=tok999',
      initiatorType: 'fetch',
      responseStatus: 500,
      duration: 45.7,
    },
  ];

  class FakeEl {
    constructor(tag, attrs = {}) {
      this.nodeType = 1;
      this.isConnected = true;
      this.tagName = tag.toUpperCase();
      this.attrs = { ...attrs };
      this.src = attrs.src || '';
      this.href = attrs.href || '';
      this.style = {};
      this.children = [];
    }
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    }
    matches(sel) {
      return sel.includes('data-browserpilot-ignore') && this.attrs['data-browserpilot-ignore'] === 'true';
    }
    closest(sel) {
      return this.matches(sel) ? this : null;
    }
    remove() {}
    appendChild(c) {
      this.children.push(c);
      return c;
    }
    attachShadow() {
      const sr = new FakeEl('shadow-root');
      return sr;
    }
    addEventListener() {}
  }

  const fakeDoc = {
    title: 'Local Dev App',
    body: new FakeEl('body'),
    documentElement: new FakeEl('html'),
    createElement: (tag) => new FakeEl(tag),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  const cSandbox = {
    globalThis: {},
    window: null,
    document: fakeDoc,
    location: { href: 'http://localhost:3000/dashboard?token=page_secret_tok&tab=1' },
    performance: {
      getEntriesByType: (type) => (type === 'resource' ? fakePerfEntries : []),
    },
    addEventListener: (type, fn, capture) => {
      if (winListeners[type]) winListeners[type].push({ fn, capture: Boolean(capture) });
    },
    removeEventListener: (type, fn, capture) => {
      if (!winListeners[type]) return;
      winListeners[type] = winListeners[type].filter((l) => !(l.fn === fn && l.capture === Boolean(capture)));
    },
    innerHeight: 800,
    innerWidth: 1200,
    scrollX: 0,
    scrollY: 0,
    URL,
    CSS: { escape: (s) => String(s) },
    Element: FakeEl,
    HTMLElement: FakeEl,
    HTMLInputElement: class extends FakeEl {},
    HTMLTextAreaElement: class extends FakeEl {},
    HTMLSelectElement: class extends FakeEl {},
    HTMLFormElement: class extends FakeEl {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', overflow: 'visible' }),
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    setTimeout,
    clearTimeout,
    Promise,
    Set,
    Map,
    Array,
    Object,
    RegExp,
    Number,
    String,
    Math,
    Date,
    encodeURIComponent,
    decodeURIComponent,
    chrome: {
      runtime: {
        onMessage: { addListener: (fn) => (contentOnMessage = fn) },
        sendMessage: () => Promise.resolve(),
      },
    },
    console: { log() {}, warn() {}, error() {} },
  };
  cSandbox.window = cSandbox;
  cSandbox.globalThis = cSandbox;
  vm.runInNewContext(contentSource, cSandbox, { filename: 'content.js' });

  const sendContent = (msg) =>
    new Promise((resolve) => {
      const ret = contentOnMessage(msg, {}, resolve);
      if (ret === false || ret === undefined) resolve(undefined);
    });

  // Zero listeners when disabled on load
  assert.equal(winListeners.error.length, 0, 'Must register zero error listeners when diagnostics disabled');
  assert.equal(winListeners.unhandledrejection.length, 0, 'Must register zero unhandledrejection listeners when diagnostics disabled');

  // Enable diagnostics capture via BROWSERPILOT_OPERATING_UI
  await sendContent({
    type: 'BROWSERPILOT_OPERATING_UI',
    active: true,
    actionText: 'Inspecting',
    diagnosticsEnabled: true,
    resetDiagnostics: true,
  });
  assert.equal(winListeners.error.length, 1, 'Should attach 1 capture-phase error listener when enabled');
  assert.equal(winListeners.error[0].capture, true, 'error listener should use capture phase');
  assert.equal(winListeners.unhandledrejection.length, 1, 'Should attach 1 unhandledrejection listener when enabled');

  // Fire 28 runtime errors + 1 resource error + 1 ignored overlay resource error + 1 unhandledrejection (30 captured -> 25 kept, 5 dropped)
  const errHandler = winListeners.error[0].fn;
  const rejHandler = winListeners.unhandledrejection[0].fn;

  for (let i = 1; i <= 28; i++) {
    errHandler({
      target: cSandbox,
      message: `Runtime err #${i} Bearer secret_bearer_xyz password=hunter2 raw eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345`,
      filename: `http://admin:pw@localhost:3000/app.js?apikey=livekey_${i}&v=1`,
      lineno: 10 + i,
      colno: 5,
    });
  }
  // Ignored BrowserPilot overlay element must NOT be captured
  errHandler({
    target: new FakeEl('img', { src: 'http://localhost:3000/overlay.png', 'data-browserpilot-ignore': 'true' }),
  });
  // Real resource error
  errHandler({
    target: new FakeEl('script', { src: 'http://localhost:3000/chunk.js?session=sess_secret_9&v=2' }),
  });
  // Unhandled promise rejection
  rejHandler({
    reason: new Error('Fetch failed for http://localhost:3000/auth?secret=mysecret&ok=1'),
  });

  const diagRes = await sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'get_page_diagnostics',
    args: { clear: false },
  });
  assert.equal(diagRes?.ok, true, 'get_page_diagnostics must succeed');
  assert.equal(diagRes.errorCount, 25, `Ring buffer must cap at 25 entries, got ${diagRes.errorCount}`);
  assert.equal(diagRes.errors.length, 25);
  assert.equal(diagRes.droppedErrorCount, 5, `Expected 5 dropped errors (30 - 25), got ${diagRes.droppedErrorCount}`);
  assert.equal(diagRes.failedResourceCount, 1, 'Expected 1 failed (>=400) resource entry');
  assert.equal(diagRes.resourceStatusSupported, true);

  // Redaction verification across entire serialized payload
  const diagJson = JSON.stringify(diagRes);
  for (const leaked of ['page_secret_tok', 'secret_bearer_xyz', 'hunter2', 'signature12345', 'livekey_', 'admin:pw', 'sess_secret_9', 'mysecret', 'sk_secret_123', 'tok999', 'user:pass']) {
    assert.ok(!diagJson.includes(leaked), `Sensitive value '${leaked}' leaked in get_page_diagnostics output!`);
  }
  assert.ok(diagRes.url.includes('token=[REDACTED]') && diagRes.url.includes('tab=1'), `Unexpected sanitized page url: ${diagRes.url}`);
  assert.ok(diagRes.errors.some((e) => e.kind === 'runtime_error' && e.message.includes('Bearer [REDACTED]') && e.message.includes('[REDACTED_JWT]')));
  assert.ok(diagRes.errors.some((e) => e.kind === 'resource_error' && e.tag === 'script' && e.url.includes('session=[REDACTED]')));
  assert.ok(diagRes.errors.some((e) => e.kind === 'unhandled_rejection' && e.message.includes('secret=[REDACTED]')));
  assert.ok(diagRes.failedResources[0].url.includes('api_key=[REDACTED]') && diagRes.failedResources[0].url.includes('page=2'));
  assert.equal(diagRes.failedResources[0].status, 500);

  // clear: true empties buffer and advances resource cursor
  const clearedRes = await sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'get_page_diagnostics',
    args: { clear: true },
  });
  assert.equal(clearedRes.cleared, true);
  assert.equal(clearedRes.errorCount, 25);

  const afterClearRes = await sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'get_page_diagnostics',
    args: {},
  });
  assert.equal(afterClearRes.errorCount, 0, 'Buffer must be empty after clear: true');
  assert.equal(afterClearRes.droppedErrorCount, 0, 'droppedErrorCount must reset after clear: true');
  assert.equal(afterClearRes.failedResourceCount, 0, 'Resource cursor must advance after clear: true');

  // Graceful fallback when responseStatus is unavailable
  fakePerfEntries = [{ name: 'http://localhost:3000/legacy.js', initiatorType: 'script', duration: 10 }];
  const fallbackRes = await sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'get_page_diagnostics',
    args: {},
  });
  assert.equal(fallbackRes.resourceStatusSupported, false, 'Should report resourceStatusSupported: false when responseStatus absent');
  assert.equal(fallbackRes.failedResourceCount, 0);

  // Operating end detaches listeners and clears buffer
  await sendContent({ type: 'BROWSERPILOT_OPERATING_UI', active: false, actionText: '' });
  assert.equal(winListeners.error.length, 0, 'Operating end must detach error listener');
  assert.equal(winListeners.unhandledrejection.length, 0, 'Operating end must detach unhandledrejection listener');
});

// 9. Behavioral VM tests: Enhanced In-Page Agent Overlay UX (Issue #19)
await check('Issue #19 VM tests (SVG arrow cursor, scan sweep, extraction feedback, scroll cue, tag flip, HUD modes & cleanup)', async () => {
  const contentSource = readRepoFile('content.js');
  const bgSource = readRepoFile('background.js');
  const sidepanelSource = readRepoFile('sidepanel.js');

  // --- (a) background.js forwards mode from BROWSERPILOT_SET_OPERATING -> BROWSERPILOT_OPERATING_UI ---
  let bgOnMessage = null;
  const bgSentToTabs = [];
  const bgTabs = new Map([
    [77, { id: 77, url: 'https://example.com/overlay', title: 'Overlay Test', windowId: 1, active: true }],
  ]);
  const bgSandbox = {
    globalThis: {},
    chrome: {
      runtime: {
        id: 'ext-overlay-id',
        getURL: (p) => `chrome-extension://ext-overlay-id/${p}`,
        onInstalled: { addListener: () => {} },
        onMessage: { addListener: (fn) => (bgOnMessage = fn) },
        onConnect: { addListener: () => {} },
      },
      action: { onClicked: { addListener: () => {} } },
      windows: {
        WINDOW_ID_NONE: -1,
        onFocusChanged: { addListener: () => {} },
        onRemoved: { addListener: () => {} },
        get: async (id) => ({ id: id ?? 1, type: 'normal' }),
      },
      tabs: {
        onUpdated: { addListener: () => {}, removeListener: () => {} },
        onRemoved: { addListener: () => {}, removeListener: () => {} },
        get: async (id) => ({ ...bgTabs.get(id) }),
        query: async () => [...bgTabs.values()],
        sendMessage: async (tabId, msg) => {
          bgSentToTabs.push({ tabId, msg });
          return { ok: true };
        },
      },
      scripting: { executeScript: async () => {} },
      permissions: { contains: async () => true },
    },
    URL,
    Promise,
    Set,
    Map,
    Array,
    Number,
    Error,
    setTimeout,
    clearTimeout,
    console: { log() {}, warn() {}, error() {} },
  };
  bgSandbox.globalThis = bgSandbox;
  vm.runInNewContext(bgSource, bgSandbox, { filename: 'background.js' });

  const callBg = (msg) =>
    new Promise((resolve) => {
      const ret = bgOnMessage(msg, { id: 'ext-overlay-id' }, resolve);
      if (ret === false || ret === undefined) resolve(undefined);
    });

  for (const mode of ['reading', 'acting', 'hitl']) {
    bgSentToTabs.length = 0;
    await callBg({
      type: 'BROWSERPILOT_SET_OPERATING',
      tabId: 77,
      active: true,
      actionText: `Mode ${mode}`,
      mode,
    });
    const uiMsg = bgSentToTabs.find((m) => m.tabId === 77 && m.msg.type === 'BROWSERPILOT_OPERATING_UI')?.msg;
    assert.equal(uiMsg?.mode, mode, `background.js must forward mode="${mode}" to BROWSERPILOT_OPERATING_UI`);
  }

  // Verify sidepanel.js wires getToolOverlayMode and HITL mode
  assert.ok(sidepanelSource.includes("mode: 'hitl'"), 'sidepanel.js must set mode: "hitl" during HITL pauses');
  assert.ok(sidepanelSource.includes('getToolOverlayMode'), 'sidepanel.js must expose getToolOverlayMode');

  // --- (b) content.js full overlay DOM/interaction VM tests ---
  let contentOnMessage = null;
  const sentRuntimeMessages = [];
  const activeTimers = new Set();
  const trackedSetTimeout = (fn, ms) => {
    const t = setTimeout(() => {
      activeTimers.delete(t);
      fn();
    }, ms);
    activeTimers.add(t);
    return t;
  };
  const trackedClearTimeout = (t) => {
    activeTimers.delete(t);
    clearTimeout(t);
  };

  class OverlayFakeEl {
    constructor(tag, attrs = {}, rect = null, ns = null) {
      this.nodeType = 1;
      this.isConnected = true;
      this.tagName = tag.toUpperCase();
      this.namespaceURI = ns;
      this.attrs = { ...attrs };
      this.id = attrs.id || '';
      this.type = attrs.type || '';
      this.value = attrs.value || '';
      this.name = attrs.name || '';
      this.innerText = attrs.text || '';
      this.textContent = attrs.text || '';
      this.style = {};
      this.dataset = {};
      this.children = [];
      this.parentElement = null;
      this.shadowRoot = null;
      this.listeners = {};
      this._rect = rect || { width: 120, height: 32, top: 100, left: 40, right: 160, bottom: 132 };
      this.offsetWidth = this._rect.width;
      this.scrollHeight = 2000;
      this.scrollTop = 0;
    }
    get attributes() {
      return Object.entries(this.attrs).map(([name, value]) => ({ name, value: String(value) }));
    }
    getRootNode() {
      return fakeDoc;
    }
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === 'id') this.id = String(v);
    }
    removeAttribute(k) {
      delete this.attrs[k];
    }
    hasAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k);
    }
    matches(sel) {
      if (sel.includes('data-browserpilot-ignore')) return this.attrs['data-browserpilot-ignore'] === 'true';
      if (sel.includes('button') && this.tagName === 'BUTTON') return true;
      if (sel.includes('input') && this.tagName === 'INPUT') return true;
      if (sel === '.extract-item') return (this.attrs.class || '').split(/\s+/).includes('extract-item');
      return false;
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    getBoundingClientRect() {
      return { ...this._rect };
    }
    checkVisibility() {
      return this._rect.width > 0 && this._rect.height > 0;
    }
    scrollIntoView() {}
    focus() {}
    click() {
      this.dispatchEvent({ type: 'click', stopPropagation() {} });
    }
    dispatchEvent(evt) {
      for (const fn of this.listeners[evt.type] || []) fn(evt);
      return true;
    }
    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(fn);
    }
    appendChild(child) {
      this.children.push(child);
      child.parentElement = this;
      child.isConnected = true;
      return child;
    }
    replaceChildren(...nodes) {
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    }
    remove() {
      this.isConnected = false;
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
        this.parentElement = null;
      }
    }
    attachShadow() {
      const sr = new OverlayFakeEl('shadow-root');
      sr.host = this;
      this.shadowRoot = sr;
      return sr;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (sel === '*' || (sel.startsWith('#') && c.id === sel.slice(1)) || (sel.startsWith('.') && (c.attrs.class || '').split(/\s+/).includes(sel.slice(1))) || c.matches(sel)) {
            out.push(c);
          }
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  }

  class OverlayFakeInput extends OverlayFakeEl {}

  const topButton = new OverlayFakeEl(
    'button',
    { id: 'top-btn', text: 'Top Action' },
    { width: 110, height: 28, top: 8, left: 20, right: 130, bottom: 36 },
  );
  const normalButton = new OverlayFakeEl(
    'button',
    { id: 'normal-btn', text: 'Normal Action' },
    { width: 120, height: 32, top: 180, left: 60, right: 180, bottom: 212 },
  );
  const textInput = new OverlayFakeInput(
    'input',
    { id: 'search-input', type: 'text', name: 'q', value: '' },
    { width: 200, height: 32, top: 240, left: 60, right: 260, bottom: 272 },
  );
  // Create 30 visible .extract-item elements to test MAX_EXTRACT_HIGHLIGHTS (25) cap + badge count
  const extractItems = Array.from({ length: 30 }, (_, i) =>
    new OverlayFakeEl(
      'div',
      { class: 'extract-item', text: `Item ${i + 1}` },
      { width: 140, height: 22, top: 60 + i * 20, left: 300, right: 440, bottom: 82 + i * 20 },
    ),
  );

  const htmlRoot = new OverlayFakeEl('html');
  const bodyEl = new OverlayFakeEl('body', { text: 'Overlay fixture body' });
  htmlRoot.appendChild(bodyEl);
  bodyEl.appendChild(topButton);
  bodyEl.appendChild(normalButton);
  bodyEl.appendChild(textInput);
  for (const item of extractItems) bodyEl.appendChild(item);

  let scrolledByCalls = [];
  let scrolledToCalls = [];

  const fakeDoc = {
    title: 'Overlay UX Fixture',
    body: bodyEl,
    documentElement: htmlRoot,
    createElement: (tag) => new OverlayFakeEl(tag),
    createElementNS: (ns, tag) => new OverlayFakeEl(tag, {}, null, ns),
    getElementById: (id) => {
      const found = htmlRoot.querySelector(`#${id}`);
      return found || (htmlRoot.id === id ? htmlRoot : null);
    },
    querySelector: (sel) => {
      if (sel.includes('data-browserpilot-id')) {
        const m = sel.match(/data-browserpilot-id="([^"]+)"/);
        if (m) {
          return htmlRoot.querySelectorAll('*').find((el) => el.getAttribute('data-browserpilot-id') === m[1]) || null;
        }
      }
      return htmlRoot.querySelector(sel);
    },
    querySelectorAll: (sel) => {
      if (sel.includes('data-browserpilot-id')) {
        const m = sel.match(/data-browserpilot-id="([^"]+)"/);
        if (m) {
          return htmlRoot.querySelectorAll('*').filter((el) => el.getAttribute('data-browserpilot-id') === m[1]);
        }
      }
      if (sel === '*') return htmlRoot.querySelectorAll('*');
      if (sel === '.extract-item') return extractItems;
      if (sel.includes('button') || sel.includes('input')) {
        return [topButton, normalButton, textInput];
      }
      return htmlRoot.querySelectorAll(sel);
    },
  };

  class FakeEvent {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
    }
  }

  const cSandbox = {
    globalThis: {},
    window: null,
    document: fakeDoc,
    location: { href: 'https://example.com/overlay-fixture' },
    innerHeight: 800,
    innerWidth: 1280,
    scrollX: 0,
    scrollY: 0,
    scrollBy: (opts) => {
      scrolledByCalls.push(opts);
      cSandbox.scrollY = Math.max(0, cSandbox.scrollY + (opts?.top || 0));
    },
    scrollTo: (opts) => {
      scrolledToCalls.push(opts);
      cSandbox.scrollY = Math.max(0, opts?.top || 0);
    },
    Event: FakeEvent,
    MouseEvent: FakeEvent,
    PointerEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    InputEvent: FakeEvent,
    CSS: { escape: (s) => String(s) },
    Element: OverlayFakeEl,
    HTMLElement: OverlayFakeEl,
    HTMLInputElement: OverlayFakeInput,
    HTMLTextAreaElement: class extends OverlayFakeEl {},
    HTMLSelectElement: class extends OverlayFakeEl {},
    HTMLFormElement: class extends OverlayFakeEl {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', overflow: 'visible', overflowY: 'visible' }),
    requestAnimationFrame: (cb) => trackedSetTimeout(cb, 0),
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    Promise,
    Set,
    Map,
    Array,
    Object,
    RegExp,
    Number,
    String,
    Math,
    Date,
    chrome: {
      runtime: {
        onMessage: { addListener: (fn) => (contentOnMessage = fn) },
        sendMessage: (msg) => {
          sentRuntimeMessages.push(msg);
          return Promise.resolve();
        },
      },
    },
    console: { log() {}, warn() {}, error() {} },
  };
  cSandbox.window = cSandbox;
  cSandbox.globalThis = cSandbox;
  vm.runInNewContext(contentSource, cSandbox, { filename: 'content.js' });

  const sendContent = (msg) =>
    new Promise((resolve) => {
      const ret = contentOnMessage(msg, {}, resolve);
      if (ret === false || ret === undefined) resolve(undefined);
    });

  const collectTree = (root) => {
    const list = [];
    const walk = (n) => {
      for (const c of n.children) {
        list.push(c);
        walk(c);
      }
    };
    walk(root);
    return list;
  };

  // (a) Mount overlay via BROWSERPILOT_OPERATING_UI -> SVG arrow cursor replaces #cursor-dot,
  // all nodes have data-browserpilot-ignore="true", and prefers-reduced-motion is present
  await sendContent({ type: 'BROWSERPILOT_OPERATING_UI', active: true, actionText: 'Starting', mode: 'acting' });
  const host = fakeDoc.getElementById('browserpilot-overlay-host');
  assert.ok(host, 'Overlay host must be mounted');
  assert.equal(host.getAttribute('data-browserpilot-ignore'), 'true', 'Overlay host must carry data-browserpilot-ignore="true"');
  assert.ok(host.shadowRoot, 'Overlay host must attach an open shadowRoot');

  const shadowNodes = collectTree(host.shadowRoot);
  assert.ok(shadowNodes.length >= 15, `Expected full overlay DOM tree, found ${shadowNodes.length} nodes`);
  for (const node of shadowNodes) {
    assert.equal(
      node.getAttribute('data-browserpilot-ignore'),
      'true',
      `Overlay node <${node.tagName} id="${node.id}"> is missing data-browserpilot-ignore="true"`,
    );
  }

  assert.equal(host.shadowRoot.querySelector('#cursor-dot'), null, 'Legacy #cursor-dot must be removed');
  const cursorArrow = host.shadowRoot.querySelector('#cursor-arrow');
  const cursorArrowPath = host.shadowRoot.querySelector('#cursor-arrow-path');
  assert.ok(cursorArrow && cursorArrow.tagName === 'SVG', 'Expected SVG #cursor-arrow');
  assert.equal(cursorArrow.namespaceURI, 'http://www.w3.org/2000/svg', '#cursor-arrow must use SVG namespace');
  assert.ok(cursorArrowPath && cursorArrowPath.tagName === 'PATH', 'Expected SVG #cursor-arrow-path');
  assert.equal(cursorArrowPath.namespaceURI, 'http://www.w3.org/2000/svg', '#cursor-arrow-path must use SVG namespace');

  const styleEl = shadowNodes.find((n) => n.tagName === 'STYLE');
  assert.ok(styleEl && styleEl.textContent.includes('@media (prefers-reduced-motion: reduce)'), 'Overlay CSS must include @media (prefers-reduced-motion: reduce)');

  // (b) get_page_context sets reading mode and triggers scan sweep without indexing overlay nodes
  const ctxRes = await sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'get_page_context',
    args: { includeText: true },
  });
  assert.equal(ctxRes?.ok, true, 'get_page_context must succeed');
  const overlayEl = host.shadowRoot.querySelector('#overlay');
  const frameEl = host.shadowRoot.querySelector('#frame');
  const hudEl = host.shadowRoot.querySelector('#hud');
  const scanSweepEl = host.shadowRoot.querySelector('#scan-sweep');
  assert.equal(overlayEl.getAttribute('data-mode'), 'reading', 'get_page_context must set #overlay data-mode="reading"');
  assert.equal(frameEl.getAttribute('data-mode'), 'reading', 'get_page_context must set #frame data-mode="reading"');
  assert.equal(hudEl.getAttribute('data-mode'), 'reading', 'get_page_context must set #hud data-mode="reading"');
  assert.equal(scanSweepEl.getAttribute('data-active'), 'true', 'get_page_context must activate #scan-sweep');
  assert.equal(frameEl.getAttribute('data-scanning'), 'true', 'get_page_context must set #frame data-scanning="true"');
  assert.ok(
    !JSON.stringify(ctxRes).includes('browserpilot-overlay-host') && !ctxRes.elements.some((e) => e.text === 'Stop'),
    'get_page_context must never index overlay nodes',
  );

  // (c) extract_data highlights visible matched elements (capped at 25) and shows extracted count badge
  const extractRes = await sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'extract_data',
    args: { selector: '.extract-item', limit: 30 },
  });
  assert.equal(extractRes?.ok, true, 'extract_data must succeed');
  assert.equal(extractRes.count, 30, 'extract_data should return all 30 items');
  const extractLayer = host.shadowRoot.querySelector('#extract-layer');
  const extractBadge = host.shadowRoot.querySelector('#extract-badge');
  assert.equal(extractLayer.children.length, 25, 'Extraction highlight boxes must be capped at 25');
  for (const box of extractLayer.children) {
    assert.equal(box.getAttribute('data-browserpilot-ignore'), 'true', 'Every .extract-box must have data-browserpilot-ignore="true"');
  }
  assert.equal(extractBadge.getAttribute('data-active'), 'true', '#extract-badge must be active');
  assert.equal(extractBadge.textContent, 'Extracted 30 items', `Unexpected #extract-badge text: ${extractBadge.textContent}`);

  // Singular badge count check
  await sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'extract_data',
    args: { selector: '.extract-item', limit: 1 },
  });
  assert.equal(extractBadge.textContent, 'Extracted 1 item', 'Singular count badge should read "Extracted 1 item"');

  // (d) scroll_page triggers directional scroll cue
  const scrollCue = host.shadowRoot.querySelector('#scroll-cue');
  const scrollDown = await sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'scroll_page',
    args: { direction: 'down', amount: 300 },
  });
  assert.equal(scrollDown?.ok, true, 'scroll_page down must succeed');
  assert.equal(scrollCue.getAttribute('data-active'), 'true', '#scroll-cue must be active on scroll_page');
  assert.equal(scrollCue.getAttribute('data-direction'), 'down', '#scroll-cue must reflect direction="down"');
  assert.ok(scrollCue.textContent.includes('Scrolling down'), `Unexpected scroll cue text: ${scrollCue.textContent}`);
  assert.equal(overlayEl.getAttribute('data-mode'), 'acting', 'scroll_page should set acting mode');

  const scrollUp = await sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'scroll_page',
    args: { direction: 'up', amount: 150 },
  });
  assert.equal(scrollUp?.ok, true, 'scroll_page up must succeed');
  assert.equal(scrollCue.getAttribute('data-direction'), 'up', '#scroll-cue must reflect direction="up"');
  assert.ok(scrollCue.textContent.includes('Scrolling up'), `Unexpected scroll cue text: ${scrollCue.textContent}`);

  // (e) #highlight-tag flips below near-top elements (rect.top < 28) and stays above normal elements;
  // click_element triggers click dip & ripple; type_text triggers typing pulse
  const topId = topButton.getAttribute('data-browserpilot-id');
  const normalId = normalButton.getAttribute('data-browserpilot-id');
  const inputId = textInput.getAttribute('data-browserpilot-id');

  const clickTop = await sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'click_element',
    args: { agentId: topId },
  });
  assert.equal(clickTop?.ok, true, 'click_element on near-top button must succeed');
  const highlightEl = host.shadowRoot.querySelector('#highlight');
  const highlightTagEl = host.shadowRoot.querySelector('#highlight-tag');
  const cursorEl = host.shadowRoot.querySelector('#cursor');
  const clickRippleEl = host.shadowRoot.querySelector('#click-ripple');
  assert.equal(highlightTagEl.getAttribute('data-placement'), 'below', '#highlight-tag must flip below when rect.top < 28');
  assert.ok(parseInt(highlightTagEl.style.top, 10) > 0, `Expected positive top offset when flipped below, got ${highlightTagEl.style.top}`);
  assert.equal(cursorEl.getAttribute('data-clicking'), 'true', 'click_element must set #cursor data-clicking="true"');
  assert.equal(clickRippleEl.getAttribute('data-active'), 'true', 'click_element must activate #click-ripple');

  const clickNormal = await sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'click_element',
    args: { agentId: normalId },
  });
  assert.equal(clickNormal?.ok, true, 'click_element on normal button must succeed');
  assert.equal(highlightTagEl.getAttribute('data-placement'), 'above', '#highlight-tag must stay above when rect.top >= 28');
  assert.equal(highlightTagEl.style.top, '-22px', `Expected -22px top offset above element, got ${highlightTagEl.style.top}`);

  const typeRes = await sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'type_text',
    args: { agentId: inputId, text: 'hello' },
  });
  assert.equal(typeRes?.ok, true, 'type_text must succeed');
  assert.equal(cursorEl.getAttribute('data-typing'), 'true', 'type_text must set #cursor data-typing="true"');
  assert.equal(highlightEl.getAttribute('data-typing'), 'true', 'type_text must set #highlight data-typing="true"');

  // (f) BROWSERPILOT_OPERATING_UI mode switching (acting / reading / hitl / paused) & complete cleanup on active: false / Stop
  for (const [inputMode, expectedMode] of [
    ['acting', 'acting'],
    ['reading', 'reading'],
    ['hitl', 'hitl'],
    ['paused', 'hitl'],
  ]) {
    await sendContent({
      type: 'BROWSERPILOT_OPERATING_UI',
      active: true,
      actionText: `State ${inputMode}`,
      mode: inputMode,
    });
    assert.equal(overlayEl.getAttribute('data-mode'), expectedMode, `#overlay data-mode mismatch for ${inputMode}`);
    assert.equal(frameEl.getAttribute('data-mode'), expectedMode, `#frame data-mode mismatch for ${inputMode}`);
    assert.equal(hudEl.getAttribute('data-mode'), expectedMode, `#hud data-mode mismatch for ${inputMode}`);
  }

  // active: false cleans up host and clears all pending timers
  await sendContent({ type: 'BROWSERPILOT_OPERATING_UI', active: false, actionText: '' });
  assert.equal(fakeDoc.getElementById('browserpilot-overlay-host'), null, 'active: false must remove overlay host');
  assert.equal(activeTimers.size, 0, `active: false must clear all overlay timers (leaked ${activeTimers.size})`);

  // Re-activate and verify clicking #stop-btn cleans up host, clears timers, and sends BROWSERPILOT_USER_ABORT
  await sendContent({ type: 'BROWSERPILOT_OPERATING_UI', active: true, actionText: 'Running', mode: 'acting' });
  const hostAgain = fakeDoc.getElementById('browserpilot-overlay-host');
  assert.ok(hostAgain, 'Overlay host should remount cleanly');
  const stopBtn = hostAgain.shadowRoot.querySelector('#stop-btn');
  assert.ok(stopBtn, 'Expected #stop-btn in overlay HUD');
  sentRuntimeMessages.length = 0;
  stopBtn.click();
  assert.equal(fakeDoc.getElementById('browserpilot-overlay-host'), null, 'Clicking #stop-btn must remove overlay host');
  assert.equal(activeTimers.size, 0, `Clicking #stop-btn must clear all overlay timers (leaked ${activeTimers.size})`);
  assert.ok(
    sentRuntimeMessages.some((m) => m?.type === 'BROWSERPILOT_USER_ABORT'),
    'Clicking #stop-btn must send BROWSERPILOT_USER_ABORT',
  );
});

// 10. Behavioral VM tests: Keyboard, Hover, History & Smart Wait DOM Tools (Issue #6)
await check('Issue #6 VM tests (press_key, hover_element, wait_for_selector, history tools, CAPTCHA blocks, abort & provider schema parity)', async () => {
  const sidepanelSource = readRepoFile('sidepanel.js');
  const bgSource = readRepoFile('background.js');
  const contentSource = readRepoFile('content.js');

  // --- (a) sidepanel.js tool declarations, provider schema parity & overlay modes ---
  class FakeClassList {
    constructor(initial = []) {
      this._set = new Set(initial);
    }
    add(...cls) {
      for (const c of cls) this._set.add(c);
    }
    remove(...cls) {
      for (const c of cls) this._set.delete(c);
    }
    contains(c) {
      return this._set.has(c);
    }
    toggle(c, force) {
      if (force === undefined) {
        if (this._set.has(c)) this._set.delete(c);
        else this._set.add(c);
      } else if (force) {
        this._set.add(c);
      } else {
        this._set.delete(c);
      }
    }
  }
  class FakeDomEl {
    constructor(id = '') {
      this.id = id;
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.textContent = '';
      this.innerHTML = '';
      this.title = '';
      this.style = {};
      this.attrs = {};
      this.children = [];
      this.classList = new FakeClassList();
    }
    addEventListener() {}
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    }
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    }
    removeAttribute(k) {
      delete this.attrs[k];
    }
    appendChild(child) {
      this.children.push(child);
      return child;
    }
    focus() {}
  }

  const spDomById = new Map();
  const getSpEl = (id) => {
    if (!spDomById.has(id)) spDomById.set(id, new FakeDomEl(id));
    return spDomById.get(id);
  };
  const spSandbox = {
    globalThis: {},
    window: null,
    document: {
      getElementById: (id) => getSpEl(id),
      createElement: (tag) => new FakeDomEl(tag),
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    chrome: {
      storage: { local: { get: async () => ({}), set: async () => {} } },
      runtime: {
        connect: () => ({ postMessage: () => {}, onDisconnect: { addListener: () => {} } }),
        onMessage: { addListener: () => {} },
        sendMessage: async () => ({ ok: true, tab: { id: 1, title: 'Test', url: 'https://example.com' } }),
      },
      tabs: { onActivated: { addListener: () => {} }, onUpdated: { addListener: () => {} } },
    },
    URL,
    Promise,
    Set,
    Map,
    Array,
    Object,
    RegExp,
    Number,
    String,
    Math,
    JSON,
    Date,
    AbortController,
    setTimeout,
    clearTimeout,
    console: { log() {}, warn() {}, error() {} },
  };
  spSandbox.window = spSandbox;
  spSandbox.globalThis = spSandbox;
  spSandbox.window.addEventListener = () => {};

  const instrumentedSp = `${sidepanelSource}\n;globalThis.__issue6Exports = {
    TOOLS,
    SYSTEM_PROMPT,
    getActiveTools,
    getToolOverlayMode,
  };`;
  vm.runInNewContext(instrumentedSp, spSandbox, { filename: 'sidepanel.js' });
  const sp = spSandbox.__issue6Exports;

  const newToolNames = ['press_key', 'hover_element', 'go_back', 'go_forward', 'reload_tab', 'wait_for_selector'];
  const activeTools = sp.getActiveTools({ developerDiagnostics: { enabled: false } });
  for (const name of newToolNames) {
    const tool = activeTools.find((t) => t.name === name);
    assert.ok(tool, `Expected tool '${name}' in activeTools`);
    assert.equal(tool.parameters?.type, 'object', `Tool '${name}' must declare object parameters`);
  }

  // Provider schema parity (Gemini, Anthropic, OpenAI-compatible)
  const geminiDecls = activeTools.map((t) => {
    const hasProps = t.parameters?.properties && Object.keys(t.parameters.properties).length > 0;
    return hasProps ? t : { name: t.name, description: t.description };
  });
  const anthropicDecls = activeTools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  }));
  const openaiDecls = activeTools.map((t) => ({ type: 'function', function: t }));

  for (const name of ['go_back', 'go_forward', 'reload_tab']) {
    const g = geminiDecls.find((d) => d.name === name);
    assert.equal(g.parameters, undefined, `Gemini declaration for ${name} should omit empty parameters`);
    const a = anthropicDecls.find((d) => d.name === name);
    assert.equal(Object.keys(a.input_schema.properties).length, 0, `Anthropic schema for ${name} should have empty properties`);
    const o = openaiDecls.find((d) => d.function.name === name);
    assert.equal(Object.keys(o.function.parameters.properties).length, 0, `OpenAI schema for ${name} should have empty properties`);
  }
  for (const name of ['press_key', 'hover_element', 'wait_for_selector']) {
    assert.ok(geminiDecls.find((d) => d.name === name)?.parameters?.properties, `Gemini schema for ${name} missing properties`);
    assert.ok(anthropicDecls.find((d) => d.name === name)?.input_schema?.properties, `Anthropic schema for ${name} missing properties`);
    assert.ok(openaiDecls.find((d) => d.function.name === name)?.function?.parameters?.properties, `OpenAI schema for ${name} missing properties`);
  }

  assert.equal(sp.getToolOverlayMode('wait_for_selector'), 'reading', 'wait_for_selector must use reading overlay mode');
  assert.equal(sp.getToolOverlayMode('press_key'), 'acting', 'press_key must use acting overlay mode');
  assert.equal(sp.getToolOverlayMode('hover_element'), 'acting', 'hover_element must use acting overlay mode');
  assert.equal(sp.getToolOverlayMode('go_back'), 'acting', 'go_back must use acting overlay mode');
  assert.equal(sp.getToolOverlayMode('go_forward'), 'acting', 'go_forward must use acting overlay mode');
  assert.equal(sp.getToolOverlayMode('reload_tab'), 'acting', 'reload_tab must use acting overlay mode');

  for (const name of newToolNames) {
    assert.ok(sp.SYSTEM_PROMPT.includes(name), `SYSTEM_PROMPT should mention ${name}`);
  }

  // --- (b) background.js history tools & press_key navigation port-close recovery ---
  let bgOnMessage = null;
  let tabUpdatedListener = null;
  let historyIndex = 1;
  const historyStack = [
    { url: 'https://example.com/page-1', title: 'Page 1' },
    { url: 'https://example.com/page-2', title: 'Page 2' },
    { url: 'https://example.com/page-3', title: 'Page 3' },
  ];
  let reloadCalls = 0;
  let disableGoForward = false;

  const bgTab = {
    id: 55,
    url: historyStack[historyIndex].url,
    title: historyStack[historyIndex].title,
    windowId: 1,
    active: true,
    status: 'complete',
  };

  const bgTabsApi = {
    onUpdated: {
      addListener: (fn) => {
        tabUpdatedListener = fn;
      },
      removeListener: () => {
        tabUpdatedListener = null;
      },
    },
    onRemoved: { addListener: () => {}, removeListener: () => {} },
    get: async (id) => {
      if (id !== 55) throw new Error(`No tab with id: ${id}`);
      return { ...bgTab };
    },
    query: async () => [{ ...bgTab }],
    goBack: async (id) => {
      if (id !== 55) throw new Error(`No tab with id: ${id}`);
      if (historyIndex <= 0) throw new Error('Cannot go back: no previous history entry.');
      historyIndex -= 1;
      bgTab.url = historyStack[historyIndex].url;
      bgTab.title = historyStack[historyIndex].title;
      queueMicrotask(() => tabUpdatedListener?.(id, { status: 'complete' }));
    },
    goForward: async (id) => {
      if (id !== 55) throw new Error(`No tab with id: ${id}`);
      if (historyIndex >= historyStack.length - 1) throw new Error('Cannot go forward: no next history entry.');
      historyIndex += 1;
      bgTab.url = historyStack[historyIndex].url;
      bgTab.title = historyStack[historyIndex].title;
      queueMicrotask(() => tabUpdatedListener?.(id, { status: 'complete' }));
    },
    reload: async (id) => {
      if (id !== 55) throw new Error(`No tab with id: ${id}`);
      reloadCalls += 1;
      queueMicrotask(() => tabUpdatedListener?.(id, { status: 'complete' }));
    },
    sendMessage: async (_tabId, msg) => {
      if (msg.type === 'BROWSERPILOT_PING') return { ok: true };
      if (msg.type === 'BROWSERPILOT_DOM_ACTION' && msg.toolName === 'press_key') {
        throw new Error('The message port closed before a response was received.');
      }
      return { ok: true };
    },
  };

  const bgSandbox = {
    globalThis: {},
    chrome: {
      runtime: {
        id: 'ext-issue6-id',
        getURL: (p) => `chrome-extension://ext-issue6-id/${p}`,
        onInstalled: { addListener: () => {} },
        onMessage: { addListener: (fn) => (bgOnMessage = fn) },
        onConnect: { addListener: () => {} },
      },
      action: { onClicked: { addListener: () => {} } },
      windows: {
        WINDOW_ID_NONE: -1,
        onFocusChanged: { addListener: () => {} },
        onRemoved: { addListener: () => {} },
        get: async (id) => ({ id: id ?? 1, type: 'normal' }),
      },
      tabs: bgTabsApi,
      scripting: { executeScript: async () => {} },
      permissions: { contains: async () => true },
    },
    URL,
    Promise,
    Set,
    Map,
    Array,
    Number,
    Error,
    setTimeout,
    clearTimeout,
    console: { log() {}, warn() {}, error() {} },
  };
  bgSandbox.globalThis = bgSandbox;
  vm.runInNewContext(bgSource, bgSandbox, { filename: 'background.js' });

  const callBg = (msg) =>
    new Promise((resolve) => {
      const ret = bgOnMessage(msg, { id: 'ext-issue6-id' }, resolve);
      if (ret === false || ret === undefined) resolve(undefined);
    });

  const backOk = await callBg({ type: 'BROWSERPILOT_EXEC_TOOL', tabId: 55, toolName: 'go_back', args: {} });
  assert.equal(backOk?.ok, true, 'go_back should succeed');
  assert.equal(backOk?.url, 'https://example.com/page-1');
  assert.equal(backOk?.title, 'Page 1');

  const backNoHistory = await callBg({ type: 'BROWSERPILOT_EXEC_TOOL', tabId: 55, toolName: 'go_back', args: {} });
  assert.equal(backNoHistory?.ok, false, 'go_back with no history must return ok: false');
  assert.ok(/no previous history/i.test(backNoHistory?.error || ''));

  const fwdOk = await callBg({ type: 'BROWSERPILOT_EXEC_TOOL', tabId: 55, toolName: 'go_forward', args: {} });
  assert.equal(fwdOk?.ok, true, 'go_forward should succeed');
  assert.equal(fwdOk?.url, 'https://example.com/page-2');

  const reloadOk = await callBg({ type: 'BROWSERPILOT_EXEC_TOOL', tabId: 55, toolName: 'reload_tab', args: {} });
  assert.equal(reloadOk?.ok, true, 'reload_tab should succeed');
  assert.equal(reloadCalls, 1, 'reload_tab must call ext.tabs.reload');

  // Unsupported API graceful error
  const savedGoForward = bgTabsApi.goForward;
  bgTabsApi.goForward = undefined;
  const fwdUnsupported = await callBg({ type: 'BROWSERPILOT_EXEC_TOOL', tabId: 55, toolName: 'go_forward', args: {} });
  bgTabsApi.goForward = savedGoForward;
  assert.equal(fwdUnsupported?.ok, false, 'go_forward must return ok: false when API is unavailable');
  assert.ok(/not supported/i.test(fwdUnsupported?.error || ''));

  // press_key navigation port-close recovery
  const pressNav = await callBg({
    type: 'BROWSERPILOT_EXEC_TOOL',
    tabId: 55,
    toolName: 'press_key',
    args: { key: 'Enter' },
  });
  assert.equal(pressNav?.ok, true, 'press_key navigation port-close should recover with ok: true');
  assert.equal(pressNav?.navigated, true);

  // --- (c) content.js press_key, hover_element, wait_for_selector ---
  let contentOnMessage = null;
  const activeObservers = new Set();

  class FakeMutationObserver {
    constructor(cb) {
      this._cb = cb;
      this._connected = false;
    }
    observe() {
      this._connected = true;
      activeObservers.add(this);
    }
    disconnect() {
      this._connected = false;
      activeObservers.delete(this);
    }
    trigger() {
      if (this._connected) this._cb([], this);
    }
  }
  const notifyObservers = () => {
    for (const obs of Array.from(activeObservers)) obs.trigger();
  };

  class FakeEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.composed = Boolean(init.composed);
      this.defaultPrevented = false;
      Object.assign(this, init);
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
  }

  class FakeEl {
    constructor(tag, attrs = {}, rect = null) {
      this.nodeType = 1;
      this.isConnected = true;
      this.tagName = tag.toUpperCase();
      this.attrs = { ...attrs };
      this.id = attrs.id || '';
      this.innerText = attrs.text || '';
      this.textContent = attrs.text || '';
      this.style = { display: 'block', visibility: 'visible', opacity: '1' };
      this.children = [];
      this.parentElement = null;
      this.focused = false;
      this.dispatchedEvents = [];
      this._rect = rect || { width: 120, height: 32, top: 80, left: 40, right: 160, bottom: 112 };
    }
    get attributes() {
      return Object.entries(this.attrs).map(([name, value]) => ({ name, value: String(value) }));
    }
    getRootNode() {
      return fakeDoc;
    }
    getAttribute(k) {
      if (k === 'id' && this.id) return this.id;
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === 'id') this.id = String(v);
    }
    removeAttribute(k) {
      delete this.attrs[k];
    }
    matches(sel) {
      if (sel.includes('data-browserpilot-ignore')) return this.attrs['data-browserpilot-ignore'] === 'true';
      if (sel.includes('g-recaptcha')) return (this.attrs.class || '').includes('g-recaptcha');
      return false;
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll() {
      return [];
    }
    getBoundingClientRect() {
      return this._rect;
    }
    checkVisibility() {
      return this.isConnected && this.style.display !== 'none' && this.style.visibility !== 'hidden' && this.style.opacity !== '0';
    }
    scrollIntoView() {}
    focus() {
      this.focused = true;
      fakeDoc.activeElement = this;
    }
    dispatchEvent(evt) {
      this.dispatchedEvents.push(evt);
      return !evt.defaultPrevented;
    }
    appendChild(c) {
      this.children.push(c);
      c.parentElement = this;
      c.isConnected = true;
      return c;
    }
    remove() {
      this.isConnected = false;
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
        this.parentElement = null;
      }
    }
    attachShadow() {
      const sr = new FakeEl('shadow-root');
      this.shadowRoot = sr;
      return sr;
    }
    addEventListener() {}
  }

  const hoverBtn = new FakeEl('button', { id: 'hover-btn', text: 'Hover Menu', 'data-browserpilot-id': 'e1' });
  const keyBtn = new FakeEl('button', { id: 'key-btn', text: 'Shortcut Target', 'data-browserpilot-id': 'e2' });
  const captchaBtn = new FakeEl('button', { id: 'recaptcha-btn', class: 'g-recaptcha', text: 'I am not a robot', 'data-browserpilot-id': 'e3' });
  const spinnerEl = new FakeEl('div', { id: 'loading-spinner', text: 'Loading...' });
  const dynamicEl = new FakeEl('div', { id: 'async-toast', text: 'Saved successfully' });
  dynamicEl.isConnected = false;

  const body = new FakeEl('body', { text: 'Initial page content' });
  body.appendChild(hoverBtn);
  body.appendChild(keyBtn);
  body.appendChild(captchaBtn);
  body.appendChild(spinnerEl);

  const htmlEl = new FakeEl('html');
  htmlEl.appendChild(body);

  const fakeDoc = {
    title: 'Issue 6 VM',
    body,
    documentElement: htmlEl,
    activeElement: body,
    createElement: (tag) => new FakeEl(tag),
    createElementNS: (_ns, tag) => new FakeEl(tag),
    getElementById: (id) => {
      const walk = (n) => {
        if (n.id === id) return n;
        for (const c of n.children || []) {
          const found = walk(c);
          if (found) return found;
        }
        return null;
      };
      return walk(htmlEl);
    },
    querySelector: () => null,
    querySelectorAll: (sel) => {
      if (sel === '::invalid[[[') throw new Error('Invalid selector');
      const all = [];
      const walk = (n) => {
        if (n !== htmlEl) all.push(n);
        for (const c of n.children || []) walk(c);
      };
      walk(htmlEl);
      if (sel === '*') return all;
      if (sel.startsWith('[data-browserpilot-id="')) {
        const m = sel.match(/\[data-browserpilot-id="([^"]+)"\]/);
        return m ? all.filter((n) => n.getAttribute('data-browserpilot-id') === m[1]) : [];
      }
      if (sel.startsWith('#')) {
        const id = sel.slice(1);
        return all.filter((n) => n.id === id);
      }
      return [];
    },
  };

  const cSandbox = {
    globalThis: {},
    window: null,
    document: fakeDoc,
    location: { href: 'https://example.com/app' },
    innerHeight: 800,
    innerWidth: 1200,
    scrollX: 0,
    scrollY: 0,
    CSS: { escape: (s) => String(s) },
    Element: FakeEl,
    HTMLElement: FakeEl,
    HTMLInputElement: class extends FakeEl {},
    HTMLTextAreaElement: class extends FakeEl {},
    HTMLSelectElement: class extends FakeEl {},
    HTMLFormElement: class extends FakeEl {},
    KeyboardEvent: FakeEvent,
    PointerEvent: FakeEvent,
    MouseEvent: FakeEvent,
    Event: FakeEvent,
    MutationObserver: FakeMutationObserver,
    getComputedStyle: (el) => ({
      display: el?.style?.display || 'block',
      visibility: el?.style?.visibility || 'visible',
      opacity: el?.style?.opacity || '1',
      overflow: 'visible',
    }),
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Promise,
    Set,
    Map,
    Array,
    Object,
    RegExp,
    Number,
    String,
    Math,
    Date,
    chrome: {
      runtime: {
        onMessage: { addListener: (fn) => (contentOnMessage = fn) },
        sendMessage: () => Promise.resolve(),
      },
    },
    console: { log() {}, warn() {}, error() {} },
  };
  cSandbox.window = cSandbox;
  cSandbox.globalThis = cSandbox;
  vm.runInNewContext(contentSource, cSandbox, { filename: 'content.js' });

  const sendContent = (msg) =>
    new Promise((resolve) => {
      const ret = contentOnMessage(msg, {}, resolve);
      if (ret === false || ret === undefined) resolve(undefined);
    });

  await sendContent({ type: 'BROWSERPILOT_OPERATING_UI', active: true, actionText: 'Testing', mode: 'acting' });

  // press_key with modifiers & agentId
  const keyRes = await sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'press_key',
    args: { key: 'k', modifiers: ['ctrl', 'shift'], agentId: 'e2' },
  });
  assert.equal(keyRes?.ok, true, 'press_key should succeed');
  assert.equal(keyBtn.focused, true, 'press_key must focus agentId target');
  assert.deepEqual(
    keyBtn.dispatchedEvents.map((e) => e.type),
    ['keydown', 'keyup'],
    'press_key with ctrl modifier should dispatch keydown and keyup (no keypress)',
  );
  assert.equal(keyBtn.dispatchedEvents[0].key, 'k');
  assert.equal(keyBtn.dispatchedEvents[0].code, 'KeyK');
  assert.equal(keyBtn.dispatchedEvents[0].ctrlKey, true);
  assert.equal(keyBtn.dispatchedEvents[0].shiftKey, true);
  assert.equal(keyBtn.dispatchedEvents[0].metaKey, false);

  // press_key Enter without modifiers dispatches keydown, keypress, keyup
  keyBtn.dispatchedEvents.length = 0;
  const enterRes = await sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'press_key',
    args: { key: 'Enter', agentId: 'e2' },
  });
  assert.equal(enterRes?.ok, true);
  assert.deepEqual(keyBtn.dispatchedEvents.map((e) => e.type), ['keydown', 'keypress', 'keyup']);

  // press_key blocks CAPTCHA target
  const keyCaptcha = await sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'press_key',
    args: { key: 'Space', agentId: 'e3' },
  });
  assert.equal(keyCaptcha?.ok, false);
  assert.equal(keyCaptcha?.humanRequired, true, 'press_key must block CAPTCHA target with humanRequired: true');

  // hover_element dispatches full pointer/mouse sequence
  const hoverRes = await sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'hover_element',
    args: { agentId: 'e1' },
  });
  assert.equal(hoverRes?.ok, true, 'hover_element should succeed');
  assert.deepEqual(
    hoverBtn.dispatchedEvents.map((e) => e.type),
    ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove'],
    'hover_element must dispatch pointerover/pointerenter/mouseover/mouseenter/mousemove',
  );

  // hover_element blocks CAPTCHA target (both by selector and agentId)
  const hoverCaptchaSel = await sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'hover_element',
    args: { selector: '#recaptcha-btn' },
  });
  assert.equal(hoverCaptchaSel?.ok, false);
  assert.equal(hoverCaptchaSel?.humanRequired, true, 'hover_element must block CAPTCHA selector');

  const hoverCaptchaId = await sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'hover_element',
    args: { agentId: 'e3' },
  });
  assert.equal(hoverCaptchaId?.ok, false);
  assert.equal(hoverCaptchaId?.humanRequired, true, 'hover_element must block CAPTCHA agentId');

  // wait_for_selector: appearance via MutationObserver
  const appearPromise = sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'wait_for_selector',
    args: { selector: '#async-toast', text: 'Saved', state: 'visible', timeoutMs: 2000 },
  });
  setTimeout(() => {
    body.appendChild(dynamicEl);
    notifyObservers();
  }, 30);
  const appearRes = await appearPromise;
  assert.equal(appearRes?.ok, true, 'wait_for_selector appearance should succeed');
  assert.equal(appearRes?.matched, true);
  assert.equal(activeObservers.size, 0, 'MutationObserver must disconnect after match');

  // wait_for_selector: disappearance (hidden) via MutationObserver
  const hidePromise = sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'wait_for_selector',
    args: { selector: '#loading-spinner', state: 'hidden', timeoutMs: 2000 },
  });
  setTimeout(() => {
    spinnerEl.style.display = 'none';
    notifyObservers();
  }, 30);
  const hideRes = await hidePromise;
  assert.equal(hideRes?.ok, true, 'wait_for_selector hidden should succeed');
  assert.equal(activeObservers.size, 0, 'MutationObserver must disconnect after hide match');

  // wait_for_selector: disappearance (detached) via MutationObserver
  const detachPromise = sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'wait_for_selector',
    args: { selector: '#async-toast', state: 'detached', timeoutMs: 2000 },
  });
  setTimeout(() => {
    dynamicEl.remove();
    notifyObservers();
  }, 30);
  const detachRes = await detachPromise;
  assert.equal(detachRes?.ok, true, 'wait_for_selector detached should succeed');

  // wait_for_selector: timeout
  const timeoutRes = await sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'wait_for_selector',
    args: { selector: '#never-appears', state: 'visible', timeoutMs: 120 },
  });
  assert.equal(timeoutRes?.ok, false, 'wait_for_selector timeout must return ok: false');
  assert.equal(timeoutRes?.timedOut, true, 'wait_for_selector timeout must set timedOut: true');
  assert.equal(activeObservers.size, 0, 'MutationObserver must disconnect on timeout');

  // wait_for_selector: CAPTCHA selector blocked
  const waitCaptcha = await sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'wait_for_selector',
    args: { selector: '.g-recaptcha' },
  });
  assert.equal(waitCaptcha?.ok, false);
  assert.equal(waitCaptcha?.humanRequired, true, 'wait_for_selector must block CAPTCHA selector');

  // wait_for_selector: abort via operating end (abortGeneration / abortListeners)
  const abortPromise = sendContent({
    type: 'BROWSERPILOT_DOM_ACTION',
    toolName: 'wait_for_selector',
    args: { selector: '#never-appears-abort', state: 'visible', timeoutMs: 5000 },
  });
  setTimeout(() => {
    sendContent({ type: 'BROWSERPILOT_OPERATING_UI', active: false, actionText: '' });
  }, 30);
  const abortRes = await abortPromise;
  assert.equal(abortRes?.ok, false, 'Aborted wait_for_selector must return ok: false');
  assert.equal(abortRes?.aborted, true, 'Aborted wait_for_selector must set aborted: true');
  assert.equal(activeObservers.size, 0, 'MutationObserver must disconnect on abort');
});

const failedCount = results.filter((r) => !r.ok).length;
console.log(`\nSummary: ${results.length - failedCount}/${results.length} checks passed.`);
if (failedCount > 0) process.exit(1);
