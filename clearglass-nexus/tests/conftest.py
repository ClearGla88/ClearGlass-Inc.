"""Shared fixtures. Every object built here is synthetic; nothing is fetched."""

from __future__ import annotations

import json
import os
import sys
import uuid
from typing import Any

import pytest

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
PKG_ROOT = os.path.dirname(TESTS_DIR)
if PKG_ROOT not in sys.path:
    sys.path.insert(0, PKG_ROOT)

from nexus_graph import ontology as o  # noqa: E402

SAMPLE_PATH = os.path.join(PKG_ROOT, "examples", "sample_bundle.json")
TS = "2026-12-08T00:00:00.000Z"
TLP_WHITE = [o.TLP_MARKINGS["white"]]


class Factory:
    """Builds objects that pass the profile; tests then break one thing at a time."""

    def __init__(self) -> None:
        self.analyst = self.new_id("identity")

    @staticmethod
    def new_id(object_type: str) -> str:
        return f"{object_type}--{uuid.uuid4()}"

    def identity(self, object_id: str | None = None, name: str = "Unit test analyst"):
        return {"type": "identity", "spec_version": "2.1", "id": object_id or self.analyst,
                "created": TS, "modified": TS, "name": name,
                "identity_class": "organization", "object_marking_refs": TLP_WHITE}

    def sdo(self, object_type: str, **props: Any) -> dict[str, Any]:
        obj = {"type": object_type, "spec_version": "2.1", "id": self.new_id(object_type),
               "created": TS, "modified": TS, "created_by_ref": self.analyst,
               "object_marking_refs": TLP_WHITE}
        obj.update(props)
        return obj

    def rel(self, source: dict, kind: str, target: dict, confidence: int = 80,
            sources: tuple[str, ...] = ("unit-test-source",), **props: Any) -> dict[str, Any]:
        refs = [{"source_name": s, "description": "unit test evidence"} for s in sources]
        return self.sdo("relationship", relationship_type=kind, source_ref=source["id"],
                        target_ref=target["id"], confidence=confidence,
                        external_references=refs, **props)

    @staticmethod
    def sco(object_type: str, value: str | int) -> dict[str, Any]:
        prop = o.ID_CONTRIBUTING_PROPERTY[object_type]
        return {"type": object_type, "spec_version": "2.1",
                "id": o.sco_id(object_type, value), prop: value}

    def bundle(self, *objects: dict, with_identity: bool = True) -> dict[str, Any]:
        items = ([self.identity()] if with_identity else []) + list(objects)
        return {"type": "bundle", "id": self.new_id("bundle"), "objects": items}


@pytest.fixture
def make() -> Factory:
    return Factory()


@pytest.fixture
def sample_path() -> str:
    return SAMPLE_PATH


@pytest.fixture
def sample() -> dict[str, Any]:
    with open(SAMPLE_PATH, encoding="utf-8") as handle:
        return json.load(handle)


def by_name(bundle: dict[str, Any], name: str) -> dict[str, Any]:
    return next(obj for obj in bundle["objects"] if obj.get("name") == name)


@pytest.fixture
def named():
    return by_name
