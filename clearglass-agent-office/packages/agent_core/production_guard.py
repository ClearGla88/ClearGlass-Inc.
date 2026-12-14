"""The legacy runtime must never present itself as production-ready."""


def require_nonproduction(env: str) -> None:
    if env.lower() == "production":
        raise RuntimeError(
            "Production release blocked: PostgreSQL runtime integration, identity, "
            "worker isolation and independently verified acceptance are outstanding"
        )
