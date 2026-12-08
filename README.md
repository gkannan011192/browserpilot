# BrowserPilot — Autonomous Browser Agent (Cross-Browser WebExtension, Manifest V3)

**BrowserPilot** is a model-agnostic autonomous browser agent built into your browser's sidebar (or companion popup window where sidebars aren't supported). It inspects the active tab's DOM and performs multi-step web actions—clicking, typing, selecting options, scrolling, navigating, waiting, extracting structured data, and coordinating across multiple tabs in the same window—through a tool-calling loop powered by your choice of cloud or local LLM.

Built with zero-dependency vanilla HTML, CSS, and JavaScript (no bundler or external runtime dependencies). Works on **Chrome, Edge, Brave, Arc, Opera, Vivaldi, Firefox, and Safari**.

---

## Demo

![BrowserPilot Demo](assets/browserpilot-demo.gif)

---

## Features

- **Side Panel Chat & Safe Code Rendering:** Run prompts against a pinned browser tab (and any tabs opened or approved during the run) while watching each tool call execute live in the chat log. Assistant replies safely render fenced code blocks (`<pre><code>` with language label and **Copy** button) and inline `` `code` `` spans using `document.createElement` and `textContent` only (no `innerHTML`).
- **God Mode & Solver Mode (Zero-Footprint Modes):** Mutually exclusive silent modes in the composer bar (persisted in `browserpilotConfig`), both restricted to read-only `get_page_context` and `extract_data` with zero in-page overlay/HUD, zero `data-browserpilot-id` DOM stamping, no scrolling, hidden `.steps` traces, and no 25-step limit:
  - **God Mode:** Silent, zero-footprint page Q&A and assistance in the chat panel.
  - **Solver Mode:** Problem-solving mode defaulting to **Python** (fenced ```` ```python ```` solution, approach, edge cases, and time/space complexity). Works without typing a prompt: toggling **Solver Mode** ON (when configured) or submitting an empty prompt automatically inspects the active tab (`get_page_context` first, `extract_data` if truncated) and solves the problem statement.
- **Multi-Tab Workflows with Guardrails:** List normal web tabs in the current window, open background research tabs (up to 8 agent-owned tabs per run), switch between tabs, and close agent-owned tabs—while requiring explicit Human-in-the-Loop (HITL) approval before reading or acting in user-opened tabs or opening cross-origin URLs, and never allowing the agent to close your root or user-opened tabs.
- **Model-Agnostic Runtime:** Works with Google Gemini, OpenAI, Anthropic Claude, OpenRouter, Ollama, LM Studio, or any custom OpenAI-compatible chat completions endpoint.
- **DOM Context Indexing & Smart Pruning:** Captures the page URL, title, scroll position, visible text preview (up to 4,500 chars), and up to 120 visible interactive elements tagged with `data-browserpilot-id` (`e1`–`e120`) across the light DOM, open Shadow DOMs, and accessible same-origin `<iframe>` documents (including nested shadow roots inside iframes, while skipping cross-origin frames gracefully and redacting password values). During multi-step runs, older `get_page_context` tool responses are automatically pruned to compact summaries (preserving URL, title, element count, and any `humanVerificationRequired` flag) while keeping the 2 most recent snapshots verbatim across Gemini, Anthropic, and OpenAI-compatible adapters.
- **Live & Daily Token Usage Tracking:** Accumulates prompt, completion, and total token counts per run across Gemini (`usageMetadata`), Anthropic (`usage`), and OpenAI-compatible (`usage`) responses in a live tab-bar badge (`#token-usage`, hiding cleanly when usage metadata is omitted and resetting on new runs or Clear). Also persists daily totals in `storage.local` (`browserpilotDailyTokenUsage`) keyed by local calendar date (`YYYY-MM-DD`), bucketed by provider (distinguishing local runners `ollama` and `lmstudio` from cloud APIs) and model, serialized through `background.js` to prevent multi-window write races, auto-pruned after 30 days, and surfaced in the `#token-usage` hover tooltip and **Settings → Today's Token Usage**.
- **Opt-In Developer Diagnostics (DevTools-Lite):** Disabled by default and scoped to localhost (`localhost`, `127.0.0.1`, `[::1]`) by default when enabled in Settings. Captures `window` runtime errors, resource load errors, unhandled promise rejections (bounded 25-entry ring buffer), and failed HTTP (`>= 400`) resource timings via `get_page_diagnostics` while redacting sensitive URL query parameters and auth tokens.
- **In-Page Operating Overlay:** Renders an isolated Shadow DOM overlay featuring an angled SVG arrow cursor with Figma-style pill captions, click-dip and expanding ripple micro-interactions, typing glow pulses, viewport-safe label placement, a teal scanline sweep for `get_page_context`, matched-element highlights and count badge for `extract_data`, directional scroll cues, and a color-coded bottom HUD (`acting` blue, `reading` teal, `hitl` amber) with an animated status pulse, `prefers-reduced-motion` support, and an immediate **Stop** button (cleaning up automatically across all pinned tabs when the run ends or the panel closes).
- **Human-in-the-Loop CAPTCHA Handling:** Automatically detects visible CAPTCHA/human-verification gates (or attempts to interact with CAPTCHA controls), pauses the agent without trying to solve or bypass them, and lets you complete the check manually before clicking **Resume**.
- **Step-Limit Pause & Continue:** In normal autonomous mode, pauses automatically every 25 steps with a banner offering **Continue (+25 steps)** (seamlessly extending the step budget without losing conversation or tool context) or **Stop** (ending cleanly with a stop notice). God Mode and Solver Mode bypass this step-limit cap.
- **Framework-Friendly Interactions:** Uses native property setters (`setNativeValue`) and dispatches pointer, mouse, `input`, `change`, and keyboard events so modern web apps (e.g., React/Vue) register updates.
- **Local-First Settings:** Per-provider configuration and API keys are stored strictly locally in `storage.local` (`browserpilotConfig`).
- **Adaptive Theme:** Automatically switches between light and dark mode based on system `prefers-color-scheme`.

---

## Supported Providers & Defaults

| Provider | Default Model ID | Endpoint / Notes |
| --- | --- | --- |
| **Google Gemini** | `gemini-4-hydrogen` | `generativelanguage.googleapis.com` (`v1beta` `generateContent`) |
| **OpenAI** | `gpt-4.1` | `https://api.openai.com/v1/chat/completions` |
| **Anthropic Claude** | `claude-sonnet-4-20250514` | `https://api.anthropic.com/v1/messages` (direct browser access enabled) |
| **OpenRouter** | `anthropic/claude-sonnet-4` | `https://openrouter.ai/api/v1/chat/completions` |
| **Ollama (Local)** | `qwen2.5:14b` | `http://localhost:11434/v1/chat/completions` |
| **LM Studio (Local)** | `local-model` | `http://localhost:1234/v1/chat/completions` |
| **Custom OpenAI-Compatible** | `custom-model` | Configurable URL (defaults to `http://localhost:8000/v1/chat/completions`) |

---

## Install & Build Across Browsers

### Chrome, Edge, Brave, Arc, Vivaldi, Opera (Direct Load — No Build Required)
1. Clone or unzip this repository to a permanent directory on your machine.
2. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`) and enable **Developer mode**.
3. Click **Load unpacked** and select this repository folder (or `dist/chrome/`).
4. Click the **BrowserPilot** toolbar icon to open the Side Panel alongside any webpage.

### Build Per-Browser Bundles (Chrome, Firefox, Safari)
Generate target-specific extension bundles (`dist/chrome/`, `dist/firefox/`, `dist/safari/`) with Node.js (zero npm dependencies):
```bash
node scripts/build.mjs
```
You can also build one or more specific targets:
```bash
node scripts/build.mjs chrome firefox
```

### Firefox (109+)
1. Run `node scripts/build.mjs`.
2. Open `about:debugging#/runtime/this-firefox` in Firefox.
3. Click **Load Temporary Add-on...** and select `dist/firefox/manifest.json`.
4. **Grant host permissions (required in Firefox MV3):** Firefox Manifest V3 treats `host_permissions` as optional by default and does not auto-grant them on install. Open **Add-ons Manager (`about:addons`) → BrowserPilot → Permissions** and enable **"Access your data for all websites"** so BrowserPilot can inject its content script on demand into active tabs and call your configured LLM endpoints.
5. Click the **BrowserPilot** toolbar icon (or open via **View → Sidebar → BrowserPilot**).

### Safari (macOS)
1. Run `node scripts/build.mjs`.
2. Convert the extension bundle with Xcode's converter:
   ```bash
   xcrun safari-web-extension-converter dist/safari
   ```
3. Build and run the generated Xcode project, then enable **BrowserPilot** in **Safari → Settings → Extensions** (and allow access to websites when prompted).
4. Clicking the toolbar icon opens (or focuses) BrowserPilot in a companion window targeting your active browser tab.

---

## Configuration & Local Models

1. Click **Settings** in the BrowserPilot header.
2. Choose a **Provider**, customize the **Model ID** (and **Endpoint URL** if using a local/custom provider), and paste your **API Key** if required.
3. *(Optional)* Enable **Developer Diagnostics** to let the agent inspect runtime errors and failed network resources via `get_page_diagnostics` (restricted to `localhost`, `127.0.0.1`, and `[::1]` by default unless you uncheck **Localhost only**).
4. Click **Save Settings**.

### Using Local Models (Ollama / LM Studio)

Local servers must allow requests from browser extension origins (`chrome-extension://*`, `moz-extension://*`, `safari-web-extension://*`):

- **Ollama:** Start Ollama with:
  ```bash
  OLLAMA_ORIGINS="chrome-extension://*,moz-extension://*,safari-web-extension://*" ollama serve
  ```
  *(or `OLLAMA_ORIGINS=*` for broader local access).*
- **LM Studio:** Enable **CORS** in the **Local Server** settings tab and start the server on port `1234`.

---

## How It Works

1. **Panel Runtime (`sidepanel.js`):** Pins the active web tab (`rootTabId`) at run start, tracks multi-tab run state (`targetTabId`, `ownedTabIds`, `allowedTabIds`), connects a lifecycle port (`browserpilot-panel`) sending `BROWSERPILOT_PIN_TABS` so closing the panel cleans up overlays on every pinned tab, and sends your prompt, system instructions, and tool declarations to the configured LLM inside an `AbortController`-managed loop.
2. **Background Script (`background.js`):** Validates senders, tracks the last-focused normal window, handles validated `http://`/`https://` `navigate_tab` and multi-tab tools (`list_tabs`, `open_tab`, `switch_tab`, `close_tab`) using `runContext`, injects `content.js` on demand via `ext.scripting.executeScript`, routes DOM actions to the current target tab, and serializes daily token usage updates (`browserpilotDailyTokenUsage`).
3. **Content Script (`content.js`):** Indexes visible elements (excluding CAPTCHA widgets and BrowserPilot's own overlay), detects visible verification gates (`humanVerificationRequired`) and blocks CAPTCHA-targeted actions (`humanRequired`), executes DOM actions, renders the isolated operating overlay (`data-browserpilot-ignore="true"`), and sends `BROWSERPILOT_USER_ABORT` if you click **Stop** in the page HUD.

### Human-in-the-Loop Verification & Safety Gates

BrowserPilot pauses and asks for your explicit confirmation in the side panel (`#hitl-banner`) in three situations:

- **CAPTCHAs & Anti-Bot Gates:** BrowserPilot **does not solve or bypass CAPTCHAs**. When it encounters a visible verification widget (such as reCAPTCHA, hCaptcha, Cloudflare Turnstile, Altcha, GeeTest, or a browser verification challenge) or an action targeting a CAPTCHA control, execution pauses with a **Human Verification Required** banner. Complete the check directly in the tab (the operating border uses `pointer-events: none`) and click **Resume**, or **Cancel** to stop.
- **Cross-Origin Navigation & Tab Opening:** Navigating (`navigate_tab`) or opening a tab (`open_tab`) to a different origin than the current page pauses for confirmation unless you approve it.
- **Switching to User-Opened Tabs:** Calling `switch_tab` on a tab that is neither the root tab nor an agent-opened tab pauses and asks for your approval (`Allow` / `Deny`) before the agent can read or act in that tab. Agent-owned tabs are never auto-closed at run end, and `close_tab` can only close tabs opened by the agent during the current run.

### Agent Tools

| Tool | Parameters | Description |
| --- | --- | --- |
| `get_page_context` | `includeText` *(optional)* | Inspects the current target tab URL, title, scroll metrics, visible text, and indexed interactive elements (`e1`–`e120`). |
| `click_element` | `agentId` or `selector` *(at least one required)* | Scrolls to, highlights, and clicks an element by `agentId` or CSS `selector`. |
| `type_text` | `agentId`, `text`, `append` *(optional)*, `pressEnter` *(optional)* | Focuses an input, textarea, or `contenteditable` element, sets or appends its value, and optionally submits with Enter. |
| `select_option` | `agentId`, `value` | Selects an option inside a `<select>` element by matching option value or visible text. |
| `scroll_page` | `direction` (`up`\|`down`\|`top`\|`bottom`), `amount` *(optional px)*, `agentId` *(optional)* | Scrolls the page (or a scrollable container) in a direction, or scrolls directly to a target `agentId`. |
| `navigate_tab` | `url` | Validates and navigates the current target tab to an `http://` or `https://` URL (resolving relative URLs against the current page) and waits for load completion. |
| `extract_data` | `selector`, `limit` *(optional, 1–100, default 25)* | Extracts tag names and text from elements matching a CSS `selector` (excluding BrowserPilot overlays and CAPTCHA widgets). |
| `wait_briefly` | `ms` *(optional, 100–2000ms)* | Pauses briefly to allow dynamic UI updates or animations to settle before inspecting the page again. |
| `list_tabs` | *(none)* | Lists up to 30 normal web tabs in the root tab's window (excluding restricted browser/extension URLs), with `isTarget`, `agentOwned`, and `allowed` flags. |
| `open_tab` | `url`, `focus` *(optional, default `false`)* | Opens a validated `http://`/`https://` URL in a new tab in the root window (max 8 agent-owned tabs per run), waits for load, and sets it as the target tab. Applies cross-origin HITL confirmation. |
| `switch_tab` | `tabId`, `focus` *(optional, default `false`)* | Switches the agent's target tab to another normal web tab in the same window and moves the operating overlay. Requires HITL approval before switching to any non-allowed user tab. |
| `close_tab` | `tabId` | Closes an agent-owned tab opened during the current run (root and user tabs are rejected). If the closed tab was the target, resets the target to the root tab. |
| `get_page_diagnostics` | `clear` *(optional, default `false`)* | *(Opt-in via Settings → Developer Diagnostics)* Returns captured runtime errors, unhandled promise rejections, resource load errors (max 25 entries), and failed HTTP (`>= 400`) resource timings with sensitive tokens/query params redacted. Restricted to localhost origins by default. |

---

## Repository Structure

```text
.
├── manifest.json            # Manifest V3 permissions, icons, side panel, and background worker config
├── background.js            # Cross-browser background script routing tool calls, navigation, and on-demand script injection
├── sidepanel.html           # Side Panel UI layout (header, tab banner, settings, chat log, composer)
├── sidepanel.css            # Light/dark Side Panel styling
├── sidepanel.js             # Autonomous agent loop, provider adapters, and tool schemas
├── content.js               # On-demand injected DOM indexer, action executor, and isolated operating overlay
├── icons/
│   ├── icon16.png           # 16×16 extension icon
│   ├── icon32.png           # 32×32 extension icon
│   ├── icon48.png           # 48×48 extension icon
│   └── icon128.png          # 128×128 extension icon
├── AGENTS.md                # Shared repository guide for AI coding agents
├── assets/
│   └── browserpilot-demo.gif  # Demo recording embedded in README
├── scripts/
│   └── build.mjs            # Zero-dependency builder for Chrome, Firefox, and Safari bundles
└── README.md                # Project documentation
```

---

## Permissions, Privacy & Limitations

- **Permissions (`manifest.json`):**
  - `sidePanel` *(Chrome/Chromium only; omitted in Firefox/Safari builds)* — renders BrowserPilot in the Chrome Side Panel.
  - `activeTab`, `tabs`, `scripting` — reads the active tab title/URL, navigates tabs, and injects `content.js` **on demand** into the target webpage only when BrowserPilot runs (no static `<all_urls>` content script runs automatically on every page load).
  - `storage` — persists per-provider settings, mode toggles (`incognitoMode` / `solverMode`), API keys, and 30-day rolling daily token usage locally in `storage.local`.
  - Host permissions (`https://*/*`, `http://*/*`) — allows on-demand script injection across HTTP/HTTPS pages and direct API calls from the extension UI to cloud and local (`localhost`, `127.0.0.1`, `[::1]`) LLM endpoints. *(On Firefox MV3, grant "Access your data for all websites" under **Add-ons Manager → BrowserPilot → Permissions**.)*
- **Privacy:** No backend proxy is used. Prompts, page context extracted during a run (with password input values redacted), and API keys are sent directly from your browser to the LLM provider you configure.
- **Restricted Pages:** Browsers block extensions from scripting internal browser pages (such as `chrome://*`, `edge://*`, `about:*`, `view-source:*`, extension pages, or browser extension stores).

---

## Development & Debugging

- **Apply changes:**
  - If loading a built target from `dist/` (`dist/chrome/`, `dist/firefox/`, or `dist/safari/`), re-run `node scripts/build.mjs` first so your edits are copied into `dist/`.
  - Click **Reload** on the extension card in `chrome://extensions` (or `about:debugging` in Firefox), and refresh any already-open webpage tabs so the updated `content.js` loads cleanly.
- **Inspect logs:**
  - **Side Panel (UI & LLM network requests):** Right-click inside the Side Panel → **Inspect**.
  - **Background Service Worker / Script:** Click **service worker** (Chrome) or **Inspect** (Firefox `about:debugging`) on the extension card.
  - **Content Script (DOM actions):** Open DevTools on the active webpage tab.

---

## License

This project is licensed under the [MIT License](LICENSE) — free for anyone to use, modify, and distribute.
