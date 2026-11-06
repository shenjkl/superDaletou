// AC31: neither a finished job nor a period count upgrades the research conclusion.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'prototype', 'app.js'), 'utf8');
const from = source.indexOf('function liveEvidenceContent(');
const to = source.indexOf('function autostartControls(', from);
assert.ok(from >= 0 && to > from);

function setup(ready) {
  const context = {
    backend: {ready, backtests: [{status: 'complete', result: {status: 'research_only'}},
      {status: 'complete', result: {status: 'review_required'}}, {status: 'failed'}],
      experiments: [{target_issue: '26120', paper_status: 'locally_attested', status: 'locally_attested'},
        {target_issue: '26121', paper_status: 'locally_attested', status: 'review_required'}]},
    escape: value => String(value),
    tag: (text, tone) => `<span class="tag ${tone || ''}">${text}</span>`,
    fact: (label, value) => `<b>${label}: ${value}</b>`,
    go: text => `<a>${text}</a>`, heading: (title, note) => `<h1>${title}</h1><p>${note}</p>`,
    button: text => `<button type="button">${text}</button>`,
    evidenceFixedPanel: () => '', evidenceSeriesPanel: () => '',
  };
  vm.runInNewContext(source.slice(from, to), context);
  return context;
}

test('the offline evidence page states the 30 and 100 period limits without upgrading them', () => {
  const html = setup(false).evidence();
  assert.match(html, /30 期用于流程检查；100 期作描述性回顾，达到期数不自动获得显著性或盈利认证。/);
  assert.match(html, /尚无已验证的正收益方案/);
  assert.match(html, /前瞻实验尚未积累开奖后结果/);
  assert.match(html, /均为毛奖金，不是未来回报承诺/);
  assert.match(html, /独立认证前瞻奖期|独立前瞻奖期<\/dt><dd>0 期/);
  assert.doesNotMatch(html, /已证实|结论成立|建议购买/);
});

test('a connected evidence page keeps completed backtests and counted periods at 未证实', () => {
  const html = setup(true).evidence();
  assert.match(html, /尚未形成采用结论/);
  assert.match(html, /本机结果按证据等级分别统计。/);
  assert.match(html, /历史重建报告: 2/);
  assert.match(html, /本人留存已计算奖期: 1/);
  assert.match(html, /独立认证前瞻奖期: 0/);
  assert.match(html, /本人留存记录不是独立认证。历史重建和前瞻记录不合并计算。/);
  assert.match(html, /已完成回测不等于独立保留集通过/);
  assert.match(html, /当前没有自动推荐或显著性结论。/);
  assert.equal((html.match(/未证实/g) || []).length, 2);
  assert.doesNotMatch(html, /显著性检验通过|已证明优于随机|可以稳定盈利/);
});
