"""Historical draw statistics, omission tracking, and pattern distribution analytics."""
from __future__ import annotations

from collections import Counter
import math


def _ac_value(nums: list[int]) -> int:
    """Arithmetic complexity of 5 sorted front numbers: |{a-b}| - (5 - 1)."""
    diffs = set()
    for i in range(len(nums)):
        for j in range(i + 1, len(nums)):
            diffs.add(nums[j] - nums[i])
    return len(diffs) - (len(nums) - 1)


def _consecutive_pairs(nums: list[int]) -> int:
    return sum(1 for a, b in zip(nums, nums[1:]) if b == a + 1)


def _zone_tuple(nums: list[int]) -> str:
    z1 = sum(1 for n in nums if 1 <= n <= 12)
    z2 = sum(1 for n in nums if 13 <= n <= 23)
    z3 = sum(1 for n in nums if 24 <= n <= 35)
    return f'{z1}-{z2}-{z3}'


def _percentile(sorted_vals: list[int | float], q: float) -> float:
    if not sorted_vals:
        return 0.0
    idx = (len(sorted_vals) - 1) * q
    lo = math.floor(idx)
    hi = math.ceil(idx)
    if lo == hi:
        return float(sorted_vals[lo])
    return float(sorted_vals[lo] * (hi - idx) + sorted_vals[hi] * (idx - lo))


def _number_stats(draws: list[dict], field: str, size: int, pick_count: int, recent_len: int = 15) -> list[dict]:
    n_draws = len(draws)
    expected = n_draws * pick_count / size if n_draws else 0.0
    hits_by_num: dict[int, list[int]] = {n: [] for n in range(1, size + 1)}
    for idx, d in enumerate(draws):
        for n in d[field]:
            hits_by_num[n].append(idx)

    counts = [len(hits_by_num[n]) for n in range(1, size + 1)]
    sorted_counts = sorted(counts)
    cold_cut = _percentile(sorted_counts, 0.30)
    hot_cut = _percentile(sorted_counts, 0.70)

    recent_slice = draws[-recent_len:] if n_draws else []
    stats = []
    for n in range(1, size + 1):
        idxs = hits_by_num[n]
        cnt = len(idxs)
        curr_omit = (n_draws - 1 - idxs[-1]) if idxs else n_draws
        # Gaps between hits (plus initial & trailing gap)
        gaps = []
        prev = -1
        for i in idxs:
            gaps.append(i - prev - 1)
            prev = i
        gaps.append(n_draws - 1 - prev)
        max_omit = max(gaps) if gaps else n_draws
        avg_omit = round(sum(gaps) / len(gaps), 1) if gaps else float(n_draws)

        if cnt >= hot_cut and cnt > expected:
            tag = 'hot'
        elif cnt <= cold_cut and cnt < expected:
            tag = 'cold'
        else:
            tag = 'warm'

        stats.append({
            'number': n,
            'count': cnt,
            'freq_pct': round(100.0 * cnt / n_draws, 2) if n_draws else 0.0,
            'current_omission': curr_omit,
            'max_omission': max_omit,
            'avg_omission': avg_omit,
            'heat': tag,
            'recent_hits': [n in d[field] for d in recent_slice],
        })
    return stats


def analyze_history(draws: list[dict], *, window: int = 100) -> dict:
    """Compute comprehensive number and morphological statistics over the last `window` chronological draws."""
    if not draws:
        return {'window': 0, 'total_available': 0, 'empty': True}

    ordered = sorted(draws, key=lambda r: r['issue'])
    total_available = len(ordered)
    sub = ordered[-window:] if window and window < total_available else ordered
    w_len = len(sub)

    front_stats = _number_stats(sub, 'front', 35, 5)
    back_stats = _number_stats(sub, 'back', 12, 2)

    sums: list[int] = []
    spans: list[int] = []
    odd_even = Counter()
    big_small = Counter()
    zones = Counter()
    consecutives = Counter()
    repeats = Counter()
    acs = Counter()

    prev_front: set[int] | None = None
    recent_rows = []
    for d in sub:
        f = sorted(d['front'])
        b = sorted(d['back'])
        s = sum(f)
        sp = f[-1] - f[0]
        odd = sum(1 for x in f if x % 2 == 1)
        big = sum(1 for x in f if x >= 18)
        cons = _consecutive_pairs(f)
        ac = _ac_value(f)
        rep = len(set(f) & prev_front) if prev_front is not None else None
        prev_front = set(f)

        sums.append(s)
        spans.append(sp)
        odd_even[f'{odd}:{5 - odd}'] += 1
        big_small[f'{big}:{5 - big}'] += 1
        zones[_zone_tuple(f)] += 1
        consecutives[str(cons)] += 1
        acs[str(ac)] += 1
        if rep is not None:
            repeats[str(rep)] += 1

        recent_rows.append({
            'issue': d['issue'],
            'draw_date': d['draw_date'],
            'front': f,
            'back': b,
            'sum': s,
            'span': sp,
            'odd_even': f'{odd}:{5 - odd}',
            'big_small': f'{big}:{5 - big}',
            'zone': _zone_tuple(f),
            'consecutives': cons,
            'ac': ac,
            'repeat': rep,
        })

    sorted_sums = sorted(sums)
    sorted_spans = sorted(spans)

    # Top common odd/big counts covering >= 75% of draws
    odd_counts_sorted = sorted(
        ((int(k.split(':')[0]), v) for k, v in odd_even.items()),
        key=lambda x: x[1],
        reverse=True,
    )
    big_counts_sorted = sorted(
        ((int(k.split(':')[0]), v) for k, v in big_small.items()),
        key=lambda x: x[1],
        reverse=True,
    )

    def _top_covering(items: list[tuple[int, int]], target_ratio: float = 0.80) -> list[int]:
        chosen, acc = [], 0
        for val, cnt in items:
            chosen.append(val)
            acc += cnt
            if acc / w_len >= target_ratio:
                break
        return sorted(chosen)

    recommended_filters = {
        'sum_min': int(round(_percentile(sorted_sums, 0.10))),
        'sum_max': int(round(_percentile(sorted_sums, 0.90))),
        'span_min': int(round(_percentile(sorted_spans, 0.10))),
        'span_max': int(round(_percentile(sorted_spans, 0.90))),
        'odd_counts': _top_covering(odd_counts_sorted, 0.82),
        'big_counts': _top_covering(big_counts_sorted, 0.82),
        'max_consecutive': 2,
        'min_ac': 4,
        'zone_non_empty_min': 2,
    }

    return {
        'empty': False,
        'window': w_len,
        'total_available': total_available,
        'first_issue': sub[0]['issue'],
        'last_issue': sub[-1]['issue'],
        'front_stats': front_stats,
        'back_stats': back_stats,
        'summary': {
            'sum_mean': round(sum(sums) / w_len, 1),
            'sum_p10': int(round(_percentile(sorted_sums, 0.10))),
            'sum_p90': int(round(_percentile(sorted_sums, 0.90))),
            'span_mean': round(sum(spans) / w_len, 1),
            'span_p10': int(round(_percentile(sorted_spans, 0.10))),
            'span_p90': int(round(_percentile(sorted_spans, 0.90))),
        },
        'distributions': {
            'odd_even': [{'label': k, 'count': v, 'pct': round(100 * v / w_len, 1)} for k, v in odd_even.most_common()],
            'big_small': [{'label': k, 'count': v, 'pct': round(100 * v / w_len, 1)} for k, v in big_small.most_common()],
            'zones': [{'label': k, 'count': v, 'pct': round(100 * v / w_len, 1)} for k, v in zones.most_common(8)],
            'consecutives': [{'label': f'{k}连号', 'count': v, 'pct': round(100 * v / w_len, 1)} for k, v in sorted(consecutives.items())],
            'repeats': [{'label': f'重{k}个', 'count': v, 'pct': round(100 * v / max(1, w_len - 1), 1)} for k, v in sorted(repeats.items())],
            'ac': [{'label': f'AC={k}', 'count': v, 'pct': round(100 * v / w_len, 1)} for k, v in sorted(acs.items())],
        },
        'recommended_filters': recommended_filters,
        'recent_draws': list(reversed(recent_rows[-20:])),
    }
