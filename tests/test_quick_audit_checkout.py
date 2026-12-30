from pathlib import Path
import re, unittest
from html import unescape

ROOT=Path(__file__).resolve().parents[1]
ACTIVE='https://buy.stripe.com/bJe14obbS7P73XCdys4Ni0a'
INACTIVE='https://buy.stripe.com/8x2eVe7ZG0mFam00LG4Ni03'
class CheckoutContract(unittest.TestCase):
    def test_four_checkout_surfaces_use_live_existing_link(self):
        for name in ['offers/security-quick-audit.html','pricing.html','store.html','logo-badge.js']:
            with self.subTest(name=name):
                s=(ROOT/name).read_text()
                self.assertTrue(ACTIVE in s, name+": active link missing")
                self.assertTrue(INACTIVE not in s, name+": retired link remains")
    def test_offer_matches_approved_scope_and_amount(self):
        for name in ['offers/security-quick-audit.html','pricing.html','store.html']:
            with self.subTest(name=name):
                s=unescape((ROOT/name).read_text()).replace('\xa0',' ')
                self.assertIn('Security Quick-Audit',s)
                self.assertTrue('CAD $281.37' in s, name+': wrong displayed amount')
                self.assertIn('Microsoft 365',s)
                self.assertIn('Windows',s)
                self.assertIn('3–5 business days',s)
                self.assertNotIn('48-Hour Risk & Transparency Snapshot',s)
    def test_referral_labels_do_not_advertise_old_price(self):
        import subprocess
        paths=subprocess.check_output(['git','-C',str(ROOT),'ls-files','-z','*.html','*.js']).decode().split('\0')
        for name in filter(None,paths):
            s=(ROOT/name).read_text(errors='replace')
            if 'security-quick-audit.html' not in s and name!='logo-badge.js': continue
            for line in s.splitlines():
                if re.search(r'(?:Quick.Audit|Snapshot|security review|security-quick-audit\.html)',line,re.I) and re.search(r'\$249(?![.\d])|\$%?249(?![.\d])',line):
                    self.fail(f'{name}: stale Quick-Audit referral quote')
if __name__=='__main__': unittest.main()
