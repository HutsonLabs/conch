"""repo-standard end to end (tests/test-standard.sh), when bash is here."""
import os
import shutil
import subprocess
import unittest

from kittest import REPO, KitCase


@unittest.skipUnless(shutil.which("bash"), "needs bash")
class StandardTest(KitCase):
    def test_adopt_and_gates(self):
        r = subprocess.run(["bash", str(REPO / "tests" / "test-standard.sh")], capture_output=True, text=True,
                           env=dict(os.environ), timeout=300)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)


if __name__ == "__main__":
    unittest.main()
