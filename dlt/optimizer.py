"""Portfolio optimization, covering wheels, flexible dantuo/compound, condition filtering, and probability evaluation."""
from __future__ import annotations

from decimal import Decimal
from itertools import combinations
import math
import random
import numpy as np

from dlt.analytics import _ac_value, _consecutive_pairs, analyze_history
from dlt.prize_rules import (
    ADDITIONAL_GROUPS,
    ADDITIONAL_PRICE_YUAN,
    BASE_PRICE_YUAN,
    TOTAL_OUTCOMES,
    apply_tax,
    build_payout_table,
    payouts_from_draw,
)


STRATEGIES = ('balanced', 'hot', 'cold', 'anti_popular', 'random', 'custom')
STRUCTURES = ('singles', 'compound', 'dantuo', 'wheel')
MAX_TICKETS = 2000


class OptimizationError(ValueError):
    pass


def compute_strategy_weights(history: list[dict], strategy: str, *, window: int = 100) -> tuple[list[float], list[float]]:
    """Compute non-negative selection weights for front (1..35) and back (1..12) based strictly on past history."""
    if strategy not in STRATEGIES:
        raise OptimizationError(f'不支持的选号策略: {strategy}')
    if strategy == 'random' or not history:
        return [1.0] * 35, [1.0] * 12

    report = analyze_history(history, window=window)
    f_stats = report['front_stats']
    b_stats = report['back_stats']

    def _score_region(items: list[dict], is_front: bool) -> list[float]:
        weights = []
        for s in items:
            cnt = s['count']
            omit = s['current_omission']
            avg_omit = max(1.0, s['avg_omission'])
            if strategy == 'hot':
                w = float(cnt + 1) ** 1.35
            elif strategy == 'cold':
                w = (omit + 1.0) / (cnt + 1.0)
            elif strategy == 'balanced':
                # Combine steady warm appearance with overdue-omission mean-reversion signal
                ratio = omit / avg_omit
                overdue_boost = 1.0 + min(2.0, max(0.0, ratio - 0.8))
                warm_score = math.sqrt(cnt + 1.0)
                w = warm_score * overdue_boost
            elif strategy == 'anti_popular':
                # Slightly down-weight common birthday numbers (1..12) to reduce prize-sharing risk
                num = s['number']
                pop_penalty = 0.65 if (is_front and num <= 12) else (0.85 if is_front and num <= 20 else 1.0)
                if not is_front and num <= 6:
                    pop_penalty = 0.80
                w = pop_penalty * (1.0 + 0.15 * min(5, omit / avg_omit))
            else:
                w = 1.0
            weights.append(max(1e-4, float(w)))
        return weights

    return _score_region(f_stats, True), _score_region(b_stats, False)


def passes_filters(
    front: list[int] | tuple[int, ...],
    back: list[int] | tuple[int, ...],
    filters: dict | None,
    *,
    last_front: set[int] | None = None,
) -> bool:
    """Check whether a 5+2 combination satisfies user-configured statistical filters."""
    if not filters:
        return True
    f = sorted(front)
    s = sum(f)
    if filters.get('sum_min') is not None and s < int(filters['sum_min']):
        return False
    if filters.get('sum_max') is not None and s > int(filters['sum_max']):
        return False
    span = f[-1] - f[0]
    if filters.get('span_min') is not None and span < int(filters['span_min']):
        return False
    if filters.get('span_max') is not None and span > int(filters['span_max']):
        return False

    odd_counts = filters.get('odd_counts')
    if odd_counts:
        odd = sum(1 for x in f if x % 2 == 1)
        if odd not in odd_counts:
            return False

    big_counts = filters.get('big_counts')
    if big_counts:
        big = sum(1 for x in f if x >= 18)
        if big not in big_counts:
            return False

    max_cons = filters.get('max_consecutive')
    if max_cons is not None and _consecutive_pairs(f) > int(max_cons):
        return False

    min_ac = filters.get('min_ac')
    if min_ac is not None and _ac_value(f) < int(min_ac):
        return False

    zone_min = filters.get('zone_non_empty_min')
    if zone_min is not None:
        z_cnt = (
            (1 if any(1 <= x <= 12 for x in f) else 0)
            + (1 if any(13 <= x <= 23 for x in f) else 0)
            + (1 if any(24 <= x <= 35 for x in f) else 0)
        )
        if z_cnt < int(zone_min):
            return False

    rep_counts = filters.get('repeat_counts')
    if rep_counts and last_front is not None:
        if len(set(f) & last_front) not in rep_counts:
            return False

    if filters.get('no_all_birthday'):
        if all(x <= 31 for x in f) and sum(1 for x in f if x <= 12) >= 4:
            return False

    return True


def _weighted_sample_without_replacement(
    candidates: list[int],
    k: int,
    weights_map: dict[int, float] | None,
    rng: random.Random,
) -> list[int]:
    if k == 0:
        return []
    if k > len(candidates):
        raise OptimizationError(f'可用号码池仅 {len(candidates)} 个，不足以选取 {k} 个')
    pool = list(candidates)
    if weights_map is None:
        return sorted(rng.sample(pool, k))
    picked = []
    for _ in range(k):
        ws = [max(1e-6, weights_map.get(n, 1.0)) for n in pool]
        total = sum(ws)
        mark = rng.random() * total
        chosen_idx = len(pool) - 1
        for i, w in enumerate(ws):
            mark -= w
            if mark <= 0:
                chosen_idx = i
                break
        picked.append(pool.pop(chosen_idx))
    return sorted(picked)


def _greedy_covering_wheel_front(
    front_pool: list[int],
    guarantee_k: int,
    *,
    max_tickets: int,
    filters: dict | None,
    last_front: set[int] | None,
    rng: random.Random,
) -> tuple[list[tuple[int, ...]], dict]:
    """Build a reduced covering wheel on `front_pool`: if 5 drawn front balls are inside `front_pool`,
    guarantee at least one ticket matches `guarantee_k` (3 or 4) front balls (subject to max_tickets/filters).
    """
    if not 6 <= len(front_pool) <= 16:
        raise OptimizationError('旋转矩阵缩水的前区候选池建议为 6 至 16 个号码')
    if guarantee_k not in (3, 4):
        raise OptimizationError('缩水保奖目标仅支持中5保4 (4) 或中5保3 (3)')

    all_5 = list(combinations(sorted(front_pool), 5))
    filtered_candidates = [c for c in all_5 if passes_filters(c, (), filters, last_front=last_front)]
    if not filtered_candidates:
        raise OptimizationError('过滤条件过于严格，选定号码池下无任何合法前区组合')

    # Build bitmasks for fast greedy set cover
    target_masks = []
    for comb in all_5:
        m = 0
        for x in comb:
            m |= 1 << (x - 1)
        target_masks.append(m)

    cand_masks = []
    for comb in filtered_candidates:
        m = 0
        for x in comb:
            m |= 1 << (x - 1)
        cand_masks.append(m)

    t_arr = np.array(target_masks, dtype=np.uint64)
    c_arr = np.array(cand_masks, dtype=np.uint64)

    # Shuffle candidate order slightly for tie-breaking diversity
    order = list(range(len(filtered_candidates)))
    rng.shuffle(order)
    c_arr = c_arr[order]
    ordered_cands = [filtered_candidates[i] for i in order]

    uncovered = np.ones(len(t_arr), dtype=bool)
    selected: list[tuple[int, ...]] = []

    # Precompute popcount helper via uint8 lookup on 5-byte chunks (numbers 1..35 use 35 bits -> 5 bytes)
    pop_lut = np.array([bin(i).count('1') for i in range(256)], dtype=np.uint8)

    def _overlap_ge_k(cand_mask: int, targets: np.ndarray) -> np.ndarray:
        inter = targets & np.uint64(cand_mask)
        # Sum popcount over 5 bytes (bits 0..39 cover 1..35)
        cnt = (
            pop_lut[inter & np.uint64(0xFF)]
            + pop_lut[(inter >> np.uint64(8)) & np.uint64(0xFF)]
            + pop_lut[(inter >> np.uint64(16)) & np.uint64(0xFF)]
            + pop_lut[(inter >> np.uint64(24)) & np.uint64(0xFF)]
            + pop_lut[(inter >> np.uint64(32)) & np.uint64(0xFF)]
        )
        return cnt >= guarantee_k

    # Limit candidate evaluation batch for very large pools to keep latency < 0.3s
    eval_limit = 400 if len(ordered_cands) > 400 else len(ordered_cands)

    while np.any(uncovered) and len(selected) < max_tickets:
        rem_targets = t_arr[uncovered]
        best_idx = -1
        best_hits = 0

        # Sample or take first eval_limit candidates
        probe_indices = range(len(ordered_cands)) if len(ordered_cands) <= eval_limit else rng.sample(range(len(ordered_cands)), eval_limit)
        for ci in probe_indices:
            hits = int(np.count_nonzero(_overlap_ge_k(int(c_arr[ci]), rem_targets)))
            if hits > best_hits:
                best_hits = hits
                best_idx = ci
                if best_hits == len(rem_targets):
                    break
        if best_idx < 0 or best_hits == 0:
            break
        chosen_mask = int(c_arr[best_idx])
        selected.append(ordered_cands[best_idx])
        covered_now = _overlap_ge_k(chosen_mask, t_arr)
        uncovered &= ~covered_now

    total_targets = len(t_arr)
    covered_targets = int(total_targets - np.count_nonzero(uncovered))
    wheel_meta = {
        'full_front_combos': total_targets,
        'selected_front_combos': len(selected),
        'guarantee': f'中5保{guarantee_k}',
        'coverage_pct': round(100.0 * covered_targets / total_targets, 2) if total_targets else 0.0,
        'saved_pct': round(100.0 * (1.0 - len(selected) / total_targets), 2) if total_targets else 0.0,
    }
    return selected, wheel_meta


def generate_portfolio(
    history: list[dict],
    config: dict,
    *,
    include_control: bool = True,
) -> dict:
    """Generate an optimized candidate portfolio (and optional uniform random control of identical cost)."""
    strategy = config.get('strategy', 'balanced')
    structure = config.get('structure', 'singles')
    if strategy not in STRATEGIES:
        raise OptimizationError(f'不支持的策略: {strategy}')
    if structure not in STRUCTURES:
        raise OptimizationError(f'不支持的组合结构: {structure}')

    window = int(config.get('window', 100))
    budget = int(config.get('budget_yuan', 36))
    additional = bool(config.get('additional', False))
    seed = int(config.get('seed', 20261125))
    filters = config.get('filters') or {}
    unit_price = 3 if additional else 2

    if budget < unit_price or budget > 50000:
        raise OptimizationError(f'预算需在 {unit_price} 至 50000 元之间')

    ordered = sorted(history, key=lambda r: r['issue']) if history else []
    last_front = set(ordered[-1]['front']) if ordered else None

    front_kill = set(int(x) for x in (config.get('front_kill') or []) if 1 <= int(x) <= 35)
    back_kill = set(int(x) for x in (config.get('back_kill') or []) if 1 <= int(x) <= 12)
    front_dan = sorted({int(x) for x in (config.get('front_dan') or []) if 1 <= int(x) <= 35 and x not in front_kill})
    back_dan = sorted({int(x) for x in (config.get('back_dan') or []) if 1 <= int(x) <= 12 and x not in back_kill})

    avail_front = [n for n in range(1, 36) if n not in front_kill and n not in front_dan]
    avail_back = [n for n in range(1, 13) if n not in back_kill and n not in back_dan]

    fw, bw = compute_strategy_weights(ordered, strategy, window=window)
    fw_map = {i + 1: fw[i] for i in range(35)}
    bw_map = {i + 1: bw[i] for i in range(12)}

    def _build_one(use_strategy: bool, rng_seed: int, apply_user_picks: bool) -> tuple[list[dict], dict | None, dict]:
        rng = random.Random(rng_seed)
        f_weights = fw_map if use_strategy else None
        b_weights = bw_map if use_strategy else None
        f_dan = front_dan if apply_user_picks else []
        b_dan = back_dan if apply_user_picks else []
        f_avail = avail_front if apply_user_picks else list(range(1, 36))
        b_avail = avail_back if apply_user_picks else list(range(1, 13))
        active_filters = filters if apply_user_picks else {}

        tickets: list[dict] = []
        pool_info: dict | None = None
        extra_meta: dict = {'filter_attempts': 0, 'filter_rejected': 0}

        if structure == 'singles':
            target_n = min(MAX_TICKETS, budget // unit_price)
            if target_n < 1:
                raise OptimizationError('预算不足一注')
            seen: set[tuple[tuple[int, ...], tuple[int, ...]]] = set()
            max_attempts = max(2000, target_n * 80)
            # Generate a slightly larger candidate pool when diverse dispersion is requested
            dispersion = bool(config.get('maximize_coverage', True)) and use_strategy
            collect_target = min(target_n * 3, target_n + 60) if dispersion else target_n
            raw_pool: list[tuple[tuple[int, ...], tuple[int, ...]]] = []

            while len(raw_pool) < collect_target and extra_meta['filter_attempts'] < max_attempts:
                extra_meta['filter_attempts'] += 1
                need_f = 5 - len(f_dan)
                need_b = 2 - len(b_dan)
                if need_f < 0 or need_b < 0:
                    raise OptimizationError('单式胆码过多（前区最多4个，后区最多1个）')
                f_pick = sorted(f_dan + _weighted_sample_without_replacement(f_avail, need_f, f_weights, rng))
                b_pick = sorted(b_dan + _weighted_sample_without_replacement(b_avail, need_b, b_weights, rng))
                key = (tuple(f_pick), tuple(b_pick))
                if key in seen:
                    continue
                if not passes_filters(f_pick, b_pick, active_filters, last_front=last_front):
                    extra_meta['filter_rejected'] += 1
                    continue
                seen.add(key)
                raw_pool.append(key)

            if len(raw_pool) < target_n:
                raise OptimizationError(
                    f'按当前过滤条件与杀号设置仅生成 {len(raw_pool)} 注（需要 {target_n} 注），请适当放宽过滤条件或减少杀号'
                )

            if dispersion and len(raw_pool) > target_n:
                # Greedy dispersion: pick tickets minimizing overlap with already selected numbers
                chosen = [raw_pool[0]]
                remaining = raw_pool[1:]
                f_used = {n: 0 for n in range(1, 36)}
                b_used = {n: 0 for n in range(1, 13)}
                for n in chosen[0][0]:
                    f_used[n] += 1
                for n in chosen[0][1]:
                    b_used[n] += 1
                while len(chosen) < target_n and remaining:
                    best_i = min(
                        range(len(remaining)),
                        key=lambda i: sum(f_used[x] for x in remaining[i][0]) * 2 + sum(b_used[x] for x in remaining[i][1]),
                    )
                    pick = remaining.pop(best_i)
                    chosen.append(pick)
                    for n in pick[0]:
                        f_used[n] += 1
                    for n in pick[1]:
                        b_used[n] += 1
                final_pairs = chosen
            else:
                final_pairs = raw_pool[:target_n]

            tickets = [
                {'front': list(f), 'back': list(b), 'additional': additional, 'multiplier': 1}
                for f, b in final_pairs
            ]

        elif structure == 'compound':
            f_cnt = int(config.get('front_count', 6))
            b_cnt = int(config.get('back_count', 3))
            if not 5 <= f_cnt <= 15 or not 2 <= b_cnt <= 12:
                raise OptimizationError('复式选号范围：前区 5~15 个，后区 2~12 个')
            explicit_f = config.get('front_pool') if apply_user_picks else None
            explicit_b = config.get('back_pool') if apply_user_picks else None
            if explicit_f:
                f_pool = sorted({int(x) for x in explicit_f if 1 <= int(x) <= 35})
            else:
                need_f = f_cnt - len(f_dan)
                if need_f < 0:
                    raise OptimizationError('前区胆码数量超过复式前区总数')
                f_pool = sorted(f_dan + _weighted_sample_without_replacement(f_avail, need_f, f_weights, rng))
            if explicit_b:
                b_pool = sorted({int(x) for x in explicit_b if 1 <= int(x) <= 12})
            else:
                need_b = b_cnt - len(b_dan)
                if need_b < 0:
                    raise OptimizationError('后区胆码数量超过复式后区总数')
                b_pool = sorted(b_dan + _weighted_sample_without_replacement(b_avail, need_b, b_weights, rng))

            raw_combos = [
                (list(f), list(b))
                for f in combinations(f_pool, 5)
                for b in combinations(b_pool, 2)
            ]
            if len(raw_combos) > MAX_TICKETS:
                raise OptimizationError(f'复式展开注数为 {len(raw_combos)} 注，超过单次上限 {MAX_TICKETS} 注')
            if active_filters:
                filtered = [(f, b) for f, b in raw_combos if passes_filters(f, b, active_filters, last_front=last_front)]
                extra_meta['filter_rejected'] = len(raw_combos) - len(filtered)
                raw_combos = filtered
            if not raw_combos:
                raise OptimizationError('复式按当前过滤条件筛选后无剩余注数')
            if len(raw_combos) * unit_price > budget:
                raise OptimizationError(f'所选复式需要 {len(raw_combos) * unit_price} 元（{len(raw_combos)} 注），超过预算 {budget} 元')
            tickets = [
                {'front': f, 'back': b, 'additional': additional, 'multiplier': 1}
                for f, b in raw_combos
            ]
            pool_info = {'front': f_pool, 'back': b_pool}

        elif structure == 'dantuo':
            # Flexible dantuo: 0..4 front dan, arbitrary drag >= 5 - len(dan); 0..1 back dan, drag >= 2 - len(dan)
            if len(f_dan) > 4:
                raise OptimizationError('前区胆码最多 4 个')
            if len(b_dan) > 1:
                raise OptimizationError('后区胆码最多 1 个')
            f_drag_cnt = int(config.get('front_drag_count', max(2, 6 - len(f_dan))))
            b_drag_cnt = int(config.get('back_drag_count', max(2, 3 - len(b_dan))))
            explicit_fd = config.get('front_drag') if apply_user_picks else None
            explicit_bd = config.get('back_drag') if apply_user_picks else None

            if explicit_fd:
                f_drag = sorted({int(x) for x in explicit_fd if 1 <= int(x) <= 35 and x not in f_dan})
            else:
                f_drag = _weighted_sample_without_replacement(f_avail, f_drag_cnt, f_weights, rng)
            if explicit_bd:
                b_drag = sorted({int(x) for x in explicit_bd if 1 <= int(x) <= 12 and x not in b_dan})
            else:
                b_drag = _weighted_sample_without_replacement(b_avail, b_drag_cnt, b_weights, rng)

            need_f = 5 - len(f_dan)
            need_b = 2 - len(b_dan)
            if len(f_drag) < need_f or len(b_drag) < need_b:
                raise OptimizationError('胆拖拖码数量不足以组成有效注数')

            total_est = math.comb(len(f_drag), need_f) * math.comb(len(b_drag), need_b)
            if total_est > MAX_TICKETS:
                raise OptimizationError(f'胆拖展开注数为 {total_est} 注，超过单次上限 {MAX_TICKETS} 注')

            raw_combos = [
                (sorted(f_dan + list(fd)), sorted(b_dan + list(bd)))
                for fd in combinations(f_drag, need_f)
                for bd in combinations(b_drag, need_b)
            ]
            if active_filters:
                filtered = [(f, b) for f, b in raw_combos if passes_filters(f, b, active_filters, last_front=last_front)]
                extra_meta['filter_rejected'] = len(raw_combos) - len(filtered)
                raw_combos = filtered
            if not raw_combos:
                raise OptimizationError('胆拖组合经形态过滤后为空，请放宽条件')
            if len(raw_combos) * unit_price > budget:
                raise OptimizationError(f'所选胆拖需要 {len(raw_combos) * unit_price} 元（{len(raw_combos)} 注），超过预算 {budget} 元')
            tickets = [
                {'front': f, 'back': b, 'additional': additional, 'multiplier': 1}
                for f, b in raw_combos
            ]
            pool_info = {'front_dan': f_dan, 'front_drag': f_drag, 'back_dan': b_dan, 'back_drag': b_drag}

        else:  # wheel (旋转矩阵缩水)
            f_cnt = int(config.get('front_count', 9))
            b_cnt = int(config.get('back_count', 3))
            guarantee_k = int(config.get('guarantee', 4))
            explicit_f = config.get('front_pool') if apply_user_picks else None
            explicit_b = config.get('back_pool') if apply_user_picks else None
            if explicit_f:
                f_pool = sorted({int(x) for x in explicit_f if 1 <= int(x) <= 35})
            else:
                need_f = f_cnt - len(f_dan)
                f_pool = sorted(f_dan + _weighted_sample_without_replacement(f_avail, max(0, need_f), f_weights, rng))
            if explicit_b:
                b_pool = sorted({int(x) for x in explicit_b if 1 <= int(x) <= 12})
            else:
                need_b = b_cnt - len(b_dan)
                b_pool = sorted(b_dan + _weighted_sample_without_replacement(b_avail, max(0, need_b), b_weights, rng))

            if len(b_pool) < 2:
                raise OptimizationError('后区号码池至少需要 2 个号码')
            back_pairs = list(combinations(b_pool, 2))
            max_front_lines = max(1, min(MAX_TICKETS, budget // unit_price))

            # If budget allows pairing each front line with rotating back pairs (or all back pairs if budget permits)
            pair_all_backs = bool(config.get('wheel_full_back', False))
            front_budget = max(1, max_front_lines // len(back_pairs)) if pair_all_backs else max_front_lines

            front_lines, wheel_meta = _greedy_covering_wheel_front(
                f_pool,
                guarantee_k,
                max_tickets=front_budget,
                filters=active_filters,
                last_front=last_front,
                rng=rng,
            )
            if pair_all_backs:
                for fl in front_lines:
                    for bp in back_pairs:
                        tickets.append({'front': list(fl), 'back': list(bp), 'additional': additional, 'multiplier': 1})
            else:
                for idx, fl in enumerate(front_lines):
                    bp = back_pairs[idx % len(back_pairs)]
                    tickets.append({'front': list(fl), 'back': list(bp), 'additional': additional, 'multiplier': 1})
                # Keep wheel_meta informative
                wheel_meta['back_pairing'] = f'轮转分配 {len(back_pairs)} 组后区'

            pool_info = {'front': f_pool, 'back': b_pool, 'wheel': wheel_meta}
            extra_meta.update(wheel_meta)

        cost = len(tickets) * unit_price
        front_cov = len({x for t in tickets for x in t['front']})
        back_cov = len({x for t in tickets for x in t['back']})
        meta = {
            **extra_meta,
            'ticket_count': len(tickets),
            'cost_yuan': cost,
            'remaining_yuan': budget - cost,
            'front_coverage': front_cov,
            'back_coverage': back_cov,
        }
        return tickets, pool_info, meta

    cand_tickets, cand_pool, cand_meta = _build_one(strategy != 'random', seed, True)

    result = {
        'strategy': strategy,
        'structure': structure,
        'additional': additional,
        'budget_yuan': budget,
        'candidate': {
            'tickets': cand_tickets,
            'pool': cand_pool,
            'meta': cand_meta,
        },
    }

    if include_control:
        # Control matches exact ticket count & budget using uniform random singles (fair cost-matched baseline)
        ctrl_rng = random.Random(seed ^ 0x9E3779B9)
        ctrl_seen: set[tuple[tuple[int, ...], tuple[int, ...]]] = set()
        ctrl_tickets: list[dict] = []
        target_n = len(cand_tickets)
        while len(ctrl_tickets) < target_n:
            f = tuple(sorted(ctrl_rng.sample(range(1, 36), 5)))
            b = tuple(sorted(ctrl_rng.sample(range(1, 13), 2)))
            if (f, b) not in ctrl_seen:
                ctrl_seen.add((f, b))
                ctrl_tickets.append({'front': list(f), 'back': list(b), 'additional': additional, 'multiplier': 1})
        result['control'] = {
            'tickets': ctrl_tickets,
            'meta': {
                'ticket_count': len(ctrl_tickets),
                'cost_yuan': len(ctrl_tickets) * unit_price,
                'front_coverage': len({x for t in ctrl_tickets for x in t['front']}),
                'back_coverage': len({x for t in ctrl_tickets for x in t['back']}),
            },
        }
    return result


def evaluate_portfolio_probabilities(
    tickets: list[dict],
    *,
    issue: str = '26123',
    prize_levels: list[dict] | None = None,
    samples: int = 30000,
    seed: int = 20261125,
) -> dict:
    """Fast vectorized Monte Carlo + exact combinatorial mean gross / jackpot coverage evaluation."""
    if not tickets:
        raise OptimizationError('空组合无法评估')
    payouts, estimated = payouts_from_draw(issue, prize_levels)
    table = build_payout_table(issue, payouts)
    cost = sum(int(ADDITIONAL_PRICE_YUAN if t.get('additional') else BASE_PRICE_YUAN) * int(t.get('multiplier', 1)) for t in tickets)

    # Exact expectation & jackpot coverage
    unique = {(tuple(sorted(t['front'])), tuple(sorted(t['back']))) for t in tickets}
    exact_gross_mean = 0.0
    for fh in range(6):
        fc = math.comb(5, fh) * math.comb(30, 5 - fh)
        for bh in range(3):
            cnt = fc * math.comb(2, bh) * math.comb(10, 2 - bh)
            prob = cnt / TOTAL_OUTCOMES
            for t in tickets:
                add = bool(t.get('additional', False))
                mult = int(t.get('multiplier', 1))
                exact_gross_mean += prob * float(table[(fh, bh, add)]) * mult

    # Vectorized Monte Carlo for p_any_prize, p_break_even, p_profit, net quantiles
    f_masks = np.array([sum(1 << (x - 1) for x in t['front']) for t in tickets], dtype=np.uint64)
    b_masks = np.array([sum(1 << (x - 1) for x in t['back']) for t in tickets], dtype=np.uint16)
    adds = np.array([1 if t.get('additional') else 0 for t in tickets], dtype=np.int32)
    mults = np.array([int(t.get('multiplier', 1)) for t in tickets], dtype=np.float64)

    # 6 x 3 x 2 prize lookup matrix
    prize_lut = np.zeros((6, 3, 2), dtype=np.float64)
    for fh in range(6):
        for bh in range(3):
            prize_lut[fh, bh, 0] = float(table[(fh, bh, False)])
            prize_lut[fh, bh, 1] = float(table[(fh, bh, True)])

    pop_lut = np.array([bin(i).count('1') for i in range(256)], dtype=np.uint8)
    rng = np.random.default_rng(seed)

    # Process in chunks to bound peak memory cleanly
    batch_size = min(samples, 10000)
    gross_all = np.empty(samples, dtype=np.float64)
    pow2_64 = (np.uint64(1) << np.arange(35, dtype=np.uint64))
    pow2_16 = (np.uint16(1) << np.arange(12, dtype=np.uint16))
    pos = 0
    while pos < samples:
        bs = min(batch_size, samples - pos)
        f_idx = np.argpartition(rng.random((bs, 35)), 5, axis=1)[:, :5]
        b_idx = np.argpartition(rng.random((bs, 12)), 2, axis=1)[:, :2]
        draw_f = np.bitwise_or.reduce(pow2_64[f_idx], axis=1)
        draw_b = np.bitwise_or.reduce(pow2_16[b_idx], axis=1)

        inter_f = draw_f[:, None] & f_masks[None, :]
        fh_mat = (
            pop_lut[inter_f & np.uint64(0xFF)]
            + pop_lut[(inter_f >> np.uint64(8)) & np.uint64(0xFF)]
            + pop_lut[(inter_f >> np.uint64(16)) & np.uint64(0xFF)]
            + pop_lut[(inter_f >> np.uint64(24)) & np.uint64(0xFF)]
            + pop_lut[(inter_f >> np.uint64(32)) & np.uint64(0xFF)]
        )
        inter_b = draw_b[:, None] & b_masks[None, :]
        bh_mat = pop_lut[inter_b & np.uint16(0xFF)] + pop_lut[(inter_b >> np.uint16(8)) & np.uint16(0xFF)]

        line_prizes = prize_lut[fh_mat, bh_mat, adds[None, :]] * mults[None, :]
        gross_all[pos:pos + bs] = line_prizes.sum(axis=1)
        pos += bs

    # Tax: > 10,000 -> 20%
    taxed = np.where(gross_all > 10000.0, gross_all * 0.8, gross_all)
    net_all = taxed - float(cost)

    p_any = float(np.mean(gross_all > 0.0))
    p_break_even = float(np.mean(net_all >= -1e-9))
    p_profit = float(np.mean(net_all > 1e-9))

    return {
        'ticket_count': len(tickets),
        'unique_combinations': len(unique),
        'cost_yuan': float(cost),
        'jackpot_coverage_pct': round(100.0 * len(unique) / TOTAL_OUTCOMES, 8),
        'mean_gross_yuan': round(exact_gross_mean, 4),
        'p_any_prize_pct': round(100.0 * p_any, 3),
        'p_break_even_pct': round(100.0 * p_break_even, 3),
        'p_profit_pct': round(100.0 * p_profit, 3),
        'net_p50': round(float(np.percentile(net_all, 50)), 2),
        'net_p95': round(float(np.percentile(net_all, 95)), 2),
        'samples': samples,
        'estimated_payouts': estimated,
    }
