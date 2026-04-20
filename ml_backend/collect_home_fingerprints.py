"""
collect_home_fingerprints.py — Collect WiFi fingerprints for your home rooms.
Walk to each room, run this script, enter the room name when prompted.
Collects 10 scans per room for accuracy.

Usage: python collect_home_fingerprints.py
"""
import subprocess
import re
import csv
import os
import platform
import time

OUTPUT_FILE = "home_fingerprints.csv"

def scan_wifi_windows():
    """Scan WiFi on Windows using netsh."""
    try:
        result = subprocess.check_output(
            ["netsh", "wlan", "show", "networks", "mode=bssid"],
            encoding="utf-8", errors="ignore"
        )
        networks = {}
        current_bssid = None
        for line in result.splitlines():
            line = line.strip()
            bssid_match = re.search(r"BSSID\s+\d+\s*:\s*([0-9A-Fa-f:]{17})", line)
            signal_match = re.search(r"Signal\s*:\s*(\d+)%", line)
            if bssid_match:
                current_bssid = bssid_match.group(1).upper()
            if signal_match and current_bssid:
                # Convert Windows signal % to approximate RSSI dBm
                pct = int(signal_match.group(1))
                rssi = (pct / 2) - 100
                networks[current_bssid] = round(rssi, 1)
                current_bssid = None
        return networks
    except Exception as e:
        print(f"  Scan error: {e}")
        return {}

def scan_wifi_linux():
    """Scan WiFi on Linux using nmcli."""
    try:
        subprocess.run(["nmcli", "dev", "wifi", "rescan"], capture_output=True)
        res = subprocess.check_output("nmcli -f BSSID,SIGNAL dev wifi", shell=True).decode("utf-8")
        matches = re.findall(r"([0-9A-Fa-f:]{17})\s+(\d+)", res)
        return {m[0]: (int(m[1]) / 2) - 100 for m in matches}
    except Exception as e:
        print(f"  Scan error: {e}")
        return {}

def scan_wifi():
    system = platform.system().lower()
    if system == "windows":
        return scan_wifi_windows()
    return scan_wifi_linux()

def collect_room(room_name, n_scans=10):
    print(f"\n  📡 Collecting {n_scans} scans for '{room_name}'...")
    print(f"  Stay in this room and don't move.")
    scans = []
    for i in range(n_scans):
        print(f"  Scan {i+1}/{n_scans}...", end=" ", flush=True)
        networks = scan_wifi()
        if networks:
            scans.append(networks)
            print(f"found {len(networks)} networks")
        else:
            print("no networks found, retrying...")
        time.sleep(2)
    return scans

def main():
    print("🏠 Home WiFi Fingerprint Collector")
    print("=" * 45)
    print("This will train the location model for YOUR home.")
    print("You need to walk to each room and collect scans.\n")

    rooms = []
    print("Enter your room names (press Enter twice when done):")
    print("Examples: Bedroom, Living Room, Kitchen, Bathroom, Study")
    while True:
        room = input("  Room name (or press Enter to finish): ").strip()
        if not room:
            if len(rooms) >= 2:
                break
            print("  Need at least 2 rooms.")
            continue
        rooms.append(room)
        print(f"  ✓ Added: {room}")

    print(f"\nWill collect data for: {', '.join(rooms)}")
    print("Make sure you're on WiFi and can see multiple networks.\n")

    all_scans = []
    all_bssids = set()

    for room in rooms:
        input(f"\n➡️  Walk to '{room}' and press Enter to start scanning...")
        scans = collect_room(room, n_scans=10)
        for scan in scans:
            all_bssids.update(scan.keys())
            all_scans.append((room, scan))
        print(f"  ✅ Collected {len(scans)} scans for '{room}'")

    if not all_scans:
        print("❌ No data collected. Make sure WiFi is enabled.")
        return

    # Write CSV
    bssids = sorted(all_bssids)
    with open(OUTPUT_FILE, "w", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(bssids + ["label"])
        for room, scan in all_scans:
            row = [scan.get(b, -100) for b in bssids] + [room]
            writer.writerow(row)

    print(f"\n✅ Saved {len(all_scans)} scans to {OUTPUT_FILE}")
    print(f"   Rooms: {', '.join(rooms)}")
    print(f"   Networks detected: {len(bssids)}")
    print(f"\nNow run: python train_home_model.py")

if __name__ == "__main__":
    main()
