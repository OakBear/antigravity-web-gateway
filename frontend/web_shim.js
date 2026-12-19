(function () {
  const DEFAULT_WORKSPACE = __DEFAULT_WORKSPACE__;
  const INITIAL_STORAGE = __INITIAL_APP_STORAGE__;

  // 1. Bounce off /onboarding back to root and ensure ConnectRPC multiplexes over WebSocket
  //    so browser requests do not hit Chrome's 6-connections-per-origin HTTP/1.1 limit.
  if (window.location.pathname === '/onboarding') {
    window.history.replaceState(null, '', '/?useWebSocket=true');
  } else {
    try {
      const u = new URL(window.location.href);
      if (u.searchParams.get('useWebSocket') !== 'true') {
        u.searchParams.set('useWebSocket', 'true');
        window.history.replaceState(window.history.state, '', u.toString());
      }
    } catch {}
  }

  // 2. Seed localStorage from gateway-managed app_storage.json and expose window.nativeStorage
  try {
    for (const [k, v] of Object.entries(INITIAL_STORAGE || {})) {
      if (typeof v === 'string' && window.localStorage.getItem(k) === null) {
        window.localStorage.setItem(k, v);
      }
    }
  } catch {}

  const storageListeners = new Set();
  window.nativeStorage = {
    getItems: async () => {
      try {
        const res = await fetch('/__agy_gateway_storage', { cache: 'no-store' });
        if (res.ok) return await res.json();
      } catch {}
      return INITIAL_STORAGE;
    },
    updateItems: async (changes) => {
      Object.assign(INITIAL_STORAGE, changes || {});
      try {
        for (const [k, v] of Object.entries(changes || {})) {
          if (v === null || v === undefined) window.localStorage.removeItem(k);
          else window.localStorage.setItem(k, String(v));
        }
      } catch {}
      try {
        await fetch('/__agy_gateway_storage', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(changes || {}),
        });
      } catch {}
      for (const fn of storageListeners) {
        try {
          fn(changes);
        } catch {}
      }
    },
    onChanged: (cb) => {
      storageListeners.add(cb);
      return () => storageListeners.delete(cb);
    },
  };

  // 3. Polyfill Electron folder dialogs for remote web browser sessions
  window.dialog = {
    showOpenDialog: async () => {
      const p = window.prompt('请输入 Linux 服务器上的文件夹绝对路径:', DEFAULT_WORKSPACE);
      return p ? p.trim() : undefined;
    },
    showOpenMultipleFolderDialog: async () => {
      const p = window.prompt('请输入 Linux 服务器上的文件夹绝对路径:', DEFAULT_WORKSPACE);
      return p ? [p.trim()] : undefined;
    },
  };

  // 4. Rewrite local sidecar iframe URLs (http://localhost:<port>/...) through this gateway
  //    (/__agy_sidecar/<port>/...) so UI plugins render over a single SSH tunnel.
  function rewriteSidecarUrl(raw) {
    if (typeof raw !== 'string') return raw;
    try {
      const u = new URL(raw);
      if (u.protocol !== 'http:') return raw;
      if (u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') return raw;
      if (!u.port || u.port === String(window.location.port || '80')) return raw;
      return (
        window.location.origin +
        '/__agy_sidecar/' +
        u.port +
        (u.pathname || '/') +
        u.search +
        u.hash
      );
    } catch {
      return raw;
    }
  }

  function collectThemeCssVars() {
    const cs = window.getComputedStyle(document.documentElement);
    const keys = [
      '--background',
      '--foreground',
      '--primary',
      '--primary-foreground',
      '--card',
      '--card-foreground',
      '--muted',
      '--muted-foreground',
      '--border',
      '--accent',
      '--accent-foreground',
      '--popover',
      '--popover-foreground',
    ];
    const vars = {};
    for (const k of keys) {
      const val = cs.getPropertyValue(k).trim();
      if (val) vars[k] = val;
    }
    return vars;
  }

  function pushThemeToIframe(iframe) {
    try {
      const vars = collectThemeCssVars();
      if (Object.keys(vars).length > 0 && iframe.contentWindow) {
        iframe.contentWindow.postMessage(
          { type: 'theme-change', payload: { cssVariables: vars } },
          window.location.origin
        );
      }
    } catch {}
  }

  function attachSidecarIframeHooks(iframe) {
    if (!iframe || iframe.__agySidecarHooked) return;
    iframe.__agySidecarHooked = true;
    iframe.addEventListener('load', () => pushThemeToIframe(iframe));
  }

  const origSetAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    if (this && this.tagName === 'IFRAME' && String(name).toLowerCase() === 'src') {
      const rewritten = rewriteSidecarUrl(String(value));
      if (rewritten !== String(value)) attachSidecarIframeHooks(this);
      return origSetAttr.call(this, name, rewritten);
    }
    return origSetAttr.call(this, name, value);
  };

  const iframeSrcDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
  if (iframeSrcDesc && iframeSrcDesc.set) {
    Object.defineProperty(HTMLIFrameElement.prototype, 'src', {
      configurable: true,
      enumerable: iframeSrcDesc.enumerable,
      get: iframeSrcDesc.get,
      set: function (val) {
        const rewritten = rewriteSidecarUrl(String(val));
        if (rewritten !== String(val)) attachSidecarIframeHooks(this);
        return iframeSrcDesc.set.call(this, rewritten);
      },
    });
  }

  function scanIframes(root) {
    if (!root || !root.querySelectorAll) return;
    const list = root.tagName === 'IFRAME' ? [root] : root.querySelectorAll('iframe[src]');
    for (const el of list) {
      const cur = el.getAttribute('src');
      if (!cur) continue;
      const next = rewriteSidecarUrl(cur);
      if (next !== cur) {
        attachSidecarIframeHooks(el);
        origSetAttr.call(el, 'src', next);
      }
    }
  }

  const mo = new MutationObserver((muts) => {
    for (const mut of muts) {
      if (mut.type === 'attributes' && mut.target.tagName === 'IFRAME') {
        scanIframes(mut.target);
      } else if (mut.type === 'childList') {
        for (const node of mut.addedNodes) {
          if (node.nodeType === 1) scanIframes(node);
        }
      }
    }
  });
  mo.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['src'],
  });

  const themeMo = new MutationObserver(() => {
    document.querySelectorAll('iframe[src*="/__agy_sidecar/"]').forEach(pushThemeToIframe);
  });
  themeMo.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style', 'class', 'data-theme'],
  });

  // 5. Workspace Files & Handout Reader launcher (/__agy_files/) + chat link history sync
  function setupFilesBridge() {
    if (window.__agyFilesBridgeInstalled) return;
    window.__agyFilesBridgeInstalled = true;

    let lastChatFile = '';
    let overlayEl = null;
    let frameEl = null;
    let isOpen = false;

    function parseLocalFileHref(href) {
      if (!href || typeof href !== 'string') return null;
      if (href.startsWith('/')) return href;
      if (!href.startsWith('file://')) return null;
      try {
        let p = decodeURIComponent(href.slice(7));
        const hashIdx = p.indexOf('#');
        if (hashIdx >= 0) p = p.slice(0, hashIdx);
        const lineMatch = p.match(/^(.+?):(\d+)(?:-\d+)?$/);
        if (lineMatch) p = lineMatch[1];
        return p.startsWith('/') ? p : '/' + p;
      } catch {
        return null;
      }
    }

    function canDownloadUri(uri, fileState) {
      if (fileState && (fileState.vmNotRunning || fileState.type === 'deleted')) return false;
      return Boolean(parseLocalFileHref(uri));
    }

    window.__agyGatewayCanDownload = canDownloadUri;
    window.__agyGatewayDownloadUri = (uri) => {
      const fp = parseLocalFileHref(uri);
      if (fp) triggerDirectDownload(fp);
    };
    window.__agyGatewayOpenInFiles = (uri) => {
      const fp = parseLocalFileHref(uri);
      if (fp) toggleDrawer(true, fp);
    };

    function recordChatFile(filePath) {
      if (!filePath) return;
      lastChatFile = filePath;
      fetch('/__agy_files/api/history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'record',
          path: filePath,
          origin: '来自对话',
        }),
      })
        .then(() => {
          if (frameEl && frameEl.contentWindow) {
            frameEl.contentWindow.postMessage({ type: 'agy-files-refresh-history' }, window.location.origin);
          }
        })
        .catch(() => {});
    }

    function getActiveConversationId() {
      const view = document.querySelector('[data-testid="conversation-view"][data-cascade-id]');
      const vid = view && view.getAttribute('data-cascade-id');
      if (vid && vid !== 'conversation' && /^[a-z0-9-]{8,}$/i.test(vid)) return vid;
      const sel = document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"][data-cascade-id]');
      const sid = sel && sel.getAttribute('data-cascade-id');
      if (sid && /^[a-z0-9-]{8,}$/i.test(sid)) return sid;
      return '';
    }

    const UI_PREFS_KEY = 'agy_gateway_ui_prefs';
    const DEFAULT_UI_PREFS = {
      sidebarTitlePx: null,
      sidebarSubPx: null,
      sidebarPadPx: null,
      appFontScale: null,
      codeFontPx: null,
      sidebarFontStyle: 'default',
    };

    function readUiPrefs() {
      try {
        const raw = window.localStorage.getItem(UI_PREFS_KEY) || INITIAL_STORAGE?.[UI_PREFS_KEY];
        if (raw) {
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (parsed && typeof parsed === 'object') {
            return { ...DEFAULT_UI_PREFS, ...parsed };
          }
        }
      } catch {}
      return { ...DEFAULT_UI_PREFS };
    }

    function saveUiPrefs(prefs) {
      try {
        const serialized = JSON.stringify(prefs);
        window.nativeStorage.updateItems({ [UI_PREFS_KEY]: serialized });
      } catch {}
    }

    function applyUiPrefs(prefs) {
      let style = document.getElementById('agy-shim-typography');
      if (!style) {
        style = document.createElement('style');
        style.id = 'agy-shim-typography';
        (document.head || document.documentElement).appendChild(style);
      }

      const rules = [];
      const titleDecls = [];
      if (prefs.sidebarTitlePx) {
        titleDecls.push(`font-size: ${Number(prefs.sidebarTitlePx)}px !important;`);
        titleDecls.push('line-height: 1.32 !important;');
      }
      if (prefs.sidebarFontStyle === 'compact') {
        titleDecls.push('letter-spacing: -0.015em !important;');
        titleDecls.push('font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif !important;');
      } else if (prefs.sidebarFontStyle === 'mono') {
        titleDecls.push('font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace !important;');
      }
      if (titleDecls.length > 0) {
        rules.push(`.agy-sidebar-row .truncate, [data-testid="conversation-row-sidebar"] .truncate, [data-testid="subagent-node"] .truncate, [data-testid="side-question-row"] .truncate { ${titleDecls.join(' ')} }`);
      }

      if (prefs.sidebarSubPx) {
        rules.push(`.agy-sidebar-row .text-xs, [data-testid="conversation-row-sidebar"] .text-xs { font-size: ${Number(prefs.sidebarSubPx)}px !important; }`);
      }

      if (prefs.sidebarPadPx !== null && prefs.sidebarPadPx !== undefined && prefs.sidebarPadPx !== '') {
        const p = Number(prefs.sidebarPadPx);
        rules.push(`.agy-sidebar-row, [data-testid="conversation-row-sidebar"] { padding-top: ${p}px !important; padding-bottom: ${p}px !important; }`);
      }

      if (prefs.codeFontPx) {
        rules.push(`pre code, .prose pre { font-size: ${Number(prefs.codeFontPx)}px !important; }`);
      }

      style.textContent = rules.join('\n');

      if (prefs.appFontScale && Number(prefs.appFontScale) !== 1) {
        document.documentElement.style.setProperty('--app-font-scale', String(prefs.appFontScale));
      } else {
        document.documentElement.style.removeProperty('--app-font-scale');
      }
    }

    let settingsModalEl = null;
    function openSettingsModal() {
      if (settingsModalEl) {
        settingsModalEl.style.display = 'flex';
        return;
      }
      const prefs = readUiPrefs();
      settingsModalEl = document.createElement('div');
      settingsModalEl.id = 'agy-ui-settings-modal';
      settingsModalEl.style.cssText =
        'position:fixed;inset:0;z-index:2147483500;display:flex;align-items:center;justify-content:center;' +
        'background:rgba(0,0,0,0.42);backdrop-filter:blur(3px);font-family:sans-serif;';

      const card = document.createElement('div');
      card.style.cssText =
        'width:min(490px,94vw);background:#fffdf7;color:#344044;border:1px solid #d9cfb8;border-radius:14px;' +
        'padding:18px 20px;box-shadow:0 16px 40px rgba(0,0,0,0.24);font-size:13px;';

      card.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
          <strong style="font-size:15px;">界面字体与外观设置</strong>
          <button type="button" id="agy-set-close" style="border:none;background:#efe4cb;color:#344044;border-radius:6px;padding:3px 9px;cursor:pointer;font-weight:700;">✕</button>
        </div>
        <div style="font-size:12px;color:#6f7c80;margin-bottom:12px;">拖动滑块或直接输入数字，实时生效并自动保存至服务器 <code>app_storage.json</code>。</div>
        <div style="display:flex;flex-direction:column;gap:11px;">
          <div style="display:grid;grid-template-columns:125px 1fr 70px 26px;align-items:center;gap:8px;">
            <span>左侧会话标题</span>
            <input id="agy-s-title" type="range" min="7" max="24" step="0.5" value="${prefs.sidebarTitlePx ?? 13}" />
            <input id="agy-n-title" type="number" min="5" max="40" step="0.5" value="${prefs.sidebarTitlePx ?? ''}" placeholder="默认" style="width:100%;padding:3px 5px;border:1px solid #d9cfb8;border-radius:6px;background:#fff;color:#344044;font-family:monospace;font-size:12px;text-align:right;" />
            <span style="font-family:monospace;font-size:11px;color:#6f7c80;">px</span>
          </div>
          <div style="display:grid;grid-template-columns:125px 1fr 70px 26px;align-items:center;gap:8px;">
            <span>左侧副标题</span>
            <input id="agy-s-sub" type="range" min="7" max="20" step="0.5" value="${prefs.sidebarSubPx ?? 11}" />
            <input id="agy-n-sub" type="number" min="5" max="36" step="0.5" value="${prefs.sidebarSubPx ?? ''}" placeholder="默认" style="width:100%;padding:3px 5px;border:1px solid #d9cfb8;border-radius:6px;background:#fff;color:#344044;font-family:monospace;font-size:12px;text-align:right;" />
            <span style="font-family:monospace;font-size:11px;color:#6f7c80;">px</span>
          </div>
          <div style="display:grid;grid-template-columns:125px 1fr 70px 26px;align-items:center;gap:8px;">
            <span>左侧列表行距</span>
            <input id="agy-s-pad" type="range" min="0" max="20" step="0.5" value="${prefs.sidebarPadPx ?? 6}" />
            <input id="agy-n-pad" type="number" min="0" max="32" step="0.5" value="${prefs.sidebarPadPx !== null && prefs.sidebarPadPx !== undefined ? prefs.sidebarPadPx : ''}" placeholder="默认" style="width:100%;padding:3px 5px;border:1px solid #d9cfb8;border-radius:6px;background:#fff;color:#344044;font-family:monospace;font-size:12px;text-align:right;" />
            <span style="font-family:monospace;font-size:11px;color:#6f7c80;">px</span>
          </div>
          <div style="display:grid;grid-template-columns:125px 1fr 70px 26px;align-items:center;gap:8px;">
            <span>主聊天字号缩放</span>
            <input id="agy-s-scale" type="range" min="0.50" max="2.00" step="0.05" value="${prefs.appFontScale ?? 1.0}" />
            <input id="agy-n-scale" type="number" min="0.4" max="3.0" step="0.05" value="${prefs.appFontScale ? Number(prefs.appFontScale).toFixed(2) : ''}" placeholder="1.00" style="width:100%;padding:3px 5px;border:1px solid #d9cfb8;border-radius:6px;background:#fff;color:#344044;font-family:monospace;font-size:12px;text-align:right;" />
            <span style="font-family:monospace;font-size:11px;color:#6f7c80;">x</span>
          </div>
          <div style="display:grid;grid-template-columns:125px 1fr 70px 26px;align-items:center;gap:8px;">
            <span>代码块字号</span>
            <input id="agy-s-code" type="range" min="8" max="24" step="0.5" value="${prefs.codeFontPx ?? 13}" />
            <input id="agy-n-code" type="number" min="6" max="40" step="0.5" value="${prefs.codeFontPx ?? ''}" placeholder="默认" style="width:100%;padding:3px 5px;border:1px solid #d9cfb8;border-radius:6px;background:#fff;color:#344044;font-family:monospace;font-size:12px;text-align:right;" />
            <span style="font-family:monospace;font-size:11px;color:#6f7c80;">px</span>
          </div>
          <label style="display:grid;grid-template-columns:125px 1fr;align-items:center;gap:8px;">
            <span>左侧字体风格</span>
            <select id="agy-s-font" style="padding:4px 8px;border-radius:6px;border:1px solid #d9cfb8;background:#fff;color:#344044;">
              <option value="default" ${prefs.sidebarFontStyle === 'default' ? 'selected' : ''}>官方默认字体</option>
              <option value="compact" ${prefs.sidebarFontStyle === 'compact' ? 'selected' : ''}>紧凑中英混排</option>
              <option value="mono" ${prefs.sidebarFontStyle === 'mono' ? 'selected' : ''}>等宽字体 (Monospace)</option>
            </select>
          </label>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-top:16px;padding-top:12px;border-top:1px solid #e5dcc5;">
          <button type="button" id="agy-set-reset" style="border:1px solid #d9cfb8;background:#f3ebd7;color:#344044;border-radius:7px;padding:6px 12px;cursor:pointer;font-weight:600;">恢复官方默认</button>
          <div style="display:flex;gap:8px;">
            <a href="/__agy_timeline/" target="agy_timeline_tab" style="text-decoration:none;border:1px solid #d9cfb8;background:#fff;color:#cb4b16;border-radius:7px;padding:6px 11px;font-weight:600;">会话甘特图</a>
            <button type="button" id="agy-set-done" style="border:none;background:#cb4b16;color:#fff;border-radius:7px;padding:6px 14px;cursor:pointer;font-weight:600;">完成</button>
          </div>
        </div>
      `;

      settingsModalEl.appendChild(card);
      document.body.appendChild(settingsModalEl);

      const cur = readUiPrefs();
      const bindRangeAndNumber = (rangeId, numId, key, { min, max, fallback, fixed = 0 }) => {
        const range = card.querySelector('#' + rangeId);
        const num = card.querySelector('#' + numId);
        const applyVal = (raw, syncRange = true, syncNum = true) => {
          if (raw === '' || raw === null || raw === undefined) {
            cur[key] = null;
            if (syncRange) range.value = String(fallback);
            if (syncNum) num.value = '';
            applyUiPrefs(cur);
            saveUiPrefs(cur);
            return;
          }
          const v = Number(raw);
          if (!Number.isFinite(v)) return;
          const clamped = Math.max(min, Math.min(max, v));
          cur[key] = clamped;
          if (syncRange) range.value = String(Math.max(Number(range.min), Math.min(Number(range.max), clamped)));
          if (syncNum) num.value = fixed ? clamped.toFixed(fixed) : String(clamped);
          applyUiPrefs(cur);
          saveUiPrefs(cur);
        };
        range.addEventListener('input', () => applyVal(range.value, false, true));
        num.addEventListener('input', () => {
          if (num.value === '') { applyVal('', true, false); return; }
          const v = Number(num.value);
          if (Number.isFinite(v) && v >= min && v <= max) {
            applyVal(v, true, false);
          }
        });
        num.addEventListener('change', () => applyVal(num.value, true, true));
      };

      bindRangeAndNumber('agy-s-title', 'agy-n-title', 'sidebarTitlePx', { min: 5, max: 40, fallback: 13 });
      bindRangeAndNumber('agy-s-sub', 'agy-n-sub', 'sidebarSubPx', { min: 5, max: 36, fallback: 11 });
      bindRangeAndNumber('agy-s-pad', 'agy-n-pad', 'sidebarPadPx', { min: 0, max: 32, fallback: 6 });
      bindRangeAndNumber('agy-s-scale', 'agy-n-scale', 'appFontScale', { min: 0.4, max: 3.0, fallback: 1.0, fixed: 2 });
      bindRangeAndNumber('agy-s-code', 'agy-n-code', 'codeFontPx', { min: 6, max: 40, fallback: 13 });

      card.querySelector('#agy-s-font').addEventListener('change', (e) => {
        cur.sidebarFontStyle = e.target.value;
        applyUiPrefs(cur);
        saveUiPrefs(cur);
      });

      card.querySelector('#agy-set-reset').addEventListener('click', () => {
        Object.assign(cur, DEFAULT_UI_PREFS);
        applyUiPrefs(cur);
        saveUiPrefs(cur);
        card.querySelector('#agy-s-title').value = 13;
        card.querySelector('#agy-n-title').value = '';
        card.querySelector('#agy-s-sub').value = 11;
        card.querySelector('#agy-n-sub').value = '';
        card.querySelector('#agy-s-pad').value = 6;
        card.querySelector('#agy-n-pad').value = '';
        card.querySelector('#agy-s-scale').value = 1.0;
        card.querySelector('#agy-n-scale').value = '';
        card.querySelector('#agy-s-code').value = 13;
        card.querySelector('#agy-n-code').value = '';
        card.querySelector('#agy-s-font').value = 'default';
      });

      const close = () => { settingsModalEl.style.display = 'none'; };
      card.querySelector('#agy-set-close').addEventListener('click', close);
      card.querySelector('#agy-set-done').addEventListener('click', close);
      settingsModalEl.addEventListener('click', (e) => {
        if (e.target === settingsModalEl) close();
      });
    }

    function injectSidebarTypography() {
      applyUiPrefs(readUiPrefs());
    }

    function buildFilesUrl(openPath, mode) {
      const cid = getActiveConversationId();
      if (mode === 'session') {
        const q = new URLSearchParams({ tab: 'sessions' });
        if (cid) q.set('cid', cid);
        return `/__agy_files/?${q.toString()}`;
      }
      const target = openPath || lastChatFile;
      const q = new URLSearchParams();
      if (target) {
        q.set('open', target);
        q.set('origin', '来自对话');
      }
      if (cid) q.set('cid', cid);
      const qs = q.toString();
      return qs ? `/__agy_files/?${qs}` : '/__agy_files/';
    }

    function toggleDrawer(forceOpen, openPath, mode) {
      const cid = getActiveConversationId();
      if (!overlayEl) {
        overlayEl = document.createElement('div');
        overlayEl.id = 'agy-files-drawer-overlay';
        overlayEl.style.cssText =
          'position:fixed;inset:0;z-index:2147483000;display:none;background:rgba(0,0,0,0.28);';
        frameEl = document.createElement('iframe');
        frameEl.src = buildFilesUrl(openPath, mode);
        frameEl.style.cssText = 'width:100%;height:100%;border:none;display:block;background:#faf4e5;';
        overlayEl.appendChild(frameEl);
        document.body.appendChild(overlayEl);
      } else if (frameEl && frameEl.contentWindow) {
        if (mode === 'session' && cid) {
          frameEl.contentWindow.postMessage(
            { type: 'agy-files-session', cid },
            window.location.origin
          );
        } else if (openPath) {
          frameEl.contentWindow.postMessage(
            { type: 'agy-files-open', path: openPath, origin: '来自对话' },
            window.location.origin
          );
        }
      }
      isOpen = typeof forceOpen === 'boolean' ? forceOpen : !isOpen;
      overlayEl.style.display = isOpen ? 'block' : 'none';
    }

    window.addEventListener('message', (ev) => {
      if (ev.origin !== window.location.origin || !ev.data) return;
      if (ev.data.type === 'agy-files-close') {
        toggleDrawer(false);
      }
    });

    const DIRECT_DOWNLOAD_EXT_RE = /\.(exe|msi|zip|tar|gz|tgz|bz2|xz|7z|rar|apk|dmg|deb|rpm|whl|iso|bin|mph|img)$/i;

    function triggerDirectDownload(filePath) {
      if (!filePath) return;
      const a = document.createElement('a');
      a.href = `/__agy_files/raw?path=${encodeURIComponent(filePath)}&download=1`;
      a.download = filePath.split('/').pop() || '';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => a.remove(), 1000);
    }

    // Capture clicks on file:// links inside chat without touching React DOM nodes
    document.addEventListener(
      'click',
      (e) => {
        const anchor = e.target && e.target.closest ? e.target.closest('a[href^="file://"]') : null;
        if (!anchor) return;
        const filePath = parseLocalFileHref(anchor.getAttribute('href'));
        if (!filePath) return;
        recordChatFile(filePath);
        if (e.shiftKey) {
          e.preventDefault();
          e.stopPropagation();
          triggerDirectDownload(filePath);
          return;
        }
        if (e.altKey || DIRECT_DOWNLOAD_EXT_RE.test(filePath)) {
          e.preventDefault();
          e.stopPropagation();
          toggleDrawer(true, filePath);
        }
      },
      true
    );

    function injectSidebarToolsStyle() {
      if (document.getElementById('agy-sidebar-tools-style')) return;
      const style = document.createElement('style');
      style.id = 'agy-sidebar-tools-style';
      style.textContent = `
        #agy-sidebar-tools {
          display: flex;
          flex-direction: column;
          gap: 1px;
          margin-top: 2px;
          padding-top: 4px;
          border-top: 1px solid color-mix(in srgb, var(--foreground, currentColor) 10%, transparent);
          width: 100%;
          min-width: 0;
        }
        .agy-sb-row {
          display: flex;
          align-items: center;
          width: 100%;
          min-width: 0;
          gap: 2px;
        }
        .agy-sb-btn {
          display: flex;
          align-items: center;
          flex: 1 1 auto;
          min-width: 0;
          width: 100%;
          gap: 8px;
          padding: 6px 10px;
          border: none;
          border-radius: 8px;
          background: transparent;
          color: var(--foreground, inherit);
          font-family: inherit;
          font-size: 13px;
          font-weight: 400;
          line-height: 1.35;
          text-align: left;
          cursor: pointer;
          user-select: none;
          opacity: 0.88;
          transition: background-color 0.12s ease, opacity 0.12s ease;
        }
        .agy-sb-btn:hover {
          background: color-mix(in srgb, var(--foreground, currentColor) 7%, transparent);
          opacity: 1;
        }
        .agy-sb-btn svg {
          width: 16px;
          height: 16px;
          flex: 0 0 16px;
          opacity: 0.82;
        }
        .agy-sb-btn-label {
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .agy-sb-ext {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          flex: 0 0 26px;
          width: 26px;
          height: 26px;
          border: none;
          border-radius: 7px;
          background: transparent;
          color: var(--foreground, inherit);
          opacity: 0.55;
          cursor: pointer;
          transition: background-color 0.12s ease, opacity 0.12s ease;
        }
        .agy-sb-ext:hover {
          background: color-mix(in srgb, var(--foreground, currentColor) 8%, transparent);
          opacity: 1;
        }
        .agy-sb-ext svg {
          width: 13px;
          height: 13px;
        }
      `;
      (document.head || document.documentElement).appendChild(style);
    }

    function createSidebarItem({ iconSvg, label, title, onClick, extTitle, onExtClick }) {
      const row = document.createElement('div');
      row.className = 'agy-sb-row';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'agy-sb-btn';
      btn.title = title || label;
      btn.innerHTML = `${iconSvg}<span class="agy-sb-btn-label"></span>`;
      btn.querySelector('.agy-sb-btn-label').textContent = label;
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick();
      });
      row.appendChild(btn);

      if (typeof onExtClick === 'function') {
        const ext = document.createElement('button');
        ext.type = 'button';
        ext.className = 'agy-sb-ext';
        ext.title = extTitle || '在新标签页打开';
        ext.innerHTML =
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
          '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>';
        ext.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          onExtClick();
        });
        row.appendChild(ext);
      }
      return row;
    }

    function buildSidebarToolsEl() {
      const wrap = document.createElement('div');
      wrap.id = 'agy-sidebar-tools';

      wrap.appendChild(
        createSidebarItem({
          iconSvg:
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">' +
            '<path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/>' +
            '<path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>',
          label: '本会话成果',
          title: '列出当前 Conversation 产出的 PDF / Markdown 与子代理文件',
          onClick: () => toggleDrawer(true, '', 'session'),
        })
      );

      wrap.appendChild(
        createSidebarItem({
          iconSvg:
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">' +
            '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>',
          label: '文件库',
          title: '同页展开 PDF / Markdown 阅读器（Alt+点击对话文件链接也可直达）',
          onClick: () => toggleDrawer(true),
          extTitle: '在新标签页打开文件库（分屏阅读）',
          onExtClick: () =>
            window.open(buildFilesUrl('', getActiveConversationId() ? 'session' : ''), 'agy_files_tab'),
        })
      );

      wrap.appendChild(
        createSidebarItem({
          iconSvg:
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">' +
            '<path d="M3 3v18h18"/><path d="M7 10h6"/><path d="M10 15h8"/><path d="M13 6h5"/></svg>',
          label: '时间轴',
          title: '打开所有 Antigravity 会话的甘特图时间轴',
          onClick: () => window.open('/__agy_timeline/', 'agy_timeline_tab'),
        })
      );

      wrap.appendChild(
        createSidebarItem({
          iconSvg:
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">' +
            '<polyline points="4 7 4 4 20 4 20 7"/><line x1="9" x2="15" y1="20" y2="20"/><line x1="12" x2="12" y1="4" y2="20"/></svg>',
          label: '界面字体',
          title: '字体大小与界面外观设置',
          onClick: () => openSettingsModal(),
        })
      );

      return wrap;
    }

    let sidebarToolsEl = null;
    let sidebarMountScheduled = false;

    function mountSidebarTools() {
      injectSidebarTypography();
      injectSidebarToolsStyle();
      // Remove legacy floating bottom-right launcher if present
      const legacy = document.getElementById('agy-files-launcher');
      if (legacy) legacy.remove();

      const settingsBtn = document.querySelector('[data-testid="settings-button"]');
      if (!settingsBtn) return;

      // Determine the direct child row inside M7d's footer container (`div.flex.flex-col.gap-px.pt-2.px-2`)
      let anchor = settingsBtn;
      let parent = settingsBtn.parentElement;
      if (
        parent &&
        parent.classList &&
        parent.classList.contains('flex') &&
        !parent.classList.contains('flex-col') &&
        parent.parentElement
      ) {
        anchor = parent;
        parent = parent.parentElement;
      }
      if (!parent) return;

      if (!sidebarToolsEl) {
        sidebarToolsEl = buildSidebarToolsEl();
      }

      if (sidebarToolsEl.parentElement !== parent || anchor.nextSibling !== sidebarToolsEl) {
        parent.insertBefore(sidebarToolsEl, anchor.nextSibling);
      }
    }

    function scheduleMountSidebarTools() {
      if (sidebarMountScheduled) return;
      sidebarMountScheduled = true;
      requestAnimationFrame(() => {
        sidebarMountScheduled = false;
        mountSidebarTools();
      });
    }

    injectSidebarTypography();
    injectSidebarToolsStyle();

    function startSidebarObserver() {
      mountSidebarTools();
      if (typeof MutationObserver !== 'undefined' && document.body) {
        const mo = new MutationObserver(() => {
          const existing = document.getElementById('agy-sidebar-tools');
          const settingsBtn = document.querySelector('[data-testid="settings-button"]');
          if (settingsBtn && !existing) {
            scheduleMountSidebarTools();
          }
        });
        mo.observe(document.body, { childList: true, subtree: true });
      }
      // Gentle periodic check for initial React hydration edge cases
      let retries = 0;
      const bootTimer = setInterval(() => {
        mountSidebarTools();
        retries += 1;
        if (retries > 20) clearInterval(bootTimer);
      }, 500);
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startSidebarObserver, { once: true });
    } else {
      startSidebarObserver();
    }
  }

  setupFilesBridge();
})();
