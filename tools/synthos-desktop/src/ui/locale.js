'use strict';

// Only translate interface labels. Text from files, tools, accounts, skills,
// prompts and generated messages stays byte-for-byte as supplied.
const ENGLISH = {
  '聊天记录': 'Chat history', '查看全部聊天记录': 'Show all chats', '刷新聊天记录': 'Refresh chats',
  '登录后自动同步网页和桌面对话，本机项目文件不会随对话上传。': 'Web and desktop chats sync when you sign in. Project files stay on this device.',
  '对话状态': 'Chat status', '最近': 'Recent', '已归档': 'Archived', '搜索对话标题': 'Search chat titles',
  '加载更多': 'Load more', '返回列表': 'Back to list', '在网页继续对话': 'Continue on the web',
  '加载更早的消息': 'Load earlier messages',
  '旧版': 'Legacy', '仅历史': 'History', '导入旧版对话': 'Import previous chats', '旧版对话': 'Previous chats',
  '重新扫描': 'Scan again', '稍后再说': 'Not now', '确认并导入': 'Confirm and import', '正在导入…': 'Importing…',
  '检查本机 0.3.x 的历史对话': 'Look for local chats from version 0.3.x',
  '没有待导入的旧版对话': 'No previous chats to import',
  '旧版对话仅供查看。重新添加原项目文件夹后可以继续。': 'Read-only chat. Add the original project folder again to continue.',
  '0.3.x 没有记录登录账号。请只勾选属于以下账号的对话，其他记录会保留在本机。': 'Version 0.3.x did not save the signed-in account. Select only chats belonging to this account. The others will stay on this device.',
  '登录': 'Log in', '复制链接': 'Copy link', '取消': 'Cancel', '重试': 'Retry', '登出': 'Sign out',
  '请在浏览器中完成授权…': 'Finish signing in with your browser…',
  '新对话': 'New thread', '自动化': 'Automations', '技能': 'Skills', '项目': 'Projects', '个人': 'Personal',
  '纯对话': 'Text chat', '新建纯对话，不使用工具或工作区': 'New text chat without tools or a workspace',
  '今天想聊什么？': 'What’s on your mind?', '输入消息': 'Message SynthOS',
  '只发送对话文字，不调用工具或读取文件': 'Only chat text is sent. Tools and file access are off.',
  '纯对话只支持文字，请新建普通对话使用附件': 'Text only. Start a regular thread to attach files.',
  '已停止生成': 'Stopped generating', '回复失败': 'Reply failed',
  '默认工作区': 'Default workspace', '选择本地文件夹...': 'Choose local folder…', '切回默认工作区': 'Use default workspace',
  '今天想完成什么？': 'What would you like to do?', '汇总表格': 'Summarize tables', '改写文档': 'Rewrite a document',
  '整理文件夹': 'Organize files', '添加本地项目': 'Add project', '切换侧边栏': 'Toggle sidebar',
  '描述任务，输入 @ 引用文件，或用 / 选择指令': 'Describe a task, @ to reference files, / for commands',
  '本地': 'Local', '本地目录': 'Local', '新建 Git Worktree': 'New Git worktree', '选择打开方式': 'Open with',
  '在 VS Code 中打开': 'Open in VS Code', '在 Cursor 中打开': 'Open in Cursor', '在访达中显示': 'Show in Finder',
  '在资源管理器中显示': 'Show in Explorer', '在终端中打开': 'Open in Terminal', '在访达中显示 ↗': 'Show in Finder ↗',
  '在资源管理器中显示 ↗': 'Show in Explorer ↗', '打开项目': 'Open project', '执行模式': 'Execution mode',
  '在此项目新建对话': 'New thread in project', '新建 Worktree 对话': 'New worktree thread',
  '打开的对话': 'Open threads', '在新标签页打开': 'Open in new tab', '关闭标签页': 'Close tab',
  '从项目列表移除': 'Remove project', '置顶': 'Pin', '取消置顶': 'Unpin', '重命名': 'Rename',
  '复制线程 ID': 'Copy thread ID', '复制摘要': 'Copy summary', '归档': 'Archive', '取消归档': 'Unarchive',
  '删除线程': 'Delete thread', '待批准': 'Approval', '刚刚': 'Now', '已不存在': 'Missing',
  '仅高危审批': 'Risk only', '逐次审批': 'Ask', '全自动放行': 'Full access', '仅高危审批（默认）': 'Risk only (default)',
  '每次改文件均审批': 'Ask before editing', '每次补丁与非只读命令都需要确认': 'Ask before patches and commands that can write.',
  '自动允许普通操作，仅对检测到的风险操作请求批准': 'Approve routine actions and ask about higher risks.',
  '不经询问即可联网、打开本机程序并修改电脑上的任何文件（无法用快照撤销工作区外的改动）': 'Allow network access, programs and edits outside the workspace. Snapshots cannot undo external changes.',
  '应如何批准 SynthOS 操作？': 'How should SynthOS handle approvals?', '模型': 'Model', '推理档位': 'Reasoning effort',
  '轻度': 'Low', '标准': 'Medium', '深度': 'High', '↵ 发送　⇧ ↵ 换行': '↵ Send   ⇧ ↵ New line',
  '切换终端': 'Toggle terminal', '终端': 'Terminal', '清空终端': 'Clear terminal', '执行': 'Run', '停止': 'Stop',
  '执行本机命令，每次从当前工作目录启动': 'Run a local command in this workspace',
  '切换审查面板': 'Toggle review', '切换审查': 'Toggle review', '审查': 'Review', '审查变更': 'Review changes',
  '全部未提交更改': 'All changes', '上一轮 AI 改动': 'Last turn', '没有未提交的更改': 'No uncommitted changes',
  '上一轮没有文件变更': 'No changes last turn', '提交': 'Commit', '生成提交说明': 'Generate commit message',
  '暂存区': 'Staged changes', '暂存区为空': 'No staged changes',
  '工作区与 HEAD 一致，以下是已暂存的内容。': 'The working copy matches HEAD. Showing staged content.',
  '暂存': 'Stage', '取消暂存': 'Unstage', '已暂存': 'Staged', '还原': 'Revert', '撤销此块': 'Revert hunk',
  '输入提交说明': 'Commit message', '请先暂存文件': 'Stage files first', '刷新': 'Refresh', '任务快照': 'Snapshots',
  '任务结束后，可在这里查看并撤销文件修改': 'Review and undo file changes after each task.',
  '撤销本次修改': 'Undo changes', '已撤销': 'Undone', '快照已过期': 'Snapshot expired', '无可撤销的更改': 'No changes to undo',
  '升级套餐 / 充值': 'Upgrade / Add funds', '余额与用量': 'Balance and usage', '从 ChatGPT 迁移聊天记录': 'Import from ChatGPT',
  '个性化设置': 'Personalization', '更多选项': 'More', '打开默认工作区文件夹': 'Open default workspace',
  '访问 SynthOS 网页版': 'Open SynthOS on the web', '查看当前版本': 'Show version', '关闭设置': 'Close settings', '关闭审查': 'Close review',
  '全部': 'All', '新结果': 'Unread result', '等待审批': 'Awaiting approval', '进行中': 'In progress',
  '搜索技能': 'Search skills', '暂无差异内容': 'No diff available',
  '描述要执行的任务和希望得到的结果': 'Describe the task and the expected result',
  '简要说明适用于什么任务': 'Describe when to use this skill', '每日变更摘要': 'Daily change summary', '设置': 'Settings',
  '常规': 'General', '外观': 'Appearance', '模型与权限': 'Models & approvals', 'Git 与工作区': 'Git & worktrees',
  '账户与更新': 'Account & updates', '语言': 'Language', '跟随系统': 'System', '浅色': 'Light', '深色': 'Dark',
  '默认打开方式': 'Open by default in', '自动检测': 'Auto-detect', '系统终端': 'Terminal', '访达': 'Finder',
  '资源管理器': 'Explorer', '打开': 'Open', '更改': 'Change', '外观主题': 'Theme',
  '切换浅色、深色或跟随系统设置': 'Use a light, dark or system theme.', '对话字体大小': 'Chat font size',
  '紧凑模式': 'Compact mode', '请总结本次变更': 'Summarize these changes', '已整理好变更说明，可以开始审查。': 'The change summary is ready for review.',
  '默认模型': 'Default model', '默认推理档位': 'Default reasoning', '新对话的审批策略': 'Default approvals',
  '命令白名单': 'Allowed commands', '额外高危规则': 'Additional risk rules',
  '仅匹配完整的只读命令。涉及高危操作、联网或越界的请求仍需审批。': 'Only exact read-only commands qualify. Risk and network prompts take priority.',
  '每行一个命令片段。删除、越界、提权及推送等内置规则始终优先。': 'One command fragment per line. Built-in protections always take priority.',
  'Worktree 存放目录': 'Worktree directory', '自动清理已合并的 Worktree': 'Clean up merged worktrees',
  '仅清理已读、空闲且无本地改动的隔离目录。保留分支和对话记录。': 'Only clean up read, idle worktrees without local changes. Keep branches and chats.',
  '非 Git 目录快照保留份数': 'Snapshots per non-Git workspace', '每个工作目录保留最近 1 至 50 份快照。': 'Keep 1–50 snapshots per workspace.',
  '当前版本': 'Current version', '检查更新': 'Check for updates', '下载更新': 'Download update', '打开安装包': 'Open installer',
  '立即安装并重启': 'Install and restart', '请将 SynthOS 拖入“应用程序”覆盖更新': 'Drag SynthOS into Applications to replace the previous version.',
  '网页版': 'Web app', '在浏览器中管理账户与云端对话': 'Manage your account and cloud chats in a browser.',
  '访问 SynthOS 网页版 ↗': 'Open SynthOS on the web ↗', '返回对话': 'Back to thread', '新建技能': 'New skill',
  '用 / 调用可复用指令。项目中的同名技能优先。': 'Type / to run a skill. Project skills take priority.',
  '新建任务': 'New automation', '计划任务': 'Scheduled', '待审查': 'For review',
  '应用运行时按本机时间执行。每次运行都会开启独立对话，并按账户用量计费。': 'Runs in local time while the app is running. Each run starts a separate, billable thread.',
  '还没有计划任务': 'No scheduled tasks', '执行结果将显示在这里': 'Results will appear here', '名称': 'Name', '存放位置': 'Location',
  '个人技能': 'Personal', '当前项目': 'Current project', '说明': 'Description', '指令': 'Instructions',
  '任务名称': 'Name', '目标项目': 'Project', '执行频率': 'Frequency', '仅一次': 'Once', '每小时': 'Hourly',
  '每天': 'Daily', '每周': 'Weekly', '首次执行时间': 'First run', '任务提示词': 'Prompt', '创建任务': 'Create',
  '仅在桌面端运行时按计划执行。高危操作仍需审批。': 'Runs while the app is running. High-risk actions require approval.',
  '立即运行': 'Run now', '暂停': 'Pause', '恢复': 'Resume', '查看对话': 'Open thread', '标为已审查': 'Mark reviewed',
  '创建 SKILL.md': 'Create SKILL.md', '显示文件': 'Show file', '确认': 'Confirm', '保存': 'Save',
  '已是最新版本': 'Up to date', '需要你的确认': 'Approval needed', '允许': 'Allow', '拒绝': 'Decline',
  '用系统默认浏览器打开以下网址？': 'Open this URL in the default browser?',
  '已发送打开请求': 'Sent to browser', '已交给系统默认浏览器打开': 'Sent to your default browser',
  '复制网址': 'Copy URL', '网址已复制': 'URL copied', '无法写入剪贴板，请手动复制网址': 'Clipboard unavailable. Copy the URL manually.',
  '复制代码': 'Copy code', '复制回复': 'Copy response', '代码已复制': 'Code copied', '回复已复制': 'Response copied',
  '无法写入剪贴板，请手动复制': 'Clipboard unavailable. Select and copy the text manually.',
  '输入': 'Input', '输出': 'Output', '含缓存': 'including cached', '含推理': 'including reasoning',
  '文献助手': 'Research', '整理论文': 'Organize papers', '用文献助手整理 PDF': 'Organize PDFs in Research',
  '在文献助手中检索': 'Find papers in Research', '批量整理论文，提取字段并导出 Excel': 'Extract fields from PDFs and export to Excel',
  '按关键词检索文献，在浏览器中查看全文': 'Find papers by keyword and open them in your browser',
  '导出 Excel': 'Export Excel', '文献来源': 'Paper source', '本地论文': 'Local PDFs', '在线检索': 'Online search',
  '选择文件夹': 'Choose folder', '添加 PDF': 'Add PDFs', '读取当前工作区': 'Scan workspace', '读取对话附件': 'Read attachments',
  '也可直接拖入 PDF 或文件夹，包含子文件夹。先在本机读取，确认使用 AI 后才发送论文文字。': 'Drop PDFs or a folder here to include its subfolders. Reading is local. Only send text to AI after confirmation.',
  '用 AI 补充研究信息': 'Extract extra fields with AI', '提取字段': 'Fields to extract', '开始提取': 'Extract',
  '自定义字段': 'Custom fields', '自定义字段，用逗号分隔，最多 5 个': 'Up to 5 fields, separated by commas',
  '请选择可用模型': 'Select an available model', '标题': 'Title', '作者': 'Authors', '年份': 'Year', '期刊/会议': 'Journal or conference',
  '摘要': 'Abstract', '关键词': 'Keywords', '研究问题': 'Research question', '研究方法': 'Methods', '数据/样本': 'Data or sample',
  '主要结论': 'Findings', '局限性': 'Limitations', '检索关键词': 'Keywords', '输入主题、标题或 DOI': 'Topic, title or DOI',
  '检索文献': 'Search', '在浏览器检索': 'Search in browser', '起始年': 'From', '结束年': 'To', '起始年份': 'Start year',
  '结束年份': 'End year', '结果数量': 'Number of results', '10 篇': '10 results', '20 篇': '20 results', '50 篇': '50 results',
  '检索只向勾选的来源发送查询条件。在浏览器检索会用 Google Scholar 搜索关键词。': 'Search sends the query only to selected sources. Browser search uses Google Scholar.',
  '遇到机构登录？': 'Institutional sign-in required?', '请在自己的浏览器里登录并下载全文。无需把密码发给 AI。': 'Sign in and download the full text in your browser. Keep your password out of chat.',
  '添加已下载的 PDF': 'Add downloaded PDFs', '全选': 'Select all', '只看需处理': 'Needs attention', '查看全部': 'Show all',
  '打开学校或机构网站': 'Open your institution’s website', '机构首页网址': 'Institution home page',
  '输入机构首页网址，仅支持 HTTPS': 'Institution home page (HTTPS only)', '在浏览器打开': 'Open in browser',
  '移出列表': 'Remove from list', '文件名': 'File name', '显示原文件': 'Show original', '用标题检索': 'Search by title',
  '在浏览器中查找': 'Find in browser', '关闭': 'Close', '上一页': 'Previous', '下一页': 'Next', '本地读取': 'Read locally',
  '已提取': 'Extracted', '需处理': 'Check file', '没有匹配的文献': 'No matches', '检索公开文献': 'Find published papers',
  '按 DOI 和标题合并重复结果，按被引次数排序。': 'Duplicates are merged by DOI and title. Results are sorted by citation count.',
  '选择一批论文，生成可核对的表格': 'Turn PDFs into a table you can check',
  '每篇 PDF 一行，保留原文件名、页码依据和失败原因。': 'One row per PDF with file names, page references and errors.',
  '列表仅在本次登录期间保留。需要长期保存时，请导出 Excel。': 'This list lasts for this session. Export an Excel file to keep your results.',
  '任务完成': 'Completed', '任务失败': 'Failed', '任务已停止': 'Stopped', '文件改动': 'File changes'
};

function setupLocale() {
  let english = false;
  const originals = new WeakMap();
  const exclude = 'script, style, pre, code, .agent-text, .user-bubble, .thread-name, .web-row, #web-title, .project-name, .file-name, .job-prompt, .job-result, .library-info, #thread-title, .file-path, #branch-name, #library-path, #dialog-detail, #terminal-log, .approval-files, .settings-path, .research-data, #paper-preview-title, #research-reveal, #research-count, #research-step';
  function translate(node, prop, get, put) {
    const value = get();
    if (!value) return;
    const known = originals.get(node) || {};
    const prev = known[prop];
    const source = prev && value === prev.translated ? prev.source : value;
    const label = source.trim();
    if (!Object.hasOwn(ENGLISH, label)) return;
    const translated = source.replace(label, ENGLISH[label]);
    known[prop] = { source, translated };
    originals.set(node, known);
    const next = english ? translated : source;
    if (value !== next) put(next);
  }
  function visit(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (!node.parentElement?.closest(exclude) || node.parentElement?.matches('.message-code-copy')) {
        translate(node, 'text', () => node.data, value => { node.data = value; });
      }
    } else if (node.nodeType === Node.ELEMENT_NODE && node.matches('.agent-text')) {
      for (const copy of node.querySelectorAll('.message-code-copy')) visit(copy);
    } else if (node.nodeType === Node.ELEMENT_NODE && !node.matches(exclude)) {
      for (const attr of ['placeholder', 'title', 'aria-label']) {
        if (node.hasAttribute(attr)) translate(node, attr, () => node.getAttribute(attr), value => node.setAttribute(attr, value));
      }
      if (!node.matches('input, textarea')) for (const child of node.childNodes) visit(child);
    }
  }
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'childList') for (const child of record.addedNodes) visit(child);
      else visit(record.target);
    }
  });
  return { apply(preference) {
    const active = preference === 'en' || (preference === 'system' && !navigator.language.startsWith('zh'));
    if (english === active) return;
    observer.disconnect();
    english = active;
    document.documentElement.lang = english ? 'en' : 'zh-CN';
    visit(document.body);
    if (english) observer.observe(document.body, { subtree: true, childList: true, attributes: true,
      attributeFilter: ['title', 'aria-label', 'placeholder'] });
  } };
}
