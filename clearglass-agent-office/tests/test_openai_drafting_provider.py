from types import SimpleNamespace
from unittest.mock import Mock

from agent_core.providers import OfflineProvider, OpenAIProvider, provider_from_env


def test_openai_is_off_by_default_and_requires_explicit_live_enable():
    assert isinstance(provider_from_env({}), OfflineProvider)
    assert isinstance(
        provider_from_env({"OFFICE_LLM_PROVIDER": "openai", "OPENAI_API_KEY": "fixture"}), OfflineProvider
    )
    assert isinstance(
        provider_from_env({"OFFICE_LLM_PROVIDER": "openai", "OFFICE_OPENAI_LIVE": "1"}),
        OfflineProvider,
    )


def test_openai_text_only_call_is_bounded_and_does_not_store_response():
    client = Mock()
    client.responses.create.return_value = SimpleNamespace(status="completed", output_text="  Draft text. ")
    provider = OpenAIProvider(client, "fixture-model")
    assert provider.rewrite("Draft", "briefing") == "Draft text."
    args = client.responses.create.call_args.kwargs
    assert args["store"] is False
    assert args["tools"] == []
    assert args["max_output_tokens"] == 800
    assert provider.rewrite("a" * 8001, "briefing") is None
    assert client.responses.create.call_count == 1


def test_openai_errors_and_incomplete_responses_keep_template():
    client = Mock()
    provider = OpenAIProvider(client, "fixture-model")
    client.responses.create.return_value = SimpleNamespace(status="incomplete", output_text="partial")
    assert provider.rewrite("Draft", "briefing") is None
    client.responses.create.side_effect = TimeoutError("not logged")
    assert provider.rewrite("Draft", "briefing") is None
