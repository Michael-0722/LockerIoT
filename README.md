# LockerDoor — Smart IoT Locker Platform

LockerDoor is a full-stack IoT smart locker management system combining an **ESP32-based physical locker controller**, a **Supabase** backend (PostgreSQL + Auth + Realtime + Edge Functions), and a **static web application** for clients and administrators.

---

## Architecture

```
┌─────────────────────────┐       HTTPS (JSON)       ┌──────────────────────────────────┐
│   ESP32 DevKit V1       │ ───────────────────────► │  Supabase Edge Function          │
│  - RC522 RFID (SPI)     │                          │  (device-auth)                   │
│  - 4x4 Matrix Keypad    │ ◄─────────────────────── │  - Device API key verification   │
│  - 16x2 I2C LCD         │   unlock / auth result   │  - RFID & PBKDF2 PIN validation  │
│  - 12V Solenoid + Relay │                          │  - Telemetry & remote unlock     │
│  - Reed Switch & Alerts │                          └────────────────┬─────────────────┘
└─────────────────────────┘                                           │
                                                                      ▼
┌─────────────────────────┐   Supabase JS v2 + RLS   ┌──────────────────────────────────┐
│   Web Dashboard         │ ◄──────────────────────► │  Supabase Postgres & Realtime    │
│  (index.html + app.js)  │                          │  - profiles, lockers, alerts     │
│  - Landing & Pricing    │                          │  - subscriptions, rfid_cards       │
│  - Client Portal        │                          │  - access_logs                   │
│  - Admin Console        │                          └──────────────────────────────────┘
```

---

## Project Structure

```text
.
├── index.html                              # Single-page web app (Landing, Auth, Client & Admin views)
├── app.js                                  # Supabase client, pricing, realtime listeners & UI logic
├── styles.css                              # Custom styling complements
├── .vercelignore                           # Excludes esp32/ and supabase/ from static web deploys
├── esp32/
│   └── SmartLockerDoor_Supabase.ino        # ESP32 firmware (RFID, keypad, LCD, relay, Wi-Fi portal)
└── supabase/
    ├── schema.sql                          # Database tables, triggers, RLS policies & Realtime setup
    └── functions/
        └── device-auth/
            └── index.ts                    # Deno Edge Function for ESP32 authentication & telemetry
```

---

## Features

- **Web Platform (`index.html`, `app.js`, `styles.css`)**
  - Built with vanilla JavaScript, Tailwind CSS (CDN), Lucide icons, and `@supabase/supabase-js` v2.
  - **Landing & Pricing**: Configurable Peso (`₱`) daily rate (`DAILY_RATE_PHP = 50`) with 3-Day Short Pass, 7-Day Weekly, and 30-Day Monthly presets.
  - **Client Portal**: View live locker lock/door status via Supabase Realtime, request/cancel subscriptions, view issued RFID cards, and inspect personal access logs.
  - **Admin Console**: Manage users and locker assignments, approve/revoke subscriptions, issue RFID cards, trigger remote unlocks, resolve security alerts, and audit access logs.
- **Supabase Backend (`supabase/`)**
  - **Database & RLS (`schema.sql`)**: Row Level Security across `profiles`, `lockers`, `subscriptions`, `rfid_cards`, `access_logs`, and `alerts`, with an automatic `handle_new_user()` trigger and `is_admin()` helper.
  - **Edge Function (`functions/device-auth/index.ts`)**: Authenticates ESP32 devices using `device_id` and SHA-256 hashed `api_key`, validates active subscriptions, verifies RFID UIDs or PBKDF2-SHA256 keypad PINs, processes 5-second telemetry heartbeats, delivers `remote_unlock_requested` commands, and raises critical `alerts` after 3+ failed attempts within 5 minutes.
- **ESP32 Firmware (`esp32/SmartLockerDoor_Supabase.ino`)**
  - Supports **RC522 RFID**, **4x4 Matrix Keypad**, **16x2 I2C LCD (`0x27`)**, **HW-383 Dual Relay + 12V Solenoid**, **Active/Passive Buzzer**, **Status LEDs**, and an optional **Reed Switch** (`USE_REED_SWITCH`).
  - Built-in **Wi-Fi Setup AP** (`SmartLocker-Setup` / `192.168.4.1`) persisted in `Preferences` so Wi-Fi credentials can be updated without reflashing.

---

## Setup Guide

### 1. Supabase Setup

1. Create a Supabase project.
2. Open the **SQL Editor** in your Supabase Dashboard and run [`supabase/schema.sql`](supabase/schema.sql).
3. Deploy the Edge Function in [`supabase/functions/device-auth/index.ts`](supabase/functions/device-auth/index.ts) (using the Supabase CLI or Dashboard) and ensure `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are available in the function environment.
4. Promote your initial admin account by updating its `role` to `'admin'` in `public.profiles`.

### 2. Web Frontend Setup

1. Update `SUPABASE_URL` and `SUPABASE_ANON_KEY` at the top of [`app.js`](app.js).
2. Adjust `BASE_PRICE_PHP` and `DAILY_RATE_PHP` in [`app.js`](app.js) if needed.
3. Serve the root directory with any static web server (or deploy directly to Vercel — `.vercelignore` is already configured to exclude `esp32/` and `supabase/`).

### 3. ESP32 Firmware Setup

#### Hardware Pinout (ESP32 DevKit V1)

| Component | Pin / Connection |
| :--- | :--- |
| **RC522 RFID (SPI)** | `3.3V -> 3V3` (do not use 5V), `GND -> GND`, `RST -> D4`, `SDA(SS) -> D5`, `SCK -> D18`, `MISO -> D19`, `MOSI -> D23` |
| **16x2 I2C LCD (`0x27`)** | `VCC -> VIN (5V)`, `GND -> GND`, `SDA -> D21`, `SCL -> D22` |
| **4x4 Matrix Keypad** | Rows: `D12, D14, D27, D26` \| Cols: `D25, D33, D32, D13` |
| **HW-383 Relay + 12V Solenoid** | `VCC -> VIN (5V)`, `GND -> GND`, `IN1 -> TX2 (GPIO 17)` (Solenoid on `COM1` / `NO1`) |
| **Buzzer** | `(+) -> RX2 (GPIO 16)`, `(-) -> GND` (`IS_ACTIVE_BUZZER` configurable) |
| **Green / Red LEDs** | Green `(+) -> 220Ω -> D2`, Red `(+) -> 220Ω -> D15` |
| **Reed Switch (Optional)** | `D34` (`USE_REED_SWITCH 1` to enable) |

#### Flashing & Configuration

1. Open [`esp32/SmartLockerDoor_Supabase.ino`](esp32/SmartLockerDoor_Supabase.ino) in the Arduino IDE with ESP32 board support and required libraries (`MFRC522`, `LiquidCrystal_I2C`, `Keypad`).
2. Update `DEVICE_ID`, `DEVICE_API_KEY`, `DEVICE_AUTH_URL`, and optionally `DEFAULT_WIFI_SSID` / `DEFAULT_WIFI_PASS`.
3. Register the matching `device_id` and `api_key` in the LockerDoor Admin **Lockers** tab.
4. Flash the sketch to the ESP32. If Wi-Fi is unavailable or needs reconfiguration, connect to the `SmartLocker-Setup` AP (password `12345678`) and visit `http://192.168.4.1`.
