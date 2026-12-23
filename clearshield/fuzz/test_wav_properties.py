"""Optional property tests for WAV headers; requires Hypothesis."""

import io
import struct

from hypothesis import given, settings, strategies as st

from clearshield_core.errors import AudioError
from clearshield_core.wavfile import parse_header


@settings(max_examples=2000, deadline=None, database=None)
@given(st.binary(max_size=2048))
def test_arbitrary_wav_headers_have_bounded_results(data):
    try:
        info = parse_header(io.BytesIO(data), len(data))
    except AudioError:
        return
    assert 0 <= info.available_bytes <= info.declared_bytes
    assert info.data_offset + info.available_bytes <= len(data)
    assert info.block_align == info.channels * info.bits // 8


@settings(max_examples=2000, deadline=None, database=None)
@given(
    st.sampled_from([(1, 8), (1, 16), (1, 24), (1, 32), (3, 32), (3, 64)]),
    st.integers(min_value=1, max_value=32),
    st.integers(min_value=1, max_value=1_000_000),
    st.binary(max_size=128),
)
def test_valid_wav_headers_preserve_format_and_size(format_bits, channels, rate, samples):
    tag, bits = format_bits
    alignment = channels * bits // 8
    fmt = struct.pack("<HHIIHH", tag, channels, rate, rate * alignment, alignment, bits)
    body = b"WAVEfmt " + struct.pack("<I", len(fmt)) + fmt
    body += b"data" + struct.pack("<I", len(samples)) + samples
    raw = b"RIFF" + struct.pack("<I", len(body)) + body
    info = parse_header(io.BytesIO(raw), len(raw))
    assert (info.encoding, info.bits, info.channels, info.rate) == (
        "pcm" if tag == 1 else "float", bits, channels, rate
    )
    assert info.declared_bytes == info.available_bytes == len(samples)


@settings(max_examples=2000, deadline=None, database=None)
@given(st.binary(max_size=15))
def test_truncated_fmt_chunk_is_rejected_after_stale_size_check(fmt_prefix):
    raw = b"RIFF" + struct.pack("<I", 32) + b"WAVEfmt " + struct.pack("<I", 16) + fmt_prefix
    try:
        parse_header(io.BytesIO(raw), 36)
    except AudioError as exc:
        assert str(exc) == "fmt chunk is truncated"
    else:
        raise AssertionError("truncated format chunk was accepted")
