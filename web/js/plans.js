import { apiGet, apiPost, escapeHtml, renderBalls, showToast, strategyLabel, structureLabel, tip } from './api.js';

let cachedHealthInfo = null;

function weekdayLabel(dateStr) {
  if (!dateStr) return '';
  const dt = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(dt.getTime())) return '';
  return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][dt.getDay()];
}

export async function mountPlans(container, healthInfo = null) {
  cachedHealthInfo = healthInfo;
  container.innerHTML = '<div class="card">正在加载保存的方案...</div>';
  try {
    const res = await apiGet('/api/plans');
    renderPlans(container, res.plans || []);
  } catch (err) {
    container.innerHTML = `<div class="card neg">加载失败：${escapeHtml(err.message)}</div>`;
  }
}

function renderPlans(container, plans) {
  const totalCost = plans.reduce((s, p) => s + (p.settlement ? p.settlement.cost_yuan : 0), 0);
  const totalNet = plans.reduce((s, p) => s + (p.settlement ? p.settlement.net_yuan : 0), 0);
  const settledCount = plans.filter((p) => p.settlement).length;

  const cards = plans.length
    ? plans
        .map((p) => {
          const s = p.settlement;
          const nextDraw = cachedHealthInfo?.next_draw;
          let statusBadge = '<span class="tag tag-gray">等待开奖数据</span>';
          let drawBanner = nextDraw && nextDraw.issue === p.target_issue
            ? `<div class="muted" style="font-size:12px;margin-bottom:10px">预计开奖时间：${escapeHtml(nextDraw.draw_date)} ${escapeHtml(nextDraw.weekday)} ${escapeHtml(nextDraw.draw_time)}（${escapeHtml(nextDraw.sale_cutoff)} 停售）</div>`
            : '<div class="muted" style="font-size:12px;margin-bottom:10px">常规每周一、三、六 21:25 开奖（21:00 停售），开奖后同步即可自动兑奖</div>';
          let rowsHtml = p.tickets
            .slice(0, 30)
            .map(
              (t, i) => `<tr><td class="num muted">${i + 1}</td><td>${renderBalls(t.front, t.back, { small: true })}</td><td>-</td><td class="num">-</td></tr>`,
            )
            .join('');

          if (s) {
            statusBadge =
              s.gross_yuan > 0
                ? `<span class="tag tag-green">已兑奖 · 中 ${s.winning_lines} 注 · 奖金 ${s.gross_yuan} 元 · 净 ${s.net_yuan >= 0 ? '+' : ''}${s.net_yuan} 元</span>`
                : `<span class="tag tag-gray">已兑奖 · 未中奖 · 净 ${s.net_yuan} 元</span>`;
            drawBanner = `<div style="margin-bottom:10px;display:flex;align-items:center;gap:10px;flex-wrap:wrap">
              <span class="muted" style="font-size:12px">第 ${escapeHtml(p.target_issue)} 期开奖号码 (${escapeHtml(s.draw_date)} ${weekdayLabel(s.draw_date)} 21:25)：</span>
              ${renderBalls(s.draw_front, s.draw_back, { small: true })}
            </div>`;
            rowsHtml = (s.tickets || [])
              .slice(0, 30)
              .map(
                (t, i) => `<tr>
                  <td class="num muted">${i + 1}</td>
                  <td>${renderBalls(t.front, t.back, { hitFront: t.hit_front, hitBack: t.hit_back, small: true })}</td>
                  <td>${t.tier ? `<span class="tag tag-green">${escapeHtml(t.tier)}</span>` : '<span class="muted">未中</span>'}</td>
                  <td class="num">${t.prize_yuan > 0 ? `<strong class="pos">${t.prize_yuan} 元</strong>` : '0'}</td>
                </tr>`,
              )
              .join('');
          }

          return `
            <div class="card">
              <div class="card-head">
                <div>
                  <h3 class="card-title">${escapeHtml(p.name)}</h3>
                  <div class="muted" style="font-size:12px;margin-top:2px">目标期 ${escapeHtml(p.target_issue)} · 策略【${escapeHtml(strategyLabel(p.strategy))}】 · 结构【${escapeHtml(structureLabel(p.structure))}】 · ${p.ticket_count} 注 · 投入 ${p.cost_yuan} 元 · 保存于 ${escapeHtml(p.created_at.slice(0, 16).replace('T', ' '))}</div>
                </div>
                <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                  ${statusBadge}
                  <button class="btn btn-danger btn-sm" data-del="${escapeHtml(p.id)}">删除</button>
                </div>
              </div>
              ${drawBanner}
              <div class="table-wrap" style="max-height:300px;overflow-y:auto">
                <table>
                  <thead><tr>
                    <th class="num">${tip('#', '注数序号', false)}</th>
                    <th>${tip('方案号码（实心球表示命中）', '开奖后会自动把命中的前区红球与后区蓝球高亮显示为实心球', false)}</th>
                    <th>${tip('奖级', '按目标期适用规则判定的中奖等级', false)}</th>
                    <th class="num">${tip('税前奖金', '该注单注税前中奖金额（元）；单期总奖金超过1万元会在方案汇总中扣除20%个税', false)}</th>
                  </tr></thead>
                  <tbody>${rowsHtml}</tbody>
                </table>
              </div>
            </div>
          `;
        })
        .join('')
    : '<div class="card muted">暂未保存任何方案。前往“智能选号与缩水”生成号码后，可点击“保存到我的方案”来长期跟踪与自动兑奖。</div>';

  container.innerHTML = `
    <div class="card">
      <div class="card-head">
        <div>
          <h3 class="card-title">方案台账汇总：共 ${plans.length} 个方案（已兑奖 ${settledCount} 个）</h3>
          <div class="muted" style="font-size:12px">已兑奖累计投入 ${totalCost} 元 · 累计税后净收益 <span class="${totalNet >= 0 ? 'pos' : 'neg'}">${totalNet >= 0 ? '+' : ''}${totalNet.toFixed(2)} 元</span></div>
        </div>
        <button class="btn btn-primary btn-sm" id="btn-settle-all">核对当前开奖库自动兑奖</button>
      </div>
    </div>
    ${cards}
  `;

  container.querySelector('#btn-settle-all').addEventListener('click', async () => {
    try {
      const res = await apiPost('/api/plans/settle');
      renderPlans(container, res.plans || []);
      showToast(`兑奖核对完成，本次新结算 ${res.settled_count} 个方案`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  container.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await apiPost('/api/plans/delete', { id: btn.dataset.del });
        showToast('已删除该方案');
        mountPlans(container);
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });
}
