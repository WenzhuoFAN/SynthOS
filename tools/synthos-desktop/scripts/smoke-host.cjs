'use strict';

// A deterministic app-server for Electron acceptance tests. Never run commands
// from a prompt. Write only known fixture files inside the disposable profile.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');
const root = fs.realpathSync(process.argv[2]);
assert.equal(path.dirname(root), fs.realpathSync(path.join(__dirname, '../.cache')));
assert.match(path.basename(root), /^profile-/);
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
let cwd, threadId, turnId, step = 0;
const notify = (method, params) => send({ method, params: { threadId, turnId, ...params } });
const item = data => notify('item/completed', { item: data });
const finish = (status = 'completed') => notify('turn/completed', { turn: { id: turnId, status } });
function message(text) {
  item({ type: 'agentMessage', id: 'reply-' + turnId, text });
  finish();
}
function change(name, content) {
  const target = path.join(cwd, name);
  const exists = fs.existsSync(target);
  const before = exists ? fs.readFileSync(target, 'utf8').trimEnd().split('\n').map(s => '-' + s) : [];
  const after = content.trimEnd().split('\n').map(s => '+' + s);
  fs.writeFileSync(target, content);
  return { path: target, kind: { type: exists ? 'update' : 'add' }, diff: [...before, ...after].join('\n') };
}
function run(prompt) {
  if (prompt === '测试资料链接') {
    return message('## 资料核验\n\n> 只读示例\n\n1. 阅读\n2. 核对\n\n' +
      '| 项目 | 数量 |\n| :--- | ---: |\n| **输入** | 5 |\n| 输出 | 2 |\n\n' +
      '```js\nconsole.log("<test>");\n```\n\n参考 [论文原文](https://papers.example.invalid/articles/1)。\n\n' +
      'https://example.invalid/guide。\n\n' +
      '`https://example.invalid/code` [文本](javascript:alert(1)) <img src=x onerror=alert(1)>');
  }
  if (prompt === '汇总今天的变更并列出待审查项') {
    return message('已检查订单金额格式。建议审查不同币种的小数位与零金额用例。');
  }
  if (prompt.startsWith('[本次调用技能 /check-order]')) {
    assert.match(prompt, /检查边界情况并汇总结果/);
    assert.match(prompt, /支持不同币种/);
    item({ id: 'read', type: 'commandExecution', command: 'rg -n "formatPrice" .', cwd, status: 'completed',
      aggregatedOutput: 'format.ts:1:export function formatPrice(amount: number) {\n', exitCode: 0 });
    const changes = [
      change('format.ts', [
        'export function formatPrice(',
        '  amount: number,',
        '  currency = "USD",',
        ') {',
        '  return new Intl.NumberFormat("en-US", {',
        '    style: "currency",',
        '    currency,',
        '  }).format(amount)',
        '}', ''
      ].join('\n')),
      change('format.test.ts', [
        'expect(formatPrice(5)).toBe("$5.00")',
        'expect(formatPrice(0, "EUR")).toBe("€0.00")',
        'expect(formatPrice(25, "JPY")).toBe("¥25")', ''
      ].join('\n'))
    ];
    item({ id: 'write', type: 'fileChange', changes, status: 'completed' });
    return message('已将金额格式化改为 Intl.NumberFormat，默认仍使用美元。\n\n新增两个边界用例，分别检查零欧元显示为 €0.00、日元不显示小数。');
  }
  if (prompt.startsWith('请根据审查批注修改 ')) {
    assert.match(prompt, /format\.ts:1\n代码：export function formatPrice\(\n批注：解释默认币种/);
    return message('默认使用 USD，原有调用可以保持不变。');
  }
  if (prompt.startsWith('请审查当前项目中的未提交变更')) return message('已完成只读审查。');
  if (['整理工作区中的文档', '检查第二个工作区', 'Test stopping a running task'].includes(prompt)) {
    if (prompt === '整理工作区中的文档') {
      item({ id: 'write', type: 'fileChange', changes: [change('文档索引.md', '# 文档索引\n')], status: 'completed' });
    }
    const changes = [{ path: path.join(cwd, '旧版索引.md'), kind: { type: 'delete' }, diff: '-旧版目录' }];
    return send({ id: 'approval', method: 'item/fileChange/requestApproval', params: {
      threadId, turnId, itemId: 'remove', changes, reason: '是否移除旧版索引？' } });
  }
  throw new Error('Unexpected test input');
}

require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  const reply = result => send({ id: msg.id, result });
  switch (msg.method) {
    case 'initialize': return reply({ userAgent: 'smoke' });
    case 'thread/start':
    case 'thread/resume':
      cwd = fs.realpathSync(msg.params.cwd);
      assert.ok(cwd.startsWith(root + path.sep));
      threadId = msg.params.threadId || randomUUID();
      return reply({ thread: { id: threadId } });
    case 'thread/compact/start':
      reply({});
      turnId = 'compact-' + ++step;
      item({ type: 'contextCompaction', id: turnId });
      return finish();
    case 'turn/start':
      turnId = 'turn-' + ++step;
      reply({ turn: { id: turnId, status: 'inProgress' } });
      if (msg.params.input[0].text === 'Annual model smoke') {
        assert.equal(msg.params.model, 'claude-fixture');
        return message('Annual fixture OK');
      }
      return run(msg.params.input[0].text);
    case 'turn/interrupt':
      reply({});
      return finish('interrupted');
    default:
      if (msg.id === 'approval') {
        notify('serverRequest/resolved', { requestId: msg.id });
        if (msg.result.decision !== 'cancel') message('已新建文档索引，保留原始文档。');
      }
  }
});
