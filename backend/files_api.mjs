import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
};

const BINARY_EXTS = new Set([
  '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp',
  '.zip', '.tar', '.gz', '.tgz', '.xz', '.bz2', '.7z', '.rar', '.epub', '.mobi',
  '.azw3', '.docx', '.xlsx', '.pptx', '.mph', '.exe', '.msi', '.apk', '.dmg',
  '.deb', '.rpm', '.iso', '.img', '.so', '.bin', '.o', '.a', '.pyc', '.whl',
  '.db', '.db-wal', '.db-shm', '.sqlite', '.mp4', '.mp3', '.wav', '.ogg',
  '.woff', '.woff2', '.ttf', '.otf',
]);

const SKIP_SEARCH_DIRS = new Set([
  'node_modules', '.git', '__pycache__', '.venv', 'venv', '.cache',
  '.local', 'dist', 'build', '.next',
]);

const SENSITIVE_NAME_PATTERNS = [
  /^\.ssh$/i,
  /^\.gnupg$/i,
  /^\.aws$/i,
  /^\.kube$/i,
  /^\.netrc$/i,
  /^\.git-credentials$/i,
  /^config\.env(\..+)?$/i,
  /^\.env(\..+)?$/i,
  /secret/i,
  /credential/i,
  /^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/i,
  /\.(pem|key|p12|pfx)$/i,
];

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function sendText(res, statusCode, text) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

function readJsonBody(req, maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf-8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function isSensitiveSegment(name) {
  return SENSITIVE_NAME_PATTERNS.some((re) => re.test(name));
}

function isInsideRoot(targetPath, rootPath) {
  const rel = path.relative(rootPath, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function createFilesApiHandler({
  homeDir,
  defaultWorkspace,
  frontendDir,
  historyPath,
}) {
  const resolvedHome = fs.realpathSync(homeDir);
  const resolvedDefault = fs.existsSync(defaultWorkspace)
    ? fs.realpathSync(defaultWorkspace)
    : resolvedHome;
  const vendorDir = path.join(frontendDir, 'vendor');

  function getQuickRoots() {
    const candidates = [
      { label: 'for_antigravity', path: resolvedDefault },
      { label: 'antigravity2027', path: path.join(resolvedHome, 'antigravity2027') },
      { label: 'project2026', path: path.join(resolvedHome, 'project2026') },
      { label: 'HOME (~)', path: resolvedHome },
    ];
    const seen = new Set();
    const out = [];
    for (const c of candidates) {
      try {
        if (!fs.existsSync(c.path)) continue;
        const rp = fs.realpathSync(c.path);
        if (!seen.has(rp) && isInsideRoot(rp, resolvedHome)) {
          seen.add(rp);
          out.push({ label: c.label, path: rp });
        }
      } catch {
        // ignore inaccessible root
      }
    }
    return out;
  }

  async function resolveSafePath(rawInput) {
    const raw = (rawInput || '').trim() || resolvedDefault;
    const expanded = raw.startsWith('~/')
      ? path.join(resolvedHome, raw.slice(2))
      : raw === '~'
        ? resolvedHome
        : raw;
    const abs = path.resolve(expanded);
    const real = await fsp.realpath(abs);
    if (!isInsideRoot(real, resolvedHome)) {
      const err = new Error('Access outside home directory is forbidden');
      err.status = 403;
      throw err;
    }
    const rel = path.relative(resolvedHome, real);
    if (rel) {
      for (const seg of rel.split(path.sep)) {
        if (isSensitiveSegment(seg)) {
          const err = new Error('Access to sensitive path is blocked');
          err.status = 403;
          throw err;
        }
      }
    }
    return real;
  }

  function readHistoryStore() {
    try {
      if (fs.existsSync(historyPath)) {
        const parsed = JSON.parse(fs.readFileSync(historyPath, 'utf-8'));
        if (Array.isArray(parsed.items)) return parsed.items;
      }
    } catch {
      // ignore corrupted history file
    }
    return [];
  }

  function writeHistoryStore(items) {
    const dir = path.dirname(historyPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const trimmed = items.slice(0, 120);
    const tmp = `${historyPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ schema_version: 1, items: trimmed }, null, 2) + '\n',
      { encoding: 'utf-8', mode: 0o600 }
    );
    fs.renameSync(tmp, historyPath);
    return trimmed;
  }

  function extractMdTitle(text, fallbackName) {
    const lines = text.split('\n', 25);
    for (const ln of lines) {
      const m = ln.match(/^#\s+(.+?)\s*$/);
      if (m) return m[1].trim().slice(0, 140);
    }
    return fallbackName;
  }

  async function handleTree(urlObj, res) {
    const dirParam = urlObj.searchParams.get('dir') || resolvedDefault;
    const showHidden = urlObj.searchParams.get('showHidden') === '1';
    const safeDir = await resolveSafePath(dirParam);
    const stat = await fsp.stat(safeDir);
    if (!stat.isDirectory()) {
      return sendJson(res, 400, { error: 'Not a directory' });
    }

    const dirents = await fsp.readdir(safeDir, { withFileTypes: true });
    const dirs = [];
    const files = [];

    for (const d of dirents) {
      if (isSensitiveSegment(d.name)) continue;
      const isHidden = d.name.startsWith('.') || d.name === '_work' || d.name === '__pycache__' || d.name === 'node_modules';
      if (!showHidden && isHidden) continue;

      const fullPath = path.join(safeDir, d.name);
      let isDir = d.isDirectory();
      let isFile = d.isFile();
      let size = 0;
      let mtimeMs = 0;

      try {
        const st = await fsp.stat(fullPath);
        isDir = st.isDirectory();
        isFile = st.isFile();
        size = st.size;
        mtimeMs = st.mtimeMs;
      } catch {
        continue;
      }

      if (isDir) {
        dirs.push({
          name: d.name,
          path: fullPath,
          type: 'dir',
          hidden: isHidden,
          mtimeMs,
        });
      } else if (isFile) {
        const ext = path.extname(d.name).toLowerCase().replace(/^\./, '');
        files.push({
          name: d.name,
          path: fullPath,
          type: 'file',
          ext: ext || 'txt',
          size,
          mtimeMs,
          hidden: isHidden,
        });
      }
    }

    dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
    files.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));

    return sendJson(res, 200, {
      dir: safeDir,
      parent: safeDir === resolvedHome ? null : path.dirname(safeDir),
      entries: [...dirs, ...files],
    });
  }

  async function handleReadText(urlObj, res) {
    const fileParam = urlObj.searchParams.get('path');
    if (!fileParam) return sendJson(res, 400, { error: 'Missing path parameter' });
    const safeFile = await resolveSafePath(fileParam);
    const st = await fsp.stat(safeFile);
    if (!st.isFile()) return sendJson(res, 400, { error: 'Not a regular file' });

    const ext = path.extname(safeFile).toLowerCase();
    if (ext === '.pdf') {
      return sendJson(res, 200, {
        path: safeFile,
        name: path.basename(safeFile),
        ext: 'pdf',
        kind: 'pdf',
        size: st.size,
        mtimeMs: st.mtimeMs,
        title: path.basename(safeFile),
      });
    }
    if (['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp'].includes(ext)) {
      return sendJson(res, 200, {
        path: safeFile,
        name: path.basename(safeFile),
        ext: ext.slice(1),
        kind: 'image',
        size: st.size,
        mtimeMs: st.mtimeMs,
        title: path.basename(safeFile),
      });
    }

    const MAX_TEXT_BYTES = 4 * 1024 * 1024;
    if (BINARY_EXTS.has(ext) || st.size > MAX_TEXT_BYTES) {
      return sendJson(res, 200, {
        path: safeFile,
        name: path.basename(safeFile),
        ext: ext.replace(/^\./, '') || 'bin',
        kind: 'binary',
        tooLarge: st.size > MAX_TEXT_BYTES,
        isBinaryExt: BINARY_EXTS.has(ext),
        previewLimitBytes: MAX_TEXT_BYTES,
        size: st.size,
        mtimeMs: st.mtimeMs,
        title: path.basename(safeFile),
      });
    }

    const buf = await fsp.readFile(safeFile);
    // Quick binary check on sample bytes
    const sampleLen = Math.min(buf.length, 4096);
    for (let i = 0; i < sampleLen; i++) {
      if (buf[i] === 0) {
        return sendJson(res, 200, {
          path: safeFile,
          name: path.basename(safeFile),
          ext: ext.replace(/^\./, '') || 'bin',
          kind: 'binary',
          size: st.size,
          mtimeMs: st.mtimeMs,
          title: path.basename(safeFile),
        });
      }
    }

    const content = buf.toString('utf-8');
    const isMd = ext === '.md' || ext === '.markdown';
    const title = isMd ? extractMdTitle(content, path.basename(safeFile)) : path.basename(safeFile);
    return sendJson(res, 200, {
      path: safeFile,
      name: path.basename(safeFile),
      ext: ext.replace(/^\./, '') || 'txt',
      kind: isMd ? 'md' : 'code',
      size: st.size,
      mtimeMs: st.mtimeMs,
      title,
      content,
    });
  }

  async function handleRaw(req, res, urlObj) {
    const fileParam = urlObj.searchParams.get('path');
    if (!fileParam) return sendText(res, 400, 'Missing path');
    const safeFile = await resolveSafePath(fileParam);
    const st = await fsp.stat(safeFile);
    if (!st.isFile()) return sendText(res, 400, 'Not a file');

    if (typeof req.setTimeout === 'function') req.setTimeout(0);
    if (typeof res.setTimeout === 'function') res.setTimeout(0);

    const ext = path.extname(safeFile).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const forceDownload = urlObj.searchParams.get('download') === '1';
    const encodedName = encodeURIComponent(path.basename(safeFile));
    const disposition = forceDownload
      ? `attachment; filename*=UTF-8''${encodedName}`
      : `inline; filename*=UTF-8''${encodedName}`;

    const streamFile = (streamOpts) => {
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(safeFile, streamOpts);
      const cleanup = () => {
        if (!stream.destroyed) stream.destroy();
      };
      res.on('close', cleanup);
      stream.on('error', (err) => {
        res.off('close', cleanup);
        if (!res.headersSent) {
          sendText(res, 500, `Stream error: ${err.message}`);
        } else {
          res.destroy(err);
        }
      });
      stream.pipe(res);
    };

    const total = st.size;
    const rangeHeader = req.headers.range;

    if (rangeHeader && /^bytes=\d*-\d*$/i.test(rangeHeader)) {
      const m = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
      const start = m[1] ? Number(m[1]) : 0;
      const end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1;
      if (start >= total || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        'Content-Type': contentType,
        'Content-Disposition': disposition,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
      });
      streamFile({ start, end });
      return;
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Disposition': disposition,
      'Accept-Ranges': 'bytes',
      'Content-Length': total,
    });
    streamFile(undefined);
  }

  async function handleSearch(urlObj, res) {
    const rootParam = urlObj.searchParams.get('root') || resolvedDefault;
    const query = (urlObj.searchParams.get('q') || '').trim();
    const showHidden = urlObj.searchParams.get('showHidden') === '1';
    if (!query || query.length < 1) {
      return sendJson(res, 200, { nameHits: [], contentHits: [], truncated: false });
    }

    const safeRoot = await resolveSafePath(rootParam);
    const qLower = query.toLowerCase();
    const nameHits = [];
    const contentHits = [];

    const MAX_FILES = 3500;
    const MAX_DEPTH = 8;
    const MAX_NAME_HITS = 30;
    const MAX_CONTENT_HITS = 40;
    const MAX_FILE_READ = 1024 * 1024;
    let scanned = 0;
    let truncated = false;

    async function walk(dir, depth) {
      if (depth > MAX_DEPTH || scanned >= MAX_FILES) {
        truncated = true;
        return;
      }
      let dirents;
      try {
        dirents = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const d of dirents) {
        if (scanned >= MAX_FILES) {
          truncated = true;
          return;
        }
        if (isSensitiveSegment(d.name)) continue;
        if (SKIP_SEARCH_DIRS.has(d.name)) continue;
        const isHidden = d.name.startsWith('.') || d.name === '_work';
        if (!showHidden && isHidden) continue;

        const full = path.join(dir, d.name);
        if (d.isDirectory()) {
          await walk(full, depth + 1);
          continue;
        }
        if (!d.isFile()) continue;

        scanned++;
        const rel = path.relative(safeRoot, full);
        if (
          nameHits.length < MAX_NAME_HITS &&
          (d.name.toLowerCase().includes(qLower) || rel.toLowerCase().includes(qLower))
        ) {
          nameHits.push({
            path: full,
            rel,
            name: d.name,
            ext: path.extname(d.name).toLowerCase().replace(/^\./, '') || 'txt',
          });
        }

        if (contentHits.length >= MAX_CONTENT_HITS) continue;
        const ext = path.extname(d.name).toLowerCase();
        if (BINARY_EXTS.has(ext)) continue;

        try {
          const st = await fsp.stat(full);
          if (st.size > MAX_FILE_READ) continue;
          const text = await fsp.readFile(full, 'utf-8');
          if (!text.toLowerCase().includes(qLower)) continue;
          const lines = text.split('\n');
          let hitsInFile = 0;
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].toLowerCase().includes(qLower)) {
              contentHits.push({
                path: full,
                rel,
                name: d.name,
                line: i + 1,
                snippet: lines[i].trim().slice(0, 140),
              });
              hitsInFile++;
              if (contentHits.length >= MAX_CONTENT_HITS || hitsInFile >= 3) break;
            }
          }
        } catch {
          // skip unreadable file
        }
      }
    }

    await walk(safeRoot, 0);
    return sendJson(res, 200, { nameHits, contentHits, truncated, scanned });
  }

  async function handleHistory(req, res) {
    if (req.method === 'GET') {
      return sendJson(res, 200, { items: readHistoryStore() });
    }
    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      const action = body.action || 'record';
      let items = readHistoryStore();

      if (action === 'record') {
        const safeFile = await resolveSafePath(body.path);
        const now = Date.now();
        const title = String(body.title || path.basename(safeFile)).slice(0, 140);
        const origin = String(body.origin || '目录打开').slice(0, 32);
        const ext = path.extname(safeFile).toLowerCase().replace(/^\./, '') || 'txt';
        const idx = items.findIndex((x) => x.path === safeFile);
        if (idx >= 0) {
          const existing = items[idx];
          existing.title = title;
          existing.ext = ext;
          existing.lastReadAt = now;
          if (body.origin) existing.origin = origin;
          items.splice(idx, 1);
          items.unshift(existing);
        } else {
          items.unshift({
            path: safeFile,
            title,
            ext,
            origin,
            pinned: false,
            checked: true,
            lastReadAt: now,
          });
        }
        items = writeHistoryStore(items);
        return sendJson(res, 200, { ok: true, items });
      }

      if (action === 'patch') {
        const targetPath = path.resolve(String(body.path || ''));
        const item = items.find((x) => x.path === targetPath);
        if (item) {
          if (typeof body.pinned === 'boolean') item.pinned = body.pinned;
          if (typeof body.checked === 'boolean') item.checked = body.checked;
          items = writeHistoryStore(items);
        }
        return sendJson(res, 200, { ok: true, items });
      }

      if (action === 'remove') {
        const targetPath = path.resolve(String(body.path || ''));
        items = writeHistoryStore(items.filter((x) => x.path !== targetPath));
        return sendJson(res, 200, { ok: true, items });
      }

      if (action === 'clear') {
        items = writeHistoryStore(items.filter((x) => x.pinned));
        return sendJson(res, 200, { ok: true, items });
      }

      return sendJson(res, 400, { error: 'Unknown action' });
    }
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  // ---------- Conversation Outputs Extraction ----------
  const GEMINI_ROOT = path.join(resolvedHome, '.gemini');
  const BRAIN_DIRS = [
    path.join(GEMINI_ROOT, 'antigravity', 'brain'),
    path.join(GEMINI_ROOT, 'antigravity-cli', 'brain'),
    path.join(GEMINI_ROOT, 'antigravity-ide', 'brain'),
  ];
  const ANNOTATION_DIRS = [
    path.join(GEMINI_ROOT, 'antigravity', 'annotations'),
    path.join(GEMINI_ROOT, 'antigravity-cli', 'annotations'),
    path.join(GEMINI_ROOT, 'antigravity-ide', 'annotations'),
  ];

  function readAnnotationMeta(cid) {
    for (const dir of ANNOTATION_DIRS) {
      const fp = path.join(dir, `${cid}.pbtxt`);
      try {
        if (!fs.existsSync(fp)) continue;
        const raw = fs.readFileSync(fp, 'utf-8');
        const st = fs.statSync(fp);
        const titleMatch = raw.match(/title:\s*"((?:[^"\\]|\\.)*)"/);
        const secMatch = raw.match(/seconds:\s*(\d+)/);
        let title = '';
        if (titleMatch && titleMatch[1]) {
          try { title = JSON.parse(`"${titleMatch[1]}"`); } catch { title = titleMatch[1]; }
        }
        const updatedAt = secMatch && secMatch[1] ? Number(secMatch[1]) * 1000 : st.mtimeMs;
        return { title, updatedAt };
      } catch {
        // ignore
      }
    }
    return { title: '', updatedAt: 0 };
  }

  function findBrainDir(cid) {
    if (!cid || !/^[a-z0-9-]+$/i.test(cid)) return null;
    for (const d of BRAIN_DIRS) {
      const p = path.join(d, cid);
      if (fs.existsSync(p)) return p;
    }
    return null;
  }

  function cleanUserPromptTitle(raw) {
    let text = String(raw || '')
      .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
      .trim();
    const m = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
    const body = (m ? m[1] : text).replace(/\s+/g, ' ').trim();
    return body.slice(0, 72);
  }

  function readTranscriptHead(transcriptPath) {
    let fd = null;
    try {
      fd = fs.openSync(transcriptPath, 'r');
      const buf = Buffer.alloc(16384);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const lines = buf.subarray(0, n).toString('utf-8').split(/\r?\n/);
      let isSubagent = false;
      let promptTitle = '';
      for (let i = 0; i < lines.length; i++) {
        const ln = lines[i].trim();
        if (!ln.startsWith('{')) continue;
        try {
          const obj = JSON.parse(ln);
          const t = String(obj.type || '').toUpperCase();
          if (i === 0 && t === 'SYSTEM_MESSAGE') {
            isSubagent = true;
            break;
          }
          if (t.includes('USER_INPUT')) {
            const cleaned = cleanUserPromptTitle(obj.content);
            if (cleaned) {
              promptTitle = cleaned;
              break;
            }
          }
        } catch {
          // ignore partial trailing line
        }
      }
      return { isSubagent, promptTitle };
    } catch {
      return { isSubagent: false, promptTitle: '' };
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }

  async function handleSessions(_urlObj, res) {
    const sessionsMap = new Map();
    for (const bdir of BRAIN_DIRS) {
      if (!fs.existsSync(bdir)) continue;
      let dirents = [];
      try {
        dirents = await fsp.readdir(bdir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const d of dirents) {
        if (!d.isDirectory() || !/^[a-z0-9-]+$/i.test(d.name)) continue;
        const cid = d.name;
        if (sessionsMap.has(cid)) continue;

        const tp = path.join(bdir, cid, '.system_generated', 'logs', 'transcript.jsonl');
        if (!fs.existsSync(tp)) continue;
        let st;
        try { st = await fsp.stat(tp); } catch { continue; }

        const head = readTranscriptHead(tp);
        if (head.isSubagent) continue;

        const ann = readAnnotationMeta(cid);
        const title = ann.title || head.promptTitle || cid;
        const updatedAt = Math.max(st.mtimeMs, ann.updatedAt || 0);
        sessionsMap.set(cid, {
          id: cid,
          title,
          updatedAt,
        });
      }
    }

    const sessions = [...sessionsMap.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 80);
    return sendJson(res, 200, { sessions });
  }

  function extractFileRefsFromText(text) {
    const out = [];
    const re = /file:\/\/\/([^\s\)\]#"<>`'，。；：、]+)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      try {
        let p = decodeURIComponent(m[1]).replace(/\\/g, '/');
        if (!p.startsWith('/')) p = '/' + p;
        p = p.replace(/[.,;:!?]+$/, '');
        out.push(p);
      } catch {
        // ignore invalid URI
      }
    }
    return out;
  }

  async function collectTranscriptOutputs(transcriptPath, categoryLabel, addCandidate, subagentIds) {
    let raw = '';
    try {
      raw = await fsp.readFile(transcriptPath, 'utf-8');
    } catch {
      return;
    }
    const lines = raw.split(/\r?\n/);
    for (const ln of lines) {
      if (!ln.trim().startsWith('{')) continue;
      let obj;
      try { obj = JSON.parse(ln); } catch { continue; }
      const t = String(obj.type || '').toUpperCase();
      const c = String(obj.content || '');

      if (t === 'PLANNER_RESPONSE') {
        for (const p of extractFileRefsFromText(c)) {
          await addCandidate(p, categoryLabel, true);
        }
      } else if (t === 'SYSTEM_MESSAGE') {
        const sm = c.match(/sender=([a-z0-9-]{36})/i);
        if (sm && subagentIds) subagentIds.add(sm[1]);
        for (const p of extractFileRefsFromText(c)) {
          await addCandidate(p, '子代理', false);
        }
      } else if (t === 'GENERIC') {
        const em = c.match(/Made \d+ replacement(?:s)? in (\/[^\s\n]+)/);
        if (em) await addCandidate(em[1], '编辑', false);
      }
    }
  }

  async function handleSessionDetail(urlObj, res) {
    const cid = (urlObj.searchParams.get('id') || '').trim();
    const brainPath = findBrainDir(cid);
    if (!brainPath) {
      return sendJson(res, 404, { error: 'Conversation not found' });
    }

    const tp = path.join(brainPath, '.system_generated', 'logs', 'transcript.jsonl');
    const ann = readAnnotationMeta(cid);
    const head = readTranscriptHead(tp);
    const title = ann.title || head.promptTitle || cid;

    const fileMap = new Map();
    const folderSet = new Set();

    async function addCandidate(rawPath, category, isCurated) {
      if (!rawPath || rawPath.includes('/.system_generated/')) return;
      let safe;
      try {
        safe = await resolveSafePath(rawPath);
      } catch {
        return;
      }
      let st;
      try {
        st = await fsp.stat(safe);
      } catch {
        return;
      }
      if (st.isDirectory()) {
        folderSet.add(safe);
        return;
      }
      if (!st.isFile()) return;

      const existing = fileMap.get(safe);
      if (existing) {
        if (isCurated && !existing.curated) {
          existing.curated = true;
          existing.category = '精选';
        }
        return;
      }

      const ext = path.extname(safe).toLowerCase().replace(/^\./, '') || 'txt';
      let docTitle = path.basename(safe);
      if ((ext === 'md' || ext === 'markdown') && st.size <= 512 * 1024) {
        try {
          const txt = await fsp.readFile(safe, 'utf-8');
          docTitle = extractMdTitle(txt, docTitle);
        } catch {}
      }

      fileMap.set(safe, {
        path: safe,
        name: path.basename(safe),
        ext,
        title: docTitle,
        category: isCurated ? '精选' : category,
        curated: Boolean(isCurated),
        size: st.size,
        mtimeMs: st.mtimeMs,
      });
    }

    // 1. Official brain artifacts (*.md directly inside brain/<cid>/)
    try {
      const topEntries = await fsp.readdir(brainPath, { withFileTypes: true });
      for (const d of topEntries) {
        if (d.isFile() && /\.(md|markdown)$/i.test(d.name)) {
          await addCandidate(path.join(brainPath, d.name), 'Artifact', true);
        }
      }
    } catch {}

    // 2. Main transcript + referenced subagents
    const subagentIds = new Set();
    await collectTranscriptOutputs(tp, '精选', addCandidate, subagentIds);
    for (const subId of subagentIds) {
      const subBrain = findBrainDir(subId);
      if (subBrain) {
        const subTp = path.join(subBrain, '.system_generated', 'logs', 'transcript.jsonl');
        await collectTranscriptOutputs(subTp, '子代理', addCandidate, null);
      }
    }

    // Sort: curated first, then markdown/docs before code/logs, keeping recent/useful order
    const outputs = [...fileMap.values()].sort((a, b) => {
      if (a.curated !== b.curated) return Number(b.curated) - Number(a.curated);
      const aMd = a.ext === 'md' || a.ext === 'markdown';
      const bMd = b.ext === 'md' || b.ext === 'markdown';
      if (aMd !== bMd) return Number(bMd) - Number(aMd);
      return b.mtimeMs - a.mtimeMs;
    });

    return sendJson(res, 200, {
      id: cid,
      title,
      folders: [...folderSet],
      outputs,
    });
  }

  async function handleTimelineData(_urlObj, res) {
    const GAP_MS = 45 * 60 * 1000; // 45 min idle gap splits a conversation into active bursts
    const seenIds = new Set();
    const sessions = [];

    for (const bdir of BRAIN_DIRS) {
      if (!fs.existsSync(bdir)) continue;
      let dirents = [];
      try {
        dirents = await fsp.readdir(bdir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const d of dirents) {
        if (!d.isDirectory() || !/^[a-z0-9-]+$/i.test(d.name)) continue;
        const cid = d.name;
        if (seenIds.has(cid)) continue;

        const tp = path.join(bdir, cid, '.system_generated', 'logs', 'transcript.jsonl');
        if (!fs.existsSync(tp)) continue;

        const head = readTranscriptHead(tp);
        if (head.isSubagent) continue;
        seenIds.add(cid);

        let raw = '';
        try {
          raw = await fsp.readFile(tp, 'utf-8');
        } catch {
          continue;
        }

        const times = [];
        let steps = 0;
        let userTurns = 0;
        let snippet = '';
        const subagentIds = new Set();
        const curatedFiles = new Set();

        for (const ln of raw.split(/\r?\n/)) {
          if (!ln.trim().startsWith('{')) continue;
          let obj;
          try { obj = JSON.parse(ln); } catch { continue; }
          steps++;

          if (obj.created_at) {
            const ms = Date.parse(obj.created_at);
            if (!Number.isNaN(ms)) times.push(ms);
          }

          const t = String(obj.type || '').toUpperCase();
          const c = String(obj.content || '');
          if (t === 'USER_INPUT') {
            userTurns++;
            if (!snippet) snippet = cleanUserPromptTitle(c);
          } else if (t === 'SYSTEM_MESSAGE') {
            const sm = c.match(/sender=([a-z0-9-]{36})/i);
            if (sm) subagentIds.add(sm[1]);
          } else if (t === 'PLANNER_RESPONSE') {
            for (const fp of extractFileRefsFromText(c)) {
              if (!fp.includes('/.system_generated/')) curatedFiles.add(fp);
            }
          }
        }

        if (!times.length) continue;
        times.sort((a, b) => a - b);

        const start = times[0];
        const end = times[times.length - 1];
        const segments = [];
        let segStart = times[0];
        let prev = times[0];
        let activeMs = 0;

        for (let i = 1; i < times.length; i++) {
          const cur = times[i];
          if (cur - prev <= GAP_MS) {
            activeMs += cur - prev;
          } else {
            segments.push([segStart, prev]);
            segStart = cur;
          }
          prev = cur;
        }
        segments.push([segStart, prev]);

        // Also count official brain/*.md artifacts
        try {
          const top = await fsp.readdir(path.join(bdir, cid), { withFileTypes: true });
          for (const f of top) {
            if (f.isFile() && /\.(md|markdown)$/i.test(f.name)) {
              curatedFiles.add(path.join(bdir, cid, f.name));
            }
          }
        } catch {}

        const ann = readAnnotationMeta(cid);
        const title = ann.title || head.promptTitle || snippet || cid;

        sessions.push({
          id: cid,
          title,
          snippet: snippet || title,
          start,
          end,
          activeMs,
          segments,
          steps,
          userTurns,
          subagentCount: subagentIds.size,
          curatedCount: curatedFiles.size,
        });
      }
    }

    sessions.sort((a, b) => a.start - b.start);
    return sendJson(res, 200, {
      generatedAt: Date.now(),
      gapMinutes: 45,
      sessions,
    });
  }

  return async function handleFilesRequest(req, res) {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    if (
      pathname !== '/__agy_files' &&
      !pathname.startsWith('/__agy_files/') &&
      pathname !== '/__agy_timeline' &&
      !pathname.startsWith('/__agy_timeline/')
    ) {
      return false;
    }

    try {
      // 0. Session Gantt Timeline (/__agy_timeline/*)
      if (pathname === '/__agy_timeline' || pathname === '/__agy_timeline/') {
        const html = await fsp.readFile(path.join(frontendDir, 'timeline.html'), 'utf-8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html, 'utf-8');
        return true;
      }
      if (pathname === '/__agy_timeline/api/data') {
        await handleTimelineData(urlObj, res);
        return true;
      }

      // 1. Entry HTML
      if (pathname === '/__agy_files' || pathname === '/__agy_files/') {
        const html = await fsp.readFile(path.join(frontendDir, 'files.html'), 'utf-8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html, 'utf-8');
        return true;
      }

      // 2. Local vendor static assets (marked, katex, mermaid, woff2 fonts)
      if (pathname.startsWith('/__agy_files/vendor/')) {
        const rel = pathname.slice('/__agy_files/vendor/'.length);
        const resolved = path.resolve(vendorDir, rel);
        if (!isInsideRoot(resolved, vendorDir)) {
          sendText(res, 403, 'Forbidden');
          return true;
        }
        const st = await fsp.stat(resolved);
        if (!st.isFile()) {
          sendText(res, 404, 'Not found');
          return true;
        }
        const ext = path.extname(resolved).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          'Cache-Control': 'public, max-age=86400',
          'Content-Length': st.size,
        });
        fs.createReadStream(resolved).pipe(res);
        return true;
      }

      // 3. API endpoints
      if (pathname === '/__agy_files/api/roots') {
        sendJson(res, 200, {
          homeDir: resolvedHome,
          defaultRoot: resolvedDefault,
          roots: getQuickRoots(),
        });
        return true;
      }
      if (pathname === '/__agy_files/api/tree') {
        await handleTree(urlObj, res);
        return true;
      }
      if (pathname === '/__agy_files/api/read') {
        await handleReadText(urlObj, res);
        return true;
      }
      if (pathname === '/__agy_files/raw') {
        await handleRaw(req, res, urlObj);
        return true;
      }
      if (pathname === '/__agy_files/api/search') {
        await handleSearch(urlObj, res);
        return true;
      }
      if (pathname === '/__agy_files/api/history') {
        await handleHistory(req, res);
        return true;
      }
      if (pathname === '/__agy_files/api/sessions') {
        await handleSessions(urlObj, res);
        return true;
      }
      if (pathname === '/__agy_files/api/session') {
        await handleSessionDetail(urlObj, res);
        return true;
      }

      sendText(res, 404, 'Not found');
      return true;
    } catch (err) {
      const status = err.status || (err.code === 'ENOENT' ? 404 : 500);
      sendJson(res, status, { error: err.message || 'Internal error' });
      return true;
    }
  };
}
