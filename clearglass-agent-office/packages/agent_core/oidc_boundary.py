"""Verify issuer-pinned JWT access tokens; resolve authority from trusted server configuration."""

from dataclasses import dataclass
from typing import Literal

import jwt


class IdentityError(ValueError):
    pass


@dataclass(frozen=True)
class Identity:
    subject: str
    tenant: str
    environment: Literal["staging", "production"]
    role: Literal["viewer", "operator"]


@dataclass(frozen=True)
class TokenVerifier:
    issuer: str
    audience: str
    keys: dict[str, str]
    identities: dict[str, Identity]
    tenant: str
    environment: Literal["staging", "production"]
    operator_acr: str

    def authenticate(self, token: str) -> Identity:
        if not self.issuer.startswith("https://") or not self.audience or not self.operator_acr:
            raise IdentityError("identity configuration incomplete")
        if not token or len(token) > 16384:
            raise IdentityError("invalid access token")
        try:
            header = jwt.get_unverified_header(token)
            key_id = header.get("kid")
            if (
                header.get("alg") != "RS256"
                or header.get("typ") != "at+jwt"
                or not isinstance(key_id, str)
                or key_id not in self.keys
                or any(k in header for k in ("jku", "x5u", "jwk", "crit"))
            ):
                raise IdentityError("unsupported access token header")
            claims = jwt.decode(
                token,
                self.keys[key_id],
                algorithms=["RS256"],
                issuer=self.issuer,
                audience=self.audience,
                options={"require": ["exp", "iat", "iss", "aud", "sub"]},
            )
        except jwt.PyJWTError as exc:
            raise IdentityError("invalid access token") from exc
        subject = claims.get("sub")
        if not isinstance(subject, str) or subject not in self.identities:
            raise IdentityError("unassigned identity")
        identity = self.identities[subject]
        if (
            identity.subject != subject
            or identity.tenant != self.tenant
            or identity.environment != self.environment
            or claims.get("tenant_id") != self.tenant
            or claims.get("environment") != self.environment
            or identity.role not in ("viewer", "operator")
        ):
            raise IdentityError("identity outside authorized boundary")
        if identity.role == "operator" and claims.get("acr") != self.operator_acr:
            raise IdentityError("operator authentication assurance insufficient")
        return identity
