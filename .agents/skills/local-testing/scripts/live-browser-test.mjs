#!/usr/bin/env node
// Zero-dependency live browser E2E test runner for BrowserPilot.
// Launches real Chrome/Chromium/Edge via CDP (Node built-in WebSocket + http),
// loads dist/chrome/ as an unpacked MV3 extension, serves a local fixture web app
// plus a deterministic mock OpenAI-compatible LLM server, and verifies:
//   1. Unpacked MV3 load, zero SW/panel/page exceptions & CSP errors, settings persistence
//   2. Full E2E autonomous run (get_page_context + Shadow DOM + password redaction +
//      invisible-reCAPTCHA non-blocking, type_text, select_option, click_element,
//      Shadow DOM overlay rendering, extract_data ignore filtering, navigate_tab)
//   3. Live cross-origin host:port navigation HITL confirmation & denial
//   4. Live in-page HUD Stop button abort & overlay cleanup
//   5. Live visible CAPTCHA fixture HITL pause guardrail (never clicks/solves)
//   6. Live multi-tab workflow (list_tabs -> open_tab -> get_page_context/extract_data ->
//      switch_tab -> close_tab(owned) succeeds -> close_tab(root) rejected)
//   7. Live switch_tab HITL confirmation banner on user-opened non-allowed tab & Deny blocks it
//   8. Live panel-close mid-run clears overlays on ALL pinned tabs (BROWSERPILOT_PIN_TABS)
//
// Usage:
//   node .agents/skills/local-testing/scripts/live-browser-test.mjs [--headed] [--screenshots]
//   BROWSER_BIN="/path/to/chrome" node .agents/skills/local-testing/scripts/live-browser-test.mjs

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../../../..');
const DIST_CHROME = path.join(ROOT, 'dist', 'chrome');
const HEADED = process.argv.includes('--headed');
const CAPTURE_STEP_LIMIT_ARG = process.argv.find((a) => a.startsWith('--capture-step-limit-dir='));
const CAPTURE_STEP_LIMIT_DIR = CAPTURE_STEP_LIMIT_ARG
  ? CAPTURE_STEP_LIMIT_ARG.slice('--capture-step-limit-dir='.length)
  : '';
const CAPTURE_ISSUE12_ARG = process.argv.find((a) => a.startsWith('--capture-issue12-dir='));
const CAPTURE_ISSUE12_DIR = CAPTURE_ISSUE12_ARG
  ? CAPTURE_ISSUE12_ARG.slice('--capture-issue12-dir='.length)
  : '';
const CAPTURE_ISSUE16_ARG = process.argv.find((a) => a.startsWith('--capture-issue16-dir='));
const CAPTURE_ISSUE16_DIR = CAPTURE_ISSUE16_ARG
  ? CAPTURE_ISSUE16_ARG.slice('--capture-issue16-dir='.length)
  : '';
const CAPTURE_ISSUE19_ARG = process.argv.find((a) => a.startsWith('--capture-issue19-dir='));
const CAPTURE_ISSUE19_DIR = CAPTURE_ISSUE19_ARG
  ? CAPTURE_ISSUE19_ARG.slice('--capture-issue19-dir='.length)
  : '';
const CAPTURE_ISSUE6_ARG = process.argv.find((a) => a.startsWith('--capture-issue6-dir='));
const CAPTURE_ISSUE6_DIR = CAPTURE_ISSUE6_ARG
  ? CAPTURE_ISSUE6_ARG.slice('--capture-issue6-dir='.length)
  : '';
const CAPTURE_SCREENSHOTS = process.argv.includes('--screenshots');
const SCREENSHOT_DIR = path.join(ROOT, 'docs', 'screenshots', 'multi-tab');

// ---------------------------------------------------------------------------
// 1. Minimal zero-dependency CDP client over Node's built-in WebSocket
// ---------------------------------------------------------------------------
class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', (err) => reject(new Error(`CDP WebSocket error: ${err?.message || err}`)), {
        once: true,
      });
      ws.addEventListener('message', (evt) => {
        const msg = JSON.parse(String(evt.data));
        if (msg.id) {
          const p = this.pending.get(msg.id);
          if (!p) return;
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(`CDP ${p.method}: ${msg.error.message}`));
          else p.resolve(msg.result);
        } else if (msg.method) {
          const key = `${msg.sessionId || ''}:${msg.method}`;
          for (const fn of this.listeners.get(key) || []) fn(msg.params);
          for (const fn of this.listeners.get(`*:${msg.method}`) || []) fn(msg.params, msg.sessionId);
        }
      });
    });
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify(payload));
    });
  }

  on(method, fn, sessionId = '*') {
    const key = `${sessionId}:${method}`;
    if (!this.listeners.has(key)) this.listeners.set(key, new Set());
    this.listeners.get(key).add(fn);
    return () => this.listeners.get(key)?.delete(fn);
  }

  async eval(sessionId, expression) {
    const res = await this.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
    );
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text;
      throw new Error(`Runtime.evaluate exception: ${desc}`);
    }
    return res.result?.value;
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function waitFor(fn, { timeoutMs = 12000, intervalMs = 120, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastVal;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label} (last=${JSON.stringify(lastVal)})`);
}

function findBrowserBinary() {
  if (process.env.BROWSER_BIN && fs.existsSync(process.env.BROWSER_BIN)) {
    return process.env.BROWSER_BIN;
  }
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : process.platform === 'win32'
        ? [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/bin/microsoft-edge',
          ];

  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error('No Chromium-based browser found. Set BROWSER_BIN=/path/to/chrome.');
}

// ---------------------------------------------------------------------------
// 2. Local Fixture Web App + Deterministic Mock OpenAI-Compatible LLM Server
// ---------------------------------------------------------------------------
function startFixtureServer() {
  const state = {
    lastPageContext: null,
    lastExtractResult: null,
    llmRequests: [],
    slowToolDelayMs: 0,
    multitab: {},
    holdBeforeSwitch: null,
    releaseBeforeSwitch: null,
    tokenPruningRequestMessages: null,
    holdTokenPruningMidRun: null,
    releaseTokenPruningMidRun: null,
    diagnostics: {},
    holdDiagnosticsMidRun: null,
    releaseDiagnosticsMidRun: null,
    overlayUx: {},
    overlayHolds: {},
    overlayArrived: {},
    domHistory: {},
    domHistoryHolds: {},
    domHistoryArrived: {},
  };

  const HOME_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>BrowserPilot Live Fixture</title></head>
<body style="font-family: sans-serif; padding: 20px;">
  <h1>BrowserPilot Live Test Page</h1>
  <form id="demo-form">
    <label for="name-input">Name</label>
    <input id="name-input" name="full_name" type="text" placeholder="Enter name" />
    <label for="pw-input">Password</label>
    <input id="pw-input" name="user_password" type="password" value="live-secret-password-99" />
    <label for="plan-select">Plan</label>
    <select id="plan-select" name="plan">
      <option value="free">Free</option>
      <option value="pro">Pro Plan</option>
    </select>
    <button id="apply-btn" type="button">Apply Changes</button>
    <button id="invisible-recaptcha-btn" type="button" class="g-recaptcha" data-sitekey="fake-sitekey" data-size="invisible">Silent Submit</button>
  </form>
  <p id="status-output">Waiting</p>
  <div id="shadow-host"></div>
  <div class="item">Alpha Item</div>
  <div class="item">Beta Item</div>
  <a id="checkout-link" href="/checkout">Go to Checkout</a>
  <script>
    document.getElementById('apply-btn').addEventListener('click', () => {
      const name = document.getElementById('name-input').value;
      const plan = document.getElementById('plan-select').value;
      document.getElementById('status-output').textContent = 'Applied:' + name + ':' + plan;
    });
    const host = document.getElementById('shadow-host');
    const sr = host.attachShadow({ mode: 'open' });
    const sbtn = document.createElement('button');
    sbtn.id = 'shadow-btn';
    sbtn.textContent = 'Shadow Action';
    sbtn.addEventListener('click', () => { sbtn.textContent = 'Shadow Clicked'; });
    sr.appendChild(sbtn);
  </script>
</body>
</html>`;

  const CHECKOUT_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Checkout Complete</title></head>
<body><h1>Checkout Page</h1><p id="checkout-msg">Ready for checkout</p></body>
</html>`;

  const CAPTCHA_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Security Check</title></head>
<body>
  <h1>Verify you are human</h1>
  <div class="g-recaptcha" data-sitekey="mock-visible-sitekey" style="width: 304px; height: 78px; border: 1px solid #ccc;">
    Mock CAPTCHA widget
  </div>
</body>
</html>`;

  const SECOND_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Second Research Tab</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, sans-serif; padding: 32px; max-width: 720px; line-height: 1.5;">
  <h1>Second Research Tab</h1>
  <p>This background tab was opened by BrowserPilot during a multi-tab research workflow.</p>
  <ul id="facts-list">
    <li class="fact">Multi-tab fact A: 42</li>
    <li class="fact">Multi-tab fact B: verified</li>
  </ul>
  <button id="second-action-btn" type="button">Acknowledge Research</button>
</body>
</html>`;

  const USER_TAB_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>User Private Tab</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, sans-serif; padding: 32px;">
  <h1>User Private Tab</h1>
  <p id="user-tab-secret">Opened manually by the user — requires HITL approval before the agent may switch to it.</p>
</body>
</html>`;

  const DIAGNOSTICS_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Diagnostics Local Fixture</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, sans-serif; padding: 28px;">
  <h1>Local Dev App Diagnostics Fixture</h1>
  <p id="diag-status">Ready</p>
  <button id="trigger-diag-errors" type="button">Trigger Dev Errors</button>
  <script>
    document.getElementById('trigger-diag-errors').addEventListener('click', () => {
      document.getElementById('diag-status').textContent = 'Triggered';
      fetch('/api/diag-fail?api_key=leakme123&safe=ok').catch(() => {});
      setTimeout(() => {
        throw new Error('DIAG_RUNTIME_BOOM token=supersecret123');
      }, 10);
      Promise.reject(new Error('DIAG_REJECTION_BOOM api_key=sk_live_999'));
    });
  </script>
</body>
</html>`;

  const OVERLAY_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Overlay UX Fixture</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; margin: 0; padding: 56px 32px 48px; background: #f8fafc; color: #0f172a; min-height: 1800px; }
    #top-nav-btn { position: fixed; top: 8px; left: 24px; padding: 6px 12px; border-radius: 8px; border: 1px solid #cbd5e1; background: #ffffff; color: #0f172a; font-weight: 600; cursor: pointer; }
    .hero { max-width: 820px; margin: 0 auto 24px; }
    .hero h1 { margin: 0 0 8px; font-size: 24px; }
    .hero p { margin: 0; color: #475569; font-size: 14px; }
    .cards { max-width: 820px; margin: 0 auto 24px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
    .extract-card { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px 16px; box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04); }
    .extract-card strong { display: block; font-size: 13px; color: #334155; margin-bottom: 4px; }
    .extract-card span { font-size: 18px; font-weight: 700; color: #0f172a; }
    .controls { max-width: 820px; margin: 0 auto 24px; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 16px; display: flex; gap: 10px; align-items: center; }
    #overlay-note-input { flex: 1; padding: 8px 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 14px; }
    #overlay-apply-btn { padding: 8px 14px; border-radius: 8px; border: none; background: #2563eb; color: #ffffff; font-weight: 600; cursor: pointer; }
    .lower-section { max-width: 820px; margin: 480px auto 0; padding: 24px; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; }
  </style>
</head>
<body>
  <button id="top-nav-btn" type="button">Quick Filter</button>
  <div class="hero">
    <h1>BrowserPilot Live Dashboard</h1>
    <p id="overlay-status">Ready for autonomous inspection and interaction.</p>
  </div>
  <div class="cards">
    <div class="extract-card"><strong>Active Sessions</strong><span>1,284</span></div>
    <div class="extract-card"><strong>Median Latency</strong><span>42 ms</span></div>
    <div class="extract-card"><strong>Success Rate</strong><span>99.94%</span></div>
    <div class="extract-card"><strong>Queue Depth</strong><span>7 tasks</span></div>
  </div>
  <div class="controls">
    <input id="overlay-note-input" name="overlay_note" type="text" placeholder="Add review note..." />
    <button id="overlay-apply-btn" type="button">Save Note</button>
  </div>
  <div class="lower-section">
    <h2>Detailed Telemetry</h2>
    <p>Scroll target section verifying directional scroll cues and viewport navigation.</p>
  </div>
  <script>
    document.getElementById('top-nav-btn').addEventListener('click', () => {
      document.getElementById('overlay-status').textContent = 'Quick Filter clicked';
    });
    document.getElementById('overlay-apply-btn').addEventListener('click', () => {
      document.getElementById('overlay-status').textContent = 'Saved: ' + document.getElementById('overlay-note-input').value;
    });
  </script>
</body>
</html>`;

  const DOM_HISTORY_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>DOM &amp; History Tools Fixture</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; margin: 0; padding: 32px; background: #f8fafc; color: #0f172a; }
    .container { max-width: 820px; margin: 0 auto; }
    h1 { margin: 0 0 6px; font-size: 24px; }
    .subtitle { margin: 0 0 24px; color: #475569; font-size: 14px; }
    .grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
    .card { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 18px; box-shadow: 0 1px 3px rgba(15, 23, 42, 0.05); }
    .card h2 { margin: 0 0 10px; font-size: 15px; color: #1e293b; }
    button { padding: 8px 14px; border-radius: 8px; border: 1px solid #cbd5e1; background: #2563eb; color: #ffffff; font-weight: 600; cursor: pointer; }
    #hover-dropdown { display: none; margin-top: 12px; padding: 10px 12px; border-radius: 8px; background: #eff6ff; border: 1px solid #bfdbfe; color: #1d4ed8; font-size: 13px; font-weight: 600; }
    .status { margin-top: 12px; font-size: 13px; color: #334155; padding: 8px 10px; border-radius: 8px; background: #f1f5f9; }
    .status.done { background: #ecfdf5; color: #047857; border: 1px solid #a7f3d0; font-weight: 600; }
    #async-spinner { display: none; margin-top: 12px; font-size: 13px; color: #0d9488; font-weight: 600; }
    #async-result { margin-top: 12px; padding: 10px 12px; border-radius: 8px; background: #ecfdf5; border: 1px solid #6ee7b7; color: #065f46; font-size: 13px; font-weight: 600; }
  </style>
</head>
<body>
  <div class="container">
    <h1>DOM &amp; History Tools Playground</h1>
    <p class="subtitle">Testing hover_element, press_key, wait_for_selector, go_back, go_forward, and reload_tab.</p>
    <div class="grid">
      <div class="card">
        <h2>1. Hover Menu</h2>
        <button id="hover-menu-btn" type="button">Hover For Menu</button>
        <div id="hover-dropdown">Hover Menu Active</div>
        <div id="hover-events" class="status">Events: none</div>
      </div>
      <div class="card">
        <h2>2. Keyboard Shortcut</h2>
        <button id="shortcut-btn" type="button">Shortcut Target</button>
        <div id="shortcut-status" class="status">Waiting for Ctrl+K</div>
      </div>
      <div class="card">
        <h2>3. Smart Async Wait</h2>
        <button id="load-async-btn" type="button">Load Async Data</button>
        <div id="async-spinner">Loading async payload...</div>
        <div id="async-container"></div>
      </div>
    </div>
  </div>
  <script>
    const hoverEvents = [];
    const hoverBtn = document.getElementById('hover-menu-btn');
    for (const evtName of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']) {
      hoverBtn.addEventListener(evtName, () => {
        if (!hoverEvents.includes(evtName)) hoverEvents.push(evtName);
        document.getElementById('hover-dropdown').style.display = 'block';
        const el = document.getElementById('hover-events');
        el.textContent = 'Events: ' + hoverEvents.join(', ');
        el.classList.add('done');
      });
    }
    const shortcutBtn = document.getElementById('shortcut-btn');
    shortcutBtn.addEventListener('keydown', (e) => {
      if (e.ctrlKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        const el = document.getElementById('shortcut-status');
        el.textContent = 'Shortcut Ctrl+K activated';
        el.classList.add('done');
      }
    });
    document.getElementById('load-async-btn').addEventListener('click', () => {
      const spinner = document.getElementById('async-spinner');
      const container = document.getElementById('async-container');
      container.innerHTML = '';
      spinner.style.display = 'block';
      setTimeout(() => {
        spinner.style.display = 'none';
        const res = document.createElement('div');
        res.id = 'async-result';
        res.textContent = 'Async payload loaded';
        container.appendChild(res);
      }, 260);
    });
  </script>
</body>
</html>`;

  const DOM_HISTORY_NEXT_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>DOM &amp; History Next Page</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; margin: 0; padding: 48px 32px; background: #f8fafc; color: #0f172a; }
    .card { max-width: 640px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 24px; }
    h1 { margin: 0 0 8px; font-size: 22px; }
    p { margin: 0 0 12px; color: #475569; }
    .badge { display: inline-block; padding: 6px 12px; border-radius: 999px; background: #eff6ff; color: #1d4ed8; font-weight: 600; font-size: 13px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>History Destination Page</h1>
    <p>Verifying cross-browser go_back, go_forward, and reload_tab navigation.</p>
    <div id="next-page-token" class="badge">Loaded</div>
  </div>
  <script>
    window.__nextPageBootToken = 'boot-' + Math.random().toString(36).slice(2, 10);
    document.getElementById('next-page-token').textContent = 'Page token: ' + window.__nextPageBootToken;
  </script>
</body>
</html>`;

  function buildMockLlmResponse(body) {
    const msgs = body.messages || [];
    const userPrompt = [...msgs].reverse().find((m) => m.role === 'user')?.content || '';
    const toolMsgs = msgs.filter((m) => m.role === 'tool');

    const toolCall = (id, name, args) => ({
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
          },
        },
      ],
    });
    const finalMsg = (content) => ({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }],
    });

    // Scenario A: Full E2E flow
    if (userPrompt.includes('[E2E]')) {
      if (toolMsgs.length === 0) return toolCall('tc1', 'get_page_context', { includeText: true });
      if (toolMsgs.length === 1) {
        const ctx = JSON.parse(toolMsgs[0].content);
        state.lastPageContext = ctx;
        const nameEl = ctx.elements.find((e) => e.name === 'full_name');
        const planEl = ctx.elements.find((e) => e.name === 'plan');
        const applyEl = ctx.elements.find((e) => e.text === 'Apply Changes');
        const shadowEl = ctx.elements.find((e) => e.text === 'Shadow Action');
        return {
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                tool_calls: [
                  { id: 'tc2', type: 'function', function: { name: 'type_text', arguments: JSON.stringify({ agentId: nameEl.id, text: 'Ada Lovelace' }) } },
                  { id: 'tc3', type: 'function', function: { name: 'select_option', arguments: JSON.stringify({ agentId: planEl.id, value: 'pro' }) } },
                  { id: 'tc4', type: 'function', function: { name: 'click_element', arguments: JSON.stringify({ agentId: applyEl.id }) } },
                  { id: 'tc5', type: 'function', function: { name: 'click_element', arguments: JSON.stringify({ agentId: shadowEl.id }) } },
                ],
              },
            },
          ],
        };
      }
      if (toolMsgs.length === 5) {
        return {
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                tool_calls: [
                  { id: 'tc6a', type: 'function', function: { name: 'extract_data', arguments: JSON.stringify({ selector: '#status-output, #shadow-btn', limit: 10 }) } },
                  { id: 'tc6b', type: 'function', function: { name: 'extract_data', arguments: JSON.stringify({ selector: 'div', limit: 10 }) } },
                ],
              },
            },
          ],
        };
      }
      if (toolMsgs.length === 7) {
        state.lastMutationCheck = JSON.parse(toolMsgs[5].content);
        state.lastExtractResult = JSON.parse(toolMsgs[6].content);
        return toolCall('tc7', 'navigate_tab', { url: '/checkout' });
      }
      return finalMsg('E2E_SUCCESS: filled form, clicked shadow button, extracted items, navigated to checkout.');
    }

    // Scenario B: Cross-origin host:port HITL confirmation
    if (userPrompt.includes('[CROSS_ORIGIN]')) {
      if (toolMsgs.length === 0) return toolCall('co1', 'navigate_tab', { url: 'evil.com:8443/exfil' });
      return finalMsg('CROSS_ORIGIN_HANDLED: ' + toolMsgs[0].content);
    }

    // Scenario C: HUD Stop / Abort during wait_briefly
    if (userPrompt.includes('[ABORT]')) {
      if (toolMsgs.length === 0) return toolCall('ab1', 'wait_briefly', { ms: 2000 });
      return toolCall('ab2', 'wait_briefly', { ms: 2000 });
    }

    // Scenario D: Visible CAPTCHA HITL guardrail
    if (userPrompt.includes('[CAPTCHA]')) {
      if (toolMsgs.length === 0) return toolCall('cap1', 'get_page_context', { includeText: true });
      return finalMsg('CAPTCHA_DONE');
    }

    // Scenario E: Step-limit pause -> Continue (+25 steps) -> complete
    if (userPrompt.includes('[STEP_LIMIT_CONTINUE]')) {
      if (toolMsgs.length < 25) {
        return toolCall('slc_' + (toolMsgs.length + 1), 'extract_data', { selector: 'h1', limit: 1 });
      }
      return finalMsg('STEP_LIMIT_CONTINUED_SUCCESS: completed after extending step budget.');
    }

    // Scenario F: Step-limit pause -> Stop -> clean stop notice
    if (userPrompt.includes('[STEP_LIMIT_STOP]')) {
      return toolCall('sls_' + (toolMsgs.length + 1), 'extract_data', { selector: 'h1', limit: 1 });
    }

    // Scenario G: Multi-tab E2E workflow
    if (userPrompt.includes('[MULTITAB]')) {
      if (toolMsgs.length === 0) return toolCall('mt1', 'list_tabs', {});
      if (toolMsgs.length === 1) {
        state.multitab.listTabs = JSON.parse(toolMsgs[0].content);
        return toolCall('mt2', 'open_tab', { url: '/second' });
      }
      if (toolMsgs.length === 2) {
        state.multitab.openTab = JSON.parse(toolMsgs[1].content);
        return toolCall('mt3', 'get_page_context', { includeText: true });
      }
      if (toolMsgs.length === 3) {
        state.multitab.secondContext = JSON.parse(toolMsgs[2].content);
        return toolCall('mt4', 'extract_data', { selector: '.fact', limit: 10 });
      }
      if (toolMsgs.length === 4) {
        state.multitab.secondExtract = JSON.parse(toolMsgs[3].content);
        return toolCall('mt5', 'switch_tab', { tabId: state.multitab.listTabs.targetTabId });
      }
      if (toolMsgs.length === 5) {
        state.multitab.switchBack = JSON.parse(toolMsgs[4].content);
        return toolCall('mt6', 'close_tab', { tabId: state.multitab.openTab.tabId });
      }
      if (toolMsgs.length === 6) {
        state.multitab.closeOwned = JSON.parse(toolMsgs[5].content);
        return toolCall('mt7', 'close_tab', { tabId: state.multitab.listTabs.targetTabId });
      }
      if (toolMsgs.length === 7) {
        state.multitab.closeRoot = JSON.parse(toolMsgs[6].content);
      }
      return finalMsg(
        'MULTITAB_SUCCESS: listed tabs, opened /second, extracted facts, switched back to root, closed owned tab, and rejected closing root tab.',
      );
    }

    // Scenario H: switch_tab HITL confirmation on user-opened non-allowed tab
    if (userPrompt.includes('[SWITCH_HITL]')) {
      if (toolMsgs.length === 0) return toolCall('sh1', 'list_tabs', {});
      if (toolMsgs.length === 1) {
        const listed = JSON.parse(toolMsgs[0].content);
        const userTab = (listed.tabs || []).find((t) => t.url.includes('/user-tab'));
        state.multitab.userTabId = userTab?.tabId;
        return toolCall('sh2', 'switch_tab', { tabId: userTab.tabId });
      }
      state.multitab.switchDenied = JSON.parse(toolMsgs[1].content);
      return finalMsg('SWITCH_HITL_HANDLED: ' + toolMsgs[1].content);
    }

    // Scenario I: Multi-tab panel-close disconnect cleanup
    if (userPrompt.includes('[MULTITAB_DISCONNECT]')) {
      if (toolMsgs.length === 0) return toolCall('md1', 'open_tab', { url: '/second' });
      return toolCall(`md_wait_${toolMsgs.length}`, 'wait_briefly', { ms: 2000 });
    }

    // Scenario J: Smart DOM context pruning + live token usage meter
    if (userPrompt.includes('[TOKEN_PRUNING]')) {
      if (toolMsgs.length === 0) {
        return {
          ...toolCall('tp1', 'get_page_context', { includeText: true }),
          usage: { prompt_tokens: 420, completion_tokens: 80, total_tokens: 500 },
        };
      }
      if (toolMsgs.length === 1) {
        return {
          ...toolCall('tp2', 'get_page_context', { includeText: true }),
          usage: { prompt_tokens: 540, completion_tokens: 90, total_tokens: 630 },
        };
      }
      if (toolMsgs.length === 2) {
        return {
          ...toolCall('tp3', 'get_page_context', { includeText: true }),
          usage: { prompt_tokens: 660, completion_tokens: 110, total_tokens: 770 },
        };
      }
      state.tokenPruningRequestMessages = msgs;
      return {
        ...finalMsg('TOKEN_PRUNING_SUCCESS: verified smart DOM pruning and live token usage meter.'),
        usage: { prompt_tokens: 480, completion_tokens: 120, total_tokens: 600 },
      };
    }

    // Scenario K: Endpoint omitting usage metadata keeps token meter hidden
    if (userPrompt.includes('[NO_USAGE]')) {
      return finalMsg('NO_USAGE_OK: completed without usage metadata.');
    }

    // Scenario L: Developer Diagnostics disabled -> tool omitted & direct invocation gated cleanly
    if (userPrompt.includes('[DIAG_DISABLED]')) {
      if (toolMsgs.length === 0) {
        state.diagnostics.disabledTools = (body.tools || []).map((t) => t.function?.name);
        return toolCall('dd1', 'get_page_diagnostics', {});
      }
      state.diagnostics.disabledResult = JSON.parse(toolMsgs[0].content);
      return finalMsg('DIAG_DISABLED_OK: ' + toolMsgs[0].content);
    }

    // Scenario M: Developer Diagnostics enabled on 127.0.0.1 -> trigger errors, capture, verify redaction & clear
    if (userPrompt.includes('[DIAG_ENABLED]')) {
      if (toolMsgs.length === 0) {
        state.diagnostics.enabledTools = (body.tools || []).map((t) => t.function?.name);
        return toolCall('de1', 'get_page_context', { includeText: true });
      }
      if (toolMsgs.length === 1) {
        const ctx = JSON.parse(toolMsgs[0].content);
        const btn = ctx.elements.find((e) => e.text === 'Trigger Dev Errors');
        return {
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                tool_calls: [
                  { id: 'de2', type: 'function', function: { name: 'click_element', arguments: JSON.stringify({ agentId: btn.id }) } },
                  { id: 'de3', type: 'function', function: { name: 'wait_briefly', arguments: JSON.stringify({ ms: 350 }) } },
                ],
              },
            },
          ],
        };
      }
      if (toolMsgs.length === 3) {
        return toolCall('de4', 'get_page_diagnostics', { clear: true });
      }
      if (toolMsgs.length === 4) {
        state.diagnostics.captured = JSON.parse(toolMsgs[3].content);
        return toolCall('de5', 'get_page_diagnostics', {});
      }
      state.diagnostics.afterClear = JSON.parse(toolMsgs[4].content);
      return finalMsg(
        'DIAG_ENABLED_SUCCESS: captured redacted runtime error, unhandled promise rejection, and HTTP 500 resource failure.',
      );
    }

    // Scenario N: Enhanced in-page agent overlay UX (Issue #19)
    if (userPrompt.includes('[OVERLAY_UX]')) {
      if (toolMsgs.length === 0) {
        return toolCall('ov1', 'get_page_context', { includeText: true });
      }
      if (toolMsgs.length === 1) {
        state.overlayUx.context = JSON.parse(toolMsgs[0].content);
        return toolCall('ov2', 'extract_data', { selector: '.extract-card', limit: 10 });
      }
      if (toolMsgs.length === 2) {
        state.overlayUx.extract = JSON.parse(toolMsgs[1].content);
        const topBtn = state.overlayUx.context.elements.find((e) => e.text === 'Quick Filter');
        return toolCall('ov3', 'click_element', { agentId: topBtn.id });
      }
      if (toolMsgs.length === 3) {
        state.overlayUx.click = JSON.parse(toolMsgs[2].content);
        const noteInput = state.overlayUx.context.elements.find((e) => e.name === 'overlay_note');
        return toolCall('ov4', 'type_text', { agentId: noteInput.id, text: 'Verified overlay UX' });
      }
      if (toolMsgs.length === 4) {
        state.overlayUx.type = JSON.parse(toolMsgs[3].content);
        return toolCall('ov5', 'scroll_page', { direction: 'down', amount: 420 });
      }
      state.overlayUx.scroll = JSON.parse(toolMsgs[4].content);
      return finalMsg(
        'OVERLAY_UX_SUCCESS: verified SVG arrow cursor, scan sweep, extraction highlights, scroll cue, and HUD modes.',
      );
    }

    // Scenario O: Keyboard, hover, history & smart wait DOM tools (Issue #6)
    if (userPrompt.includes('[DOM_HISTORY_TOOLS]')) {
      if (toolMsgs.length === 0) {
        return toolCall('dh1', 'get_page_context', { includeText: true });
      }
      if (toolMsgs.length === 1) {
        state.domHistory.context = JSON.parse(toolMsgs[0].content);
        const hoverBtn = state.domHistory.context.elements.find((e) => e.text === 'Hover For Menu');
        return toolCall('dh2', 'hover_element', { agentId: hoverBtn.id });
      }
      if (toolMsgs.length === 2) {
        state.domHistory.hover = JSON.parse(toolMsgs[1].content);
        const shortcutBtn = state.domHistory.context.elements.find((e) => e.text === 'Shortcut Target');
        return toolCall('dh3', 'press_key', { key: 'k', modifiers: ['ctrl'], agentId: shortcutBtn.id });
      }
      if (toolMsgs.length === 3) {
        state.domHistory.pressKey = JSON.parse(toolMsgs[2].content);
        const asyncBtn = state.domHistory.context.elements.find((e) => e.text === 'Load Async Data');
        return toolCall('dh4', 'click_element', { agentId: asyncBtn.id });
      }
      if (toolMsgs.length === 4) {
        state.domHistory.clickAsync = JSON.parse(toolMsgs[3].content);
        return toolCall('dh5', 'wait_for_selector', {
          selector: '#async-result',
          text: 'Async payload loaded',
          state: 'visible',
          timeoutMs: 4000,
        });
      }
      if (toolMsgs.length === 5) {
        state.domHistory.waitVisible = JSON.parse(toolMsgs[4].content);
        return toolCall('dh6', 'wait_for_selector', {
          selector: '#async-spinner',
          state: 'hidden',
          timeoutMs: 4000,
        });
      }
      if (toolMsgs.length === 6) {
        state.domHistory.waitHidden = JSON.parse(toolMsgs[5].content);
        return toolCall('dh7', 'navigate_tab', { url: '/dom-history-next' });
      }
      if (toolMsgs.length === 7) {
        state.domHistory.navNext = JSON.parse(toolMsgs[6].content);
        return toolCall('dh8', 'go_back', {});
      }
      if (toolMsgs.length === 8) {
        state.domHistory.goBack = JSON.parse(toolMsgs[7].content);
        return toolCall('dh9', 'go_forward', {});
      }
      if (toolMsgs.length === 9) {
        state.domHistory.goForward = JSON.parse(toolMsgs[8].content);
        return toolCall('dh10', 'reload_tab', {});
      }
      state.domHistory.reloadTab = JSON.parse(toolMsgs[9].content);
      return finalMsg(
        'DOM_HISTORY_SUCCESS: verified hover_element, press_key, wait_for_selector, go_back, go_forward, and reload_tab.',
      );
    }

    return finalMsg('OK');
  }

  const server = http.createServer((req, res) => {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', async () => {
        const body = JSON.parse(raw || '{}');
        state.llmRequests.push(body);
        const msgs = body.messages || [];
        const userPrompt = [...msgs].reverse().find((m) => m.role === 'user')?.content || '';
        const toolMsgs = msgs.filter((m) => m.role === 'tool');
        if (userPrompt.includes('[MULTITAB]') && toolMsgs.length === 4 && state.holdBeforeSwitch) {
          await state.holdBeforeSwitch;
        }
        if (userPrompt.includes('[TOKEN_PRUNING]') && toolMsgs.length === 2 && state.holdTokenPruningMidRun) {
          await state.holdTokenPruningMidRun;
        }
        if (userPrompt.includes('[DIAG_ENABLED]') && toolMsgs.length === 3 && state.holdDiagnosticsMidRun) {
          await state.holdDiagnosticsMidRun;
        }
        if (userPrompt.includes('[OVERLAY_UX]') && state.overlayHolds[toolMsgs.length]) {
          state.overlayArrived[toolMsgs.length]?.();
          await state.overlayHolds[toolMsgs.length];
        }
        if (userPrompt.includes('[DOM_HISTORY_TOOLS]') && state.domHistoryHolds[toolMsgs.length]) {
          state.domHistoryArrived[toolMsgs.length]?.();
          await state.domHistoryHolds[toolMsgs.length];
        }
        if (state.slowToolDelayMs > 0) {
          await new Promise((r) => setTimeout(r, state.slowToolDelayMs));
        }
        const reply = buildMockLlmResponse(body);
        res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
        res.end(JSON.stringify(reply));
      });
      return;
    }

    if (req.url === '/checkout') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(CHECKOUT_HTML);
      return;
    }

    if (req.url === '/captcha-fixture') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(CAPTCHA_HTML);
      return;
    }

    if (req.url === '/second') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(SECOND_HTML);
      return;
    }

    if (req.url === '/user-tab') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(USER_TAB_HTML);
      return;
    }

    if (req.url === '/diagnostics-fixture') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(DIAGNOSTICS_HTML);
      return;
    }

    if (req.url === '/overlay-fixture') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(OVERLAY_HTML);
      return;
    }

    if (req.url === '/dom-history-fixture') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(DOM_HISTORY_HTML);
      return;
    }

    if (req.url === '/dom-history-next') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(DOM_HISTORY_NEXT_HTML);
      return;
    }

    if (req.url.startsWith('/api/diag-fail')) {
      res.writeHead(500, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'simulated server failure' }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HOME_HTML);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}`, state });
    });
  });
}

// ---------------------------------------------------------------------------
// 3. Launch Browser + Load Unpacked Extension via CDP
// ---------------------------------------------------------------------------
async function launchBrowser() {
  const browserBin = findBrowserBinary();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpilot-live-'));
  const args = [
    ...(HEADED ? [] : ['--headless=new']),
    '--remote-debugging-port=0',
    '--enable-unsafe-extension-debugging',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--window-size=1280,860',
    'about:blank',
  ];

  const proc = spawn(browserBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderrBuf = '';
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Browser did not emit DevTools ws URL within 15s.\nSTDERR:\n${stderrBuf.slice(-1500)}`));
    }, 15000);
    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString();
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Browser exited early with code ${code}.\nSTDERR:\n${stderrBuf.slice(-1500)}`));
    });
  });

  const cdp = new CDPClient(wsUrl);
  await cdp.connect();

  const cleanup = () => {
    cdp.close();
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }, 300);
  };

  return { proc, cdp, cleanup, browserBin };
}

// ---------------------------------------------------------------------------
// 4. Main Test Runner
// ---------------------------------------------------------------------------
const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err });
    console.error(`FAIL  ${name}\n      ${err?.stack || err}`);
  }
}

console.log('Building dist/chrome...');
execFileSync(process.execPath, [path.join(ROOT, 'scripts/build.mjs'), 'chrome'], { cwd: ROOT, stdio: 'pipe' });

const fixture = await startFixtureServer();
let browser;
try {
  browser = await launchBrowser();
  const { cdp } = browser;
  const exceptions = [];
  let allowDiagnosticsFixtureExceptions = false;

  cdp.on('Runtime.exceptionThrown', (params, sid) => {
    const text = params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || '';
    if (
      allowDiagnosticsFixtureExceptions &&
      (text.includes('DIAG_RUNTIME_BOOM') || text.includes('DIAG_REJECTION_BOOM'))
    ) {
      return;
    }
    exceptions.push({ sid, text });
  });

  // Load unpacked extension via CDP Extensions.loadUnpacked
  const { id: extensionId } = await cdp.send('Extensions.loadUnpacked', { path: DIST_CHROME });
  assert.ok(extensionId, 'Failed to load unpacked extension');
  console.log(`Loaded BrowserPilot (${extensionId}) in ${path.basename(browser.browserBin)} (${HEADED ? 'headed' : 'headless'})`);

  // Wait for background service worker target & attach to watch for SW errors
  const swTarget = await waitFor(
    async () => {
      const { targetInfos } = await cdp.send('Target.getTargets');
      return targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(extensionId));
    },
    { label: 'extension service worker target' },
  );
  const { sessionId: swSession } = await cdp.send('Target.attachToTarget', {
    targetId: swTarget.targetId,
    flatten: true,
  });
  await cdp.send('Runtime.enable', {}, swSession);

  // Navigate the existing normal-window tab to our live fixture page
  const { targetInfos: initialTargets } = await cdp.send('Target.getTargets');
  const pageTarget = initialTargets.find((t) => t.type === 'page');
  assert.ok(pageTarget, 'No initial normal browser tab found');
  const { sessionId: pageSession } = await cdp.send('Target.attachToTarget', {
    targetId: pageTarget.targetId,
    flatten: true,
  });
  await cdp.send('Page.enable', {}, pageSession);
  await cdp.send('Runtime.enable', {}, pageSession);
  await cdp.send('Page.navigate', { url: fixture.baseUrl + '/' }, pageSession);
  await waitFor(
    () => cdp.eval(pageSession, `document.readyState === 'complete' && document.title === 'BrowserPilot Live Fixture'`),
    { label: 'fixture page load' },
  );

  // Open sidepanel.html in its own popup window (via service worker chrome.windows.create,
  // matching BrowserPilot's companion popup architecture so the fixture tab stays active in its normal window)
  const panelUrl = `chrome-extension://${extensionId}/sidepanel.html`;
  await cdp.eval(
    swSession,
    `chrome.windows.create({ url: ${JSON.stringify(panelUrl)}, type: 'popup', width: 440, height: 760 })`,
  );

  const panelTarget = await waitFor(
    async () => {
      const { targetInfos } = await cdp.send('Target.getTargets');
      return targetInfos.find((t) => t.type === 'page' && t.url === panelUrl);
    },
    { label: 'sidepanel.html popup target' },
  );
  const { sessionId: panelSession } = await cdp.send('Target.attachToTarget', {
    targetId: panelTarget.targetId,
    flatten: true,
  });
  await cdp.send('Page.enable', {}, panelSession);
  await cdp.send('Runtime.enable', {}, panelSession);
  await waitFor(() => cdp.eval(panelSession, `document.readyState === 'complete' && !!document.getElementById('prompt-input')`), {
    label: 'sidepanel DOM ready',
  });

  // TEST 1: Settings configuration & persistence across reload
  await test('Live Chrome: settings save & chrome.storage.local persistence across reload', async () => {
    await cdp.eval(
      panelSession,
      `(() => {
        document.getElementById('toggle-settings').click();
        const sel = document.getElementById('provider-select');
        sel.value = 'custom';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        document.getElementById('model-input').value = 'mock-live-model';
        document.getElementById('baseurl-input').value = ${JSON.stringify(fixture.baseUrl + '/v1/chat/completions')};
        document.getElementById('apikey-input').value = '';
        document.getElementById('save-settings').click();
      })()`,
    );
    await waitFor(
      () => cdp.eval(panelSession, `document.getElementById('provider-summary').textContent.includes('mock-live-model')`),
      { label: 'provider summary update' },
    );

    // Reload sidepanel.html and verify persisted state
    await cdp.send('Page.reload', {}, panelSession);
    await waitFor(
      () =>
        cdp.eval(
          panelSession,
          `document.readyState === 'complete' && document.getElementById('provider-summary')?.textContent.includes('mock-live-model')`,
        ),
      { label: 'reloaded sidepanel persisted config' },
    );
  });

  // TEST 2: Full E2E autonomous run on live rendered DOM
  await test('Live Chrome: E2E run (Shadow DOM, password redaction, invisible reCAPTCHA, overlay, extract, navigate)', async () => {
    await cdp.eval(
      panelSession,
      `(() => {
        const input = document.getElementById('prompt-input');
        input.value = '[E2E] Fill form, click shadow button, extract items, and open checkout';
        document.getElementById('composer').requestSubmit();
      })()`,
    );

    // Wait for completion text in chat log
    await waitFor(
      () => cdp.eval(panelSession, `document.getElementById('chat-log').textContent.includes('E2E_SUCCESS')`),
      { timeoutMs: 15000, label: 'E2E_SUCCESS in chat log' },
    );

    // Verify password redaction & invisible reCAPTCHA non-blocking from real Chrome page context
    assert.ok(fixture.state.lastPageContext, 'Expected captured live page context');
    assert.ok(
      !JSON.stringify(fixture.state.lastPageContext).includes('live-secret-password-99'),
      'Plaintext password leaked in live Chrome get_page_context!',
    );
    const pwItem = fixture.state.lastPageContext.elements.find((e) => e.name === 'user_password');
    assert.equal(pwItem?.value, '[REDACTED]', 'Password field must be [REDACTED]');
    assert.notEqual(
      fixture.state.lastPageContext.humanVerificationRequired,
      true,
      'data-size="invisible" button must not trigger false-positive HITL in live Chrome',
    );
    assert.ok(
      fixture.state.lastPageContext.elements.some((e) => e.text === 'Shadow Action'),
      'Open Shadow DOM button must be indexed in live Chrome',
    );

    // Verify real DOM mutations happened before navigation
    const mutTexts = (fixture.state.lastMutationCheck?.items || []).map((i) => i.text);
    assert.ok(mutTexts.includes('Applied:Ada Lovelace:pro'), `Expected form submit mutation, got: ${JSON.stringify(mutTexts)}`);
    assert.ok(mutTexts.includes('Shadow Clicked'), `Expected Shadow DOM button click mutation, got: ${JSON.stringify(mutTexts)}`);

    // Verify extract_data excluded BrowserPilot's live overlay UI
    assert.ok(fixture.state.lastExtractResult?.ok, 'extract_data should succeed');
    const extractedTexts = fixture.state.lastExtractResult.items.map((i) => i.text).join('\n');
    assert.ok(extractedTexts.includes('Alpha Item'), 'Expected real page item in extract_data');
    assert.ok(!extractedTexts.includes('BrowserPilot'), 'Live overlay UI leaked into extract_data!');

    // Verify real navigation to /checkout completed
    const finalPageState = await cdp.eval(
      pageSession,
      `({ url: location.href, title: document.title, hasOverlay: !!document.getElementById('browserpilot-overlay-host') })`,
    );
    assert.equal(finalPageState.url, fixture.baseUrl + '/checkout', 'Tab did not navigate to /checkout');
    assert.equal(finalPageState.title, 'Checkout Complete');
    assert.equal(finalPageState.hasOverlay, false, 'Operating overlay was not cleaned up after run finished');
  });

  // TEST 3: Live cross-origin host:port navigation HITL gate
  await test('Live Chrome: cross-origin host:port navigation pauses with HITL banner & Deny blocks it', async () => {
    await cdp.eval(
      panelSession,
      `(() => {
        document.getElementById('prompt-input').value = '[CROSS_ORIGIN] Check destination';
        document.getElementById('composer').requestSubmit();
      })()`,
    );

    // Wait for HITL banner to become visible
    await waitFor(
      () =>
        cdp.eval(
          panelSession,
          `!document.getElementById('hitl-banner').classList.contains('hidden') && document.getElementById('hitl-title').textContent.includes('Cross-Origin')`,
        ),
      { label: 'cross-origin HITL banner' },
    );

    // Click Deny
    await cdp.eval(panelSession, `document.getElementById('hitl-cancel-btn').click()`);
    await waitFor(
      () => cdp.eval(panelSession, `document.getElementById('chat-log').textContent.includes('CROSS_ORIGIN_HANDLED')`),
      { label: 'cross-origin denial completion' },
    );

    const urlAfterDeny = await cdp.eval(pageSession, `location.href`);
    assert.equal(urlAfterDeny, fixture.baseUrl + '/checkout', 'Denied cross-origin navigation must not navigate tab');
  });

  // TEST 4: Live in-page Shadow DOM HUD Stop button aborts run & removes overlay
  await test('Live Chrome: in-page Shadow DOM HUD Stop button aborts run & removes overlay', async () => {
    await cdp.eval(
      panelSession,
      `(() => {
        document.getElementById('prompt-input').value = '[ABORT] Run slow wait';
        document.getElementById('composer').requestSubmit();
      })()`,
    );

    // Wait for #browserpilot-overlay-host with data-browserpilot-ignore="true" & Shadow DOM Stop button
    await waitFor(
      () =>
        cdp.eval(
          pageSession,
          `(() => {
            const host = document.getElementById('browserpilot-overlay-host');
            if (!host || host.getAttribute('data-browserpilot-ignore') !== 'true') return false;
            return !!host.shadowRoot?.querySelector('button');
          })()`,
        ),
      { label: 'live Shadow DOM operating overlay + Stop button' },
    );

    // Click the real in-page HUD Stop button inside Shadow DOM
    await cdp.eval(
      pageSession,
      `document.getElementById('browserpilot-overlay-host').shadowRoot.querySelector('button').click()`,
    );

    await waitFor(
      () => cdp.eval(panelSession, `document.getElementById('chat-log').textContent.includes('Stopped by user.')`),
      { label: 'Stopped by user. after HUD Stop click' },
    );
    const overlayGone = await cdp.eval(pageSession, `!document.getElementById('browserpilot-overlay-host')`);
    assert.equal(overlayGone, true, 'Operating overlay must be removed after Stop');
  });

  // TEST 5: Live visible CAPTCHA fixture HITL guardrail
  await test('Live Chrome: visible CAPTCHA page pauses with HITL banner & cancels cleanly', async () => {
    await cdp.send('Page.navigate', { url: fixture.baseUrl + '/captcha-fixture' }, pageSession);
    await waitFor(
      () => cdp.eval(pageSession, `document.readyState === 'complete' && document.title === 'Security Check'`),
      { label: 'captcha fixture load' },
    );

    await cdp.eval(
      panelSession,
      `(() => {
        document.getElementById('prompt-input').value = '[CAPTCHA] Inspect page';
        document.getElementById('composer').requestSubmit();
      })()`,
    );

    await waitFor(
      () =>
        cdp.eval(
          panelSession,
          `!document.getElementById('hitl-banner').classList.contains('hidden') && document.getElementById('hitl-title').textContent.includes('Human Verification')`,
        ),
      { label: 'CAPTCHA HITL banner' },
    );

    // Verify in-page overlay switches to amber HITL mode while paused for human verification
    const hitlOverlayMode = await waitFor(
      () =>
        cdp.eval(
          pageSession,
          `(() => {
            const sr = document.getElementById('browserpilot-overlay-host')?.shadowRoot;
            if (!sr) return null;
            const o = sr.getElementById('overlay')?.getAttribute('data-mode');
            const f = sr.getElementById('frame')?.getAttribute('data-mode');
            const h = sr.getElementById('hud')?.getAttribute('data-mode');
            return (o === 'hitl' && f === 'hitl' && h === 'hitl') ? { o, f, h } : null;
          })()`,
        ),
      { label: 'in-page overlay hitl amber mode during CAPTCHA pause' },
    );
    assert.deepEqual(hitlOverlayMode, { o: 'hitl', f: 'hitl', h: 'hitl' });

    if (CAPTURE_ISSUE19_DIR) {
      await new Promise((r) => setTimeout(r, 650));
      fs.mkdirSync(CAPTURE_ISSUE19_DIR, { recursive: true });
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, pageSession);
      fs.writeFileSync(path.join(CAPTURE_ISSUE19_DIR, 'frame-06-hitl.png'), Buffer.from(data, 'base64'));
    }

    await cdp.eval(panelSession, `document.getElementById('hitl-cancel-btn').click()`);
    await waitFor(
      () => cdp.eval(panelSession, `document.getElementById('hitl-banner').classList.contains('hidden') && !document.getElementById('send-btn').disabled`),
      { label: 'CAPTCHA HITL cancel cleanup' },
    );
  });

  // TEST 6: Step-limit pause -> Continue (+25 steps) & Stop branches
  await test('Live Chrome: step limit pauses at 25 steps, Continue (+25 steps) completes, Stop exits cleanly', async () => {
    await cdp.send('Page.navigate', { url: fixture.baseUrl + '/' }, pageSession);
    await waitFor(
      () => cdp.eval(pageSession, `document.readyState === 'complete' && document.title === 'BrowserPilot Live Fixture'`),
      { label: 'home reload for step-limit test' },
    );

    const captureFrame = async (filename) => {
      if (!CAPTURE_STEP_LIMIT_DIR) return;
      fs.mkdirSync(CAPTURE_STEP_LIMIT_DIR, { recursive: true });
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, panelSession);
      fs.writeFileSync(path.join(CAPTURE_STEP_LIMIT_DIR, filename), Buffer.from(data, 'base64'));
    };

    // Clear prior chat so frames and assertions stay focused
    await cdp.eval(panelSession, `document.getElementById('clear-chat').click()`);

    // 6a. Continue (+25 steps) branch
    await cdp.eval(
      panelSession,
      `(() => {
        document.getElementById('prompt-input').value = '[STEP_LIMIT_CONTINUE] Run 25+ step extraction';
        document.getElementById('composer').requestSubmit();
      })()`,
    );

    if (CAPTURE_STEP_LIMIT_DIR) {
      await waitFor(
        () =>
          cdp.eval(
            panelSession,
            `document.getElementById('chat-log').textContent.includes('extract_data') && document.getElementById('hitl-banner').classList.contains('hidden')`,
          ),
        { timeoutMs: 15000, intervalMs: 30, label: 'running step-limit progress frame' },
      );
      await captureFrame('frame-01.png');
    }

    await waitFor(
      () =>
        cdp.eval(
          panelSession,
          `!document.getElementById('hitl-banner').classList.contains('hidden') &&
           document.getElementById('hitl-title').textContent.includes('Step Limit Reached') &&
           document.getElementById('hitl-resume-btn').textContent.includes('Continue (+25 steps)')`,
        ),
      { timeoutMs: 25000, label: 'Step Limit Reached banner (Continue branch)' },
    );
    await captureFrame('frame-02.png');

    // Click Continue (+25 steps)
    await cdp.eval(panelSession, `document.getElementById('hitl-resume-btn').click()`);
    await waitFor(
      () =>
        cdp.eval(
          panelSession,
          `document.getElementById('chat-log').textContent.includes('STEP_LIMIT_CONTINUED_SUCCESS') &&
           document.getElementById('hitl-banner').classList.contains('hidden') &&
           !document.getElementById('send-btn').classList.contains('hidden')`,
        ),
      { timeoutMs: 15000, label: 'STEP_LIMIT_CONTINUED_SUCCESS completion' },
    );
    const continueLog = await cdp.eval(panelSession, `document.getElementById('chat-log').textContent`);
    assert.ok(continueLog.includes('|| paused at step limit (25/25)'), 'Expected pause trace line in chat log');
    assert.ok(continueLog.includes('|> continued (+25 steps)'), 'Expected continued trace line in chat log');
    await captureFrame('frame-03.png');

    // 6b. Stop branch
    await cdp.eval(
      panelSession,
      `(() => {
        document.getElementById('prompt-input').value = '[STEP_LIMIT_STOP] Run until stopped at step limit';
        document.getElementById('composer').requestSubmit();
      })()`,
    );

    await waitFor(
      () =>
        cdp.eval(
          panelSession,
          `!document.getElementById('hitl-banner').classList.contains('hidden') &&
           document.getElementById('hitl-title').textContent.includes('Step Limit Reached') &&
           document.getElementById('hitl-cancel-btn').textContent.trim() === 'Stop'`,
        ),
      { timeoutMs: 25000, label: 'Step Limit Reached banner (Stop branch)' },
    );

    await cdp.eval(panelSession, `document.getElementById('hitl-cancel-btn').click()`);
    await waitFor(
      () =>
        cdp.eval(
          panelSession,
          `document.getElementById('chat-log').textContent.includes('Stopped at step limit (25 steps).') &&
           document.getElementById('hitl-banner').classList.contains('hidden') &&
           !document.getElementById('send-btn').classList.contains('hidden')`,
        ),
      { timeoutMs: 15000, label: 'Stopped at step limit notice' },
    );
    const stopLog = await cdp.eval(panelSession, `document.getElementById('chat-log').textContent`);
    assert.ok(stopLog.includes('|> stopped at step limit'), 'Expected stopped trace line in chat log');
  });

  const captureScreenshot = async (sessionId, filename, { bringToFront = false } = {}) => {
    if (!CAPTURE_SCREENSHOTS) return;
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    if (bringToFront) {
      await cdp.send('Page.bringToFront', {}, sessionId);
      await new Promise((r) => setTimeout(r, 150));
    }
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    const outPath = path.join(SCREENSHOT_DIR, filename);
    fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
    console.log(`SHOT  ${path.relative(ROOT, outPath)}`);
  };

  // TEST 7: Multi-tab E2E workflow (list_tabs -> open_tab -> context/extract -> switch_tab -> close_tab)
  await test('Live Chrome: multi-tab workflow (list_tabs, open_tab, extract in /second, switch_tab, close_tab guards)', async () => {
    await cdp.send('Page.navigate', { url: fixture.baseUrl + '/' }, pageSession);
    await waitFor(
      () => cdp.eval(pageSession, `document.readyState === 'complete' && document.title === 'BrowserPilot Live Fixture'`),
      { label: 'home reload for multitab test' },
    );
    // Clear chat log so the multi-tab transcript screenshot is clean and focused
    await cdp.eval(panelSession, `document.getElementById('chat-log').innerHTML = ''`);

    // Hold mock LLM right after extract_data on /second so we can verify & screenshot the active overlay
    fixture.state.holdBeforeSwitch = new Promise((resolve) => {
      fixture.state.releaseBeforeSwitch = resolve;
    });

    await cdp.eval(
      panelSession,
      `(() => {
        document.getElementById('prompt-input').value = '[MULTITAB] Open /second in background, extract facts, switch back, close owned tab, and test root close guard';
        document.getElementById('composer').requestSubmit();
      })()`,
    );

    try {
      // Wait for the agent-opened /second tab to appear and render the operating overlay
      const secondTarget = await waitFor(
        async () => {
          const { targetInfos } = await cdp.send('Target.getTargets');
          return targetInfos.find((t) => t.type === 'page' && t.url === fixture.baseUrl + '/second');
        },
        { timeoutMs: 15000, label: '/second tab created by open_tab' },
      );
      const { sessionId: secondSession } = await cdp.send('Target.attachToTarget', {
        targetId: secondTarget.targetId,
        flatten: true,
      });
      await cdp.send('Page.enable', {}, secondSession);
      await cdp.send('Runtime.enable', {}, secondSession);

      await waitFor(
        () => cdp.eval(secondSession, `!!document.getElementById('browserpilot-overlay-host')`),
        { timeoutMs: 12000, label: 'operating overlay active on /second tab' },
      );

      // Verify open_tab({ url: '/second' }) did not steal focus (default focus: false)
      const activeUrlBeforeShot = await cdp.eval(
        swSession,
        `(async () => { const [t] = await chrome.tabs.query({ active: true, windowType: 'normal' }); return t?.url; })()`,
      );
      assert.equal(activeUrlBeforeShot, fixture.baseUrl + '/', 'open_tab with default focus:false must not steal focus from root tab');

      await captureScreenshot(secondSession, 'second-tab-overlay.png', { bringToFront: true });
      // Restore focus to root tab so the normal window stays consistent
      await cdp.send('Page.bringToFront', {}, pageSession);
    } finally {
      fixture.state.releaseBeforeSwitch?.();
      fixture.state.holdBeforeSwitch = null;
      fixture.state.releaseBeforeSwitch = null;
    }

    await waitFor(
      () => cdp.eval(panelSession, `document.getElementById('chat-log').textContent.includes('MULTITAB_SUCCESS')`),
      { timeoutMs: 15000, label: 'MULTITAB_SUCCESS in chat log' },
    );

    // Scroll chat log to bottom and capture the multi-tab transcript screenshot
    await cdp.eval(panelSession, `(() => { const el = document.getElementById('chat-log'); el.scrollTop = el.scrollHeight; })()`);
    await captureScreenshot(panelSession, 'sidepanel-multitab-transcript.png');

    const mt = fixture.state.multitab;
    assert.equal(mt.listTabs?.ok, true, 'list_tabs must succeed');
    assert.ok(mt.listTabs.tabs.some((t) => t.url === fixture.baseUrl + '/' && t.isTarget), 'list_tabs must mark root tab as target');
    assert.equal(mt.openTab?.ok, true, 'open_tab(/second) must succeed');
    assert.equal(mt.secondContext?.title, 'Second Research Tab', 'get_page_context must inspect /second tab');
    assert.equal(mt.secondExtract?.ok, true, 'extract_data on /second must succeed');
    const factTexts = (mt.secondExtract.items || []).map((i) => i.text).join('\n');
    assert.ok(factTexts.includes('Multi-tab fact A: 42'), `Expected /second facts, got: ${factTexts}`);
    assert.equal(mt.switchBack?.ok, true, 'switch_tab back to root must succeed');
    assert.equal(mt.closeOwned?.ok, true, 'close_tab on agent-owned /second tab must succeed');
    assert.equal(mt.closeRoot?.ok, false, 'close_tab on root tab must be rejected');

    // Verify /second tab is actually gone and root tab overlay was cleaned up
    const secondStillOpen = await cdp.eval(
      swSession,
      `(async () => (await chrome.tabs.query({})).some((t) => t.url === ${JSON.stringify(fixture.baseUrl + '/second')}))()`,
    );
    assert.equal(secondStillOpen, false, 'Agent-owned /second tab must be closed');
    const rootOverlayAfter = await cdp.eval(pageSession, `!!document.getElementById('browserpilot-overlay-host')`);
    assert.equal(rootOverlayAfter, false, 'Root tab overlay must be cleared after multi-tab run');
  });

  // TEST 7: switch_tab to a user-opened non-allowed tab shows HITL banner & Deny blocks it
  await test('Live Chrome: switch_tab to user-opened non-allowed tab pauses with HITL banner & Deny blocks it', async () => {
    // Open a user-opened tab in the same normal window (inactive so root stays active)
    const userTabId = await cdp.eval(
      swSession,
      `(async () => {
        const [root] = await chrome.tabs.query({ active: true, windowType: 'normal' });
        const created = await chrome.tabs.create({ windowId: root.windowId, url: ${JSON.stringify(fixture.baseUrl + '/user-tab')}, active: false });
        return created.id;
      })()`,
    );
    const userTarget = await waitFor(
      async () => {
        const { targetInfos } = await cdp.send('Target.getTargets');
        return targetInfos.find((t) => t.type === 'page' && t.url === fixture.baseUrl + '/user-tab');
      },
      { label: 'user-opened /user-tab target' },
    );
    const { sessionId: userTabSession } = await cdp.send('Target.attachToTarget', {
      targetId: userTarget.targetId,
      flatten: true,
    });
    await cdp.send('Runtime.enable', {}, userTabSession);
    await waitFor(
      () => cdp.eval(userTabSession, `document.readyState === 'complete' && document.title === 'User Private Tab'`),
      { label: '/user-tab load' },
    );

    try {
      await cdp.eval(
        panelSession,
        `(() => {
          document.getElementById('prompt-input').value = '[SWITCH_HITL] Try switching to the user private tab';
          document.getElementById('composer').requestSubmit();
        })()`,
      );

      // Wait for HITL banner asking for permission to switch to the user-opened tab
      await waitFor(
        () =>
          cdp.eval(
            panelSession,
            `!document.getElementById('hitl-banner').classList.contains('hidden') && document.getElementById('hitl-banner').textContent.includes('User Private Tab')`,
          ),
        { timeoutMs: 12000, label: 'switch_tab HITL confirmation banner' },
      );

      await captureScreenshot(panelSession, 'switch-tab-hitl-banner.png');

      // Click Deny
      await cdp.eval(panelSession, `document.getElementById('hitl-cancel-btn').click()`);
      await waitFor(
        () => cdp.eval(panelSession, `document.getElementById('chat-log').textContent.includes('SWITCH_HITL_HANDLED')`),
        { timeoutMs: 12000, label: 'SWITCH_HITL_HANDLED in chat log' },
      );

      assert.equal(fixture.state.multitab.switchDenied?.ok, false, 'Denied switch_tab must return ok: false');
      assert.equal(fixture.state.multitab.switchDenied?.denied, true, 'Denied switch_tab must return denied: true');
      const userTabHasOverlay = await cdp.eval(userTabSession, `!!document.getElementById('browserpilot-overlay-host')`);
      assert.equal(userTabHasOverlay, false, 'Denied user tab must never receive operating overlay');
    } finally {
      await cdp.eval(swSession, `chrome.tabs.remove(${userTabId}).catch(() => {})`);
    }
  });

  // TEST 8: Smart DOM context pruning + live token usage meter in side panel
  await test('Live Chrome: token usage meter updates during run, resets on clear, hides without usage, and prunes older get_page_context', async () => {
    await cdp.send('Page.navigate', { url: fixture.baseUrl + '/' }, pageSession);
    await waitFor(
      () => cdp.eval(pageSession, `document.readyState === 'complete' && document.title === 'BrowserPilot Live Fixture'`),
      { label: 'home reload for token usage & pruning test' },
    );

    const captureIssue12Frame = async (filename) => {
      if (!CAPTURE_ISSUE12_DIR) return;
      fs.mkdirSync(CAPTURE_ISSUE12_DIR, { recursive: true });
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, panelSession);
      fs.writeFileSync(path.join(CAPTURE_ISSUE12_DIR, filename), Buffer.from(data, 'base64'));
    };

    // Clear chat and verify token meter starts hidden
    await cdp.eval(panelSession, `document.getElementById('clear-chat').click()`);
    const hiddenBefore = await cdp.eval(panelSession, `document.getElementById('token-usage').classList.contains('hidden')`);
    assert.equal(hiddenBefore, true, 'Token usage meter must be hidden after Clear');
    await captureIssue12Frame('frame-01.png');

    // Hold mid-run after 2 tool calls so we verify live in-progress updates & capture mid-run frame
    fixture.state.holdTokenPruningMidRun = new Promise((resolve) => {
      fixture.state.releaseTokenPruningMidRun = resolve;
    });

    await cdp.eval(
      panelSession,
      `(() => {
        document.getElementById('prompt-input').value = '[TOKEN_PRUNING] Inspect page multiple times and summarize';
        document.getElementById('composer').requestSubmit();
      })()`,
    );

    try {
      // Mid-run: meter must become visible with partial accumulated tokens (500 + 630 = 1130)
      await waitFor(
        () =>
          cdp.eval(
            panelSession,
            `!document.getElementById('token-usage').classList.contains('hidden') &&
             document.getElementById('token-usage').getAttribute('data-total-tokens') === '1130'`,
          ),
        { timeoutMs: 12000, label: 'mid-run token usage update (1130)' },
      );
      await captureIssue12Frame('frame-02.png');
    } finally {
      fixture.state.releaseTokenPruningMidRun?.();
      fixture.state.holdTokenPruningMidRun = null;
      fixture.state.releaseTokenPruningMidRun = null;
    }

    // Wait for completion
    await waitFor(
      () => cdp.eval(panelSession, `document.getElementById('chat-log').textContent.includes('TOKEN_PRUNING_SUCCESS')`),
      { timeoutMs: 15000, label: 'TOKEN_PRUNING_SUCCESS in chat log' },
    );

    const meterState = await cdp.eval(
      panelSession,
      `(() => {
        const el = document.getElementById('token-usage');
        return {
          hidden: el.classList.contains('hidden'),
          text: el.textContent,
          title: el.title,
          prompt: el.getAttribute('data-prompt-tokens'),
          completion: el.getAttribute('data-completion-tokens'),
          total: el.getAttribute('data-total-tokens'),
        };
      })()`,
    );
    assert.equal(meterState.hidden, false, 'Token meter must be visible after run with usage metadata');
    assert.equal(meterState.prompt, '2100', `Expected 2100 prompt tokens, got ${meterState.prompt}`);
    assert.equal(meterState.completion, '400', `Expected 400 completion tokens, got ${meterState.completion}`);
    assert.equal(meterState.total, '2500', `Expected 2500 total tokens, got ${meterState.total}`);
    assert.ok(meterState.text.includes('2.5k tok'), `Unexpected token meter text: ${meterState.text}`);
    assert.ok(meterState.title.includes('2,100') && meterState.title.includes('400') && meterState.title.includes('2,500'));
    await captureIssue12Frame('frame-03.png');

    // Verify smart DOM context pruning on the 4th LLM request (3 get_page_context tool results)
    assert.ok(Array.isArray(fixture.state.tokenPruningRequestMessages), 'Expected captured LLM request messages');
    const toolReplies = fixture.state.tokenPruningRequestMessages.filter((m) => m.role === 'tool');
    assert.equal(toolReplies.length, 3, `Expected 3 tool replies in 4th turn, got ${toolReplies.length}`);
    const firstCtx = JSON.parse(toolReplies[0].content);
    const secondCtx = JSON.parse(toolReplies[1].content);
    const thirdCtx = JSON.parse(toolReplies[2].content);
    assert.equal(firstCtx.pruned, true, 'Oldest get_page_context must be pruned on 4th turn');
    assert.equal(firstCtx.elements, undefined, 'Pruned get_page_context must omit elements array');
    assert.ok(firstCtx.elementCount > 0, 'Pruned get_page_context must preserve elementCount');
    assert.equal(secondCtx.pruned, undefined, '2nd most recent get_page_context must remain intact');
    assert.ok(Array.isArray(secondCtx.elements) && secondCtx.elements.length > 0);
    assert.equal(thirdCtx.pruned, undefined, 'Most recent get_page_context must remain intact');
    assert.ok(Array.isArray(thirdCtx.elements) && thirdCtx.elements.length > 0);

    // Clear resets and hides the meter
    await cdp.eval(panelSession, `document.getElementById('clear-chat').click()`);
    const hiddenAfterClear = await cdp.eval(panelSession, `document.getElementById('token-usage').classList.contains('hidden')`);
    assert.equal(hiddenAfterClear, true, 'Clear must reset and hide token usage meter');

    // Run without usage metadata keeps meter cleanly hidden
    await cdp.eval(
      panelSession,
      `(() => {
        document.getElementById('prompt-input').value = '[NO_USAGE] Say hello without usage metadata';
        document.getElementById('composer').requestSubmit();
      })()`,
    );
    await waitFor(
      () => cdp.eval(panelSession, `document.getElementById('chat-log').textContent.includes('NO_USAGE_OK')`),
      { timeoutMs: 12000, label: 'NO_USAGE_OK in chat log' },
    );
    const hiddenWithoutUsage = await cdp.eval(panelSession, `document.getElementById('token-usage').classList.contains('hidden')`);
    assert.equal(hiddenWithoutUsage, true, 'Token meter must remain hidden when endpoint omits usage');
  });

  // TEST 9: Developer Diagnostics opt-in settings, disabled gating, and live 127.0.0.1 error/rejection/resource capture
  await test('Live Chrome: Developer Diagnostics opt-in gating, 127.0.0.1 error/rejection/resource capture & redaction', async () => {
    await cdp.send('Page.navigate', { url: fixture.baseUrl + '/diagnostics-fixture' }, pageSession);
    await waitFor(
      () => cdp.eval(pageSession, `document.readyState === 'complete' && document.title === 'Diagnostics Local Fixture'`),
      { label: '/diagnostics-fixture load' },
    );

    const captureIssue16Frame = async (filename) => {
      if (!CAPTURE_ISSUE16_DIR) return;
      fs.mkdirSync(CAPTURE_ISSUE16_DIR, { recursive: true });
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, panelSession);
      fs.writeFileSync(path.join(CAPTURE_ISSUE16_DIR, filename), Buffer.from(data, 'base64'));
    };

    await cdp.eval(panelSession, `document.getElementById('clear-chat').click()`);

    // 9a. Verify defaults in Settings (disabled by default, localhostOnly checked & disabled)
    await cdp.eval(panelSession, `document.getElementById('toggle-settings').click()`);
    const defaultDiagUi = await cdp.eval(
      panelSession,
      `({
        enabledChecked: document.getElementById('diagnostics-enabled-input').checked,
        localhostChecked: document.getElementById('diagnostics-localhost-input').checked,
        localhostDisabled: document.getElementById('diagnostics-localhost-input').disabled,
      })`,
    );
    assert.equal(defaultDiagUi.enabledChecked, false, 'Developer Diagnostics toggle must default to unchecked');
    assert.equal(defaultDiagUi.localhostChecked, true, 'Localhost only toggle must default to checked');
    assert.equal(defaultDiagUi.localhostDisabled, true, 'Localhost only toggle must be disabled when diagnostics is off');

    // Close settings and verify disabled mode omits tool and rejects direct get_page_diagnostics calls cleanly
    await cdp.eval(panelSession, `document.getElementById('toggle-settings').click()`);
    await cdp.eval(
      panelSession,
      `(() => {
        document.getElementById('prompt-input').value = '[DIAG_DISABLED] Check diagnostics while disabled';
        document.getElementById('composer').requestSubmit();
      })()`,
    );
    await waitFor(
      () => cdp.eval(panelSession, `document.getElementById('chat-log').textContent.includes('DIAG_DISABLED_OK')`),
      { timeoutMs: 12000, label: 'DIAG_DISABLED_OK in chat log' },
    );
    assert.ok(
      !fixture.state.diagnostics.disabledTools.includes('get_page_diagnostics'),
      'get_page_diagnostics must be omitted from tool schemas when disabled',
    );
    assert.equal(fixture.state.diagnostics.disabledResult?.ok, false, 'Disabled mode must reject get_page_diagnostics cleanly');
    assert.ok(
      /disabled/i.test(fixture.state.diagnostics.disabledResult?.error || ''),
      `Expected disabled error message, got: ${JSON.stringify(fixture.state.diagnostics.disabledResult)}`,
    );

    // 9b. Enable Developer Diagnostics in Settings (keeping Localhost only checked), save, and verify persistence across reload
    await cdp.eval(panelSession, `document.getElementById('clear-chat').click()`);
    await cdp.eval(
      panelSession,
      `(() => {
        document.getElementById('toggle-settings').click();
        const enabledEl = document.getElementById('diagnostics-enabled-input');
        enabledEl.checked = true;
        enabledEl.dispatchEvent(new Event('change', { bubbles: true }));
      })()`,
    );
    const enabledDiagUi = await cdp.eval(
      panelSession,
      `({
        enabledChecked: document.getElementById('diagnostics-enabled-input').checked,
        localhostChecked: document.getElementById('diagnostics-localhost-input').checked,
        localhostDisabled: document.getElementById('diagnostics-localhost-input').disabled,
      })`,
    );
    assert.equal(enabledDiagUi.enabledChecked, true);
    assert.equal(enabledDiagUi.localhostChecked, true);
    assert.equal(enabledDiagUi.localhostDisabled, false, 'Localhost only toggle should become enabled when diagnostics is on');

    // Scroll settings into view cleanly and capture Settings frame
    await cdp.eval(
      panelSession,
      `document.getElementById('diagnostics-enabled-input').scrollIntoView({ block: 'center' })`,
    );
    await new Promise((r) => setTimeout(r, 120));
    await captureIssue16Frame('frame-01.png');

    await cdp.eval(panelSession, `document.getElementById('save-settings').click()`);
    await waitFor(
      () => cdp.eval(panelSession, `document.getElementById('settings-panel').classList.contains('hidden')`),
      { label: 'settings panel closed after save' },
    );

    // Reload panel to confirm developerDiagnostics persisted in chrome.storage.local
    await cdp.send('Page.reload', {}, panelSession);
    await waitFor(
      () =>
        cdp.eval(
          panelSession,
          `document.readyState === 'complete' && document.getElementById('diagnostics-enabled-input')?.checked === true`,
        ),
      { label: 'reloaded sidepanel persisted Developer Diagnostics enabled' },
    );

    // 9c. Run [DIAG_ENABLED] on 127.0.0.1 fixture, trigger runtime error + unhandled rejection + 500 fetch
    fixture.state.holdDiagnosticsMidRun = new Promise((resolve) => {
      fixture.state.releaseDiagnosticsMidRun = resolve;
    });
    allowDiagnosticsFixtureExceptions = true;
    try {
      await cdp.eval(
        panelSession,
        `(() => {
          document.getElementById('prompt-input').value = '[DIAG_ENABLED] Trigger local dev errors and inspect diagnostics';
          document.getElementById('composer').requestSubmit();
        })()`,
      );

      await waitFor(
        () =>
          cdp.eval(
            panelSession,
            `document.getElementById('chat-log').textContent.includes('click_element') &&
             document.getElementById('chat-log').textContent.includes('wait_briefly')`,
          ),
        { timeoutMs: 12000, label: 'diagnostics mid-run tool calls' },
      );
      await captureIssue16Frame('frame-02.png');
    } finally {
      fixture.state.releaseDiagnosticsMidRun?.();
      fixture.state.holdDiagnosticsMidRun = null;
      fixture.state.releaseDiagnosticsMidRun = null;
    }

    await waitFor(
      () => cdp.eval(panelSession, `document.getElementById('chat-log').textContent.includes('DIAG_ENABLED_SUCCESS')`),
      { timeoutMs: 15000, label: 'DIAG_ENABLED_SUCCESS in chat log' },
    );
    allowDiagnosticsFixtureExceptions = false;

    await cdp.eval(panelSession, `(() => { const el = document.getElementById('chat-log'); el.scrollTop = el.scrollHeight; })()`);
    await new Promise((r) => setTimeout(r, 120));
    await captureIssue16Frame('frame-03.png');

    // Verify tool declaration, captured runtime error, unhandled rejection, failed 500 resource, redaction, and clear
    assert.ok(
      fixture.state.diagnostics.enabledTools.includes('get_page_diagnostics'),
      'get_page_diagnostics must be present in tool schemas when enabled',
    );
    const cap = fixture.state.diagnostics.captured;
    assert.equal(cap?.ok, true, `Expected get_page_diagnostics ok: true, got ${JSON.stringify(cap)}`);
    assert.equal(cap.cleared, true, 'Expected cleared: true');
    assert.ok(
      cap.errors.some((e) => e.kind === 'runtime_error' && e.message.includes('DIAG_RUNTIME_BOOM')),
      `Expected captured runtime_error DIAG_RUNTIME_BOOM, got ${JSON.stringify(cap.errors)}`,
    );
    assert.ok(
      cap.errors.some((e) => e.kind === 'unhandled_rejection' && e.message.includes('DIAG_REJECTION_BOOM')),
      `Expected captured unhandled_rejection DIAG_REJECTION_BOOM, got ${JSON.stringify(cap.errors)}`,
    );
    assert.ok(
      cap.failedResources.some((r) => r.status === 500 && r.url.includes('/api/diag-fail') && r.url.includes('api_key=[REDACTED]') && r.url.includes('safe=ok')),
      `Expected redacted HTTP 500 failedResource, got ${JSON.stringify(cap.failedResources)}`,
    );

    const capJson = JSON.stringify(cap);
    for (const secret of ['supersecret123', 'sk_live_999', 'leakme123']) {
      assert.ok(!capJson.includes(secret), `Secret '${secret}' leaked in live Chrome get_page_diagnostics!`);
    }

    const afterClear = fixture.state.diagnostics.afterClear;
    assert.equal(afterClear?.ok, true);
    assert.equal(afterClear.errorCount, 0, 'clear: true must empty live error buffer');
    assert.equal(afterClear.failedResourceCount, 0, 'clear: true must advance live resource cursor');
  });

  // TEST 10: Enhanced in-page agent overlay UX (Issue #19)
  await test('Live Chrome: Issue #19 SVG arrow cursor, click ripple, scan sweep, extraction feedback, scroll cue, HUD modes & cleanup', async () => {
    await cdp.send('Page.navigate', { url: fixture.baseUrl + '/overlay-fixture' }, pageSession);
    await waitFor(
      () => cdp.eval(pageSession, `document.readyState === 'complete' && document.title === 'Overlay UX Fixture'`),
      { label: '/overlay-fixture load' },
    );

    const captureIssue19Frame = async (filename) => {
      if (!CAPTURE_ISSUE19_DIR) return;
      fs.mkdirSync(CAPTURE_ISSUE19_DIR, { recursive: true });
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, pageSession);
      fs.writeFileSync(path.join(CAPTURE_ISSUE19_DIR, filename), Buffer.from(data, 'base64'));
    };

    // Install a live observer on documentElement + overlay shadowRoot to deterministically record transient states
    await cdp.eval(
      pageSession,
      `(() => {
        window.__bpOverlayObs = {
          hostMounted: false,
          hasSvgCursor: false,
          hasLegacyCursorDot: false,
          allShadowNodesIgnored: true,
          sawReadingMode: false,
          sawActingMode: false,
          sawScanSweep: false,
          sawFrameScanning: false,
          maxExtractBoxes: 0,
          extractBoxesAllIgnored: true,
          extractBadgeText: '',
          sawClickRipple: false,
          sawCursorClicking: false,
          sawHighlightBelow: false,
          sawTypingPulse: false,
          sawScrollCueDown: false,
          scrollCueText: '',
        };
        let shadowObsAttached = false;
        const inspectShadow = (sr) => {
          const rec = window.__bpOverlayObs;
          rec.hostMounted = true;
          const arrow = sr.getElementById('cursor-arrow');
          const arrowPath = sr.getElementById('cursor-arrow-path');
          if (arrow && arrow.tagName.toLowerCase() === 'svg' && arrowPath && arrowPath.tagName.toLowerCase() === 'path') {
            rec.hasSvgCursor = true;
          }
          if (sr.getElementById('cursor-dot')) rec.hasLegacyCursorDot = true;
          for (const el of sr.querySelectorAll('*')) {
            if (el.getAttribute('data-browserpilot-ignore') !== 'true') {
              rec.allShadowNodesIgnored = false;
            }
          }
          const mode = sr.getElementById('overlay')?.getAttribute('data-mode');
          if (mode === 'reading') rec.sawReadingMode = true;
          if (mode === 'acting') rec.sawActingMode = true;
          if (sr.getElementById('scan-sweep')?.getAttribute('data-active') === 'true') rec.sawScanSweep = true;
          if (sr.getElementById('frame')?.getAttribute('data-scanning') === 'true') rec.sawFrameScanning = true;
          const boxes = sr.querySelectorAll('#extract-layer .extract-box');
          if (boxes.length > rec.maxExtractBoxes) rec.maxExtractBoxes = boxes.length;
          for (const b of boxes) {
            if (b.getAttribute('data-browserpilot-ignore') !== 'true') rec.extractBoxesAllIgnored = false;
          }
          const badge = sr.getElementById('extract-badge');
          if (badge?.getAttribute('data-active') === 'true' && badge.textContent) {
            rec.extractBadgeText = badge.textContent;
          }
          if (sr.getElementById('click-ripple')?.getAttribute('data-active') === 'true') rec.sawClickRipple = true;
          if (sr.getElementById('cursor')?.getAttribute('data-clicking') === 'true') rec.sawCursorClicking = true;
          if (sr.getElementById('highlight-tag')?.getAttribute('data-placement') === 'below') rec.sawHighlightBelow = true;
          if (
            sr.getElementById('cursor')?.getAttribute('data-typing') === 'true' &&
            sr.getElementById('highlight')?.getAttribute('data-typing') === 'true'
          ) {
            rec.sawTypingPulse = true;
          }
          const sc = sr.getElementById('scroll-cue');
          if (sc?.getAttribute('data-active') === 'true' && sc.getAttribute('data-direction') === 'down') {
            rec.sawScrollCueDown = true;
            rec.scrollCueText = sc.textContent || '';
          }
        };
        const tryAttach = () => {
          const host = document.getElementById('browserpilot-overlay-host');
          if (!host || !host.shadowRoot || shadowObsAttached) return;
          shadowObsAttached = true;
          inspectShadow(host.shadowRoot);
          const sObs = new MutationObserver(() => inspectShadow(host.shadowRoot));
          sObs.observe(host.shadowRoot, { subtree: true, childList: true, attributes: true, characterData: true });
        };
        const docObs = new MutationObserver(tryAttach);
        docObs.observe(document.documentElement, { childList: true, subtree: true });
        tryAttach();
      })()`,
    );

    // Set up per-turn holds when capturing frames so each animation state is captured live on screen
    const releaseFns = {};
    const arrivedPromises = {};
    if (CAPTURE_ISSUE19_DIR) {
      for (const turn of [1, 2, 3, 4, 5]) {
        arrivedPromises[turn] = new Promise((resolve) => {
          fixture.state.overlayArrived[turn] = resolve;
        });
        fixture.state.overlayHolds[turn] = new Promise((resolve) => {
          releaseFns[turn] = resolve;
        });
      }
    }

    await cdp.eval(panelSession, `document.getElementById('clear-chat').click()`);
    await cdp.eval(
      panelSession,
      `(() => {
        document.getElementById('prompt-input').value = '[OVERLAY_UX] Inspect dashboard, extract cards, click quick filter, type note, and scroll down';
        document.getElementById('composer').requestSubmit();
      })()`,
    );

    try {
      if (CAPTURE_ISSUE19_DIR) {
        const frameMap = [
          [1, 'frame-01-scan.png'],
          [2, 'frame-02-extract.png'],
          [3, 'frame-03-click.png'],
          [4, 'frame-04-type.png'],
          [5, 'frame-05-scroll.png'],
        ];
        for (const [turn, fname] of frameMap) {
          await arrivedPromises[turn];
          await new Promise((r) => setTimeout(r, 80));
          await captureIssue19Frame(fname);
          releaseFns[turn]?.();
        }
      }
    } finally {
      for (const turn of Object.keys(releaseFns)) releaseFns[turn]?.();
      fixture.state.overlayHolds = {};
      fixture.state.overlayArrived = {};
    }

    await waitFor(
      () => cdp.eval(panelSession, `document.getElementById('chat-log').textContent.includes('OVERLAY_UX_SUCCESS')`),
      { timeoutMs: 15000, label: 'OVERLAY_UX_SUCCESS in chat log' },
    );

    const obs = await cdp.eval(pageSession, `window.__bpOverlayObs`);
    assert.equal(obs.hostMounted, true, 'Overlay host must mount during run');
    assert.equal(obs.hasSvgCursor, true, 'Overlay must render SVG #cursor-arrow + #cursor-arrow-path');
    assert.equal(obs.hasLegacyCursorDot, false, 'Legacy #cursor-dot must not exist');
    assert.equal(obs.allShadowNodesIgnored, true, 'Every Shadow DOM overlay node must carry data-browserpilot-ignore="true"');
    assert.equal(obs.sawReadingMode, true, 'Overlay must enter reading mode for get_page_context / extract_data');
    assert.equal(obs.sawActingMode, true, 'Overlay must enter acting mode for click_element / type_text / scroll_page');
    assert.equal(obs.sawScanSweep, true, 'get_page_context must activate #scan-sweep');
    assert.equal(obs.sawFrameScanning, true, 'get_page_context must set #frame data-scanning="true"');
    assert.equal(obs.maxExtractBoxes, 4, `Expected 4 .extract-box highlights for 4 cards, got ${obs.maxExtractBoxes}`);
    assert.equal(obs.extractBoxesAllIgnored, true, 'Every .extract-box must carry data-browserpilot-ignore="true"');
    assert.equal(obs.extractBadgeText, 'Extracted 4 items', `Unexpected #extract-badge text: ${obs.extractBadgeText}`);
    assert.equal(obs.sawClickRipple, true, 'click_element must trigger #click-ripple');
    assert.equal(obs.sawCursorClicking, true, 'click_element must trigger #cursor data-clicking="true"');
    assert.equal(obs.sawHighlightBelow, true, 'Near-top button must flip #highlight-tag to data-placement="below"');
    assert.equal(obs.sawTypingPulse, true, 'type_text must trigger data-typing="true" on #cursor and #highlight');
    assert.equal(obs.sawScrollCueDown, true, 'scroll_page down must trigger #scroll-cue data-direction="down"');
    assert.ok(obs.scrollCueText.includes('Scrolling down'), `Unexpected #scroll-cue text: ${obs.scrollCueText}`);

    // Verify page context did not index overlay UI, page actually scrolled, and overlay cleaned up after run end
    assert.ok(
      !JSON.stringify(fixture.state.overlayUx.context).includes('browserpilot-overlay-host'),
      'Overlay host must never leak into get_page_context',
    );
    const postRun = await cdp.eval(
      pageSession,
      `({
        hasOverlay: !!document.getElementById('browserpilot-overlay-host'),
        scrollY: Math.round(window.scrollY),
        noteValue: document.getElementById('overlay-note-input').value,
      })`,
    );
    assert.equal(postRun.hasOverlay, false, 'Operating overlay must be completely removed after run end');
    assert.ok(postRun.scrollY > 0, `Expected page to scroll down, got scrollY=${postRun.scrollY}`);
    assert.equal(postRun.noteValue, 'Verified overlay UX', 'type_text must populate input value');
  });

  // TEST 11: Keyboard, hover, history & smart wait DOM tools (Issue #6)
  await test('Live Chrome: Issue #6 hover_element, press_key, wait_for_selector, go_back, go_forward & reload_tab', async () => {
    await cdp.send('Page.navigate', { url: fixture.baseUrl + '/dom-history-fixture' }, pageSession);
    await waitFor(
      () => cdp.eval(pageSession, `document.readyState === 'complete' && document.title === 'DOM & History Tools Fixture'`),
      { label: '/dom-history-fixture load' },
    );
    // Simulate a normal user click on the page so Chromium's history-manipulation intervention
    // does not mark this fixture entry as skippable when navigating via chrome.tabs.update.
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 12, y: 12, button: 'left', clickCount: 1 }, pageSession);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 12, y: 12, button: 'left', clickCount: 1 }, pageSession);

    const captureIssue6Frame = async (sessionId, filename) => {
      if (!CAPTURE_ISSUE6_DIR) return;
      fs.mkdirSync(CAPTURE_ISSUE6_DIR, { recursive: true });
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
      fs.writeFileSync(path.join(CAPTURE_ISSUE6_DIR, filename), Buffer.from(data, 'base64'));
    };

    // Always hold at turn 9 (after go_forward, before reload_tab) to record the pre-reload page boot token
    const holdTurns = CAPTURE_ISSUE6_DIR ? [2, 3, 5, 7, 8, 9] : [9];
    const releaseFns = {};
    const arrivedPromises = {};
    for (const turn of holdTurns) {
      arrivedPromises[turn] = new Promise((resolve) => {
        fixture.state.domHistoryArrived[turn] = resolve;
      });
      fixture.state.domHistoryHolds[turn] = new Promise((resolve) => {
        releaseFns[turn] = resolve;
      });
    }

    await cdp.eval(panelSession, `document.getElementById('clear-chat').click()`);
    await cdp.eval(
      panelSession,
      `(() => {
        document.getElementById('prompt-input').value = '[DOM_HISTORY_TOOLS] Test hover, Ctrl+K shortcut, smart wait, and browser history navigation';
        document.getElementById('composer').requestSubmit();
      })()`,
    );

    let tokenBeforeReload = '';
    try {
      if (CAPTURE_ISSUE6_DIR) {
        const frameMap = [
          [2, 'frame-01-hover.png'],
          [3, 'frame-02-key.png'],
          [5, 'frame-03-wait.png'],
          [7, 'frame-04-next.png'],
          [8, 'frame-05-back.png'],
        ];
        for (const [turn, fname] of frameMap) {
          await arrivedPromises[turn];
          await new Promise((r) => setTimeout(r, 120));
          await captureIssue6Frame(pageSession, fname);
          releaseFns[turn]?.();
        }
      }

      // Turn 9: after go_forward landed on /dom-history-next, before reload_tab executes
      await arrivedPromises[9];
      tokenBeforeReload = await cdp.eval(pageSession, `window.__nextPageBootToken || ''`);
      assert.ok(tokenBeforeReload.startsWith('boot-'), `Expected pre-reload boot token, got ${tokenBeforeReload}`);
      if (CAPTURE_ISSUE6_DIR) {
        await new Promise((r) => setTimeout(r, 120));
        await captureIssue6Frame(pageSession, 'frame-06-forward.png');
      }
      releaseFns[9]?.();
    } finally {
      for (const turn of Object.keys(releaseFns)) releaseFns[turn]?.();
      fixture.state.domHistoryHolds = {};
      fixture.state.domHistoryArrived = {};
    }

    await waitFor(
      () => cdp.eval(panelSession, `document.getElementById('chat-log').textContent.includes('DOM_HISTORY_SUCCESS')`),
      { timeoutMs: 20000, label: 'DOM_HISTORY_SUCCESS in chat log' },
    );

    if (CAPTURE_ISSUE6_DIR) {
      await new Promise((r) => setTimeout(r, 120));
      await captureIssue6Frame(pageSession, 'frame-07-reloaded.png');
      await cdp.eval(panelSession, `(() => { const el = document.getElementById('chat-log'); el.scrollTop = el.scrollHeight; })()`);
      await new Promise((r) => setTimeout(r, 100));
      await captureIssue6Frame(panelSession, 'frame-08-panel.png');
    }

    const dh = fixture.state.domHistory;
    assert.equal(dh.hover?.ok, true, `hover_element failed: ${JSON.stringify(dh.hover)}`);
    assert.equal(dh.pressKey?.ok, true, `press_key failed: ${JSON.stringify(dh.pressKey)}`);
    assert.equal(dh.pressKey?.key, 'k');
    assert.deepEqual(dh.pressKey?.modifiers, ['ctrl']);
    assert.equal(dh.waitVisible?.ok, true, `wait_for_selector visible failed: ${JSON.stringify(dh.waitVisible)}`);
    assert.equal(dh.waitVisible?.matched, true);
    assert.equal(dh.waitHidden?.ok, true, `wait_for_selector hidden failed: ${JSON.stringify(dh.waitHidden)}`);
    assert.equal(dh.waitHidden?.matched, true);
    assert.equal(dh.navNext?.ok, true, `navigate_tab(/dom-history-next) failed: ${JSON.stringify(dh.navNext)}`);
    assert.equal(dh.goBack?.ok, true, `go_back failed: ${JSON.stringify(dh.goBack)}`);
    assert.equal(dh.goBack?.url, fixture.baseUrl + '/dom-history-fixture', 'go_back must return to /dom-history-fixture');
    assert.equal(dh.goForward?.ok, true, `go_forward failed: ${JSON.stringify(dh.goForward)}`);
    assert.equal(dh.goForward?.url, fixture.baseUrl + '/dom-history-next', 'go_forward must return to /dom-history-next');
    assert.equal(dh.reloadTab?.ok, true, `reload_tab failed: ${JSON.stringify(dh.reloadTab)}`);
    assert.equal(dh.reloadTab?.url, fixture.baseUrl + '/dom-history-next', 'reload_tab must keep /dom-history-next');

    const postReload = await cdp.eval(
      pageSession,
      `({
        url: location.href,
        token: window.__nextPageBootToken || '',
        hasOverlay: !!document.getElementById('browserpilot-overlay-host'),
      })`,
    );
    assert.equal(postReload.url, fixture.baseUrl + '/dom-history-next');
    assert.ok(postReload.token.startsWith('boot-'), `Expected post-reload boot token, got ${postReload.token}`);
    assert.notEqual(postReload.token, tokenBeforeReload, 'reload_tab must reload the page with a fresh boot token');
    assert.equal(postReload.hasOverlay, false, 'Operating overlay must be cleaned up after run end');
  });

  // TEST 12: Multi-tab pinning + closing panel mid-run clears overlays on ALL pinned tabs via port.onDisconnect
  await test('Live Chrome: closing panel mid-run clears overlays on ALL pinned tabs via BROWSERPILOT_PIN_TABS', async () => {
    await cdp.send('Page.navigate', { url: fixture.baseUrl + '/' }, pageSession);
    await waitFor(
      () => cdp.eval(pageSession, `document.readyState === 'complete' && document.title === 'BrowserPilot Live Fixture'`),
      { label: 'home reload for multi-tab disconnect test' },
    );

    await cdp.eval(
      panelSession,
      `(() => {
        document.getElementById('prompt-input').value = '[MULTITAB_DISCONNECT] Open /second and keep running while panel closes';
        document.getElementById('composer').requestSubmit();
      })()`,
    );

    const secondTarget = await waitFor(
      async () => {
        const { targetInfos } = await cdp.send('Target.getTargets');
        return targetInfos.find((t) => t.type === 'page' && t.url === fixture.baseUrl + '/second');
      },
      { timeoutMs: 12000, label: '/second tab for disconnect test' },
    );
    const { sessionId: secondSession } = await cdp.send('Target.attachToTarget', {
      targetId: secondTarget.targetId,
      flatten: true,
    });
    await cdp.send('Runtime.enable', {}, secondSession);

    // Wait for overlay to be active on the agent-opened /second tab
    await waitFor(
      () => cdp.eval(secondSession, `!!document.getElementById('browserpilot-overlay-host')`),
      { timeoutMs: 12000, label: 'overlay active on /second before panel close' },
    );

    // Also ensure root tab has an active overlay so we prove port.onDisconnect clears EVERY pinned tab
    await cdp.eval(
      swSession,
      `(async () => {
        const [root] = await chrome.tabs.query({ active: true, windowType: 'normal' });
        await chrome.tabs.sendMessage(root.id, { type: 'BROWSERPILOT_OPERATING_UI', active: true, actionText: 'Pinned root tab' });
      })()`,
    );
    await waitFor(
      () => cdp.eval(pageSession, `!!document.getElementById('browserpilot-overlay-host')`),
      { label: 'overlay active on root tab before panel close' },
    );

    // Close the sidepanel popup window directly; background.js port.onDisconnect must clean up ALL pinned tabs
    await cdp.send('Target.closeTarget', { targetId: panelTarget.targetId });
    await waitFor(
      async () => {
        const rootGone = await cdp.eval(pageSession, `!document.getElementById('browserpilot-overlay-host')`);
        const secondGone = await cdp.eval(secondSession, `!document.getElementById('browserpilot-overlay-host')`);
        return rootGone && secondGone;
      },
      { label: 'overlays cleared on ALL pinned tabs after panel close' },
    );
  });

  // TEST 10: Zero uncaught exceptions across SW, side panel, and webpage
  await test('Live Chrome: zero uncaught exceptions across service worker, side panel, and webpage', async () => {
    assert.deepEqual(exceptions, [], `Uncaught browser exceptions detected: ${JSON.stringify(exceptions)}`);
  });
} finally {
  browser?.cleanup();
  fixture.server.close();
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\nLive browser summary: ${results.length - failed}/${results.length} checks passed.`);
if (failed > 0) process.exit(1);
