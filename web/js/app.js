import { apiGet, apiPost, escapeHtml, initTooltips, renderBalls, showToast } from './api.js';
import { mountAnalytics } from './analytics.js';
import { applyRecommendedFiltersToGenerator, mountGenerator } from './generator.js';
import { mountBacktest } from './backtest.js';
import { mountPlans } from './plans.js';

const PAGES = {
  analytics: {
    title: '数据与走势看板',
    desc: '查看前/后区冷热、遗漏极值、和值/奇偶/区间/AC形态分布',
  },
  generator: {
    title: '智能选号与缩水',
    desc: '支持胆拖自由配置、旋转矩阵保奖缩水、形态过滤与精确概率评估',
  },
  backtest: {
    title: '历史回测对比',
    desc: '无未来数据泄露的逐期真实滚动回测，对比同成本随机对照基准',
  },
  plans: {
    title: '我的方案与兑奖',
    desc: '跟踪保存的选号方案，开奖同步后自动高亮命中球并核算税后盈亏',
  },
};

let currentPage = 'analytics';
let healthInfo = null;

function weekdayLabel(dateStr) {
  if (!dateStr) return '';
  const dt = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(dt.getTime())) return '';
  return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][dt.getDay()];
}

async function refreshHeader() {
  const dbStatus = document.getElementById('db-status');
  const banner = document.getElementById('latest-banner');
  try {
    const info = await apiGet('/api/health');
    healthInfo = info;
    dbStatus.textContent = `本地库：${info.total_draws} 期 (${info.first_issue}–${info.last_issue})，含奖金 ${info.draws_with_prizes} 期`;
    if (info.latest_draw) {
      const d = info.latest_draw;
      const wd = weekdayLabel(d.draw_date);
      const next = info.next_draw;
      const nextHtml = next
        ? `<span class="muted" style="font-size:12px;border-left:1px solid var(--border);padding-left:10px">下期：<strong>第 ${escapeHtml(next.issue)} 期</strong> (${escapeHtml(next.draw_date)} ${escapeHtml(next.weekday)} ${escapeHtml(next.draw_time)} 开奖)</span>`
        : '';
      banner.innerHTML = `<span class="muted" style="font-size:12px">最新开奖 第 ${escapeHtml(d.issue)} 期 (${escapeHtml(d.draw_date)} ${wd})</span> ${renderBalls(d.front, d.back, { small: true })} ${nextHtml}`;
    } else {
      banner.textContent = '暂无开奖数据';
    }
  } catch (err) {
    dbStatus.textContent = `连接失败: ${err.message}`;
  }
}

async function switchPage(page) {
  if (!PAGES[page]) page = 'analytics';
  currentPage = page;
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.page === page);
  });
  document.querySelectorAll('.page').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `page-${page}`);
  });
  document.getElementById('page-title').textContent = PAGES[page].title;
  document.getElementById('page-desc').textContent = PAGES[page].desc;

  const container = document.getElementById(`page-${page}`);
  if (page === 'analytics') {
    await mountAnalytics(container, (rf) => {
      applyRecommendedFiltersToGenerator(rf);
      switchPage('generator');
    });
  } else if (page === 'generator') {
    mountGenerator(container, healthInfo);
  } else if (page === 'backtest') {
    await mountBacktest(container);
  } else if (page === 'plans') {
    await mountPlans(container, healthInfo);
  }
}

document.getElementById('nav').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-page]');
  if (btn) switchPage(btn.dataset.page);
});

document.getElementById('btn-sync').addEventListener('click', async () => {
  const btn = document.getElementById('btn-sync');
  btn.disabled = true;
  btn.textContent = '正在同步官方开奖...';
  try {
    const res = await apiPost('/api/sync', { max_pages: 5 });
    showToast(`同步成功：更新 ${res.upserted} 期（最新第 ${res.last_issue} 期），自动兑奖 ${res.auto_settled_plans} 个方案`);
    await refreshHeader();
    await switchPage(currentPage);
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = '联网同步最新开奖';
  }
});

(async () => {
  initTooltips();
  await refreshHeader();
  await switchPage('analytics');
})();
