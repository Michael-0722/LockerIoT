/*
 * SmartLockerDoor - ESP32 + Supabase IoT Connected Version
 * ---------------------------------------------------------------------------
 * Hardware Setup (unchanged from your working sketch):
 * - ESP32 DevKit V1
 * - RC522 RFID (SPI):     3.3V -> 3V3 (NEVER 5V!), GND -> GND, RST -> D4,
 *                         SDA(SS) -> D5, SCK -> D18, MISO -> D19, MOSI -> D23
 * - 16x2 I2C LCD (0x27):  VCC -> VIN (5V), GND -> GND, SDA -> D21, SCL -> D22
 * - 4x4 Matrix Keypad:    Rows -> D12, D14, D27, D26 | Cols -> D25, D33, D32, D13
 * - HW-383 Dual Relay:    VCC -> VIN (5V), GND -> GND, IN1 -> TX2 (GPIO 17)
 * - 12V Solenoid + 12V Adapter (Isolated on Relay COM1 / NO1 terminals)
 * - Buzzer:               (+) Long Leg -> RX2 (GPIO 16) | (-) Short Leg -> GND
 * - Green LED:            (+) Long Leg -> 220Ω Resistor -> D2  | (-) -> GND
 * - Red LED:              (+) Long Leg -> 220Ω Resistor -> D15 | (-) -> GND
 * - Optional Reed Switch: Set USE_REED_SWITCH to 1 when connected to D34
 */

#include <SPI.h>
#include <MFRC522.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <Keypad.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <WebServer.h>
#include <Preferences.h>

// ================= WIFI & SUPABASE CONFIGURATION =================
// Default fallback Wi-Fi (you can change Wi-Fi anytime via 192.168.4.1 without re-uploading!)
const char* DEFAULT_WIFI_SSID = "YOUR_WIFI_NAME";
const char* DEFAULT_WIFI_PASS = "YOUR_WIFI_PASSWORD";

const char* SETUP_AP_SSID = "SubLock-Setup";
const char* SETUP_AP_PASS = "12345678";

Preferences prefs;
WebServer server(80);
String savedSsid = "";
String savedPass = "";

// Match these with what Admin registered in the SubLock "Lockers" tab:
const char* DEVICE_ID      = "LD-ESP32-A15-01";
const char* DEVICE_API_KEY = "ld_dev_A15_secret";

// Your Supabase Edge Function URL:
const char* DEVICE_AUTH_URL = "https://zswccqobhewumsjfakpr.supabase.co/functions/v1/bright-responder";

// ================= HARDWARE CONFIGURATION =================
// Set to 1 if you have an ACTIVE Buzzer (loudest with steady HIGH!).
// Set to 0 if you have a PASSIVE Buzzer (uses tone() at 2700Hz).
#define IS_ACTIVE_BUZZER 0

// Set to 1 if you connect the LM393 Reed Switch to D34
#define USE_REED_SWITCH 1

// Pin definitions (ESP32 DevKit V1)
#define RFID_SS_PIN     5    // Labeled D5 on your ESP32
#define RFID_RST_PIN    4    // Labeled D4 on your ESP32
#define RELAY_IN1_PIN   17   // Labeled TX2 on your ESP32
#define BUZZER_PIN      16   // Labeled RX2 on your ESP32
#define LED_GREEN_PIN   2    // Labeled D2 on your ESP32
#define LED_RED_PIN     15   // Labeled D15 on your ESP32
#define REED_SENSOR_PIN 34   // Optional door sensor (D34)

#define RELAY_UNLOCK    LOW
#define RELAY_LOCK      HIGH

const unsigned long HEARTBEAT_MS     = 5000; // Poll telemetry & Admin Force Open every 5 seconds

// ================= OBJECTS =================
MFRC522 rfid(RFID_SS_PIN, RFID_RST_PIN);
LiquidCrystal_I2C lcd(0x27, 16, 2);

const byte ROWS = 4;
const byte COLS = 4;
char keys[ROWS][COLS] = {
  {'1', '2', '3', 'A'},
  {'4', '5', '6', 'B'},
  {'7', '8', '9', 'C'},
  {'*', '0', '#', 'D'}
};
byte rowPins[ROWS] = {12, 14, 27, 26};
byte colPins[COLS] = {25, 33, 32, 13};

Keypad keypad = Keypad(makeKeymap(keys), rowPins, colPins, ROWS, COLS);

// ================= STATE VARIABLES =================
String enteredPin = "";
bool isUnlocked = false;
bool adminScanMode = false;
unsigned long adminScanStartMs = 0;
bool lastDoorOpen = false;
bool doorWasOpened = false;
bool doorPendingState = false;
unsigned long doorChangeStartMs = 0;
unsigned long lastRelaySwitchMs = 0;
unsigned long lastHeartbeat = 0;

void buzzerOn(int freqHz) {
  #if IS_ACTIVE_BUZZER == 1
    digitalWrite(BUZZER_PIN, HIGH);
  #else
    tone(BUZZER_PIN, freqHz);
  #endif
}

void buzzerOff() {
  #if IS_ACTIVE_BUZZER == 1
    digitalWrite(BUZZER_PIN, LOW);
  #else
    noTone(BUZZER_PIN);
  #endif
}

void beep(int times, int durationMs) {
  for (int i = 0; i < times; i++) {
    buzzerOn(2700);
    delay(durationMs);
    buzzerOff();
    if (i < times - 1) delay(80);
  }
}

bool isDoorOpen() {
  #if USE_REED_SWITCH == 1
    return (digitalRead(REED_SENSOR_PIN) == HIGH);
  #else
    return false;
  #endif
}

void showIdleScreen() {
  lcd.clear();
  lcd.setCursor(0, 0);
  lcd.print("SubLock ESP32");
  lcd.setCursor(0, 1);
  lcd.print(WiFi.status() == WL_CONNECTED ? "Scan Card / PIN" : "WiFi Offline...");
}

void startWifiSetupPortal() {
  WiFi.disconnect(true);
  WiFi.mode(WIFI_AP);
  WiFi.softAP(SETUP_AP_SSID, SETUP_AP_PASS);

  lcd.clear();
  lcd.setCursor(0, 0);
  lcd.print("WiFi Setup Mode");
  lcd.setCursor(0, 1);
  lcd.print("192.168.4.1");

  Serial.println("AP Started: SubLock-Setup (pass: 12345678)");
  Serial.println("Open http://192.168.4.1 to set Wi-Fi");

  server.on("/", HTTP_GET, []() {
    String html = "<!DOCTYPE html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'>"
                  "<style>body{font-family:sans-serif;max-width:360px;margin:40px auto;padding:16px}"
                  "input,button{width:100%;padding:10px;margin:8px 0;box-sizing:border-box;border-radius:8px;border:1px solid #ccc}"
                  "button{background:#0d9488;color:#fff;border:none;font-weight:bold;cursor:pointer}</style></head><body>"
                  "<h2>SubLock Wi-Fi</h2>"
                  "<form method='POST' action='/save'>"
                  "<label>Wi-Fi Name (SSID)<input name='ssid' value='" + savedSsid + "' required></label>"
                  "<label>Password<input name='pass' type='password' placeholder='Leave blank if open'></label>"
                  "<button type='submit'>Save &amp; Connect</button></form></body></html>";
    server.send(200, "text/html", html);
  });

  server.on("/save", HTTP_POST, []() {
    String newSsid = server.arg("ssid");
    String newPass = server.arg("pass");
    newSsid.trim();
    prefs.begin("locker-wifi", false);
    prefs.putString("ssid", newSsid);
    prefs.putString("pass", newPass);
    prefs.end();

    Serial.println("Saved WiFi SSID: " + newSsid);
    server.send(200, "text/html", "<h3>Saved! Rebooting locker...</h3>");
    delay(1200);
    ESP.restart();
  });

  server.begin();
  while (true) {
    server.handleClient();
    delay(10);
  }
}

void ensureWifi(bool allowPortal) {
  if (WiFi.status() == WL_CONNECTED) return;

  prefs.begin("locker-wifi", true);
  savedSsid = prefs.getString("ssid", DEFAULT_WIFI_SSID);
  savedPass = prefs.getString("pass", DEFAULT_WIFI_PASS);
  prefs.end();
  savedSsid.trim();

  Serial.println("Connecting to WiFi: " + savedSsid);
  lcd.clear();
  lcd.setCursor(0, 0);
  lcd.print("Connecting WiFi");
  lcd.setCursor(0, 1);
  lcd.print(savedSsid.substring(0, 16));

  WiFi.disconnect(true);
  delay(100);
  WiFi.mode(WIFI_STA);
  if (savedPass.length() == 0) {
    WiFi.begin(savedSsid.c_str());
  } else {
    WiFi.begin(savedSsid.c_str(), savedPass.c_str());
  }

  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 15000) {
    delay(250);
    Serial.print(".");
  }
  Serial.println();

  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("WiFi Connected! IP: ");
    Serial.println(WiFi.localIP());
  } else {
    Serial.printf("WiFi Failed! Status code: %d\n", WiFi.status());
    if (allowPortal) startWifiSetupPortal();
  }
}

int lastHttpCode = 0;

String postToDeviceAuth(const String& jsonPayload) {
  ensureWifi(false);
  if (WiFi.status() != WL_CONNECTED) {
    lastHttpCode = -100;
    Serial.println("WiFi not connected!");
    return "";
  }

  WiFiClientSecure client;
  client.setInsecure(); // Uses TLS without pinning root CA; for production, setCACert()

  HTTPClient http;
  if (!http.begin(client, DEVICE_AUTH_URL)) {
    lastHttpCode = -101;
    return "";
  }

  http.addHeader("Content-Type", "application/json");
  http.setTimeout(8000);

  lastHttpCode = http.POST(jsonPayload);
  String response = (lastHttpCode > 0) ? http.getString() : "";
  http.end();

  Serial.printf("HTTP %d -> %s\n", lastHttpCode, response.c_str());
  return response;
}

// Forward declaration
void unlockDoor(String reasonLine);

void sendTelemetry() {
  String lockState = isUnlocked ? "unlocked" : "locked";
  String doorState = lastDoorOpen ? "open" : "closed";
  int rssi = (WiFi.status() == WL_CONNECTED) ? WiFi.RSSI() : -100;

  String payload = "{\"device_id\":\"" + String(DEVICE_ID) +
                   "\",\"api_key\":\"" + String(DEVICE_API_KEY) +
                   "\",\"action\":\"telemetry\"" +
                   ",\"lock_state\":\"" + lockState +
                   "\",\"door_state\":\"" + doorState +
                   "\",\"wifi_rssi\":" + String(rssi) + "}";

  String res = postToDeviceAuth(payload);
  if (!isUnlocked && res.indexOf("\"command\":\"unlock\"") >= 0) {
    Serial.println("Remote Admin Force Open received!");
    unlockDoor("Admin Unlock!");
  } else if (!isUnlocked && res.indexOf("\"command\":\"provisioned\"") >= 0) {
    Serial.println("Locker provisioned & activated!");
    adminScanMode = false;
    beep(2, 100);
    lcd.clear();
    lcd.setCursor(0, 0);
    lcd.print("Provisioned!");
    lcd.setCursor(0, 1);
    lcd.print("Locker Activated");
    delay(2500);
    showIdleScreen();
  } else if (!isUnlocked && res.indexOf("\"command\":\"scan\"") >= 0) {
    Serial.println("Locker under provisioning: waiting for RFID tap...");
    adminScanMode = true;
    adminScanStartMs = millis();
    beep(1, 80);
    lcd.clear();
    lcd.setCursor(0, 0);
    lcd.print("Provisioning...");
    lcd.setCursor(0, 1);
    lcd.print("Tap New RFID...");
  }
}

String lastServerResponse = "";

bool verifyWithServer(const String& method, const String& credentialKey, const String& credentialVal, bool scanOnly) {
  lcd.clear();
  lcd.setCursor(0, 0);
  lcd.print("Verifying...");
  lcd.setCursor(0, 1);
  lcd.print("Please wait");

  int rssi = (WiFi.status() == WL_CONNECTED) ? WiFi.RSSI() : -100;
  String payload = "{\"device_id\":\"" + String(DEVICE_ID) +
                   "\",\"api_key\":\"" + String(DEVICE_API_KEY) +
                   "\",\"method\":\"" + method +
                   "\",\"" + credentialKey + "\":\"" + credentialVal +
                   (scanOnly ? "\",\"mode\":\"scan" : "") +
                   "\",\"wifi_rssi\":" + String(rssi) + "}";

  lastServerResponse = postToDeviceAuth(payload);
  return (lastServerResponse.indexOf("\"authorized\":true") >= 0);
}

void denyAlert(String line2) {
  lcd.clear();
  lcd.setCursor(0, 0);
  lcd.print("ACCESS DENIED!");
  lcd.setCursor(0, 1);
  lcd.print(line2);

  for (int i = 0; i < 3; i++) {
    digitalWrite(LED_RED_PIN, LOW);
    buzzerOn(2200);
    delay(220);
    digitalWrite(LED_RED_PIN, HIGH);
    buzzerOff();
    delay(120);
  }

  delay(800);
  rfid.PCD_Init();
  showIdleScreen();
}

void lockDoor() {
  lcd.clear();
  lcd.setCursor(0, 0);
  lcd.print("Locking Door...");
  beep(1, 220);

  delay(300);

  isUnlocked = false;
  doorWasOpened = false;
  digitalWrite(RELAY_IN1_PIN, RELAY_LOCK);
  lastRelaySwitchMs = millis();
  digitalWrite(LED_GREEN_PIN, LOW);
  digitalWrite(LED_RED_PIN, HIGH);
  delay(150);
  rfid.PCD_Init();
  lcd.init();
  lcd.backlight();
  Serial.println("Status: LOCKED");
  sendTelemetry();
  showIdleScreen();
}

void unlockDoor(String reasonLine) {
  digitalWrite(LED_RED_PIN, LOW);
  digitalWrite(LED_GREEN_PIN, HIGH);
  lcd.clear();
  lcd.setCursor(0, 0);
  lcd.print("ACCESS GRANTED!");
  lcd.setCursor(0, 1);
  lcd.print(reasonLine);

  beep(2, 160);
  delay(300);

  isUnlocked = true;
  lastDoorOpen = false;
  doorPendingState = false;
  doorWasOpened = false;
  digitalWrite(RELAY_IN1_PIN, RELAY_UNLOCK);
  lastRelaySwitchMs = millis();
  delay(100);
  lcd.init();
  lcd.backlight();
  lcd.clear();
  lcd.setCursor(0, 0);
  lcd.print("ACCESS GRANTED!");
  lcd.setCursor(0, 1);
  lcd.print(reasonLine);
  Serial.println("Status: UNLOCKED (Solenoid Active)");
  sendTelemetry();
}

void handleRFID() {
  if (!rfid.PICC_IsNewCardPresent() || !rfid.PICC_ReadCardSerial()) {
    return;
  }

  String uidStr = "";
  for (byte i = 0; i < rfid.uid.size; i++) {
    if (rfid.uid.uidByte[i] < 0x10) uidStr += "0";
    uidStr += String(rfid.uid.uidByte[i], HEX);
    if (i < rfid.uid.size - 1) uidStr += ":";
  }
  uidStr.toUpperCase();

  Serial.print("Scanned RFID UID: ");
  Serial.println(uidStr);

  rfid.PICC_HaltA();
  rfid.PCD_StopCrypto1();

  bool wasScanMode = adminScanMode;
  adminScanMode = false;

  if (verifyWithServer("rfid", "uid", uidStr, wasScanMode)) {
    unlockDoor("Card Accepted!");
  } else if (lastServerResponse.indexOf("\"scan_only\":true") >= 0) {
    lcd.clear();
    lcd.setCursor(0, 0);
    lcd.print("CARD SCANNED!");
    lcd.setCursor(0, 1);
    lcd.print("UID:" + uidStr);
    beep(1, 120);
    delay(1800);
    showIdleScreen();
  } else if (lastHttpCode != 200 && lastHttpCode != 403) {
    denyAlert("Err HTTP:" + String(lastHttpCode));
  } else {
    denyAlert("UID:" + uidStr);
  }
}

void setup() {
  Serial.begin(115200);
  Serial.println("SubLock ESP32 Starting...");

  pinMode(RELAY_IN1_PIN, OUTPUT);
  digitalWrite(RELAY_IN1_PIN, RELAY_LOCK);

  pinMode(BUZZER_PIN, OUTPUT);
  digitalWrite(BUZZER_PIN, LOW);

  pinMode(LED_GREEN_PIN, OUTPUT);
  digitalWrite(LED_GREEN_PIN, LOW);

  pinMode(LED_RED_PIN, OUTPUT);
  digitalWrite(LED_RED_PIN, HIGH);

  pinMode(REED_SENSOR_PIN, INPUT);

  Wire.begin(21, 22);
  Wire.setClock(100000);
  lcd.init();
  lcd.backlight();
  lcd.setCursor(0, 0);
  lcd.print("Connecting WiFi");

  ensureWifi(true);

  SPI.begin(18, 19, 23, RFID_SS_PIN);
  rfid.PCD_Init();
  Serial.println("RFID Reader Ready!");

  lastDoorOpen = isDoorOpen();
  doorPendingState = lastDoorOpen;
  Serial.printf("Boot D34=%d -> Door=%s\n", digitalRead(REED_SENSOR_PIN), lastDoorOpen ? "OPEN" : "CLOSED");
  sendTelemetry();
  lastHeartbeat = millis();
  showIdleScreen();
}

void loop() {
  if (!isUnlocked) {
    handleRFID();
  }

  char key = keypad.getKey();

  if (key) {
    Serial.print("Key Pressed: ");
    Serial.println(key);

    if (key == '*') {
      enteredPin = "";
      adminScanMode = false;
      beep(1, 50);
      lcd.clear();
      lcd.setCursor(0, 0);
      lcd.print("PIN Cleared!");
      delay(700);
      showIdleScreen();
    } else if (key == 'A' && !isUnlocked && enteredPin.length() == 0) {
      adminScanMode = true;
      adminScanStartMs = millis();
      beep(1, 80);
      lcd.clear();
      lcd.setCursor(0, 0);
      lcd.print("Provisioning...");
      lcd.setCursor(0, 1);
      lcd.print("Tap New RFID...");
    } else if (key == 'D') {
      if (isUnlocked && !lastDoorOpen) {
        beep(1, 80);
        lockDoor();
      }
    } else if (key == '#') {
      if (enteredPin.length() >= 4) {
        String pinAttempt = enteredPin;
        enteredPin = "";
        if (verifyWithServer("keypad", "pin", pinAttempt, false)) {
          unlockDoor("PIN Accepted!");
        } else if (lastHttpCode != 200 && lastHttpCode != 403) {
          denyAlert("Err HTTP:" + String(lastHttpCode));
        } else {
          denyAlert("Invalid PIN!");
        }
      } else if (enteredPin.length() > 0) {
        enteredPin = "";
        denyAlert("Min 4 digits!");
      }
    } else if (key >= '0' && key <= '9') {
      if (!isUnlocked && enteredPin.length() < 8) {
        enteredPin += key;
        beep(1, 60);

        if (enteredPin.length() == 1) lcd.clear();
        lcd.setCursor(0, 0);
        lcd.print("Enter PIN:      ");
        lcd.setCursor(0, 1);
        String masked = "";
        for (unsigned int i = 0; i < enteredPin.length(); i++) {
          masked += "*";
        }
        while (masked.length() < 16) masked += " ";
        lcd.print(masked);
      }
    }
  }

  unsigned long currentMillis = millis();

  // Exit provisioning scan mode automatically after 30 seconds if no card was tapped
  if (adminScanMode && (currentMillis - adminScanStartMs >= 30000)) {
    adminScanMode = false;
    showIdleScreen();
  }

  // Track door open/close transitions anytime (with 250ms debounce & 400ms relay settle)
  if (currentMillis - lastRelaySwitchMs >= 400) {
    bool doorNow = isDoorOpen();
    if (doorNow != doorPendingState) {
      doorPendingState = doorNow;
      doorChangeStartMs = currentMillis;
    } else if (doorPendingState != lastDoorOpen && (currentMillis - doorChangeStartMs >= 250)) {
      lastDoorOpen = doorPendingState;
      Serial.printf("Door: %s (D34=%d)\n", lastDoorOpen ? "OPEN" : "CLOSED", digitalRead(REED_SENSOR_PIN));
      sendTelemetry();
    }
  }

  // Reed-switch auto-lock: stays unlocked until door is opened and then closed
  if (isUnlocked) {
    if (lastDoorOpen) {
      doorWasOpened = true;
    } else if (doorWasOpened && !lastDoorOpen) {
      lockDoor();
    }
  }

  // Periodic heartbeat (paused while user is typing a PIN so keys are never missed)
  if (enteredPin.length() == 0 && (currentMillis - lastHeartbeat >= HEARTBEAT_MS)) {
    lastHeartbeat = currentMillis;
    if (!isUnlocked) rfid.PCD_Init();
    sendTelemetry();
  }
}
