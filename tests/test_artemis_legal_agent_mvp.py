import unittest

import artemis_legal_agent_mvp as mvp


class _FailsOnceAfterWriting(mvp.DocumentProcessorAgent):
    """Writes its full output to the state, then raises on the first attempt only."""

    def __init__(self) -> None:
        self.calls = 0

    def run(self, state: mvp.LegalCaseState) -> mvp.LegalCaseState:
        self.calls += 1
        result = super().run(state)
        if self.calls == 1:
            raise TimeoutError("transient fault after partial write")
        return result


class _AlwaysFailsAfterWriting(mvp.DocumentProcessorAgent):
    def run(self, state: mvp.LegalCaseState) -> mvp.LegalCaseState:
        super().run(state)
        raise RuntimeError("permanent fault after partial write")


def _clean_run() -> mvp.LegalCaseState:
    return mvp.LegalTechWorkflow(agents=[mvp.DocumentProcessorAgent()]).run(mvp.demo_matter())


class RetryIsolationTests(unittest.TestCase):
    def test_successful_retry_does_not_duplicate_evidence(self):
        result = mvp.LegalTechWorkflow(agents=[_FailsOnceAfterWriting()]).run(mvp.demo_matter())
        clean = _clean_run()
        self.assertEqual(len(result.evidence), len(clean.evidence))
        self.assertEqual(len({e.evidence_id for e in result.evidence}), len(result.evidence))
        self.assertEqual(result.extracted_clauses, clean.extracted_clauses)
        self.assertFalse(result.exceptions)

    def test_retry_is_recorded_in_trace(self):
        result = mvp.LegalTechWorkflow(agents=[_FailsOnceAfterWriting()]).run(mvp.demo_matter())
        self.assertTrue(any("retrying" in line for line in result.trace))

    def test_failed_agent_leaves_no_partial_output(self):
        result = mvp.LegalTechWorkflow(agents=[_AlwaysFailsAfterWriting()]).run(mvp.demo_matter())
        self.assertEqual(result.evidence, [])
        self.assertEqual(result.extracted_clauses, {})
        self.assertTrue(result.degraded)
        self.assertTrue(result.approval_required)
        self.assertEqual(len(result.exceptions), 1)


class FailClosedTests(unittest.TestCase):
    def test_happy_path_is_counsel_gated(self):
        result = mvp.LegalTechWorkflow().run(mvp.demo_matter())
        self.assertTrue(result.approval_required)
        self.assertFalse(result.degraded)

    def test_failed_enrichment_escalates_risk(self):
        result = mvp.demo_exception_scenario()
        self.assertTrue(result.degraded)
        self.assertIn(result.risk_level, (mvp.RiskLevel.HIGH, mvp.RiskLevel.CRITICAL))
        self.assertTrue(result.recommendations[0].startswith("Manually complete"))


if __name__ == "__main__":
    unittest.main()
