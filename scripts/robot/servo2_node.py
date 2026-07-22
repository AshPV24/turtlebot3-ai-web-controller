#!/usr/bin/env python3
"""
Servo2 Bridge Node — bridges /servo2_cmd ROS2 topic to the ESP32 over serial.

The ESP32 is connected to the RPi via USB and runs esp32_servo.ino.
It shows up as /dev/ttyUSB1 or /dev/ttyACM1 (auto-detected).

Topic:  /servo2_cmd  (std_msgs/Float32)
  +1.0 = full forward  (maps to +100 → 180°)
   0.0 = centre/stop   (maps to 0   →  90°)
  -1.0 = full reverse  (maps to -100 →  0°)
"""

import glob
import serial as pyserial
import rclpy
from rclpy.node import Node
from std_msgs.msg import Float32

BAUD_RATE = 115200


def _find_esp32_port():
    """
    Find the ESP32 serial port. ESP32 shows up as CP210x (ttyUSB) or
    CH340 (ttyUSB) or as CDC ACM (ttyACM).
    The LiDAR is on /dev/ttyUSB0 and OpenCR on /dev/ttyACM0, so we
    pick the first port that isn't those two.
    """
    taken = {'/dev/ttyUSB0', '/dev/ttyACM0'}
    candidates = sorted(glob.glob('/dev/ttyUSB*') + glob.glob('/dev/ttyACM*'))
    for port in candidates:
        if port not in taken:
            return port
    return None


class Servo2Node(Node):
    def __init__(self):
        super().__init__('servo2_node')
        self._ser = None
        port = _find_esp32_port()

        if port:
            try:
                self._ser = pyserial.Serial(port, BAUD_RATE, timeout=1)
                startup = self._ser.readline().decode('ascii', errors='ignore').strip()
                self.get_logger().info(
                    'ESP32 servo on %s — response: "%s"' % (port, startup)
                )
            except Exception as e:
                self.get_logger().error('Cannot open ESP32 port %s: %s' % (port, str(e)))
        else:
            self.get_logger().error(
                'ESP32 not found. Connect ESP32 via USB-A port and re-start this node. '
                'Expected on /dev/ttyUSB1 or /dev/ttyACM1.'
            )

        self.create_subscription(Float32, '/servo2_cmd', self._cb, 10)

    def _cb(self, msg: Float32):
        if self._ser is None or not self._ser.is_open:
            self.get_logger().warn('ESP32 not connected — /servo2_cmd ignored')
            return
        val = max(-1.0, min(1.0, msg.data))
        int_val = int(round(val * 100))
        cmd = 'S%d\n' % int_val
        try:
            self._ser.write(cmd.encode('ascii'))
            reply = self._ser.readline().decode('ascii', errors='ignore').strip()
            self.get_logger().info('servo2 cmd=%+.2f → %s | ESP32: %s' % (val, cmd.strip(), reply))
        except Exception as e:
            self.get_logger().warn('Serial write error: ' + str(e))

    def destroy_node(self):
        if self._ser and self._ser.is_open:
            try:
                self._ser.write(b'S0\n')  # centre on shutdown
                self._ser.close()
            except Exception:
                pass
        super().destroy_node()


def main():
    rclpy.init()
    node = Servo2Node()
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
    finally:
        node.destroy_node()
        rclpy.shutdown()


if __name__ == '__main__':
    main()
