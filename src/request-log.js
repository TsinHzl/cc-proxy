// 使用日志（原「最近请求」）：本地持久化转发请求元数据（不含请求/响应体），
// 头部摘要在写入时脱敏。SQLite 优先（默认最多 500000 条），node:sqlite
// 不可用或打开失败时回退 JSON 文件（最多 200 条）；超限淘汰最旧记录。
// 纯观测数据：任何读写失败静默，绝不阻塞代理转发或设置页。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { normalizeBaseUrl } from './base-url-match.js';

export const USAGE_LOG_MAX_ENTRIES = 500000;
export const USAGE_LOG_JSON_FALLBACK_MAX_ENTRIES = 200;
const FLUSH_DEBOUNCE_MS = 500;

// 脱敏目标头（小写匹配）：任务描述指定的认证/会话类头。
const REDACT_KEYS = new Set([
    'authorization',
    'x-api-key',
    'anthropic-api-key',
    'cookie',
    'proxy-authorization',
    'set-cookie'
]);

// 响应头摘要仅记录脱敏后的认证类头值集合（避免记录全部响应头）。
const RESPONSE_SUMMARY_KEYS = ['content-type', 'request-id', 'anthropic-version'];

export function defaultUsageLogPath(envDir) {
    return path.join(envDir || path.join(os.homedir(), '.cc-proxy'), 'usage-logs.db');
}

// 模块内二次校验键名（防御 REDACT_KEYS 被误改/调用方绕过）：仅匹配
// 上述明文键集合，不做模式匹配，杜绝把非敏感头误脱敏。
function isSensitiveKey(lowerKey) {
    return REDACT_KEYS.has(lowerKey);
}

// 单头脱敏：值 >4 位保留 '***'+末 4 位；≤4 位（含空串/缺失）全 '***'，
// 不保留任何原文片段。
export function redactHeaderValue(value) {
    if (typeof value !== 'string' || value.length <= 4) return '***';
    return `***${value.slice(-4)}`;
}

// 头对象脱敏（write-time）：遍历键名，敏感键 → redactHeaderValue，
// 非敏感键原样保留。键名统一小写匹配（HTTP 头大小写不敏感）。
export function redactHeaders(headers) {
    const out = {};
    if (!headers || typeof headers !== 'object') return out;
    for (const [key, value] of Object.entries(headers)) {
        const lowerKey = String(key).toLowerCase();
        if (isSensitiveKey(lowerKey)) {
            out[lowerKey] = redactHeaderValue(Array.isArray(value) ? value.join(', ') : value);
        } else if (RESPONSE_SUMMARY_KEYS.includes(lowerKey)) {
            out[lowerKey] = typeof value === 'string' ? value : String(value);
        }
        // 其余键不记录（最小化元数据）。
    }
    return out;
}

function normalizeEntry(input, time) {
    const data = input && typeof input === 'object' ? input : {};
    const rawBaseUrl = typeof data.baseUrl === 'string' ? data.baseUrl.trim() : '';
    return {
        time,
        upstream: typeof data.upstreamId === 'string' && data.upstreamId ? data.upstreamId : null,
        baseUrl: rawBaseUrl ? (normalizeBaseUrl(rawBaseUrl) ?? rawBaseUrl) : null,
        model: typeof data.model === 'string' && data.model ? data.model : null,
        statusCode: Number.isInteger(data.statusCode) ? data.statusCode : null,
        ttftMs: Number.isFinite(data.ttftMs) && data.ttftMs >= 0 ? data.ttftMs : null,
        thinkingRewritten: data.thinkingRewritten === true,
        failedOver: data.failedOver === true,
        requestHeaders: redactHeaders(data.requestHeaders),
        responseHeaders: redactHeaders(data.responseHeaders)
    };
}

function normalizeFilterBaseUrl(baseUrl) {
    const raw = typeof baseUrl === 'string' ? baseUrl.trim() : '';
    return raw ? (normalizeBaseUrl(raw) ?? raw) : '';
}

function emptyReader(mode, maxEntries) {
    return {
        mode,
        maxEntries,
        record() {},
        flushNow() {},
        query: () => ({ entries: [], total: 0 }),
        listBaseUrls: () => [],
        close() {}
    };
}

const SQLITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS usage_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    time TEXT NOT NULL,
    upstream TEXT,
    base_url TEXT,
    model TEXT,
    status_code INTEGER,
    ttft_ms REAL,
    thinking_rewritten INTEGER NOT NULL DEFAULT 0,
    failed_over INTEGER NOT NULL DEFAULT 0,
    request_headers TEXT NOT NULL,
    response_headers TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_logs_base_url_id ON usage_logs(base_url, id DESC);
`;

function openSqliteDb(DatabaseSync, file, readOnly) {
    if (readOnly) {
        if (!fs.existsSync(file)) return null;
        const db = new DatabaseSync(file, { readOnly: true });
        try {
            db.exec('PRAGMA busy_timeout = 5000');
            const table = db.prepare(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'usage_logs'"
            ).get();
            if (!table) {
                try { db.close(); } catch { /* 忽略 */ }
                return null;
            }
            return db;
        } catch (err) {
            // 损坏/被锁的库：先关闭已打开的连接再抛出，避免每次查询泄漏 fd。
            try { db.close(); } catch { /* 忽略 */ }
            throw err;
        }
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // 与 ~/.cc-proxy 其它文件一致：新建库收紧为 0600（-wal / -shm 继承主库权限）。
    if (!fs.existsSync(file)) {
        fs.closeSync(fs.openSync(file, 'a', 0o600));
    }
    try { fs.chmodSync(file, 0o600); } catch { /* 忽略 */ }
    const db = new DatabaseSync(file);
    try {
        db.exec('PRAGMA busy_timeout = 5000');
        db.exec('PRAGMA journal_mode = WAL');
        // record() 在请求完成热路径同步提交：NORMAL 已足够安全且免去每次 COMMIT 的 fsync。
        db.exec('PRAGMA synchronous = NORMAL');
        db.exec(SQLITE_SCHEMA);
        return db;
    } catch (err) {
        try { db.close(); } catch { /* 忽略 */ }
        throw err;
    }
}

function decodeRow(row) {
    const parseHeaders = (raw) => {
        try {
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch {
            return {};
        }
    };
    return {
        time: row.time,
        upstream: row.upstream,
        baseUrl: row.baseUrl,
        model: row.model,
        statusCode: row.statusCode,
        ttftMs: row.ttftMs,
        thinkingRewritten: row.thinkingRewritten === 1,
        failedOver: row.failedOver === 1,
        requestHeaders: parseHeaders(row.requestHeaders),
        responseHeaders: parseHeaders(row.responseHeaders)
    };
}

function createSqliteStore({ DatabaseSync, file, now, maxEntries, readOnly }) {
    // 只读查询且库尚未创建：这是尚无日志的正常初始状态，保持 SQLite
    // 模式与 50 万条上限，不回退成 JSON 配置，也不创建文件。
    if (readOnly && !fs.existsSync(file)) {
        return emptyReader('sqlite', maxEntries);
    }
    let db;
    try {
        db = openSqliteDb(DatabaseSync, file, readOnly);
    } catch {
        db = null;
    }
    if (!db) return null;
    let insert = null;
    let trim = null;
    try {
        if (!readOnly) {
            insert = db.prepare(
                'INSERT INTO usage_logs (time, upstream, base_url, model, status_code, '
                + 'ttft_ms, thinking_rewritten, failed_over, request_headers, response_headers) '
                + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
            );
            trim = db.prepare('DELETE FROM usage_logs WHERE id <= ?');
        }
    } catch (err) {
        // 表结构与当前版本不一致等：关闭连接再回退 JSON，避免句柄泄漏。
        try { db.close(); } catch { /* 忽略 */ }
        throw err;
    }
    const record = (input) => {
        const entry = normalizeEntry(input, now().toISOString());
        try {
            db.exec('BEGIN');
            const info = insert.run(
                entry.time, entry.upstream, entry.baseUrl, entry.model,
                entry.statusCode, entry.ttftMs, entry.thinkingRewritten ? 1 : 0,
                entry.failedOver ? 1 : 0, JSON.stringify(entry.requestHeaders),
                JSON.stringify(entry.responseHeaders)
            );
            const id = Number(info.lastInsertRowid);
            if (Number.isFinite(id) && id > maxEntries) trim.run(id - maxEntries);
            db.exec('COMMIT');
        } catch {
            try { db.exec('ROLLBACK'); } catch { /* 事务已回滚 */ }
        }
    };
    const query = ({ baseUrl = '', page = 1, pageSize = 50 } = {}) => {
        try {
            const filter = normalizeFilterBaseUrl(baseUrl);
            const where = filter ? ' WHERE base_url = ?' : '';
            const params = filter ? [filter] : [];
            const totalRow = db.prepare('SELECT COUNT(*) AS total FROM usage_logs' + where).get(...params);
            const rows = db.prepare(
                'SELECT time, upstream, base_url AS baseUrl, model, status_code AS statusCode, '
                + 'ttft_ms AS ttftMs, thinking_rewritten AS thinkingRewritten, '
                + 'failed_over AS failedOver, request_headers AS requestHeaders, '
                + 'response_headers AS responseHeaders FROM usage_logs' + where
                + ' ORDER BY id DESC LIMIT ? OFFSET ?'
            ).all(...params, pageSize, (page - 1) * pageSize);
            return { entries: rows.map(decodeRow), total: Number(totalRow?.total ?? 0) };
        } catch {
            return { entries: [], total: 0 };
        }
    };
    const listBaseUrls = () => {
        try {
            return db.prepare(
                "SELECT DISTINCT base_url AS baseUrl FROM usage_logs "
                + "WHERE base_url IS NOT NULL AND base_url <> '' ORDER BY base_url"
            ).all().map((row) => row.baseUrl);
        } catch {
            return [];
        }
    };
    return {
        mode: 'sqlite',
        maxEntries,
        record: readOnly ? () => {} : record,
        flushNow() {},
        query,
        listBaseUrls,
        close() {
            try { db.close(); } catch { /* 忽略 */ }
        }
    };
}

function createJsonStore({ file, now, maxEntries, debounceMs, readOnly }) {
    let entries = [];
    try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (raw && typeof raw === 'object' && Array.isArray(raw.entries)) {
            entries = raw.entries
                .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
                .slice(-maxEntries);
        }
    } catch {
        // 缺失或损坏：从空列表开始。
    }
    let flushTimer = null;
    const writeSnapshot = () => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tempFile = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`);
        fs.writeFileSync(tempFile, JSON.stringify({ updatedAt: now().toISOString(), entries }, null, 2) + '\n',
            { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        try {
            fs.renameSync(tempFile, file);
        } catch (renameErr) {
            try { fs.unlinkSync(tempFile); } catch { /* 忽略 */ }
            throw renameErr;
        }
    };
    const flushNow = () => {
        if (flushTimer) {
            clearTimeout(flushTimer);
            flushTimer = null;
        }
        if (readOnly) return;
        try { writeSnapshot(); } catch { /* 落盘失败不阻塞代理流量 */ }
    };
    const scheduleFlush = () => {
        if (flushTimer) return;
        flushTimer = setTimeout(() => {
            flushTimer = null;
            flushNow();
        }, debounceMs);
        flushTimer.unref?.();
    };
    const record = (input) => {
        if (readOnly) return;
        entries.push(normalizeEntry(input, now().toISOString()));
        if (entries.length > maxEntries) entries.splice(0, entries.length - maxEntries);
        scheduleFlush();
    };
    const query = ({ baseUrl = '', page = 1, pageSize = 50 } = {}) => {
        const filter = normalizeFilterBaseUrl(baseUrl);
        const matched = filter ? entries.filter((entry) => entry.baseUrl === filter) : entries;
        const total = matched.length;
        const start = (page - 1) * pageSize;
        return {
            entries: matched.slice().reverse().slice(start, start + pageSize),
            total
        };
    };
    const listBaseUrls = () => Array.from(new Set(
        entries
            .map((entry) => (entry && typeof entry === 'object' ? entry.baseUrl : null))
            .filter((value) => typeof value === 'string' && value)
    )).sort();
    return {
        mode: 'json',
        maxEntries,
        record,
        flushNow,
        query,
        listBaseUrls,
        close() {
            if (flushTimer) {
                clearTimeout(flushTimer);
                flushTimer = null;
                // 防抖窗口内尚未落盘的记录在关闭前写出，避免单独 close() 丢日志。
                if (!readOnly) {
                    try { writeSnapshot(); } catch { /* 落盘失败不阻塞代理流量 */ }
                }
            }
        }
    };
}

let cachedSqlite;
async function detectSqlite() {
    if (cachedSqlite !== undefined) return cachedSqlite;
    try {
        const mod = await import('node:sqlite');
        cachedSqlite = mod && typeof mod.DatabaseSync === 'function' ? mod : null;
    } catch {
        cachedSqlite = null;
    }
    return cachedSqlite;
}

export async function createUsageLogStore({
    file = defaultUsageLogPath(),
    now = () => new Date(),
    sqliteModule,
    readOnly = false,
    maxEntries = USAGE_LOG_MAX_ENTRIES,
    jsonMaxEntries = USAGE_LOG_JSON_FALLBACK_MAX_ENTRIES,
    debounceMs = FLUSH_DEBOUNCE_MS
} = {}) {
    let mod = sqliteModule;
    if (mod === undefined) mod = await detectSqlite();
    const jsonFile = file.endsWith('.json') ? file : file.replace(/\.db$/i, '') + '.json';
    if (mod && typeof mod.DatabaseSync === 'function') {
        try {
            const store = createSqliteStore({
                DatabaseSync: mod.DatabaseSync,
                file,
                now,
                maxEntries,
                readOnly
            });
            if (store) return store;
        } catch {
            // SQLite 初始化失败：回退 JSON 文件。
        }
    }
    return createJsonStore({
        file: jsonFile,
        now,
        maxEntries: jsonMaxEntries,
        debounceMs,
        readOnly
    });
}
