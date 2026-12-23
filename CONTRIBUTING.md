# Contributing to ClearGlassInc Artemis

## Current tree: checks that run today

Most of this guide describes the original repository layout (`bots/`, `scripts/`, `operations/`, `.github/workflows/operations-finance-bot.yml`). Those paths are not in this tree; see "Repository status" in `README.md`. These checks are the ones that run here, and `.github/workflows/baseline-ci.yml` runs them on every pull request:

```bash
python -m pip install -r requirements.txt     # pinned pytest
python -m pytest -q                           # tests/
python tools/repo_hygiene.py                  # tracked-file safety gate
ruff check --select E9,F .                    # syntax errors and pyflakes
cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked
```

The editable install shown under "Python tooling" completes, but it installs no importable `artemis` package, because that package is not in this tree. It is still a valid way to get the test extras.

Where possible, push from a local clone with `git`. Folders are preserved, `.gitignore` applies, and you can run the checks before anything reaches `main`. Before committing a web upload, review every path in the commit preview.

## Branch strategy

| Branch | Purpose |
|---|---|
| `main` | Production. Protected. All changes via pull request. |
| `claude/<scope>-<id>` | AI-assisted automation branches. Merged by the ops team. |
| `feature/<scope>` | Human-authored feature work. |
| `fix/<scope>` | Bug fixes and hotpatches. |

Branch names should be lowercase, hyphen-separated, and scoped to the change area (e.g., `feature/finance-forecast-api`).

## Development workflow

1. Branch from `main`.
2. Make the smallest safe change that accomplishes the goal.
3. Run tests locally before pushing.
4. Open a pull request against `main` with a clear title and description.
5. CI must pass before merge.

## Python tooling

Python 3.11 is required. All bot and script logic lives in `bots/` and `scripts/`.

```bash
# Set up environment
python -m venv .venv && source .venv/bin/activate
python -m pip install --upgrade pip
# Install the package runtime and test extras while retaining the reviewed
# pytest/plugin versions used by CI.
python -m pip install -c requirements.txt -e ".[test]"

# Run all tests
python -m pytest

# Run a single module
python -m pytest tests/test_operations_finance_bot.py -v
```

Test configuration is defined in `pyproject.toml`. Do not modify `tests/conftest.py` without a clear reason — it manages the Python path for all test imports.

## Finance automation (operations finance bot)

The finance model in `bots/operations_finance_bot.py` uses Python's `Decimal` for all monetary arithmetic. Do not use `float` for any financial calculation.

**Adding a new financial metric:**
1. Add the input field to `ModelInputs` (frozen dataclass).
2. Add the computed field to `ModelOutputs` (frozen dataclass).
3. Update `load_inputs()` to read from `os.getenv()`.
4. Update `calculate_outputs()` with the formula.
5. Update `build_markdown()` to include the metric in the output report.
6. Add a corresponding test in `tests/test_operations_finance_bot.py`.
7. Expose the input as a `workflow_dispatch` parameter in `.github/workflows/operations-finance-bot.yml`.

**Output files:**
- `operations/output/latest.md` — human-readable finance report (most recent run).
- `operations/output/latest.json` — machine-readable payload for downstream integration.
- `operations/output/archive/<timestamp>.md` — immutable historical record.

## CI and workflow standards

- All workflows must declare explicit `permissions:` blocks (principle of least privilege).
- Scheduled bots commit output with `[skip ci]` in the message to prevent feedback loops.
- Workflow dispatch inputs must mirror all environment variables the target script reads.
- Test jobs must cache pip dependencies using `cache: pip`.

## Security

Do not commit secrets, API keys, tokens, or credentials. Use GitHub Actions secrets for all sensitive values. See `SECURITY.md` for the vulnerability reporting process.

This repository and its GitHub Pages site are public. Anyone can download what is committed, and it stays in git history after deletion. Never commit:

- personal documents: statements, receipts, letters, registrar or account records, ID documents;
- email exports (`.eml`, `.mbox`, `.msg`);
- `.env` files (templates end in `.example`), private keys, or Terraform state;
- generated output such as `__pycache__/`, `node_modules/`, or `target/`.

`tools/repo_hygiene.py` blocks the file types and credential formats it recognises. It cannot read inside office documents, so any tracked `.docx`, `.doc`, `.xlsx`, `.pptx`, `.odt`, `.rtf` or `.pdf` fails CI unless it is listed in `tools/public_documents.json` with a reason it may be public. Personal documents have reached this repository through web uploads more than once, so check what a document contains before you list it. If something sensitive does land, a delete commit is not enough: report it privately, rotate any exposed credential, and arrange a history purge.

`tools/public_documents.json` starts with the 21 documents that were already tracked when the check was added. Their entries say they were not reviewed for publication. Replace that reason once someone has reviewed a document, or remove the document.

`tools/blocked_paths.json` lists files removed at the owner's request. CI fails if any of them is tracked again, for example when an old folder is re-uploaded. These entries never go stale.

`tools/repo_hygiene_baseline.json` lists violations that predate the check. Each entry needs a reason. In both files, remove an entry in the same change that removes its file; an entry with no matching tracked file fails the check.

## Code style

- No speculative abstractions. Solve the problem at hand.
- Financial calculations use `Decimal` throughout.
- Dataclasses are frozen (`frozen=True`) to enforce immutability on model inputs and outputs.
- Output files are UTF-8 encoded.
- No runtime dependencies beyond the Python standard library unless explicitly added to `requirements.txt`.
