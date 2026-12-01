import { apiGet, escapeHtml, pad2, renderBalls, showToast, tip } from './api.js';

let currentWindow = 100;
let sortField = 'number';
let sortDesc = false;
let lastReport = null;

function weekdayLabel(dateStr) {
  if (!dateStr) return '';
  const dt = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(dt.getTime())) return '';
  return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][dt.getDay()];
}

function heatTag(heat) {
  if (heat === 'hot') return '<span class="tag tag-hot">热</span>';
  if (heat === 'cold') return '<span class="tag tag-cold">冷</span>';
  return '<span class="tag tag-warm">温</span>';
}

function renderDistBars(title, items) {
  const maxPct = Math.max(1, ...items.map((x) => x.pct));
  const rows = items
    .map(
      (x) => `<div class="bar-row">
        <span>${escapeHtml(x.label)}</span>
        <div class="bar-track"><div class="bar-fill" style="width:${(100 * x.pct / maxPct).toFixed(1)}%"></div></div>
        <span class="num muted">${x.count}期 (${x.pct}%)</span>
      </div>`,
    )
    .join('');
  return `<div class="card"><div class="card-head"><h3 class="card-title">${escapeHtml(title)}</h3></div>${rows}</div>`;
}

function sortStats(list) {
  return [...list].sort((a, b) => {
    const va = a[sortField];
    const vb = b[sortField];
    return sortDesc ? vb - va : va - vb;
  });
}

export async function mountAnalytics(container, onApplyRecommended) {
  container.innerHTML = '<div class="card">正在加载统计数据...</div>';
  try {
    lastReport = await apiGet(`/api/analytics?window=${currentWindow}`);
    renderAnalytics(container, onApplyRecommended);
  } catch (err) {
    container.innerHTML = `<div class="card neg">加载失败：${escapeHtml(err.message)}</div>`;
  }
}

function renderAnalytics(container, onApplyRecommended) {
  const r = lastReport;
  if (!r || r.empty) {
    container.innerHTML = '<div class="card">暂无开奖数据，请先点击左侧“联网同步最新开奖”。</div>';
    return;
  }
  const s = r.summary;
  const rf = r.recommended_filters;
  const frontRows = sortStats(r.front_stats)
    .map(
      (x) => `<tr>
        <td><span class="ball ball-front ball-sm">${pad2(x.number)}</span></td>
        <td class="num">${x.count}</td>
        <td class="num">${x.freq_pct}%</td>
        <td class="num"><strong>${x.current_omission}</strong></td>
        <td class="num">${x.avg_omission}</td>
        <td class="num">${x.max_omission}</td>
        <td>${heatTag(x.heat)}</td>
        <td>${x.recent_hits.map((h) => (h ? '<span style="color:var(--red)">●</span>' : '<span class="muted">·</span>')).join(' ')}</td>
      </tr>`,
    )
    .join('');

  const backRows = sortStats(r.back_stats)
    .map(
      (x) => `<tr>
        <td><span class="ball ball-back ball-sm">${pad2(x.number)}</span></td>
        <td class="num">${x.count}</td>
        <td class="num">${x.freq_pct}%</td>
        <td class="num"><strong>${x.current_omission}</strong></td>
        <td class="num">${x.avg_omission}</td>
        <td class="num">${x.max_omission}</td>
        <td>${heatTag(x.heat)}</td>
      </tr>`,
    )
    .join('');

  const recentDrawRows = r.recent_draws
    .map(
      (d) => `<tr>
        <td><strong>${escapeHtml(d.issue)}</strong></td>
        <td class="muted">${escapeHtml(d.draw_date)} ${weekdayLabel(d.draw_date)}</td>
        <td>${renderBalls(d.front, d.back, { small: true })}</td>
        <td class="num">${d.sum}</td>
        <td class="num">${d.span}</td>
        <td>${escapeHtml(d.odd_even)}</td>
        <td>${escapeHtml(d.big_small)}</td>
        <td>${escapeHtml(d.zone)}</td>
        <td class="num">${d.consecutives}</td>
        <td class="num">${d.ac}</td>
        <td class="num">${d.repeat === null ? '-' : d.repeat}</td>
      </tr>`,
    )
    .join('');

  container.innerHTML = `
    <div class="card">
      <div class="card-head">
        <div>
          <h3 class="card-title">分析窗口：最近 ${r.window} 期（${escapeHtml(r.first_issue)} – ${escapeHtml(r.last_issue)}，库内总计 ${r.total_available} 期）</h3>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <select id="analytics-window" style="width:auto">
            ${[30, 50, 100, 200, 500, 3000].map((w) => `<option value="${w}" ${currentWindow === w ? 'selected' : ''}>${w === 3000 ? '全部历史' : `近 ${w} 期`}</option>`).join('')}
          </select>
          <select id="analytics-sort" style="width:auto">
            <option value="number:0" ${sortField === 'number' ? 'selected' : ''}>按球号升序</option>
            <option value="count:1" ${sortField === 'count' && sortDesc ? 'selected' : ''}>按出现次数降序(热)</option>
            <option value="current_omission:1" ${sortField === 'current_omission' && sortDesc ? 'selected' : ''}>按当前遗漏降序(冷)</option>
          </select>
          <button class="btn btn-primary btn-sm" id="btn-apply-rec">带入 80% 常规形态去选号</button>
        </div>
      </div>
      <div class="grid-4">
        <div class="stat-box"><div class="stat-label">${tip('前区和值均值 / 80%区间', '每期5个前区号码之和的平均值；P10–P90 表示窗口内中间80%开奖期数落在此和值区间')}</div><div class="stat-val">${s.sum_mean}</div><div class="stat-sub">P10–P90：${s.sum_p10} ~ ${s.sum_p90}</div></div>
        <div class="stat-box"><div class="stat-label">${tip('前区跨度均值 / 80%区间', '前区最大号码减去最小号码的差值，反映号码整体分散程度（跨度越大越分散）')}</div><div class="stat-val">${s.span_mean}</div><div class="stat-sub">P10–P90：${s.span_p10} ~ ${s.span_p90}</div></div>
        <div class="stat-box"><div class="stat-label">${tip('推荐奇偶比 / 大小比', '窗口内覆盖约80%开奖期数的常见奇数个数与大号（>=18）个数取值，可用于过滤极端偏态')}</div><div class="stat-val">${rf.odd_counts.join('/')} 奇</div><div class="stat-sub">大号(>=18)：${rf.big_counts.join('/')} 个</div></div>
        <div class="stat-box"><div class="stat-label">${tip('常规连号与 AC 建议', 'AC值为两两差值种类数减4（0~6，越高越分散不规律）；连号指相邻整数对数（如18,19算1组）')}</div><div class="stat-val">AC >= ${rf.min_ac}</div><div class="stat-sub">连号 <= ${rf.max_consecutive} 组，覆盖 >= ${rf.zone_non_empty_min} 区</div></div>
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-head"><h3 class="card-title">前区 01–35 频次与遗漏</h3></div>
        <div class="table-wrap" style="max-height:460px;overflow-y:auto">
          <table>
            <thead><tr>
              <th>${tip('号', '前区球号（01–35）', false)}</th>
              <th class="num">${tip('次数', '当前分析窗口内该号码开出的总期数', false)}</th>
              <th class="num">${tip('频率', '出现次数 ÷ 窗口总期数；前区单号理论平均频率约为 14.3%（5/35）', false)}</th>
              <th class="num">${tip('当前遗漏', '距离上一次开出已经连续未中的期数；0 表示最新一期刚开出', false)}</th>
              <th class="num">${tip('均遗漏', '窗口内各次开出之间平均间隔的期数（前区理论平均约为 6.0 期）', false)}</th>
              <th class="num">${tip('最大遗漏', '当前窗口内该号码连续未开出的最长间隔期数纪录', false)}</th>
              <th>${tip('冷热', '按窗口内出现次数的30%/70%分位及理论期望划分：热(偏高频)、温(正常)、冷(偏低频)', false)}</th>
              <th>${tip('近15期走势', '从左到右代表最近15期开奖（最右为最新一期），红点=当期开出，灰点=未开出', false)}</th>
            </tr></thead>
            <tbody>${frontRows}</tbody>
          </table>
        </div>
      </div>
      <div>
        <div class="card">
          <div class="card-head"><h3 class="card-title">后区 01–12 频次与遗漏</h3></div>
          <div class="table-wrap">
            <table>
              <thead><tr>
                <th>${tip('号', '后区球号（01–12）', false)}</th>
                <th class="num">${tip('次数', '当前分析窗口内该号码开出的总期数', false)}</th>
                <th class="num">${tip('频率', '出现次数 ÷ 窗口总期数；后区单号理论平均频率约为 16.7%（2/12）', false)}</th>
                <th class="num">${tip('当前遗漏', '距离上一次开出已经连续未中的期数；0 表示最新一期刚开出', false)}</th>
                <th class="num">${tip('均遗漏', '窗口内各次开出之间平均间隔的期数（后区理论平均约为 5.0 期）', false)}</th>
                <th class="num">${tip('最大遗漏', '当前窗口内该号码连续未开出的最长间隔期数纪录', false)}</th>
                <th>${tip('冷热', '按窗口内出现次数的30%/70%分位及理论期望划分：热(偏高频)、温(正常)、冷(偏低频)', false)}</th>
              </tr></thead>
              <tbody>${backRows}</tbody>
            </table>
          </div>
        </div>
        <div class="grid-2">
          ${renderDistBars('奇偶比分布', r.distributions.odd_even)}
          ${renderDistBars('大小比分布 (>=18为大)', r.distributions.big_small)}
        </div>
      </div>
    </div>

    <div class="grid-3">
      ${renderDistBars('三区比分布 (1-12/13-23/24-35)', r.distributions.zones)}
      ${renderDistBars('连号组数分布', r.distributions.consecutives)}
      ${renderDistBars('上期重号分布', r.distributions.repeats)}
    </div>

    <div class="card">
      <div class="card-head"><h3 class="card-title">最近 20 期开奖与形态明细</h3></div>
      <div class="table-wrap">
        <table>
          <thead><tr>
            <th>${tip('期号', '大乐透官方开奖期号（5位数字）', false)}</th>
            <th>${tip('开奖日期', '官方公布开奖的日期', false)}</th>
            <th>${tip('开奖号码', '红色为前区5码，蓝色为后区2码', false)}</th>
            <th class="num">${tip('和值', '5个前区号码相加之和，通常集中于 60–120 之间', false)}</th>
            <th class="num">${tip('跨度', '前区最大号减最小号，反映号码首尾跨幅', false)}</th>
            <th>${tip('奇偶', '前区奇数个数 : 偶数个数（如 3:2）', false)}</th>
            <th>${tip('大小', '前区大号(>=18)个数 : 小号(<=17)个数', false)}</th>
            <th>${tip('三区', '前区一区(01–12)、二区(13–23)、三区(24–35)各自包含的号码个数', false)}</th>
            <th class="num">${tip('连号', '前区中数值相邻（差1）的号码对数，如 [18,19,20] 计为2组连号', false)}</th>
            <th class="num">${tip('AC', '算术复杂度：5个前区号所有正差值去重个数减去4，范围0–6，越高越离散', false)}</th>
            <th class="num">${tip('重号', '与上一期开奖前区号码相同的个数', false)}</th>
          </tr></thead>
          <tbody>${recentDrawRows}</tbody>
        </table>
      </div>
    </div>
  `;

  container.querySelector('#analytics-window').addEventListener('change', (e) => {
    currentWindow = Number(e.target.value);
    mountAnalytics(container, onApplyRecommended);
  });
  container.querySelector('#analytics-sort').addEventListener('change', (e) => {
    const [f, d] = e.target.value.split(':');
    sortField = f;
    sortDesc = d === '1';
    renderAnalytics(container, onApplyRecommended);
  });
  container.querySelector('#btn-apply-rec').addEventListener('click', () => {
    onApplyRecommended(r.recommended_filters);
    showToast('已套用历史 80% 常规形态过滤条件到选号页');
  });
}
