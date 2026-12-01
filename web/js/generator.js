import {
  apiGet,
  apiPost,
  escapeHtml,
  pad2,
  renderBalls,
  showToast,
  STRATEGY_DESCRIPTIONS,
  strategyLabel,
  STRUCTURE_DESCRIPTIONS,
  structureLabel,
  tip,
} from './api.js';

const frontMarks = new Map(); // number -> 'dan' | 'pool' | 'kill'
const backMarks = new Map();

export const generatorState = {
  strategy: 'balanced',
  structure: 'wheel',
  window: 100,
  budget_yuan: 60,
  additional: false,
  front_count: 9,
  back_count: 3,
  front_drag_count: 6,
  back_drag_count: 3,
  guarantee: 4,
  wheel_full_back: false,
  maximize_coverage: true,
  seed: 20261125,
  filters: {
    enabled: true,
    sum_min: 65,
    sum_max: 118,
    span_min: 14,
    span_max: 32,
    odd_counts: [2, 3],
    big_counts: [2, 3],
    max_consecutive: 2,
    min_ac: 4,
    zone_non_empty_min: 2,
    no_all_birthday: true,
  },
  lastResult: null,
  targetIssue: '',
  lastAutoIssue: '',
  healthInfo: null,
  scheduleInfo: null,
};

export function applyRecommendedFiltersToGenerator(rf) {
  generatorState.filters = {
    ...generatorState.filters,
    enabled: true,
    sum_min: rf.sum_min,
    sum_max: rf.sum_max,
    span_min: rf.span_min,
    span_max: rf.span_max,
    odd_counts: rf.odd_counts,
    big_counts: rf.big_counts,
    max_consecutive: rf.max_consecutive,
    min_ac: rf.min_ac,
    zone_non_empty_min: rf.zone_non_empty_min,
  };
}

function cycleMark(map, n, maxDan) {
  const cur = map.get(n);
  if (!cur) {
    const danCount = [...map.values()].filter((v) => v === 'dan').length;
    map.set(n, danCount < maxDan ? 'dan' : 'pool');
  } else if (cur === 'dan') {
    map.set(n, 'pool');
  } else if (cur === 'pool') {
    map.set(n, 'kill');
  } else {
    map.delete(n);
  }
}

function formatStrategyStructureDesc(strategy, structure) {
  const sDesc = STRATEGY_DESCRIPTIONS[strategy] || '';
  const stDesc = STRUCTURE_DESCRIPTIONS[structure] || '';
  return `<div><strong>${escapeHtml(strategyLabel(strategy))}：</strong>${escapeHtml(sDesc)}</div><div style="margin-top:4px"><strong>${escapeHtml(structureLabel(structure))}：</strong>${escapeHtml(stDesc)}</div>`;
}

function formatScheduleHtml(info, nextIssue) {
  if (!info) return '<span class="muted">正在识别开奖时间...</span>';
  if (!info.valid) return `<span class="muted">${escapeHtml(info.message || '请输入 5 位数字期号')}</span>`;
  if (info.status === 'drawn') {
    return `<span class="neg">第 ${escapeHtml(info.issue)} 期已于 <strong>${escapeHtml(info.formatted_date)}（${escapeHtml(info.weekday)}）${escapeHtml(info.draw_time)}</strong> 开奖${nextIssue ? `，建议改为 ${escapeHtml(nextIssue)}` : ''}</span>`;
  }
  return `预计开奖时间：<strong style="color:var(--primary)">${escapeHtml(info.formatted_date)}（${escapeHtml(info.weekday)}）${escapeHtml(info.draw_time)} 开奖</strong> <span class="muted">（${escapeHtml(info.sale_cutoff)} 停售）</span>`;
}

function quickEstimateSchedule(issue, healthInfo) {
  const clean = String(issue || '').trim();
  if (!/^\d{5}$/.test(clean)) return { valid: false, message: '请输入 5 位数字期号（如 26136）' };
  const latest = healthInfo?.latest_draw;
  if (!latest) return null;
  if (clean === latest.issue) {
    const dt = new Date(`${latest.draw_date}T00:00:00`);
    const wd = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][dt.getDay()];
    return {
      valid: true,
      status: 'drawn',
      issue: clean,
      formatted_date: `${dt.getFullYear()}年${dt.getMonth() + 1}月${dt.getDate()}日`,
      weekday: wd,
      draw_time: '21:25',
    };
  }
  const targetYy = Number(clean.slice(0, 2));
  const targetSeq = Number(clean.slice(2));
  const lastYy = Number(latest.issue.slice(0, 2));
  const lastSeq = Number(latest.issue.slice(2));
  if (targetYy === lastYy && targetSeq > lastSeq && targetSeq - lastSeq <= 150) {
    const cur = new Date(`${latest.draw_date}T00:00:00`);
    for (let i = 0; i < targetSeq - lastSeq; i++) {
      cur.setDate(cur.getDate() + 1);
      while (![1, 3, 6].includes(cur.getDay())) cur.setDate(cur.getDate() + 1);
    }
    const wd = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][cur.getDay()];
    return {
      valid: true,
      status: 'estimated',
      issue: clean,
      formatted_date: `${cur.getFullYear()}年${cur.getMonth() + 1}月${cur.getDate()}日`,
      weekday: wd,
      draw_time: '21:25',
      sale_cutoff: '21:00',
    };
  }
  return null;
}

let scheduleTimer = null;
async function refreshScheduleForIssue(container, issue) {
  const hintEl = container.querySelector('#g-target-hint');
  const nextIssue = generatorState.healthInfo?.next_draw?.issue || '';
  const instant = quickEstimateSchedule(issue, generatorState.healthInfo);
  if (instant && hintEl) {
    generatorState.scheduleInfo = instant;
    hintEl.innerHTML = formatScheduleHtml(instant, nextIssue);
  }
  clearTimeout(scheduleTimer);
  scheduleTimer = setTimeout(async () => {
    try {
      const data = await apiGet(`/api/issue-schedule?issue=${encodeURIComponent(issue)}`);
      if (generatorState.targetIssue !== issue) return;
      generatorState.scheduleInfo = data;
      const el = container.querySelector('#g-target-hint');
      if (el) el.innerHTML = formatScheduleHtml(data, nextIssue);
    } catch {
      // keep instant estimate if request fails
    }
  }, instant ? 180 : 80);
}

export function mountGenerator(container, healthInfo) {
  generatorState.healthInfo = healthInfo || null;
  const nextIssue = healthInfo?.next_draw?.issue || (healthInfo?.last_issue ? String(Number(healthInfo.last_issue) + 1).padStart(5, '0') : '');
  const latestIssue = healthInfo?.last_issue || '';
  if (
    nextIssue &&
    (!generatorState.targetIssue ||
      generatorState.targetIssue === generatorState.lastAutoIssue ||
      (latestIssue && generatorState.targetIssue <= latestIssue))
  ) {
    generatorState.targetIssue = nextIssue;
    generatorState.lastAutoIssue = nextIssue;
  }
  generatorState.scheduleInfo = quickEstimateSchedule(generatorState.targetIssue, healthInfo);
  renderGenerator(container);
  if (generatorState.targetIssue) {
    refreshScheduleForIssue(container, generatorState.targetIssue);
  }
}

function renderChips(size, map) {
  return Array.from({ length: size }, (_, i) => i + 1)
    .map((n) => {
      const m = map.get(n);
      const cls = m ? `mode-${m}` : '';
      return `<button type="button" class="num-chip ${cls}" data-num="${n}">${pad2(n)}</button>`;
    })
    .join('');
}

function collectMarked(map) {
  const dan = [], pool = [], kill = [];
  for (const [n, m] of map.entries()) {
    if (m === 'dan') dan.push(n);
    else if (m === 'pool') pool.push(n);
    else if (m === 'kill') kill.push(n);
  }
  return { dan: dan.sort((a, b) => a - b), pool: pool.sort((a, b) => a - b), kill: kill.sort((a, b) => a - b) };
}

function renderGenerator(container) {
  const st = generatorState;
  const f = st.filters;
  const fm = collectMarked(frontMarks);
  const bm = collectMarked(backMarks);
  const nextDraw = st.healthInfo?.next_draw;
  const issueScheduleHint = formatScheduleHtml(
    st.scheduleInfo || quickEstimateSchedule(st.targetIssue, st.healthInfo),
    nextDraw?.issue || '',
  );

  const res = st.lastResult;
  let resultHtml = '<div class="card muted">配置左侧策略、结构与形态过滤后，点击“立即生成与评估方案”。</div>';
  if (res) {
    const c = res.candidate;
    const cm = c.metrics || {};
    const rm = res.control?.metrics || {};
    const wheelInfo = c.pool?.wheel
      ? `<span class="tag tag-green">${escapeHtml(c.pool.wheel.guarantee)} · 覆盖 ${c.pool.wheel.coverage_pct}% · 节省资金 ${c.pool.wheel.saved_pct}%</span>`
      : '';
    const poolSummary = c.pool
      ? `<div class="muted" style="font-size:12px;margin-bottom:10px">
          ${c.pool.front ? `前区号池 (${c.pool.front.length}个): ${c.pool.front.map(pad2).join(' ')}` : ''}
          ${c.pool.front_dan ? `前区胆 (${c.pool.front_dan.map(pad2).join(' ') || '无'}) / 拖 (${c.pool.front_drag.map(pad2).join(' ')})` : ''}
          ｜
          ${c.pool.back ? `后区号池 (${c.pool.back.length}个): ${c.pool.back.map(pad2).join(' ')}` : ''}
          ${c.pool.back_dan ? `后区胆 (${c.pool.back_dan.map(pad2).join(' ') || '无'}) / 拖 (${c.pool.back_drag.map(pad2).join(' ')})` : ''}
        </div>`
      : '';

    const ticketRows = c.tickets
      .slice(0, 100)
      .map(
        (t, idx) => `<tr>
          <td class="num muted">${idx + 1}</td>
          <td>${renderBalls(t.front, t.back, { small: true })}</td>
          <td class="num">${t.front.reduce((a, b) => a + b, 0)}</td>
          <td class="num">${t.front.filter((x) => x % 2 === 1).length}:${t.front.filter((x) => x % 2 === 0).length}</td>
          <td>${t.additional ? '<span class="tag tag-hot">追加(3元)</span>' : '<span class="tag tag-gray">基本(2元)</span>'}</td>
        </tr>`,
      )
      .join('');

    resultHtml = `
      <div class="card">
        <div class="card-head">
          <div>
            <h3 class="card-title">生成方案：${escapeHtml(strategyLabel(res.strategy))} · ${escapeHtml(structureLabel(res.structure))}（共 ${c.meta.ticket_count} 注 · 需 ${c.meta.cost_yuan} 元） ${wheelInfo}</h3>
            <div class="muted" style="font-size:12px;margin-top:2px">
              号池覆盖：前区 ${c.meta.front_coverage}/35 · 后区 ${c.meta.back_coverage}/12
              ${c.meta.filter_rejected ? ` · 过滤淘汰 ${c.meta.filter_rejected} 注` : ''}
            </div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn btn-sm" id="btn-copy-tickets">复制全部号码</button>
            <button class="btn btn-primary btn-sm" id="btn-save-plan">保存到我的方案</button>
          </div>
        </div>
        ${poolSummary}

        <div class="grid-4" style="margin-bottom:14px">
          <div class="stat-box">
            <div class="stat-label">${tip('中任意奖概率', '基于当前公布奖金模拟2万次随机开奖，本组方案至少中得任意一个奖级的概率')}</div>
            <div class="stat-val">${cm.p_any_prize_pct ?? '-'}%</div>
            <div class="stat-sub">同成本随机：${rm.p_any_prize_pct ?? '-'}%</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">${tip('整期回本概率', '税后总奖金大于或等于本组方案总投入金额的概率')}</div>
            <div class="stat-val">${cm.p_break_even_pct ?? '-'}%</div>
            <div class="stat-sub">同成本随机：${rm.p_break_even_pct ?? '-'}%</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">${tip('整期净盈利概率', '税后总奖金严格大于本组方案投入成本（即净赚>0元）的概率')}</div>
            <div class="stat-val">${cm.p_profit_pct ?? '-'}%</div>
            <div class="stat-sub">同成本随机：${rm.p_profit_pct ?? '-'}%</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">${tip('不同组合覆盖 / 期望毛奖', '去重后的独立组合注数（决定一等奖覆盖率）及按精确组合概率计算的税前理论均值')}</div>
            <div class="stat-val">${cm.unique_combinations ?? c.meta.ticket_count} 组</div>
            <div class="stat-sub">税前均值 ${cm.mean_gross_yuan ?? '-'} 元</div>
          </div>
        </div>

        <div class="table-wrap" style="max-height:460px;overflow-y:auto">
          <table>
            <thead><tr>
              <th class="num">${tip('#', '注数序号', false)}</th>
              <th>${tip('组合号码', '每注具体的前区5码与后区2码组合', false)}</th>
              <th class="num">${tip('和值', '该注5个前区号码之和', false)}</th>
              <th class="num">${tip('奇偶', '该注前区奇数个数 : 偶数个数', false)}</th>
              <th>${tip('投注方式', '基本投注每注2元；追加每注3元（仅一二等奖增加80%）', false)}</th>
            </tr></thead>
            <tbody>${ticketRows}</tbody>
          </table>
          ${c.tickets.length > 100 ? `<p class="muted" style="font-size:12px;margin:8px 0 0">仅展示前 100 注（共 ${c.tickets.length} 注），复制或保存包含全部注数。</p>` : ''}
        </div>
      </div>
    `;
  }

  container.innerHTML = `
    <div class="split-layout">
      <div class="card">
        <div class="card-head"><h3 class="card-title">选号与优化参数</h3></div>
        <form id="gen-form">
          <div class="form-row">
            <div class="form-group">
              <label class="form-label">${tip('目标期号', '输入任意期号后下方将实时显示对应开奖日期（已开奖显示实际开奖日，未来期按每周一、三、六 21:25 推算）')}</label>
              <input type="text" id="g-target" value="${escapeHtml(st.targetIssue)}" placeholder="如 26136">
            </div>
            <div class="form-group">
              <label class="form-label">${tip('预算上限 (元)', '本组方案允许花费的最大金额，单注2元（追加3元），程序不会超支')}</label>
              <input type="number" id="g-budget" min="2" max="50000" value="${st.budget_yuan}">
            </div>
          </div>
          <div id="g-target-hint" style="background:var(--surface-alt);border:1px solid var(--border);border-radius:7px;padding:7px 10px;font-size:12px;margin-bottom:12px">${issueScheduleHint}</div>

          <div class="form-row">
            <div class="form-group">
              <label class="form-label">${tip('选号策略', '决定未锁定号码的抽样权重偏好：均衡(热温+遗漏回补)、热号、冷号、避热防撞车或随机')}</label>
              <select id="g-strategy">
                <option value="balanced" ${st.strategy === 'balanced' ? 'selected' : ''}>温号+遗漏均衡 (推荐)</option>
                <option value="hot" ${st.strategy === 'hot' ? 'selected' : ''}>近期热号加权</option>
                <option value="cold" ${st.strategy === 'cold' ? 'selected' : ''}>高遗漏冷号回补</option>
                <option value="anti_popular" ${st.strategy === 'anti_popular' ? 'selected' : ''}>避热防撞车 (减少分奖)</option>
                <option value="random" ${st.strategy === 'random' ? 'selected' : ''}>均匀随机对照</option>
              </select>
            </div>
            <div class="form-group">
              <label class="form-label">${tip('组合结构', '旋转矩阵用少量注数保底大号池命中；胆拖可自由定胆；复式全展开；分散单式尽量减少注间重复号')}</label>
              <select id="g-structure">
                <option value="wheel" ${st.structure === 'wheel' ? 'selected' : ''}>旋转矩阵缩水 (保底中小奖)</option>
                <option value="dantuo" ${st.structure === 'dantuo' ? 'selected' : ''}>自由胆拖</option>
                <option value="compound" ${st.structure === 'compound' ? 'selected' : ''}>自由复式</option>
                <option value="singles" ${st.structure === 'singles' ? 'selected' : ''}>分散单式 (覆盖最大化)</option>
              </select>
            </div>
          </div>
          <div id="g-strategy-structure-desc" class="muted" style="background:var(--surface-alt);border:1px solid var(--border);border-radius:7px;padding:8px 10px;font-size:12px;line-height:1.5;margin-bottom:12px">${formatStrategyStructureDesc(st.strategy, st.structure)}</div>

          <div class="form-row">
            <div class="form-group">
              <label class="form-label">${tip('参考窗口期数', '计算热号、冷号和遗漏权重时往前回溯的历史开奖期数')}</label>
              <input type="number" id="g-window" min="10" max="2000" value="${st.window}">
            </div>
            <div class="form-group">
              <label class="form-label">${tip('随机种子', '固定整数种子可保证同参数下每次生成一模一样的结果；换一个数字即可重新随机抽样')}</label>
              <input type="number" id="g-seed" min="0" value="${st.seed}">
            </div>
          </div>

          ${st.structure === 'compound' || st.structure === 'wheel' ? `
          <div class="form-row">
            <div class="form-group">
              <label class="form-label">${tip(st.structure === 'wheel' ? '缩水前区池 (6–16个)' : '复式前区个数 (5–15)', '若未在下方手动点选蓝球入池，系统将按所选策略自动挑出该数量的前区备选池')}</label>
              <input type="number" id="g-fcnt" min="5" max="16" value="${st.front_count}">
            </div>
            <div class="form-group">
              <label class="form-label">${tip('后区个数 (2–12)', '后区备选号个数；若未手动勾选后区池，系统自动按策略挑出')}</label>
              <input type="number" id="g-bcnt" min="2" max="12" value="${st.back_count}">
            </div>
          </div>` : ''}

          ${st.structure === 'wheel' ? `
          <div class="form-row">
            <div class="form-group">
              <label class="form-label">${tip('缩水保奖目标', '当开奖5个前区号全部落入你选定的前区池时，保证至少有一注命中4个(中5保4)或3个(中5保3)')}</label>
              <select id="g-guarantee">
                <option value="4" ${st.guarantee === 4 ? 'selected' : ''}>中5保4 (高保底)</option>
                <option value="3" ${st.guarantee === 3 ? 'selected' : ''}>中5保3 (极省注数)</option>
              </select>
            </div>
            <div class="form-group" style="display:flex;align-items:end;padding-bottom:6px">
              <label>${tip('后区全排列配对', '勾选后每注前区缩水结果都配对全部后区2码组合（注数翻倍）；不勾选则轮转配对以省钱', false)} <input type="checkbox" id="g-wheel-full-back" ${st.wheel_full_back ? 'checked' : ''}></label>
            </div>
          </div>` : ''}

          ${st.structure === 'dantuo' ? `
          <div class="form-row">
            <div class="form-group">
              <label class="form-label">${tip('前区拖码个数', '胆拖中非固定每注必带的备选拖码数量（若已在下方手动点选蓝色池，则优先使用手选拖码）')}</label>
              <input type="number" id="g-fdrag" min="1" max="20" value="${st.front_drag_count}">
            </div>
            <div class="form-group">
              <label class="form-label">${tip('后区拖码个数', '后区拖码数量（后区胆码最多1个，若未设后胆则至少需2个拖码）')}</label>
              <input type="number" id="g-bdrag" min="1" max="12" value="${st.back_drag_count}">
            </div>
          </div>` : ''}

          <div class="form-group">
            <label><input type="checkbox" id="g-additional" ${st.additional ? 'checked' : ''}> ${tip('追加投注（每注3元，仅增强一二等奖）', '每注加1元仅使一、二等奖奖金增加80%，不增加中奖概率且固定小奖金额不变')}</label>
          </div>

          <hr style="border:none;border-top:1px solid var(--border);margin:12px 0">
          <div class="form-group">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
              <span class="form-label" style="margin:0">${tip('自选胆/池/杀号', '点击数字球依次切换状态：红色=胆码(每注必含)，蓝色=指定入池，灰色=杀号(绝不选中)，默认=交给策略自动选')}</span>
              <button type="button" class="btn btn-sm" id="btn-clear-marks">清空</button>
            </div>
            <div class="muted" style="font-size:11px;margin-bottom:4px">前区（胆 ${fm.dan.length}/4 · 池 ${fm.pool.length} · 杀 ${fm.kill.length}）：</div>
            <div class="chip-grid" id="front-chips">${renderChips(35, frontMarks)}</div>
            <div class="muted" style="font-size:11px;margin:8px 0 4px">后区（胆 ${bm.dan.length}/1 · 池 ${bm.pool.length} · 杀 ${bm.kill.length}）：</div>
            <div class="chip-grid" id="back-chips">${renderChips(12, backMarks)}</div>
          </div>

          <hr style="border:none;border-top:1px solid var(--border);margin:12px 0">
          <div class="form-group">
            <label><input type="checkbox" id="g-filter-enabled" ${f.enabled ? 'checked' : ''}> ${tip('启用统计形态过滤', '自动剔除全奇、全小、长连号或过偏和值等极罕见组合，可从“数据与走势看板”一键带入历史80%常见参数')}</label>
          </div>
          ${f.enabled ? `
          <div class="form-row">
            <div class="form-group"><label class="form-label">${tip('前区和值范围', '限制每注5个前区号相加之和的最小值与最大值（常规约 62–121）')}</label><div style="display:flex;gap:4px"><input type="number" id="f-smin" value="${f.sum_min}"><input type="number" id="f-smax" value="${f.sum_max}"></div></div>
            <div class="form-group"><label class="form-label">${tip('前区跨度范围', '限制前区最大号与最小号之差（常规约 15–31）')}</label><div style="display:flex;gap:4px"><input type="number" id="f-spmin" value="${f.span_min}"><input type="number" id="f-spmax" value="${f.span_max}"></div></div>
          </div>
          <div class="form-row">
            <div class="form-group"><label class="form-label">${tip('允许奇数个数(逗号隔开)', '只保留前区奇数个数在此列表中的组合，例如 2,3 表示 2奇3偶 或 3奇2偶')}</label><input type="text" id="f-odd" value="${escapeHtml((f.odd_counts || []).join(','))}"></div>
            <div class="form-group"><label class="form-label">${tip('允许大号个数(>=18)', '只保留前区 >=18 的大号个数在此列表中的组合，例如 2,3')}</label><input type="text" id="f-big" value="${escapeHtml((f.big_counts || []).join(','))}"></div>
          </div>
          <div class="form-row">
            <div class="form-group"><label class="form-label">${tip('最大连号组数', '允许出现相邻连号的最大组数（0=无连号，1=最多两组如18-19）')}</label><input type="number" id="f-cons" min="0" max="4" value="${f.max_consecutive}"></div>
            <div class="form-group"><label class="form-label">${tip('最小 AC 复杂度', '过滤掉等差数列等过于规律的组合（推荐 >= 4，取值范围 0–6）')}</label><input type="number" id="f-ac" min="0" max="6" value="${f.min_ac}"></div>
          </div>` : ''}

          <button type="submit" class="btn btn-primary btn-block" id="btn-generate" style="margin-top:8px">立即生成与评估方案</button>
        </form>
      </div>

      <div>${resultHtml}</div>
    </div>
  `;

  // Bind controls
  const syncInputs = () => {
    st.targetIssue = container.querySelector('#g-target').value.trim();
    st.budget_yuan = Number(container.querySelector('#g-budget').value);
    st.strategy = container.querySelector('#g-strategy').value;
    st.structure = container.querySelector('#g-structure').value;
    st.window = Number(container.querySelector('#g-window').value);
    st.seed = Number(container.querySelector('#g-seed').value);
    st.additional = container.querySelector('#g-additional').checked;
    if (container.querySelector('#g-fcnt')) st.front_count = Number(container.querySelector('#g-fcnt').value);
    if (container.querySelector('#g-bcnt')) st.back_count = Number(container.querySelector('#g-bcnt').value);
    if (container.querySelector('#g-guarantee')) st.guarantee = Number(container.querySelector('#g-guarantee').value);
    if (container.querySelector('#g-wheel-full-back')) st.wheel_full_back = container.querySelector('#g-wheel-full-back').checked;
    if (container.querySelector('#g-fdrag')) st.front_drag_count = Number(container.querySelector('#g-fdrag').value);
    if (container.querySelector('#g-bdrag')) st.back_drag_count = Number(container.querySelector('#g-bdrag').value);
    st.filters.enabled = container.querySelector('#g-filter-enabled').checked;
    if (st.filters.enabled && container.querySelector('#f-smin')) {
      st.filters.sum_min = Number(container.querySelector('#f-smin').value);
      st.filters.sum_max = Number(container.querySelector('#f-smax').value);
      st.filters.span_min = Number(container.querySelector('#f-spmin').value);
      st.filters.span_max = Number(container.querySelector('#f-spmax').value);
      st.filters.odd_counts = container.querySelector('#f-odd').value.split(',').map((x) => Number(x.trim())).filter(Number.isInteger);
      st.filters.big_counts = container.querySelector('#f-big').value.split(',').map((x) => Number(x.trim())).filter(Number.isInteger);
      st.filters.max_consecutive = Number(container.querySelector('#f-cons').value);
      st.filters.min_ac = Number(container.querySelector('#f-ac').value);
    }
  };

  container.querySelector('#g-strategy').addEventListener('change', () => {
    syncInputs();
    const descEl = container.querySelector('#g-strategy-structure-desc');
    if (descEl) descEl.innerHTML = formatStrategyStructureDesc(st.strategy, st.structure);
  });
  container.querySelector('#g-structure').addEventListener('change', () => {
    syncInputs();
    renderGenerator(container);
  });
  container.querySelector('#g-target').addEventListener('input', (e) => {
    const val = e.target.value.trim();
    st.targetIssue = val;
    refreshScheduleForIssue(container, val);
  });
  container.querySelector('#g-filter-enabled').addEventListener('change', () => {
    syncInputs();
    renderGenerator(container);
  });

  container.querySelector('#front-chips').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-num]');
    if (!btn) return;
    syncInputs();
    cycleMark(frontMarks, Number(btn.dataset.num), 4);
    renderGenerator(container);
  });
  container.querySelector('#back-chips').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-num]');
    if (!btn) return;
    syncInputs();
    cycleMark(backMarks, Number(btn.dataset.num), 1);
    renderGenerator(container);
  });
  container.querySelector('#btn-clear-marks').addEventListener('click', () => {
    syncInputs();
    frontMarks.clear();
    backMarks.clear();
    renderGenerator(container);
  });

  container.querySelector('#gen-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    syncInputs();
    const fMark = collectMarked(frontMarks);
    const bMark = collectMarked(backMarks);
    const payload = {
      strategy: st.strategy,
      structure: st.structure,
      window: st.window,
      budget_yuan: st.budget_yuan,
      additional: st.additional,
      seed: st.seed,
      front_count: st.front_count,
      back_count: st.back_count,
      front_drag_count: st.front_drag_count,
      back_drag_count: st.back_drag_count,
      guarantee: st.guarantee,
      wheel_full_back: st.wheel_full_back,
      maximize_coverage: st.maximize_coverage,
      front_dan: fMark.dan,
      front_kill: fMark.kill,
      back_dan: bMark.dan,
      back_kill: bMark.kill,
      filters: st.filters.enabled ? st.filters : {},
    };
    if (fMark.pool.length) {
      if (st.structure === 'dantuo') payload.front_drag = fMark.pool;
      else payload.front_pool = [...new Set([...fMark.dan, ...fMark.pool])].sort((a, b) => a - b);
    }
    if (bMark.pool.length) {
      if (st.structure === 'dantuo') payload.back_drag = bMark.pool;
      else payload.back_pool = [...new Set([...bMark.dan, ...bMark.pool])].sort((a, b) => a - b);
    }

    const btn = container.querySelector('#btn-generate');
    btn.disabled = true;
    btn.textContent = '正在生成并评估...';
    try {
      st.lastResult = await apiPost('/api/generate', payload);
      renderGenerator(container);
      showToast(`已生成 ${st.lastResult.candidate.meta.ticket_count} 注优化方案`);
    } catch (err) {
      showToast(err.message, true);
      btn.disabled = false;
      btn.textContent = '立即生成与评估方案';
    }
  });

  const copyBtn = container.querySelector('#btn-copy-tickets');
  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      const lines = st.lastResult.candidate.tickets.map(
        (t) => `${t.front.map(pad2).join(' ')} + ${t.back.map(pad2).join(' ')}${t.additional ? ' [追加]' : ''}`,
      );
      await navigator.clipboard.writeText(lines.join('\n'));
      showToast(`已复制 ${lines.length} 注号码到剪贴板`);
    });
  }

  const saveBtn = container.querySelector('#btn-save-plan');
  if (saveBtn) {
    saveBtn.addEventListener('click', async () => {
      const c = st.lastResult.candidate;
      const issue = st.targetIssue || st.healthInfo?.next_draw?.issue || '';
      if (!issue) {
        showToast('请先填写目标期号', true);
        return;
      }
      const defaultName = `第${issue}期 ${strategyLabel(st.strategy)}·${structureLabel(st.structure)} (${c.meta.ticket_count}注)`;
      try {
        await apiPost('/api/plans', {
          name: defaultName,
          target_issue: issue,
          strategy: st.strategy,
          structure: st.structure,
          additional: st.additional,
          cost_yuan: c.meta.cost_yuan,
          tickets: c.tickets,
          pool: c.pool,
          metrics: c.metrics,
        });
        showToast('方案已保存到“我的方案与兑奖”');
      } catch (err) {
        showToast(err.message, true);
      }
    });
  }
}
