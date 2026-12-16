// 定向目标上游列表工厂：usageScale / effortOverride / forwardSuggestionMode
// 共用同一套行增删 / 本地 URL 校验 / blur 全量提交逻辑，按 key 前缀生成元素 id（<key>TargetList、
// <key>TargetAdd）与 controller。settings-page.js 只做接线：拼接 HTML/样式/
// 脚本，并在 setDisabled / applySettings / acceptSettings 三处调用本模块
// 导出的控制器函数（syncTargetListControls / renderTargetLists /
// targetListSnapshot）。
// 约束：脚本部分为模板字符串字面量，内部禁止使用反引号模板串（用字符串拼接）。

// key 决定元素 id 前缀，group 和 field 决定配置字段（默认 baseUrls）。
export const SCALE_TARGET_LIST = {
    key: 'scale',
    group: 'usageScale',
    title: '目标上游 Base URL（留空 = 对所有上游缩放）',
    hint: '命中列表项的上游按该条目比例缩放；未命中任何条目的上游按上方全局比例缩放（留空时对所有上游生效）。'
        + '每行可选缩放比例：「留空」表示用上方全局比例；多条命中时路径更长（更具体）的条目录生效。'
        + '备注仅用于标识厂商，不参与转发。修改后下次启动会话生效。',
    // 行内数值比例输入声明：空值 = 继承全局比例（提交为纯字符串形态）。
    ratio: true,
    // 行内备注输入声明：空值 = 无备注（不写入配置）。
    label: true
};

export const EFFORT_TARGET_LIST = {
    key: 'effort',
    group: 'effortOverride',
    title: '目标上游 Base URL（留空 = 对所有上游覆写）',
    hint: '命中列表项的上游按该条目档位覆写；未命中任何条目的上游按上方全局档位覆写（留空时对所有上游生效）。'
        + '每行可选档位：「继承全局」表示用上方全局档位；多条命中时路径更长（更具体）的条目录生效。'
        + '备注仅用于标识厂商，不参与转发。修改后下次启动会话生效。',
    // 行内档位下拉的枚举：空值 = 继承全局档位（提交为纯字符串形态）。
    levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
    // 行内备注输入声明：空值 = 无备注（不写入配置）。
    label: true
};

export const EFFORT_OMIT_TARGET_LIST = {
    key: 'effortOmit',
    group: 'effortOverride',
    field: 'omitTopLevelBaseUrls',
    title: '省略顶层 effort 的上游 Base URL（留空 = 不省略）',
    hint: '仅在 Effort 覆写开启时生效。代理会移除发往这些上游的顶层 effort，保留 output_config.effort。'
        + '无需在上方档位列表重复添加。修改后下次启动会话生效。'
};

export const SUGGESTION_TARGET_LIST = {
    key: 'suggestion',
    group: 'forwardSuggestionMode',
    title: '目标上游 Base URL（留空 = 按上方全局开关）',
    hint: '仅当实际转发命中的上游完整 base URL 匹配列表项时覆盖转发策略；未配置时对所有上游按上方全局开关生效。'
        + '每行可选策略：「继承全局」表示跟随上方开关；多条命中时路径更长（更具体）的条目录生效。'
        + '备注仅用于标识厂商，不参与转发。修改后下次启动会话生效。',
    // 行内策略下拉声明：空值 = 继承全局开关（提交为纯字符串形态）。
    forward: true,
    // 行内备注输入声明：空值 = 无备注（不写入配置）。
    label: true
};

export const TARGET_LISTS = [
    SCALE_TARGET_LIST, EFFORT_TARGET_LIST, EFFORT_OMIT_TARGET_LIST, SUGGESTION_TARGET_LIST
];

const TARGET_LIST_STYLES = `
.targets { display: block; padding: 0 16px 14px; }
.targets-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
.targets-title { font-size: 12px; color: var(--muted); }
.targets-add { padding: 3px 12px; font-size: 12px; border: 1px solid var(--border); border-radius: 12px; background: transparent; color: var(--muted); cursor: pointer; }
.targets-add:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
.targets-add:disabled { cursor: wait; opacity: .62; }
.target-list { display: flex; flex-direction: column; gap: 6px; }
.target-row { display: flex; gap: 6px; }
.target-url { flex: 1; min-width: 0; height: 28px; padding: 0 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--card-bg); color: var(--text); font: inherit; }
.target-url:hover:not(:disabled) { border-color: var(--accent); }
.target-url:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.target-url:disabled { cursor: wait; opacity: .62; }
.target-url:invalid { border-color: var(--error); }
.target-remove { flex: 0 0 auto; padding: 0 10px; height: 28px; border: 1px solid var(--border); border-radius: 6px; background: transparent; color: var(--muted); cursor: pointer; font: inherit; }
.target-remove:hover:not(:disabled) { border-color: var(--error); color: var(--error); }
.target-remove:disabled { cursor: wait; opacity: .62; }
.target-level { flex: 0 0 auto; height: 28px; padding: 0 6px; border: 1px solid var(--border); border-radius: 6px; background: var(--card-bg); color: var(--text); font: inherit; font-size: 12px; }
.target-level:hover:not(:disabled) { border-color: var(--accent); }
.target-level:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.target-level:disabled { cursor: wait; opacity: .62; }
.target-ratio { flex: 0 0 auto; width: 92px; height: 28px; padding: 0 6px; border: 1px solid var(--border); border-radius: 6px; background: var(--card-bg); color: var(--text); font: inherit; font-size: 12px; }
.target-ratio:hover:not(:disabled) { border-color: var(--accent); }
.target-ratio:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.target-ratio:disabled { cursor: wait; opacity: .62; }
.target-label { flex: 0 0 auto; width: 140px; height: 28px; padding: 0 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--card-bg); color: var(--text); font: inherit; font-size: 12px; }
.target-label:hover:not(:disabled) { border-color: var(--accent); }
.target-label:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.target-label:disabled { cursor: wait; opacity: .62; }
.targets-hint { margin: 6px 0 0; font-size: 11px; color: var(--muted); }
`;

export function buildTargetListStyles() {
    return TARGET_LIST_STYLES;
}

// 单列表 HTML 片段：由 settings-page.js 插入对应设置卡片之后。
export function buildTargetListHtml(list) {
    return `
        <div class="targets">
            <div class="targets-head">
                <span class="targets-title">${list.title}</span>
                <button id="${list.key}TargetAdd" type="button" class="targets-add" disabled>+ 添加</button>
            </div>
            <div id="${list.key}TargetList" class="target-list"></div>
            <p class="targets-hint">${list.hint}</p>
        </div>
`;
}

// 列表脚本片段：与主脚本共享同一 IIFE 闭包（document / show / patchSetting /
// setDisabled / saving / leaseActive / authoritativeSnapshot / applySettings）。
export function buildTargetListScript(lists) {
    const spec = JSON.stringify(lists.map((item) => ({
        key: item.key,
        group: item.group,
        field: item.field ?? 'baseUrls',
        levels: item.levels ?? null,
        ratio: item.ratio ?? false,
        forward: item.forward ?? false,
        label: item.label ?? false
    })));
    return `
    // 定向目标上游列表：动态行增删 + blur 时全量提交 <group>.<field>。
    // rows 以内部数组跟踪（不依赖 DOM 查询），行元素为 [input, 可选的
    // 比例 / 档位控件, 可选备注输入, remove]。
    var TARGET_LISTS = ` + spec + `;
    var targetListEntries = TARGET_LISTS.map((spec) => {
        var rows = [];
        var listEl = document.getElementById(spec.key + 'TargetList');
        var addEl = document.getElementById(spec.key + 'TargetAdd');
        var apiKey = spec.group + '.' + spec.field;
        // 备注长度上限：与 src/settings.js 的 MAX_TARGET_LABEL_LENGTH 对齐。
        var MAX_LABEL_LENGTH = 80;

        function syncControls(disabled) {
            if (addEl) addEl.disabled = disabled;
            for (const entry of rows) {
                entry.input.disabled = disabled;
                if (entry.levelSelect) entry.levelSelect.disabled = disabled;
                if (entry.forwardSelect) entry.forwardSelect.disabled = disabled;
                if (entry.ratioInput) entry.ratioInput.disabled = disabled;
                if (entry.labelInput) entry.labelInput.disabled = disabled;
                entry.remove.disabled = disabled;
            }
        }

        // 产出混合形态：比例 / 档位 / 转发策略 / 备注均为空 → 纯字符串（继承全局、
        // 无备注）；否则对象 { url, ratio?, level?, forward?, label? }。比例 /
        // 档位 / 转发策略及备注由列表描述决定。
        function currentValues() {
            const values = [];
            for (const entry of rows) {
                const url = entry.input.value.trim();
                if (!url) continue;
                const ratio = entry.ratioInput ? entry.ratioInput.value.trim() : '';
                const level = entry.levelSelect ? entry.levelSelect.value : '';
                const forward = entry.forwardSelect ? entry.forwardSelect.value : '';
                const label = entry.labelInput ? entry.labelInput.value.trim() : '';
                if (!ratio && !level && !forward && !label) {
                    values.push(url);
                    continue;
                }
                const item = { url };
                if (ratio) item.ratio = Number(ratio);
                else if (level) item.level = level;
                else if (forward) item.forward = forward === 'true';
                if (label) item.label = label;
                values.push(item);
            }
            return values;
        }

        function addRow(value) {
            if (!listEl) return null;
            const row = document.createElement('div');
            row.className = 'target-row';
            const input = document.createElement('input');
            input.type = 'url';
            input.className = 'target-url';
            // 占位符不写完整协议字面量：设置页禁止任何外部 URL 样式文本（测试约束）。
            input.placeholder = '输入 Base URL（含协议）';
            input.value = (value && typeof value === 'object' ? value.url : value) || '';
            input.setAttribute('aria-label', '目标上游 Base URL');
            // 档位下拉仅在该列表声明 levels 时创建（usageScale 列表保持单列）。
            let levelSelect = null;
            if (spec.levels) {
                levelSelect = document.createElement('select');
                levelSelect.className = 'target-level';
                levelSelect.setAttribute('aria-label', '该上游的 Effort 档位');
                const inherit = document.createElement('option');
                inherit.value = '';
                inherit.textContent = '继承全局';
                levelSelect.appendChild(inherit);
                for (const level of spec.levels) {
                    const option = document.createElement('option');
                    option.value = level;
                    option.textContent = level;
                    levelSelect.appendChild(option);
                }
                // 对象输入（{ url, level }）回填档位；字符串输入即「继承全局」。
                levelSelect.value = (value && typeof value === 'object' ? value.level : '') || '';
                levelSelect.addEventListener('change', () => submit());
            }
            // 三态策略下拉仅在该列表声明 forward 时创建（Suggestion Mode 列表）。
            // 复用 .target-level 样式，与 effort 档位下拉外观一致。
            let forwardSelect = null;
            if (spec.forward) {
                forwardSelect = document.createElement('select');
                forwardSelect.className = 'target-level';
                forwardSelect.setAttribute('aria-label', '该上游的 Suggestion Mode 策略');
                const options = [['', '继承全局'], ['true', '强制转发'], ['false', '强制拦截']];
                for (const [optionValue, text] of options) {
                    const option = document.createElement('option');
                    option.value = optionValue;
                    option.textContent = text;
                    forwardSelect.appendChild(option);
                }
                // 对象输入且 forward 为布尔时回填；字符串 / 未指定即「继承全局」。
                forwardSelect.value = (value && typeof value === 'object'
                    && typeof value.forward === 'boolean') ? String(value.forward) : '';
                forwardSelect.addEventListener('change', () => submit());
            }
            // 数值比例输入仅在该列表声明 ratio 时创建（effort / suggestion 列表保持无比例框）。
            let ratioInput = null;
            if (spec.ratio) {
                ratioInput = document.createElement('input');
                ratioInput.type = 'number';
                ratioInput.step = 'any';
                ratioInput.className = 'target-ratio';
                ratioInput.setAttribute('aria-label', '该上游的缩放比例（留空 = 继承全局）');
                ratioInput.placeholder = '比例（留空继承）';
                // 对象输入（{ url, ratio }）回填比例；字符串输入即「继承全局」，留空。
                ratioInput.value = (value && typeof value === 'object' && value.ratio !== undefined)
                    ? String(value.ratio) : '';
                ratioInput.addEventListener('input', () => {});
                ratioInput.addEventListener('blur', () => submit());
            }
            // 备注输入仅在该列表声明 label 时创建（三列表当前均声明）。
            // 仅用于人工识别厂商 / 用途：不参与转发与匹配，可为空。
            let labelInput = null;
            if (spec.label) {
                labelInput = document.createElement('input');
                labelInput.type = 'text';
                labelInput.className = 'target-label';
                labelInput.maxLength = MAX_LABEL_LENGTH;
                labelInput.setAttribute('aria-label', '该上游的备注（厂商 / 用途，可留空）');
                labelInput.placeholder = '备注（厂商 / 用途）';
                // 对象输入（{ url, label }）回填备注；字符串输入即无备注。
                labelInput.value = (value && typeof value === 'object' && value.label)
                    ? String(value.label) : '';
                labelInput.addEventListener('blur', () => submit());
            }
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'target-remove';
            remove.textContent = '删除';
            remove.setAttribute('aria-label', '删除该目标上游');
            row.appendChild(input);
            if (ratioInput) row.appendChild(ratioInput);
            if (levelSelect) row.appendChild(levelSelect);
            if (forwardSelect) row.appendChild(forwardSelect);
            if (labelInput) row.appendChild(labelInput);
            row.appendChild(remove);
            listEl.appendChild(row);
            const entry = { row, input, levelSelect, forwardSelect, ratioInput, labelInput, remove };
            rows.push(entry);
            input.addEventListener('blur', () => submit());
            // pointerdown 仅阻止焦点转移（避免输入框 blur 提交把按钮置 disabled
            // 后吞掉本次 click）；业务动作保留在 click 上，保证键盘 Enter/Space
            // 与触屏均可正常触发。
            remove.addEventListener('pointerdown', (event) => {
                if (event.button !== 0) return;
                event.preventDefault();
            });
            remove.addEventListener('click', () => {
                rows = rows.filter((item) => item !== entry);
                row.remove();
                submit();
            });
            return entry;
        }

        // 以权威快照重建列表（加载 / 保存成功 / 非法回滚共用）。
        function render(baseUrls) {
            rows = [];
            if (listEl) listEl.textContent = '';
            for (const value of Array.isArray(baseUrls) ? baseUrls : []) {
                addRow(value);
            }
            syncControls(!leaseActive || saving);
        }

        // 本地校验：逐项须为可解析的 http(s) URL；条目比例（若该列表声明）
        // 须为有限数 ∈ (0,10]；条目策略（若该列表声明）须为布尔；条目备注
        // （若该列表声明）须不超长；任一非法时不提交并回滚展示。
        function isUrl(value) {
            try {
                const parsed = new URL(value);
                return parsed.protocol === 'http:' || parsed.protocol === 'https:';
            } catch {
                return false;
            }
        }
        function isValidRatio(value) {
            return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 10;
        }
        function isValidEntry(item) {
            if (typeof item === 'string') return isUrl(item);
            return isUrl(item.url)
                && (item.ratio === undefined || isValidRatio(item.ratio))
                && (item.forward === undefined || typeof item.forward === 'boolean')
                && (item.label === undefined
                    || (typeof item.label === 'string' && item.label.length <= MAX_LABEL_LENGTH));
        }

        async function submit() {
            // 防重入：setDisabled(true) 会把已聚焦输入框置 disabled，浏览器随即
            // 触发 blur 再次进入本函数；saving 期间直接返回，避免并发 PATCH 与
            // 响应交错导致的控件提前解锁 / 快照回滚。租约断开后控件保持禁用，
            // 此时 blur 不应再发起请求（否则失败提示会覆盖「连接已断开」）。
            if (saving || !leaseActive) return;
            const values = currentValues();
            const snapshot = authoritativeSnapshot?.[spec.group]?.[spec.field] ?? [];
            // 条目可能为对象形态，取 URL 侧校验；比例越界（仅 scale 列表，
            // 0 / 负 / 非数 / >10）本地拦截不提交。effort 列表无比例，仅查 URL。
            if (!values.every(isValidEntry)) {
                show(spec.ratio
                    ? '目标上游须为 http(s) URL，比例须为 0–10 之间的有限数值'
                    : '目标上游须为 http(s) URL', true);
                render(snapshot);
                return;
            }
            // 数组含对象后逐项 === 比较失效，改序列化比较（同序同值即无变化）。
            if (JSON.stringify(values) === JSON.stringify(snapshot)) return;
            saving = true;
            setDisabled(true);
            try {
                await patchSetting(apiKey, values);
                show('设置已保存，将在下次启动会话生效');
            } catch (error) {
                if (authoritativeSnapshot) applySettings(authoritativeSnapshot);
                show(error.message, true);
            } finally {
                saving = false;
                setDisabled(!leaseActive);
            }
        }

        if (addEl) {
            // 同上：pointerdown 只阻止焦点转移，实际添加在 click 中执行。
            addEl.addEventListener('pointerdown', (event) => {
                if (event.button !== 0) return;
                event.preventDefault();
            });
            addEl.addEventListener('click', () => {
                if (!leaseActive || saving) return;
                addRow('');
                syncControls(false);
            });
        }

        return { group: spec.group, field: spec.field, syncControls, render };
    });

    // 控件禁用态同步（setDisabled 内调用，覆盖租约断开与保存中两条路径）。
    function syncTargetListControls(disabled) {
        for (const item of targetListEntries) item.syncControls(disabled);
    }

    // 按服务端返回数据以权威快照重建全部列表（加载 / 保存成功 / 非法回滚共用）。
    function renderTargetLists(data) {
        for (const item of targetListEntries) {
            item.render(data?.[item.group]?.[item.field] ?? []);
        }
    }

    // 同一配置组可含多个列表，按 group → field 分别保存数组副本。
    function targetListSnapshot(data) {
        const snapshot = {};
        for (const { group, field } of targetListEntries) {
            const baseUrls = data?.[group]?.[field];
            snapshot[group] ??= {};
            snapshot[group][field] = Array.isArray(baseUrls)
                ? baseUrls.map((entry) => (entry && typeof entry === 'object' ? { ...entry } : entry))
                : [];
        }
        return snapshot;
    }
`;
}