# Orbit Protocol — Contract
Research toy simulation. Python stdlib only. GeltraxGT only. No backdating, no credentials.
Idea: satellite handover — LEO passes over ground stations, Doppler shift during a pass, ground-station scheduling, store-carry-forward between passes when source and destination are never simultaneously visible.

## Shared model (binding)
- Time in ticks (1 tick = 1 minute, stated as modelling choice). Deterministic seeded traces; identical message stream and pass schedule across policies for a given (scenario, seed).
- Policies: `orbit` (LEO store-carry: upload on a pass over source, carry on board / hand over between satellites, download on a pass over destination), `orbit_no_carry` (ablation: only delivers when one satellite sees both ends in the same pass window; otherwise waits at source, drops after TTL), `terrestrial` (fixed ground links: low latency when the path is up, unavailable during outages / no infrastructure), `fixed_relay` (always-visible high relay, GEO-like: constant high latency + narrow bandwidth queue).
- Scenarios: `dense_constellation`, `sparse_passes`, `polar_route`, `equatorial_gap`, `ground_outage`, `burst_traffic`.
- Metrics per policy/scenario: delivery_rate, mean_latency_ticks, p95_latency_ticks, mean_handovers, dropped, max_abs_doppler_khz (orbit policies; 0 or null-free numeric for others), carried_ticks_mean (time messages spend stored on board; 0 for non-orbit). All JSON-serialisable floats/ints.
- Doppler: modelled from radial velocity sign/magnitude across a pass (approach = positive shift, recede = negative), magnitude capped by a stated constant; compensation residual may be reported but max_abs_doppler_khz is required.
- Honest expectations to test, not assume: terrestrial wins latency whenever its path is up; fixed_relay wins availability in sparse passes at high latency; orbit wins only where terrestrial is absent/out and passes are frequent enough; sparse passes make orbit latency brutal; no-carry ablation should collapse when simultaneous visibility is rare.

## Slice A (core, clone -a, branch slice-a-core)
Package `orbit/` (`__init__.py`, `core.py`): `POLICIES`, `SCENARIOS` tuples; `simulate(policy, scenario, seed=1, messages=120) -> dict` with the metrics above plus policy/scenario/seed/messages; `run_benchmark(seeds=(1,2,3,4,5)) -> dict` shaped `{scenario: {policy: averaged_metrics}}`; `run_demo(seed=1) -> dict` small trace summary. Unknown policy/scenario raises ValueError. Tests `tests/test_core.py`: determinism, identical traces across policies (expose or infer), delivery in [0,1], ablation worse-or-equal in sparse, doppler sign/magnitude sanity if exposed, benchmark shape. Owns: orbit/, tests/test_core.py.

## Slice B (SPEC/bench/CLI, clone -b, branch slice-b-spec)
`SPEC.md` RFC-style, explicitly not IETF: pass geometry, contact windows, handover, store-carry, Doppler model + compensation, ground-station scheduling conflicts, TTL/drop rules, measurement rules, abuse (spoofed ephemeris, jammed uplinks, queue flooding, priority inflation), honest limits (no real orbital mechanics/TLEs, invented constants, no link budget). `bench/bench.py`: imports core if present else refuses exit 2 with no fabricated results; writes `bench/results.json` from run_benchmark. CLI `bin/orbit demo|bench|sim` exit 0/2/1, exec bit 100755; `sim` prints one scenario/policy table. Tests `tests/test_cli.py` tolerant of core absence. Owns: SPEC.md, bench/, bin/, tests/test_cli.py.

## Slice C (demo, clone -c, branch slice-c-demo)
`web/index.html` + `web/orbit.js` + `web/style.css`, zero external resources: Earth with ground stations, satellite(s) on orbit arcs, pass/contact highlighting, Doppler readout sign flipping across a pass, message store-carry queue counters in words, policy/scenario toggles on same seeded miniature, labelled in-browser simulation, keyboard + reduced-motion, loading state, favicon inline. Root `index.html` redirects to web/. Owns: web/, index.html.

## Integration (coordinator)
Merge PRs only after green CI (Python 3.10 + 3.12). Real benchmark numbers in README with honest losses, screenshots/GIF in docs/screenshots/, verify fresh clone tests, CI green on main, Pages 200, exec bits 100755 remote.
