"""ElevenLabs text-to-speech wrapper for the voice assistant.

Set ELEVENLABS_API_KEY (and optionally ELEVENLABS_VOICE_ID) in backend/.env.
synthesize() returns raw WAV bytes (16-bit PCM, mono, 16kHz) ready to
base64-encode and publish to the robot's speaker over /audio_play_data.
"""

import os
import struct

try:
    from elevenlabs.client import ElevenLabs
    _SDK_AVAILABLE = True
except ImportError:
    _SDK_AVAILABLE = False

ELEVENLABS_API_KEY = os.environ.get("ELEVENLABS_API_KEY", "").strip()
ELEVENLABS_VOICE_ID = os.environ.get("ELEVENLABS_VOICE_ID", "Rachel").strip()
SAMPLE_RATE = 16000

AVAILABLE = _SDK_AVAILABLE and bool(ELEVENLABS_API_KEY)

_client = None


def _get_client():
    global _client
    if _client is None:
        _client = ElevenLabs(api_key=ELEVENLABS_API_KEY)
    return _client


def synthesize(text: str) -> bytes:
    """Return WAV audio bytes for `text`. Raises RuntimeError if not configured."""
    if not AVAILABLE:
        raise RuntimeError(
            "ElevenLabs not configured — install `elevenlabs` and set "
            "ELEVENLABS_API_KEY in backend/.env"
        )
    client = _get_client()
    audio_chunks = client.text_to_speech.convert(
        voice_id=ELEVENLABS_VOICE_ID,
        text=text,
        model_id="eleven_turbo_v2_5",
        output_format=f"pcm_{SAMPLE_RATE}",
    )
    pcm = b"".join(audio_chunks)
    return _pcm_to_wav(pcm, sample_rate=SAMPLE_RATE)


def _pcm_to_wav(pcm: bytes, sample_rate: int = SAMPLE_RATE, channels: int = 1) -> bytes:
    data_size = len(pcm)
    header = struct.pack(
        '<4sI4s4sIHHIIHH4sI',
        b'RIFF', 36 + data_size, b'WAVE', b'fmt ', 16, 1, channels,
        sample_rate, sample_rate * channels * 2, channels * 2, 16,
        b'data', data_size,
    )
    return header + pcm
