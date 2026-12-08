"""The pinned web stack must import cleanly with DeprecationWarning as an error.

CI runs ``pytest -W error::DeprecationWarning``. A pinned dependency that starts
warning at import time breaks test collection before a single test runs: fastapi
0.162.0 imported ``opentelemetry._logs``, which opentelemetry-api 1.46.0
deprecated, and that stopped every API test on 2026-12-07. The import runs in a
fresh interpreter, so this check holds however pytest itself is invoked.
"""

import subprocess
import sys


def test_web_stack_imports_without_deprecation_warnings():
    proc = subprocess.run(  # noqa: S603 - fixed argv: this interpreter and a literal import statement
        [sys.executable, "-W", "error::DeprecationWarning", "-c", "import fastapi.routing, fastapi.testclient"],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr[-2000:]
