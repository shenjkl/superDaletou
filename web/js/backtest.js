import {
  apiGet,
  apiPost,
  escapeHtml,
  renderBalls,
  showToast,
  STRATEGY_DESCRIPTIONS,
  strategyLabel,
  STRUCTURE_DESCRIPTIONS,
  structureLabel,
  tip,
} from './api.js';
import { generatorState } from './generator.js';

let currentBt = null;
let btHistory = [];
const btForm = {
  initialized: false,
  strategy: 'balanced',
  structure: 'wheel',
  budget_yuan: 60,
  test_periods: 50,
  use_filters: true,
};

function renderEquityChart(periods) {
  const done = periods.filter((p) => p.status === 'complete');
  if (done.length < 2) return '';
  const vals = done.flatMap((p) => [p.candidate_cum_net, p.control_cum_net]);
  const minV = Math.min(0, ...vals);
  const maxV = Math.max(0, ...vals);
  const span = Math.max(1, maxV - minV);
  const W = 720, H = 200, pad = 28;
  const xAt = (i) => pad + (i / (done.length - 1)) * (W - pad * 2);
  const yAt = (v) => H - pad - ((v - minV) / span) * (H - pad * 2);

  const candPts = done.map((p, i) => `${xAt(i).toFixed(1)},${yAt(p.candidate_cum_net).toFixed(1)}`).join(' ');
  const ctrlPts = done.map((p, i) => `${xAt(i).toFixed(1)},${yAt(p.control_cum_net).toFixed(1)}`).join(' ');
  const zeroY = yAt(0).toFixed(1);

  return `
    <div style="margin:10px 0">
      <svg viewBox="0 0 ${W} ${H}" style="width:100%;max-height:220px;background:var(--surface-alt);border:1px solid var(--border);border-radius:8px">
        <line x1="${pad}" y1="${zeroY}" x2="${W - pad}" y2="${zeroY}" stroke="#94a3b8" stroke-dasharray="4 4"/>
        <polyline fill="none" stroke="#94a3b8" stroke-width="2" points="${ctrlPts}"/>
        <polyline fill="none" stroke="#2563eb" stroke-width="2.5" points="${candPts}"/>
      </svg>
      <div class="muted" style="font-size:12px;display:flex;gap:16px;margin-top:4px">
        <span><strong style="color:#2563eb">━</strong> 所选策略累计净收益</span>
        <span><strong style="color:#94a3b8">━</strong> 同成本均匀随机对照</span>
        <span>0 轴为盈亏平衡线</span>
      </div>
    </div>
  `;
}

export async function mountBacktest(container) {
  if (!btForm.initialized) {
    btForm.strategy = generatorState.strategy;
    btForm.structure = generatorState.structure;
    btForm.budget_yuan = generatorState.budget_yuan;
    btForm.use_filters = Boolean(generatorState.filters?.enabled);
    btForm.initialized = true;
  }
  try {
    const res = await apiGet('/api/backtests');
    btHistory = res.backtests || [];
    if (!currentBt && btHistory.length) {
      currentBt = await apiGet(`/api/backtests/${btHistory[0].id}`);
    }
  } catch (err) {
    showToast(err.message, true);
  }
  renderBacktest(container);
}

function renderBacktest(container) {
  const st = generatorState;
  const bt = currentBt;
  let reportHtml = '<div class="card muted">选择策略与期数点击“开始滚动回测”，即可在真实历史开奖与实际奖金表上检验表现。</div>';

  if (bt && bt.summary) {
    const s = bt.summary;
    const c = s.candidate;
    const r = s.control;
    const cfg = bt.config || {};
    const titleLabel = `${strategyLabel(cfg.strategy)} · ${structureLabel(cfg.structure)}`;
    const filterUsed = cfg.filters && cfg.filters.enabled !== false && Object.keys(cfg.filters).length > 0;
    const periodRows = (bt.periods || [])
      .slice()
      .reverse()
      .map((p) => {
        if (p.status !== 'complete') {
          return `<tr><td>${escapeHtml(p.issue)}</td><td class="muted">${escapeHtml(p.draw_date)}</td><td colspan="6" class="muted">跳过：${escapeHtml(p.reason)}</td></tr>`;
        }
        const tiers = Object.entries(p.candidate_tiers || {}).map(([k, v]) => `${k}×${v}`).join(' ') || '-';
        return `<tr>
          <td><strong>${escapeHtml(p.issue)}</strong></td>
          <td class="muted">${escapeHtml(p.draw_date)}</td>
          <td>${renderBalls(p.draw_front, p.draw_back, { small: true })}</td>
          <td class="num">${p.ticket_count}</td>
          <td class="num">${p.candidate_cost}</td>
          <td class="num">${p.candidate_gross}</td>
          <td class="num ${p.candidate_net >= 0 ? 'pos' : 'neg'}">${p.candidate_net}</td>
          <td>${escapeHtml(tiers)}</td>
        </tr>`;
      })
      .join('');

    reportHtml = `
      <div class="card">
        <div class="card-head">
          <div>
            <h3 class="card-title">${escapeHtml(titleLabel)} · ${escapeHtml(s.first_issue)}–${escapeHtml(s.last_issue)}（完成 ${s.completed_periods}/${s.planned_periods} 期）</h3>
            <div class="muted" style="font-size:12px;margin-top:2px">
              回测参数：策略【${escapeHtml(strategyLabel(cfg.strategy))}】 · 结构【${escapeHtml(structureLabel(cfg.structure))}】 · 每期预算 ${cfg.budget_yuan ?? '-'} 元 · 参考窗口 ${cfg.window ?? '-'} 期 · 形态过滤 ${filterUsed ? '已开启' : '未开启'}
            </div>
          </div>
          <span class="tag ${s.net_diff_yuan >= 0 ? 'tag-green' : 'tag-gray'}">相对随机净差额：${s.net_diff_yuan >= 0 ? '+' : ''}${s.net_diff_yuan} 元</span>
        </div>

        <div class="grid-4" style="margin-bottom:12px">
          <div class="stat-box"><div class="stat-label">${tip('策略总投入 / 总税后净收益', '按每期当期真实公布奖金及20%超万元个税扣减后，全部回测期的累计净盈亏')}</div><div class="stat-val ${c.total_net >= 0 ? 'pos' : 'neg'}">${c.total_net} 元</div><div class="stat-sub">总投入 ${c.total_cost} 元 · ROI ${c.roi_pct}%</div></div>
          <div class="stat-box"><div class="stat-label">${tip('随机对照净收益', '每期花费完全相同成本的均匀随机单式在同一批历史开奖下的累计净盈亏')}</div><div class="stat-val ${r.total_net >= 0 ? 'pos' : 'neg'}">${r.total_net} 元</div><div class="stat-sub">总投入 ${r.total_cost} 元 · ROI ${r.roi_pct}%</div></div>
          <div class="stat-box"><div class="stat-label">${tip('中奖期数占比', '在已完成回测的期数中，当期至少中得任意奖级的期数百分比')}</div><div class="stat-val">${c.win_rate_pct}%</div><div class="stat-sub">${c.win_periods} 期中奖（随机 ${r.win_rate_pct}%）</div></div>
          <div class="stat-box"><div class="stat-label">${tip('单期盈利占比', '当期税后奖金高于当期投入成本的期数占比')}</div><div class="stat-val">${c.profit_rate_pct}%</div><div class="stat-sub">${c.profit_periods} 期盈利（随机 ${r.profit_rate_pct}%）</div></div>
        </div>

        <div class="muted" style="font-size:12px;margin-bottom:8px">
          策略各奖级命中：${Object.entries(c.tier_counts || {}).map(([k, v]) => `${k} ${v}注`).join(' / ') || '无'}
          ｜ 随机对照：${Object.entries(r.tier_counts || {}).map(([k, v]) => `${k} ${v}注`).join(' / ') || '无'}
        </div>

        ${renderEquityChart(bt.periods || [])}

        <div class="table-wrap" style="max-height:380px;overflow-y:auto">
          <table>
            <thead><tr>
              <th>${tip('期号', '被回测的历史开奖期号（生成号码时严格未读取该期及未来期数据）', false)}</th>
              <th>${tip('日期', '该期官方开奖日期', false)}</th>
              <th>${tip('开奖号码', '当期真实开出的前区+后区号码', false)}</th>
              <th class="num">${tip('注数', '当期生成的实际注数', false)}</th>
              <th class="num">${tip('成本', '当期投入金额（元）', false)}</th>
              <th class="num">${tip('奖金', '按当期公布奖级计算的税前总奖金（元）', false)}</th>
              <th class="num">${tip('净收益', '税后奖金减去当期投入成本（元）', false)}</th>
              <th>${tip('命中奖级', '当期命中的所有奖级及注数', false)}</th>
            </tr></thead>
            <tbody>${periodRows}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  const histList = btHistory
    .slice(0, 8)
    .map(
      (b) => {
        const bLabel = b.config ? `${strategyLabel(b.config.strategy)} · ${structureLabel(b.config.structure)}` : b.name;
        return `<button type="button" class="btn btn-sm" data-btid="${escapeHtml(b.id)}">${escapeHtml(bLabel)} (${b.summary.completed_periods}期 · 净${b.summary.candidate.total_net}元)</button>`;
      },
    )
    .join(' ');

  container.innerHTML = `
    <div class="card">
      <div class="card-head"><h3 class="card-title">滚动历史回测配置（严格只用当期之前数据，无未来泄露）</h3></div>
      <form id="bt-form" class="grid-4" style="align-items:end">
        <div class="form-group" style="margin:0">
          <label class="form-label">${tip('回测策略', '逐期重放所选策略的选号权重并同时生成同成本随机组进行公平对比')}</label>
          <select id="bt-strategy">
            <option value="balanced" ${btForm.strategy === 'balanced' ? 'selected' : ''}>温号+遗漏均衡</option>
            <option value="hot" ${btForm.strategy === 'hot' ? 'selected' : ''}>近期热号加权</option>
            <option value="cold" ${btForm.strategy === 'cold' ? 'selected' : ''}>高遗漏冷号回补</option>
            <option value="anti_popular" ${btForm.strategy === 'anti_popular' ? 'selected' : ''}>避热防撞车</option>
            <option value="random" ${btForm.strategy === 'random' ? 'selected' : ''}>均匀随机</option>
          </select>
        </div>
        <div class="form-group" style="margin:0">
          <label class="form-label">${tip('投注结构', '回测每期使用的组注结构（单式/旋转矩阵缩水/复式/胆拖）')}</label>
          <select id="bt-structure">
            <option value="singles" ${btForm.structure === 'singles' ? 'selected' : ''}>分散单式</option>
            <option value="wheel" ${btForm.structure === 'wheel' ? 'selected' : ''}>旋转矩阵缩水</option>
            <option value="compound" ${btForm.structure === 'compound' ? 'selected' : ''}>复式</option>
            <option value="dantuo" ${btForm.structure === 'dantuo' ? 'selected' : ''}>胆拖</option>
          </select>
        </div>
        <div class="form-group" style="margin:0">
          <label class="form-label">${tip('每期预算 (元) / 回测期数', '左侧为每期预算上限，右侧为往前回溯检验最近多少期含官方奖金记录的开奖')}</label>
          <div style="display:flex;gap:6px">
            <input type="number" id="bt-budget" min="2" max="5000" value="${btForm.budget_yuan}">
            <input type="number" id="bt-periods" min="5" max="300" value="${btForm.test_periods}">
          </div>
        </div>
        <div class="form-group" style="margin:0;display:flex;gap:8px;align-items:center">
          <label style="font-size:12px"><input type="checkbox" id="bt-use-filters" ${btForm.use_filters ? 'checked' : ''}> 套用当前形态过滤</label>
          <button type="submit" class="btn btn-primary" id="btn-run-bt">开始回测</button>
        </div>
      </form>
      ${histList ? `<div style="margin-top:12px;display:flex;gap:6px;flex-wrap:wrap;align-items:center"><span class="muted" style="font-size:12px">历史回测记录：</span>${histList}</div>` : ''}
      <div id="bt-strategy-structure-desc" class="muted" style="margin-top:10px;background:var(--surface-alt);border:1px solid var(--border);border-radius:7px;padding:8px 10px;font-size:12px;line-height:1.5">
        <strong>${escapeHtml(strategyLabel(btForm.strategy))}：</strong>${escapeHtml(STRATEGY_DESCRIPTIONS[btForm.strategy] || '')}
        <span style="margin:0 8px">｜</span>
        <strong>${escapeHtml(structureLabel(btForm.structure))}：</strong>${escapeHtml(STRUCTURE_DESCRIPTIONS[btForm.structure] || '')}
      </div>
    </div>
    ${reportHtml}
  `;

  const updateBtDesc = () => {
    btForm.strategy = container.querySelector('#bt-strategy').value;
    btForm.structure = container.querySelector('#bt-structure').value;
    const descEl = container.querySelector('#bt-strategy-structure-desc');
    if (descEl) {
      descEl.innerHTML = `<strong>${escapeHtml(strategyLabel(btForm.strategy))}：</strong>${escapeHtml(STRATEGY_DESCRIPTIONS[btForm.strategy] || '')}<span style="margin:0 8px">｜</span><strong>${escapeHtml(structureLabel(btForm.structure))}：</strong>${escapeHtml(STRUCTURE_DESCRIPTIONS[btForm.structure] || '')}`;
    }
  };
  container.querySelector('#bt-strategy').addEventListener('change', updateBtDesc);
  container.querySelector('#bt-structure').addEventListener('change', updateBtDesc);

  container.querySelector('#bt-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    btForm.strategy = container.querySelector('#bt-strategy').value;
    btForm.structure = container.querySelector('#bt-structure').value;
    btForm.budget_yuan = Number(container.querySelector('#bt-budget').value);
    btForm.test_periods = Number(container.querySelector('#bt-periods').value);
    btForm.use_filters = container.querySelector('#bt-use-filters').checked;
    const btn = container.querySelector('#btn-run-bt');
    btn.disabled = true;
    btn.textContent = '回测计算中...';
    try {
      const payload = {
        strategy: btForm.strategy,
        structure: btForm.structure,
        budget_yuan: btForm.budget_yuan,
        test_periods: btForm.test_periods,
        window: st.window,
        additional: st.additional,
        front_count: st.front_count,
        back_count: st.back_count,
        guarantee: st.guarantee,
        only_with_prizes: true,
        filters: btForm.use_filters ? st.filters : {},
      };
      currentBt = await apiPost('/api/backtest', payload);
      const listRes = await apiGet('/api/backtests');
      btHistory = listRes.backtests || [];
      renderBacktest(container);
      showToast('滚动回测完成');
    } catch (err) {
      showToast(err.message, true);
      btn.disabled = false;
      btn.textContent = '开始回测';
    }
  });

  container.querySelectorAll('[data-btid]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        currentBt = await apiGet(`/api/backtests/${btn.dataset.btid}`);
        renderBacktest(container);
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });
}
