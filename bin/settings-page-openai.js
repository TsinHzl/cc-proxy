export const OPENAI_HTML = `
    <p class="section-title">上游协议</p>
    <section class="card" aria-label="OpenAI 协议转换">
        <div class="setting">
            <div class="copy">
                <h2>OpenAI 协议转换</h2>
                <p class="description">按完整 Base URL 匹配已有上游，不新增连接。关闭后跳过标为 OpenAI 的上游。</p>
            </div>
            <label class="switch">
                <input id="openaiAdapterEnabled" aria-label="OpenAI 协议转换" type="checkbox" disabled>
                <span class="track" aria-hidden="true"></span>
            </label>
        </div>
        <div class="targets">
            <div id="openaiRules" class="target-list"></div>
            <p class="targets-hint">只填 CC_PROXY_OPENAI_KEY_ 开头的环境变量名，不填密钥。模型映射每行写 请求模型=实际模型；未命中使用兜底模型，未设则跳过。</p>
            <button id="openaiAdd" class="target-add" type="button" disabled>+ 添加规则</button>
            <button id="openaiSave" class="target-add" type="button" disabled>保存规则</button>
        </div>
    </section>
`;

export const OPENAI_SCRIPT = String.raw`
    const openaiList = document.getElementById('openaiRules');
    let openaiRows = [];
    let renderedRules;

    function syncOpenaiControls(disabled) {
        for (const row of openaiRows) {
            for (const field of row.fields) field.disabled = disabled;
        }
    }

    function addOpenaiRule(rule) {
        const box = document.createElement('div');
        box.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px';
        const fields = [];
        function field(tag, label, value) {
            const node = document.createElement(tag);
            node.className = tag === 'input' ? 'target-url' : '';
            node.setAttribute('aria-label', label);
            node.placeholder = label;
            node.value = value ?? '';
            node.disabled = saving || !leaseActive;
            fields.push(node);
            box.appendChild(node);
            return node;
        }
        const url = field('input', 'Base URL', rule.url);
        url.style.flexBasis = '220px';
        const protocol = field('select', '上游协议');
        for (const [id, label] of [['chat', 'Chat Completions'], ['responses', 'Responses'], ['anthropic', 'Anthropic']]) {
            const option = document.createElement('option');
            option.value = id;
            option.textContent = label;
            protocol.appendChild(option);
        }
        protocol.value = rule.protocol ?? 'chat';
        const env = field('input', '密钥环境变量名', rule.apiKeyEnv);
        env.style.flexBasis = '220px';
        const fallback = field('input', '兜底模型（可选）', rule.defaultModel);
        fallback.style.flexBasis = '140px';
        const map = field('textarea', '模型映射（每行 请求模型=实际模型）',
            Object.entries(rule.modelMap ?? {}).map(([a, b]) => a + '=' + b).join('\n'));
        map.style.minHeight = '58px';
        const remove = field('button', '删除规则');
        remove.className = 'target-remove';
        remove.textContent = '删除规则';
        const row = { fields, url, protocol, env, fallback, map };
        openaiRows.push(row);
        remove.addEventListener('click', () => {
            openaiRows = openaiRows.filter((item) => item !== row);
            box.remove();
        });
        const toggle = () => {
            for (const node of [env, fallback, map]) node.style.display = protocol.value === 'anthropic' ? 'none' : '';
        };
        protocol.addEventListener('change', toggle);
        toggle();
        openaiList.appendChild(box);
    }

    function renderOpenaiRules(rules) {
        const signature = JSON.stringify(rules);
        if (signature === renderedRules) return;
        renderedRules = signature;
        openaiList.textContent = '';
        openaiRows = [];
        for (const rule of rules) addOpenaiRule(rule);
    }

    function readOpenaiRule(row) {
        const rule = { url: row.url.value.trim(), protocol: row.protocol.value };
        if (!rule.url) throw new Error('请填写 Base URL');
        if (rule.protocol === 'anthropic') return rule;
        rule.apiKeyEnv = row.env.value.trim();
        if (!/^CC_PROXY_OPENAI_KEY_[A-Z0-9_]+$/.test(rule.apiKeyEnv)) {
            throw new Error('请填写 CC_PROXY_OPENAI_KEY_ 开头的专用环境变量名');
        }
        if (row.fallback.value.trim()) rule.defaultModel = row.fallback.value.trim();
        rule.modelMap = Object.create(null);
        for (const line of row.map.value.split('\n')) {
            if (!line.trim()) continue;
            const parts = line.split('=').map((part) => part.trim());
            if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0] in rule.modelMap) {
                throw new Error('模型映射须为每行 请求模型=实际模型，且请求模型不重复');
            }
            rule.modelMap[parts[0]] = parts[1];
        }
        return rule;
    }

    document.getElementById('openaiAdd').addEventListener('click', () => addOpenaiRule({}));
    document.getElementById('openaiSave').addEventListener('click', async () => {
        if (saving || !leaseActive) return;
        let rules;
        try {
            rules = openaiRows.map(readOpenaiRule);
        } catch (error) {
            show(error.message, true);
            return;
        }
        saving = true;
        setDisabled(true);
        renderedRules = undefined;
        try {
            await patchSetting('openaiAdapter.baseUrls', rules);
            show('规则已保存，将在下次启动会话生效');
        } catch {
            renderOpenaiRules(authoritativeSnapshot.openaiAdapter.baseUrls);
            show('规则未保存，请检查地址、模型及重复的环境变量名', true);
        } finally {
            saving = false;
            setDisabled(!leaseActive);
        }
    });
`;
