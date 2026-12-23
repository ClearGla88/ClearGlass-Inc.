"""Atheris target for the bounded WAV header parser."""

import io
import sys

import atheris

with atheris.instrument_imports():
    from clearshield_core.errors import AudioError
    from clearshield_core.wavfile import parse_header


def test_one_input(data: bytes) -> None:
    for file_size in (len(data), len(data) + 1 + (data[0] if data else 0)):
        try:
            info = parse_header(io.BytesIO(data), file_size)
        except AudioError:
            continue
        assert 0 <= info.available_bytes <= info.declared_bytes
        assert info.data_offset <= file_size
        assert info.block_align == info.channels * info.bits // 8


if __name__ == "__main__":
    atheris.Setup(sys.argv, test_one_input)
    atheris.Fuzz()
