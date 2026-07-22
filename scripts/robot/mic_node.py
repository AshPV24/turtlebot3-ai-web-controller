#!/usr/bin/env python3
"""
ROS2 node that captures audio from a USB microphone and publishes raw PCM
frames to /audio_capture (std_msgs/Int16MultiArray).

Subscribers can process the audio for speech recognition, recording, etc.

Install deps:  bash audio_install.sh
               (installs alsa-utils, python3-pyaudio or uses arecord fallback)
"""

import threading
import subprocess
import struct
import rclpy
from rclpy.node import Node
from std_msgs.msg import Int16MultiArray, MultiArrayDimension

# Capture parameters — match Realtek TX-384Khz card (hw:2,0) exact supported format
SAMPLE_RATE  = 48000   # card's only supported capture rate
CHANNELS     = 2       # card requires stereo capture
SAMPLE_WIDTH = 2       # 16-bit = 2 bytes per sample
CHUNK_MS     = 100     # publish every 100ms
CHUNK_FRAMES = int(SAMPLE_RATE * CHUNK_MS / 1000)


def _find_usb_mic_device():
    """
    Return the ALSA capture device string for the best available mic.
    Priority: USB/USB-C audio adapter → any non-HDMI capture device → default.
    """
    try:
        result = subprocess.run(['arecord', '-l'], capture_output=True, text=True)
        for line in result.stdout.splitlines():
            if 'vc4hdmi' in line or 'HDMI' in line:
                continue
            if ('USB' in line or 'usb' in line or 'Type-C' in line
                    or 'Microphone' in line or 'microphone' in line or 'Audio' in line):
                parts = line.split()
                for i, p in enumerate(parts):
                    if p == 'card':
                        card = parts[i + 1].rstrip(':')
                        return 'plughw:{},0'.format(card)
    except Exception:
        pass
    return 'default'


class MicNode(Node):
    def __init__(self):
        super().__init__('mic_node')
        self._device  = _find_usb_mic_device()
        self._running = False
        self._thread  = None
        self._pub = self.create_publisher(Int16MultiArray, '/audio_capture', 10)
        self.get_logger().info('Mic node ready — ALSA device: ' + self._device)
        self._start()

    def _start(self):
        self._running = True
        self._thread  = threading.Thread(target=self._capture_loop, daemon=True)
        self._thread.start()

    def _capture_loop(self):
        """Stream audio via arecord subprocess, publish PCM chunks."""
        cmd = [
            'arecord',
            '-D', 'hw:%s' % self._device.split(':')[1].split(',')[0] if 'plughw' in self._device else self._device,
            '-f', 'S16_LE',
            '-r', str(SAMPLE_RATE),
            '-c', str(CHANNELS),
            '--buffer-size=8192',
            '-t', 'raw',
            '-'
        ]
        try:
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        except FileNotFoundError:
            self.get_logger().error('arecord not found — run: sudo apt install alsa-utils')
            return

        chunk_bytes = CHUNK_FRAMES * SAMPLE_WIDTH * CHANNELS
        try:
            while self._running:
                raw = proc.stdout.read(chunk_bytes)
                if not raw:
                    break
                n_samples = len(raw) // SAMPLE_WIDTH
                samples   = list(struct.unpack('<{}h'.format(n_samples), raw[:n_samples * SAMPLE_WIDTH]))
                msg       = Int16MultiArray()
                dim       = MultiArrayDimension()
                dim.label  = 'samples'
                dim.size   = len(samples)
                dim.stride = len(samples)
                msg.layout.dim    = [dim]
                msg.layout.data_offset = 0
                msg.data = samples
                self._pub.publish(msg)
        except Exception as e:
            self.get_logger().error('Capture error: ' + str(e))
        finally:
            proc.terminate()

    def destroy_node(self):
        self._running = False
        super().destroy_node()


def main():
    rclpy.init()
    node = MicNode()
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
    finally:
        node.destroy_node()
        rclpy.shutdown()


if __name__ == '__main__':
    main()
