"""Zero-leakage chronological rolling backtester with paired random control."""
from __future__ import annotations

from dlt.optimizer import OptimizationError, generate_portfolio
from dlt.prize_rules import settle_tickets


def run_rolling_backtest(
    draws: list[dict],
    config: dict,
) -> dict:
    """Replay strategy + structure + filters over the latest `test_periods` draws using only strictly prior draws."""
    ordered = sorted(draws, key=lambda r: r['issue'])
    test_periods = int(config.get('test_periods', 50))
    window = int(config.get('window', 60))
    seed_base = int(config.get('seed', 20261125))
    only_with_prizes = bool(config.get('only_with_prizes', True))

    if only_with_prizes:
        eligible = [i for i, d in enumerate(ordered) if d.get('prize_levels') and i >= window]
    else:
        eligible = [i for i in range(window, len(ordered))]

    if not eligible:
        raise OptimizationError('可用历史开奖期数不足，请先同步更多历史数据')

    target_indices = eligible[-test_periods:]
    if not target_indices:
        raise OptimizationError('没有符合条件的可回测期次')

    periods: list[dict] = []
    cand_tiers: dict[str, int] = {}
    ctrl_tiers: dict[str, int] = {}

    cand_cost = cand_gross = cand_tax = cand_net = 0.0
    ctrl_cost = ctrl_gross = ctrl_tax = ctrl_net = 0.0
    cand_win_periods = cand_profit_periods = 0
    ctrl_win_periods = ctrl_profit_periods = 0
    skipped = 0

    for step_idx, draw_idx in enumerate(target_indices):
        target = ordered[draw_idx]
        past = ordered[max(0, draw_idx - window):draw_idx]
        step_cfg = {**config, 'seed': (seed_base + step_idx * 7919) & 0xFFFFFFFF}

        try:
            pair = generate_portfolio(past, step_cfg, include_control=True)
        except OptimizationError as exc:
            skipped += 1
            periods.append({
                'issue': target['issue'],
                'draw_date': target['draw_date'],
                'status': 'skipped',
                'reason': str(exc),
            })
            continue

        c_settle = settle_tickets(
            pair['candidate']['tickets'],
            target['front'],
            target['back'],
            issue=target['issue'],
            prize_levels=target.get('prize_levels'),
        )
        r_settle = settle_tickets(
            pair['control']['tickets'],
            target['front'],
            target['back'],
            issue=target['issue'],
            prize_levels=target.get('prize_levels'),
        )

        cand_cost += c_settle['cost_yuan']
        cand_gross += c_settle['gross_yuan']
        cand_tax += c_settle['tax_yuan']
        cand_net += c_settle['net_yuan']
        if c_settle['gross_yuan'] > 0:
            cand_win_periods += 1
        if c_settle['net_yuan'] > 0:
            cand_profit_periods += 1
        for k, v in c_settle['tier_counts'].items():
            cand_tiers[k] = cand_tiers.get(k, 0) + v

        ctrl_cost += r_settle['cost_yuan']
        ctrl_gross += r_settle['gross_yuan']
        ctrl_tax += r_settle['tax_yuan']
        ctrl_net += r_settle['net_yuan']
        if r_settle['gross_yuan'] > 0:
            ctrl_win_periods += 1
        if r_settle['net_yuan'] > 0:
            ctrl_profit_periods += 1
        for k, v in r_settle['tier_counts'].items():
            ctrl_tiers[k] = ctrl_tiers.get(k, 0) + v

        periods.append({
            'issue': target['issue'],
            'draw_date': target['draw_date'],
            'draw_front': target['front'],
            'draw_back': target['back'],
            'status': 'complete',
            'ticket_count': pair['candidate']['meta']['ticket_count'],
            'candidate_cost': c_settle['cost_yuan'],
            'candidate_gross': c_settle['gross_yuan'],
            'candidate_net': c_settle['net_yuan'],
            'candidate_cum_net': round(cand_net, 2),
            'candidate_tiers': c_settle['tier_counts'],
            'control_net': r_settle['net_yuan'],
            'control_cum_net': round(ctrl_net, 2),
            'control_tiers': r_settle['tier_counts'],
        })

    completed = len(periods) - skipped
    summary = {
        'planned_periods': len(periods),
        'completed_periods': completed,
        'skipped_periods': skipped,
        'first_issue': periods[0]['issue'],
        'last_issue': periods[-1]['issue'],
        'candidate': {
            'total_cost': round(cand_cost, 2),
            'total_gross': round(cand_gross, 2),
            'total_tax': round(cand_tax, 2),
            'total_net': round(cand_net, 2),
            'roi_pct': round(100.0 * cand_net / cand_cost, 2) if cand_cost > 0 else 0.0,
            'win_periods': cand_win_periods,
            'win_rate_pct': round(100.0 * cand_win_periods / completed, 2) if completed else 0.0,
            'profit_periods': cand_profit_periods,
            'profit_rate_pct': round(100.0 * cand_profit_periods / completed, 2) if completed else 0.0,
            'tier_counts': cand_tiers,
        },
        'control': {
            'total_cost': round(ctrl_cost, 2),
            'total_gross': round(ctrl_gross, 2),
            'total_tax': round(ctrl_tax, 2),
            'total_net': round(ctrl_net, 2),
            'roi_pct': round(100.0 * ctrl_net / ctrl_cost, 2) if ctrl_cost > 0 else 0.0,
            'win_periods': ctrl_win_periods,
            'win_rate_pct': round(100.0 * ctrl_win_periods / completed, 2) if completed else 0.0,
            'profit_periods': ctrl_profit_periods,
            'profit_rate_pct': round(100.0 * ctrl_profit_periods / completed, 2) if completed else 0.0,
            'tier_counts': ctrl_tiers,
        },
        'net_diff_yuan': round(cand_net - ctrl_net, 2),
    }

    return {
        'config': config,
        'summary': summary,
        'periods': periods,
    }
