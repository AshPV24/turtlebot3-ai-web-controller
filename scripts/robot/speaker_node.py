#!/usr/bin/env python3
"""
ROS2 node that subscribes to /audio_play (std_msgs/String) and plays audio
through the USB speaker via ALSA.

Message format on /audio_play (std_msgs/String):
  data: "builtin:beep"           — short 440Hz beep
  data: "builtin:startup"        — startup chime (three tones)
  data: "/path/to/file.wav"      — play a WAV file

Also subscribes to /audio_play_data (std_msgs/String) for base64-encoded
WAV bytes — this is how the PC-side voice assistant delivers synthesized
(ElevenLabs) speech to the robot's speaker.

Install deps first:  sudo apt install alsa-utils python3-alsaaudio
Or:  bash audio_install.sh
"""

import base64
import os
import subprocess
import tempfile
import threading
import rclpy
from rclpy.node import Node
from std_msgs.msg import String

SAMPLE_RATE = 44100

def _gen_beep_wav(path: str, freq: float = 440.0, duration: float = 0.2,
                  sample_rate: int = SAMPLE_RATE):
    """Write a minimal PCM WAV file with a sine tone (no numpy required)."""
    import struct
    import math
    n_samples = int(sample_rate * duration)
    amplitude = 16000
    pcm = bytes(
        struct.pack('<h', int(amplitude * math.sin(2 * math.pi * freq * i / sample_rate)))
        for i in range(n_samples)
    )
    data_size = len(pcm)
    with open(path, 'wb') as f:
        # RIFF header
        f.write(b'RIFF')
        f.write(struct.pack('<I', 36 + data_size))
        f.write(b'WAVE')
        # fmt chunk
        f.write(b'fmt ')
        f.write(struct.pack('<IHHIIHH', 16, 1, 1, sample_rate,
                            sample_rate * 2, 2, 16))
        # data chunk
        f.write(b'data')
        f.write(struct.pack('<I', data_size))
        f.write(pcm)


def _builtin_files():
    """Generate built-in audio files in /tmp if not already present."""
    beep_path = '/tmp/ros_audio_beep.wav'
    startup_path = '/tmp/ros_audio_startup.wav'
    if not os.path.exists(beep_path):
        _gen_beep_wav(beep_path, freq=880.0, duration=0.15)
    if not os.path.exists(startup_path):
        import struct, math
        # Three ascending tones joined
        sample_rate = SAMPLE_RATE
        amplitude = 14000
        tones = [(523, 0.12), (659, 0.12), (784, 0.18)]
        pcm_all = b''
        for freq, dur in tones:
            n = int(sample_rate * dur)
            pcm_all += bytes(
                struct.pack('<h', int(amplitude * math.sin(2 * math.pi * freq * i / sample_rate)))
                for i in range(n)
            )
        data_size = len(pcm_all)
        with open(startup_path, 'wb') as f:
            f.write(b'RIFF')
            f.write(struct.pack('<I', 36 + data_size))
            f.write(b'WAVE')
            f.write(b'fmt ')
            f.write(struct.pack('<IHHIIHH', 16, 1, 1, sample_rate,
                                sample_rate * 2, 2, 16))
            f.write(b'data')
            f.write(struct.pack('<I', data_size))
            f.write(pcm_all)
    return beep_path, startup_path


def _find_usb_audio_device():
    """
    Return the ALSA device string for the best available audio output.
    Priority: USB audio (including USB-C adapters) → bcm2835 3.5mm jack → default.
    Skips HDMI cards (vc4hdmi).
    """
    try:
        result = subprocess.run(['aplay', '-l'], capture_output=True, text=True)
        for line in result.stdout.splitlines():
            if 'vc4hdmi' in line or 'HDMI' in line:
                continue
            if ('USB' in line or 'usb' in line or 'Type-C' in line
                    or 'Audio' in line or 'bcm2835' in line or 'Headphones' in line):
                parts = line.split()
                for i, p in enumerate(parts):
                    if p == 'card':
                        card = parts[i + 1].rstrip(':')
                        return 'plughw:{},0'.format(card)
    except Exception:
        pass
    return 'default'


class SpeakerNode(Node):
    def __init__(self):
        super().__init__('speaker_node')
        self._lock = threading.Lock()
        self._proc = None
        self._device = _find_usb_audio_device()
        self.get_logger().info('Speaker node ready — ALSA device: ' + self._device)
        beep_path, startup_path = _builtin_files()
        self._builtins = {'beep': beep_path, 'startup': startup_path}
        self.create_subscription(String, '/audio_play', self._cb, 10)
        self.create_subscription(String, '/audio_play_data', self._cb_data, 10)
        # Play startup chime to confirm speaker is working
        self._play(startup_path)

    def _cb(self, msg: String):
        data = msg.data.strip()
        if data.startswith('builtin:'):
            key = data.split(':', 1)[1]
            path = self._builtins.get(key)
            if path is None:
                self.get_logger().warn('Unknown builtin: ' + key)
                return
        else:
            path = data
            if not os.path.isfile(path):
                self.get_logger().warn('File not found: ' + path)
                return
        self._play(path)

    def _cb_data(self, msg: String):
        """Play raw base64-encoded WAV bytes (voice assistant TTS output)."""
        try:
            wav_bytes = base64.b64decode(msg.data)
        except Exception as e:
            self.get_logger().warn('Bad base64 audio_play_data: ' + str(e))
            return
        path = os.path.join(tempfile.gettempdir(), 'tb3_voice_reply.wav')
        with open(path, 'wb') as f:
            f.write(wav_bytes)
        self._play(path)

    def _play(self, path: str):
        def _run():
            with self._lock:
                if self._proc and self._proc.poll() is None:
                    self._proc.terminate()
                    self._proc.wait()
                self._proc = subprocess.Popen(
                    ['aplay', '-D', self._device, path],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
        threading.Thread(target=_run, daemon=True).start()


def main():
    rclpy.init()
    node = SpeakerNode()
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
    finally:
        node.destroy_node()
        rclpy.shutdown()


if __name__ == '__main__':
    main()
