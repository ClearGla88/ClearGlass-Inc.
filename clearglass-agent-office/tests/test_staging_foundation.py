from datetime import UTC, datetime, timedelta
from uuid import uuid4

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient

from agent_core.oidc_boundary import Identity, TokenVerifier
from apps.api.staging_foundation import create_staging_app


def test_staging_api_authentication_and_role_boundaries():
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    identities = {
        "operator": Identity("operator", "clearglass", "staging", "operator"),
        "viewer": Identity("viewer", "clearglass", "staging", "viewer"),
    }
    verifier = TokenVerifier(
        "https://issuer.example",
        "office-api",
        {"pinned": key.public_key()},
        identities,
        "clearglass",
        "staging",
        "mfa",
    )

    def no_connection():
        raise AssertionError("authorization must precede database access")

    client = TestClient(create_staging_app(verifier, no_connection))

    def headers(subject, **changes):
        now = datetime.now(UTC)
        claims = {
            "iss": verifier.issuer,
            "aud": verifier.audience,
            "sub": subject,
            "iat": now,
            "exp": now + timedelta(minutes=5),
            "tenant_id": verifier.tenant,
            "environment": "staging",
            "acr": "mfa",
            **changes,
        }
        token = jwt.encode(claims, key, algorithm="RS256", headers={"kid": "pinned", "typ": "at+jwt"})
        return {"Authorization": f"Bearer {token}"}

    assert client.get("/session").status_code == 401
    assert client.get("/session", headers=headers("operator")).json()["role"] == "operator"
    assert client.get("/session", headers=headers("operator", tenant_id="other")).status_code == 401
    assert client.get("/session", headers=headers("operator", environment="production")).status_code == 401
    assert client.get("/session", headers=headers("operator", acr="password")).status_code == 401
    assert client.put(f"/drafts/{uuid4()}", json={"text": "draft"}, headers=headers("viewer")).status_code == 403
    body = {"kind": "payments.send", "text": "test"}
    assert client.post(f"/jobs/{uuid4()}", json=body, headers=headers("operator")).status_code == 422
