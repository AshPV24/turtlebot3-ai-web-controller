/*
 * esp32_servo.ino
 * ───────────────
 * Flash this onto the ESP32. It receives servo commands from the Raspberry Pi
 * over USB serial and drives a servo via PWM.
 *
 * WIRING:
 *   Servo signal  → GPIO 18  (change SERVO_PIN if needed)
 *   Servo VCC     → 5V (from ESP32 VIN pin if powered by USB, or external 5V)
 *   Servo GND     → GND (shared with ESP32)
 *   ESP32 USB     → RPi USB-A port (shows up as /dev/ttyUSB1 or /dev/ttyACM1)
 *
 * SERIAL PROTOCOL (115200 baud):
 *   RPi sends:   "S<value>\n"   where value is -100 to +100
 *     +100  = full forward  (~180°)
 *        0  = centre        (~90°)
 *     -100  = full reverse  (~0°)
 *
 *   ESP32 replies: "OK <angle>\n"  (echoes back angle for debugging)
 *
 * FLASHING:
 *   1. Arduino IDE → Board Manager → install "esp32" by Espressif
 *   2. Select board: "ESP32 Dev Module" (or your exact model)
 *   3. Upload speed: 115200
 *   4. Upload this sketch
 */

#include <ESP32Servo.h>   // Install: Library Manager → "ESP32Servo" by Kevin Harrington

#define SERVO_PIN     18
#define BAUD_RATE     115200
#define PULSE_MIN_US  500   // microseconds for 0°   (adjust for your servo)
#define PULSE_MAX_US  2500  // microseconds for 180° (adjust for your servo)

Servo myServo;
String inputBuffer = "";

void setup() {
  Serial.begin(BAUD_RATE);
  inputBuffer.reserve(16);

  ESP32PWM::allocateTimer(0);
  myServo.setPeriodHertz(50);
  myServo.attach(SERVO_PIN, PULSE_MIN_US, PULSE_MAX_US);
  myServo.write(90);  // start at centre

  Serial.println("ESP32 Servo Ready");
}

void loop() {
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == '\n') {
      processCommand(inputBuffer);
      inputBuffer = "";
    } else if (c != '\r') {
      inputBuffer += c;
    }
  }
}

// "S<value>"  value in range -100..+100
void processCommand(const String& cmd) {
  if (cmd.length() < 2 || cmd.charAt(0) != 'S') return;
  int val = cmd.substring(1).toInt();
  val = constrain(val, -100, 100);
  // Map -100..+100 → 0..180
  int angle = map(val, -100, 100, 0, 180);
  myServo.write(angle);
  Serial.print("OK ");
  Serial.println(angle);
}
