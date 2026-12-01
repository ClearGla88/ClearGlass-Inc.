import unittest

from legal_intelligence_core import LegalAssignment, LegalStatus, SupremeLegalIntelligenceCore


def modules_for(objective: str) -> tuple[str, ...]:
    assignment = LegalAssignment(objective=objective, jurisdiction="Ontario", facts=("confirmed",))
    return SupremeLegalIntelligenceCore().plan(assignment).modules


class InferModulesTests(unittest.TestCase):
    def test_words_containing_ai_do_not_trigger_privacy_ai(self):
        # "claim", "maintain" and "explain" contain the letters "ai" but say nothing about AI.
        self.assertNotIn("privacy_ai", modules_for("Review a litigation claim for damages"))
        self.assertNotIn("privacy_ai", modules_for("Maintain the board minutes"))
        self.assertNotIn("privacy_ai", modules_for("Explain the payment terms"))

    def test_real_ai_and_privacy_terms_still_trigger_privacy_ai(self):
        self.assertIn("privacy_ai", modules_for("Assess our AI vendor contract"))
        self.assertIn("privacy_ai", modules_for("Privacy impact of automated decisions"))

    def test_existing_module_routing_is_preserved(self):
        self.assertIn("litigation", modules_for("Review a litigation claim for damages"))
        self.assertIn("contracts", modules_for("Redline the services agreement"))
        self.assertIn("investigations", modules_for("Preserve evidence for the investigation"))
        self.assertIn("corporate_governance", modules_for("Corporate governance review"))

    def test_unmatched_objective_falls_back_to_compliance(self):
        self.assertEqual(modules_for("Maintain the board minutes"), ("compliance",))


class PlanStatusTests(unittest.TestCase):
    def test_missing_jurisdiction_requires_counsel(self):
        plan = SupremeLegalIntelligenceCore().plan(LegalAssignment(objective="Review contract"))
        self.assertEqual(plan.final_status, LegalStatus.COUNSEL_AUTHORIZATION_REQUIRED)
        self.assertTrue(plan.questions)


if __name__ == "__main__":
    unittest.main()
