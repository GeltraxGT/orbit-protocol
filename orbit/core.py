"""Orbit Protocol core simulation.

Research toy. Python stdlib only. No real orbital mechanics, no TLEs, no
link budget: pass schedules are periodic windows with seeded jitter and
invented constants, stated here so the numbers can be argued with.

Model
-----
Time is in ticks; 1 tick = 1 minute (a modelling choice, not a claim).
For a given (scenario, seed) one trace is generated -- message arrivals,
source/destination pass windows, simultaneous-visibility windows and
terrestrial outage windows -- and every policy is run over that identical
trace, so policy differences are policy differences, not luck. The trace
fingerprint is returned as ``trace_hash`` so tests (and readers) can check
the identical-trace property instead of trusting it.

Policies
--------
- ``orbit``: LEO store-carry-forward. Upload on a pass over the source,
  carry on board (handing over between satellites while stored), download
  on a later pass over the destination. Passes have finite capacity, so a
  burst queues at the source across several passes.
- ``orbit_no_carry``: ablation. No storage: a message moves only inside a
  simultaneous-visibility window where one satellite sees both ends.
  Otherwise it waits at the source and drops after the TTL. This is the
  control that shows what store-carry actually buys.
- ``terrestrial``: fixed ground links. Very low latency while the path is
  up; messages queue through outages and drop after the TTL; absent
  entirely where there is no infrastructure (``polar_route``).
- ``fixed_relay``: always-visible high relay, GEO-like. Constant high
  latency plus a narrow-bandwidth queue (one message per few ticks), so
  it wins availability when passes are sparse and loses badly under a
  burst.

Doppler is modelled from radial velocity across a pass: approach gives a
positive shift, closest approach zero, recession negative, magnitude
capped at ``DOPPLER_MAX_KHZ``. ``max_abs_doppler_khz`` is the largest
magnitude sampled at an upload/download (or over the schedule when nothing
was delivered) for the orbit policies, and 0.0 for the others.

Honest expectations, encoded as tests rather than assumed: terrestrial
wins latency whenever its path is up; the fixed relay wins sparse-pass
availability/latency at a high constant cost; orbit wins only where
terrestrial is absent or out and passes are frequent enough; sparse
passes make orbit latency brutal; the no-carry ablation collapses when
simultaneous visibility is rare.
"""

from __future__ import annotations

import hashlib
import math
import random

POLICIES = ("orbit", "orbit_no_carry", "terrestrial", "fixed_relay")
SCENARIOS = (
    "dense_constellation",
    "sparse_passes",
    "polar_route",
    "equatorial_gap",
    "ground_outage",
    "burst_traffic",
)

TTL_TICKS = 600            # drop a message undelivered after 10 model-hours
ARRIVAL_WINDOW = 720       # messages arrive over 12 model-hours
DOPPLER_MAX_KHZ = 48.0     # cap, roughly LEO at ~2 GHz; invented constant
RELAY_BASE_LATENCY = 45    # ticks; GEO-like constant, deliberately large
RELAY_SERVICE_TICKS = 4.0  # narrow bandwidth: one message per 4 ticks
TERRESTRIAL_LATENCY = 2    # ticks while the path is up
TERRESTRIAL_SERVICE_TICKS = 0.2

# Per-scenario invented constants. Pass intervals/durations in ticks.
#   src_interval / dst_interval: mean gap between passes over each end
#   dst_offset: typical delay from a source pass to the next destination pass
#   pass_duration / pass_capacity: contact window length / messages per pass
#   simul_interval: mean gap between simultaneous-visibility windows
#   handover_period: carried ticks per inter-satellite handover
#   terrestrial: "up" (rare short outages), "outages" (long recurring),
#                "patchy" (frequent), or "absent" (no infrastructure)
#   burst: arrivals cluster into bursts instead of spreading out
_SCENARIO_PARAMS = {
    "dense_constellation": dict(
        src_interval=35, dst_interval=35, dst_offset=16, pass_duration=8,
        pass_capacity=16, simul_interval=110, handover_period=12,
        terrestrial="up", burst=False,
    ),
    "sparse_passes": dict(
        src_interval=300, dst_interval=300, dst_offset=150, pass_duration=8,
        pass_capacity=80, simul_interval=2600, handover_period=90,
        terrestrial="up", burst=False,
    ),
    "polar_route": dict(
        # Orbits converge near the poles: passes are comparatively frequent,
        # but there is no terrestrial infrastructure and a GEO-like relay is
        # degraded at high latitude (higher latency, narrower queue).
        src_interval=55, dst_interval=80, dst_offset=30, pass_duration=9,
        pass_capacity=24, simul_interval=420, handover_period=30,
        terrestrial="absent", burst=False,
        relay_latency=75, relay_service=7.0,
    ),
    "equatorial_gap": dict(
        # Destination sits in a coverage gap: its passes are rare, and the
        # terrestrial path is patchy.
        src_interval=90, dst_interval=180, dst_offset=90, pass_duration=8,
        pass_capacity=48, simul_interval=900, handover_period=45,
        terrestrial="patchy", burst=False,
    ),
    "ground_outage": dict(
        src_interval=45, dst_interval=45, dst_offset=20, pass_duration=8,
        pass_capacity=16, simul_interval=260, handover_period=20,
        terrestrial="outages", burst=False,
    ),
    "burst_traffic": dict(
        src_interval=50, dst_interval=50, dst_offset=22, pass_duration=8,
        pass_capacity=6, simul_interval=220, handover_period=15,
        terrestrial="up", burst=True,
    ),
}

# Terrestrial outage regimes: (period, duration) in ticks; None = no outages.
_OUTAGES = {
    "up": (1440, 20),        # rare, short
    "outages": (480, 300),   # long recurring outage, most of the time down
    "patchy": (240, 130),    # down more than half the time
    "absent": None,
}

_METRIC_KEYS = (
    "delivery_rate", "mean_latency_ticks", "p95_latency_ticks",
    "mean_handovers", "dropped", "max_abs_doppler_khz",
    "carried_ticks_mean",
)


def doppler_khz(phase, max_khz=DOPPLER_MAX_KHZ):
    """Doppler shift across a pass.

    ``phase`` is 0.0 at acquisition, 0.5 at closest approach, 1.0 at loss
    of signal. Approach (phase < 0.5) is positive, recession negative.
    """
    phase = min(1.0, max(0.0, float(phase)))
    return max_khz * math.cos(math.pi * phase)


def _seeded_rng(scenario, seed):
    digest = hashlib.sha256(f"orbit:{scenario}:{seed}".encode()).digest()
    return random.Random(int.from_bytes(digest[:8], "big"))


def _passes(rng, interval, duration, first_offset, horizon):
    windows = []
    start = first_offset
    while start < horizon:
        jitter = rng.uniform(-0.15, 0.15) * interval
        s = max(0.0, start + jitter)
        # Pass geometry varies: a low-elevation pass sees less radial
        # velocity, so its Doppler extreme is a fraction of the cap.
        windows.append((s, s + duration,
                        DOPPLER_MAX_KHZ * rng.uniform(0.55, 1.0)))
        start += interval
    return windows


def _make_trace(scenario, seed, messages):
    """One deterministic trace shared by every policy."""
    p = _SCENARIO_PARAMS[scenario]
    rng = _seeded_rng(scenario, seed)
    horizon = ARRIVAL_WINDOW + TTL_TICKS + max(p["src_interval"],
                                               p["dst_interval"])

    if p["burst"]:
        # A few burst centres; arrivals cluster tightly around them.
        centres = sorted(rng.uniform(40, ARRIVAL_WINDOW - 40)
                         for _ in range(4))
        arrivals = sorted(
            min(ARRIVAL_WINDOW, max(0.0, rng.choice(centres)
                                    + rng.gauss(0, 6)))
            for _ in range(messages)
        )
    else:
        arrivals = sorted(rng.uniform(0, ARRIVAL_WINDOW)
                          for _ in range(messages))

    src_offset = rng.uniform(0, p["src_interval"])
    src_passes = _passes(rng, p["src_interval"], p["pass_duration"],
                         src_offset, horizon)
    dst_passes = _passes(rng, p["dst_interval"], p["pass_duration"],
                         src_offset + p["dst_offset"], horizon)
    simul_passes = _passes(rng, p["simul_interval"], p["pass_duration"],
                           rng.uniform(0, p["simul_interval"]), horizon)

    outage_spec = _OUTAGES[p["terrestrial"]]
    outages = []
    if outage_spec is not None:
        period, duration = outage_spec
        start = rng.uniform(0, period)
        while start < horizon:
            outages.append((start, start + duration))
            start += period

    fingerprint = repr((
        [round(a, 3) for a in arrivals],
        [(round(s, 3), round(e, 3), round(d, 3)) for s, e, d in src_passes],
        [(round(s, 3), round(e, 3), round(d, 3)) for s, e, d in dst_passes],
        [(round(s, 3), round(e, 3), round(d, 3)) for s, e, d in simul_passes],
        [(round(s, 3), round(e, 3)) for s, e in outages],
    ))
    return {
        "arrivals": arrivals,
        "src_passes": src_passes,
        "dst_passes": dst_passes,
        "simul_passes": simul_passes,
        "outages": outages,
        "hash": hashlib.sha256(fingerprint.encode()).hexdigest()[:16],
    }


def _doppler_at(passes, tick):
    """|Doppler| at a tick inside (or nearest to) a pass window."""
    best = None
    for start, end, dmax in passes:
        if start <= tick <= end:
            phase = (tick - start) / (end - start) if end > start else 0.5
            return abs(doppler_khz(phase, dmax))
        distance = start - tick if tick < start else tick - end
        if best is None or distance < best[0]:
            best = (distance, 0.0 if tick < start else 1.0, dmax)
    return abs(doppler_khz(best[1], best[2])) if best else 0.0


def _assign_pass(passes, capacity, earliest, deadline, used):
    """Earliest pass slot at/after ``earliest`` and by ``deadline``.

    ``used`` maps pass index -> messages already booked. Returns
    (tick, pass_index) or None. The tick is the later of the pass start
    and ``earliest``, plus one tick per message already in that pass.
    """
    for i, (start, end, _dmax) in enumerate(passes):
        if end < earliest:
            continue
        if start > deadline:
            break
        if used.get(i, 0) >= capacity:
            continue
        tick = max(start, earliest) + used.get(i, 0)
        if tick > deadline:
            continue
        used[i] = used.get(i, 0) + 1
        return tick, i
    return None


def _run_orbit(trace, p, carry):
    latencies, handovers, carried, dopplers = [], [], [], []
    dropped = 0
    up_used, down_used, simul_used = {}, {}, {}
    for arrival in trace["arrivals"]:
        deadline = arrival + TTL_TICKS
        if not carry:
            slot = _assign_pass(trace["simul_passes"], p["pass_capacity"],
                                arrival, deadline, simul_used)
            if slot is None:
                dropped += 1
                continue
            tick, _ = slot
            delivery = tick + 2  # bent-pipe through one satellite
            if delivery > deadline:
                dropped += 1
                continue
            latencies.append(delivery - arrival)
            handovers.append(0)
            carried.append(0.0)
            dopplers.append(_doppler_at(trace["simul_passes"], tick))
            continue

        up = _assign_pass(trace["src_passes"], p["pass_capacity"],
                          arrival, deadline, up_used)
        if up is None:
            dropped += 1
            continue
        upload, _ = up
        down = _assign_pass(trace["dst_passes"], p["pass_capacity"],
                            upload + 2, deadline, down_used)
        if down is None:
            dropped += 1  # expired on board; upload slot was still spent
            continue
        download, _ = down
        latencies.append(download - arrival)
        carried_ticks = download - upload
        carried.append(carried_ticks)
        handovers.append(int(carried_ticks // p["handover_period"]))
        dopplers.append(max(_doppler_at(trace["src_passes"], upload),
                            _doppler_at(trace["dst_passes"], download)))
    if not dopplers:
        # Nothing delivered: report the schedule's own Doppler extreme,
        # sampled at pass acquisition, rather than pretending it was 0.
        all_passes = trace["src_passes"] + trace["dst_passes"]
        dopplers = [abs(doppler_khz(0.0))] if all_passes else [0.0]
    return latencies, handovers, carried, dropped, max(dopplers)


def _run_terrestrial(trace, p):
    if p["terrestrial"] == "absent":
        return [], [], [], len(trace["arrivals"]), 0.0
    latencies, dropped = [], 0
    server_free = 0.0
    for arrival in trace["arrivals"]:
        start = max(arrival, server_free)
        # Queue through outages: push the start past any window covering it.
        moved = True
        while moved:
            moved = False
            for o_start, o_end in trace["outages"]:
                if o_start <= start < o_end:
                    start = o_end
                    moved = True
        delivery = start + TERRESTRIAL_SERVICE_TICKS + TERRESTRIAL_LATENCY
        if delivery - arrival > TTL_TICKS:
            dropped += 1  # expired in the queue; server slot not spent
            continue
        server_free = start + TERRESTRIAL_SERVICE_TICKS
        latencies.append(delivery - arrival)
    return latencies, [0] * len(latencies), [0.0] * len(latencies), dropped, 0.0


def _run_fixed_relay(trace, p):
    base = p.get("relay_latency", RELAY_BASE_LATENCY)
    service = p.get("relay_service", RELAY_SERVICE_TICKS)
    latencies, dropped = [], 0
    server_free = 0.0
    for arrival in trace["arrivals"]:
        start = max(arrival, server_free)
        delivery = start + service + base
        if delivery - arrival > TTL_TICKS:
            dropped += 1
            continue
        server_free = start + service
        latencies.append(delivery - arrival)
    return latencies, [0] * len(latencies), [0.0] * len(latencies), dropped, 0.0


def _p95(values):
    if not values:
        return 0.0
    ordered = sorted(values)
    rank = max(1, math.ceil(0.95 * len(ordered)))
    return ordered[rank - 1]


def _mean(values):
    return sum(values) / len(values) if values else 0.0


def simulate(policy, scenario, seed=1, messages=120):
    """Run one policy over one scenario's seeded trace. Returns metrics."""
    if policy not in POLICIES:
        raise ValueError(f"unknown policy: {policy!r} (have {POLICIES})")
    if scenario not in SCENARIOS:
        raise ValueError(f"unknown scenario: {scenario!r} (have {SCENARIOS})")
    if not isinstance(messages, int) or messages <= 0:
        raise ValueError("messages must be a positive int")

    p = _SCENARIO_PARAMS[scenario]
    trace = _make_trace(scenario, seed, messages)
    if policy == "orbit":
        lat, hand, carried, dropped, doppler = _run_orbit(trace, p, True)
    elif policy == "orbit_no_carry":
        lat, hand, carried, dropped, doppler = _run_orbit(trace, p, False)
    elif policy == "terrestrial":
        lat, hand, carried, dropped, doppler = _run_terrestrial(trace, p)
    else:
        lat, hand, carried, dropped, doppler = _run_fixed_relay(trace, p)

    return {
        "policy": policy,
        "scenario": scenario,
        "seed": seed,
        "messages": messages,
        "delivered": len(lat),
        "delivery_rate": round(len(lat) / messages, 4),
        "mean_latency_ticks": round(_mean(lat), 4),
        "p95_latency_ticks": round(_p95(lat), 4),
        "mean_handovers": round(_mean(hand), 4),
        "dropped": dropped,
        "max_abs_doppler_khz": round(doppler, 4),
        "carried_ticks_mean": round(_mean(carried), 4),
        "trace_hash": trace["hash"],
    }


def run_benchmark(seeds=(1, 2, 3, 4, 5)):
    """{scenario: {policy: metrics averaged over seeds}}."""
    seeds = tuple(seeds)
    if not seeds:
        raise ValueError("seeds must be non-empty")
    result = {}
    for scenario in SCENARIOS:
        result[scenario] = {}
        for policy in POLICIES:
            runs = [simulate(policy, scenario, seed=s) for s in seeds]
            result[scenario][policy] = {
                key: round(_mean([r[key] for r in runs]), 4)
                for key in _METRIC_KEYS
            }
    return result


def run_demo(seed=1):
    """Small trace summary: every policy on one dense and one sparse trace."""
    return {
        "seed": seed,
        "tick_minutes": 1,
        "note": ("In-model simulation only: invented pass schedules and "
                 "constants, no real orbital mechanics."),
        "doppler_khz_across_pass": {
            "acquisition": round(doppler_khz(0.0), 4),
            "closest_approach": round(doppler_khz(0.5), 4),
            "loss_of_signal": round(doppler_khz(1.0), 4),
        },
        "scenarios": {
            scenario: {policy: simulate(policy, scenario, seed=seed,
                                         messages=40)
                       for policy in POLICIES}
            for scenario in ("dense_constellation", "sparse_passes")
        },
    }
