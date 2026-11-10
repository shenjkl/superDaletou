// AC36: the theoretical mean prize column names its scope on hover and is drawn only once.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'prototype', 'app.js'), 'utf8');
const TIP = '包含未中奖及罕见大奖';
const LABEL = '理论平均奖金（税前）';

const moneyStart = source.indexOf('function decimalYuan(');
const moneyEnd = source.indexOf('\nconst tag=', moneyStart);
assert.ok(moneyStart >= 0 && moneyEnd > moneyStart);
const money = source.slice(moneyStart, moneyEnd);

function region(name, next) {
  const from = source.indexOf(`function ${name}(`);
  const to = source.indexOf(`function ${next}(`, from);
  assert.ok(from >= 0 && to > from, `missing region ${name}`);
  return source.slice(from, to);
}

function load(regions, extras) {
  const context = Object.assign({
    escape: value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;'),
    tag: text => `<span>${text}</span>`, pct: value => (value * 100).toFixed(2) + '%',
    generationMethods: {hot: '热号'}, structureNames: {singles: '单式'},
  }, extras);
  vm.runInNewContext([money, ...regions].join('\n'), context);
  return context;
}

const count = (html, needle) => html.split(needle).length - 1;

function calculationContext() {
  const rows = [
    {name: '热号复式', method: 'exact', cost: 20, pAny: 0.35, anyInterval: null, pProfit: 0.05,
     profitInterval: [0.01, 0.09], grossExpected: 4.25, pFirst: 0.0000056},
    {name: '随机对照', method: 'sample', cost: 20, pAny: 0.30, anyInterval: [0.28, 0.32], pProfit: 0.04,
     profitInterval: [0.02, 0.06], grossExpected: 3.5, pFirst: null},
  ];
  const state = {calcBusy: false, calcError: '', calcResultKey: 'current', calcCompletedAt: '10:00:00',
    calcResult: {parameters: {seed: 20261029, samples: 200000}, rows, totalOutcomes: 21425712,
      assumption: '固定奖金情景，不含派奖。'}};
  return load([region('calculationResults', 'startCalculation')], {state, calcKey: () => 'current'});
}

function crossContext() {
  const portfolio = () => ({count: 2, cost_fen: 400,
    any_prize: {estimate: 0.3, interval_95: [0.25, 0.35]}, break_even: {estimate: 0.1, interval_95: [0.05, 0.15]},
    profit: {estimate: 0.05, interval_95: [0.02, 0.09]}, jackpot_coverage: {probability: 0.0001},
    mean_gross_tax_before: {fraction: ['17', '4']}, net_quantiles_yuan: {p05: '-4', p50: '-2', p95: '10'}});
  const entry = key => ({request_key: key, pair_key: 'pair-' + key,
    pair: {candidate: {cost_fen: 400}, control: {cost_fen: 400},
      config: {method: 'hot', structure: 'singles', target_issue: '26124', budget_fen: 400,
        base_price_fen: 200, additional_price_fen: 300}},
    request: {samples: 5000, seed: 7, scenario: {kind: 'historical_v1', source_issue: '26123',
      source_dependency: {snapshot_id: 'a'.repeat(64)}}},
    result: {portfolios: {candidate: portfolio(), control: portfolio()}}});
  const keys = ['one', 'two'];
  const crossPortfolio = {error: '', ready: true, loading: false, busy: false, selected: keys,
    result: {entries: keys.map(entry)}};
  return load([region('crossPortfolioResult', 'updateCrossResult')], {crossPortfolio});
}

test('the calculated result table tips the mean prize column once and charts no second view of it', () => {
  const html = calculationContext().calculationResults();
  assert.match(html, new RegExp(`<span class="prize-expectation-label" title="${TIP}" tabindex="0" aria-description="${TIP}">${LABEL}</span>`));
  assert.equal(count(html, '<span class="prize-expectation-label"'), 1);
  assert.equal(count(html, '<table'), 1);
  assert.doesNotMatch(html, /<svg|<canvas|<img/);
  assert.equal(count(html, 'class="probability-fill'), 4);
  assert.match(html, /不用有限模拟均值估计极罕见大奖/);
});

test('a cross-portfolio comparison tips the same column once on a single table', () => {
  const html = crossContext().crossPortfolioResult();
  assert.match(html, new RegExp(`<span class="prize-expectation-label" title="${TIP}" tabindex="0" aria-description="${TIP}">${LABEL}</span>`));
  assert.equal(count(html, 'class="prize-expectation-label"'), 1);
  assert.equal(count(html, '<table'), 1);
  assert.doesNotMatch(html, /<svg|<canvas|<img/);
  assert.doesNotMatch(html, /probability-fill/);
  assert.match(html, /4\.25 元/);
});
