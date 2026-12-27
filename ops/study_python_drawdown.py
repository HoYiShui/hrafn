"""Maximum close-to-close drawdown over each full history, using bar close times."""
import json
import sys
from decimal import Decimal, getcontext


def drawdown(bars):
    prices = [Decimal(bar['close']) for bar in bars]
    times = [bar['close_time_ms'] for bar in bars]
    # All high-water-mark episodes through the last highest close have recovered.
    last_high = max(range(len(prices)), key=lambda i: (prices[i], i))
    completed = deepest_decline(prices[:last_high + 1], times)
    return dict(bars=len(bars), first_ms=times[0], last_ms=times[-1],
                maximum=deepest_decline(prices, times),
                deepest_recovered=completed if completed['peak_ms'] != completed['trough_ms'] else None)


def deepest_decline(prices, times):
    peak = start = bottom = 0
    for i, price in enumerate(prices):
        if price >= prices[peak]:
            peak = i
        # Compare price/peak exactly, keeping the first equally deep trough.
        if price * prices[start] < prices[bottom] * prices[peak]:
            start, bottom = peak, i
    recovery = next((i for i in range(bottom, len(prices)) if prices[i] >= prices[start]), None)
    loss = (prices[start] - prices[bottom]) * 100 / prices[start]
    return dict(max_drawdown_pct=f'{loss:.8f}', peak_close=str(prices[start]), peak_ms=times[start],
                trough_close=str(prices[bottom]), trough_ms=times[bottom],
                recovered_ms=times[recovery] if recovery is not None else None,
                trough_to_recovery_ms=times[recovery] - times[bottom] if recovery is not None else None,
                peak_to_recovery_ms=times[recovery] - times[start] if recovery is not None else None)


if __name__ == '__main__':
    getcontext().prec = 280  # Two evidence prices can each have 128 significant digits.
    print(json.dumps({s['instrument']: drawdown(s['bars']) for s in json.load(sys.stdin)['series']}))
