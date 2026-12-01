"""Super Lotto (大乐透) prize rules, payout parsing, and exact tax settlement."""
from __future__ import annotations

from decimal import Decimal, InvalidOperation, ROUND_DOWN
import math
import re


BASE_PRICE_YUAN = Decimal('2')
ADDITIONAL_PRICE_YUAN = Decimal('3')
TAX_THRESHOLD_YUAN = Decimal('10000')
TAX_RATE = Decimal('0.20')
TOTAL_OUTCOMES = math.comb(35, 5) * math.comb(12, 2)  # 21,425,712

# New 7-tier rule effective from issue 26014
DLT_2026_RULE_START_ISSUE = '26014'
HIT_GROUPS_2026 = {
    '5,2': '101',
    '5,1': '301',
    '5,0': '501',
    '4,2': '501',
    '4,1': '601',
    '4,0': '701',
    '3,2': '701',
    '3,1': '801',
    '2,2': '801',
    '3,0': '901',
    '2,1': '901',
    '1,2': '901',
    '0,2': '901',
}
TIER_NAMES_2026 = {
    '101': '一等奖',
    '201': '一等奖(追加)',
    '301': '二等奖',
    '401': '二等奖(追加)',
    '501': '三等奖',
    '601': '四等奖',
    '701': '五等奖',
    '801': '六等奖',
    '901': '七等奖',
}

# Legacy 9-tier rule (19019..26013)
HIT_GROUPS_LEGACY = {
    '5,2': '101',
    '5,1': '301',
    '5,0': '501',
    '4,2': '601',
    '4,1': '701',
    '3,2': '801',
    '4,0': '901',
    '3,1': '1001',
    '2,2': '1001',
    '3,0': '1101',
    '2,1': '1101',
    '1,2': '1101',
    '0,2': '1101',
}
TIER_NAMES_LEGACY = {
    '101': '一等奖',
    '201': '一等奖(追加)',
    '301': '二等奖',
    '401': '二等奖(追加)',
    '501': '三等奖',
    '601': '四等奖',
    '701': '五等奖',
    '801': '六等奖',
    '901': '七等奖',
    '1001': '八等奖',
    '1101': '九等奖',
}

ADDITIONAL_GROUPS = {'101': '201', '301': '401'}
PROMOTION_SORTS = {'501': '502', '601': '602', '701': '702', '801': '802', '901': '902'}

DEFAULT_PAYOUTS_2026 = {
    '101': Decimal('5750462'),
    '201': Decimal('4600369'),
    '301': Decimal('47994'),
    '401': Decimal('38395'),
    '501': Decimal('5000'),
    '601': Decimal('300'),
    '701': Decimal('150'),
    '801': Decimal('15'),
    '901': Decimal('5'),
}

DEFAULT_PAYOUTS_LEGACY = {
    '101': Decimal('6149358'),
    '201': Decimal('4919486'),
    '301': Decimal('50000'),
    '401': Decimal('40000'),
    '501': Decimal('10000'),
    '601': Decimal('3000'),
    '701': Decimal('300'),
    '801': Decimal('200'),
    '901': Decimal('100'),
    '1001': Decimal('15'),
    '1101': Decimal('5'),
}


def is_2026_rule(issue: str) -> bool:
    return str(issue) >= DLT_2026_RULE_START_ISSUE


def hit_groups_for_issue(issue: str) -> dict[str, str]:
    return HIT_GROUPS_2026 if is_2026_rule(issue) else HIT_GROUPS_LEGACY


def tier_names_for_issue(issue: str) -> dict[str, str]:
    return TIER_NAMES_2026 if is_2026_rule(issue) else TIER_NAMES_LEGACY


def _parse_money(raw) -> Decimal | None:
    if raw is None:
        return None
    text = str(raw).strip().replace(',', '')
    if not text or text in ('---', '--', '-'):
        return None
    if not re.fullmatch(r'\d+(?:\.\d{1,2})?', text):
        return None
    try:
        val = Decimal(text)
    except InvalidOperation:
        return None
    return val if val >= 0 else None


def payouts_from_draw(issue: str, prize_levels: list[dict] | None) -> tuple[dict[str, Decimal], bool]:
    """Parse official prize_levels into a payout map; return (payouts, is_estimated)."""
    defaults = dict(DEFAULT_PAYOUTS_2026 if is_2026_rule(issue) else DEFAULT_PAYOUTS_LEGACY)
    if not prize_levels:
        return defaults, True

    by_sort: dict[str, Decimal] = {}
    for item in prize_levels:
        if not isinstance(item, dict):
            continue
        sort_key = str(item.get('sort', '')).strip()
        val = _parse_money(item.get('stakeAmount'))
        if sort_key and val is not None:
            by_sort[sort_key] = val

    payouts = dict(defaults)
    for k in list(payouts.keys()):
        if k in by_sort:
            payouts[k] = by_sort[k]

    # When additional prize had 0 winners ('---'), approximate as floor(0.8 * base)
    for base_k, extra_k in ADDITIONAL_GROUPS.items():
        if extra_k not in by_sort and base_k in by_sort:
            payouts[extra_k] = (by_sort[base_k] * Decimal('0.8')).quantize(Decimal('1'), rounding=ROUND_DOWN)

    # Note: we do NOT fold promotion_sorts blindly unless promotion flag is set,
    # keeping regular payout comparison clean; missing tiers fall back cleanly.
    estimated = len(by_sort) == 0
    return payouts, estimated


def build_payout_table(issue: str, payouts: dict[str, Decimal]) -> dict[tuple[int, int, bool], Decimal]:
    """Precompute a lookup table mapping (front_hits, back_hits, additional) -> prize in yuan."""
    groups = hit_groups_for_issue(issue)
    table: dict[tuple[int, int, bool], Decimal] = {}
    for fh in range(6):
        for bh in range(3):
            grp = groups.get(f'{fh},{bh}')
            base = payouts.get(grp, Decimal('0')) if grp else Decimal('0')
            extra = Decimal('0')
            if grp in ADDITIONAL_GROUPS:
                extra = payouts.get(ADDITIONAL_GROUPS[grp], Decimal('0'))
            table[(fh, bh, False)] = base
            table[(fh, bh, True)] = base + extra
    return table


def apply_tax(gross: Decimal) -> Decimal:
    """Single-issue single-game tax: > 10,000 yuan triggers 20% withholding."""
    if gross > TAX_THRESHOLD_YUAN:
        return (gross * TAX_RATE).quantize(Decimal('0.01'), rounding=ROUND_DOWN)
    return Decimal('0')


def settle_tickets(
    tickets: list[dict],
    draw_front: list[int],
    draw_back: list[int],
    *,
    issue: str = '26123',
    prize_levels: list[dict] | None = None,
    payouts_override: dict[str, Decimal] | None = None,
) -> dict:
    """Settle a list of tickets against a draw and return detailed breakdown."""
    payouts, estimated = (
        (payouts_override, False) if payouts_override is not None
        else payouts_from_draw(issue, prize_levels)
    )
    groups = hit_groups_for_issue(issue)
    tier_names = tier_names_for_issue(issue)
    table = build_payout_table(issue, payouts)
    f_set = set(draw_front)
    b_set = set(draw_back)

    gross = Decimal('0')
    cost = Decimal('0')
    winning_lines = 0
    tier_counts: dict[str, int] = {}
    ticket_details = []

    for idx, t in enumerate(tickets):
        tf = set(t['front'])
        tb = set(t['back'])
        add = bool(t.get('additional', False))
        mult = int(t.get('multiplier', 1))
        fh = len(tf & f_set)
        bh = len(tb & b_set)
        unit_prize = table[(fh, bh, add)]
        line_prize = unit_prize * mult
        line_cost = (ADDITIONAL_PRICE_YUAN if add else BASE_PRICE_YUAN) * mult
        gross += line_prize
        cost += line_cost
        grp = groups.get(f'{fh},{bh}')
        tier_label = None
        if unit_prize > 0 and grp:
            winning_lines += mult
            tier_label = tier_names.get(grp, grp)
            if add and grp in ADDITIONAL_GROUPS:
                tier_label += '(追加)'
            tier_counts[tier_label] = tier_counts.get(tier_label, 0) + mult
        ticket_details.append({
            'index': idx,
            'front': sorted(t['front']),
            'back': sorted(t['back']),
            'hit_front': sorted(tf & f_set),
            'hit_back': sorted(tb & b_set),
            'front_hits': fh,
            'back_hits': bh,
            'additional': add,
            'multiplier': mult,
            'tier': tier_label,
            'prize_yuan': float(line_prize),
        })

    tax = apply_tax(gross)
    net = gross - tax - cost
    return {
        'issue': issue,
        'cost_yuan': float(cost),
        'gross_yuan': float(gross),
        'tax_yuan': float(tax),
        'net_yuan': float(net),
        'winning_lines': winning_lines,
        'tier_counts': tier_counts,
        'estimated_payouts': estimated,
        'tickets': ticket_details,
    }
