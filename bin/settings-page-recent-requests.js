// 使用日志表脚本片段：由 settings-page.js 拼接进唯一内联 <script>，与主脚本
// 共享同一 IIFE 闭包（headers / show / document / fetch 等）。
// 约束：本文件为模板字符串字面量，内部禁止使用反引号模板串（用 '+' 拼接）。
export const USAGE_LOGS_SCRIPT = `
    // 使用日志表：读 /api/usage-logs 本地持久化数据，支持 Base URL 精确筛选与分页。
    let usageLogsBaseUrl = '';
    let usageLogsPage = 1;
    let usageLogsPageSize = 50;
    let usageLogsRequestId = 0;
    let usageLogsTotal = 0;
    let usageLogsControls = null;

    function formatRequestTime(iso) {
        // 快照 time 为 ISO 字符串：只显示 月-日 时:分:秒，解析失败原样返回。
        const d = typeof iso === 'string' ? new Date(iso) : null;
        if (!d || Number.isNaN(d.getTime())) return String(iso ?? '');
        const pad = (n) => String(n).padStart(2, '0');
        return pad(d.getMonth() + 1) + '-' + pad(d.getDate())
            + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
    }

    function formatRequestStatus(statusCode) {
        if (!Number.isInteger(statusCode)) return '失败';
        return String(statusCode);
    }

    // 单行表格：时间 · 状态 · 上游 · Base URL · 模型 · TTFT · 💭/切换标记；全部
    // textContent 渲染防注入（与上游状态表同口径）。
    function renderRecentRequestRow(table, entry) {
        const row = document.createElement('tr');
        const cells = [
            formatRequestTime(entry?.time),
            formatRequestStatus(entry?.statusCode),
            String(entry?.upstream ?? ''),
            String(entry?.baseUrl ?? ''),
            String(entry?.model ?? ''),
            formatMs(entry?.ttftMs)
        ];
        const flags = [];
        if (entry?.thinkingRewritten) flags.push('💭');
        if (entry?.failedOver) flags.push('⇄');
        cells.push(flags.join(' '));
        for (const cell of cells) {
            const td = document.createElement('td');
            td.textContent = cell;
            row.appendChild(td);
        }
        // 点击展开/收起脱敏头摘要详情行。
        row.addEventListener('click', () => {
            const next = row.nextSibling;
            if (next && next.classList && next.classList.contains('request-detail')) {
                next.remove();
                return;
            }
            const detail = document.createElement('tr');
            detail.className = 'request-detail';
            const td = document.createElement('td');
            td.colSpan = cells.length;
            td.textContent = '请求头 ' + JSON.stringify(entry?.requestHeaders ?? {})
                + ' · 响应头 ' + JSON.stringify(entry?.responseHeaders ?? {});
            detail.appendChild(td);
            row.after(detail);
        });
        table.appendChild(row);
    }

    function renderRecentRequests(data) {
        const board = document.getElementById('recentRequestsBoard');
        board.textContent = '';
        const entries = Array.isArray(data?.entries) ? data.entries : [];
        if (entries.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'usage-empty';
            empty.textContent = '暂无使用日志数据';
            board.appendChild(empty);
            return;
        }
        const table = document.createElement('table');
        table.className = 'usage-table';
        const head = document.createElement('tr');
        for (const label of ['时间', '状态', '上游', 'Base URL', '模型', 'TTFT', '标记']) {
            const th = document.createElement('th');
            th.textContent = label;
            head.appendChild(th);
        }
        table.appendChild(head);
        // 最新在前（后端按 id 倒序返回分页数据）。
        for (const entry of entries) {
            if (entry && typeof entry === 'object') renderRecentRequestRow(table, entry);
        }
        board.appendChild(table);
    }

    // 控件只创建一次并绑定事件，后续加载只更新 option / disabled / 文案：
    // 避免每次重建移除焦点元素，键盘用户筛选或翻页后焦点不再丢回 body。
    function ensureUsageLogsControls(filterRow) {
        if (usageLogsControls) return usageLogsControls;
        const select = document.createElement('select');
        select.id = 'usageLogsBaseUrl';
        select.setAttribute('aria-label', '按 Base URL 筛选');
        select.addEventListener('change', () => {
            usageLogsBaseUrl = select.value;
            usageLogsPage = 1;
            loadUsageLogs();
        });
        filterRow.appendChild(select);
        const summary = document.createElement('span');
        summary.className = 'usage-summary';
        filterRow.appendChild(summary);
        const prev = document.createElement('button');
        prev.type = 'button';
        prev.className = 'usage-export-btn';
        prev.textContent = '上一页';
        prev.addEventListener('click', () => {
            if (usageLogsPage <= 1) return;
            loadUsageLogs(usageLogsPage - 1);
        });
        filterRow.appendChild(prev);
        const next = document.createElement('button');
        next.type = 'button';
        next.className = 'usage-export-btn';
        next.textContent = '下一页';
        next.addEventListener('click', () => {
            if (usageLogsPage * usageLogsPageSize >= usageLogsTotal) return;
            loadUsageLogs(usageLogsPage + 1);
        });
        filterRow.appendChild(next);
        const badge = document.createElement('span');
        badge.className = 'usage-storage';
        filterRow.appendChild(badge);
        usageLogsControls = { select, summary, prev, next, badge };
        return usageLogsControls;
    }

    function renderUsageLogsFilters(data) {
        const filterRow = document.getElementById('usageLogsFilters');
        if (!filterRow) return;
        const { select, summary, prev, next, badge } = ensureUsageLogsControls(filterRow);
        const options = Array.isArray(data?.baseUrls) ? data.baseUrls : [];
        // 已选 Base URL 被上限淘汰后不再存在于候选列表：回落为全部，避免下拉显示
        // 「全部 Base URL」却仍带着旧筛选、页面无数据且无法解除。
        if (usageLogsBaseUrl && !options.includes(usageLogsBaseUrl)) usageLogsBaseUrl = '';
        select.textContent = '';
        const all = document.createElement('option');
        all.value = '';
        all.textContent = '全部 Base URL';
        select.appendChild(all);
        for (const value of options) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = value;
            select.appendChild(option);
        }
        select.value = usageLogsBaseUrl;
        usageLogsTotal = Number.isInteger(data?.total) ? data.total : 0;
        summary.textContent = '共 ' + usageLogsTotal + ' 条 · 第 ' + usageLogsPage + ' 页';
        prev.disabled = usageLogsPage <= 1;
        next.disabled = usageLogsPage * usageLogsPageSize >= usageLogsTotal;
        badge.textContent = '存储模式：' + (data?.storage === 'sqlite' ? 'SQLite' : 'JSON')
            + (Number.isInteger(data?.maxEntries) ? ' · 上限 ' + data.maxEntries + ' 条' : '');
    }

    async function loadUsageLogs(targetPage = usageLogsPage) {
        const requestId = ++usageLogsRequestId;
        try {
            let query = 'page=' + encodeURIComponent(String(targetPage))
                + '&pageSize=' + encodeURIComponent(String(usageLogsPageSize));
            if (usageLogsBaseUrl) {
                query = 'baseUrl=' + encodeURIComponent(usageLogsBaseUrl) + '&' + query;
            }
            const response = await fetch('/api/usage-logs?' + query, { headers });
            if (!response.ok) throw new Error('usage-logs http ' + response.status);
            const { data } = await response.json();
            // 过期响应（用户已发起更新的查询）直接丢弃，避免旧数据覆盖新状态。
            if (requestId !== usageLogsRequestId) return;
            usageLogsPage = Number.isInteger(data?.page) ? data.page : targetPage;
            usageLogsPageSize = Number.isInteger(data?.pageSize) ? data.pageSize : usageLogsPageSize;
            renderUsageLogsFilters(data);
            renderRecentRequests(data);
        } catch {
            if (requestId !== usageLogsRequestId) return;
            const board = document.getElementById('recentRequestsBoard');
            board.textContent = '';
            const empty = document.createElement('p');
            empty.className = 'usage-empty';
            empty.textContent = '使用日志不可用';
            board.appendChild(empty);
        }
    }
`;
