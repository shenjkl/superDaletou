export const STRATEGY_LABELS = {
  balanced: '温号+遗漏均衡',
  hot: '近期热号加权',
  cold: '高遗漏冷号回补',
  anti_popular: '避热防撞车',
  random: '均匀随机对照',
  custom: '自定义手选',
};

export const STRUCTURE_LABELS = {
  wheel: '旋转矩阵缩水',
  dantuo: '自由胆拖',
  compound: '自由复式',
  singles: '分散单式',
};

export const STRATEGY_DESCRIPTIONS = {
  balanced: '综合窗口内开出频次与“当前遗漏/均遗漏”比值，兼顾稳健温号与久未开出号码的回补权重。',
  hot: '按参考窗口内开出次数的 1.35 次方放大权重，优先挑选近期频繁开出的活跃号码。',
  cold: '按“(当前遗漏+1)/(出现次数+1)”加权，偏向选取近期出现偏少且当前遗漏期数较长的冷门号。',
  anti_popular: '适度降低大众常选的生日/小号（前区 01–12、后区 01–06）权重；不提高中奖率，但可减少中大奖时与他人撞号分奖。',
  random: '所有候选号码完全等概率抽样，适合作为机选或对照基准。',
  custom: '完全按自定义手选号码生成。',
};

export const STRUCTURE_DESCRIPTIONS = {
  wheel: '从选定号池中用贪心集合覆盖算法剔除冗余注数；只要开奖号落入号池即可按目标（如中5保4/保3）保底中小奖，大幅节省资金。',
  dantuo: '前区可设 0–4 个每注必含的胆码、后区可设 0–1 个胆码，其余位置从拖码全排列组合；适合看准核心胆码时扩大拖码范围。',
  compound: '前区 5–15 码与后区 2–12 码全组合展开（C(前,5)×C(后,2) 注）；号池全中时多注并发奖金集中，适合预算充裕或缩小范围后包号。',
  singles: '在预算内生成多注互不重复的单式，并尽量减少各注之间号码重复，最大化覆盖球号与“中任意奖概率”。',
};

export function strategyLabel(key) {
  return STRATEGY_LABELS[key] || key || '-';
}

export function structureLabel(key) {
  return STRUCTURE_LABELS[key] || key || '-';
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function renderBalls(front = [], back = [], { hitFront = [], hitBack = [], small = false } = {}) {
  const hf = new Set(hitFront);
  const hb = new Set(hitBack);
  const sm = small ? ' ball-sm' : '';
  const fHtml = front
    .map((n) => `<span class="ball ball-front${hf.has(n) ? ' ball-hit-front' : ''}${sm}">${pad2(n)}</span>`)
    .join('');
  const bHtml = back
    .map((n) => `<span class="ball ball-back${hb.has(n) ? ' ball-hit-back' : ''}${sm}">${pad2(n)}</span>`)
    .join('');
  return `<span style="display:inline-flex;gap:4px;align-items:center;flex-wrap:wrap">${fHtml}<span class="muted" style="margin:0 2px">+</span>${bHtml}</span>`;
}

export async function apiGet(path) {
  const res = await fetch(path);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

export async function apiPost(path, body = {}) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

export function tip(label, text, showIcon = true) {
  return `<span class="tip-target" tabindex="0" data-tip="${escapeHtml(text)}" aria-label="${escapeHtml(label)}：${escapeHtml(text)}">${escapeHtml(label)}${showIcon ? '<span class="tip-icon" aria-hidden="true">?</span>' : ''}</span>`;
}

export function initTooltips() {
  let box = document.getElementById('floating-tooltip');
  if (!box) {
    box = document.createElement('div');
    box.id = 'floating-tooltip';
    box.className = 'floating-tooltip';
    box.hidden = true;
    box.setAttribute('role', 'tooltip');
    document.body.appendChild(box);
  }

  let activeTarget = null;

  const positionAt = (target) => {
    const rect = target.getBoundingClientRect();
    box.hidden = false;
    const bw = box.offsetWidth;
    const bh = box.offsetHeight;
    let left = rect.left + rect.width / 2 - bw / 2;
    left = Math.max(8, Math.min(window.innerWidth - bw - 8, left));
    let top = rect.top - bh - 8;
    if (top < 8) {
      top = rect.bottom + 8;
    }
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
  };

  const show = (target) => {
    if (!target) return;
    activeTarget = target;
    box.textContent = target.dataset.tip || '';
    positionAt(target);
  };

  const hide = (target) => {
    if (!target || target === activeTarget) {
      activeTarget = null;
      box.hidden = true;
    }
  };

  document.addEventListener('mouseover', (e) => {
    const t = e.target.closest?.('[data-tip]');
    if (t) show(t);
  });
  document.addEventListener('mouseout', (e) => {
    const t = e.target.closest?.('[data-tip]');
    if (t && !t.contains(e.relatedTarget)) hide(t);
  });
  document.addEventListener('focusin', (e) => {
    const t = e.target.closest?.('[data-tip]');
    if (t) show(t);
  });
  document.addEventListener('focusout', (e) => {
    const t = e.target.closest?.('[data-tip]');
    if (t) hide(t);
  });
  window.addEventListener('scroll', () => {
    if (activeTarget && !box.hidden) positionAt(activeTarget);
  }, true);
}

let toastTimer = null;
export function showToast(msg, isError = false) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.className = isError ? 'toast error' : 'toast';
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 4200);
}
