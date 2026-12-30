import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const APP_URI = 'ui://token-monitor/app.html';
const APP_HTML_PATH = path.resolve(__dirname, '../ui/app.html');
const BRAIN_DIR =
  process.env.AGY_BRAIN_DIR ||
  path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
const SUMMARIES_DB_PATH =
  process.env.AGY_SUMMARIES_DB ||
  path.join(os.homedir(), '.gemini', 'antigravity', 'conversation_summaries.db');
const CONFIG_PATH =
  process.env.AGY_TOKEN_MONITOR_CONFIG ||
  path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'plugin_data',
    'token-monitor',
    'config.json',
  );

// Default weekly quota reset: Saturday 13:00 local time (can be customized in UI)
const DEFAULT_WEEKLY_RESET = {
  dayOfWeek: 6, // 0 = Sun ... 6 = Sat
  hour: 13,
  minute: 0,
};

function normalizeWeeklyReset(raw) {
  const day = Number(raw?.dayOfWeek);
  const hour = Number(raw?.hour);
  const minute = Number(raw?.minute);
  return {
    dayOfWeek:
      Number.isInteger(day) && day >= 0 && day <= 6
        ? day
        : DEFAULT_WEEKLY_RESET.dayOfWeek,
    hour:
      Number.isInteger(hour) && hour >= 0 && hour <= 23
        ? hour
        : DEFAULT_WEEKLY_RESET.hour,
    minute:
      Number.isInteger(minute) && minute >= 0 && minute <= 59
        ? minute
        : DEFAULT_WEEKLY_RESET.minute,
  };
}

function normalizeProjectNames(raw) {
  const out = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (typeof k === 'string' && typeof v === 'string' && v.trim()) {
        out[k.trim()] = v.trim().slice(0, 60);
      }
    }
  }
  return out;
}

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      return {
        weeklyReset: normalizeWeeklyReset(raw?.weeklyReset),
        projectNames: normalizeProjectNames(raw?.projectNames),
      };
    }
  } catch {
    // Fall back to defaults on malformed config
  }
  return {
    weeklyReset: { ...DEFAULT_WEEKLY_RESET },
    projectNames: {},
  };
}

function saveConfig(nextCfg) {
  const current = loadConfig();
  const normalized = {
    weeklyReset:
      nextCfg?.weeklyReset !== undefined
        ? normalizeWeeklyReset(nextCfg.weeklyReset)
        : current.weeklyReset,
    projectNames:
      nextCfg?.projectNames !== undefined
        ? normalizeProjectNames(nextCfg.projectNames)
        : current.projectNames,
  };
  try {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(normalized, null, 2), 'utf8');
  } catch {
    // Ignore write failures in read-only environments
  }
  return normalized;
}

function getWeeklyResetWindow(now, resetCfg) {
  const cfg = normalizeWeeklyReset(resetCfg);
  const candidate = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    cfg.hour,
    cfg.minute,
    0,
    0,
  );
  const diffDays = (now.getDay() - cfg.dayOfWeek + 7) % 7;
  candidate.setDate(candidate.getDate() - diffDays);

  // If the candidate reset time today is still in the future, step back 7 days
  if (candidate.getTime() > now.getTime()) {
    candidate.setDate(candidate.getDate() - 7);
  }

  const start = candidate;
  const end = new Date(start.getTime());
  end.setDate(end.getDate() + 7);

  const startMs = start.getTime();
  const endMs = end.getTime();
  const remainingMs = Math.max(0, endMs - now.getTime());

  return {
    ...cfg,
    start: start.toISOString(),
    end: end.toISOString(),
    startMs,
    endMs,
    remainingMs,
  };
}

// File-level cache keyed by transcript path -> { mtimeMs, size, parsed }
const transcriptCache = new Map();

// Short-lived cache for conversation metadata (title + projectId + workspaceName)
let convMetaCache = {
  fetchedAt: 0,
  byId: new Map(),
  source: 'offline',
};
const CONV_META_TTL_MS = 5_000;

let sqliteModulePromise = null;
async function getSqliteModule() {
  if (!sqliteModulePromise) {
    sqliteModulePromise = import('node:sqlite').catch(() => null);
  }
  return sqliteModulePromise;
}

function extractWorkspaceNameFromUris(rawUris) {
  if (!rawUris) return '';
  let arr = [];
  if (Array.isArray(rawUris)) {
    arr = rawUris;
  } else if (typeof rawUris === 'string') {
    try {
      const parsed = JSON.parse(rawUris);
      if (Array.isArray(parsed)) arr = parsed;
    } catch {
      arr = [rawUris];
    }
  }
  for (const uri of arr) {
    if (typeof uri !== 'string' || !uri.trim()) continue;
    let decoded = uri.trim();
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // keep raw
    }
    decoded = decoded.replace(/^file:\/+/i, '').replace(/[\\/]+$/, '');
    const parts = decoded.split(/[\\/]/).filter(Boolean);
    const last = parts[parts.length - 1] || '';
    if (last && !last.startsWith('.')) return last;
  }
  return '';
}

async function loadMetadataFromSqlite() {
  const byId = new Map();
  if (!fs.existsSync(SUMMARIES_DB_PATH)) return byId;
  const sqlite = await getSqliteModule();
  if (!sqlite?.DatabaseSync) return byId;

  let db = null;
  try {
    db = new sqlite.DatabaseSync(SUMMARIES_DB_PATH, { readOnly: true });
    const rows = db
      .prepare(
        'SELECT conversation_id, title, preview, project_id, workspace_uris FROM conversation_summaries',
      )
      .all();
    for (const r of rows) {
      const id = String(r.conversation_id || '').trim();
      if (!id) continue;
      const title = String(r.title || '').trim() || String(r.preview || '').trim();
      const projectId = String(r.project_id || '').trim() || 'outside-of-project';
      const workspaceName = extractWorkspaceNameFromUris(r.workspace_uris);
      byId.set(id, {
        title,
        projectId,
        workspaceName,
      });
    }
  } catch {
    // Ignore SQLite read errors (e.g. sandboxed test environments)
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
  return byId;
}

async function fetchConversationMetadata() {
  const now = Date.now();
  if (now - convMetaCache.fetchedAt < CONV_META_TTL_MS && convMetaCache.byId.size > 0) {
    return convMetaCache;
  }

  // 1. Primary source: local SQLite conversation_summaries.db (fast, offline, includes workspace_uris)
  const byId = await loadMetadataFromSqlite();
  let source = byId.size > 0 ? 'sqlite' : 'offline';

  // 2. Secondary / supplement source: Antigravity ConversationService API (when env vars exist)
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (addr && csrf) {
    let pageToken = '';
    try {
      let apiCount = 0;
      for (let page = 0; page < 15; page++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2500);
        try {
          const body = { pageSize: 100, includeArchived: true };
          if (pageToken) body.pageToken = pageToken;
          const res = await fetch(
            `http://${addr}/product.v1.ConversationService/ListConversations`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Connect-Protocol-Version': '1',
                'x-antigravity-csrf-token': csrf,
              },
              body: JSON.stringify(body),
              signal: controller.signal,
            },
          );
          if (!res.ok) break;
          const data = await res.json();
          const list = Array.isArray(data.conversations) ? data.conversations : [];
          for (const c of list) {
            if (!c?.id) continue;
            apiCount += 1;
            const prev = byId.get(c.id);
            const rawTitle = (c.annotations?.title || '').trim();
            const rawSummary = (c.state?.summary || '').trim();
            const projectId =
              (c.metadata?.projectId || '').trim() ||
              prev?.projectId ||
              'outside-of-project';
            byId.set(c.id, {
              title: rawTitle || prev?.title || rawSummary || '',
              projectId,
              workspaceName: prev?.workspaceName || '',
            });
          }
          if (!data.nextPageToken) break;
          pageToken = data.nextPageToken;
        } finally {
          clearTimeout(timer);
        }
      }
      if (apiCount > 0) {
        source = source === 'sqlite' ? 'sqlite+api' : 'api';
      }
    } catch {
      // Keep SQLite metadata or previous cache
    }
  }

  if (byId.size > 0) {
    convMetaCache = { fetchedAt: now, byId, source };
  }
  return convMetaCache;
}

const IGNORED_PROJECT_NAMES = new Set([
  'bin',
  'dist',
  'build',
  'src',
  'tmp',
  'temp',
  'logs',
  'cache',
  'node_modules',
  '.git',
]);

function inferProjectNameFromText(text) {
  if (!text || typeof text !== 'string') return '';
  // Look for workspace folder names under common project roots (Windows or POSIX),
  // ignoring Antigravity / system / plugin internal directories.
  const counts = new Map();
  const re =
    /([a-zA-Z]:(?:\\|\/)+[^\r\n"'<>|*?:]{0,120}?(?:\\|\/|\s)(?:projects|workspace|workspaces|repos|code|dev)(?:\\|\/)+)([^\\/\r\n"'<>|*?:]+)/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const prefix = (m[1] || '').toLowerCase();
    if (
      prefix.includes('.gemini') ||
      prefix.includes('appdata') ||
      prefix.includes('program files') ||
      prefix.includes('plugin_data') ||
      prefix.includes('node_modules')
    ) {
      continue;
    }
    let name = (m[2] || '').trim().replace(/[\\`"'）)】\]]+$/g, '');
    try {
      name = decodeURIComponent(name);
    } catch {
      // keep raw
    }
    // Cut off trailing punctuation/prose accidentally captured from markdown or sentences
    name = name.split(/[`'"）)】\]，。；,;!！?？]/)[0].trim();
    if (
      !name ||
      name.startsWith('.') ||
      name.length > 48 ||
      IGNORED_PROJECT_NAMES.has(name.toLowerCase())
    ) {
      continue;
    }
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  let best = '';
  let bestCount = 0;
  for (const [name, cnt] of counts.entries()) {
    if (cnt > bestCount) {
      best = name;
      bestCount = cnt;
    }
  }
  return best;
}

function extractTitle(rawContent) {
  if (!rawContent || typeof rawContent !== 'string') return '未命名会话';
  let text = rawContent
    .replace(/<USER_REQUEST>/g, '')
    .replace(/<\/USER_REQUEST>/g, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .trim();
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, '').trim())
    .filter(Boolean);
  const first = lines[0] || '未命名会话';
  return first.length > 42 ? first.slice(0, 42) + '…' : first;
}

function parseTranscript(conversationId, filePath, stat) {
  const cached = transcriptCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.parsed;
  }

  let title = '';
  const calls = [];
  const modelsSet = new Set();
  let lastTimestamp = stat.mtime.toISOString();

  let content = '';
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }

  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (obj.created_at) {
      lastTimestamp = obj.created_at;
    }

    if (!title && obj.type === 'USER_INPUT' && obj.content) {
      title = extractTitle(obj.content);
    }

    if (
      typeof obj.input_tokens === 'number' ||
      typeof obj.output_tokens === 'number' ||
      typeof obj.cache_read_tokens === 'number'
    ) {
      const uncachedInput = Number(obj.input_tokens || 0);
      const cacheRead = Number(obj.cache_read_tokens || 0);
      const output = Number(obj.output_tokens || 0);
      const totalInput = uncachedInput + cacheRead;
      const totalTokens = totalInput + output;
      const cacheHitRate = totalInput > 0 ? (cacheRead / totalInput) * 100 : 0;
      const model = obj.model || 'unknown';
      modelsSet.add(model);

      calls.push({
        step: obj.step_index ?? calls.length,
        createdAt: obj.created_at || lastTimestamp,
        model,
        uncachedInput,
        cacheRead,
        totalInput,
        output,
        totalTokens,
        cacheHitRate: Math.round(cacheHitRate * 10) / 10,
      });
    }
  }

  let sumUncached = 0;
  let sumCacheRead = 0;
  let sumOutput = 0;
  for (const c of calls) {
    sumUncached += c.uncachedInput;
    sumCacheRead += c.cacheRead;
    sumOutput += c.output;
  }
  const sumTotalInput = sumUncached + sumCacheRead;
  const sumTotalTokens = sumTotalInput + sumOutput;
  const avgCacheHitRate =
    sumTotalInput > 0 ? (sumCacheRead / sumTotalInput) * 100 : 0;

  const latestCall = calls.length > 0 ? calls[calls.length - 1] : null;
  const inferredProject = inferProjectNameFromText(content.slice(0, 120_000));

  const parsed = {
    id: conversationId,
    fallbackTitle: title || `会话 ${conversationId.slice(0, 8)}`,
    inferredProject,
    updatedAt: lastTimestamp,
    mtimeMs: stat.mtimeMs,
    models: Array.from(modelsSet),
    summary: {
      callCount: calls.length,
      uncachedInput: sumUncached,
      cacheRead: sumCacheRead,
      totalInput: sumTotalInput,
      output: sumOutput,
      totalTokens: sumTotalTokens,
      cacheHitRate: Math.round(avgCacheHitRate * 10) / 10,
      latestContext: latestCall ? latestCall.totalInput : 0,
    },
    latestCall,
    calls,
  };

  transcriptCache.set(filePath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    parsed,
  });

  return parsed;
}

function addCallToSummary(summary, call) {
  summary.callCount += 1;
  summary.uncachedInput += call.uncachedInput;
  summary.cacheRead += call.cacheRead;
  summary.totalInput += call.totalInput;
  summary.output += call.output;
  summary.totalTokens += call.totalTokens;
}

function finalizeSummary(summary) {
  summary.cacheHitRate =
    summary.totalInput > 0
      ? Math.round((summary.cacheRead / summary.totalInput) * 1000) / 10
      : 0;
  return summary;
}

async function collectStats(requestedConversationId, requestedProjectId) {
  const config = loadConfig();
  const metaResult = await fetchConversationMetadata();
  const now = new Date();
  const todayStart = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const weeklyWindow = getWeeklyResetWindow(now, config.weeklyReset);

  const rawConversations = [];
  if (fs.existsSync(BRAIN_DIR)) {
    let entries = [];
    try {
      entries = fs.readdirSync(BRAIN_DIR, { withFileTypes: true });
    } catch {
      entries = [];
    }

    const candidates = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const logPath = path.join(
        BRAIN_DIR,
        ent.name,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      try {
        const st = fs.statSync(logPath);
        if (st.isFile() && st.size > 0) {
          candidates.push({ id: ent.name, logPath, stat: st });
        }
      } catch {
        // Ignore directories without transcript.jsonl
      }
    }

    candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    // Include all conversations active in the current weekly reset cycle,
    // plus at least the latest 80 conversations for project & global history view.
    const selected = [];
    for (let i = 0; i < candidates.length; i++) {
      const item = candidates[i];
      if (i < 80 || item.stat.mtimeMs >= weeklyWindow.startMs) {
        selected.push(item);
      } else {
        break;
      }
    }

    for (const item of selected) {
      const parsed = parseTranscript(item.id, item.logPath, item.stat);
      if (parsed && parsed.summary.callCount > 0) {
        rawConversations.push(parsed);
      }
    }
  }

  rawConversations.sort((a, b) => b.mtimeMs - a.mtimeMs);

  // Vote workspace / inferred project folder names per projectId
  const projectNameVotes = new Map();
  const conversations = rawConversations.map((c) => {
    const meta = metaResult.byId.get(c.id);
    const projectId =
      meta?.projectId ||
      (c.inferredProject ? `local:${c.inferredProject}` : 'outside-of-project');
    const title = (meta?.title || c.fallbackTitle || `会话 ${c.id.slice(0, 8)}`).trim();
    const candidateName = meta?.workspaceName || c.inferredProject || '';
    if (candidateName && projectId !== 'outside-of-project') {
      if (!projectNameVotes.has(projectId)) projectNameVotes.set(projectId, new Map());
      const m = projectNameVotes.get(projectId);
      // Give workspace_uris from SQLite higher weight than regex inference
      const weight = meta?.workspaceName ? 5 : 1;
      m.set(candidateName, (m.get(candidateName) || 0) + weight);
    }
    return {
      ...c,
      title: title.length > 48 ? title.slice(0, 48) + '…' : title,
      projectId,
    };
  });

  function resolveProjectName(projectId) {
    if (config.projectNames[projectId]) return config.projectNames[projectId];
    if (projectId === 'outside-of-project') return '未关联项目';
    if (projectId.startsWith('local:')) return projectId.slice(6);
    const votes = projectNameVotes.get(projectId);
    if (votes && votes.size > 0) {
      let best = '';
      let bestCount = 0;
      for (const [name, cnt] of votes.entries()) {
        if (cnt > bestCount) {
          best = name;
          bestCount = cnt;
        }
      }
      if (best) return best;
    }
    return `项目 ${projectId.slice(0, 8)}`;
  }

  const createEmptySummary = () => ({
    conversationCount: 0,
    callCount: 0,
    uncachedInput: 0,
    cacheRead: 0,
    totalInput: 0,
    output: 0,
    totalTokens: 0,
    cacheHitRate: 0,
  });

  const globalSummary = createEmptySummary();
  const todaySummary = createEmptySummary();
  const weekSummary = createEmptySummary();
  const projectMap = new Map();

  const ensureProject = (pid) => {
    if (!projectMap.has(pid)) {
      projectMap.set(pid, {
        id: pid,
        name: resolveProjectName(pid),
        todaySummary: createEmptySummary(),
        weekSummary: createEmptySummary(),
        globalSummary: createEmptySummary(),
        updatedAt: '',
        mtimeMs: 0,
      });
    }
    return projectMap.get(pid);
  };

  for (const conv of conversations) {
    const proj = ensureProject(conv.projectId);
    conv.projectName = proj.name;
    if (conv.mtimeMs > proj.mtimeMs) {
      proj.mtimeMs = conv.mtimeMs;
      proj.updatedAt = conv.updatedAt;
    }

    globalSummary.conversationCount += 1;
    globalSummary.callCount += conv.summary.callCount;
    globalSummary.uncachedInput += conv.summary.uncachedInput;
    globalSummary.cacheRead += conv.summary.cacheRead;
    globalSummary.totalInput += conv.summary.totalInput;
    globalSummary.output += conv.summary.output;
    globalSummary.totalTokens += conv.summary.totalTokens;

    proj.globalSummary.conversationCount += 1;
    proj.globalSummary.callCount += conv.summary.callCount;
    proj.globalSummary.uncachedInput += conv.summary.uncachedInput;
    proj.globalSummary.cacheRead += conv.summary.cacheRead;
    proj.globalSummary.totalInput += conv.summary.totalInput;
    proj.globalSummary.output += conv.summary.output;
    proj.globalSummary.totalTokens += conv.summary.totalTokens;

    let hasTodayCall = false;
    let hasWeekCall = false;
    for (const call of conv.calls) {
      const ts = Date.parse(call.createdAt);
      if (Number.isNaN(ts)) continue;

      if (ts >= todayStart) {
        hasTodayCall = true;
        addCallToSummary(todaySummary, call);
        addCallToSummary(proj.todaySummary, call);
      }

      if (ts >= weeklyWindow.startMs && ts < weeklyWindow.endMs) {
        hasWeekCall = true;
        addCallToSummary(weekSummary, call);
        addCallToSummary(proj.weekSummary, call);
      }
    }
    if (hasTodayCall) {
      todaySummary.conversationCount += 1;
      proj.todaySummary.conversationCount += 1;
    }
    if (hasWeekCall) {
      weekSummary.conversationCount += 1;
      proj.weekSummary.conversationCount += 1;
    }
  }

  finalizeSummary(globalSummary);
  finalizeSummary(todaySummary);
  finalizeSummary(weekSummary);

  const projects = Array.from(projectMap.values())
    .map((p) => {
      finalizeSummary(p.todaySummary);
      finalizeSummary(p.weekSummary);
      finalizeSummary(p.globalSummary);
      return {
        id: p.id,
        name: p.name,
        updatedAt: p.updatedAt,
        todaySummary: p.todaySummary,
        weekSummary: p.weekSummary,
        globalSummary: p.globalSummary,
      };
    })
    .sort(
      (a, b) =>
        b.weekSummary.totalTokens - a.weekSummary.totalTokens ||
        b.globalSummary.totalTokens - a.globalSummary.totalTokens,
    );

  const activeProjectId =
    requestedProjectId && projectMap.has(requestedProjectId)
      ? requestedProjectId
      : null;

  const filteredConvs = activeProjectId
    ? conversations.filter((c) => c.projectId === activeProjectId)
    : conversations;

  let active =
    (requestedConversationId &&
      filteredConvs.find((c) => c.id === requestedConversationId)) ||
    filteredConvs[0] ||
    conversations[0] ||
    null;

  const conversationList = filteredConvs.slice(0, 50).map((c) => ({
    id: c.id,
    title: c.title,
    projectId: c.projectId,
    projectName: c.projectName,
    updatedAt: c.updatedAt,
    callCount: c.summary.callCount,
    totalTokens: c.summary.totalTokens,
    cacheHitRate: c.summary.cacheHitRate,
    latestContext: c.summary.latestContext,
  }));

  const activeData = active
    ? {
        id: active.id,
        title: active.title,
        projectId: active.projectId,
        projectName: active.projectName,
        updatedAt: active.updatedAt,
        models: active.models,
        summary: active.summary,
        latestCall: active.latestCall,
        // Cap per-turn list to latest 150 calls to stay well below 1 MiB
        calls: active.calls.slice(-150),
      }
    : null;

  return {
    generatedAt: now.toISOString(),
    brainDir: BRAIN_DIR,
    metadataSource: metaResult.source,
    selectedProjectId: activeProjectId,
    globalSummary,
    todaySummary,
    weekSummary,
    weeklyCycle: {
      dayOfWeek: weeklyWindow.dayOfWeek,
      hour: weeklyWindow.hour,
      minute: weeklyWindow.minute,
      start: weeklyWindow.start,
      end: weeklyWindow.end,
      remainingMs: weeklyWindow.remainingMs,
    },
    projects,
    conversations: conversationList,
    activeConversation: activeData,
  };
}

function formatNum(n) {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + 'M';
  if (n >= 1_000) return (n / 1_000).toFixed(1) + 'K';
  return String(n);
}

function formatRemaining(ms) {
  const totalMin = Math.max(0, Math.floor(ms / 60000));
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}天${hours}小时`;
  if (hours > 0) return `${hours}小时${mins}分`;
  return `${mins}分`;
}

function buildTextSummary(stats) {
  const a = stats.activeConversation;
  if (!a) {
    return '尚未扫描到包含 Token 记录的 Antigravity 本地会话日志。';
  }
  const latest = a.latestCall;
  const w = stats.weekSummary;
  const rem = stats.weeklyCycle ? formatRemaining(stats.weeklyCycle.remainingMs) : '--';
  const topProjs = (stats.projects || [])
    .filter((p) => p.weekSummary.totalTokens > 0)
    .slice(0, 3)
    .map((p) => `${p.name} ${formatNum(p.weekSummary.totalTokens)}`)
    .join(' / ');
  return [
    `当前会话「${a.title}」[${a.projectName}] (${a.summary.callCount} 次调用):`,
    `- 最近单次: 输入 ${formatNum(latest.totalInput)} (缓存命中 ${formatNum(latest.cacheRead)} / 新增 ${formatNum(latest.uncachedInput)}, 命中率 ${latest.cacheHitRate}%), 输出 ${formatNum(latest.output)}`,
    `- 会话累计: 总输入 ${formatNum(a.summary.totalInput)} (缓存命中 ${formatNum(a.summary.cacheRead)}, 命中率 ${a.summary.cacheHitRate}%), 总输出 ${formatNum(a.summary.output)}`,
    `- 本周期累计 (${w.conversationCount} 个会话 / ${w.callCount} 次调用, 距重置约 ${rem}): 总 Token ${formatNum(w.totalTokens)}, 缓存命中率 ${w.cacheHitRate}%`,
    `- 今日累计 (${stats.todaySummary.conversationCount} 个会话 / ${stats.todaySummary.callCount} 次调用): 总 Token ${formatNum(stats.todaySummary.totalTokens)}, 缓存命中率 ${stats.todaySummary.cacheHitRate}%`,
    topProjs ? `- 本周期项目 Top: ${topProjs}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

const TOOLS = [
  {
    name: 'open_token_monitor',
    title: 'Token 监控',
    description:
      '打开 Antigravity Token 用量与缓存命中率监控面板，展示单次调用、当前会话、今日、本周重置周期及按项目统计。',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: '可选，指定要查看的会话 ID，默认显示最近活跃会话',
        },
        projectId: {
          type: 'string',
          description: '可选，按项目 ID 筛选统计与会话列表',
        },
      },
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Token 监控' },
          { type: 'global', title: 'Token 监控' },
        ],
      },
    },
  },
  {
    name: 'get_token_stats',
    title: 'Get Token Stats',
    description: 'App-only tool to refresh live token usage and cache hit rate.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: 'Optional conversation ID to inspect',
        },
        projectId: {
          type: 'string',
          description: 'Optional project ID filter',
        },
      },
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'set_weekly_reset',
    title: 'Set Weekly Reset Schedule',
    description:
      'App-only tool to update the weekly quota reset day and time and refresh stats.',
    inputSchema: {
      type: 'object',
      properties: {
        dayOfWeek: {
          type: 'integer',
          minimum: 0,
          maximum: 6,
          description: 'Reset day of week (0=Sunday .. 6=Saturday)',
        },
        hour: {
          type: 'integer',
          minimum: 0,
          maximum: 23,
          description: 'Reset hour in local time (0-23)',
        },
        minute: {
          type: 'integer',
          minimum: 0,
          maximum: 59,
          description: 'Reset minute in local time (0-59)',
        },
        conversationId: {
          type: 'string',
          description: 'Optional conversation ID to keep selected',
        },
        projectId: {
          type: 'string',
          description: 'Optional project ID filter to keep selected',
        },
      },
      required: ['dayOfWeek', 'hour', 'minute'],
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'rename_project',
    title: 'Rename Project Display Label',
    description:
      'App-only tool to set a custom display name for a projectId in Token Monitor.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description: 'Target project ID',
        },
        name: {
          type: 'string',
          description: 'New display name (empty to clear custom name)',
        },
        conversationId: {
          type: 'string',
          description: 'Optional conversation ID to keep selected',
        },
        selectedProjectId: {
          type: 'string',
          description: 'Optional active project filter to keep selected',
        },
      },
      required: ['projectId', 'name'],
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
];

const RESOURCES = [
  {
    uri: APP_URI,
    name: 'Token Monitor UI',
    description: 'Interactive Antigravity Token & Cache Hit Rate Monitor',
    mimeType: 'text/html;profile=mcp-app',
    _meta: {
      ui: { prefersBorder: false },
    },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handleRequest(req) {
  const { id, method, params } = req;

  // Notifications have no id
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      const protocolVersion = params?.protocolVersion || '2025-03-26';
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { listChanged: false },
          },
          serverInfo: {
            name: 'token-monitor',
            version: '1.1.0',
          },
        },
      });
      return;
    }

    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const args = params?.arguments || {};
      if (toolName === 'open_token_monitor' || toolName === 'get_token_stats') {
        const stats = await collectStats(args.conversationId, args.projectId);
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: buildTextSummary(stats) }],
            structuredContent: stats,
          },
        });
        return;
      }
      if (toolName === 'set_weekly_reset') {
        saveConfig({
          weeklyReset: {
            dayOfWeek: args.dayOfWeek,
            hour: args.hour,
            minute: args.minute,
          },
        });
        const stats = await collectStats(args.conversationId, args.projectId);
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: buildTextSummary(stats) }],
            structuredContent: stats,
          },
        });
        return;
      }
      if (toolName === 'rename_project') {
        const cfg = loadConfig();
        const nextNames = { ...cfg.projectNames };
        const pid = String(args.projectId || '').trim();
        const newName = String(args.name || '').trim();
        if (pid) {
          if (newName) nextNames[pid] = newName.slice(0, 60);
          else delete nextNames[pid];
          saveConfig({ projectNames: nextNames });
        }
        const stats = await collectStats(args.conversationId, args.selectedProjectId);
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: buildTextSummary(stats) }],
            structuredContent: stats,
          },
        });
        return;
      }
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      });
      return;
    }

    if (method === 'resources/list') {
      send({ jsonrpc: '2.0', id, result: { resources: RESOURCES } });
      return;
    }

    if (method === 'resources/read') {
      const uri = params?.uri;
      if (uri === APP_URI) {
        const html = fs.readFileSync(APP_HTML_PATH, 'utf8');
        send({
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri: APP_URI,
                mimeType: 'text/html;profile=mcp-app',
                text: html,
                _meta: { ui: { prefersBorder: false } },
              },
            ],
          },
        });
        return;
      }
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32002, message: `Resource not found: ${uri}` },
      });
      return;
    }

    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const req = JSON.parse(trimmed);
    handleRequest(req);
  } catch {
    // Ignore malformed lines
  }
});
