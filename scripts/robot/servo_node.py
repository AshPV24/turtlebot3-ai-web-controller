#!/usr/bin/env python3
"""Servo node — GPIO BCM 23, subscribes /servo_cmd (Float32 -1..+1)."""
import rclpy
from rclpy.node import Node
from std_msgs.msg import Float32
import RPi.GPIO as GPIO

SERVO_PIN = 23   # BCM numbering
FREQ_HZ   = 50  # Standard servo PWM frequency

# Pulse widths in ms → duty cycle at 50 Hz (period = 20 ms)
DUTY_MIN  = 2.5   # ~0°
DUTY_MID  = 7.5   # ~90° (centre)
DUTY_MAX  = 12.5  # ~180°


class ServoNode(Node):
    def __init__(self):
        super().__init__('servo_node')
        GPIO.setmode(GPIO.BCM)
        GPIO.setwarnings(False)
        GPIO.setup(SERVO_PIN, GPIO.OUT)
        self._pwm = GPIO.PWM(SERVO_PIN, FREQ_HZ)
        self._pwm.start(DUTY_MID)
        self.create_subscription(Float32, '/servo_cmd', self._cb, 10)
        self.get_logger().info(f'Servo node ready on BCM {SERVO_PIN}')

    def _cb(self, msg: Float32):
        val = max(-1.0, min(1.0, msg.data))
        # Map -1..+1 → DUTY_MIN..DUTY_MAX
        duty = DUTY_MID + val * (DUTY_MAX - DUTY_MID)
        self._pwm.ChangeDutyCycle(duty)

    def destroy_node(self):
        self._pwm.ChangeDutyCycle(DUTY_MID)
        self._pwm.stop()
        GPIO.cleanup(SERVO_PIN)
        super().destroy_node()


def main():
    rclpy.init()
    node = ServoNode()
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
    finally:
        node.destroy_node()
        rclpy.shutdown()


if __name__ == '__main__':
    main()
