"""Push-to-talk voice pipeline: mic PCM (via ROS) -> STT (faster-whisper) ->
LLM (llm_client) -> TTS (tts_client) -> robot speaker (via ROS).

Audio arrives from mic_node.py as 48kHz stereo int16 chunks over
/audio_capture. We buffer while "listening", then downmix + resample to
16kHz mono for Whisper on stop.

Gracefully disables transcription if faster-whisper isn't installed:
    pip install faster-whisper
"""

import asyncio
import base64
import threading
from typing import Callable, Optional

import numpy as np

try:
    from faster_whisper import WhisperModel
    _WHISPER_AVAILABLE = True
except ImportError:
    _WHISPER_AVAILABLE = False

import llm_client
import tts_client

AVAILABLE = _WHISPER_AVAILABLE

MIC_SAMPLE_RATE = 48000
MIC_CHANNELS = 2
TARGET_SAMPLE_RATE = 16000
MIN_AUDIO_SECONDS = 0.3

_model = None
_model_lock = threading.Lock()


def _get_model():
    global _model
    if _model is None:
        with _model_lock:
            if _model is None:
                print("[voice] Loading faster-whisper 'base.en' model (first run downloads it)...")
                _model = WhisperModel("base.en", device="cpu", compute_type="int8")
                print("[voice] Whisper model loaded")
    return _model


def _downmix_and_resample(samples) -> np.ndarray:
    """Stereo int16 @ 48kHz -> mono float32 [-1, 1] @ 16kHz (simple decimation)."""
    arr = np.asarray(samples, dtype=np.int16)
    if MIC_CHANNELS == 2:
        usable = (len(arr) // 2) * 2
        arr = arr[:usable].reshape(-1, 2).mean(axis=1)
    step = max(1, MIC_SAMPLE_RATE // TARGET_SAMPLE_RATE)
    return (arr[::step]).astype(np.float32) / 32768.0


class VoiceSession:
    """One global push-to-talk session (single robot, single user at a time)."""

    def __init__(self):
        self.listening = False
        self.busy = False
        self.history: list[dict] = []
        self._buffer: list = []
        self._buf_lock = threading.Lock()
        self.on_status: Optional[Callable[[str], None]] = None
        self.on_transcript: Optional[Callable[[str], None]] = None
        self.on_reply: Optional[Callable[[str], None]] = None

    def _emit_status(self, status: str):
        if self.on_status:
            self.on_status(status)

    def feed_audio(self, msg: dict):
        """Callback for ros_bridge's /audio_capture subscription (runs on
        roslibpy's background thread)."""
        if not self.listening:
            return
        data = msg.get("data") or []
        with self._buf_lock:
            self._buffer.extend(data)

    def start_listening(self):
        with self._buf_lock:
            self._buffer = []
        self.listening = True
        self._emit_status("listening")

    async def stop_listening_and_respond(self, publish_audio: Callable[[str], bool]) -> dict:
        """Stop capturing and run the full STT -> LLM -> TTS pipeline."""
        self.listening = False
        if self.busy:
            return {"status": "error", "message": "Already processing a previous request"}
        self.busy = True
        try:
            with self._buf_lock:
                samples = self._buffer
                self._buffer = []

            if len(samples) < MIC_SAMPLE_RATE * MIC_CHANNELS * MIN_AUDIO_SECONDS:
                self._emit_status("idle")
                return {"status": "error", "message": "No audio captured — is mic_node.py running on the robot?"}

            self._emit_status("transcribing")
            transcript = await asyncio.to_thread(self._transcribe, samples)
            if self.on_transcript:
                self.on_transcript(transcript)

            self._emit_status("thinking")
            reply = await llm_client.get_response(transcript, self.history)
            self.history.append({"role": "user", "content": transcript})
            self.history.append({"role": "assistant", "content": reply})
            self.history = self.history[-20:]
            if self.on_reply:
                self.on_reply(reply)

            self._emit_status("speaking")
            try:
                wav_bytes = await asyncio.to_thread(tts_client.synthesize, reply)
                publish_audio(base64.b64encode(wav_bytes).decode("ascii"))
            except Exception as e:
                print(f"[voice] TTS failed: {e}")

            self._emit_status("idle")
            return {"status": "ok", "transcript": transcript, "reply": reply}
        finally:
            self.busy = False

    def _transcribe(self, samples) -> str:
        if not AVAILABLE:
            return "(faster-whisper not installed — cannot transcribe)"
        audio = _downmix_and_resample(samples)
        model = _get_model()
        segments, _ = model.transcribe(audio, language="en", beam_size=1)
        return " ".join(seg.text.strip() for seg in segments).strip()

    def status(self) -> dict:
        return {
            "stt_available": AVAILABLE,
            "llm_available": llm_client.AVAILABLE,
            "tts_available": tts_client.AVAILABLE,
            "listening": self.listening,
            "busy": self.busy,
        }


voice_session = VoiceSession()
