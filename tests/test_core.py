import json
import unittest

from orbit import POLICIES, SCENARIOS, doppler_khz, run_benchmark, run_demo, simulate
from orbit.core import DOPPLER_MAX_KHZ

METRICS = (
    "delivery_rate", "mean_latency_ticks", "p95_latency_ticks",
    "mean_handovers", "dropped", "max_abs_doppler_khz",
    "carried_ticks_mean",
)


class TestShape(unittest.TestCase):
    def test_policies_and_scenarios(self):
        self.assertEqual(
            POLICIES,
            ("orbit", "orbit_no_carry", "terrestrial", "fixed_relay"))
        self.assertEqual(
            SCENARIOS,
            ("dense_constellation", "sparse_passes", "polar_route",
             "equatorial_gap", "ground_outage", "burst_traffic"))

    def test_simulate_fields_and_ranges(self):
        for scenario in SCENARIOS:
            for policy in POLICIES:
                r = simulate(policy, scenario, seed=3)
                self.assertEqual(r["policy"], policy)
                self.assertEqual(r["scenario"], scenario)
                self.assertEqual(r["seed"], 3)
                self.assertEqual(r["messages"], 120)
                for key in METRICS:
                    self.assertIsInstance(r[key], (int, float), key)
                self.assertGreaterEqual(r["delivery_rate"], 0.0)
                self.assertLessEqual(r["delivery_rate"], 1.0)
                self.assertEqual(r["delivered"] + r["dropped"], 120)
                self.assertGreaterEqual(r["mean_latency_ticks"], 0.0)
                self.assertGreaterEqual(r["p95_latency_ticks"], 0.0)
                json.dumps(r)  # must be JSON-serialisable

    def test_unknown_policy_and_scenario_raise(self):
        with self.assertRaises(ValueError):
            simulate("carrier_pigeon", "dense_constellation")
        with self.assertRaises(ValueError):
            simulate("orbit", "lunar_route")
        with self.assertRaises(ValueError):
            simulate("orbit", "dense_constellation", messages=0)


class TestDeterminism(unittest.TestCase):
    def test_same_seed_same_result(self):
        for policy in POLICIES:
            self.assertEqual(simulate(policy, "sparse_passes", seed=7),
                             simulate(policy, "sparse_passes", seed=7))

    def test_identical_trace_across_policies(self):
        hashes = {simulate(p, "ground_outage", seed=5)["trace_hash"]
                  for p in POLICIES}
        self.assertEqual(len(hashes), 1)

    def test_different_seed_different_trace(self):
        self.assertNotEqual(
            simulate("orbit", "dense_constellation", seed=1)["trace_hash"],
            simulate("orbit", "dense_constellation", seed=2)["trace_hash"])


class TestHonestModel(unittest.TestCase):
    """The contract's expectations, checked on benchmark averages."""

    @classmethod
    def setUpClass(cls):
        cls.bench = run_benchmark()

    def test_terrestrial_wins_latency_when_up(self):
        dense = self.bench["dense_constellation"]
        self.assertLess(dense["terrestrial"]["mean_latency_ticks"],
                        dense["orbit"]["mean_latency_ticks"])
        self.assertLess(dense["terrestrial"]["mean_latency_ticks"],
                        dense["fixed_relay"]["mean_latency_ticks"])
        burst = self.bench["burst_traffic"]
        self.assertLess(burst["terrestrial"]["mean_latency_ticks"],
                        burst["fixed_relay"]["mean_latency_ticks"])

    def test_fixed_relay_wins_sparse_at_high_constant_latency(self):
        sparse = self.bench["sparse_passes"]
        self.assertGreaterEqual(sparse["fixed_relay"]["delivery_rate"],
                                sparse["orbit"]["delivery_rate"])
        self.assertLess(sparse["fixed_relay"]["mean_latency_ticks"],
                        sparse["orbit"]["mean_latency_ticks"])
        # ...but its constant cost loses to a dense constellation.
        dense = self.bench["dense_constellation"]
        self.assertLess(dense["orbit"]["mean_latency_ticks"],
                        dense["fixed_relay"]["mean_latency_ticks"])

    def test_sparse_orbit_latency_is_brutal(self):
        self.assertGreater(
            self.bench["sparse_passes"]["orbit"]["mean_latency_ticks"],
            5 * self.bench["dense_constellation"]["orbit"]
            ["mean_latency_ticks"])

    def test_no_carry_ablation_collapses_when_sparse(self):
        sparse = self.bench["sparse_passes"]
        self.assertLess(sparse["orbit_no_carry"]["delivery_rate"],
                        sparse["orbit"]["delivery_rate"])
        self.assertLess(sparse["orbit_no_carry"]["delivery_rate"], 0.35)
        # Worse-or-equal delivery in every scenario: storage never hurts
        # availability in this model.
        for scenario in SCENARIOS:
            self.assertLessEqual(
                self.bench[scenario]["orbit_no_carry"]["delivery_rate"],
                self.bench[scenario]["orbit"]["delivery_rate"], scenario)

    def test_orbit_wins_where_terrestrial_absent_or_out(self):
        polar = self.bench["polar_route"]
        self.assertEqual(polar["terrestrial"]["delivery_rate"], 0.0)
        self.assertLess(polar["orbit"]["mean_latency_ticks"],
                        polar["fixed_relay"]["mean_latency_ticks"])
        outage = self.bench["ground_outage"]
        self.assertLess(outage["orbit"]["mean_latency_ticks"],
                        outage["terrestrial"]["mean_latency_ticks"])

    def test_burst_queues_hurt_relay_and_orbit(self):
        burst = self.bench["burst_traffic"]
        dense = self.bench["dense_constellation"]
        self.assertGreater(burst["fixed_relay"]["mean_latency_ticks"],
                           2 * dense["fixed_relay"]["mean_latency_ticks"])
        self.assertLess(burst["orbit"]["delivery_rate"],
                        dense["orbit"]["delivery_rate"])

    def test_carried_and_handovers_only_for_store_carry(self):
        dense = self.bench["dense_constellation"]
        self.assertGreater(dense["orbit"]["carried_ticks_mean"], 0.0)
        self.assertGreater(dense["orbit"]["mean_handovers"], 0.0)
        for policy in ("orbit_no_carry", "terrestrial", "fixed_relay"):
            self.assertEqual(dense[policy]["carried_ticks_mean"], 0.0)


class TestDoppler(unittest.TestCase):
    def test_sign_flips_across_pass(self):
        self.assertGreater(doppler_khz(0.0), 0.0)    # approaching
        self.assertAlmostEqual(doppler_khz(0.5), 0.0, places=9)
        self.assertLess(doppler_khz(1.0), 0.0)       # receding
        self.assertAlmostEqual(doppler_khz(0.0), DOPPLER_MAX_KHZ)
        self.assertAlmostEqual(doppler_khz(1.0), -DOPPLER_MAX_KHZ)

    def test_max_abs_doppler_bounds(self):
        for scenario in SCENARIOS:
            orbit = simulate("orbit", scenario, seed=1)
            self.assertGreater(orbit["max_abs_doppler_khz"], 0.0)
            self.assertLessEqual(orbit["max_abs_doppler_khz"],
                                 DOPPLER_MAX_KHZ)
            for policy in ("terrestrial", "fixed_relay"):
                self.assertEqual(
                    simulate(policy, scenario, seed=1)
                    ["max_abs_doppler_khz"], 0.0)


class TestBenchmarkAndDemo(unittest.TestCase):
    def test_benchmark_shape(self):
        bench = run_benchmark(seeds=(1, 2))
        self.assertEqual(set(bench), set(SCENARIOS))
        for scenario in SCENARIOS:
            self.assertEqual(set(bench[scenario]), set(POLICIES))
            for policy in POLICIES:
                self.assertEqual(set(bench[scenario][policy]), set(METRICS))
                rate = bench[scenario][policy]["delivery_rate"]
                self.assertTrue(0.0 <= rate <= 1.0)
        json.dumps(bench)

    def test_demo_shape(self):
        demo = run_demo(seed=1)
        self.assertEqual(demo["seed"], 1)
        self.assertGreater(demo["doppler_khz_across_pass"]["acquisition"], 0)
        self.assertLess(demo["doppler_khz_across_pass"]["loss_of_signal"], 0)
        for scenario in ("dense_constellation", "sparse_passes"):
            self.assertEqual(set(demo["scenarios"][scenario]), set(POLICIES))
        json.dumps(demo)
        self.assertEqual(demo, run_demo(seed=1))  # deterministic


if __name__ == "__main__":
    unittest.main()
